import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowDownIcon, LoaderCircleIcon } from "lucide-react";
import { type UIEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Virtualizer, type VirtualizerHandle } from "virtua";
import { Button } from "@/components/ui/button";
import { TurnDeliveries } from "./deliveries";
import { PendingRow } from "./pending-row";
import type { PendingInput } from "./session-events";
import type { DeliveryDetails } from "./tool-details";
import type { TranscriptItem } from "./transcript-items";
import { ReplyActionsRow, RetryingRow, RunningRow, TranscriptRow, TurnSummaryRow } from "./transcript-row";
import type { TranscriptStreams } from "./transcript-streams";
import { TURN_RAIL_MIN_WIDTH, TurnRail } from "./turn-rail";
import { buildTranscriptTurns } from "./turns";

const END_THRESHOLD = 80;
const SETTLE_MS = 2_000;
const ANCHOR_MS = 400;
const LOAD_DEBOUNCE_MS = 120;
/** How long a jumped-to entry keeps its highlight before it fades (doc/design/webui.md "Jumping to a message"). */
const HIGHLIGHT_MS = 2_000;

/** A request to bring one entry into view: a search/link hit centers it, a turn-rail jump starts at the top. */
export interface TranscriptFocusRequest {
	entryId: string;
	align: "center" | "start";
	/** Changes with every request, so asking for the same entry twice scrolls again. */
	token: number;
}

interface Anchor {
	id: string;
	top: number;
}

interface PrependAnchor extends Anchor {
	/** The transcript's first item when the page was requested; the anchor is applied once this changes. */
	firstId: string;
}

type TranscriptDisplayRow =
	| {
			kind: "item";
			key: string;
			item: TranscriptItem;
			finalReply: boolean;
			forkable: boolean;
	  }
	| {
			kind: "summary";
			key: string;
			turnKey: string;
			durationMs: number | undefined;
			open: boolean;
	  }
	| { kind: "retrying"; key: string; attempt: number }
	| { kind: "pending"; key: string; item: PendingInput }
	| { kind: "deliveries"; key: string; deliveries: DeliveryDetails[] }
	| {
			kind: "reply-actions";
			key: string;
			item: Extract<TranscriptItem, { kind: "text" }>;
			forkable: boolean;
	  };

/**
 * The session transcript (doc/design/webui.md "Message view"): a virtua list with `shift`
 * for prepends, bottom following that stops the moment the reader scrolls up,
 * a jump-to-latest button, and explicit anchor corrections.
 *
 * Why explicit correction: `shift` keeps the distance from the end, so a
 * freshly prepended page that is still measured from estimated row heights
 * moves the reading anchor by a few dozen pixels. The component records the
 * first visible row and its viewport offset, then re-aligns until
 * measurements settle (≤ 2 px by design).
 */
export function Transcript({
	items,
	streams,
	ready,
	sessionActive,
	running,
	hasOlder,
	loadingOlder,
	onLoadOlder,
	empty,
	focusRequest,
	sessionId,
	historyCursor = null,
	pendingEntryId,
	onJumpToEntry,
	canFork = false,
	forkPending = false,
	onFork,
	pending = [],
	canInsertNow = false,
	inserting = false,
	onInsertNow,
}: {
	items: TranscriptItem[];
	streams: TranscriptStreams;
	ready: boolean;
	/** Whether the session is running or awaiting: a call without a result cannot return once it is idle. */
	sessionActive: boolean;
	/**
	 * Whether this session's own turn is running: the running line at the end. It is not the tree's state and
	 * not the background jobs, which keep running after the turn ended (doc/design/webui.md "Message view").
	 */
	running: boolean;
	hasOlder: boolean;
	loadingOlder: boolean;
	onLoadOlder: () => void;
	empty?: React.ReactNode;
	/** The entry a search hit or a turn-rail mark asked to jump to; once its rows exist the list scrolls and marks it. */
	focusRequest?: TranscriptFocusRequest;
	/** The session's id; the turn rail asks its outline endpoint. Omitted by component tests without a session. */
	sessionId?: string;
	/** The transcript's history cursor, the turn rail's starting point for its outline pages. */
	historyCursor?: string | null;
	/** The rail jump still loading history: its mark pulses until the entry is in the transcript. */
	pendingEntryId?: string;
	/** A rail mark was chosen: load the entry if needed and scroll the user message to the top. */
	onJumpToEntry?: (entryId: string) => void;
	/** Whether the caller may fork: only the session owner sees the action (doc/design/webui.md "Message view"). */
	canFork?: boolean;
	/** A fork request is in flight; the action is disabled until it settles. */
	forkPending?: boolean;
	onFork?: (entryId: number) => void;
	/** The owner's messages the run has not placed yet (doc/design/agent-runtime.md "Message delivery"). */
	pending?: PendingInput[];
	/** Whether a pending row may be placed now: false while the decision dock holds the composer. */
	canInsertNow?: boolean;
	/** An insert-now request is in flight; every pending row's action is disabled until it settles. */
	inserting?: boolean;
	onInsertNow?: (submissionId: string) => void;
}) {
	const { t } = useLingui();
	const wrapperRef = useRef<HTMLDivElement | null>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const [wide, setWide] = useState(false);
	const sentinelRef = useRef<HTMLDivElement | null>(null);
	const virtualizer = useRef<VirtualizerHandle | null>(null);
	const [atBottom, setAtBottom] = useState(true);
	const [highlighted, setHighlighted] = useState<string | null>(null);
	const [activeEntryId, setActiveEntryId] = useState<string | null>(null);
	const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const handledFocus = useRef<number | null>(null);
	const activeFrame = useRef<number | null>(null);
	const atBottomRef = useRef(true);
	const followingRef = useRef(true);
	/** Set only by a real wheel/key gesture: a scroll event alone must not cancel the settle loop. */
	const userGestureRef = useRef(false);
	const initialScrollDone = useRef(false);
	const prevFirstId = useRef<string | null>(null);
	const prevLength = useRef(0);
	/** The previous running flag, so the running line's appearance and removal re-pin the end, not every render. */
	const prevRunning = useRef(running);
	const settleToken = useRef(0);
	/** The finger's last Y while a touch drags the transcript. */
	const touchY = useRef<number | null>(null);
	const prependAnchor = useRef<PrependAnchor | null>(null);
	const realignToken = useRef(0);
	const loadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const firstId = items[0]?.key ?? "";

	const publishAtBottom = useCallback((value: boolean) => {
		if (atBottomRef.current === value) return;
		atBottomRef.current = value;
		setAtBottom(value);
	}, []);

	const measureAtBottom = useCallback(() => {
		const element = scrollRef.current;
		if (!element) return;
		publishAtBottom(element.scrollHeight - element.scrollTop - element.clientHeight <= END_THRESHOLD);
	}, [publishAtBottom]);

	const pinToEnd = useCallback(() => {
		// A frame scheduled before the reader scrolled must not yank the view back after it.
		if (!followingRef.current) return;
		const element = scrollRef.current;
		if (!element) return;
		if (element.scrollHeight - element.scrollTop - element.clientHeight > 1) {
			element.scrollTop = element.scrollHeight;
		}
	}, []);

	/**
	 * Put the viewport at the end repeatedly while the virtualizer discovers real
	 * row heights; the first paint uses estimates, so a single write is not
	 * enough. A wheel / key gesture cancels the loop through `followingRef`.
	 */
	const settleToEnd = useCallback(() => {
		const token = ++settleToken.current;
		followingRef.current = true;
		userGestureRef.current = false;
		const startedAt = performance.now();
		let lastHeight = -1;
		let stableFrames = 0;
		const run = () => {
			// The loop ends when the reader takes over (a gesture), never because the view moved: the
			// virtualizer's re-measurements move it too, and fighting that would leave the view short.
			if (settleToken.current !== token || userGestureRef.current) return;
			const element = scrollRef.current;
			if (element === null) return;
			pinToEnd();
			const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
			// The virtualizer keeps replacing estimated row heights with measured
			// ones for a while; only stop after the content stopped moving while at
			// the end, not merely at the first moment the distances match.
			if (distance <= 1 && element.scrollHeight === lastHeight) stableFrames += 1;
			else stableFrames = 0;
			lastHeight = element.scrollHeight;
			if ((distance > 1 || stableFrames < 8) && performance.now() - startedAt < SETTLE_MS) {
				requestAnimationFrame(run);
				return;
			}
			measureAtBottom();
		};
		requestAnimationFrame(run);
	}, [measureAtBottom, pinToEnd]);

	const visibleAnchor = useCallback((): Anchor | null => {
		const element = scrollRef.current;
		if (!element) return null;
		const top = element.getBoundingClientRect().top;
		const rows = element.querySelectorAll<HTMLElement>('[data-testid="message"]');
		for (const row of rows) {
			if (row.getBoundingClientRect().bottom <= top + 1) continue;
			const id = row.getAttribute("data-message-id");
			return id === null ? null : { id, top: row.getBoundingClientRect().top };
		}
		return null;
	}, []);

	/** Records the reading anchor in the DOM too, so the e2e test measures the same row. */
	const capturePrependAnchor = useCallback(() => {
		const element = scrollRef.current;
		const anchor = visibleAnchor();
		if (!element || !anchor || firstId === "") return;
		const recorded = { ...anchor, firstId };
		prependAnchor.current = recorded;
		element.dataset.prependAnchorId = recorded.id;
		element.dataset.prependAnchorTop = String(recorded.top);
	}, [firstId, visibleAnchor]);

	const realign = useCallback((anchor: Anchor, durationMs: number) => {
		const token = ++realignToken.current;
		const startedAt = performance.now();
		const tick = () => {
			if (realignToken.current !== token) return;
			const element = scrollRef.current;
			const row = element?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.id)}"]`);
			if (element && row) {
				const delta = row.getBoundingClientRect().top - anchor.top;
				if (Math.abs(delta) > 0.5) element.scrollTop += delta;
			}
			if (performance.now() - startedAt < durationMs) requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	}, []);

	const requestOlder = useCallback(() => {
		if (!hasOlder || loadingOlder || loadTimer.current !== null) return;
		loadTimer.current = setTimeout(() => {
			loadTimer.current = null;
			requestAnimationFrame(() => {
				capturePrependAnchor();
				onLoadOlder();
			});
		}, LOAD_DEBOUNCE_MS);
	}, [capturePrependAnchor, hasOlder, loadingOlder, onLoadOlder]);

	// Opening the transcript (or the first messages of a new session) lands at the bottom.
	useLayoutEffect(() => {
		if (!ready || items.length === 0) return;
		if (initialScrollDone.current) return;
		initialScrollDone.current = true;
		settleToEnd();
	}, [items.length, ready, settleToEnd]);

	// While following, a growing stream keeps the view pinned. The store
	// notifies once per animation frame, not once per token.
	useEffect(() => {
		return streams.subscribe(() => {
			if (followingRef.current) pinToEnd();
		});
	}, [pinToEnd, streams]);

	// A new message appended at the bottom is pinned too (a streaming block is
	// already published at its first delta).
	useLayoutEffect(() => {
		const appended = items.length > prevLength.current && prevFirstId.current !== null;
		prevLength.current = items.length;
		const nextFirstId = items[0]?.key ?? null;
		const prepended = prevFirstId.current !== null && nextFirstId !== prevFirstId.current && appended;
		prevFirstId.current = nextFirstId;
		if (prepended) return;
		if (followingRef.current && appended) pinToEnd();
	}, [items.length, items, pinToEnd]);

	// The running line appears when this turn starts and disappears when it ends or waits. While following,
	// the view stays at the end across both changes.
	useLayoutEffect(() => {
		if (prevRunning.current === running) return;
		prevRunning.current = running;
		if (followingRef.current) pinToEnd();
	}, [running, pinToEnd]);

	// A prepended history page: re-align the recorded anchor until the new rows
	// have been measured, then let go. The anchor belongs to the page that was
	// requested in front of `anchor.firstId`; a streaming update would only add
	// rows at the bottom, so it must not consume the anchor before that page
	// arrives.
	useLayoutEffect(() => {
		const anchor = prependAnchor.current;
		if (anchor === null) return;
		if (firstId === "") {
			prependAnchor.current = null;
			return;
		}
		if (firstId === anchor.firstId) return;
		prependAnchor.current = null;
		realign(anchor, ANCHOR_MS);
	}, [firstId, realign]);

	useEffect(() => {
		const root = scrollRef.current;
		const sentinel = sentinelRef.current;
		if (!root || !sentinel || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) requestOlder();
			},
			{ root, rootMargin: "240px 0px 0px 0px" },
		);
		observer.observe(sentinel);
		return () => observer.disconnect();
	}, [requestOlder]);

	// An upward gesture is intent to stop following immediately, before the
	// asynchronous scroll event arrives.
	useEffect(() => {
		const element = scrollRef.current;
		if (!element) return;
		const onWheel = (event: WheelEvent) => {
			if (event.deltaY < 0) {
				userGestureRef.current = true;
				followingRef.current = false;
				publishAtBottom(false);
			}
		};
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (["ArrowUp", "PageUp", "Home"].includes(event.key)) {
				userGestureRef.current = true;
				followingRef.current = false;
				publishAtBottom(false);
			}
		};
		// A finger moving down the screen scrolls the content up: the touch screen's wheel-up, and the only
		// gesture a narrow (touch) layout offers. Without it the follow-to-end can outrun every scroll event
		// while a turn streams (doc/design/webui.md "Message view").
		const onTouchStart = (event: TouchEvent) => {
			touchY.current = event.touches[0]?.clientY ?? null;
		};
		const onTouchMove = (event: TouchEvent) => {
			const y = event.touches[0]?.clientY ?? null;
			const previous = touchY.current;
			touchY.current = y;
			if (y === null || previous === null) return;
			userGestureRef.current = true;
			// A finger moving down the screen scrolls the content up: stop following at once, before the
			// scroll event arrives.
			if (y > previous + 2) followingRef.current = false;
		};
		// Pressing the element's own scrollbar (the strip past its client box) is the reader taking over,
		// not our pin: no wheel, key or touch event reports that drag.
		const onPointerDown = (event: PointerEvent) => {
			const rect = element.getBoundingClientRect();
			if (event.clientX - rect.left < element.clientWidth) return;
			userGestureRef.current = true;
			followingRef.current = false;
			publishAtBottom(false);
		};
		element.addEventListener("wheel", onWheel, { passive: true });
		element.addEventListener("keydown", onKeyDown);
		element.addEventListener("touchstart", onTouchStart, { passive: true });
		element.addEventListener("touchmove", onTouchMove, { passive: true });
		element.addEventListener("pointerdown", onPointerDown);
		return () => {
			element.removeEventListener("wheel", onWheel);
			element.removeEventListener("keydown", onKeyDown);
			element.removeEventListener("touchstart", onTouchStart);
			element.removeEventListener("touchmove", onTouchMove);
			element.removeEventListener("pointerdown", onPointerDown);
		};
	}, [publishAtBottom]);

	useEffect(() => {
		return () => {
			if (loadTimer.current !== null) clearTimeout(loadTimer.current);
		};
	}, []);

	const [openTurns, setOpenTurns] = useState<ReadonlySet<string>>(() => new Set());
	// A live compacting row is always rendered after the last turn (doc/design/webui.md "Message rendering"); keeping it out
	// of the turn builder means it can neither decide a turn's final answer nor hide a folded turn's rows.
	const turns = useMemo(
		() =>
			buildTranscriptTurns(
				items.filter((item) => item.kind !== "compacting"),
				sessionActive,
			),
		[items, sessionActive],
	);
	const rows = useMemo(() => {
		const display: TranscriptDisplayRow[] = [];
		for (const turn of turns) {
			if (turn.user !== undefined) {
				display.push({ kind: "item", key: turn.user.key, item: turn.user, finalReply: false, forkable: false });
			}
			if (turn.foldable) {
				const open = openTurns.has(turn.key);
				display.push({
					kind: "summary",
					key: `summary:${turn.key}`,
					turnKey: turn.key,
					durationMs: turn.durationMs,
					open,
				});
				if (open) {
					for (const item of turn.process) {
						display.push({ kind: "item", key: item.key, item, finalReply: false, forkable: false });
					}
				} else {
					// A closed turn still lists its compaction notes (doc/design/webui.md "Message rendering"):
					// they are never hidden by the fold and stay in commit order before the final answer.
					for (const item of turn.process) {
						if (item.kind === "compaction") {
							display.push({ kind: "item", key: item.key, item, finalReply: false, forkable: false });
						}
					}
				}
				if (turn.final !== undefined) {
					display.push({
						kind: "item",
						key: turn.final.key,
						item: turn.final,
						finalReply: true,
						forkable: turn.ended,
					});
				}
				// Compaction notes committed after the final answer always follow it, whether
				// the turn is open or closed, so the transcript keeps commit order (doc/design/webui.md "Message rendering").
				for (const item of turn.after) {
					display.push({
						kind: "item",
						key: item.key,
						item,
						finalReply: false,
						forkable: false,
					});
				}
			} else {
				for (const item of turn.body) {
					const finalReply = item === turn.final;
					display.push({
						kind: "item",
						key: item.key,
						item,
						finalReply,
						forkable: finalReply && turn.ended,
					});
				}
			}
			// A running turn that ends in errors shows that the session is retrying (doc/design/webui.md "Message rendering").
			if (turn.retryAttempt !== undefined) {
				display.push({ kind: "retrying", key: `retrying:${turn.key}`, attempt: turn.retryAttempt });
			}
			// The turn's delivered files follow everything it shows, and stay out of its fold.
			if (turn.ended && turn.deliveries.length > 0) {
				display.push({
					kind: "deliveries",
					key: `deliveries:${turn.key}`,
					deliveries: turn.deliveries,
				});
			}
			// The final answer's copy/fork row follows the files, so the files sit between the answer
			// and its actions (doc/design/webui.md "Message rendering").
			if (turn.final !== undefined) {
				display.push({
					kind: "reply-actions",
					key: `reply-actions:${turn.key}`,
					item: turn.final,
					forkable: turn.ended,
				});
			}
		}
		for (const item of items) {
			if (item.kind === "compacting")
				display.push({ kind: "item", key: item.key, item, finalReply: false, forkable: false });
		}
		// The messages waiting for the run's next step come last, after the live stream they will follow
		// (doc/design/agent-runtime.md "Message delivery").
		for (const item of pending) display.push({ kind: "pending", key: `pending:${item.clientId}`, item });
		return display;
	}, [openTurns, turns, items, pending]);
	const toggleTurn = useCallback((key: string) => {
		setOpenTurns((previous) => {
			const next = new Set(previous);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	}, []);

	const previousFirst = prevFirstId.current;
	const shift = previousFirst !== null && firstId !== "" && firstId !== previousFirst;

	// Jump-to-message (doc/design/webui.md "Jumping to a message"): the target rows exist once the entry is
	// loaded. Center the first of them (a rail jump aligns it at the top), stop following the end, then fade
	// the highlight. The token makes a second request for the same entry scroll again.
	const focusToken = useRef(0);
	useLayoutEffect(() => {
		if (focusRequest === undefined || handledFocus.current === focusRequest.token) return;
		const index = rows.findIndex((row) => row.kind === "item" && row.item.entryId === focusRequest.entryId);
		if (index === -1) {
			// Process rows of a completed turn are folded behind its summary; open that
			// turn so a hit on a thinking/tool entry has a row to scroll to.
			const folded = turns.find(
				(turn) =>
					turn.foldable &&
					!openTurns.has(turn.key) &&
					[turn.user, turn.final, ...turn.process, ...turn.after].some(
						(item) => item?.entryId === focusRequest.entryId,
					),
			);
			if (folded !== undefined) {
				setOpenTurns((previous) => {
					const next = new Set(previous);
					next.add(folded.key);
					return next;
				});
			}
			return;
		}
		handledFocus.current = focusRequest.token;
		// Stop the initial "settle to the end" loop, otherwise it would keep pinning the
		// view to the bottom while the jump is trying to center the target row.
		settleToken.current += 1;
		followingRef.current = false;
		publishAtBottom(false);
		setHighlighted(focusRequest.entryId);
		const token = ++focusToken.current;
		const scroll = () => {
			if (focusToken.current !== token) return;
			virtualizer.current?.scrollToIndex(index, { align: focusRequest.align });
		};
		requestAnimationFrame(scroll);
		// A page that was just prepended is measured after its first paint; align once more.
		const settle = setTimeout(scroll, 80);
		if (highlightTimer.current !== null) clearTimeout(highlightTimer.current);
		highlightTimer.current = setTimeout(() => setHighlighted(null), HIGHLIGHT_MS);
		return () => clearTimeout(settle);
	}, [focusRequest, rows, turns, openTurns, publishAtBottom]);

	useEffect(() => {
		return () => {
			if (highlightTimer.current !== null) clearTimeout(highlightTimer.current);
		};
	}, []);

	// The turn rail's active mark: the user turn nearest the top third of the viewport. Walking the display
	// rows back from that index also covers a row inside a turn, and before the first user row the first
	// loaded turn is active. Recomputed on a throttled scroll and whenever the rows change.
	const measureActive = useCallback(() => {
		const handle = virtualizer.current;
		if (handle === null || typeof handle.findItemIndex !== "function" || rows.length === 0) return;
		const index = Math.min(
			Math.max(handle.findItemIndex(handle.scrollOffset + handle.viewportSize / 3), 0),
			rows.length - 1,
		);
		let entryId: string | null = null;
		for (let cursor = index; cursor >= 0; cursor -= 1) {
			const row = rows[cursor];
			if (row?.kind === "item" && row.item.kind === "user" && row.item.entryId !== undefined) {
				entryId = row.item.entryId;
				break;
			}
		}
		if (entryId === null) {
			const first = rows.find(
				(row) => row.kind === "item" && row.item.kind === "user" && row.item.entryId !== undefined,
			);
			entryId = first?.kind === "item" ? (first.item.entryId ?? null) : null;
		}
		setActiveEntryId((current) => (current === entryId ? current : entryId));
	}, [rows]);

	const scheduleActive = useCallback(() => {
		if (activeFrame.current !== null) return;
		activeFrame.current = requestAnimationFrame(() => {
			activeFrame.current = null;
			measureActive();
		});
	}, [measureActive]);

	useEffect(() => {
		scheduleActive();
	}, [scheduleActive]);

	useEffect(() => {
		return () => {
			if (activeFrame.current !== null) cancelAnimationFrame(activeFrame.current);
		};
	}, []);

	// The rail is only mounted on a wide transcript (doc/design/webui.md "Turn rail"). The element's own width
	// is the one that matters; an unmeasurable or layout-less environment falls back to the window width.
	useEffect(() => {
		const element = wrapperRef.current;
		if (element === null) return;
		const read = () => {
			const width = element.clientWidth > 0 ? element.clientWidth : window.innerWidth;
			const next = width >= TURN_RAIL_MIN_WIDTH;
			setWide((current) => (current === next ? current : next));
		};
		read();
		if (typeof ResizeObserver === "undefined") {
			window.addEventListener("resize", read);
			return () => window.removeEventListener("resize", read);
		}
		const observer = new ResizeObserver(read);
		observer.observe(element);
		window.addEventListener("resize", read);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", read);
		};
	}, []);

	const railLoadedItems = useMemo(
		() => items.flatMap((item) => (item.kind === "user" ? [{ entryId: item.entryId, text: item.text }] : [])),
		[items],
	);

	const onScroll = (event: UIEvent<HTMLDivElement>) => {
		const element = event.currentTarget;
		if (element.scrollTop < 360) requestOlder();
		const atEnd = element.scrollHeight - element.scrollTop - element.clientHeight <= END_THRESHOLD;
		// Only a gesture of the reader's decides whether to follow: our own pins and the virtualizer's
		// re-measurements move the view too, and while a turn streams that happens every frame, so a
		// position alone cannot tell the two apart (doc/design/webui.md "Message view").
		if (userGestureRef.current) followingRef.current = atEnd;
		publishAtBottom(atEnd);
		scheduleActive();
	};

	/** One display row, centered on the session's shared column; the key stays on the outer element. */
	const renderRow = (row: TranscriptDisplayRow) => {
		const content =
			row.kind === "summary" ? (
				<TurnSummaryRow durationMs={row.durationMs} open={row.open} onToggle={() => toggleTurn(row.turnKey)} />
			) : row.kind === "retrying" ? (
				<RetryingRow attempt={row.attempt} />
			) : row.kind === "deliveries" ? (
				<TurnDeliveries deliveries={row.deliveries} />
			) : row.kind === "reply-actions" ? (
				<ReplyActionsRow item={row.item} canFork={canFork && row.forkable} forkPending={forkPending} onFork={onFork} />
			) : row.kind === "pending" ? (
				<PendingRow
					item={row.item}
					canInsert={canInsertNow}
					inserting={inserting}
					{...(onInsertNow === undefined ? {} : { onInsert: onInsertNow })}
				/>
			) : (
				<TranscriptRow
					item={row.item}
					streams={streams}
					sessionActive={sessionActive}
					highlighted={highlighted !== null && row.item.entryId === highlighted}
					finalReply={row.finalReply}
					// The final answer's actions are their own row, after the delivered files.
					showReplyActions={!row.finalReply}
					canFork={canFork && row.forkable}
					forkPending={forkPending}
					onFork={onFork}
				/>
			);
		return (
			<div key={row.key} className="mx-auto w-full max-w-(--session-column)">
				{content}
			</div>
		);
	};

	return (
		<div ref={wrapperRef} className="relative min-h-0 flex-1" data-slot="transcript">
			<div
				ref={scrollRef}
				data-testid="transcript-scroller"
				data-loaded-count={items.length}
				data-first-id={firstId}
				data-at-bottom={atBottom ? "true" : "false"}
				role="log"
				aria-label={t`Conversation`}
				aria-live="polite"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: the scroller is focusable for keyboard scrolling and jump-to-latest
				tabIndex={0}
				onScroll={onScroll}
				className="h-full overflow-y-auto overscroll-contain pt-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/30 [overflow-anchor:none]"
			>
				<div ref={sentinelRef} aria-hidden="true" className="absolute top-0 left-0 h-px w-px" />
				{loadingOlder && (
					<div data-testid="loading-older" className="sticky top-0 z-10 border-b bg-background/85 backdrop-blur">
						<div className="mx-auto flex w-full max-w-(--session-column) items-center justify-center gap-2 py-1 text-xs text-muted-foreground">
							<LoaderCircleIcon className="size-3 animate-spin" aria-hidden="true" />
							<Trans>Loading older messages…</Trans>
						</div>
					</div>
				)}
				{ready && items.length === 0 && (
					<div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
						<div className="mx-auto w-full max-w-(--session-column) text-center">{empty}</div>
					</div>
				)}
				{items.length > 0 && (
					<>
						<Virtualizer
							ref={virtualizer}
							data={rows}
							itemSize={120}
							bufferSize={600}
							shift={shift}
							onResize={() => {
								// Measurement changes the content height after the first paint; at
								// the bottom the view follows the end, scrolled up it stays put.
								if (followingRef.current) requestAnimationFrame(pinToEnd);
							}}
						>
							{renderRow}
						</Virtualizer>
						{/* The line is inside the scroller, after every row, so it scrolls with the transcript and
						    the follow-to-end measurement includes it (doc/design/webui.md "Message view"). */}
						{running && <RunningRow />}
					</>
				)}
			</div>
			{wide && sessionId !== undefined && sessionId !== "" && onJumpToEntry !== undefined && (
				<TurnRail
					sessionId={sessionId}
					historyCursor={historyCursor}
					loadedItems={railLoadedItems}
					activeEntryId={activeEntryId}
					pendingEntryId={pendingEntryId}
					onJumpToEntry={onJumpToEntry}
				/>
			)}
			{!atBottom && (
				<div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
					<Button
						type="button"
						size="icon-lg"
						variant="outline"
						data-testid="jump-to-latest"
						aria-label={t`Jump to latest`}
						title={t`Jump to latest`}
						className="pointer-events-auto rounded-full bg-background shadow-sm dark:bg-background"
						onClick={() => settleToEnd()}
					>
						<ArrowDownIcon />
					</Button>
				</div>
			)}
		</div>
	);
}
