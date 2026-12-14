# Server tests

## Unit and integration tests

`server/test/*.test.ts` tests the server in-process. Suites using `describeBackends` run on SQLite
and, when `CRH_TEST_PG_URL` is set, on PostgreSQL. Because most suites run on SQLite only,
`pnpm check` also runs `scripts/check-sql-is.ts` to reject `is` / `is not` comparisons against
non-literals (`null`, `true`, `false`), which SQLite accepts as null-safe equality while PostgreSQL
rejects as a syntax error. SSH logic is tested against `ssh2` fakes, plus a live `sshd` when
`CRH_TEST_SSH` is set.

Tests lower Argon2id cost for speed (except password-cost tests) and disable Cap login challenges
outside the captcha suite.

## Live WebDAV tests

`test/library-webdav-live.test.ts` tests the WebDAV backend against a real Class 1 WebDAV server
(`PUT`, `GET`, `DELETE`, `MKCOL`, `PROPFIND` Depth 1) when `CRH_TEST_WEBDAV_URL` points to an empty
writable collection (skipped otherwise). From `server/`:

```sh
CRH_TEST_WEBDAV_URL=http://user:password@127.0.0.1:8080/ pnpm exec vitest run test/library-webdav-live.test.ts
```

## Live Sigstore test

`test/crha-release.test.ts` tests release caching with fake fetch/verifier stubs offline. With
`CRH_TEST_NETWORK=1`, it also verifies a real signed release fixture (`test/fixtures/sigstore/`)
against the live Sigstore TUF repository and confirms tampered bytes and mismatched identities fail.
From `server/`:

```sh
CRH_TEST_NETWORK=1 pnpm exec vitest run test/crha-release.test.ts
```

## Server end-to-end tests

`server/test/e2e` runs the real server, real Go `crha` client, and real agent runtime with only a
fake model (pi-ai's faux provider), covering enrollment, every task kind, large output, batches,
timeouts/cancellation, offline nodes, approvals, Auto Review, subagents, quotas, MCP, privilege
modes, and shutdown.

The harness (`server/test/e2e/harness.ts`) assembles crhs in-process and restarts it against the
same database to simulate restarts; signal/kill tests spawn crhs as a child process.

### Fault injection

The e2e layer injects durability-critical faults:

- Killing crhs mid-tool-call (reattaches to the existing task on restart without re-running).
- Killing crhs mid-stream (produces exactly one final answer on restart).
- Failed storage commits (reopens the agent runtime via the production recovery path).
- Restarting or disconnecting crha (recovers within grace, otherwise transitions tasks to `unknown`).

## Agent runtime tests

Agent runtime verification spans four layers: pi-durable's official storage conformance suite (run
on both SQLite and PostgreSQL), [Fault injection](#fault-injection),
[Server performance](#server-performance), and manual runs against an inexpensive hosted model
(outside CI) to exercise real provider streaming and parsing.

## Server performance

`server/test/perf` benchmarks the agent runtime with the fake model on real SQLite storage,
asserting loose multiples rather than exact timings: parallel session throughput and heap return,
bounded per-turn latency across long sessions, and fast reopen/first-turn latency on existing
sessions (typically under 10 ms framework overhead per turn on a dev machine). PostgreSQL overhead
is measured separately with pi-durable's storage benchmark.

Run `pnpm test:perf` when modifying the agent runtime, durable storage, or context handling and
compare the printed metrics against prior runs.
