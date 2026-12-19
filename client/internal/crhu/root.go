// Package crhu defines the crhu command tree: the ClusterRightHand end-user utility
// (offline signing, credential registration, and temporary guest PTY attachment).
package crhu

import (
	"github.com/Kodecable/ClusterRightHand/client/internal/version"
	"github.com/spf13/cobra"
)

// ExitError carries an explicit process exit code for crhu subcommands.
type ExitError struct {
	Code int
	Err  error
}

func (e *ExitError) Error() string {
	if e.Err == nil {
		return ""
	}
	return e.Err.Error()
}

func (e *ExitError) Unwrap() error { return e.Err }

func NewRootCmd() *cobra.Command {
	root := &cobra.Command{
		Use:           "crhu",
		Short:         "ClusterRightHand utility",
		Version:       version.StringFor("crhu"),
		SilenceUsage:  true,
		SilenceErrors: true,
	}
	// --version prints the same line as the version command.
	root.SetVersionTemplate("{{.Version}}\n")
	root.AddCommand(
		newSignCmd(),
		newGrantCmd(),
		newRegisterCmd(),
		newPtyCmd(),
		newVersionCmd(),
	)
	return root
}
