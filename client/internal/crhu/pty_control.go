package crhu

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
	"github.com/Kodecable/ClusterRightHand/client/internal/ptyhost"
	"github.com/Kodecable/ClusterRightHand/client/internal/transport"
	"github.com/Kodecable/ClusterRightHand/client/internal/version"
	"github.com/fxamacker/cbor/v2"
)

func isTerminalHandshakeError(err error) (bool, string) {
	var he *transport.HandshakeError
	if !errors.As(err, &he) {
		return false, ""
	}
	if he.StatusCode == http.StatusNotFound {
		return true, "server version does not support guest terminals (HTTP 404)"
	}
	if he.StatusCode == http.StatusUpgradeRequired {
		return true, he.Error()
	}
	switch he.Reason {
	case "invalid_invite", "unknown_guest", "unsupported_target", "guest_disabled":
		return true, he.Reason
	}
	if strings.HasPrefix(he.Reason, "missing required command") || strings.HasPrefix(he.Reason, "protocol_major mismatch") {
		return true, he.Reason
	}
	return false, ""
}

func (gc *guestClient) dialWithRetry(ctx context.Context, firstClaim bool) (*transport.Conn, error) {
	backoff := 500 * time.Millisecond
	maxBackoff := 10 * time.Second
	var deadline time.Time
	if !firstClaim {
		gc.mu.Lock()
		grace := gc.grace
		gc.mu.Unlock()
		if grace <= 0 {
			grace = 5 * time.Minute
		}
		deadline = time.Now().Add(grace + 5*time.Second)
	}
	for {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		gc.mu.Lock()
		claimed := gc.claimedOnce
		gc.mu.Unlock()

		var secretPtr *[]byte
		if !claimed {
			s := append([]byte(nil), gc.opts.invite.secret...)
			secretPtr = &s
		}
		conn, err := transport.DialGuest(ctx, transport.GuestDialOptions{
			URL:                gc.opts.invite.controlURL,
			InsecureSkipVerify: gc.opts.insecureTLS,
			Identity:           gc.identity,
			ServerPublic:       gc.opts.invite.serverPubKey,
			Init: &protocol.GuestHandshakeInit{
				Targets:     []string{string(protocol.GuestTargetKindPTY)},
				CrhuVersion: version.Version,
				Secret:      secretPtr,
				Hostname:    gc.hostname,
			},
		})
		if err == nil {
			return conn, nil
		}
		if terminal, msg := isTerminalHandshakeError(err); terminal {
			return nil, &ExitError{Code: 3, Err: errors.New(msg)}
		}
		if !deadline.IsZero() && time.Now().After(deadline) {
			return nil, &ExitError{Code: 3, Err: fmt.Errorf("reconnection timed out after grace period: %w", err)}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

func (gc *guestClient) controlLoop(ctx context.Context, firstConn *transport.Conn) {
	conn := firstConn
	for {
		if conn == nil {
			var err error
			conn, err = gc.dialWithRetry(ctx, false)
			if err != nil {
				if ctx.Err() == nil {
					gc.terminate(3, err)
				}
				return
			}
			if !gc.silent.Load() {
				fmt.Fprintln(gc.opts.stderr, "Reconnected to server.")
			}
		}

		peerCtx, peerCancel := context.WithCancel(ctx)
		activeConn := conn
		peer := protocol.NewPeer(
			func(frame []byte) error { return activeConn.Send(peerCtx, frame) },
			activeConn.Negotiated,
			protocol.WithRequestWorker(),
		)
		peer.HandleRequest(protocol.CmdPTYResize, func(_ context.Context, body cbor.RawMessage) (any, error) {
			var req protocol.PTYResize
			if err := protocol.UnmarshalBody(body, &req); err != nil {
				return nil, err
			}
			if !protocol.IsUUID(req.PTYID) || req.PTYID != gc.ptyID {
				return nil, &protocol.RemoteError{Code: protocol.CodeNotFound, Message: "unknown terminal"}
			}
			if err := gc.mgr.Resize(req.PTYID, uint64(req.Rows), uint64(req.Cols)); err != nil {
				return nil, err
			}
			gc.mu.Lock()
			gc.rows = req.Rows
			gc.cols = req.Cols
			gc.mu.Unlock()
			return protocol.Empty{}, nil
		})
		peer.HandleRequest(protocol.CmdPTYClose, func(_ context.Context, body cbor.RawMessage) (any, error) {
			var req protocol.PTYClose
			if err := protocol.UnmarshalBody(body, &req); err != nil {
				return nil, err
			}
			if !protocol.IsUUID(req.PTYID) || req.PTYID != gc.ptyID {
				return protocol.Empty{}, nil
			}
			select {
			case gc.serverStop <- req.Reason:
			default:
			}
			return protocol.Empty{}, nil
		})

		var syncRows, syncCols protocol.Uint
		gc.mu.Lock()
		gc.peer = peer
		gc.conn = activeConn
		if activeConn != firstConn && activeConn.GuestResponse != nil {
			if activeConn.GuestResponse.DisconnectGraceMs > 0 {
				gc.grace = time.Duration(activeConn.GuestResponse.DisconnectGraceMs) * time.Millisecond
			}
			if t := activeConn.GuestResponse.Target.PTY; t != nil {
				if t.Rows != nil && t.Cols != nil && (gc.rows != *t.Rows || gc.cols != *t.Cols) {
					syncRows = *t.Rows
					syncCols = *t.Cols
					gc.rows = *t.Rows
					gc.cols = *t.Cols
				}
				gc.target = t
			}
		}
		phase := gc.phase
		exitCode := gc.exitCode
		declineReason := gc.declineReason
		ptyID := gc.ptyID
		curRows := gc.rows
		curCols := gc.cols
		localAttached := gc.localAttached
		gc.mu.Unlock()

		gc.firstPeerOnce.Do(func() { close(gc.firstPeerReady) })
		gc.host.SetControl(&ptyhost.Control{Ctx: peerCtx, Peer: peer})

		// Resend idempotent state and apply any dimensions updated while offline.
		if activeConn != firstConn {
			if phase == phaseRunning && syncRows > 0 && syncCols > 0 {
				_ = gc.mgr.Resize(ptyID, uint64(syncRows), uint64(syncCols))
			}
			go func() {
				switch phase {
				case phaseRunning:
					_ = peer.Request(peerCtx, protocol.CmdGuestAccept, protocol.GuestAccept{
						TargetID:      ptyID,
						Rows:          curRows,
						Cols:          curCols,
						LocalAttached: localAttached,
					}, nil)
				case phaseExited:
					if err := peer.Request(peerCtx, protocol.CmdGuestAccept, protocol.GuestAccept{
						TargetID:      ptyID,
						Rows:          curRows,
						Cols:          curCols,
						LocalAttached: localAttached,
					}, nil); err == nil {
						_ = peer.Emit(protocol.EventPTYExited, protocol.PTYExited{
							PTYID:    ptyID,
							ExitCode: protocol.Int(exitCode),
							Reason:   protocol.PTYExitReasonExited,
						})
					}
				case phaseDeclined:
					_ = peer.Emit(protocol.EventGuestDecline, protocol.GuestDecline{Reason: declineReason})
				}
			}()
		}

		// Ping keepalive every 25s.
		pingDone := make(chan struct{})
		go func() {
			defer close(pingDone)
			ticker := time.NewTicker(25 * time.Second)
			defer ticker.Stop()
			var seq protocol.Uint = 1
			for {
				select {
				case <-peerCtx.Done():
					return
				case <-ticker.C:
					pctx, pcancel := context.WithTimeout(peerCtx, 10*time.Second)
					var pong protocol.Ping
					err := peer.Request(pctx, protocol.CmdPing, protocol.Ping{Seq: seq}, &pong)
					pcancel()
					if err != nil {
						_ = activeConn.Close("ping failed")
						return
					}
					seq++
				}
			}
		}()

		for {
			frame, err := activeConn.Recv(peerCtx)
			if err != nil {
				peer.Close(err)
				break
			}
			if err := peer.Receive(frame); err != nil {
				peer.Close(err)
				break
			}
		}
		peerCancel()
		<-pingDone
		gc.host.ClearControl(peer)

		gc.mu.Lock()
		if gc.peer == peer {
			gc.peer = nil
			gc.conn = nil
		}
		terminated := gc.terminated
		gc.mu.Unlock()

		_ = activeConn.Close("disconnected")
		conn = nil

		if ctx.Err() != nil || terminated {
			return
		}
		if !gc.silent.Load() {
			fmt.Fprintln(gc.opts.stderr, "Control connection lost; reconnecting...")
		}
	}
}

func (gc *guestClient) sendAcceptAndWait(ctx context.Context) error {
	deadline := time.Now().Add(30 * time.Second)
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		gc.mu.Lock()
		peer := gc.peer
		ptyID := gc.ptyID
		rows := gc.rows
		cols := gc.cols
		localAttached := gc.localAttached
		gc.mu.Unlock()
		if peer != nil {
			rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := peer.Request(rctx, protocol.CmdGuestAccept, protocol.GuestAccept{
				TargetID:      ptyID,
				Rows:          rows,
				Cols:          cols,
				LocalAttached: localAttached,
			}, nil)
			cancel()
			if err == nil {
				return nil
			}
		}
		if time.Now().After(deadline) {
			return errors.New("timed out waiting for guest.accept response")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(150 * time.Millisecond):
		}
	}
}

func (gc *guestClient) emitDecline(reason string) {
	gc.mu.Lock()
	gc.phase = phaseDeclined
	gc.declineReason = reason
	peer := gc.peer
	gc.mu.Unlock()
	if peer != nil {
		_ = peer.Emit(protocol.EventGuestDecline, protocol.GuestDecline{Reason: reason})
		// Give the event a brief moment to be read by crhs before the WebSocket closes.
		time.Sleep(50 * time.Millisecond)
	}
}

func (gc *guestClient) emitExited(code int) {
	gc.mu.Lock()
	if gc.phase == phaseRunning {
		gc.phase = phaseExited
		gc.exitCode = code
	}
	peer := gc.peer
	ptyID := gc.ptyID
	gc.mu.Unlock()
	if peer != nil && ptyID != "" {
		_ = peer.Emit(protocol.EventPTYExited, protocol.PTYExited{
			PTYID:    ptyID,
			ExitCode: protocol.Int(code),
			Reason:   protocol.PTYExitReasonExited,
		})
	}
}

func (gc *guestClient) requestResize(rows, cols protocol.Uint) {
	gc.mu.Lock()
	peer := gc.peer
	conn := gc.conn
	ptyID := gc.ptyID
	curRows := gc.rows
	curCols := gc.cols
	gc.mu.Unlock()
	if peer == nil || conn == nil || ptyID == "" || !conn.Negotiated.Has(protocol.CmdGuestResize) {
		return
	}
	if rows == curRows && cols == curCols {
		return
	}
	rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = peer.Request(rctx, protocol.CmdGuestResize, protocol.GuestResize{
		PTYID: ptyID,
		Rows:  rows,
		Cols:  cols,
	}, nil)
}

func (gc *guestClient) notifyActivity() {
	now := time.Now()
	gc.mu.Lock()
	if now.Sub(gc.lastActivity) < 10*time.Second {
		gc.mu.Unlock()
		return
	}
	gc.lastActivity = now
	peer := gc.peer
	conn := gc.conn
	ptyID := gc.ptyID
	gc.mu.Unlock()
	if peer == nil || conn == nil || ptyID == "" || !conn.Negotiated.Has(protocol.EventGuestActivity) {
		return
	}
	_ = peer.Emit(protocol.EventGuestActivity, protocol.GuestActivity{PTYID: ptyID})
}
