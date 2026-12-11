package units

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/Kodecable/ClusterRightHand/client/internal/config"
)

// Runner runs a program to completion and returns its output; it fails when the program does.
type Runner func(ctx context.Context, name string, args ...string) ([]byte, error)

// SupportsNotifyReload queries the running manager for a service property introduced alongside
// Type=notify-reload in systemd 253. An unavailable manager or property selects the older unit type.
func SupportsNotifyReload(ctx context.Context, run Runner) bool {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	output, err := run(ctx, "systemctl", "--system", "show", "--property=ReloadSignal", "--value", "systemd-journald.service")
	return err == nil && strings.TrimSpace(string(output)) != ""
}

// Systemctl runs systemctl with args.
func Systemctl(ctx context.Context, run Runner, args ...string) error {
	output, err := run(ctx, "systemctl", args...)
	if err != nil {
		return fmt.Errorf("systemctl %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(output)))
	}
	return nil
}

// Present lists the units crha may run whose files are in Dir below root, in start order. They are
// the ones to stop before crha's files change: the privileged mode keeps writing its state while it
// runs, so both must be gone first.
func Present(root string) []string {
	var out []string
	for _, name := range Names(config.ModeForward) {
		if _, err := os.Stat(filepath.Join(root, Dir, name)); err == nil {
			out = append(out, name)
		}
	}
	return out
}

// Stop stops names together.
func Stop(ctx context.Context, run Runner, names []string) error {
	if len(names) == 0 {
		return nil
	}
	return Systemctl(ctx, run, append([]string{"stop"}, names...)...)
}

// Start starts names one at a time in order, the privileged mode before crha, as the packages do. A unit
// that fails to start does not keep the next one stopped: crha in forward mode retries its privileged
// side, and a unit that is gone must not leave crha down.
func Start(ctx context.Context, run Runner, names []string) error {
	var errs []error
	for _, name := range names {
		if err := Systemctl(ctx, run, "start", name); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
