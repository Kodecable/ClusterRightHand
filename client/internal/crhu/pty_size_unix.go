//go:build unix

package crhu

import (
	"os"

	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
	"golang.org/x/sys/unix"
)

func winsizeFromFD(fd uintptr) (protocol.Uint, protocol.Uint, bool) {
	ws, err := unix.IoctlGetWinsize(int(fd), unix.TIOCGWINSZ)
	if err != nil || ws == nil || ws.Row < 1 || ws.Col < 1 || ws.Row > 1000 || ws.Col > 1000 {
		return 0, 0, false
	}
	return protocol.Uint(ws.Row), protocol.Uint(ws.Col), true
}

func detectLocalTTYSize() (protocol.Uint, protocol.Uint, bool) {
	for _, f := range []*os.File{os.Stdout, os.Stdin, os.Stderr} {
		if f == nil {
			continue
		}
		if r, c, ok := winsizeFromFD(f.Fd()); ok {
			return r, c, true
		}
	}
	if tty, err := os.OpenFile("/dev/tty", os.O_RDONLY, 0); err == nil {
		defer tty.Close()
		if r, c, ok := winsizeFromFD(tty.Fd()); ok {
			return r, c, true
		}
	}
	return 0, 0, false
}
