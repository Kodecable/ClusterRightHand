import type { SystemSettingsRepetitionDetection } from "@crh/api";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";

/** One bounded tail per output block in a single provider request. */
export class RepetitionDetector {
	readonly #tails = new Map<number, { text: string; length: number }>();
	readonly #settings: SystemSettingsRepetitionDetection;

	constructor(settings: SystemSettingsRepetitionDetection) {
		this.#settings = settings;
	}

	failure(event: AssistantMessageEvent): AssistantMessage | undefined {
		if (event.type === "thinking_end" || event.type === "text_end") {
			this.#tails.delete(event.contentIndex);
			return;
		}
		if (event.type !== "thinking_delta" && event.type !== "text_delta") return;
		if (event.type === "thinking_delta" ? !this.#settings.checkReasoning : !this.#settings.checkText) return;
		if (event.delta.length === 0) return;

		const { minChars, minPeriod, maxPeriod, repeats } = this.#settings;
		const previous = this.#tails.get(event.contentIndex);
		const window = maxPeriod * repeats;
		const suffix = (previous?.text ?? "") + event.delta.slice(-window);
		const text = suffix.slice(-window);
		const length = Math.min(minChars, (previous?.length ?? 0) + event.delta.length);
		this.#tails.set(event.contentIndex, { text, length });
		if (length < minChars) return;

		const period = periodicTail(text, minPeriod, maxPeriod, repeats);
		if (period === undefined) return;
		const channel = event.type === "thinking_delta" ? "reasoning" : "text";
		return {
			// The provider can keep mutating its live partial while processing the abort.
			...structuredClone(event.partial),
			stopReason: "error",
			// pi-ai recognizes this retry guidance as a recoverable error.
			errorMessage: `LOOP_DETECTED: Repetitive ${channel} output (period ${period}, ${repeats} repeats). You can retry your request.`,
		};
	}
}

function periodicTail(text: string, minPeriod: number, maxPeriod: number, repeats: number): number | undefined {
	const end = text.length;
	const limit = Math.min(maxPeriod, Math.floor(end / repeats));
	for (let period = minPeriod; period <= limit; period++) {
		if (text.charCodeAt(end - 1) !== text.charCodeAt(end - 1 - period)) continue;
		const start = end - period * repeats;
		let i = end - 2;
		while (i >= start + period && text.charCodeAt(i) === text.charCodeAt(i - period)) i--;
		if (i < start + period) return period;
	}
	return undefined;
}
