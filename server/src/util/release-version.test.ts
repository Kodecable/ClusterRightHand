import { describe, expect, test } from "vitest";
import { compareReleaseVersions, isPrerelease, isReleaseVersion } from "./release-version.ts";

describe("release-version", () => {
	test("identifies release and prerelease versions", () => {
		expect(isReleaseVersion("0.4.0")).toBe(true);
		expect(isPrerelease("0.4.0")).toBe(false);
		expect(isReleaseVersion("0.4.0-rc.1")).toBe(true);
		expect(isPrerelease("0.4.0-rc.1")).toBe(true);
		expect(isReleaseVersion("0.4.0+4.gabc1234")).toBe(false);
		expect(isReleaseVersion("dev")).toBe(false);
	});

	test("compares SemVer release versions including prereleases", () => {
		expect(compareReleaseVersions("0.4.0", "0.4.0")).toBe(0);
		expect(compareReleaseVersions("0.4.0", "0.4.1")).toBe(-1);
		expect(compareReleaseVersions("0.4.1", "0.4.0")).toBe(1);
		expect(compareReleaseVersions("0.4.0-rc.1", "0.4.0-rc.2")).toBe(-1);
		expect(compareReleaseVersions("0.4.0-rc.2", "0.4.0-rc.10")).toBe(-1);
		expect(compareReleaseVersions("0.4.0-rc.10", "0.4.0")).toBe(-1);
		expect(compareReleaseVersions("0.4.0", "0.4.0-rc.10")).toBe(1);
		expect(compareReleaseVersions("0.4.0-alpha.1", "0.4.0-beta.1")).toBe(-1);
		expect(compareReleaseVersions("0.4.0-alpha", "0.4.0-alpha.1")).toBe(-1);
		expect(compareReleaseVersions("1.0.0", "0.9.9")).toBe(1);
	});
});
