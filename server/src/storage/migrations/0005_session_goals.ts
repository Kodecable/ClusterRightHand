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
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await db.schema.dropTable("session_goal_rounds").execute();
	await db.schema.dropTable("session_goal_requests").execute();
	await db.schema.dropTable("session_goals").execute();
}
