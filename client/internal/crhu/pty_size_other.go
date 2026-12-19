//go:build !unix

package crhu

import "github.com/Kodecable/ClusterRightHand/client/internal/protocol"

func detectLocalTTYSize() (protocol.Uint, protocol.Uint, bool) {
	return 0, 0, false
}
