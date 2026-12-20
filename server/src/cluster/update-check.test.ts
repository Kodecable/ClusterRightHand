import { describe, expect, test, vi } from "vitest";
import { CrhsUpdateChecker } from "./update-check.ts";

const DEFAULT_CONFIG = {
	url: "https://github.com/Kodecable/ClusterRightHand",
	github: { owner: "Kodecable", repo: "ClusterRightHand" },
	download: true,
	verify: true,
};

function jsonResponse(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("CrhsUpdateChecker", () => {
	test("skips outbound requests for non-release builds", async () => {
		const fetchMock = vi.fn();
		const checker = new CrhsUpdateChecker({
			config: DEFAULT_CONFIG,
			version: "0.4.0+3.gabc1234",
			databaseDriver: "sqlite",
			inContainer: false,
			arch: "amd64",
			fetch: fetchMock,
		});

		const result = await checker.check();
		expect(result.status).toBe("not_a_release");
		expect(result.hasUpdate).toBe(false);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("skips outbound requests when downloads are disabled", async () => {
		const fetchMock = vi.fn();
		const checker = new CrhsUpdateChecker({
			config: { ...DEFAULT_CONFIG, download: false },
			version: "0.4.0",
			databaseDriver: "postgres",
			inContainer: true,
			arch: "arm64",
			fetch: fetchMock,
		});

		const result = await checker.check();
		expect(result.status).toBe("disabled");
		expect(result.hasUpdate).toBe(false);
		expect(result.runtime).toEqual({ arch: "arm64", databaseDriver: "postgres", inContainer: true });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("detects newer stable release and caches the result", async () => {
		let now = 1_700_000_000_000;
		const fetchMock = vi.fn(async () =>
			jsonResponse({
				tag_name: "v0.4.1",
				html_url: "https://github.com/Kodecable/ClusterRightHand/releases/tag/v0.4.1",
				published_at: "2026-12-20T00:00:00Z",
				draft: false,
				prerelease: false,
			}),
		);
		const checker = new CrhsUpdateChecker({
			config: DEFAULT_CONFIG,
			version: "0.4.0",
			databaseDriver: "sqlite",
			inContainer: false,
			arch: "amd64",
			fetch: fetchMock,
			now: () => now,
		});

		const first = await checker.check();
		expect(first.status).toBe("ok");
		expect(first.hasUpdate).toBe(true);
		expect(first.latestVersion).toBe("0.4.1");
		expect(first.cached).toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const second = await checker.check();
		expect(second.cached).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Force inside cooldown returns cached result.
		now += 30_000;
		const cooled = await checker.check({ force: true });
		expect(cooled.cached).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Force past cooldown fetches again.
		now += 31_000;
		const refreshed = await checker.check({ force: true });
		expect(refreshed.cached).toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test("prerelease builds consider newer prereleases and stable releases", async () => {
		const fetchMock = vi.fn(async () =>
			jsonResponse([
				{
					tag_name: "v0.4.0-rc.2",
					html_url: "https://github.com/Kodecable/ClusterRightHand/releases/tag/v0.4.0-rc.2",
					published_at: "2026-12-20T00:00:00Z",
					draft: false,
					prerelease: true,
				},
				{
					tag_name: "v0.4.0-rc.1",
					html_url: "https://github.com/Kodecable/ClusterRightHand/releases/tag/v0.4.0-rc.1",
					published_at: "2026-12-19T00:00:00Z",
					draft: false,
					prerelease: true,
				},
			]),
		);
		const checker = new CrhsUpdateChecker({
			config: DEFAULT_CONFIG,
			version: "0.4.0-rc.1",
			databaseDriver: "sqlite",
			inContainer: false,
			arch: "amd64",
			fetch: fetchMock,
		});

		const result = await checker.check();
		expect(result.status).toBe("ok");
		expect(result.hasUpdate).toBe(true);
		expect(result.latestVersion).toBe("0.4.0-rc.2");
	});

	test("falls back to cached data with warning on transient network error", async () => {
		let now = 1_700_000_000_000;
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({
					tag_name: "v0.4.1",
					html_url: "https://github.com/Kodecable/ClusterRightHand/releases/tag/v0.4.1",
					published_at: "2026-12-20T00:00:00Z",
					draft: false,
					prerelease: false,
				}),
			)
			.mockRejectedValueOnce(new Error("network down"));

		const checker = new CrhsUpdateChecker({
			config: DEFAULT_CONFIG,
			version: "0.4.0",
			databaseDriver: "sqlite",
			inContainer: false,
			arch: "amd64",
			fetch: fetchMock,
			now: () => now,
		});

		await checker.check();
		now += 61_000;
		const result = await checker.check({ force: true });
		expect(result.status).toBe("ok");
		expect(result.cached).toBe(true);
		expect(result.latestVersion).toBe("0.4.1");
		expect(result.warning).toContain("network down");
	});

	test("applies negative cache and cooldown after an initial failure", async () => {
		let now = 1_700_000_000_000;
		const fetchMock = vi
			.fn()
			.mockRejectedValueOnce(new Error("rate limited"))
			.mockResolvedValueOnce(
				jsonResponse({
					tag_name: "v0.4.2",
					html_url: "https://github.com/Kodecable/ClusterRightHand/releases/tag/v0.4.2",
					published_at: "2026-12-20T00:00:00Z",
					draft: false,
					prerelease: false,
				}),
			);

		const checker = new CrhsUpdateChecker({
			config: DEFAULT_CONFIG,
			version: "0.4.0",
			databaseDriver: "sqlite",
			inContainer: false,
			arch: "amd64",
			fetch: fetchMock,
			now: () => now,
		});

		const first = await checker.check();
		expect(first.status).toBe("error");
		expect(first.cached).toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Within 5-minute backoff: non-force returns cached error without calling GitHub.
		now += 30_000;
		const backedOff = await checker.check();
		expect(backedOff.status).toBe("error");
		expect(backedOff.cached).toBe(true);
		expect(backedOff.warning).toContain("rate limited");
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Within 60-second cooldown: force also returns cached error.
		const forceCooled = await checker.check({ force: true });
		expect(forceCooled.status).toBe("error");
		expect(forceCooled.cached).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Past 60-second cooldown: force retries and clears failure state on success.
		now += 31_000;
		const recovered = await checker.check({ force: true });
		expect(recovered.status).toBe("ok");
		expect(recovered.cached).toBe(false);
		expect(recovered.latestVersion).toBe("0.4.2");
		expect(recovered.warning).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test("backs off after a failed refresh of an expired cache", async () => {
		let now = 1_700_000_000_000;
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({
					tag_name: "v0.4.1",
					html_url: "https://github.com/Kodecable/ClusterRightHand/releases/tag/v0.4.1",
					published_at: "2026-12-20T00:00:00Z",
					draft: false,
					prerelease: false,
				}),
			)
			.mockRejectedValueOnce(new Error("timeout"));

		const checker = new CrhsUpdateChecker({
			config: DEFAULT_CONFIG,
			version: "0.4.0",
			databaseDriver: "sqlite",
			inContainer: false,
			arch: "amd64",
			fetch: fetchMock,
			now: () => now,
		});

		await checker.check();
		// Advance past 6-hour cache TTL so the next non-force check attempts a refresh.
		now += 6 * 60 * 60 * 1000 + 1_000;
		const stale = await checker.check();
		expect(stale.status).toBe("ok");
		expect(stale.cached).toBe(true);
		expect(stale.warning).toContain("timeout");
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// A subsequent non-force check within 5 minutes does not hit GitHub again.
		now += 60_000;
		const backedOff = await checker.check();
		expect(backedOff.status).toBe("ok");
		expect(backedOff.cached).toBe(true);
		expect(backedOff.warning).toContain("timeout");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});
