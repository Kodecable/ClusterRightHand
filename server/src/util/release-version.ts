/**
 * What makes a version a release (doc/design/distribution.md "Versions"): `x.y.z`, optionally with a
 * SemVer prerelease (`1.3.0-rc.1`), and no build metadata. The release tag is `v` followed by it. A build
 * between tags carries `+…` build metadata (scripts/version.ts), so it is never a release. The build
 * scripts and crhs share this one rule; crha's installer has the same pattern in Go
 * (client/internal/upgrade/version.go), and both are tested against the same cases.
 */
const RELEASE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;

/** Whether `version` names a release. */
export function isReleaseVersion(version: string): boolean {
	return RELEASE.test(version);
}

/** Whether `version` names a prerelease: a release with a prerelease part. */
export function isPrerelease(version: string): boolean {
	return isReleaseVersion(version) && version.includes("-");
}

interface ParsedRelease {
	major: number;
	minor: number;
	patch: number;
	prerelease: string[];
}

function parseRelease(version: string): ParsedRelease {
	const match = RELEASE.exec(version);
	if (!match) {
		throw new Error(`not a release version: ${version}`);
	}
	const [, major, minor, patch, pre] = match;
	return {
		major: Number(major),
		minor: Number(minor),
		patch: Number(patch),
		prerelease: pre ? pre.slice(1).split(".") : [],
	};
}

/**
 * Compares two release versions according to SemVer 2.0.0 precedence.
 * Returns -1 when `a < b`, 0 when `a === b`, and 1 when `a > b`.
 */
export function compareReleaseVersions(a: string, b: string): number {
	const pa = parseRelease(a);
	const pb = parseRelease(b);
	for (const [xa, xb] of [
		[pa.major, pb.major],
		[pa.minor, pb.minor],
		[pa.patch, pb.patch],
	] as const) {
		if (xa !== xb) return xa < xb ? -1 : 1;
	}
	if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
	if (pa.prerelease.length === 0) return 1;
	if (pb.prerelease.length === 0) return -1;
	const len = Math.max(pa.prerelease.length, pb.prerelease.length);
	for (let i = 0; i < len; i += 1) {
		const ia = pa.prerelease[i];
		const ib = pb.prerelease[i];
		if (ia === undefined) return -1;
		if (ib === undefined) return 1;
		if (ia === ib) continue;
		const numA = /^[0-9]+$/.test(ia);
		const numB = /^[0-9]+$/.test(ib);
		if (numA && numB) {
			const na = Number(ia);
			const nb = Number(ib);
			if (na !== nb) return na < nb ? -1 : 1;
			continue;
		}
		if (numA) return -1;
		if (numB) return 1;
		return ia < ib ? -1 : 1;
	}
	return 0;
}
