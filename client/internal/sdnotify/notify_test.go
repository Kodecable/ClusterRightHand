package sdnotify

import (
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestFromEnvironment(t *testing.T) {
	for name, address := range map[string]string{
		"filesystem": filepath.Join(t.TempDir(), "notify.sock"),
		"abstract":   "@crha-notify-test-" + strconv.Itoa(os.Getpid()),
	} {
		t.Run(name, func(t *testing.T) {
			listener, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: address, Net: "unixgram"})
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			t.Setenv("NOTIFY_SOCKET", address)
			notify := FromEnvironment(slog.Default())
			if notify == nil {
				t.Fatal("missing notifier")
			}
			if _, ok := os.LookupEnv("NOTIFY_SOCKET"); ok {
				t.Fatal("NOTIFY_SOCKET would be inherited by child processes")
			}
			const want = "READY=1\nSTATUS=Connecting, 0 task(s) received, 0 task(s) running, 0 pty(s) running."
			notify(want)
			if err := listener.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}
			buf := make([]byte, 256)
			n, _, err := listener.ReadFromUnix(buf)
			if err != nil || string(buf[:n]) != want {
				t.Fatalf("notification = %q, %v, want %q", buf[:n], err, want)
			}
		})
	}
}

func TestFromEnvironmentWithoutSocket(t *testing.T) {
	t.Setenv("NOTIFY_SOCKET", "")
	if FromEnvironment(slog.Default()) != nil {
		t.Fatal("a process without a notification socket must run without a notifier")
	}
}
