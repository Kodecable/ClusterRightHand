package agent

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/Kodecable/ClusterRightHand/client/internal/config"
	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/wire"
	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
	"github.com/Kodecable/ClusterRightHand/client/internal/pty"
	"github.com/Kodecable/ClusterRightHand/client/internal/ptyhost"
	"github.com/Kodecable/ClusterRightHand/client/internal/transport"
	"github.com/fxamacker/cbor/v2"
)

// ptyMinBackoff and ptyMaxBackoff are the terminal data connection's redial delays. They are
// variables so tests do not wait a second for the first retry (doc/design/pty.md "crha").
var (
	ptyMinBackoff = time.Second
	ptyMaxBackoff = 30 * time.Second
)

// ptyControl is the control connection the terminal data connections belong to. crhs accepts a
// terminal data connection only while a control connection is up (doc/design/protocol.md "Data
// connections").
type ptyControl struct {
	ctx        context.Context
	peer       *protocol.Peer
	negotiated protocol.Set
}

// ptyState is the agent's terminal state. It lives in its own struct so agent.go stays about the
// control connection and tasks.
type ptyState struct {
	mgr  *pty.Manager
	host *ptyhost.Host

	mu   sync.Mutex
	ctrl *ptyControl
	// relayed holds the terminals whose process runs in the privileged mode, keyed by terminal id,
	// from before pty.open is sent until the manager drops the terminal: over the shared forward
	// connection, or over the native helper started for that terminal.
	relayed map[string]*relayPTY
	closing bool
}

// initPTY builds the terminal manager and the per-terminal data connection bookkeeping.
func (a *Agent) initPTY(opts Options) {
	s := &a.pty
	s.mgr = pty.NewManager(pty.Options{
		Env:    opts.Env,
		Logger: opts.Logger,
		OnExit: a.onPTYExit,
		OnDrop: a.onPTYDrop,
	})
	var dial ptyhost.DialFunc
	if opts.PTYDial != nil {
		dial = func(ctx context.Context, ptyID string, inputReceived uint64) (ptyhost.DataConn, uint64, error) {
			return opts.PTYDial(ctx, ptyID, inputReceived)
		}
	}
	s.host = ptyhost.New(ptyhost.Options{
		Dial:       dial,
		Logger:     opts.Logger,
		MinBackoff: ptyMinBackoff,
		MaxBackoff: ptyMaxBackoff,
	})
	s.relayed = map[string]*relayPTY{}
}

// handlePTYOpen starts a terminal and, once the empty response is on the wire, its data
// connection loop (doc/design/pty.md "crha"). An ordinary terminal runs here; a privileged one
// runs in the privileged mode and is relayed (doc/design/pty.md "Privilege").
func (a *Agent) handlePTYOpen(ctx context.Context, body cbor.RawMessage) (any, error) {
	var req protocol.PTYOpen
	if err := protocol.UnmarshalBody(body, &req); err != nil {
		return nil, err
	}
	if req.Privileged {
		return a.openPrivilegedPTY(ctx, req)
	}
	t, err := a.pty.mgr.Open(pty.OpenRequest{
		ID:              req.PTYID,
		Argv:            req.Argv,
		Rows:            uint64(req.Rows),
		Cols:            uint64(req.Cols),
		ScrollbackBytes: uint64(req.ScrollbackBytes),
	})
	if err != nil {
		return nil, err
	}
	a.wakeStatus()
	return protocol.Deferred{Body: protocol.Empty{}, After: func() { a.startPTYWorker(t, false) }}, nil
}

// openPrivilegedPTY relays a privileged pty.open over the node's privileged channel and registers
// the accepted terminal as a relayed one: the same object as a local terminal, with its output
// coming from pty.output events and its input, size and close going back over the same channel
// (doc/design/pty.md "Privilege"). Forward mode uses the shared daemon connection; native mode
// starts one helper for this terminal. The pty.open has the 30-second timeout of a forwarded
// task.start; a timeout asks the privileged side to close the terminal and answers crhs helper_lost.
func (a *Agent) openPrivilegedPTY(ctx context.Context, req protocol.PTYOpen) (any, error) {
	// Validate the size like an unprivileged open, before anything is launched or forwarded.
	if err := pty.ValidateOpen(req.PTYID, uint64(req.Rows), uint64(req.Cols)); err != nil {
		return nil, err
	}
	var ch privChannel
	switch a.mode() {
	case config.ModeForward:
		fc, ferr := a.forwardConnection()
		if fc == nil {
			return nil, forwardUnavailable(ferr)
		}
		if !fc.negotiated.Has(wire.CmdPTYOpen) {
			return nil, &protocol.RemoteError{
				Code:    protocol.CodePrivilegedUnsupported,
				Message: "the privileged mode does not implement pty.open",
			}
		}
		ch = forwardPTYChannel{a: a, fc: fc}
	case config.ModeNative:
		// Check the id before launching a helper the rest of the request might refuse.
		if a.pty.mgr.Get(req.PTYID) != nil {
			return nil, alreadyAcceptedTerminal(req.PTYID)
		}
		n, err := a.launchNativePTY()
		if err != nil {
			return nil, err
		}
		ch = n
	default:
		return nil, a.privilegedTerminalUnsupported()
	}
	return a.startRelayedPTY(ctx, ch, req)
}

// startRelayedPTY sends pty.open over ch and registers the terminal the privileged side accepts.
func (a *Agent) startRelayedPTY(ctx context.Context, ch privChannel, req protocol.PTYOpen) (any, error) {
	if a.pty.mgr.Get(req.PTYID) != nil {
		ch.Close()
		return nil, alreadyAcceptedTerminal(req.PTYID)
	}
	relay := newRelayPTY(a, ch, req.PTYID)
	if !a.registerRelayPTY(relay) {
		ch.Close()
		return nil, alreadyAcceptedTerminal(req.PTYID)
	}
	rctx, cancel := context.WithTimeout(ctx, a.forwardTimeout())
	defer cancel()
	// pty.open travels as crhs sent it: the scrollback is the unprivileged mode's, and the
	// privileged side ignores it (doc/design/protocol.md "crh-priv").
	err := ch.Request(rctx, wire.CmdPTYOpen, req, nil)
	if err != nil {
		a.unregisterRelayPTY(req.PTYID)
		relay.drop()
		var remote *protocol.RemoteError
		if errors.As(err, &remote) {
			ch.Close()
			// Report a changed trust summary before the refusal, as for a forwarded task.
			if authorizationCode(remote.Code) {
				a.refreshTrust(ctx)
			}
			return nil, remote
		}
		if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
			// The privileged side may have accepted and started the terminal without its answer
			// reaching us: ask it to close the terminal and answer helper_lost, like a timed-out
			// task.start (doc/design/protocol.md "crh-priv").
			a.log.Warn("the privileged side did not answer pty.open", "terminal", req.PTYID, "err", err)
			go a.closePrivPTY(ch, req.PTYID)
			return nil, &protocol.RemoteError{
				Code:    protocol.CodeHelperLost,
				Message: "the privileged side did not answer pty.open; the terminal was cancelled",
			}
		}
		// A terminal cannot survive the loss of its channel: a broken forward connection closes
		// every terminal it carries, and a helper that failed is reaped. Nothing is left to retry.
		ch.Close()
		return nil, a.channelUnavailable(err)
	}
	t, err := a.pty.mgr.OpenRelay(pty.OpenRequest{
		ID:              req.PTYID,
		Argv:            req.Argv,
		Rows:            uint64(req.Rows),
		Cols:            uint64(req.Cols),
		Privileged:      true,
		ScrollbackBytes: uint64(req.ScrollbackBytes),
	}, relay)
	if err != nil {
		a.unregisterRelayPTY(req.PTYID)
		go a.closePrivPTY(ch, req.PTYID)
		relay.drop()
		return nil, err
	}
	// Output that arrived before the answer is handed to the terminal here.
	relay.attach(t)
	a.wakeStatus()
	return protocol.Deferred{Body: protocol.Empty{}, After: func() { a.startPTYWorker(t, false) }}, nil
}

// alreadyAcceptedTerminal refuses a second pty.open for a held terminal id.
func alreadyAcceptedTerminal(id string) *protocol.RemoteError {
	return &protocol.RemoteError{
		Code:    protocol.CodeAlreadyAccepted,
		Message: "terminal " + id + " was already accepted",
	}
}

// privilegedTerminalUnsupported refuses a privileged pty.open in a mode that has no privileged
// channel: reject and ignore, and an unset mode, which behaves like reject
// (doc/design/pty.md "Privilege").
func (a *Agent) privilegedTerminalUnsupported() *protocol.RemoteError {
	return &protocol.RemoteError{
		Code:    protocol.CodePrivilegedUnsupported,
		Message: "privileged terminals are not supported by this crha",
	}
}

// channelUnavailable describes a privileged channel that was lost while its terminal was being
// accepted. Forward mode keeps the daemon-unreachable error; a native helper that broke is its own
// failure.
func (a *Agent) channelUnavailable(err error) *protocol.RemoteError {
	if a.mode() == config.ModeNative {
		message := "the native helper failed"
		if err != nil {
			message += ": " + err.Error()
		}
		return &protocol.RemoteError{Code: protocol.CodePrivilegedUnavailable, Message: protocol.ErrorMessage(message)}
	}
	return forwardUnavailable(err)
}

// closePrivPTY asks the privileged side to close a terminal whose pty.open answer this side will
// not accept, then releases the channel. It is best effort: a broken forward connection already
// ended every terminal on the daemon, and a dead helper has nothing left to close.
func (a *Agent) closePrivPTY(ch privChannel, id string) {
	ctx, cancel := context.WithTimeout(context.Background(), a.forwardTimeout())
	defer cancel()
	if err := ch.Request(ctx, wire.CmdPTYClose, protocol.PTYClose{PTYID: id, Reason: relayCloseReason}, nil); err != nil {
		a.log.Debug("close a relayed terminal", "terminal", id, "err", err)
	}
	ch.Close()
}

// handlePTYResize applies an explicit size change. Attaching or detaching a viewer never resizes
// a terminal (doc/design/pty.md "crhs").
func (a *Agent) handlePTYResize(_ context.Context, body cbor.RawMessage) (any, error) {
	var req protocol.PTYResize
	if err := protocol.UnmarshalBody(body, &req); err != nil {
		return nil, err
	}
	if err := a.pty.mgr.Resize(req.PTYID, uint64(req.Rows), uint64(req.Cols)); err != nil {
		return nil, err
	}
	return protocol.Empty{}, nil
}

// handlePTYClose drops a terminal. It is idempotent for an unknown id, and the process group is
// closed after the response so a slow hangup does not hold the control connection. No pty.exited
// follows a close crhs asked for (doc/design/pty.md "crha").
func (a *Agent) handlePTYClose(_ context.Context, body cbor.RawMessage) (any, error) {
	var req protocol.PTYClose
	if err := protocol.UnmarshalBody(body, &req); err != nil {
		return nil, err
	}
	t := a.pty.mgr.Drop(req.PTYID)
	if t == nil {
		return protocol.Empty{}, nil
	}
	a.stopPTYWorker(t.ID())
	a.log.Info("terminal closed", "id", t.ID(), "reason", req.Reason)
	go func() {
		if err := t.Close(); err != nil {
			a.log.Warn("close terminal", "id", t.ID(), "err", err)
		}
	}()
	return protocol.Empty{}, nil
}

// beginPTY reports every held terminal after hello and starts a data connection loop for each one
// on this control connection: a running terminal reconnects, and an exited terminal crhs has not
// closed continues from crhs's offset to the end and sends [end] (doc/design/pty.md "Reconnect").
func (a *Agent) beginPTY(ctx context.Context, conn *transport.Conn, peer *protocol.Peer) error {
	if !conn.Negotiated.Has(protocol.CmdPTYOpen) {
		// A node of an older minor, or crhs did not offer terminals: nothing on this connection
		// may use them, and any terminal already held waits for a connection that does.
		return nil
	}
	if conn.Negotiated.Has(protocol.EventPTYList) {
		if err := peer.Emit(protocol.EventPTYList, protocol.PTYList{Terminals: a.pty.mgr.List()}); err != nil {
			return err
		}
	}
	held := a.pty.mgr.Held()
	exited := make([]bool, len(held))
	for i, t := range held {
		exited[i], _ = t.Exit()
	}
	// An exited terminal is served once per control connection, by the fresh loop started below.
	// Stop its previous loop before announcing this connection, so the two cannot both serve it.
	for i, t := range held {
		if exited[i] {
			a.pty.host.Stop(t.ID())
		}
	}
	a.pty.mu.Lock()
	a.pty.ctrl = &ptyControl{ctx: ctx, peer: peer, negotiated: conn.Negotiated}
	a.pty.mu.Unlock()
	a.pty.host.SetControl(&ptyhost.Control{Ctx: ctx, Peer: peer})
	for i, t := range held {
		// A running terminal's waiting worker reuses the wake-up. An exited terminal gets a fresh
		// loop even if the previous one is still finishing.
		a.startPTYWorker(t, exited[i])
	}
	return nil
}

// endPTY stops the terminal data connections of a control connection that is going away. The
// terminals themselves keep running for the next connection.
func (a *Agent) endPTY(peer *protocol.Peer) {
	a.pty.mu.Lock()
	if a.pty.ctrl != nil && a.pty.ctrl.peer == peer {
		a.pty.ctrl = nil
	}
	a.pty.mu.Unlock()
	a.pty.host.ClearControl(peer)
}

// onPTYExit emits pty.exited once for a terminal whose process ended. If no control connection is
// up, or crhs did not negotiate the event, the next pty.list carries the exit state instead.
func (a *Agent) onPTYExit(t *pty.Terminal) {
	a.wakeStatus()
	_, code := t.Exit()
	a.pty.mu.Lock()
	ctrl, closing := a.pty.ctrl, a.pty.closing
	a.pty.mu.Unlock()
	if closing || ctrl == nil || !ctrl.negotiated.Has(protocol.EventPTYExited) {
		return
	}
	reason := protocol.PTYExitReasonExited
	if t.Lost() {
		// A relayed terminal whose privileged mode disappeared reports helper_lost with code -1
		// (doc/design/pty.md "Lifecycle").
		reason = protocol.PTYExitReasonHelperLost
	}
	exited := protocol.PTYExited{
		PTYID:    t.ID(),
		ExitCode: protocol.Int(code),
		Reason:   reason,
	}
	if err := ctrl.peer.Emit(protocol.EventPTYExited, exited); err != nil {
		a.log.Warn("emit pty.exited", "id", t.ID(), "err", err)
	}
}

func (a *Agent) startPTYWorker(t *pty.Terminal, replace bool) {
	a.pty.host.Start(t, replace)
}

func (a *Agent) stopPTYWorker(id string) {
	a.pty.host.Stop(id)
}

// shutdownPTY stops every data connection and closes every terminal, and with it every process
// group, when crha stops (doc/design/pty.md "The terminal object").
func (a *Agent) shutdownPTY() {
	a.pty.mu.Lock()
	a.pty.closing = true
	a.pty.mu.Unlock()
	a.pty.host.Shutdown(10 * time.Second)
	a.pty.mgr.Shutdown()
}
