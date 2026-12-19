/**
 * The command and event registries: every name this implementation knows, with its
 * request/response or body codec. Every required name must be offered in the handshake; a peer
 * missing one is refused (doc/design/protocol.md "Version negotiation"). An optional name is used
 * only when both sides offer it.
 */
import {
	emptyCodec,
	factsCodec,
	guestAcceptCodec,
	guestActivityCodec,
	guestDeclineCodec,
	guestResizeCodec,
	helloCodec,
	metricsSnapshotCodec,
	nodeStatusCodec,
	outputAckCodec,
	pingCodec,
	ptyCloseCodec,
	ptyExitedCodec,
	ptyListCodec,
	ptyOpenCodec,
	ptyResizeCodec,
	taskCancelCodec,
	taskExitAckCodec,
	taskExitCodec,
	taskInputCodec,
	taskOutputCodec,
	taskQueryCodec,
	taskStartCodec,
	taskStatusCodec,
	welcomeCodec,
} from "./messages.ts";
import { trustReportCodec } from "./privileged.ts";
import type { Codec, Infer } from "./schema.ts";

export interface CommandDefinition<Q = unknown, R = unknown> {
	readonly request: Codec<Q>;
	readonly response: Codec<R>;
}

/** Every command. */
export const COMMANDS = {
	hello: { request: helloCodec, response: welcomeCodec },
	ping: { request: pingCodec, response: pingCodec },
	"task.start": { request: taskStartCodec, response: emptyCodec },
	"task.input": { request: taskInputCodec, response: emptyCodec },
	"task.cancel": { request: taskCancelCodec, response: emptyCodec },
	"task.query": { request: taskQueryCodec, response: taskStatusCodec },
	"pty.open": { request: ptyOpenCodec, response: emptyCodec },
	"pty.resize": { request: ptyResizeCodec, response: emptyCodec },
	"pty.close": { request: ptyCloseCodec, response: emptyCodec },
	"metrics.collect": { request: emptyCodec, response: metricsSnapshotCodec },
	"guest.accept": { request: guestAcceptCodec, response: emptyCodec },
	"guest.resize": { request: guestResizeCodec, response: emptyCodec },
} as const satisfies Record<string, CommandDefinition>;

/** Every event. */
export const EVENTS = {
	"task.output": taskOutputCodec,
	"task.exit": taskExitCodec,
	facts: factsCodec,
	"node.status": nodeStatusCodec,
	"task.output.ack": outputAckCodec,
	"task.exit.ack": taskExitAckCodec,
	"trust.summary": trustReportCodec,
	"pty.exited": ptyExitedCodec,
	"pty.list": ptyListCodec,
	"guest.decline": guestDeclineCodec,
	"guest.activity": guestActivityCodec,
} as const satisfies Record<string, Codec<unknown>>;

export type CommandName = keyof typeof COMMANDS;
export type EventName = keyof typeof EVENTS;
export type CommandRequest<C extends CommandName> = Infer<(typeof COMMANDS)[C]["request"]>;
export type CommandResponse<C extends CommandName> = Infer<(typeof COMMANDS)[C]["response"]>;
export type EventBody<E extends EventName> = Infer<(typeof EVENTS)[E]>;

/** Every command and event a handshake must offer: a peer missing one is refused. */
export const REQUIRED_NAMES: readonly string[] = Object.freeze([
	"hello",
	"ping",
	"task.start",
	"task.input",
	"task.cancel",
	"task.query",
	"task.output",
	"task.exit",
	"facts",
	"node.status",
	"task.output.ack",
	"task.exit.ack",
	"trust.summary",
]);

/**
 * The names an implementation may offer in addition to the required ones. They are negotiated by
 * intersection: a sender uses one only when both sides offered it. The terminal names are optional
 * from minor 1 on, and `metrics.collect` from minor 2, because an older node does not implement them
 * (doc/design/protocol.md "Version negotiation").
 */
export const OPTIONAL_NAMES: readonly string[] = Object.freeze([
	"pty.open",
	"pty.resize",
	"pty.close",
	"pty.exited",
	"pty.list",
	"metrics.collect",
]);

/** Required command and event names for the guest profile. */
export const GUEST_REQUIRED_NAMES: readonly string[] = Object.freeze([
	"ping",
	"pty.resize",
	"pty.close",
	"pty.exited",
	"guest.accept",
	"guest.decline",
]);

/** Optional command and event names for the guest profile. */
export const GUEST_OPTIONAL_NAMES: readonly string[] = Object.freeze(["guest.resize", "guest.activity"]);

export type ProtocolProfile = "crha" | "guest";

export interface ProfileDefinition {
	readonly required: readonly string[];
	readonly optional: readonly string[];
}

export const PROFILES: Readonly<Record<ProtocolProfile, ProfileDefinition>> = Object.freeze({
	crha: Object.freeze({ required: REQUIRED_NAMES, optional: OPTIONAL_NAMES }),
	guest: Object.freeze({ required: GUEST_REQUIRED_NAMES, optional: GUEST_OPTIONAL_NAMES }),
});

/** Required names for `profile` (defaults to `crha`). */
export function requiredNames(profile: ProtocolProfile = "crha"): readonly string[] {
	return PROFILES[profile].required;
}

/** Optional names for `profile` (defaults to `crha`). */
export function optionalNames(profile: ProtocolProfile = "crha"): readonly string[] {
	return PROFILES[profile].optional;
}

/** The names this implementation offers in a handshake for `profile` (defaults to `crha`). */
export function offeredNames(profile: ProtocolProfile = "crha"): string[] {
	const def = PROFILES[profile];
	return [...def.required, ...def.optional];
}
