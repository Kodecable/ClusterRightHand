// Package sdnotify sends service lifecycle notifications to systemd.
package sdnotify

import (
	"fmt"
	"log/slog"
	"net"
	"os"
	"strings"
	"time"
)

const timeout = 250 * time.Millisecond

// FromEnvironment takes NOTIFY_SOCKET out of the environment before crha runs any child process.
// It returns nil outside a service with a notification socket.
func FromEnvironment(log *slog.Logger) func(string) {
	path := os.Getenv("NOTIFY_SOCKET")
	_ = os.Unsetenv("NOTIFY_SOCKET")
	if path == "" {
		return nil
	}
	return func(message string) {
		if err := send(path, message); err != nil {
			log.Warn("systemd notification failed", "err", err)
		}
	}
}

func send(path, message string) error {
	// Go accepts @ as the prefix for a Linux abstract Unix socket address.
	if !strings.HasPrefix(path, "/") && !strings.HasPrefix(path, "@") {
		return fmt.Errorf("invalid NOTIFY_SOCKET Unix address %q", path)
	}
	deadline := time.Now().Add(timeout)
	conn, err := net.DialTimeout("unixgram", path, timeout)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err := conn.SetWriteDeadline(deadline); err != nil {
		return err
	}
	_, err = conn.Write([]byte(message))
	return err
}
