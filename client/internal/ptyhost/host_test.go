package ptyhost

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
	"github.com/Kodecable/ClusterRightHand/client/internal/pty"
)

type fakeBackend struct {
	mu      sync.Mutex
	written bytes.Buffer
	closed  bool
}

func (b *fakeBackend) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.written.Write(p)
}

func (b *fakeBackend) Resize(uint16, uint16) error { return nil }
func (b *fakeBackend) Close() error {
	b.mu.Lock()
	b.closed = true
	b.mu.Unlock()
	return nil
}

func (b *fakeBackend) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]byte(nil), b.written.Bytes()...)
}

type fakeDataConn struct {
	mu      sync.Mutex
	sent    chan []byte
	recv    chan []byte
	closed  chan struct{}
	closeOp sync.Once
}

func newFakeDataConn() *fakeDataConn {
	return &fakeDataConn{
		sent:   make(chan []byte, 32),
		recv:   make(chan []byte, 32),
		closed: make(chan struct{}),
	}
}

func (c *fakeDataConn) Send(ctx context.Context, frame []byte) error {
	cp := append([]byte(nil), frame...)
	select {
	case <-c.closed:
		return errors.New("closed")
	case <-ctx.Done():
		return ctx.Err()
	case c.sent <- cp:
		return nil
	}
}

func (c *fakeDataConn) Recv(ctx context.Context) ([]byte, error) {
	select {
	case <-c.closed:
		return nil, io.EOF
	case <-ctx.Done():
		return nil, ctx.Err()
	case raw := <-c.recv:
		return raw, nil
	}
}

func (c *fakeDataConn) Close(string) error {
	c.closeOp.Do(func() { close(c.closed) })
	return nil
}

func (c *fakeDataConn) pushFrame(t *testing.T, f protocol.DataFrame) {
	t.Helper()
	raw, err := protocol.Marshal(f)
	if err != nil {
		t.Fatalf("marshal frame: %v", err)
	}
	c.recv <- raw
}

func (c *fakeDataConn) popFrame(t *testing.T) protocol.DataFrame {
	t.Helper()
	select {
	case raw := <-c.sent:
		var f protocol.DataFrame
		if err := protocol.Unmarshal(raw, &f); err != nil {
			t.Fatalf("unmarshal frame: %v", err)
		}
		return f
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for data frame")
		return protocol.DataFrame{}
	}
}

func openRelayTerminal(t *testing.T, id string) (*pty.Manager, *pty.Terminal, *fakeBackend) {
	t.Helper()
	mgr := pty.NewManager(pty.Options{
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	backend := &fakeBackend{}
	term, err := mgr.OpenRelay(pty.OpenRequest{
		ID:              id,
		Rows:            24,
		Cols:            80,
		ScrollbackBytes: 64 * 1024,
	}, backend)
	if err != nil {
		t.Fatalf("OpenRelay: %v", err)
	}
	t.Cleanup(func() { mgr.Close(id) })
	return mgr, term, backend
}

func TestHostBidirectionalAndEnd(t *testing.T) {
	const id = "11111111-1111-4111-8111-111111111111"
	_, term, backend := openRelayTerminal(t, id)
	conn := newFakeDataConn()

	host := New(Options{
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		MinBackoff: 10 * time.Millisecond,
		MaxBackoff: 50 * time.Millisecond,
		Dial: func(ctx context.Context, ptyID string, inputReceived uint64) (DataConn, uint64, error) {
			if ptyID != id || inputReceived != 0 {
				t.Errorf("unexpected dial args: id=%s input=%d", ptyID, inputReceived)
			}
			return conn, 0, nil
		},
	})
	defer host.Shutdown(2 * time.Second)

	ctrlCtx, ctrlCancel := context.WithCancel(context.Background())
	defer ctrlCancel()
	peer := protocol.NewPeer(func([]byte) error { return nil }, protocol.NewSet())
	host.SetControl(&Control{Ctx: ctrlCtx, Peer: peer})
	host.Start(term, false)

	// Push output from terminal -> data conn.
	term.Feed([]byte("hello-pty"))
	f := conn.popFrame(t)
	if f.Kind != protocol.DataFrameData || string(f.Bytes) != "hello-pty" {
		t.Fatalf("unexpected output frame: %+v", f)
	}

	// Push input from data conn -> terminal backend.
	conn.pushFrame(t, protocol.DataFrame{Kind: protocol.DataFrameData, Bytes: []byte("input-data")})
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if string(backend.Bytes()) == "input-data" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if string(backend.Bytes()) != "input-data" {
		t.Fatalf("backend got %q, want %q", backend.Bytes(), "input-data")
	}

	// End terminal -> host emits [end] and worker exits.
	term.End(0, false)
	endFrame := conn.popFrame(t)
	if endFrame.Kind != protocol.DataFrameEnd {
		t.Fatalf("expected [end] frame, got %+v", endFrame)
	}
	waitCtx, waitCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer waitCancel()
	if !host.Wait(waitCtx, id) {
		t.Fatal("worker did not exit after [end]")
	}
}

func TestHostReconnectAndOffsetContinuation(t *testing.T) {
	const id = "22222222-2222-4222-8222-222222222222"
	_, term, _ := openRelayTerminal(t, id)

	conn1 := newFakeDataConn()
	conn2 := newFakeDataConn()
	var dials atomic.Int32

	host := New(Options{
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		MinBackoff: 10 * time.Millisecond,
		MaxBackoff: 50 * time.Millisecond,
		Dial: func(ctx context.Context, ptyID string, inputReceived uint64) (DataConn, uint64, error) {
			n := dials.Add(1)
			if n == 1 {
				return conn1, 0, nil
			}
			// Simulate crhs having received the first 5 bytes ("hello").
			return conn2, 5, nil
		},
	})
	defer host.Shutdown(2 * time.Second)

	ctrlCtx, ctrlCancel := context.WithCancel(context.Background())
	defer ctrlCancel()
	peer := protocol.NewPeer(func([]byte) error { return nil }, protocol.NewSet())
	host.SetControl(&Control{Ctx: ctrlCtx, Peer: peer})
	host.Start(term, false)

	term.Feed([]byte("hello"))
	f1 := conn1.popFrame(t)
	if string(f1.Bytes) != "hello" {
		t.Fatalf("first frame = %q, want hello", f1.Bytes)
	}

	// Drop first data connection and feed more bytes while disconnected.
	_ = conn1.Close("drop")
	term.Feed([]byte("-world"))

	// Second connection should resume from offset 5 and only send "-world".
	f2 := conn2.popFrame(t)
	if f2.Kind != protocol.DataFrameData || string(f2.Bytes) != "-world" {
		t.Fatalf("resumed frame = %+v, want -world", f2)
	}
}

func TestHostStreamLostAborts(t *testing.T) {
	const id = "33333333-3333-4333-8333-333333333333"
	_, term, _ := openRelayTerminal(t, id)
	conn := newFakeDataConn()

	host := New(Options{
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		MinBackoff: 10 * time.Millisecond,
		MaxBackoff: 50 * time.Millisecond,
		Dial: func(ctx context.Context, ptyID string, inputReceived uint64) (DataConn, uint64, error) {
			// Return an out-of-range offset (> end=0).
			return conn, 999, nil
		},
	})
	defer host.Shutdown(2 * time.Second)

	ctrlCtx, ctrlCancel := context.WithCancel(context.Background())
	defer ctrlCancel()
	peer := protocol.NewPeer(func([]byte) error { return nil }, protocol.NewSet())
	host.SetControl(&Control{Ctx: ctrlCtx, Peer: peer})
	host.Start(term, false)

	f := conn.popFrame(t)
	if f.Kind != protocol.DataFrameAbort || f.Code != protocol.PTYStreamLost {
		t.Fatalf("expected [abort, stream_lost], got %+v", f)
	}
}
