package crhu

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/Kodecable/ClusterRightHand/client/internal/noise"
	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
	"github.com/Kodecable/ClusterRightHand/client/internal/pty"
	"github.com/Kodecable/ClusterRightHand/client/internal/ptyhost"
	"github.com/Kodecable/ClusterRightHand/client/internal/transport"
)

type guestLocalPhase int

const (
	phaseConfirming guestLocalPhase = iota
	phaseRunning
	phaseExited
	phaseDeclined
)

const (
	defaultGuestRows protocol.Uint = 24
	defaultGuestCols protocol.Uint = 80
)

type guestClient struct {
	opts     guestPTYOptions
	identity noise.Keypair
	hostname string
	mgr      *pty.Manager
	host     *ptyhost.Host

	mu            sync.Mutex
	phase         guestLocalPhase
	claimedOnce   bool
	ptyID         string
	target        *protocol.GuestTargetPTY
	rows          protocol.Uint
	cols          protocol.Uint
	localAttached bool
	grace         time.Duration
	peer          *protocol.Peer
	conn          *transport.Conn
	exitCode      int
	declineReason string
	terminated    bool
	lastActivity  time.Time

	silent atomic.Bool

	termDone       chan struct{}
	termCode       int
	termErr        error
	termOnce       sync.Once
	serverStop     chan string
	childExit      chan int
	firstPeerReady chan struct{}
	firstPeerOnce  sync.Once
}

func runGuestPTY(parentCtx context.Context, opts guestPTYOptions) error {
	identity, err := noise.GenerateKeypair()
	if err != nil {
		return &ExitError{Code: 1, Err: fmt.Errorf("generate ephemeral keypair: %w", err)}
	}
	hostname, _ := os.Hostname()
	if len(hostname) > protocol.MaxGuestHostnameBytes {
		hostname = hostname[:protocol.MaxGuestHostnameBytes]
	}

	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	gc := &guestClient{
		opts:           opts,
		identity:       identity,
		hostname:       hostname,
		termDone:       make(chan struct{}),
		serverStop:     make(chan string, 1),
		childExit:      make(chan int, 1),
		firstPeerReady: make(chan struct{}),
	}

	silentLog := slog.New(slog.NewTextHandler(io.Discard, nil))
	gc.mgr = pty.NewManager(pty.Options{
		EnvBuilder: pty.InheritEnvBuilder,
		Logger:     silentLog,
		OnExit: func(t *pty.Terminal) {
			_, code := t.Exit()
			gc.mu.Lock()
			if gc.phase == phaseRunning {
				gc.phase = phaseExited
				gc.exitCode = code
			}
			gc.mu.Unlock()
			select {
			case gc.childExit <- code:
			default:
			}
		},
	})

	gc.host = ptyhost.New(ptyhost.Options{
		Logger:     silentLog,
		MinBackoff: 500 * time.Millisecond,
		MaxBackoff: 10 * time.Second,
		Dial: func(dctx context.Context, ptyID string, inputReceived uint64) (ptyhost.DataConn, uint64, error) {
			return transport.DialPTY(dctx, transport.PTYDialOptions{
				URL:                opts.invite.ptyURL,
				InsecureSkipVerify: opts.insecureTLS,
				Identity:           gc.identity,
				ServerPublic:       opts.invite.serverPubKey,
				PTYID:              ptyID,
				InputReceived:      inputReceived,
				ProloguePrefix:     protocol.GuestPTYNoiseProloguePrefix,
			})
		},
	})

	// Initial claim handshake (retried with secret on transient errors; terminal errors exit 3).
	firstConn, err := gc.dialWithRetry(ctx, true)
	if err != nil {
		var exitErr *ExitError
		if errors.As(err, &exitErr) {
			return exitErr
		}
		return &ExitError{Code: 3, Err: err}
	}
	resp := firstConn.GuestResponse
	if resp == nil || resp.Target.Kind != protocol.GuestTargetKindPTY || resp.Target.PTY == nil {
		_ = firstConn.Close("unsupported target")
		return &ExitError{Code: 3, Err: errors.New("server returned unsupported guest target")}
	}
	rows, cols := resolveInitialGuestSize(resp.Target.PTY)
	gc.mu.Lock()
	gc.claimedOnce = true
	gc.ptyID = resp.Target.PTY.PTYID
	gc.target = resp.Target.PTY
	gc.rows = rows
	gc.cols = cols
	gc.grace = time.Duration(resp.DisconnectGraceMs) * time.Millisecond
	if gc.grace <= 0 {
		gc.grace = 5 * time.Minute
	}
	gc.mu.Unlock()

	// Start control loop in background so reconnects work during confirmation and running.
	// A single defer stops and drains the control loop on every exit path.
	ctrlDone := make(chan struct{})
	go func() {
		defer close(ctrlDone)
		gc.controlLoop(ctx, firstConn)
	}()
	defer func() {
		cancel()
		<-ctrlDone
	}()

	// Wait until the first control Peer is initialized and registered before confirming or spawning,
	// so decline events and inbound pty.close commands cannot race with peer setup.
	select {
	case <-gc.firstPeerReady:
	case <-gc.termDone:
		return gc.terminatedResult()
	case <-ctx.Done():
		return &ExitError{Code: 1, Err: ctx.Err()}
	}

	// Confirmation step (unless --yes).
	if !opts.assumeYes {
		confirmRes, stopReason := gc.confirmLocally(ctx)
		switch confirmRes {
		case confirmAccepted:
		case confirmServerClosed:
			fmt.Fprintf(opts.stderr, "Terminal closed by server (%s).\n", stopReason)
			gc.terminate(0, nil)
			return nil
		case confirmTerminated:
			return gc.terminatedResult()
		default:
			reason := protocol.GuestDeclineUserDeclined
			code := 1
			if confirmRes == confirmNoTTY {
				reason = protocol.GuestDeclineNoTTY
				code = 2
			}
			gc.emitDecline(reason)
			if confirmRes == confirmNoTTY {
				return &ExitError{Code: code, Err: errors.New("no interactive TTY available (pass --yes to skip confirmation)")}
			}
			return &ExitError{Code: code, Err: errors.New("declined by user")}
		}
	}

	// Re-check terminal state right before spawning so we never launch a local process after the server closed or timed out.
	select {
	case reason := <-gc.serverStop:
		fmt.Fprintf(opts.stderr, "Terminal closed by server (%s).\n", reason)
		gc.terminate(0, nil)
		return nil
	case <-gc.termDone:
		return gc.terminatedResult()
	case <-ctx.Done():
		return &ExitError{Code: 1, Err: ctx.Err()}
	default:
	}

	// Open local /dev/tty before guest.accept so crhs knows whether a real local TTY is attached.
	ttyFile, origTermios, hasLocalTTY := openLocalTTY()
	if opts.noAttach && hasLocalTTY {
		_ = ttyFile.Close()
		ttyFile, origTermios, hasLocalTTY = nil, nil, false
	}
	defer func() {
		if ttyFile != nil {
			_ = ttyFile.Close()
		}
	}()

	// Spawn local PTY process.
	gc.mu.Lock()
	target := gc.target
	ptyID := gc.ptyID
	spawnRows := gc.rows
	spawnCols := gc.cols
	gc.localAttached = hasLocalTTY
	gc.mu.Unlock()
	t, err := gc.mgr.Open(pty.OpenRequest{
		ID:              ptyID,
		Argv:            opts.localArgv,
		Rows:            uint64(spawnRows),
		Cols:            uint64(spawnCols),
		ScrollbackBytes: uint64(target.ScrollbackBytes),
	})
	if err != nil {
		gc.emitDecline(protocol.GuestDeclineSpawnFailed)
		return &ExitError{Code: 1, Err: fmt.Errorf("spawn failed: %w", err)}
	}

	gc.mu.Lock()
	if gc.phase != phaseExited {
		gc.phase = phaseRunning
	}
	gc.mu.Unlock()

	// Send guest.accept command and wait for response before dialing /guest/pty.
	if err := gc.sendAcceptAndWait(ctx); err != nil {
		gc.mgr.Close(ptyID)
		return &ExitError{Code: 3, Err: fmt.Errorf("guest.accept failed: %w", err)}
	}

	// Now start /guest/pty data worker.
	gc.host.Start(t, false)
	if hasLocalTTY && opts.escapeEnabled {
		fmt.Fprintf(opts.stderr, "Connected. Escape character is '%s'.\n", opts.escapeDisplay)
	} else {
		fmt.Fprintf(opts.stderr, "Connected.\n")
	}

	var localSession *localTTYSession
	if hasLocalTTY {
		s, err := startLocalTTYAttach(
			ctx,
			ttyFile,
			origTermios,
			t,
			opts.escapeEnabled,
			opts.escapeByte,
			gc.requestResize,
			gc.notifyActivity,
		)
		if err != nil {
			fmt.Fprintf(opts.stderr, "warning: could not attach local terminal: %v\n", err)
			gc.mu.Lock()
			gc.localAttached = false
			gc.mu.Unlock()
			// Notify crhs that local attach failed so the headless emulator resumes answering terminal queries.
			rctx, rcancel := context.WithTimeout(ctx, 5*time.Second)
			_ = gc.sendAcceptAndWait(rctx)
			rcancel()
		} else {
			// Ownership of ttyFile transferred to localSession.
			ttyFile = nil
			localSession = s
			gc.silent.Store(true)
		}
	}
	restoreLocalTTY := func() {
		if localSession != nil {
			localSession.Close()
			localSession = nil
		}
		gc.silent.Store(false)
	}
	defer restoreLocalTTY()

	// Listen for local SIGINT/SIGTERM while running.
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	select {
	case code := <-gc.childExit:
		localSession.WaitOutput(500 * time.Millisecond)
		restoreLocalTTY()
		fmt.Fprintf(opts.stderr, "\nChild process exited with code %d, closing guest terminal.\n", code)
		// Wait up to 10s for ptyhost to flush remaining output and [end].
		flushCtx, flushCancel := context.WithTimeout(ctx, 10*time.Second)
		gc.host.Wait(flushCtx, ptyID)
		flushCancel()
		gc.emitExited(code)
		// Wait briefly for server pty.close or short timeout so pty.exited flushes cleanly.
		select {
		case <-gc.serverStop:
		case <-time.After(1500 * time.Millisecond):
		}
		gc.terminate(0, nil)
		if code != 0 {
			return &ExitError{Code: code}
		}
		return nil

	case <-localSession.EscapeCh():
		restoreLocalTTY()
		fmt.Fprintf(opts.stderr, "\nEscape character detected, closing guest terminal.\n")
		gc.emitExited(0)
		select {
		case <-gc.serverStop:
		case <-time.After(1500 * time.Millisecond):
		}
		gc.terminate(0, nil)
		return nil

	case reason := <-gc.serverStop:
		restoreLocalTTY()
		fmt.Fprintf(opts.stderr, "\nTerminal closed by server (%s).\n", reason)
		gc.terminate(0, nil)
		return nil

	case sig := <-sigCh:
		exitCode := 130
		if sig == syscall.SIGTERM {
			exitCode = 143
		}
		restoreLocalTTY()
		fmt.Fprintf(opts.stderr, "\nReceived %s, closing guest terminal.\n", sig)
		// Emit pty.exited before mgr.Close suppresses OnExit so crhs does not wait out disconnect grace.
		gc.emitExited(exitCode)
		select {
		case <-gc.serverStop:
		case <-time.After(1500 * time.Millisecond):
		}
		gc.terminate(exitCode, nil)
		return &ExitError{Code: exitCode}

	case <-gc.termDone:
		restoreLocalTTY()
		return gc.terminatedResult()
	}
}

func resolveInitialGuestSize(target *protocol.GuestTargetPTY) (protocol.Uint, protocol.Uint) {
	if target != nil && target.Rows != nil && target.Cols != nil && *target.Rows > 0 && *target.Cols > 0 {
		return *target.Rows, *target.Cols
	}
	if r, c, ok := detectLocalTTYSize(); ok {
		return r, c
	}
	return defaultGuestRows, defaultGuestCols
}

func (gc *guestClient) terminatedResult() error {
	if gc.termCode != 0 {
		return &ExitError{Code: gc.termCode, Err: gc.termErr}
	}
	return nil
}

func (gc *guestClient) terminate(code int, err error) {
	gc.termOnce.Do(func() {
		gc.mu.Lock()
		gc.terminated = true
		ptyID := gc.ptyID
		gc.mu.Unlock()
		if ptyID != "" {
			gc.mgr.Close(ptyID)
		}
		gc.host.Shutdown(10 * time.Second)
		gc.termCode = code
		gc.termErr = err
		close(gc.termDone)
	})
}
