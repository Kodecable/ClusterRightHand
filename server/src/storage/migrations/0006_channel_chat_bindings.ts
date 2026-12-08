import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
	// The old index allowed duplicate main-chat rows. Keep the newest one, as the old lookup did.
	const retiredThreadIds = sql`
		select id from channel_threads where topic_id is not null
		union all
		select id from (
			select id, row_number() over (
				partition by channel_id, platform, chat_id order by created_at desc, id desc
			) as binding_order
			from channel_threads where topic_id is null
		) as main_chats where binding_order > 1
	`;
	// WebUI routing preserves notification fallback for retired bindings. NULL denotes a scheduled run.
	await sql`update sessions set last_used_from = 'web' where last_used_from in (${retiredThreadIds})`.execute(db);
	await sql`delete from channel_threads where id in (${retiredThreadIds})`.execute(db);

	await db.schema.dropIndex("channel_threads_chat_idx").execute();
	await db.schema.alterTable("channel_threads").dropColumn("topic_id").execute();
	await db.schema.alterTable("channel_threads").dropColumn("current").execute();
	await db.schema
		.createIndex("channel_threads_chat_idx")
		.on("channel_threads")
		.columns(["channel_id", "platform", "chat_id"])
		.unique()
		.execute();
}
