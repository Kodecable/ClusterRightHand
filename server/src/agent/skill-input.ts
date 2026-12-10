import type { EntryDraft, EntryRecord, HarnessSettings } from "@earendil-works/pi-durable";
import type { LibraryBackend } from "../library/backend.ts";
import { findLibraryFile } from "../library/files.ts";
import { invokedSkillName, invokedSkillPath, readInvokedSkill } from "../library/invoked-skill.ts";
import { findUserLibrary } from "../library/library.ts";
import { getServerLogger } from "../logging/logging.ts";
import type { Db } from "../storage/db.ts";
import { replaceInvalidText } from "../util/text.ts";

const log = getServerLogger("agent");

type ResolveInput = NonNullable<HarnessSettings["resolveInput"]>;
const SKILL_RESTORED = "crh.skill_restored";

/** Only an active entry carrying the loaded skill counts. The invocation note itself carries no marker. */
function skillIsLoaded(entries: readonly EntryRecord[], libraryId: string, path: string): boolean {
	const edited = new Set<number>();
	const active = new Set(entries.map((entry) => entry.id));
	for (const entry of entries.toReversed()) {
		const hasContent =
			(entry.kind === "crh.user_input" && !edited.has(entry.id)) ||
			(entry.kind === SKILL_RESTORED &&
				entry.edits?.some((edit) => active.has(edit.target) && !edited.has(edit.target)));
		if (hasContent) {
			const data = entry.data as { skill?: { libraryId?: unknown; path?: unknown } } | undefined;
			if (data?.skill?.libraryId === libraryId && data.skill.path === path) return true;
		}
		for (const edit of entry.edits ?? []) edited.add(edit.target);
	}
	return false;
}

/** Resolve against the context selected at placement, including earlier inputs placed in the same commit. */
export function skillInputSettings(
	db: Db,
	backend: LibraryBackend | undefined,
): Required<Pick<HarnessSettings, "resolveInput" | "restoreInputContext">> {
	const resolveInput: ResolveInput = async ({ conversationId, content, entry, activeEntries }) => {
		if (entry.kind !== "crh.user_input" || !Array.isArray(content)) return undefined;
		const first = content[0];
		const name = first?.type === "text" ? invokedSkillName(first.text) : undefined;
		const path = name === undefined ? undefined : invokedSkillPath(name);
		if (name === undefined || path === undefined) return undefined;
		const data = entry.data;
		if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
		const { skillReuse, ...placedData } = data;
		const extra =
			skillReuse === true ? [] : [{ type: "text" as const, text: `The user is invoking the ${name} skill.` }];
		const withExtra = (...blocks: { type: "text"; text: string }[]) => [
			...content.slice(0, -1),
			...extra,
			...blocks,
			...content.slice(-1),
		];
		const unavailable = () => ({
			content: withExtra({
				type: "text",
				text: `The server could not load ${path}. Tell the user the skill could not be loaded.`,
			}),
			data: placedData,
		});
		try {
			const session = await db
				.selectFrom("sessions")
				.select("owner_user_id")
				.where("conversation_id", "=", String(conversationId))
				.executeTakeFirst();
			if (!session) return undefined;
			const library = await findUserLibrary(db, session.owner_user_id);
			if (!library) return skillReuse === true ? unavailable() : undefined;
			const libraryId = library.row.id;
			if (skillIsLoaded(activeEntries, libraryId, path)) {
				return skillReuse === true ? undefined : { content: withExtra(), data: { ...placedData, skillReuse: true } };
			}
			const file = await findLibraryFile(db, libraryId, path);
			if (!file) return skillReuse === true ? unavailable() : undefined;
			const body = await readInvokedSkill(backend, library, file);
			return {
				content: withExtra({ type: "text", text: replaceInvalidText(body) }),
				data: { ...placedData, skill: { libraryId, path } },
			};
		} catch (err) {
			// Queued input is already accepted. Keep the failure with it without marking the skill as loaded.
			log.warn("could not load {path} for conversation {conversationId}: {error}", {
				path,
				conversationId,
				error: err,
			});
			return unavailable();
		}
	};

	return {
		resolveInput,
		async restoreInputContext({ conversationId, activeEntries, runInputIds }) {
			// A blocking compaction can land after placement, leaving an in-flight reuse note without its body.
			const restored: EntryDraft[] = [];
			const edited = new Set(activeEntries.flatMap((entry) => entry.edits?.map((edit) => edit.target) ?? []));
			const names = new Set<string>();
			for (const entry of activeEntries) {
				const data = entry.data as { skillReuse?: unknown } | undefined;
				if (
					entry.kind !== "crh.user_input" ||
					!runInputIds.has(entry.id) ||
					edited.has(entry.id) ||
					data?.skillReuse !== true
				)
					continue;
				const message = entry.model?.[0];
				if (message?.role !== "user" || !Array.isArray(message.content)) continue;
				const first = message.content[0];
				const name = first?.type === "text" ? invokedSkillName(first.text) : undefined;
				if (name === undefined || names.has(name)) continue;
				names.add(name);
				const resolved = await resolveInput({
					conversationId,
					content: message.content,
					entry: { kind: entry.kind, data: entry.data },
					activeEntries,
				});
				if (resolved === undefined) continue;
				const skill = (resolved.data as { skill?: { libraryId: string; path: string } } | undefined)?.skill;
				restored.push({
					kind: SKILL_RESTORED,
					...(skill === undefined ? {} : { data: { skill } }),
					edits: [{ target: entry.id, action: "replace", messages: [{ ...message, content: resolved.content }] }],
				});
			}
			return restored;
		},
	};
}
