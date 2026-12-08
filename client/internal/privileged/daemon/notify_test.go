package daemon

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/audit"
	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/config"
)

func TestRunNotifiesAfterSocketSetup(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "priv.sock")
	log, err := audit.Open(filepath.Join(dir, "audit.jsonl"), audit.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var messages []string
	server, err := New(&config.Config{Socket: path, StateDir: filepath.Join(dir, "state")}, Options{
		Log: log,
		Notify: func(message string) {
			messages = append(messages, message)
			if message == "READY=1" {
				info, err := os.Stat(path)
				if err != nil || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm() != 0o660 {
					t.Errorf("socket at READY = %v, %v, want socket mode 0660", info, err)
				}
			}
			cancel()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := server.Run(ctx); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(messages, []string{"READY=1", "STOPPING=1"}) {
		t.Fatalf("notifications = %q", messages)
	}
}
