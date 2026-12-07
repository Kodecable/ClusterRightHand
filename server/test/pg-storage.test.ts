import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, Storage } from "@earendil-works/pi-durable";
import { commitWrites, registerStorageConformance } from "@earendil-works/pi-durable/testing";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { PgStorage } from "../src/storage/pg-durable/index.ts";
import { advisoryKey, applyMigrations, createMigrations, createSchema } from "../src/storage/pg-durable/schema.ts";

// Opening a schema runs the migrator or creates tables under the shared DDL lock; in the full parallel
// PostgreSQL suite the wait for it can pass Vitest's 5s test and 10s hook defaults. These cases open one or
// more schemas themselves, so they get a longer limit rather than a flaky timeout.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const pgUrl = process.env.CRH_TEST_PG_URL;
const context = BACKGROUND_CONTEXT;
const ROOT = 1 as ConversationId;

/** Same lock as test/helpers/db.ts: Kysely's migrator in parallel test files breaks if a schema vanishes mid-run. */
async function withDdlLock<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: pgUrl });
	await client.connect();
	try {
		await client.query("select pg_advisory_lock(7042001)");
		return await fn(client);
	} finally {
		await client.end();
	}
}

/** A fresh PostgreSQL schema and a pool whose search_path points at it; dropped afterwards. */
async function withSchema(use: (pool: pg.Pool, schema: string) => Promise<void>): Promise<void> {
	const schema = `t_${randomBytes(6).toString("hex")}`;
	await withDdlLock((client) => client.query(`create schema "${schema}"`));
	const pool = new pg.Pool({ connectionString: pgUrl, options: `-c search_path=${schema}` });
	try {
		await use(pool, schema);
	} finally {
		await pool.end();
		await withDdlLock((client) => client.query(`drop schema "${schema}" cascade`));
	}
}

async function withOpen<T>(storage: Storage, use: (storage: Storage) => Promise<T>): Promise<T> {
	try {
		return await use(storage);
	} finally {
		await storage.close(context);
	}
}

/** The catalog compression code of a table's `record` column: '' default, 'p' pglz, 'l' lz4. */
async function recordCompression(pool: pg.Pool, schema: string, table: string): Promise<string | undefined> {
	const { rows } = await pool.query<{ attcompression: string }>(
		"select a.attcompression from pg_attribute a where a.attrelid = $1::regclass and a.attname = 'record'",
		[`"${schema}"."${table}"`],
	);
	return rows[0]?.attcompression;
}

const suite = pgUrl ? describe : describe.skip;

suite("PgStorage", () => {
	registerStorageConformance({ describe, expect, it }, "conformance", (use) =>
		withSchema(async (pool) => withOpen(await PgStorage.open(pool, {}), use)),
	);

	it("refuses a second owner while the first is open and admits one after close", () =>
		withSchema(async (pool, schema) => {
			const first = await PgStorage.open(pool, {});
			// An explicit schema resolves to the same storage as the search_path default.
			await expect(PgStorage.open(pool, { schema })).rejects.toThrow("already open");
			const otherPool = new pg.Pool({ connectionString: pgUrl });
			try {
				await expect(PgStorage.open(otherPool, { schema })).rejects.toThrow("already open");
			} finally {
				await otherPool.end();
			}
			await first.close(context);
			const second = await PgStorage.open(pool, { schema });
			await second.close(context);
		}));

	it("keeps data across reopen and mints IDs above everything stored before", () =>
		withSchema(async (pool) => {
			const minted: number[] = [];
			await withOpen(await PgStorage.open(pool, {}), async (storage) => {
				expect(await storage.mintId()).toBe(2);
				await commitWrites(storage, [{ type: "conversation", value: { id: ROOT } }], context);
				const entryId = await storage.mintId<EntryId>();
				minted.push(entryId);
				await commitWrites(
					storage,
					[
						{
							type: "entry",
							value: { id: entryId, conversationId: ROOT, kind: "message", data: { text: "hi" } },
						},
					],
					context,
				);
				// Minted but never stored; the next commit persists the counter past it.
				minted.push(await storage.mintId());
				await commitWrites(
					storage,
					[
						{
							type: "entry",
							value: { id: 500 as EntryId, conversationId: ROOT, kind: "message", data: {} },
						},
					],
					context,
				);
			});
			await withOpen(await PgStorage.open(pool, {}), async (storage) => {
				expect(await storage.conversation(ROOT, context)).toEqual({ id: ROOT });
				const stored = await storage.entry(minted[0] as EntryId, context);
				expect(stored?.entry).toMatchObject({ id: minted[0], data: { text: "hi" } });
				expect(stored?.commitSeq).toBe(2);
				expect(await storage.mintId()).toBe(501);
				// A later nonempty commit also persists the minted counter.
				expect(
					await commitWrites(
						storage,
						[{ type: "entry", value: { id: 501 as EntryId, conversationId: ROOT, kind: "message" } }],
						context,
					),
				).toBe(4);
			});
			await withOpen(await PgStorage.open(pool, {}), async (storage) => {
				expect(await storage.mintId()).toBe(502);
			});
		}));

	it("sets pi_entries.record to lz4 on open when the server supports it", () =>
		withSchema(async (pool, schema) => {
			const { rows } = await pool.query<{ enumvals: string[] }>(
				"SELECT enumvals FROM pg_settings WHERE name = 'default_toast_compression'",
			);
			const compression = rows[0]?.enumvals.includes("lz4") ? "l" : "";
			await withOpen(await PgStorage.open(pool, {}), async () => {
				expect(await recordCompression(pool, schema, "pi_entries")).toBe(compression);
				// Only the entries table: the other pi tables keep their record column at the default.
				expect(await recordCompression(pool, schema, "pi_tasks")).toBe("");
			});
			// The second open leaves the column in the same state.
			await withOpen(await PgStorage.open(pool, {}), async () => {
				expect(await recordCompression(pool, schema, "pi_entries")).toBe(compression);
			});
		}));

	it("migrates the indexed identities from JSON literals to plain PostgreSQL text", () =>
		withSchema(async (pool, schema) => {
			const layout = createSchema(schema, "pi_");
			await applyMigrations(pool, layout, createMigrations(layout).slice(0, 2), advisoryKey("migrate", schema, "pi_"));
			const legacyKind = 'custom."task"';
			const requestId = 'request\\"1😀';
			const record = { id: 2, conversationId: 1, type: "input", status: "done", requestId };
			await pool.query(
				`INSERT INTO pi_submissions (id, conversation_id, request_id, status, record) VALUES (2, 1, $1, 'done', $2)`,
				[JSON.stringify(requestId), JSON.stringify(record)],
			);
			await pool.query(
				`INSERT INTO pi_tasks (id, conversation_id, kind, status, abort_requested, background, record)
				 VALUES (3, 1, $1, 'terminal', 0, 0, '{}')`,
				[JSON.stringify(legacyKind)],
			);
			await pool.query(
				`INSERT INTO pi_documents (id, kind, family, key_value, scope_kind, owner_id, created_at, record)
				 VALUES (4, $1, 1, $2, 'session', 0, 1, '{}')`,
				[JSON.stringify('doc."family"'), JSON.stringify(requestId)],
			);
			await withOpen(await PgStorage.open(pool), async (storage) => {
				expect(await storage.submissionByRequest(ROOT, requestId, context)).toEqual(record);
				expect((await pool.query("SELECT kind FROM pi_tasks")).rows).toEqual([{ kind: legacyKind }]);
				expect((await pool.query("SELECT kind, key_value FROM pi_documents")).rows).toEqual([
					{ kind: 'doc."family"', key_value: requestId },
				]);
			});
		}));

	it("isolates storages with different prefixes in one schema", () =>
		withSchema(async (pool, schema) => {
			const a = await PgStorage.open(pool, { schema, prefix: "a_" });
			const b = await PgStorage.open(pool, { schema, prefix: "b_" });
			try {
				await commitWrites(a, [{ type: "conversation", value: { id: ROOT } }], context);
				await commitWrites(a, [{ type: "conversation", value: { id: 7 as ConversationId } }], context);
				expect(await a.conversation(ROOT, context)).toEqual({ id: ROOT });
				expect(await b.conversation(ROOT, context)).toBeUndefined();
				expect(await b.mintId()).toBe(2);
				expect(await commitWrites(b, [{ type: "conversation", value: { id: ROOT } }], context)).toBe(1);
			} finally {
				await a.close(context);
				await b.close(context);
			}
			const { rows } = await pool.query<{ table_name: string }>(
				"select table_name from information_schema.tables where table_schema = $1 order by table_name",
				[schema],
			);
			const names = rows.map((row) => row.table_name);
			expect(names.filter((name) => name.startsWith("a_"))).toHaveLength(9);
			expect(names.filter((name) => name.startsWith("b_"))).toHaveLength(9);
			expect(names).toHaveLength(18);
		}));

	it("rejects invalid prefixes", async () => {
		const pool = new pg.Pool({ connectionString: pgUrl });
		try {
			await expect(PgStorage.open(pool, { prefix: 'x"; drop' })).rejects.toThrow("Invalid PgStorage prefix");
			await expect(PgStorage.open(pool, { prefix: "p".repeat(40) })).rejects.toThrow("too long");
		} finally {
			await pool.end();
		}
	});
});
