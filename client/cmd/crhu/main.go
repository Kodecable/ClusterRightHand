package main

import (
	"errors"
	"fmt"
	"os"

	"github.com/Kodecable/ClusterRightHand/client/internal/crhu"
)

func main() {
	if err := crhu.NewRootCmd().Execute(); err != nil {
		var exitErr *crhu.ExitError
		if errors.As(err, &exitErr) {
			if exitErr.Err != nil {
				fmt.Fprintln(os.Stderr, "crhu:", exitErr.Err)
			}
			os.Exit(exitErr.Code)
		}
		fmt.Fprintln(os.Stderr, "crhu:", err)
		os.Exit(1)
	}
}
