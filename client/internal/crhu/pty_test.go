package crhu

import (
	"bytes"
	"encoding/base64"
	"errors"
	"strings"
	"testing"

	"github.com/Kodecable/ClusterRightHand/client/internal/transport"
)

func TestParseGuestInviteURL(t *testing.T) {
	key := bytes.Repeat([]byte{0x11}, 32)
	secret := bytes.Repeat([]byte{0x22}, 32)
	keyB64 := base64.RawURLEncoding.EncodeToString(key)
	secretB64 := base64.RawURLEncoding.EncodeToString(secret)

	u := "crh+guest://crh.example.com:8443/sub?key=" + keyB64 + "#" + secretB64
	got, err := parseGuestInviteURL(u)
	if err != nil {
		t.Fatalf("parseGuestInviteURL: %v", err)
	}
	if got.controlURL != "wss://crh.example.com:8443/sub/guest" {
		t.Fatalf("controlURL = %q", got.controlURL)
	}
	if got.ptyURL != "wss://crh.example.com:8443/sub/guest/pty" {
		t.Fatalf("ptyURL = %q", got.ptyURL)
	}
	if got.insecure {
		t.Fatal("expected secure")
	}

	uInsecure := "crh+guest+insecure://127.0.0.1:8080?key=" + keyB64 + "#" + secretB64
	got2, err := parseGuestInviteURL(uInsecure)
	if err != nil {
		t.Fatalf("parseGuestInviteURL insecure: %v", err)
	}
	if got2.controlURL != "ws://127.0.0.1:8080/guest" || !got2.insecure {
		t.Fatalf("insecure mismatch: %+v", got2)
	}

	for _, bad := range []string{
		"",
		"https://example.com?key=" + keyB64 + "#" + secretB64,
		"crh+guest://example.com#" + secretB64,
		"crh+guest://example.com?key=" + keyB64,
		"crh+guest://example.com?key=short#" + secretB64,
		"crh+guest://example.com?key=" + keyB64 + "#short",
	} {
		if _, err := parseGuestInviteURL(bad); err == nil {
			t.Errorf("expected error for %q", bad)
		}
	}
}

func TestPtyCmdRequiresURL(t *testing.T) {
	cmd := NewRootCmd()
	cmd.SetArgs([]string{"pty"})
	var stderr bytes.Buffer
	cmd.SetErr(&stderr)
	err := cmd.Execute()
	if err == nil || !strings.Contains(err.Error(), "requires at least 1 arg") {
		t.Fatalf("expected missing arg error, got: %v", err)
	}
}

func TestIsTerminalHandshakeError(t *testing.T) {
	err := &transport.HandshakeError{
		Reason: "missing required command: guest.accept",
		Err:    errors.New("missing required command: guest.accept"),
	}
	terminal, msg := isTerminalHandshakeError(err)
	if !terminal || msg != "missing required command: guest.accept" {
		t.Fatalf("expected terminal handshake error for missing required command, got terminal=%v msg=%q", terminal, msg)
	}
}
