import { SESSION_TITLE_MAX_CHARS, type UserSettingsLocale } from "@crh/api";
import type { Kysely } from "kysely";
import type { Database } from "../storage/schema.ts";
import { replaceInvalidText } from "../util/text.ts";

/**
 * The localized names crhs writes into session rows: the default name of an untitled session and the suffix a
 * fork's title carries (doc/design/agent-runtime.md "Forking"). The WebUI's catalogue has the same words; a
 * stored title is data from then on, so these are the only server-side session title texts. The chat cards'
 * "New session" wording comes from `untitledSessionTitle` too (`channels/messages.ts`), so the server has one
 * definition of it.
 */

interface SessionTitleWords {
	/** What a null or blank title reads as. */
	untitled: string;
	/** Appended to the source title; the catalogue owns the spacing and punctuation. */
	forkSuffix: string;
}

const WORDS: Record<"en" | "zh-CN", SessionTitleWords> = {
	en: { untitled: "New session", forkSuffix: " (fork)" },
	"zh-CN": { untitled: "新会话", forkSuffix: "（分叉）" },
};

/** A stored user locale (or the caller's fallback) as one of the catalogues crhs writes. */
export function titleLocale(locale: UserSettingsLocale | null | undefined): "en" | "zh-CN" {
	return locale === "zh-CN" ? "zh-CN" : "en";
}

/** What an untitled session reads as in this language. */
export function untitledSessionTitle(locale: UserSettingsLocale | null | undefined): string {
	return WORDS[titleLocale(locale)].untitled;
}

/** The longest prefix of `text` within `max` code points, without trailing space. */
export function cutSessionTitle(text: string, max: number = SESSION_TITLE_MAX_CHARS): string {
	return Array.from(text).slice(0, max).join("").trimEnd();
}

/**
 * A title as it is stored (doc/design/agent-runtime.md "Title generation"): one line, valid text, and never longer
 * than `SESSION_TITLE_MAX_CHARS` code points. Every write of `sessions.title` goes through here — an owner's edit,
 * a generated title, a fork's suffix, a subagent's task and a scheduled run's name — so no row can carry a title
 * the WebUI's edit hint would flag. Blank stays blank; the caller decides between null and a default name.
 */
export function fitSessionTitle(text: string): string {
	return cutSessionTitle(
		replaceInvalidText(text)
			.replace(/[\t\n\v\f\r\u2028\u2029]+/g, " ")
			.trim(),
	);
}

/**
 * The one way a session's title is written (doc/design/agent-runtime.md "Title generation"). Every path that gives a
 * session a title — creation, an owner's edit, a generated one, a fork, a subagent and a scheduled run — calls this
 * and nothing else writes the column, so no path can store a longer title or disagree about `title_pending`. The
 * text is fitted here, once; a transaction's caller passes the text it means, not a pre-cut title.
 *
 * `pending` defaults to whether the row ends up without a title, which is what creation wants: an untitled root
 * generates one. An owner's edit passes `pending: false` because a manual clear must stop generation for good.
 * `onlyIfPending` writes only while the session still wants a title, so a manual rename during a generation wins
 * (the caller then knows the generated title was dropped). `updated_at` moves with the title, except where a caller
 * puts a whole row back and passes the timestamp it had.
 */
export async function writeSessionTitle(
	db: Kysely<Database>,
	sessionId: string,
	text: string | null | undefined,
	options: { pending?: boolean; onlyIfPending?: boolean; updatedAt?: string } = {},
): Promise<boolean> {
	const title = text === null || text === undefined ? null : fitSessionTitle(text) || null;
	let write = db
		.updateTable("sessions")
		.set({
			title,
			title_pending: (options.pending ?? title === null) ? 1 : 0,
			updated_at: options.updatedAt ?? new Date().toISOString(),
		})
		.where("id", "=", sessionId);
	if (options.onlyIfPending === true) write = write.where("title_pending", "=", 1);
	const result = await write.executeTakeFirst();
	return result.numUpdatedRows > 0n;
}

/** A stored title as it is displayed: the title itself, or the localized default when it is null or blank. */
export function displayedSessionTitle(
	title: string | null | undefined,
	locale: UserSettingsLocale | null | undefined,
): string {
	return title?.trim() ? title : untitledSessionTitle(locale);
}

/**
 * A fork's title: the source title (or the localized default for an untitled source) plus the localized fork
 * suffix. A source title that already ends with either locale's suffix gets no second one, so a fork of a fork
 * keeps the title it was given; otherwise the base is cut (in code points, then trimmed) so that the title
 * stays within `SESSION_TITLE_MAX_CHARS`. A retry with the same request id returns the row this produced, so
 * the title is stable.
 */
export function forkedSessionTitle(
	sourceTitle: string | null | undefined,
	locale: UserSettingsLocale | null | undefined,
): string {
	const words = WORDS[titleLocale(locale)];
	const base = fitSessionTitle(sourceTitle?.trim() ? sourceTitle : words.untitled);
	if (base.endsWith(WORDS.en.forkSuffix) || base.endsWith(WORDS["zh-CN"].forkSuffix)) return base;
	const available = SESSION_TITLE_MAX_CHARS - Array.from(words.forkSuffix).length;
	return `${cutSessionTitle(base, available)}${words.forkSuffix}`;
}
