import type { EntryRecord, SessionEvent, SessionGoal, TodoItem } from "@crh/api";
import { useCallback, useEffect, useRef, useState } from "react";
import { type ApiError, enc } from "@/lib/api/client";
import { subscribeSse } from "@/lib/api/sse";
import { initialState, prependHistory, reduceAll, type SessionState } from "./session-reducer";
import { TranscriptStreams } from "./transcript-streams";

export type Connection = "connecting" | "live" | "reconnecting";

export interface SessionEvents {
	/** The structural transcript state; the streaming text itself lives in `streams`. */
	state: SessionState;
	connection: Connection;
	/**
	 * A terminal stream failure (401, 403 or 404): the subscription closed and
	 * no reconnect is scheduled, so the page must not keep showing its state.
	 */
	error: ApiError | undefined;
	streams: TranscriptStreams;
	/** Prepends a page loaded from `GET /sessions/:id/entries`, without disturbing the live stream. */
	applyHistory: (entries: readonly EntryRecord[], historyCursor: string | null) => void;
	/**
	 * Bumped when a job of this session may have changed: a `job.changed` event, or a
	 * `snapshot` because a reconnect may have missed some (doc/design/jobs.md "WebUI and API"). The
	 * background bar refreshes its live levels on every bump.
	 */
	jobsRevision: number;
	/**
	 * The newest list a `todo.changed` event carried, or undefined when this connection has not seen one.
	 * The page falls back to the session view's `todos` until then.
	 */
	todos: readonly TodoItem[] | null | undefined;
	goal?: SessionGoal | null;
}

/** Whether an event makes the session's jobs stale. */
function touchesJobs(event: SessionEvent): boolean {
	return event.type === "snapshot" || event.type === "job.changed";
}

/** The shape the stream promises; anything else is dropped rather than fed to the reducer. */
function isSessionEvent(value: unknown): value is SessionEvent {
	return value !== null && typeof value === "object" && typeof (value as { type?: unknown }).type === "string";
}

/**
 * A cheap identity of everything the transcript list has to re-render for.
 * Deliberately excludes the growing text of the streaming message and of a
 * running tool: those live in `TranscriptStreams`, subscribed by their row.
 *
 * Tool details are part of it because a details-only update would otherwise never
 * reach React. The reducer serializes them once when they change (`detailsKey`),
 * so a batch costs no `JSON.stringify` over the whole tool map.
 */
export function structureKey(state: SessionState): string {
	const first = state.entries[0]?.id ?? "";
	const last = state.entries[state.entries.length - 1]?.id ?? "";
	const blocks = state.streaming?.content.map((block) => block.type).join(",") ?? "";
	const tools = Object.values(state.tools)
		.map((tool) => `${tool.callId}:${tool.status}:${tool.detailsKey}`)
		.sort()
		.join(",");
	return [
		state.ready,
		state.entries.length,
		first,
		last,
		state.liveKey ?? "",
		blocks,
		tools,
		state.running,
		state.compactions.map((compaction) => compaction.taskId).join(","),
		state.queued,
		state.pending.map((item) => item.clientId).join(","),
		state.retry ?? "",
		state.failure ?? "",
		state.historyCursor ?? "",
	].join("|");
}

/**
 * Follows `GET /api/sessions/:id/events` (doc/design/webui.md "Session event stream and history").
 *
 * A reconnect starts with a fresh snapshot, which replaces the state. Event
 * batches are reduced into a ref; only a change of the transcript's structure
 * is committed to React, while the growing text goes to the per-row stores, so
 * a fast stream does not re-render the message list. History pages arrive
 * through `prependHistory` on the same reducer state, so they can never
 * overwrite the live message.
 */
export function useSessionEvents(id: string | undefined): SessionEvents {
	const [goal, setGoal] = useState<SessionGoal | null>(null);
	const [state, setState] = useState<SessionState>(initialState);
	const [connection, setConnection] = useState<Connection>("connecting");
	const [error, setError] = useState<ApiError | undefined>(undefined);
	const [jobsRevision, setJobsRevision] = useState(0);
	const [todos, setTodos] = useState<readonly TodoItem[] | null | undefined>(undefined);
	const stateRef = useRef<SessionState>(initialState);
	const publishedKey = useRef<string | null>(null);
	const streamsRef = useRef<TranscriptStreams>(new TranscriptStreams());
	const streams = streamsRef.current;

	useEffect(() => {
		stateRef.current = initialState;
		publishedKey.current = null;
		streams.disposeAll();
		setState(initialState);
		setTodos(undefined);
		setGoal(null);
		setError(undefined);
		if (id === undefined || id === "") {
			setConnection("connecting");
			return;
		}
		setConnection("connecting");
		const unsubscribe = subscribeSse({
			url: `/api/sessions/${enc(id)}/events`,
			events: ["events"],
			onEvent: (name, data) => {
				if (name !== "events" || !Array.isArray(data)) return;
				const events = data.filter(isSessionEvent);
				if (events.length === 0) return;
				if (events.some(touchesJobs)) setJobsRevision((value) => value + 1);
				for (const event of events) {
					if (event.type === "todo.changed") setTodos(event.todos);
					if (event.type === "goal.changed") setGoal(event.goal);
					if (event.type === "snapshot") setGoal(event.snapshot.goal ?? null);
				}
				const next = reduceAll(stateRef.current, events);
				stateRef.current = next;
				streams.sync(next);
				const key = structureKey(next);
				// A snapshot can change hidden state (the streamed-row keys it drops)
				// without changing the list's structure; it must still reach React.
				if (events.some((event) => event.type === "snapshot") || key !== publishedKey.current) {
					publishedKey.current = key;
					setState(next);
				}
				setConnection("live");
			},
			onOpen: () => setConnection("live"),
			onError: () => setConnection("reconnecting"),
			onTerminal: (terminal) => setError(terminal),
		});
		return () => {
			unsubscribe();
			streams.disposeAll();
		};
	}, [id, streams]);

	const applyHistory = useCallback(
		(entries: readonly EntryRecord[], historyCursor: string | null) => {
			const next = prependHistory(stateRef.current, entries, historyCursor);
			if (next === stateRef.current) return;
			stateRef.current = next;
			streams.sync(next);
			const key = structureKey(next);
			if (key !== publishedKey.current) {
				publishedKey.current = key;
				setState(next);
			}
		},
		[streams],
	);

	return { state, connection, error, streams, applyHistory, jobsRevision, todos, goal };
}
