import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	await db.schema
		.createTable("session_goals")
		.addColumn("session_id", "text", (c) => c.primaryKey().references("sessions.id").onDelete("cascade"))
		.addColumn("id", "text", (c) => c.notNull())
		.addColumn("objective", "text", (c) => c.notNull())
		.addColumn("revision", "integer", (c) => c.notNull())
		.addColumn("state", "text", (c) => c.notNull())
		.addColumn("reason", "text")
		.addColumn("reason_code", "text")
		.addColumn("rounds", "integer", (c) => c.notNull())
		.addColumn("rounds_at_owner_input", "integer", (c) => c.notNull())
		.addColumn("owner_entry_id", "text")
		.execute();
	await db.schema
		.createTable("session_goal_requests")
		.addColumn("session_id", "text", (c) => c.notNull().references("sessions.id").onDelete("cascade"))
		.addColumn("request_id", "text", (c) => c.notNull())
		.addPrimaryKeyConstraint("session_goal_requests_pk", ["session_id", "request_id"])
		.execute();
	await db.schema
		.createTable("session_goal_rounds")
		.addColumn("request_id", "text", (c) => c.primaryKey())
		.addColumn("session_id", "text", (c) => c.notNull().references("sessions.id").onDelete("cascade"))
		.addColumn("goal_id", "text", (c) => c.notNull())
		.addColumn("round", "integer", (c) => c.notNull())
		.addColumn("submission_id", "text")
		.execute();
	await db.schema
		.createIndex("session_goal_rounds_session_idx")
		.on("session_goal_rounds")
		.column("session_id")
		.execute();
	await db.schema
		.createIndex("session_goal_rounds_placed_idx")
		.on("session_goal_rounds")
		.columns(["goal_id", "round"])
		.unique()
		.where(sql<boolean>`submission_id is not null`)
		.execute();
	await backfillExplicitThinkingLevels(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await db.schema.dropTable("session_goal_rounds").execute();
	await db.schema.dropTable("session_goal_requests").execute();
	await db.schema.dropTable("session_goals").execute();
}

/** Old writers omitted `off`; make it explicit before an absent level starts selecting the model default. */
export async function backfillExplicitThinkingLevels(db: Kysely<unknown>): Promise<void> {
	await backfill(db, "sessions", "id", "model");
	await backfill(db, "schedules", "id", "model");
	await backfill(db, "user_settings", "user_id", "default_model");
	await backfill(db, "channel_threads", "id", "draft");

	const { rows } = await sql<{ org_id: string; kind: string; model: string }>`
		select org_id, kind, model from model_presets where model is not null
	`.execute(db);
	for (const row of rows) {
		const updated = explicitOff(row.model);
		if (updated === undefined) continue;
		await sql`update model_presets set model = ${updated} where org_id = ${row.org_id} and kind = ${row.kind}`.execute(
			db,
		);
	}
}

async function backfill(db: Kysely<unknown>, table: string, key: string, column: string): Promise<void> {
	let after: string | undefined;
	while (true) {
		const { rows } = await sql<{ row_key: string; value: string }>`
			select ${sql.ref(key)} as row_key, ${sql.ref(column)} as value from ${sql.table(table)}
			where ${sql.ref(column)} is not null ${after === undefined ? sql`` : sql`and ${sql.ref(key)} > ${after}`}
			order by ${sql.ref(key)} limit 500
		`.execute(db);
		for (const row of rows) {
			const updated = explicitOff(row.value, column === "draft");
			if (updated === undefined) continue;
			await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${updated} where ${sql.ref(key)} = ${row.row_key}`.execute(
				db,
			);
		}
		if (rows.length < 500) return;
		after = rows.at(-1)?.row_key;
	}
}

function explicitOff(raw: string, draft = false): string | undefined {
	let value: { model?: unknown } | null;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	const model = (draft ? value?.model : value) as Record<string, unknown> | null | undefined;
	if (
		typeof model?.provider !== "string" ||
		typeof model.modelId !== "string" ||
		Object.hasOwn(model, "thinkingLevel")
	) {
		return undefined;
	}
	model.thinkingLevel = "off";
	return JSON.stringify(value);
}
