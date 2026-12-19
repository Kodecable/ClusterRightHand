//go:build !unix

package crhu

import (
	"context"
	"os"
	"time"

	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
	"github.com/Kodecable/ClusterRightHand/client/internal/pty"
)

type localTTYSession struct{}

func openLocalTTY() (*os.File, *struct{}, bool) {
	return nil, nil, false
}

func startLocalTTYAttach(
	_ context.Context,
	_ *os.File,
	_ *struct{},
	_ *pty.Terminal,
	_ bool,
	_ byte,
	_ func(rows, cols protocol.Uint),
	_ func(),
) (*localTTYSession, error) {
	return nil, nil
}

func (s *localTTYSession) EscapeCh() <-chan struct{} { return nil }
func (s *localTTYSession) WaitOutput(time.Duration)  {}
func (s *localTTYSession) Close()                    {}
