import type { SigningCredentialView } from "@crh/api";
import { expect, test } from "vitest";
import { signingCredentialAlgorithm, signingCredentialKeyId } from "@/lib/signing-credential-key";

const sshCredential: SigningCredentialView = {
	id: "c1",
	kind: "ssh",
	name: "laptop",
	createdAt: "2026-01-01T00:00:00.000Z",
	publicKey: "ssh-ed25519 AAAAC3Nza laptop",
	fingerprint: "SHA256:abc",
	credentialId: null,
	rpId: null,
	origins: [],
};

const passkeyCredential: SigningCredentialView = {
	id: "c2",
	kind: "webauthn",
	name: "yubikey",
	createdAt: "2026-01-01T00:00:00.000Z",
	publicKey: "o2NmbXRkbm9uZQ+/",
	fingerprint: null,
	credentialId: "AAECAwQ",
	rpId: "crh.example.com",
	origins: ["https://crh.example.com"],
};

test("signingCredentialKeyId gives the SSH fingerprint or the Passkey credential id", () => {
	expect(signingCredentialKeyId(sshCredential)).toBe("SHA256:abc");
	expect(signingCredentialKeyId(passkeyCredential)).toBe("AAECAwQ");
});

test("signingCredentialAlgorithm reads the SSH key type or Passkey COSE algorithm", () => {
	expect(signingCredentialAlgorithm(sshCredential)).toBe("ssh-ed25519");
	const withCose = (bytes: number[]): SigningCredentialView => ({
		...passkeyCredential,
		publicKey: Buffer.from(bytes).toString("base64"),
	});
	// {1: 2, 3: -35} -> ES384
	expect(signingCredentialAlgorithm(withCose([0xa2, 0x01, 0x02, 0x03, 0x38, 0x22]))).toBe("ES384");
	// {1: 2, 3: -7} -> ES256
	expect(signingCredentialAlgorithm(withCose([0xa2, 0x01, 0x02, 0x03, 0x26]))).toBe("ES256");
	// {1: 1, 3: -8} -> EdDSA
	expect(signingCredentialAlgorithm(withCose([0xa2, 0x01, 0x01, 0x03, 0x27]))).toBe("EdDSA");
	// {1: 3, 3: -257} -> RS256
	expect(signingCredentialAlgorithm(withCose([0xa2, 0x01, 0x03, 0x03, 0x39, 0x01, 0x00]))).toBe("RS256");
	// {1: 7, 3: -48, -1: h'0102'} -> ML-DSA-44
	expect(signingCredentialAlgorithm(withCose([0xa3, 0x01, 0x07, 0x03, 0x38, 0x2f, 0x20, 0x42, 0x01, 0x02]))).toBe(
		"ML-DSA-44",
	);
	// {1: 7, 3: -49} -> ML-DSA-65
	expect(signingCredentialAlgorithm(withCose([0xa2, 0x01, 0x07, 0x03, 0x38, 0x30]))).toBe("ML-DSA-65");
	// {1: 7, 3: -50} -> ML-DSA-87
	expect(signingCredentialAlgorithm(withCose([0xa2, 0x01, 0x07, 0x03, 0x38, 0x31]))).toBe("ML-DSA-87");
	// Non-COSE map without alg label
	expect(signingCredentialAlgorithm(passkeyCredential)).toBeUndefined();
});
