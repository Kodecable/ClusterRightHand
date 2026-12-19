package protocol

import "fmt"

const (
	MaxGuestCommands      = 64
	MaxGuestTargets       = 8
	MaxCrhuVersionBytes   = 64
	GuestSecretBytes      = 32
	MaxGuestHostnameBytes = 255
)

const (
	GuestDeclineUserDeclined = "user_declined"
	GuestDeclineSpawnFailed  = "spawn_failed"
	GuestDeclineNoTTY        = "no_tty"
)

// GuestAccept is the guest.accept request body (crhu -> crhs).
type GuestAccept struct {
	_             struct{} `cbor:",toarray"`
	TargetID      string
	Rows          Uint
	Cols          Uint
	LocalAttached bool
}

// MarshalCBOR encodes GuestAccept, validating TargetID as a canonical lowercase UUID.
func (g GuestAccept) MarshalCBOR() ([]byte, error) {
	if !IsUUID(g.TargetID) {
		return nil, fmt.Errorf("guest.accept: target_id %q is not a canonical lowercase UUID", g.TargetID)
	}
	type raw GuestAccept
	return Marshal(raw(g))
}

// UnmarshalCBOR decodes GuestAccept, validating TargetID as a canonical lowercase UUID.
func (g *GuestAccept) UnmarshalCBOR(data []byte) error {
	type raw GuestAccept
	var r raw
	if err := UnmarshalBody(data, &r); err != nil {
		return err
	}
	if !IsUUID(r.TargetID) {
		return fmt.Errorf("guest.accept: target_id %q is not a canonical lowercase UUID", r.TargetID)
	}
	*g = GuestAccept(r)
	return nil
}

// GuestDecline is the guest.decline event body (crhu -> crhs).
type GuestDecline struct {
	_      struct{} `cbor:",toarray"`
	Reason string
}

// GuestResize is the guest.resize optional request body (crhu -> crhs).
type GuestResize struct {
	_     struct{} `cbor:",toarray"`
	PTYID string
	Rows  Uint
	Cols  Uint
}

// MarshalCBOR encodes GuestResize, validating PTYID as a canonical lowercase UUID.
func (g GuestResize) MarshalCBOR() ([]byte, error) {
	if !IsUUID(g.PTYID) {
		return nil, fmt.Errorf("guest.resize: pty_id %q is not a canonical lowercase UUID", g.PTYID)
	}
	type raw GuestResize
	return Marshal(raw(g))
}

// UnmarshalCBOR decodes GuestResize, validating PTYID as a canonical lowercase UUID.
func (g *GuestResize) UnmarshalCBOR(data []byte) error {
	type raw GuestResize
	var r raw
	if err := UnmarshalBody(data, &r); err != nil {
		return err
	}
	if !IsUUID(r.PTYID) {
		return fmt.Errorf("guest.resize: pty_id %q is not a canonical lowercase UUID", r.PTYID)
	}
	*g = GuestResize(r)
	return nil
}

// GuestActivity is the guest.activity optional event body (crhu -> crhs).
type GuestActivity struct {
	_     struct{} `cbor:",toarray"`
	PTYID string
}

// MarshalCBOR encodes GuestActivity, validating PTYID as a canonical lowercase UUID.
func (g GuestActivity) MarshalCBOR() ([]byte, error) {
	if !IsUUID(g.PTYID) {
		return nil, fmt.Errorf("guest.activity: pty_id %q is not a canonical lowercase UUID", g.PTYID)
	}
	type raw GuestActivity
	return Marshal(raw(g))
}

// UnmarshalCBOR decodes GuestActivity, validating PTYID as a canonical lowercase UUID.
func (g *GuestActivity) UnmarshalCBOR(data []byte) error {
	type raw GuestActivity
	var r raw
	if err := UnmarshalBody(data, &r); err != nil {
		return err
	}
	if !IsUUID(r.PTYID) {
		return fmt.Errorf("guest.activity: pty_id %q is not a canonical lowercase UUID", r.PTYID)
	}
	*g = GuestActivity(r)
	return nil
}

// GuestTargetKind is a GuestTarget union tag.
type GuestTargetKind string

const (
	GuestTargetKindPTY GuestTargetKind = "pty"
)

// GuestTargetPTY is the "pty" branch of GuestTarget. Nil Rows/Cols mean the creator did not
// specify an explicit size, so crhu may pick its local TTY size (falling back to 24x80).
type GuestTargetPTY struct {
	_               struct{} `cbor:",toarray"`
	PTYID           string
	Rows            *Uint
	Cols            *Uint
	ScrollbackBytes Uint
}

// MarshalCBOR encodes GuestTargetPTY, validating PTYID as a canonical lowercase UUID.
func (t GuestTargetPTY) MarshalCBOR() ([]byte, error) {
	if !IsUUID(t.PTYID) {
		return nil, fmt.Errorf("guest target pty: pty_id %q is not a canonical lowercase UUID", t.PTYID)
	}
	type raw GuestTargetPTY
	return Marshal(raw(t))
}

// UnmarshalCBOR decodes GuestTargetPTY, validating PTYID as a canonical lowercase UUID.
func (t *GuestTargetPTY) UnmarshalCBOR(data []byte) error {
	type raw GuestTargetPTY
	var r raw
	if err := UnmarshalBody(data, &r); err != nil {
		return err
	}
	if !IsUUID(r.PTYID) {
		return fmt.Errorf("guest target pty: pty_id %q is not a canonical lowercase UUID", r.PTYID)
	}
	*t = GuestTargetPTY(r)
	return nil
}

// GuestTarget is the discriminated union in GuestHandshakeResponse.
type GuestTarget struct {
	Kind GuestTargetKind
	PTY  *GuestTargetPTY
}

var guestTargetUnion = newUnion("guest target",
	unionPtr[GuestTarget]("pty", func(t *GuestTarget) **GuestTargetPTY { return &t.PTY }),
)

// MarshalCBOR encodes GuestTarget as [tag, body].
func (t GuestTarget) MarshalCBOR() ([]byte, error) {
	return guestTargetUnion.marshal(t, string(t.Kind))
}

// UnmarshalCBOR decodes [tag, body] into the matching GuestTarget branch.
func (t *GuestTarget) UnmarshalCBOR(data []byte) error {
	tag, err := guestTargetUnion.unmarshal(data, t)
	if err != nil {
		return err
	}
	t.Kind = GuestTargetKind(tag)
	return nil
}

// GuestHandshakeInit is the Noise IK message 1 payload on /guest (crhu -> crhs).
type GuestHandshakeInit struct {
	_             struct{} `cbor:",toarray"`
	ProtocolMajor Uint
	ProtocolMinor Uint
	Commands      []string
	Targets       []string
	CrhuVersion   string
	ClientTimeMs  Int
	Secret        *[]byte
	Hostname      string
}

func validateGuestHandshakeInit(g *GuestHandshakeInit) error {
	if len(g.Commands) > MaxGuestCommands {
		return fmt.Errorf("guest handshake init: commands has %d items, max %d", len(g.Commands), MaxGuestCommands)
	}
	if len(g.Targets) > MaxGuestTargets {
		return fmt.Errorf("guest handshake init: targets has %d items, max %d", len(g.Targets), MaxGuestTargets)
	}
	if len(g.CrhuVersion) > MaxCrhuVersionBytes {
		return fmt.Errorf("guest handshake init: crhu_version exceeds %d bytes", MaxCrhuVersionBytes)
	}
	if g.Secret != nil && len(*g.Secret) != GuestSecretBytes {
		return fmt.Errorf("guest handshake init: secret must be %d bytes, got %d", GuestSecretBytes, len(*g.Secret))
	}
	if len(g.Hostname) > MaxGuestHostnameBytes {
		return fmt.Errorf("guest handshake init: hostname exceeds %d bytes", MaxGuestHostnameBytes)
	}
	return nil
}

// MarshalCBOR encodes GuestHandshakeInit after checking field bounds.
func (g GuestHandshakeInit) MarshalCBOR() ([]byte, error) {
	if err := validateGuestHandshakeInit(&g); err != nil {
		return nil, err
	}
	type raw GuestHandshakeInit
	return Marshal(raw(g))
}

// UnmarshalCBOR decodes GuestHandshakeInit and checks field bounds.
func (g *GuestHandshakeInit) UnmarshalCBOR(data []byte) error {
	type raw GuestHandshakeInit
	var r raw
	if err := UnmarshalBody(data, &r); err != nil {
		return err
	}
	v := GuestHandshakeInit(r)
	if err := validateGuestHandshakeInit(&v); err != nil {
		return err
	}
	*g = v
	return nil
}

// GuestHandshakeResponse is the Noise IK message 2 payload on /guest (crhs -> crhu).
type GuestHandshakeResponse struct {
	_                 struct{} `cbor:",toarray"`
	ProtocolMajor     Uint
	ProtocolMinor     Uint
	Commands          []string
	ConnectionID      string
	ServerTimeMs      Int
	GuestID           string
	DisconnectGraceMs Uint
	Target            GuestTarget
}
