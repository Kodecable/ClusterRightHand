// Package ptyhost manages terminal data-connection workers shared by crha and crhu:
// dialing /agent/pty or /guest/pty, offset-based byte stream continuation, backoff redial,
// and control-connection change awareness.
package ptyhost

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
	"github.com/Kodecable/ClusterRightHand/client/internal/pty"
)

const (
	DefaultMinBackoff = time.Second
	DefaultMaxBackoff = 30 * time.Second
)

var (
	errPeerEnded  = errors.New("crhs ended the terminal data connection")
	errStreamLost = errors.New("the terminal byte stream was lost")
)

// DataConn is the encrypted frame connection carried by a terminal data WebSocket.
type DataConn interface {
	Send(ctx context.Context, frame []byte) error
	Recv(ctx context.Context) ([]byte, error)
	Close(reason string) error
}

// DialFunc opens a terminal data connection and returns crhs's outputReceived offset.
type DialFunc func(ctx context.Context, ptyID string, inputReceived uint64) (DataConn, uint64, error)

// Control represents the currently active control connection.
type Control struct {
	Ctx  context.Context
	Peer *protocol.Peer
}

// Options configures a Host.
type Options struct {
	Dial       DialFunc
	Logger     *slog.Logger
	MinBackoff time.Duration
	MaxBackoff time.Duration
}

type worker struct {
	term   *pty.Terminal
	cancel context.CancelFunc
	done   chan struct{}
}

// Host owns data-connection worker loops for one or more terminals.
type Host struct {
	dial       DialFunc
	log        *slog.Logger
	minBackoff time.Duration
	maxBackoff time.Duration

	root   context.Context
	cancel context.CancelFunc

	mu      sync.Mutex
	ctrl    *Control
	workers map[string]*worker
	wake    chan struct{}
}

// New creates a Host with the given options.
func New(opts Options) *Host {
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.MinBackoff <= 0 {
		opts.MinBackoff = DefaultMinBackoff
	}
	if opts.MaxBackoff <= 0 {
		opts.MaxBackoff = DefaultMaxBackoff
	}
	root, cancel := context.WithCancel(context.Background())
	return &Host{
		dial:       opts.Dial,
		log:        opts.Logger,
		minBackoff: opts.MinBackoff,
		maxBackoff: opts.MaxBackoff,
		root:       root,
		cancel:     cancel,
		workers:    map[string]*worker{},
		wake:       make(chan struct{}),
	}
}

// SetControl announces a newly established control connection and wakes all workers.
func (h *Host) SetControl(ctrl *Control) {
	h.mu.Lock()
	h.ctrl = ctrl
	h.wakeLocked()
	h.mu.Unlock()
}

// ClearControl clears the current control connection if it matches peer.
func (h *Host) ClearControl(peer *protocol.Peer) {
	h.mu.Lock()
	if h.ctrl != nil && h.ctrl.Peer == peer {
		h.ctrl = nil
	}
	h.wakeLocked()
	h.mu.Unlock()
}

// Start begins a data-connection loop for t. If replace is true, any existing worker for t.ID() is cancelled.
func (h *Host) Start(t *pty.Terminal, replace bool) {
	if h.dial == nil {
		return
	}
	h.mu.Lock()
	if old := h.workers[t.ID()]; old != nil {
		if old.term == t && !replace {
			h.mu.Unlock()
			return
		}
		old.cancel()
	}
	ctx, cancel := context.WithCancel(h.root)
	w := &worker{term: t, cancel: cancel, done: make(chan struct{})}
	h.workers[t.ID()] = w
	h.mu.Unlock()
	go func() {
		defer close(w.done)
		defer h.forget(t.ID(), w)
		h.workerLoop(ctx, w)
	}()
}

// Stop cancels the worker for id, if any.
func (h *Host) Stop(id string) {
	h.mu.Lock()
	w := h.workers[id]
	h.mu.Unlock()
	if w != nil {
		w.cancel()
	}
}

// Wait blocks until the worker for id exits (e.g. after sending [end]) or ctx expires.
func (h *Host) Wait(ctx context.Context, id string) bool {
	h.mu.Lock()
	w := h.workers[id]
	h.mu.Unlock()
	if w == nil {
		return true
	}
	select {
	case <-w.done:
		return true
	case <-ctx.Done():
		return false
	}
}

// Shutdown cancels all workers and waits up to timeout for them to finish.
func (h *Host) Shutdown(timeout time.Duration) {
	h.cancel()
	h.mu.Lock()
	workers := make([]*worker, 0, len(h.workers))
	for _, w := range h.workers {
		workers = append(workers, w)
	}
	h.mu.Unlock()
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	deadline := time.After(timeout)
	for _, w := range workers {
		select {
		case <-w.done:
		case <-deadline:
			h.log.Warn("terminal data connection did not stop", "id", w.term.ID())
		}
	}
}

func (h *Host) forget(id string, w *worker) {
	h.mu.Lock()
	if h.workers[id] == w {
		delete(h.workers, id)
	}
	h.mu.Unlock()
}

func (h *Host) control() *Control {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.ctrl
}

func (h *Host) controlOrWake() (*Control, <-chan struct{}) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.ctrl, h.wake
}

func (h *Host) wakeChan() <-chan struct{} {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.wake
}

func (h *Host) wakeLocked() {
	close(h.wake)
	h.wake = make(chan struct{})
}

type serveResult int

const (
	serveDropped serveResult = iota
	serveEnded
	serveControlLost
	servePeerEnded
)

func (h *Host) workerLoop(ctx context.Context, w *worker) {
	backoff := h.minBackoff
	failing := false
	for {
		if ctx.Err() != nil {
			return
		}
		select {
		case <-w.term.Gone():
			return
		default:
		}
		ctrl, wake := h.controlOrWake()
		if ctrl == nil {
			if !h.waitEvent(ctx, w.term, wake) {
				return
			}
			continue
		}
		res, err := h.serveData(ctx, ctrl, w.term, func() {
			if failing {
				h.log.Info("terminal data connection recovered", "id", w.term.ID())
				failing = false
				backoff = h.minBackoff
			}
		})
		switch res {
		case serveEnded:
			return
		case serveControlLost:
			continue
		case servePeerEnded:
			if !h.waitControlChange(ctx, w.term, ctrl) {
				return
			}
		case serveDropped:
			if !failing {
				h.log.Warn("terminal data connection failed", "id", w.term.ID(), "err", err)
				failing = true
			}
			if !h.waitBackoff(ctx, w.term, backoff) {
				return
			}
			backoff = min(backoff*2, h.maxBackoff)
		}
	}
}

func (h *Host) waitEvent(ctx context.Context, t *pty.Terminal, wake <-chan struct{}) bool {
	select {
	case <-ctx.Done():
		return false
	case <-t.Gone():
		return false
	case <-wake:
		return true
	}
}

func (h *Host) waitControlChange(ctx context.Context, t *pty.Terminal, ctrl *Control) bool {
	for {
		current, wake := h.controlOrWake()
		if current != ctrl {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-t.Gone():
			return false
		case <-wake:
		}
	}
}

func (h *Host) waitBackoff(ctx context.Context, t *pty.Terminal, delay time.Duration) bool {
	wake := h.wakeChan()
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.Gone():
		return false
	case <-timer.C:
		return true
	case <-wake:
		return true
	}
}

func (h *Host) serveData(ctx context.Context, ctrl *Control, t *pty.Terminal, connected func()) (serveResult, error) {
	actx, cancel := context.WithCancel(ctrl.Ctx)
	defer cancel()
	go func() {
		select {
		case <-ctx.Done():
			cancel()
		case <-t.Gone():
			cancel()
		case <-actx.Done():
		}
	}()

	conn, outOff, err := h.dial(actx, t.ID(), t.InputReceived())
	if err != nil {
		if terminalGone(t) || h.attemptLost(actx, ctrl) {
			return serveControlLost, err
		}
		return serveDropped, err
	}
	defer func() { _ = conn.Close("terminal data connection closed") }()
	connected()

	start, end := t.Ring().Range()
	if outOff < start || outOff > end {
		_ = writeDataFrame(actx, conn, protocol.DataFrame{Kind: protocol.DataFrameAbort, Code: protocol.PTYStreamLost})
		return serveDropped, errStreamLost
	}

	recvErr := make(chan error, 1)
	go func() { recvErr <- recvInput(actx, conn, t) }()
	sendErr := make(chan error, 1)
	go func() { sendErr <- sendOutput(actx, conn, t, outOff) }()
	select {
	case err := <-sendErr:
		if err == nil {
			return serveEnded, nil
		}
		return h.attemptResult(actx, ctrl, t, err)
	case err := <-recvErr:
		if errors.Is(err, errPeerEnded) {
			return servePeerEnded, nil
		}
		return h.attemptResult(actx, ctrl, t, err)
	}
}

func (h *Host) attemptLost(actx context.Context, ctrl *Control) bool {
	return actx.Err() != nil && (ctrl.Ctx.Err() != nil || h.control() != ctrl)
}

func (h *Host) attemptResult(actx context.Context, ctrl *Control, t *pty.Terminal, err error) (serveResult, error) {
	if errors.Is(err, errPeerEnded) {
		return servePeerEnded, nil
	}
	if terminalGone(t) || h.attemptLost(actx, ctrl) {
		return serveControlLost, err
	}
	return serveDropped, err
}

func terminalGone(t *pty.Terminal) bool {
	select {
	case <-t.Gone():
		return true
	default:
		return false
	}
}

func sendOutput(ctx context.Context, conn DataConn, t *pty.Terminal, off uint64) error {
	for {
		data, ok, wake := t.Ring().ReadAtOrWake(off, protocol.DataChunkBytes)
		if !ok {
			_ = writeDataFrame(ctx, conn, protocol.DataFrame{Kind: protocol.DataFrameAbort, Code: protocol.PTYStreamLost})
			return errStreamLost
		}
		if len(data) > 0 {
			if err := writeDataFrame(ctx, conn, protocol.DataFrame{Kind: protocol.DataFrameData, Bytes: data}); err != nil {
				return err
			}
			off += uint64(len(data))
			continue
		}
		if t.Ended() {
			return writeDataFrame(ctx, conn, protocol.DataFrame{Kind: protocol.DataFrameEnd})
		}
		select {
		case <-wake:
		case <-t.OutputDone():
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func recvInput(ctx context.Context, conn DataConn, t *pty.Terminal) error {
	for {
		frame, err := readDataFrame(ctx, conn)
		if err != nil {
			return err
		}
		switch frame.Kind {
		case protocol.DataFrameData:
			if len(frame.Bytes) == 0 {
				continue
			}
			if _, err := t.Write(frame.Bytes); err != nil {
				return err
			}
		case protocol.DataFrameEnd, protocol.DataFrameAbort:
			return errPeerEnded
		default:
			return fmt.Errorf("unknown terminal data frame %q", frame.Kind)
		}
	}
}

func writeDataFrame(ctx context.Context, conn DataConn, frame protocol.DataFrame) error {
	raw, err := protocol.Marshal(frame)
	if err != nil {
		return err
	}
	return conn.Send(ctx, raw)
}

func readDataFrame(ctx context.Context, conn DataConn) (protocol.DataFrame, error) {
	raw, err := conn.Recv(ctx)
	if err != nil {
		return protocol.DataFrame{}, err
	}
	var frame protocol.DataFrame
	if err := protocol.Unmarshal(raw, &frame); err != nil {
		return protocol.DataFrame{}, err
	}
	return frame, nil
}
