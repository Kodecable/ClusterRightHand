package crhu

import (
	"bufio"
	"errors"
	"fmt"
	"io"

	"github.com/spf13/cobra"
)

type guestPTYOptions struct {
	invite      *parsedInvite
	localArgv   []string
	assumeYes   bool
	insecureTLS bool
	stderr      io.Writer
}

func newPtyCmd() *cobra.Command {
	var (
		assumeYes bool
		tlsVerify string
	)
	cmd := &cobra.Command{
		Use:   "pty (<url> | -) [flags] [--] [command [args...]]",
		Short: "Attach a local PTY to a ClusterRightHand guest terminal invite",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var insecureTLS bool
			switch tlsVerify {
			case "full":
				insecureTLS = false
			case "none":
				insecureTLS = true
			default:
				return &ExitError{Code: 1, Err: fmt.Errorf("invalid --tls-verify=%q (expected full or none)", tlsVerify)}
			}

			rawURL := args[0]
			if rawURL == "-" {
				scanner := bufio.NewScanner(cmd.InOrStdin())
				if !scanner.Scan() {
					if err := scanner.Err(); err != nil {
						return &ExitError{Code: 1, Err: fmt.Errorf("read invite URL from stdin: %w", err)}
					}
					return &ExitError{Code: 1, Err: errors.New("stdin was empty; expected invite URL")}
				}
				rawURL = scanner.Text()
			}
			invite, err := parseGuestInviteURL(rawURL)
			if err != nil {
				return &ExitError{Code: 1, Err: err}
			}
			if invite.insecure {
				fmt.Fprintln(cmd.ErrOrStderr(), "warning: invite uses insecure WebSocket transport (ws://); payload is still Noise-encrypted and authenticated by the server public key")
			}

			localArgv := args[1:]
			return runGuestPTY(cmd.Context(), guestPTYOptions{
				invite:      invite,
				localArgv:   localArgv,
				assumeYes:   assumeYes,
				insecureTLS: insecureTLS,
				stderr:      cmd.ErrOrStderr(),
			})
		},
	}
	cmd.Flags().BoolVarP(&assumeYes, "yes", "y", false, "Skip interactive confirmation prompt")
	cmd.Flags().StringVar(&tlsVerify, "tls-verify", "full", "TLS certificate verification mode: full or none")
	return cmd
}
