package crhu

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/spf13/cobra"
)

type guestPTYOptions struct {
	invite        *parsedInvite
	localArgv     []string
	assumeYes     bool
	insecureTLS   bool
	noAttach      bool
	escapeEnabled bool
	escapeByte    byte
	escapeDisplay string
	stderr        io.Writer
}

// parseEscapeChar parses a telnet-style escape key specification:
// "^]" (default, 0x1d), "^A".."^_", "^?" (0x7f), a single ASCII character, or "" / "none" to disable.
func parseEscapeChar(spec string) (enabled bool, b byte, display string, err error) {
	if spec == "" || strings.EqualFold(spec, "none") {
		return false, 0, "", nil
	}
	if len(spec) == 2 && spec[0] == '^' {
		c := spec[1]
		if c >= 'a' && c <= 'z' {
			c = c - 'a' + 'A'
		}
		if c == '?' {
			return true, 0x7f, "^?", nil
		}
		if c >= '@' && c <= '_' {
			return true, c - '@', "^" + string(c), nil
		}
		return false, 0, "", fmt.Errorf("invalid escape character %q (expected ^@, ^A..^Z, ^[, ^\\, ^], ^^, ^_, ^?, or a single ASCII character)", spec)
	}
	if len(spec) == 1 && spec[0] < 0x80 {
		return true, spec[0], spec, nil
	}
	return false, 0, "", fmt.Errorf("invalid escape character %q (expected ^X or a single ASCII character)", spec)
}

func newPtyCmd() *cobra.Command {
	var (
		assumeYes  bool
		tlsVerify  string
		noAttach   bool
		escapeSpec string
		noEscape   bool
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

			var (
				escapeEnabled bool
				escapeByte    byte
				escapeDisplay string
			)
			if !noEscape {
				var err error
				escapeEnabled, escapeByte, escapeDisplay, err = parseEscapeChar(escapeSpec)
				if err != nil {
					return &ExitError{Code: 1, Err: err}
				}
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
				invite:        invite,
				localArgv:     localArgv,
				assumeYes:     assumeYes,
				insecureTLS:   insecureTLS,
				noAttach:      noAttach,
				escapeEnabled: escapeEnabled,
				escapeByte:    escapeByte,
				escapeDisplay: escapeDisplay,
				stderr:        cmd.ErrOrStderr(),
			})
		},
	}
	cmd.Flags().BoolVarP(&assumeYes, "yes", "y", false, "Skip interactive confirmation prompt")
	cmd.Flags().StringVar(&tlsVerify, "tls-verify", "full", "TLS certificate verification mode: full or none")
	cmd.Flags().BoolVar(&noAttach, "no-attach", false, "Do not attach the local terminal for interactive I/O")
	cmd.Flags().StringVarP(&escapeSpec, "escape", "e", "^]", "Escape character to exit local attach (e.g. ^], ^a, none)")
	cmd.Flags().BoolVarP(&noEscape, "no-escape", "E", false, "Disable the escape character in local attach mode")
	return cmd
}
