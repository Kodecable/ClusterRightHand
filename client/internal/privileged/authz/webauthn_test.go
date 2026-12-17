package authz

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/mldsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"testing"

	"github.com/fxamacker/cbor/v2"

	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
)

func webauthnTrust(t *testing.T, vector *webauthnVector) *protocol.WebAuthnTrustKey {
	t.Helper()
	return &protocol.WebAuthnTrustKey{
		CredentialID: decodeHex(t, vector.Trust.CredentialIDHex),
		COSEKey:      decodeHex(t, vector.Trust.COSEKeyHex),
		RPID:         vector.Trust.RPID,
		Origins:      vector.Trust.Origins,
	}
}

func webauthnSignature(t *testing.T, vector *webauthnVector) *protocol.WebAuthnSignature {
	t.Helper()
	return &protocol.WebAuthnSignature{
		CredentialID:      decodeHex(t, vector.Signature.CredentialIDHex),
		AuthenticatorData: decodeHex(t, vector.Signature.AuthenticatorDataHex),
		ClientDataJSON:    []byte(vector.Signature.ClientDataJSON),
		Signature:         decodeHex(t, vector.Signature.SignatureHex),
	}
}

func TestWebAuthnVectors(t *testing.T) {
	fixture := readM4CryptoFixture(t)
	if len(fixture.WebAuthn) == 0 {
		t.Fatal("fixture has no webauthn vectors")
	}
	for i := range fixture.WebAuthn {
		vector := &fixture.WebAuthn[i]
		t.Run(vector.ID, func(t *testing.T) {
			payload := decodeHex(t, vector.PayloadHex)
			userVerified, err := VerifyWebAuthn(payload, webauthnSignature(t, vector), webauthnTrust(t, vector))
			// User verification is not a signature error any more; a trust entry that
			// requires it is checked by Decide's step 7, so the vector is accepted only
			// when the flag satisfies require_uv as well.
			valid := err == nil && (!vector.Trust.RequireUV || userVerified)
			if vector.Valid && !valid {
				t.Fatalf("rejected: %s: %v (user verified %v)", vector.Description, err, userVerified)
			}
			if !vector.Valid && valid {
				t.Fatalf("accepted: %s", vector.Description)
			}
		})
	}
}

// TestWebAuthnRejectsMismatchedCOSEKeys checks that a COSE key is never reinterpreted
// under a different kty, alg or curve.
func TestWebAuthnRejectsMismatchedCOSEKeys(t *testing.T) {
	fixture := readM4CryptoFixture(t)
	var es256 *webauthnVector
	for i := range fixture.WebAuthn {
		if fixture.WebAuthn[i].ID == "webauthn.es256" {
			es256 = &fixture.WebAuthn[i]
			break
		}
	}
	if es256 == nil {
		t.Fatal("fixture has no webauthn.es256 vector")
	}
	payload := decodeHex(t, es256.PayloadHex)
	signature := webauthnSignature(t, es256)

	rewrite := func(t *testing.T, mutate func(map[int64]any)) *protocol.WebAuthnTrustKey {
		t.Helper()
		var fields map[int64]any
		if err := cbor.Unmarshal(decodeHex(t, es256.Trust.COSEKeyHex), &fields); err != nil {
			t.Fatalf("decode COSE key: %v", err)
		}
		mutate(fields)
		coseKey, err := cbor.Marshal(fields)
		if err != nil {
			t.Fatalf("encode COSE key: %v", err)
		}
		key := webauthnTrust(t, es256)
		key.COSEKey = coseKey
		return key
	}

	tests := []struct {
		name   string
		mutate func(map[int64]any)
	}{
		{"kty mismatch", func(fields map[int64]any) { fields[coseLabelKty] = uint64(coseKtyOKP) }},
		{"alg mismatch", func(fields map[int64]any) { fields[coseLabelAlg] = int64(coseAlgEdDSA) }},
		{"curve mismatch", func(fields map[int64]any) { fields[coseLabelCrv] = uint64(2) }},
		{"missing y", func(fields map[int64]any) { delete(fields, coseLabelY) }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			key := rewrite(t, test.mutate)
			if _, err := VerifyWebAuthn(payload, signature, key); err == nil {
				t.Fatal("mismatched COSE key accepted")
			}
		})
	}

	t.Run("malformed cose key", func(t *testing.T) {
		key := webauthnTrust(t, es256)
		key.COSEKey = []byte{0xff}
		if _, err := VerifyWebAuthn(payload, signature, key); err == nil {
			t.Fatal("malformed COSE key accepted")
		}
	})
}

func TestWebAuthnMLDSA(t *testing.T) {
	variants := []struct {
		name   string
		alg    int64
		params mldsa.Parameters
	}{
		{"ML-DSA-44", coseAlgMLDSA44, mldsa.MLDSA44()},
		{"ML-DSA-65", coseAlgMLDSA65, mldsa.MLDSA65()},
		{"ML-DSA-87", coseAlgMLDSA87, mldsa.MLDSA87()},
	}

	for _, variant := range variants {
		t.Run(variant.name, func(t *testing.T) {
			priv, err := mldsa.GenerateKey(variant.params)
			if err != nil {
				t.Fatalf("generate ML-DSA key: %v", err)
			}
			pubBytes := priv.PublicKey().Bytes()
			coseKey, err := cbor.Marshal(map[int64]any{
				coseLabelKty: uint64(coseKtyAKP),
				coseLabelAlg: variant.alg,
				coseLabelPub: pubBytes,
			})
			if err != nil {
				t.Fatalf("encode COSE key: %v", err)
			}
			if err := ValidateCOSEKey(coseKey); err != nil {
				t.Fatalf("ValidateCOSEKey rejected valid key: %v", err)
			}

			payload := []byte("authorize-mldsa-test")
			challenge := webauthnChallenge(payload)
			clientDataJSON, err := json.Marshal(webAuthnClientData{
				Type:        "webauthn.get",
				Challenge:   base64.RawURLEncoding.EncodeToString(challenge),
				Origin:      "https://crh.example.com",
				CrossOrigin: false,
			})
			if err != nil {
				t.Fatalf("encode clientDataJSON: %v", err)
			}
			rpID := "crh.example.com"
			rpIDHash := sha256.Sum256([]byte(rpID))
			authData := make([]byte, 37)
			copy(authData[:32], rpIDHash[:])
			authData[32] = webauthnFlagUP | webauthnFlagUV

			signed := make([]byte, 0, len(authData)+sha256.Size)
			signed = append(signed, authData...)
			clientDataHash := sha256.Sum256(clientDataJSON)
			signed = append(signed, clientDataHash[:]...)

			sigBytes, err := priv.Sign(nil, signed, nil)
			if err != nil {
				t.Fatalf("sign assertion: %v", err)
			}

			credID := []byte("mldsa-credential")
			trust := &protocol.WebAuthnTrustKey{
				CredentialID: credID,
				COSEKey:      coseKey,
				RPID:         rpID,
				Origins:      []string{"https://crh.example.com"},
			}
			sig := &protocol.WebAuthnSignature{
				CredentialID:      credID,
				AuthenticatorData: authData,
				ClientDataJSON:    clientDataJSON,
				Signature:         sigBytes,
			}

			uv, err := VerifyWebAuthn(payload, sig, trust)
			if err != nil {
				t.Fatalf("VerifyWebAuthn failed: %v", err)
			}
			if !uv {
				t.Fatal("expected userVerified = true")
			}

			// Tampered signature must fail.
			badSig := *sig
			badSig.Signature = append([]byte(nil), sigBytes...)
			badSig.Signature[0] ^= 0xff
			if _, err := VerifyWebAuthn(payload, &badSig, trust); err == nil {
				t.Fatal("tampered ML-DSA signature accepted")
			}

			// Mismatched kty or wrong alg must be rejected.
			wrongKty, _ := cbor.Marshal(map[int64]any{
				coseLabelKty: uint64(coseKtyOKP),
				coseLabelAlg: variant.alg,
				coseLabelPub: pubBytes,
			})
			if err := ValidateCOSEKey(wrongKty); err == nil {
				t.Fatal("AKP key with OKP kty accepted")
			}
			otherAlg := coseAlgMLDSA44
			if variant.alg == coseAlgMLDSA44 {
				otherAlg = coseAlgMLDSA65
			}
			wrongAlg, _ := cbor.Marshal(map[int64]any{
				coseLabelKty: uint64(coseKtyAKP),
				coseLabelAlg: otherAlg,
				coseLabelPub: pubBytes,
			})
			if err := ValidateCOSEKey(wrongAlg); err == nil {
				t.Fatal("ML-DSA key with mismatched parameter set accepted")
			}
		})
	}
}

func TestWebAuthnES384(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-384 key: %v", err)
	}
	x := make([]byte, 48)
	y := make([]byte, 48)
	priv.X.FillBytes(x)
	priv.Y.FillBytes(y)
	coseKey, err := cbor.Marshal(map[int64]any{
		coseLabelKty: uint64(coseKtyEC2),
		coseLabelAlg: int64(coseAlgES384),
		coseLabelCrv: uint64(coseCrvP384),
		coseLabelX:   x,
		coseLabelY:   y,
	})
	if err != nil {
		t.Fatalf("encode COSE key: %v", err)
	}
	if err := ValidateCOSEKey(coseKey); err != nil {
		t.Fatalf("ValidateCOSEKey rejected valid ES384 key: %v", err)
	}

	payload := []byte("authorize-es384-test")
	challenge := webauthnChallenge(payload)
	clientDataJSON, err := json.Marshal(webAuthnClientData{
		Type:        "webauthn.get",
		Challenge:   base64.RawURLEncoding.EncodeToString(challenge),
		Origin:      "https://crh.example.com",
		CrossOrigin: false,
	})
	if err != nil {
		t.Fatalf("encode clientDataJSON: %v", err)
	}
	rpID := "crh.example.com"
	rpIDHash := sha256.Sum256([]byte(rpID))
	authData := make([]byte, 37)
	copy(authData[:32], rpIDHash[:])
	authData[32] = webauthnFlagUP | webauthnFlagUV

	signed := make([]byte, 0, len(authData)+sha256.Size)
	signed = append(signed, authData...)
	clientDataHash := sha256.Sum256(clientDataJSON)
	signed = append(signed, clientDataHash[:]...)

	digest := sha512.Sum384(signed)
	sigBytes, err := ecdsa.SignASN1(rand.Reader, priv, digest[:])
	if err != nil {
		t.Fatalf("sign assertion: %v", err)
	}

	credID := []byte("es384-credential")
	trust := &protocol.WebAuthnTrustKey{
		CredentialID: credID,
		COSEKey:      coseKey,
		RPID:         rpID,
		Origins:      []string{"https://crh.example.com"},
	}
	sig := &protocol.WebAuthnSignature{
		CredentialID:      credID,
		AuthenticatorData: authData,
		ClientDataJSON:    clientDataJSON,
		Signature:         sigBytes,
	}

	uv, err := VerifyWebAuthn(payload, sig, trust)
	if err != nil {
		t.Fatalf("VerifyWebAuthn failed: %v", err)
	}
	if !uv {
		t.Fatal("expected userVerified = true")
	}

	// Tampered signature must fail.
	badSig := *sig
	badSig.Signature = append([]byte(nil), sigBytes...)
	badSig.Signature[len(badSig.Signature)-1] ^= 0xff
	if _, err := VerifyWebAuthn(payload, &badSig, trust); err == nil {
		t.Fatal("tampered ES384 signature accepted")
	}

	// Mismatched curve or wrong coordinate length must be rejected.
	wrongCurve, _ := cbor.Marshal(map[int64]any{
		coseLabelKty: uint64(coseKtyEC2),
		coseLabelAlg: int64(coseAlgES384),
		coseLabelCrv: uint64(coseCrvP256),
		coseLabelX:   x,
		coseLabelY:   y,
	})
	if err := ValidateCOSEKey(wrongCurve); err == nil {
		t.Fatal("ES384 key with P-256 curve accepted")
	}
	wrongSize, _ := cbor.Marshal(map[int64]any{
		coseLabelKty: uint64(coseKtyEC2),
		coseLabelAlg: int64(coseAlgES384),
		coseLabelCrv: uint64(coseCrvP384),
		coseLabelX:   x[:32],
		coseLabelY:   y[:32],
	})
	if err := ValidateCOSEKey(wrongSize); err == nil {
		t.Fatal("ES384 key with 32-byte coordinates accepted")
	}
}
