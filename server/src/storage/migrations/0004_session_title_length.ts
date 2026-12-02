import { type Kysely, PostgresAdapter, sql } from "kysely";

/**
 * Repairs stored session titles over the limit (doc/design/agent-runtime.md "Title generation"). Before this
 * migration a subagent's title was the first 80 UTF-16 units of its task and a scheduled run's was its schedule's
 * name as it came, so rows can carry a title the WebUI's title editor flags as too long. The cut keeps the
 * beginning of the title, in code points, and drops the space it may leave at the end; a title within the limit is
 * left exactly as it is. A repair of data is not reversible, so `down` does nothing.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	// 60 is `SESSION_TITLE_MAX_CHARS` (packages/api) when this migration was written; a migration never imports
	// evolving code. `left`/`char_length` count characters (code points) on PostgreSQL, `substr`/`length` on SQLite.
	if (db.getExecutor().adapter instanceof PostgresAdapter) {
		await sql`
			update sessions
			set title = btrim(left(title, 60))
			where title is not null and char_length(title) > 60
		`.execute(db);
		return;
	}
	await sql`
		update sessions
		set title = trim(substr(title, 1, 60))
		where title is not null and length(title) > 60
	`.execute(db);
}

/** The previous titles are gone; nothing to restore. */
export async function down(_db: Kysely<unknown>): Promise<void> {}
