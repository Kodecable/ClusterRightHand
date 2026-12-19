package crhu

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"strings"

	"github.com/Kodecable/ClusterRightHand/client/internal/noise"
	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
)

type parsedInvite struct {
	controlURL   string
	ptyURL       string
	serverAddr   string
	insecure     bool
	serverPubKey []byte
	fingerprint  string
	secret       []byte
}

func parseGuestInviteURL(raw string) (*parsedInvite, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, errors.New("invite URL is empty")
	}
	var wsScheme string
	var insecure bool
	var normalized string
	switch {
	case strings.HasPrefix(raw, "crh+guest://"):
		wsScheme = "wss"
		normalized = "https://" + strings.TrimPrefix(raw, "crh+guest://")
	case strings.HasPrefix(raw, "crh+guest+insecure://"):
		wsScheme = "ws"
		insecure = true
		normalized = "http://" + strings.TrimPrefix(raw, "crh+guest+insecure://")
	default:
		return nil, errors.New("invite URL must start with crh+guest:// or crh+guest+insecure://")
	}
	u, err := url.Parse(normalized)
	if err != nil {
		return nil, fmt.Errorf("invalid invite URL: %w", err)
	}
	if u.Host == "" {
		return nil, errors.New("invite URL is missing host")
	}
	keyParam := u.Query().Get("key")
	if keyParam == "" {
		return nil, errors.New("invite URL is missing ?key=<serverPubKey>")
	}
	serverPub, err := base64.RawURLEncoding.DecodeString(keyParam)
	if err != nil {
		return nil, fmt.Errorf("invalid server public key in invite URL: %w", err)
	}
	if len(serverPub) != noise.KeyLen {
		return nil, fmt.Errorf("server public key must be %d bytes, got %d", noise.KeyLen, len(serverPub))
	}
	if u.Fragment == "" {
		return nil, errors.New("invite URL is missing #<secret>")
	}
	secret, err := base64.RawURLEncoding.DecodeString(u.Fragment)
	if err != nil {
		return nil, fmt.Errorf("invalid secret in invite URL: %w", err)
	}
	if len(secret) != protocol.GuestSecretBytes {
		return nil, fmt.Errorf("invite secret must be %d bytes, got %d", protocol.GuestSecretBytes, len(secret))
	}
	prefix := strings.TrimRight(u.Path, "/")
	sum := sha256.Sum256(serverPub)
	return &parsedInvite{
		controlURL:   fmt.Sprintf("%s://%s%s/guest", wsScheme, u.Host, prefix),
		ptyURL:       fmt.Sprintf("%s://%s%s/guest/pty", wsScheme, u.Host, prefix),
		serverAddr:   u.Host + prefix,
		insecure:     insecure,
		serverPubKey: serverPub,
		fingerprint:  hex.EncodeToString(sum[:8]),
		secret:       secret,
	}, nil
}
