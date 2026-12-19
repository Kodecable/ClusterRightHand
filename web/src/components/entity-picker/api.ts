import type {
	DirectoryResponse,
	LibraryListResponse,
	NodeGroupListResponse,
	NodeListResponse,
	PtyListResponse,
	PtyView,
	SessionListItem,
	SigningCredentialView,
	SshCredential,
	UserGroupListResponse,
	UserListResponse,
} from "@crh/api";
import { msg, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { sha256 } from "@noble/hashes/sha2.js";
import { useQuery } from "@tanstack/react-query";
import { nodeStatusLabel } from "@/components/status-badge";
import { http, queryString } from "@/lib/api/client";
import { displaySessionTitle } from "@/lib/session-title";
import { signingCredentialKeyId } from "@/lib/signing-credential-key";
import { terminalHeading, terminalHostLabel, terminalStateLabel } from "@/lib/terminal-format";

/**
 * The data half of EntityPicker: one search hook per entity kind (doc/design/webui.md "Entity search").
 * Most requests use the existing list endpoints' `q` / `limit` / `ids` parameters, so no picker ever
 * downloads the whole directory. SSH credentials are a short, administrator-only list fetched whole and
 * filtered here.
 */

export type EntityKind =
	| "user"
	| "userGroup"
	| "node"
	| "nodeGroup"
	| "directory"
	| "nodeTarget"
	| "terminalNode"
	| "libraryOwner"
	| "library"
	| "sshCredential"
	| "signingCredential"
	| "session"
	| "terminal";

/** The concrete kind of one option; `directory` combines users and user groups. */
export type EntityOptionKind =
	| "user"
	| "userGroup"
	| "node"
	| "nodeGroup"
	| "sshCredential"
	| "signingCredential"
	| "session"
	| "terminal";

export interface EntityOption {
	id: string;
	kind: EntityOptionKind;
	/** What the picker shows as the item's main line (a display name, a node name, …). */
	primary: string;
	/** The muted second line, when the entity has one worth showing. */
	secondary?: string;
	/** An inactive user or node; callers that must keep their old filter pass `includeDisabled={false}`. */
	disabled?: boolean;
}

export interface EntitySearchPage {
	options: EntityOption[];
	/** True when the server had more matches than `limit` (50). */
	more: boolean;
}

/** The picker's server-side page size; well under the API's 100. */
export const ENTITY_PICKER_LIMIT = 50;

/**
 * The picker's cache keys. They sit under the owning feature's root (`["users"]`, `["nodes"]`,
 * `["node-groups"]`), so a create/rename/delete that invalidates that root also refreshes the
 * picker without every mutation knowing about EntityPicker.
 */
const ROOTS: Record<EntityKind, readonly string[]> = {
	user: ["users", "picker"],
	userGroup: ["users", "user-groups", "picker"],
	node: ["nodes", "picker"],
	nodeGroup: ["node-groups", "picker"],
	directory: ["users", "directory-picker"],
	// Node and node-group mutations both invalidate `["nodes"]`, so one root refreshes both halves.
	nodeTarget: ["nodes", "picker", "node-target"],
	// Only crha nodes can host a terminal; the picker asks the node list for that transport.
	terminalNode: ["nodes", "picker", "terminal-node"],
	// The terminal page resolves a session the terminal's user owns; the sessions root refreshes it.
	session: ["sessions", "picker"],
	// A library owner is a user or a user group, chosen by its library reference as the option id.
	libraryOwner: ["libraries", "picker"],
	// The caller's own libraries and their user groups' libraries, with the reference as the option id.
	library: ["libraries", "picker"],
	// The credential page invalidates `["ssh-credentials"]` on create and delete.
	sshCredential: ["ssh-credentials", "picker"],
	// The signing credentials page invalidates `["signing-credentials"]` on create, delete and registration.
	signingCredential: ["signing-credentials", "picker"],
	// Creating, resizing or ending a terminal invalidates `["terminals"]`, which refreshes this list.
	terminal: ["terminals", "picker"],
};

export const entityPickerKeys = {
	search: (kind: EntityKind, q: string, scopeKey = "") => [...ROOTS[kind], "search", scopeKey, q] as const,
	ids: (kind: EntityKind, ids: readonly string[], scopeKey = "") =>
		[...ROOTS[kind], "ids", scopeKey, [...ids].sort()] as const,
};

/** The session kind's scope: whose sessions, and whether the caller reaches another owner's list. */
export interface EntitySessionScope {
	ownerId?: string;
	scope?: "mine" | "all";
	/** The terminal kind's scope: a terminal associated with this session is listed first and marked. */
	sessionId?: string;
}

function sessionScopeKey(options: EntitySessionScope): string {
	return `${options.ownerId ?? ""}:${options.scope ?? "mine"}:${options.sessionId ?? ""}`;
}

function sessionSearchParams(
	options: EntitySessionScope,
	params: { q?: string; limit?: number; ids?: string },
): string {
	return queryString({
		...params,
		...(options.ownerId === undefined ? {} : { ownerId: options.ownerId }),
		...(options.scope === undefined ? {} : { scope: options.scope }),
	});
}

type SessionPickerResponse = { items: SessionListItem[]; nextCursor: string | null };

function countText(i18n: ReturnType<typeof useLingui>["i18n"], count: number): string {
	return i18n._(
		plural(count, {
			one: "# member",
			other: "# members",
		}),
	);
}

function userOption(user: { id: string; username: string; displayName: string; status?: string }): EntityOption {
	const primary = user.displayName || user.username;
	return {
		id: user.id,
		kind: "user",
		primary,
		// The username is the one stable handle when it differs from the shown name.
		...(user.displayName && user.displayName !== user.username ? { secondary: `@${user.username}` } : {}),
		// A disabled account may be shown by the member editor but must not gain new access.
		disabled: user.status !== undefined && user.status !== "active",
	};
}

/** A node anywhere it is chosen as a target: the hostname and status explain the name. */
function nodeOption(
	node: { id: string; name: string; hostname: string | null; status: string; connected?: boolean | null },
	i18n: ReturnType<typeof useLingui>["i18n"],
): EntityOption {
	return {
		id: node.id,
		kind: "node",
		primary: node.name,
		secondary: [node.hostname, nodeStatusLabel(i18n, node.status, node.connected)]
			.filter((part) => part !== null && part !== "")
			.join(" · "),
		disabled: node.status !== "active",
	};
}

/** A grant target: the hostname alone distinguishes same-named nodes in the merged list. */
function nodeTargetNodeOption(node: {
	id: string;
	name: string;
	hostname: string | null;
	status: string;
	connected?: boolean | null;
}): EntityOption {
	return {
		id: node.id,
		kind: "node",
		primary: node.name,
		secondary: node.hostname === null || node.hostname === "" ? undefined : node.hostname,
		disabled: node.status !== "active",
	};
}

/** A node group grant target: the member count is its useful second line. */
function nodeTargetGroupOption(
	group: { id: string; name: string; memberIds: string[] },
	i18n: ReturnType<typeof useLingui>["i18n"],
): EntityOption {
	return {
		id: group.id,
		kind: "nodeGroup",
		primary: group.name,
		secondary: countText(i18n, group.memberIds.length),
	};
}

/** The OpenSSH SHA256 fingerprint of an authorized_keys line, as OpenSSH prints it. */
function publicKeyFingerprint(publicKey: string): string {
	const encoded = publicKey.trim().split(/\s+/)[1] ?? "";
	const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
	let binary = "";
	for (const byte of sha256(bytes)) binary += String.fromCharCode(byte);
	return `SHA256:${btoa(binary).replace(/=+$/, "")}`;
}

/** An SSH credential: its name (or fingerprint when unnamed) over the public key's fingerprint. */
function sshCredentialOption(credential: SshCredential): EntityOption {
	const fingerprint = publicKeyFingerprint(credential.publicKey);
	return {
		id: credential.id,
		kind: "sshCredential",
		primary: credential.name.trim() || fingerprint,
		secondary: fingerprint,
	};
}

/** A signing credential: its name over its kind and key id. */
function signingCredentialOption(
	credential: SigningCredentialView,
	i18n: ReturnType<typeof useLingui>["i18n"],
): EntityOption {
	const kind = i18n._(credential.kind === "ssh" ? msg`SSH key` : msg`Passkey`);
	return {
		id: credential.id,
		kind: "signingCredential",
		primary: credential.name,
		secondary: `${kind} · ${signingCredentialKeyId(credential)}`,
	};
}

/** A session candidate: its display title, with the owner's name when another owner is shown. */
function sessionOption(
	session: SessionListItem,
	i18n: ReturnType<typeof useLingui>["i18n"],
	showOwner: boolean,
): EntityOption {
	return {
		id: session.id,
		kind: "session",
		primary: displaySessionTitle(session.title, i18n),
		...(showOwner && session.ownerName !== "" ? { secondary: session.ownerName } : {}),
	};
}

/** A terminal candidate: what the program calls itself over the node and the lifecycle state. */
function terminalOption(
	terminal: PtyView,
	i18n: ReturnType<typeof useLingui>["i18n"],
	sessionId: string | undefined,
): EntityOption {
	const parts = [terminalHostLabel(terminal.host), terminalStateLabel(i18n, terminal.state)];
	if (sessionId !== undefined && terminal.sessionIds.includes(sessionId)) {
		parts.push(i18n._(msg`This session`));
	}
	return {
		id: terminal.id,
		kind: "terminal",
		primary: terminalHeading(terminal.title, terminal.argv, i18n._(msg`Terminal`)),
		secondary: parts.join(" · "),
		disabled: terminal.state === "exited",
	};
}

/** Fetches one search page; the response mapping is shared with the label lookup. */
async function fetchSearch(
	kind: EntityKind,
	q: string,
	i18n: ReturnType<typeof useLingui>["i18n"],
	signal: AbortSignal,
	session: EntitySessionScope,
): Promise<EntitySearchPage> {
	const params = queryString({ q, limit: ENTITY_PICKER_LIMIT });
	switch (kind) {
		case "user": {
			const body = await http.get<UserListResponse>(`/users${params}`, { signal });
			return { options: body.users.map((user) => userOption(user)), more: body.more === true };
		}
		case "userGroup": {
			const body = await http.get<UserGroupListResponse>(`/user-groups${params}`, { signal });
			return {
				options: body.groups.map((group) => ({
					id: group.id,
					kind: "userGroup",
					primary: group.name,
					secondary: countText(i18n, group.memberIds.length),
				})),
				more: body.more === true,
			};
		}
		case "node": {
			const body = await http.get<NodeListResponse>(`/nodes${params}`, { signal });
			return {
				options: body.nodes.map((node) => nodeOption(node, i18n)),
				more: body.more === true,
			};
		}
		case "terminalNode": {
			const nodeParams = queryString({ q, limit: ENTITY_PICKER_LIMIT, transport: "client" });
			const body = await http.get<NodeListResponse>(`/nodes${nodeParams}`, { signal });
			return {
				options: body.nodes.map((node) => nodeOption(node, i18n)),
				more: body.more === true,
			};
		}
		case "nodeGroup": {
			const body = await http.get<NodeGroupListResponse>(`/node-groups${params}`, { signal });
			return {
				options: body.groups.map((group) => ({
					id: group.id,
					kind: "nodeGroup",
					primary: group.name,
					secondary: countText(i18n, group.memberIds.length),
				})),
				more: body.more === true,
			};
		}
		case "directory": {
			const body = await http.get<DirectoryResponse>(`/directory${params}`, { signal });
			return {
				options: [
					...body.users.map((user) => userOption(user)),
					...body.userGroups.map((group) => ({
						id: group.id,
						kind: "userGroup" as const,
						primary: group.name,
					})),
				],
				more: body.more === true,
			};
		}
		case "nodeTarget": {
			const [nodes, groups] = await Promise.all([
				http.get<NodeListResponse>(`/nodes${params}`, { signal }),
				http.get<NodeGroupListResponse>(`/node-groups${params}`, { signal }),
			]);
			return {
				options: [
					...nodes.nodes.map((node) => nodeTargetNodeOption(node)),
					...groups.groups.map((group) => nodeTargetGroupOption(group, i18n)),
				],
				more: nodes.more === true || groups.more === true,
			};
		}
		case "libraryOwner": {
			// The picker is shown to administrators, so it searches the full (administrator-only)
			// lists; that also reaches a disabled user's library. The id is the library reference.
			const [users, groups] = await Promise.all([
				http.get<UserListResponse>(`/users${params}`, { signal }),
				http.get<UserGroupListResponse>(`/user-groups${params}`, { signal }),
			]);
			return {
				options: [
					...users.users.map((user) => ({
						id: `user:${user.username}`,
						kind: "user" as const,
						primary: user.username,
						secondary: user.displayName || undefined,
						disabled: user.status !== "active",
					})),
					...groups.groups.map((group) => ({
						id: `user_group:${group.name}`,
						kind: "userGroup" as const,
						primary: group.name,
						secondary: i18n._(msg`User group`),
					})),
				],
				more: users.more === true || groups.more === true,
			};
		}
		case "library": {
			// The reachable libraries are a short list; filtering here keeps the picker simple.
			const body = await http.get<LibraryListResponse>("/libraries", { signal });
			const needle = q.toLowerCase();
			return {
				options: body.libraries
					.map(
						(library): EntityOption => ({
							id: library.ref,
							kind: library.ownerKind === "user" ? "user" : "userGroup",
							primary: library.ownerDisplayName || library.ownerName,
							secondary: i18n._(library.ownerKind === "user" ? msg`User` : msg`User group`),
						}),
					)
					.filter((option) => option.primary.toLowerCase().includes(needle)),
				more: false,
			};
		}
		case "sshCredential": {
			// The endpoint returns the whole (administrator-only, short) list; filtering here keeps it tidy.
			const body = await http.get<{ credentials: SshCredential[] }>("/ssh-credentials", { signal });
			const needle = q.toLowerCase();
			return {
				options: body.credentials
					.filter((credential) => {
						const option = sshCredentialOption(credential);
						return (
							option.primary.toLowerCase().includes(needle) || (option.secondary ?? "").toLowerCase().includes(needle)
						);
					})
					.map(sshCredentialOption),
				more: false,
			};
		}
		case "signingCredential": {
			// The short, per-user list is fetched whole and filtered here, like SSH credentials.
			const body = await http.get<{ signingCredentials: SigningCredentialView[] }>("/me/signing-credentials", {
				signal,
			});
			const needle = q.toLowerCase();
			return {
				options: body.signingCredentials
					.map((credential) => signingCredentialOption(credential, i18n))
					.filter(
						(option) =>
							option.primary.toLowerCase().includes(needle) || (option.secondary ?? "").toLowerCase().includes(needle),
					),
				more: false,
			};
		}
		case "session": {
			const body = await http.get<SessionPickerResponse>(
				`/sessions${sessionSearchParams(session, { q, limit: ENTITY_PICKER_LIMIT })}`,
				{
					signal,
				},
			);
			return {
				options: body.items.map((item) => sessionOption(item, i18n, session.ownerId !== undefined)),
				more: body.nextCursor !== null,
			};
		}
		case "terminal": {
			// A person's reachable terminals are a short list (the API caps them), so it is fetched whole and
			// filtered here; the session's own come first because that is what a session-side picker is for.
			const body = await http.get<PtyListResponse>("/ptys", { signal });
			const needle = q.toLowerCase();
			const options = body.terminals
				.map((terminal) => terminalOption(terminal, i18n, session.sessionId))
				.filter(
					(option) =>
						needle === "" ||
						option.primary.toLowerCase().includes(needle) ||
						(option.secondary ?? "").toLowerCase().includes(needle),
				);
			const own = session.sessionId;
			return {
				options:
					own === undefined
						? options
						: [
								...options.filter((option) => option.secondary?.includes(i18n._(msg`This session`)) === true),
								...options.filter((option) => option.secondary?.includes(i18n._(msg`This session`)) !== true),
							],
				more: false,
			};
		}
	}
}

/** The current search page for `q`; `enabled` keeps it idle until the popup opens. */
export function useEntitySearch(kind: EntityKind, q: string, enabled: boolean, session: EntitySessionScope = {}) {
	const { i18n } = useLingui();
	return useQuery({
		queryKey: entityPickerKeys.search(kind, q, sessionScopeKey(session)),
		enabled,
		queryFn: ({ signal }) => fetchSearch(kind, q, i18n, signal, session),
	});
}

async function fetchLabelsChunk(
	kind: EntityKind,
	ids: readonly string[],
	i18n: ReturnType<typeof useLingui>["i18n"],
	signal: AbortSignal,
	session: EntitySessionScope,
): Promise<EntityOption[]> {
	const params = queryString({ ids: ids.join(",") });
	switch (kind) {
		case "user": {
			const body = await http.get<UserListResponse>(`/users${params}`, { signal });
			return body.users.map((user) => userOption(user));
		}
		case "userGroup": {
			const body = await http.get<UserGroupListResponse>(`/user-groups${params}`, { signal });
			return body.groups.map((group) => ({
				id: group.id,
				kind: "userGroup",
				primary: group.name,
				secondary: countText(i18n, group.memberIds.length),
			}));
		}
		case "node": {
			const body = await http.get<NodeListResponse>(`/nodes${params}`, { signal });
			return body.nodes.map((node) => nodeOption(node, i18n));
		}
		case "terminalNode": {
			const body = await http.get<NodeListResponse>(
				`/nodes${queryString({ ids: ids.join(","), transport: "client" })}`,
				{
					signal,
				},
			);
			return body.nodes.map((node) => nodeOption(node, i18n));
		}
		case "nodeGroup": {
			const body = await http.get<NodeGroupListResponse>(`/node-groups${params}`, { signal });
			return body.groups.map((group) => ({
				id: group.id,
				kind: "nodeGroup",
				primary: group.name,
				secondary: countText(i18n, group.memberIds.length),
			}));
		}
		case "directory": {
			const body = await http.get<DirectoryResponse>(`/directory${params}`, { signal });
			return [
				...body.users.map((user) => userOption(user)),
				...body.userGroups.map((group) => ({
					id: group.id,
					kind: "userGroup" as const,
					primary: group.name,
				})),
			];
		}
		case "nodeTarget": {
			const [nodes, groups] = await Promise.all([
				http.get<NodeListResponse>(`/nodes${params}`, { signal }),
				http.get<NodeGroupListResponse>(`/node-groups${params}`, { signal }),
			]);
			return [
				...nodes.nodes.map((node) => nodeTargetNodeOption(node)),
				...groups.groups.map((group) => nodeTargetGroupOption(group, i18n)),
			];
		}
		case "libraryOwner":
			// The id already carries the kind and the name, so a selected reference needs no request.
			return ids.flatMap((id) => {
				const separator = id.indexOf(":");
				if (separator === -1) return [];
				const kind = id.slice(0, separator);
				const name = id.slice(separator + 1);
				if ((kind !== "user" && kind !== "user_group") || name === "") return [];
				return [{ id, kind: kind === "user" ? ("user" as const) : ("userGroup" as const), primary: name }];
			});
		case "library": {
			const body = await http.get<LibraryListResponse>("/libraries", { signal });
			const wanted = new Set(ids);
			return body.libraries
				.filter((library) => wanted.has(library.ref))
				.map(
					(library): EntityOption => ({
						id: library.ref,
						kind: library.ownerKind === "user" ? "user" : "userGroup",
						primary: library.ownerDisplayName || library.ownerName,
					}),
				);
		}
		case "sshCredential": {
			const body = await http.get<{ credentials: SshCredential[] }>("/ssh-credentials", { signal });
			const wanted = new Set(ids);
			return body.credentials.filter((credential) => wanted.has(credential.id)).map(sshCredentialOption);
		}
		case "signingCredential": {
			const body = await http.get<{ signingCredentials: SigningCredentialView[] }>("/me/signing-credentials", {
				signal,
			});
			const wanted = new Set(ids);
			return body.signingCredentials
				.filter((credential) => wanted.has(credential.id))
				.map((credential) => signingCredentialOption(credential, i18n));
		}
		case "session": {
			const body = await http.get<SessionPickerResponse>(
				`/sessions${sessionSearchParams(session, { ids: ids.join(",") })}`,
				{ signal },
			);
			return body.items.map((item) => sessionOption(item, i18n, session.ownerId !== undefined));
		}
		case "terminal": {
			const body = await http.get<PtyListResponse>("/ptys", { signal });
			const wanted = new Set(ids);
			return body.terminals
				.filter((terminal) => wanted.has(terminal.id))
				.map((terminal) => terminalOption(terminal, i18n, session.sessionId));
		}
	}
}

/** The API accepts at most 100 ids at once; a long multi-selection is resolved in chunks. */
async function fetchLabels(
	kind: EntityKind,
	ids: readonly string[],
	i18n: ReturnType<typeof useLingui>["i18n"],
	signal: AbortSignal,
	session: EntitySessionScope,
): Promise<EntityOption[]> {
	const chunks: string[][] = [];
	for (let index = 0; index < ids.length; index += 100) chunks.push(ids.slice(index, index + 100));
	const pages = await Promise.all(chunks.map((chunk) => fetchLabelsChunk(kind, chunk, i18n, signal, session)));
	return pages.flat();
}

/**
 * Resolves the labels of the values already selected, even when they are outside the current
 * search results. The query key is the sorted id list and the session scope, so the same selection
 * is one cache entry.
 */
export function useEntityLabels(kind: EntityKind, ids: readonly string[], session: EntitySessionScope = {}) {
	const { i18n } = useLingui();
	return useQuery({
		queryKey: entityPickerKeys.ids(kind, ids, sessionScopeKey(session)),
		enabled: ids.length > 0,
		queryFn: ({ signal }) => fetchLabels(kind, [...ids].sort(), i18n, signal, session),
	});
}
