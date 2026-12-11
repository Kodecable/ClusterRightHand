// Package sdnotify sends service lifecycle notifications to systemd.
package sdnotify

import (
	"fmt"
	"log/slog"
	"net"
	"os"
	"strings"
	"time"

	"golang.org/x/sys/unix"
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

// BeginReload announces a local configuration reload and returns its completion notification.
// Complete the cycle even if the configuration is rejected and the running configuration is kept.
func BeginReload(notify func(string), log *slog.Logger) func() {
	if notify == nil {
		return func() {}
	}
	var now unix.Timespec
	if err := unix.ClockGettime(unix.CLOCK_MONOTONIC, &now); err != nil {
		log.Warn("read monotonic clock for systemd reload", "err", err)
		return func() {}
	}
	notify(fmt.Sprintf("RELOADING=1\nMONOTONIC_USEC=%d", now.Nano()/1000))
	return func() { notify("READY=1") }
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
