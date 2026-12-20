import type { SystemUpdateCheck, SystemUpdateCheckRuntime } from "@crh/api";
import type { CrhaReleaseConfig } from "../config.ts";
import { errorText } from "../util/errors.ts";
import { compareReleaseVersions, isPrerelease, isReleaseVersion } from "../util/release-version.ts";

/** How long a successful GitHub Releases lookup stays fresh in memory. */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** Backoff window after a failed GitHub Releases lookup to avoid burning the unauthenticated rate limit. */
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;
/** Minimum interval between forced refreshes to avoid hammering GitHub's unauthenticated rate limit. */
const FORCE_COOLDOWN_MS = 60 * 1000;
/** Timeout for a single GitHub API request. */
const FETCH_TIMEOUT_MS = 10_000;

interface GitHubReleasePayload {
	tag_name?: unknown;
	html_url?: unknown;
	published_at?: unknown;
	draft?: unknown;
	prerelease?: unknown;
}

interface CachedRelease {
	latestVersion: string | null;
	releaseUrl: string | null;
	publishedAt: string | null;
	checkedAtMs: number;
}

export interface CrhsUpdateCheckerOptions {
	config: CrhaReleaseConfig;
	version: string;
	databaseDriver: "sqlite" | "postgres";
	inContainer: boolean;
	/** Release architecture name; defaults to mapping `process.arch`. */
	arch?: string;
	fetch?: typeof fetch;
	now?: () => number;
}

/** Maps Node's `process.arch` to CRH's release archive architecture name. */
export function releaseArchOf(nodeArch: string = process.arch): string {
	if (nodeArch === "x64") return "amd64";
	return nodeArch;
}

function versionFromTag(tag: unknown): string | undefined {
	if (typeof tag !== "string") return undefined;
	const trimmed = tag.startsWith("v") ? tag.slice(1) : tag;
	return isReleaseVersion(trimmed) ? trimmed : undefined;
}

/**
 * Checks GitHub Releases for a newer crhs version (doc/design/distribution.md "crhs self-upgrade").
 *
 * Strictly read-only: never downloads binaries or touches the host. Respects `[crha_release]`
 * (`download = false` disables all outbound checks) and caches results in memory with single-flight
 * deduplication.
 */
export class CrhsUpdateChecker {
	readonly #config: CrhaReleaseConfig;
	readonly #version: string;
	readonly #runtime: SystemUpdateCheckRuntime;
	readonly #fetch: typeof fetch;
	readonly #now: () => number;
	#cached: CachedRelease | undefined;
	#lastFailure: { atMs: number; warning: string } | undefined;
	#inflight: Promise<SystemUpdateCheck> | undefined;

	constructor(options: CrhsUpdateCheckerOptions) {
		this.#config = options.config;
		this.#version = options.version;
		this.#runtime = {
			arch: options.arch ?? releaseArchOf(),
			databaseDriver: options.databaseDriver,
			inContainer: options.inContainer,
		};
		this.#fetch = options.fetch ?? globalThis.fetch;
		this.#now = options.now ?? Date.now;
	}

	async check(options: { force?: boolean } = {}): Promise<SystemUpdateCheck> {
		if (!isReleaseVersion(this.#version)) {
			return {
				currentVersion: this.#version,
				latestVersion: null,
				hasUpdate: false,
				status: "not_a_release",
				releaseUrl: null,
				publishedAt: null,
				checkedAt: null,
				cached: false,
				warning: null,
				runtime: this.#runtime,
			};
		}

		const repo =
			this.#config.download && this.#config.github
				? `${this.#config.github.owner}/${this.#config.github.repo}`
				: undefined;
		if (!repo) {
			return {
				currentVersion: this.#version,
				latestVersion: null,
				hasUpdate: false,
				status: "disabled",
				releaseUrl: null,
				publishedAt: null,
				checkedAt: null,
				cached: false,
				warning: null,
				runtime: this.#runtime,
			};
		}

		const now = this.#now();
		if (this.#lastFailure !== undefined) {
			const failAge = now - this.#lastFailure.atMs;
			const backoffActive = options.force !== true && failAge < FAILURE_BACKOFF_MS;
			const forceInCooldown = options.force === true && failAge < FORCE_COOLDOWN_MS;
			if (backoffActive || forceInCooldown) {
				if (this.#cached !== undefined) {
					return this.#formatCached(this.#cached, true, this.#lastFailure.warning);
				}
				return this.#formatError(this.#lastFailure.atMs, true, this.#lastFailure.warning);
			}
		}

		if (this.#cached !== undefined) {
			const age = now - this.#cached.checkedAtMs;
			const fresh = age < CACHE_TTL_MS;
			const inCooldown = options.force === true && age < FORCE_COOLDOWN_MS;
			if ((fresh && options.force !== true) || inCooldown) {
				return this.#formatCached(this.#cached, true, null);
			}
		}

		if (this.#inflight !== undefined) {
			return this.#inflight;
		}

		const promise = this.#fetchAndCache(repo).finally(() => {
			if (this.#inflight === promise) this.#inflight = undefined;
		});
		this.#inflight = promise;
		return promise;
	}

	async #fetchAndCache(repo: string): Promise<SystemUpdateCheck> {
		const includePrereleases = isPrerelease(this.#version);
		const url = includePrereleases
			? `https://api.github.com/repos/${repo}/releases?per_page=10`
			: `https://api.github.com/repos/${repo}/releases/latest`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

		try {
			const res = await this.#fetch(url, {
				headers: {
					Accept: "application/vnd.github+json",
					"User-Agent": `ClusterRightHand/${this.#version}`,
				},
				signal: controller.signal,
			});
			if (!res.ok) {
				throw new Error(`GitHub API returned HTTP ${res.status}`);
			}
			const payload: unknown = await res.json();
			const best = includePrereleases
				? this.#pickHighestRelease(Array.isArray(payload) ? (payload as GitHubReleasePayload[]) : [])
				: this.#pickSingleRelease(payload as GitHubReleasePayload);

			const entry: CachedRelease = {
				latestVersion: best?.version ?? null,
				releaseUrl: best?.htmlUrl ?? null,
				publishedAt: best?.publishedAt ?? null,
				checkedAtMs: this.#now(),
			};
			this.#cached = entry;
			this.#lastFailure = undefined;
			return this.#formatCached(entry, false, null);
		} catch (err) {
			const warning = errorText(err);
			const failedAtMs = this.#now();
			this.#lastFailure = { atMs: failedAtMs, warning };
			if (this.#cached !== undefined) {
				return this.#formatCached(this.#cached, true, warning);
			}
			return this.#formatError(failedAtMs, false, warning);
		} finally {
			clearTimeout(timer);
		}
	}

	#pickSingleRelease(
		raw: GitHubReleasePayload | null | undefined,
	): { version: string; htmlUrl: string | null; publishedAt: string | null } | undefined {
		if (!raw || typeof raw !== "object" || raw.draft === true || raw.prerelease === true) return undefined;
		const version = versionFromTag(raw.tag_name);
		if (!version) return undefined;
		return {
			version,
			htmlUrl: typeof raw.html_url === "string" ? raw.html_url : null,
			publishedAt: typeof raw.published_at === "string" ? raw.published_at : null,
		};
	}

	#pickHighestRelease(
		items: GitHubReleasePayload[],
	): { version: string; htmlUrl: string | null; publishedAt: string | null } | undefined {
		let best: { version: string; htmlUrl: string | null; publishedAt: string | null } | undefined;
		for (const raw of items) {
			if (!raw || typeof raw !== "object" || raw.draft === true) continue;
			const version = versionFromTag(raw.tag_name);
			if (!version) continue;
			if (!best || compareReleaseVersions(version, best.version) > 0) {
				best = {
					version,
					htmlUrl: typeof raw.html_url === "string" ? raw.html_url : null,
					publishedAt: typeof raw.published_at === "string" ? raw.published_at : null,
				};
			}
		}
		return best;
	}

	#formatError(atMs: number, cached: boolean, warning: string): SystemUpdateCheck {
		return {
			currentVersion: this.#version,
			latestVersion: null,
			hasUpdate: false,
			status: "error",
			releaseUrl: null,
			publishedAt: null,
			checkedAt: new Date(atMs).toISOString(),
			cached,
			warning,
			runtime: this.#runtime,
		};
	}

	#formatCached(entry: CachedRelease, cached: boolean, warning: string | null): SystemUpdateCheck {
		const hasUpdate = entry.latestVersion !== null && compareReleaseVersions(this.#version, entry.latestVersion) < 0;
		return {
			currentVersion: this.#version,
			latestVersion: entry.latestVersion,
			hasUpdate,
			status: "ok",
			releaseUrl: entry.releaseUrl,
			publishedAt: entry.publishedAt,
			checkedAt: new Date(entry.checkedAtMs).toISOString(),
			cached,
			warning,
			runtime: this.#runtime,
		};
	}
}
