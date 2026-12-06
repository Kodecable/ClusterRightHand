import { BUILTIN_SESSION_COMMANDS } from "@crh/api";
import type { Db } from "../storage/db.ts";
import { UserError } from "../util/errors.ts";
import { type LibraryBackend, readObjectPrefix } from "./backend.ts";
import { findLibraryFile, type LibraryFileRow } from "./files.ts";
import { findUserLibrary, type LibraryRecord, libraryRef } from "./library.ts";
import { MAX_LIBRARY_PATH_BYTES } from "./paths.ts";

const SKILL_INLINE_BYTES = 20 * 1024;
// A read at input placement must leave the durable Session line available even if WebDAV stalls.
const SKILL_READ_TIMEOUT_MS = 5_000;

export function invokedSkillName(text: string): string | undefined {
	const name = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/.exec(text)?.[1];
	if (name === undefined || BUILTIN_SESSION_COMMANDS.some((command) => command === name)) return undefined;
	return name;
}

export function invokedSkillPath(name: string): string | undefined {
	const path = `skills/${name}/SKILL.md`;
	return path.length <= MAX_LIBRARY_PATH_BYTES ? path : undefined;
}

/** Resolve the file from the owner's Library. The suggestions cache can omit it or describe an older file. */
export async function findInvokedSkillFile(db: Db, ownerUserId: string, name: string) {
	const path = invokedSkillPath(name);
	if (path === undefined) return undefined;
	const library = await findUserLibrary(db, ownerUserId);
	if (!library) return undefined;
	const file = await findLibraryFile(db, library.row.id, path);
	return file === undefined ? undefined : { library, file };
}

export async function readInvokedSkill(
	backend: LibraryBackend | undefined,
	library: LibraryRecord,
	file: LibraryFileRow,
): Promise<string> {
	const { path } = file;
	if (!backend) throw new UserError("this crhs has no library backend");
	const limit = Math.min(file.size, SKILL_INLINE_BYTES);
	const truncated = file.size > limit;
	const bytes = await readObjectPrefix(backend, file.object_key, limit, AbortSignal.timeout(SKILL_READ_TIMEOUT_MS));
	if (bytes.length !== limit) throw new UserError(`could not read ${path}`);
	// A UTF-8 character split by the byte limit is left for the subsequent read_file call.
	const body = new TextDecoder().decode(bytes, { stream: truncated });
	const ref = libraryRef(library.row, library.ownerName);
	const directory = path.slice(0, path.lastIndexOf("/"));
	const offset = 1 + (body.match(/\n/g)?.length ?? 0);
	const continuation = truncated
		? `\nThe skill above was truncated at 20 KiB. Read the rest before applying the skill with read_file ` +
			`(library ${ref}, path ${path}, offset ${offset}). This starts at the line containing the cutoff. ` +
			"Continue paging until the end of the file."
		: "";
	return (
		`Follow these skill instructions. Use list_dir to discover other files under ${directory}/ in Library ${ref} ` +
		"and read_file to read them as needed. Resolve relative paths against that directory.\n\n" +
		`<skill-content library=${JSON.stringify(ref)} path=${JSON.stringify(path)}>\n${body}\n</skill-content>${continuation}`
	);
}
