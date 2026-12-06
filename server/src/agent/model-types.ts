// Model references and the stored shape of custom providers, shared by the model registry, validation and the
// custom provider adapter.

import type {
	CustomApi,
	CustomModel,
	ModelRef,
	SessionIdConfig,
	ThinkingBodyConfig,
	ThinkingConfig,
	ThinkingFormat,
	ThinkingFormatConfig,
	ThinkingLevelLabels,
} from "@crh/api";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { UserError } from "../util/errors.ts";

export type {
	CustomApi,
	CustomModel,
	ModelRef,
	SessionIdConfig,
	ThinkingBodyConfig,
	ThinkingConfig,
	ThinkingFormatConfig,
	ThinkingLevelLabels,
};

/** pi-ai's thinking levels, from "off" to "max" (doc/design/agent-runtime.md "Thinking levels"). */
export const THINKING_LEVELS: readonly ModelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

/** Whether an explicit display name hides a level; an empty string hides it. */
export function levelIsHidden(labels: ThinkingLevelLabels | undefined, level: ModelThinkingLevel): boolean {
	return labels !== undefined && Object.hasOwn(labels, level) && labels[level] === "";
}

/** The display name of a level: its explicit label, else the level id itself. */
export function levelDisplayName(labels: ThinkingLevelLabels | undefined, level: ModelThinkingLevel): string {
	const label = labels?.[level];
	return label === undefined ? level : label;
}

/** Parses `{ provider, modelId, thinkingLevel? }` from user input; throws UserError. */
export function parseModelRef(raw: unknown): ModelRef {
	const o = raw as Record<string, unknown> | null;
	if (!o || typeof o.provider !== "string" || typeof o.modelId !== "string") {
		throw new UserError("model must be { provider, modelId }");
	}
	if (o.thinkingLevel !== undefined && !THINKING_LEVELS.includes(o.thinkingLevel as ModelThinkingLevel)) {
		throw new UserError(`thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}`);
	}
	return {
		provider: o.provider,
		modelId: o.modelId,
		...(o.thinkingLevel === undefined ? {} : { thinkingLevel: o.thinkingLevel as ModelThinkingLevel }),
	};
}

/** The pi-ai thinking-parameter formats a Chat Completions model may ask for. */
export const THINKING_FORMATS: readonly ThinkingFormat[] = [
	"openai",
	"openrouter",
	"deepseek",
	"together",
	"baseten",
	"zai",
	"qwen",
	"chat-template",
	"qwen-chat-template",
	"string-thinking",
	"ant-ling",
];
