import type { SigningCredentialView } from "@crh/api";

const COSE_ALGORITHM_NAMES: Record<number, string> = {
	[-35]: "ES384",
	[-7]: "ES256",
	[-8]: "EdDSA",
	[-257]: "RS256",
	[-48]: "ML-DSA-44",
	[-49]: "ML-DSA-65",
	[-50]: "ML-DSA-87",
};

/** The key id a signing credential row shows: the SSH fingerprint or the WebAuthn credential id. */
export function signingCredentialKeyId(credential: SigningCredentialView): string {
	return credential.kind === "ssh" ? (credential.fingerprint ?? "") : (credential.credentialId ?? "");
}

/**
 * The algorithm label a signing credential row shows in its Kind column: the SSH key type
 * (first field of the authorized_keys line) or the WebAuthn COSE algorithm name.
 */
export function signingCredentialAlgorithm(credential: SigningCredentialView): string | undefined {
	if (credential.kind === "ssh") {
		const keyType = credential.publicKey.trim().split(/\s+/)[0];
		return keyType || undefined;
	}
	const coseAlg = readCoseAlgorithm(credential.publicKey);
	if (coseAlg === undefined) return undefined;
	return COSE_ALGORITHM_NAMES[coseAlg] ?? `COSE ${coseAlg}`;
}

/** Decodes a base64 COSE public key CBOR map and returns integer label 3 (`alg`), if present. */
function readCoseAlgorithm(base64Key: string): number | undefined {
	let bytes: Uint8Array;
	try {
		const binary = atob(base64Key);
		bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	} catch {
		return undefined;
	}
	const state = { offset: 0 };
	const mapLen = readCborHeader(bytes, state, 5);
	if (mapLen === undefined) return undefined;
	for (let i = 0; i < mapLen; i++) {
		const key = readCborValue(bytes, state);
		const value = readCborValue(bytes, state);
		if (key === undefined && state.offset > bytes.length) return undefined;
		if (key === 3 && typeof value === "number") return value;
	}
	return undefined;
}

function readCborHeader(bytes: Uint8Array, state: { offset: number }, expectedMajor?: number): number | undefined {
	if (state.offset >= bytes.length) return undefined;
	const initial = bytes[state.offset++] as number;
	const major = initial >> 5;
	if (expectedMajor !== undefined && major !== expectedMajor) return undefined;
	const info = initial & 0x1f;
	if (info < 24) return info;
	if (info === 24) {
		if (state.offset >= bytes.length) return undefined;
		return bytes[state.offset++];
	}
	if (info === 25) {
		if (state.offset + 2 > bytes.length) return undefined;
		const v = ((bytes[state.offset] as number) << 8) | (bytes[state.offset + 1] as number);
		state.offset += 2;
		return v;
	}
	if (info === 26) {
		if (state.offset + 4 > bytes.length) return undefined;
		const v =
			(bytes[state.offset] as number) * 0x1000000 +
			(((bytes[state.offset + 1] as number) << 16) |
				((bytes[state.offset + 2] as number) << 8) |
				(bytes[state.offset + 3] as number));
		state.offset += 4;
		return v;
	}
	return undefined;
}

function readCborValue(bytes: Uint8Array, state: { offset: number }): number | null | undefined {
	if (state.offset >= bytes.length) return undefined;
	const initial = bytes[state.offset] as number;
	const major = initial >> 5;
	const arg = readCborHeader(bytes, state);
	if (arg === undefined) return undefined;
	if (major === 0) return arg;
	if (major === 1) return -1 - arg;
	if (major === 2 || major === 3) {
		if (state.offset + arg > bytes.length) return undefined;
		state.offset += arg;
		return null;
	}
	if (major === 4) {
		for (let i = 0; i < arg; i++) {
			if (readCborValue(bytes, state) === undefined) return undefined;
		}
		return null;
	}
	if (major === 5) {
		for (let i = 0; i < arg * 2; i++) {
			if (readCborValue(bytes, state) === undefined) return undefined;
		}
		return null;
	}
	if (major === 6) return readCborValue(bytes, state);
	return null;
}
