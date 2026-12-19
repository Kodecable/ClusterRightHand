package crhu

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"os/signal"
	"os/user"
	"strings"
	"syscall"
)

type confirmResult int

const (
	confirmAccepted confirmResult = iota
	confirmDeclined
	confirmNoTTY
	confirmServerClosed
	confirmTerminated
)

func (gc *guestClient) confirmLocally(ctx context.Context) (confirmResult, string) {
	tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
	if err != nil {
		return confirmNoTTY, ""
	}
	defer tty.Close()

	cwd, _ := os.Getwd()
	currentUser := os.Getenv("USER")
	if u, err := user.Current(); err == nil && u.Username != "" {
		currentUser = u.Username
	}
	cmdDesc := os.Getenv("SHELL")
	if cmdDesc == "" {
		cmdDesc = "/bin/sh"
	}
	if len(gc.opts.localArgv) > 0 {
		cmdDesc = strings.Join(gc.opts.localArgv, " ")
	}
	transportDesc := "TLS (wss://)"
	if gc.opts.invite.insecure {
		transportDesc = "INSECURE (ws://, Noise-encrypted)"
	}

	gc.mu.Lock()
	ptyID := gc.ptyID
	rows := gc.rows
	cols := gc.cols
	gc.mu.Unlock()

	fmt.Fprintf(tty, "\nClusterRightHand Guest Terminal Confirmation\n")
	fmt.Fprintf(tty, "  Server:      %s (key %s)\n", gc.opts.invite.serverAddr, gc.opts.invite.fingerprint)
	fmt.Fprintf(tty, "  Transport:   %s\n", transportDesc)
	fmt.Fprintf(tty, "  Terminal ID: %s (%dx%d)\n", ptyID, rows, cols)
	fmt.Fprintf(tty, "  Command:     %s\n", cmdDesc)
	fmt.Fprintf(tty, "  User / CWD:  %s in %s\n", currentUser, cwd)
	fmt.Fprintf(tty, "  Warning:     The remote crhs session will be able to read and write this terminal.\n")
	fmt.Fprintf(tty, "Start local terminal and connect? [y/N]: ")

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	answerCh := make(chan string, 1)
	go func() {
		reader := bufio.NewReader(tty)
		line, _ := reader.ReadString('\n')
		answerCh <- strings.TrimSpace(strings.ToLower(line))
	}()

	select {
	case ans := <-answerCh:
		if ans == "y" || ans == "yes" {
			return confirmAccepted, ""
		}
		return confirmDeclined, ""
	case reason := <-gc.serverStop:
		fmt.Fprintln(tty)
		return confirmServerClosed, reason
	case <-gc.termDone:
		fmt.Fprintln(tty)
		return confirmTerminated, ""
	case <-sigCh:
		fmt.Fprintln(tty)
		return confirmDeclined, ""
	case <-ctx.Done():
		return confirmDeclined, ""
	}
}
