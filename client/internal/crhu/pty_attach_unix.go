//go:build unix

package crhu

import (
	"bytes"
	"context"
	"os"
	"os/signal"
	"sync"
	"time"

	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
	"github.com/Kodecable/ClusterRightHand/client/internal/pty"
	"golang.org/x/sys/unix"
)

type localTTYSession struct {
	tty        *os.File
	orig       *unix.Termios
	restoreMu  sync.Mutex
	restored   bool
	escapeCh   chan struct{}
	outputDone chan struct{}
	cancel     context.CancelFunc
}

// openLocalTTY opens /dev/tty if available and verifies it is a terminal.
func openLocalTTY() (*os.File, *unix.Termios, bool) {
	tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
	if err != nil {
		return nil, nil, false
	}
	orig, err := unix.IoctlGetTermios(int(tty.Fd()), ioctlGetTermios)
	if err != nil {
		_ = tty.Close()
		return nil, nil, false
	}
	return tty, orig, true
}

func makeRawTermios(orig *unix.Termios) unix.Termios {
	raw := *orig
	// Standard POSIX cfmakeraw flags.
	raw.Iflag &^= unix.IGNBRK | unix.BRKINT | unix.PARMRK | unix.ISTRIP | unix.INLCR | unix.IGNCR | unix.ICRNL | unix.IXON
	raw.Oflag &^= unix.OPOST
	raw.Lflag &^= unix.ECHO | unix.ECHONL | unix.ICANON | unix.ISIG | unix.IEXTEN
	raw.Cflag &^= unix.CSIZE | unix.PARENB
	raw.Cflag |= unix.CS8
	raw.Cc[unix.VMIN] = 1
	raw.Cc[unix.VTIME] = 0
	return raw
}

func startLocalTTYAttach(
	parentCtx context.Context,
	tty *os.File,
	orig *unix.Termios,
	t *pty.Terminal,
	escapeEnabled bool,
	escapeByte byte,
	onResize func(rows, cols protocol.Uint),
	onActivity func(),
) (*localTTYSession, error) {
	raw := makeRawTermios(orig)
	if err := unix.IoctlSetTermios(int(tty.Fd()), ioctlSetTermios, &raw); err != nil {
		_ = tty.Close()
		return nil, err
	}

	ctx, cancel := context.WithCancel(parentCtx)
	s := &localTTYSession{
		tty:        tty,
		orig:       orig,
		escapeCh:   make(chan struct{}, 1),
		outputDone: make(chan struct{}),
		cancel:     cancel,
	}

	// Output loop: stream PTY ring bytes directly to /dev/tty with zero network round-trip.
	go func() {
		defer close(s.outputDone)
		var off uint64
		for {
			data, ok, wake := t.Ring().ReadAtOrWake(off, 4096)
			if !ok {
				// Ring wrapped ahead of local reader; jump to current start.
				start, _ := t.Ring().Range()
				off = start
				continue
			}
			if len(data) > 0 {
				if _, err := tty.Write(data); err != nil {
					return
				}
				off += uint64(len(data))
				continue
			}
			if t.Ended() {
				return
			}
			select {
			case <-wake:
			case <-t.OutputDone():
			case <-ctx.Done():
				return
			}
		}
	}()

	// Input loop: read raw keystrokes from /dev/tty, detect escape byte, forward to WriteLocal.
	go func() {
		buf := make([]byte, 1024)
		for {
			n, err := tty.Read(buf)
			if n > 0 {
				chunk := buf[:n]
				if escapeEnabled {
					if idx := bytes.IndexByte(chunk, escapeByte); idx >= 0 {
						if idx > 0 {
							_, _ = t.WriteLocal(chunk[:idx])
						}
						select {
						case s.escapeCh <- struct{}{}:
						default:
						}
						return
					}
				}
				if _, werr := t.WriteLocal(chunk); werr != nil {
					return
				}
				if onActivity != nil {
					onActivity()
				}
			}
			if err != nil {
				return
			}
		}
	}()

	// SIGWINCH watcher: debounce 100ms and ask crhs to resize (crhs remains size authority).
	go func() {
		winch := make(chan os.Signal, 1)
		signal.Notify(winch, unix.SIGWINCH)
		defer signal.Stop(winch)
		var timer *time.Timer
		var timerCh <-chan time.Time
		for {
			select {
			case <-ctx.Done():
				if timer != nil {
					timer.Stop()
				}
				return
			case <-winch:
				if timer == nil {
					timer = time.NewTimer(100 * time.Millisecond)
				} else {
					timer.Reset(100 * time.Millisecond)
				}
				timerCh = timer.C
			case <-timerCh:
				timerCh = nil
				if r, c, ok := winsizeFromFD(tty.Fd()); ok && onResize != nil {
					onResize(r, c)
				}
			}
		}
	}()

	return s, nil
}

func (s *localTTYSession) EscapeCh() <-chan struct{} {
	if s == nil {
		return nil
	}
	return s.escapeCh
}

func (s *localTTYSession) WaitOutput(timeout time.Duration) {
	if s == nil {
		return
	}
	select {
	case <-s.outputDone:
	case <-time.After(timeout):
	}
}

func (s *localTTYSession) Close() {
	if s == nil {
		return
	}
	s.restoreMu.Lock()
	if s.restored {
		s.restoreMu.Unlock()
		return
	}
	s.restored = true
	s.restoreMu.Unlock()

	s.cancel()
	_ = unix.IoctlSetTermios(int(s.tty.Fd()), ioctlSetTermios, s.orig)
	_ = s.tty.Close()
}
