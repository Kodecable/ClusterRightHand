package authz

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/mldsa"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"slices"

	"github.com/fxamacker/cbor/v2"

	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
)

// WebAuthn authenticator data flag bits.
const (
	webauthnFlagUP byte = 0x01 // user present
	webauthnFlagUV byte = 0x04 // user verified
)

// COSE key labels (RFC 8152) and values used by WebAuthn.
const (
	coseLabelKty = 1
	coseLabelAlg = 3
	coseLabelCrv = -1
	coseLabelX   = -2
	coseLabelY   = -3
	coseLabelN   = -1
	coseLabelE   = -2
	coseLabelPub = -1

	coseKtyOKP = 1
	coseKtyEC2 = 2
	coseKtyRSA = 3
	coseKtyAKP = 7

	coseAlgES256   = -7
	coseAlgEdDSA   = -8
	coseAlgES384   = -35
	coseAlgMLDSA44 = -48
	coseAlgMLDSA65 = -49
	coseAlgMLDSA87 = -50
	coseAlgRS256   = -257

	coseCrvP256    = 1
	coseCrvP384    = 2
	coseCrvEd25519 = 6
)

// coseDecMode strictly decodes a locally configured COSE public key.
var coseDecMode = func() cbor.DecMode {
	mode, err := cbor.DecOptions{
		DupMapKey:       cbor.DupMapKeyEnforcedAPF,
		IndefLength:     cbor.IndefLengthForbidden,
		TagsMd:          cbor.TagsForbidden,
		IntDec:          cbor.IntDecConvertNone,
		MaxNestedLevels: 16,
	}.DecMode()
	if err != nil {
		panic("authz: build COSE decoder: " + err.Error())
	}
	return mode
}()

// webAuthnClientData is the subset of clientDataJSON the verifier checks.
type webAuthnClientData struct {
	Type        string `json:"type"`
	Challenge   string `json:"challenge"`
	Origin      string `json:"origin"`
	CrossOrigin bool   `json:"crossOrigin"`
}

// VerifyWebAuthn verifies one WebAuthn assertion over payload
// (doc/design/privilege.md "Signing methods"):
//
//   - the assertion's credential id equals the trust key's;
//   - clientDataJSON.type is webauthn.get and its base64url challenge (no padding) is
//     SHA-256("crh-auth-v1\x00" || payload);
//   - origin is in the trust key's origins and crossOrigin is false;
//   - authenticatorData is at least 37 bytes, its rpIdHash is SHA-256(rp_id) and user
//     presence is set;
//   - the COSE key is EC2/P-384 with ES384, EC2/P-256 with ES256, OKP/Ed25519 with EdDSA, RSA with RS256, or
//     AKP with ML-DSA-44, ML-DSA-65 or ML-DSA-87, and the signature verifies over
//     authenticatorData || SHA-256(clientDataJSON).
//
// It reports the authenticator's user-verification flag instead of enforcing it: a trust
// entry's require_uv is one of the checks of Decide's step 7, exactly like the FIDO flags
// of an sk-* SSHSIG signature, so the two signature formats are judged in one place.
func VerifyWebAuthn(payload []byte, signature *protocol.WebAuthnSignature, key *protocol.WebAuthnTrustKey) (userVerified bool, err error) {
	if signature == nil {
		return false, errors.New("authz: webauthn: nil signature")
	}
	if key == nil {
		return false, errors.New("authz: webauthn: nil trust key")
	}
	if len(key.CredentialID) == 0 {
		return false, errors.New("authz: webauthn: trust key has an empty credential id")
	}
	if !bytes.Equal(signature.CredentialID, key.CredentialID) {
		return false, errors.New("authz: webauthn: credential id does not match the trust key")
	}
	if key.RPID == "" {
		return false, errors.New("authz: webauthn: trust key has an empty rp_id")
	}

	var clientData webAuthnClientData
	if err := json.Unmarshal(signature.ClientDataJSON, &clientData); err != nil {
		return false, fmt.Errorf("authz: webauthn: client data: %w", err)
	}
	if clientData.Type != "webauthn.get" {
		return false, fmt.Errorf("authz: webauthn: client data type is %q, want webauthn.get", clientData.Type)
	}
	challenge, err := base64.RawURLEncoding.Strict().DecodeString(clientData.Challenge)
	if err != nil {
		return false, fmt.Errorf("authz: webauthn: challenge is not base64url without padding: %w", err)
	}
	expected := webauthnChallenge(payload)
	if len(challenge) != len(expected) || subtle.ConstantTimeCompare(challenge, expected) != 1 {
		return false, errors.New("authz: webauthn: challenge does not match the authorization payload")
	}
	if !slices.Contains(key.Origins, clientData.Origin) {
		return false, fmt.Errorf("authz: webauthn: origin %q is not trusted", clientData.Origin)
	}
	if clientData.CrossOrigin {
		return false, errors.New("authz: webauthn: crossOrigin is not allowed")
	}

	authenticatorData := signature.AuthenticatorData
	if len(authenticatorData) < 37 {
		return false, fmt.Errorf("authz: webauthn: authenticator data is %d bytes, want at least 37", len(authenticatorData))
	}
	rpIDHash := sha256.Sum256([]byte(key.RPID))
	if !bytes.Equal(authenticatorData[:32], rpIDHash[:]) {
		return false, errors.New("authz: webauthn: rpIdHash does not match the trust key's rp_id")
	}
	flags := authenticatorData[32]
	if flags&webauthnFlagUP == 0 {
		return false, errors.New("authz: webauthn: user presence flag is not set")
	}

	signed := make([]byte, 0, len(authenticatorData)+sha256.Size)
	signed = append(signed, authenticatorData...)
	clientDataHash := sha256.Sum256(signature.ClientDataJSON)
	signed = append(signed, clientDataHash[:]...)

	if err := verifyCOSE(key.COSEKey, signed, signature.Signature); err != nil {
		return false, err
	}
	return flags&webauthnFlagUV != 0, nil
}

// webauthnChallenge is SHA-256("crh-auth-v1\x00" || payload).
func webauthnChallenge(payload []byte) []byte {
	hash := sha256.New()
	hash.Write([]byte(protocol.AuthNamespace))
	hash.Write([]byte{0})
	hash.Write(payload)
	return hash.Sum(nil)
}

// cosePublicKey is a parsed COSE public key: ES384 (EC2/P-384), ES256 (EC2/P-256), EdDSA (OKP/Ed25519),
// RS256 (RSA), or ML-DSA-44/65/87 (AKP). Exactly one of the key fields is set, selected by alg.
type cosePublicKey struct {
	alg   int64
	ecdsa *ecdsa.PublicKey
	ed    ed25519.PublicKey
	rsa   *rsa.PublicKey
	mldsa *mldsa.PublicKey
}

// parseCOSEKey parses and validates a COSE public key. Only the algorithms of
// doc/design/protocol.md are accepted; a mismatched kty, alg or curve is rejected rather than
// reinterpreted.
func parseCOSEKey(coseKey []byte) (cosePublicKey, error) {
	var fields map[int64]cbor.RawMessage
	if err := coseDecMode.Unmarshal(coseKey, &fields); err != nil {
		return cosePublicKey{}, fmt.Errorf("authz: webauthn: parse COSE key: %w", err)
	}
	kty, err := coseInt(fields, coseLabelKty)
	if err != nil {
		return cosePublicKey{}, err
	}
	alg, err := coseInt(fields, coseLabelAlg)
	if err != nil {
		return cosePublicKey{}, err
	}

	switch {
	case kty == coseKtyEC2 && (alg == coseAlgES256 || alg == coseAlgES384):
		crv, err := coseInt(fields, coseLabelCrv)
		if err != nil {
			return cosePublicKey{}, err
		}
		wantCrv := int64(coseCrvP256)
		wantName := "P-256"
		algName := "ES256"
		coordLen := 32
		curve := elliptic.P256()
		if alg == coseAlgES384 {
			wantCrv = coseCrvP384
			wantName = "P-384"
			algName = "ES384"
			coordLen = 48
			curve = elliptic.P384()
		}
		if crv != wantCrv {
			return cosePublicKey{}, fmt.Errorf("authz: webauthn: %s key has curve %d, want %s", algName, crv, wantName)
		}
		x, err := coseBytes(fields, coseLabelX)
		if err != nil {
			return cosePublicKey{}, err
		}
		y, err := coseBytes(fields, coseLabelY)
		if err != nil {
			return cosePublicKey{}, err
		}
		if len(x) != coordLen || len(y) != coordLen {
			return cosePublicKey{}, fmt.Errorf("authz: webauthn: %s coordinates are not %d bytes", wantName, coordLen)
		}
		publicKey := &ecdsa.PublicKey{
			Curve: curve,
			X:     new(big.Int).SetBytes(x),
			Y:     new(big.Int).SetBytes(y),
		}
		if !publicKey.Curve.IsOnCurve(publicKey.X, publicKey.Y) {
			return cosePublicKey{}, fmt.Errorf("authz: webauthn: %s point is not on the curve", wantName)
		}
		return cosePublicKey{alg: alg, ecdsa: publicKey}, nil

	case kty == coseKtyOKP && alg == coseAlgEdDSA:
		crv, err := coseInt(fields, coseLabelCrv)
		if err != nil {
			return cosePublicKey{}, err
		}
		if crv != coseCrvEd25519 {
			return cosePublicKey{}, fmt.Errorf("authz: webauthn: EdDSA key has curve %d, want Ed25519", crv)
		}
		x, err := coseBytes(fields, coseLabelX)
		if err != nil {
			return cosePublicKey{}, err
		}
		if len(x) != ed25519.PublicKeySize {
			return cosePublicKey{}, fmt.Errorf("authz: webauthn: Ed25519 public key is %d bytes, want %d", len(x), ed25519.PublicKeySize)
		}
		return cosePublicKey{alg: alg, ed: ed25519.PublicKey(x)}, nil

	case kty == coseKtyRSA && alg == coseAlgRS256:
		modulus, err := coseBytes(fields, coseLabelN)
		if err != nil {
			return cosePublicKey{}, err
		}
		exponent, err := coseBytes(fields, coseLabelE)
		if err != nil {
			return cosePublicKey{}, err
		}
		n := new(big.Int).SetBytes(modulus)
		e := new(big.Int).SetBytes(exponent)
		if n.Sign() <= 0 {
			return cosePublicKey{}, errors.New("authz: webauthn: RSA modulus is not positive")
		}
		if !e.IsInt64() || e.Int64() < 3 || e.Int64()%2 == 0 {
			return cosePublicKey{}, errors.New("authz: webauthn: RSA exponent is invalid")
		}
		return cosePublicKey{alg: alg, rsa: &rsa.PublicKey{N: n, E: int(e.Int64())}}, nil

	case kty == coseKtyAKP && (alg == coseAlgMLDSA44 || alg == coseAlgMLDSA65 || alg == coseAlgMLDSA87):
		pub, err := coseBytes(fields, coseLabelPub)
		if err != nil {
			return cosePublicKey{}, err
		}
		var params mldsa.Parameters
		switch alg {
		case coseAlgMLDSA44:
			params = mldsa.MLDSA44()
		case coseAlgMLDSA65:
			params = mldsa.MLDSA65()
		case coseAlgMLDSA87:
			params = mldsa.MLDSA87()
		}
		publicKey, err := mldsa.NewPublicKey(params, pub)
		if err != nil {
			return cosePublicKey{}, fmt.Errorf("authz: webauthn: ML-DSA public key: %w", err)
		}
		return cosePublicKey{alg: alg, mldsa: publicKey}, nil

	default:
		return cosePublicKey{}, fmt.Errorf("authz: webauthn: unsupported COSE key (kty %d, alg %d)", kty, alg)
	}
}

// ValidateCOSEKey reports whether coseKey is a COSE public key this package can verify
// with. The configuration loader rejects a privileged.toml whose key cannot be used
// instead of failing at every assertion.
func ValidateCOSEKey(coseKey []byte) error {
	_, err := parseCOSEKey(coseKey)
	return err
}

// verifyCOSE parses a COSE public key and verifies a WebAuthn assertion signature over
// signed.
func verifyCOSE(coseKey, signed, signature []byte) error {
	key, err := parseCOSEKey(coseKey)
	if err != nil {
		return err
	}
	switch key.alg {
	case coseAlgES256:
		digest := sha256.Sum256(signed)
		if !ecdsa.VerifyASN1(key.ecdsa, digest[:], signature) {
			return errors.New("authz: webauthn: ES256 signature did not verify")
		}
	case coseAlgES384:
		digest := sha512.Sum384(signed)
		if !ecdsa.VerifyASN1(key.ecdsa, digest[:], signature) {
			return errors.New("authz: webauthn: ES384 signature did not verify")
		}
	case coseAlgEdDSA:
		if !ed25519.Verify(key.ed, signed, signature) {
			return errors.New("authz: webauthn: EdDSA signature did not verify")
		}
	case coseAlgRS256:
		digest := sha256.Sum256(signed)
		if err := rsa.VerifyPKCS1v15(key.rsa, crypto.SHA256, digest[:], signature); err != nil {
			return fmt.Errorf("authz: webauthn: RS256 signature did not verify: %w", err)
		}
	case coseAlgMLDSA44, coseAlgMLDSA65, coseAlgMLDSA87:
		if err := mldsa.Verify(key.mldsa, signed, signature, nil); err != nil {
			return fmt.Errorf("authz: webauthn: ML-DSA signature did not verify: %w", err)
		}
	default:
		return fmt.Errorf("authz: webauthn: unsupported COSE algorithm %d", key.alg)
	}
	return nil
}

func coseInt(fields map[int64]cbor.RawMessage, label int64) (int64, error) {
	raw, ok := fields[label]
	if !ok {
		return 0, fmt.Errorf("authz: webauthn: COSE key has no label %d", label)
	}
	var value int64
	if err := coseDecMode.Unmarshal(raw, &value); err != nil {
		return 0, fmt.Errorf("authz: webauthn: COSE label %d: %w", label, err)
	}
	return value, nil
}

func coseBytes(fields map[int64]cbor.RawMessage, label int64) ([]byte, error) {
	raw, ok := fields[label]
	if !ok {
		return nil, fmt.Errorf("authz: webauthn: COSE key has no label %d", label)
	}
	var value []byte
	if err := coseDecMode.Unmarshal(raw, &value); err != nil {
		return nil, fmt.Errorf("authz: webauthn: COSE label %d: %w", label, err)
	}
	return value, nil
}
