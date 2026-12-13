// The model registry. Model references and custom provider types live in model-types.ts, input validation in
// model-validate.ts, stored providers in model-providers.ts and the pi-ai adapters in custom-provider.ts; this module
// re-exports what the rest of the server uses.

import { type AvailableModel, defaultThinkingLevel, type ResolvedModelRef } from "@crh/api";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	ModelsSimpleStreamOptions,
	ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import {
	clampThinkingLevel,
	createModels,
	getSupportedThinkingLevels,
	type Models,
	type MutableModels,
	type Provider,
} from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { type ClientIdentity, mergeClientIdentity } from "@earendil-works/pi-ai/utils/identity";
import type { MasterKey } from "../keys/master-key.ts";
import type { Db } from "../storage/db.ts";
import { UserError } from "../util/errors.ts";
import { parseJson } from "../util/json.ts";
import { USER_AGENT } from "../util/user-agent.ts";
import { customProvider, type ProviderSessionResolver, withKey } from "./custom-provider.ts";
import type { TimingSink } from "./latency.ts";
import { DEFAULT_LLM_RETRY, type LlmRetryPolicy } from "./llm-retry.ts";
import { DEFAULT_LLM_TIMEOUTS, type LlmTimeoutLimits } from "./llm-timeout.ts";
import { type CompleteMeter, meteredModels, streamWithNetworkErrors } from "./metering.ts";
import { modelProviderApiKey } from "./model-providers.ts";
import { type CustomModel, levelDisplayName, type ModelRef, type ThinkingLevelLabels } from "./model-types.ts";

export type { ProviderSessionResolver } from "./custom-provider.ts";
export { ModelCatalogue } from "./model-catalogue.ts";
export {
	deleteModelProvider,
	listModelProviders,
	type ModelProviderView,
	modelProviderApiKey,
	saveModelProvider,
} from "./model-providers.ts";
export {
	type CustomApi,
	type CustomModel,
	levelDisplayName,
	levelIsHidden,
	type ModelRef,
	parseModelRef,
	type SessionIdConfig,
	THINKING_FORMATS,
	THINKING_LEVELS,
	type ThinkingBodyConfig,
	type ThinkingConfig,
	type ThinkingFormatConfig,
	type ThinkingLevelLabels,
} from "./model-types.ts";
export { builtinProviderIds, type ModelProviderFields } from "./model-validate.ts";

/**
 * How crhs identifies itself to model providers (doc/design/architecture.md "Outbound requests"): its
 * User-Agent and provider attribution. pi-ai applies these headers below the model's, the provider's and
 * the request's own, so a User-Agent in a provider's configured headers wins.
 */
export const CLIENT_IDENTITY: ClientIdentity = {
	userAgent: { custom: USER_AGENT },
	attribution: { name: "ClusterRightHand", url: "https://github.com/Kodecable/ClusterRightHand" },
};

/** A request's options with crhs's identity beneath any identity the caller set. */
function withClientIdentity(options: ModelsSimpleStreamOptions | undefined): ModelsSimpleStreamOptions {
	return { ...options, identity: mergeClientIdentity(CLIENT_IDENTITY, options?.identity) };
}

/**
 * The model registry for the agent runtime, from the configured providers. Rebuilt when an administrator
 * changes the configuration (`reload`). The pi-ai registry is private: callers inside the agent directory ask
 * this class for the few operations they need, so the boundary test can keep pi imports in this directory.
 */
export class ModelConfig {
	readonly #db: Db;
	readonly #masterKey: MasterKey;
	readonly #models: MutableModels;
	/** Tests: providers added in code (e.g. pi-ai's faux provider), kept across reloads. */
	readonly #extra: Provider[] = [];
	/** Custom models by `provider/modelId`, for their per-level display names (`available`). */
	readonly #customModels = new Map<string, CustomModel>();
	/**
	 * Process-level default idle and overall limits of the auxiliary streams (Auto Review and title generation),
	 * not per-preset settings. Tests shorten them; production keeps the constants (doc/design/agent-runtime.md "Title generation").
	 */
	llmTimeouts: LlmTimeoutLimits = { ...DEFAULT_LLM_TIMEOUTS };
	/**
	 * Process-level default retry policy for auxiliary calls that opt into retries (Auto Review), not a
	 * per-preset setting. Tests shorten or disable it; production keeps the defaults (doc/design/agent-runtime.md "Model presets").
	 */
	llmRetry: LlmRetryPolicy = { ...DEFAULT_LLM_RETRY };
	/** Installed by the runtime: provider session id -> crh session id (doc/design/agent-runtime.md "Custom providers"). */
	#providerSessionId: ProviderSessionResolver = () => undefined;
	#providerSessionFor: (sessionId: string) => string | undefined = () => undefined;
	/** Tail of the reload queue: a reload starts only after the one before it has finished. */
	#reloadTail: Promise<void> = Promise.resolve();

	constructor(db: Db, masterKey: MasterKey) {
		this.#db = db;
		this.#masterKey = masterKey;
		this.#models = createModels();
	}

	/** Installs the runtime's provider-session mapping, used for custom providers' session id fields. */
	setSessionResolver(
		resolve: ProviderSessionResolver,
		providerSessionIdFor: (sessionId: string) => string | undefined,
	): void {
		this.#providerSessionId = resolve;
		this.#providerSessionFor = providerSessionIdFor;
	}

	/** The crh session id of a provider session id, or undefined when the mapping is not known (yet). */
	resolveProviderSession(providerSessionId: string | undefined): string | undefined {
		if (!providerSessionId) return undefined;
		return this.#providerSessionId(providerSessionId);
	}

	/** The provider session id of a crh session, for callers outside a durable conversation (generation timing). */
	providerSessionIdFor(sessionId: string): string | undefined {
		return this.#providerSessionFor(sessionId);
	}

	addProvider(provider: Provider): void {
		this.#extra.push(provider);
		this.#models.setProvider(provider);
	}

	/** One configured model, or undefined when no enabled provider offers it. */
	getModel(provider: string, modelId: string): Model<Api> | undefined {
		return this.#models.getModel(provider, modelId);
	}

	/** One-shot completion on the configured registry (production auxiliary calls use `streamSimple` for timeouts). */
	completeSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage> {
		return this.#models.completeSimple(model, context, withClientIdentity(options));
	}

	/**
	 * The stream behind a one-shot completion. Auto Review and title generation drive it event by event so
	 * they can enforce an idle timeout; the per-stream provider session id and metering behave as they did
	 * through `completeSimple` (doc/design/agent-runtime.md "Custom providers").
	 */
	streamSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): AssistantMessageEventStream {
		return streamWithNetworkErrors(model, withClientIdentity(options), (wrapped) =>
			this.#models.streamSimple(model, context, wrapped),
		);
	}

	/**
	 * The registry the Harness gets, wrapped so its compaction calls are metered (doc/design/agent-runtime.md "Quota and token accounting")
	 * and its generation streams are timed (doc/design/agent-runtime.md "Session statistics"). `timing` is resolved per call: the
	 * runtime is built after the Harness, and a reopen must share the same map. `compactionSessionId` replaces
	 * durable's provider session id with the compaction stream's own derived id.
	 */
	metered(
		onComplete: CompleteMeter,
		timing: () => TimingSink | undefined,
		compactionSessionId?: (providerSessionId: string) => string,
		repetitionDetection?: Parameters<typeof meteredModels>[4],
	): Models {
		return meteredModels(this.#models, onComplete, timing, compactionSessionId, repetitionDetection);
	}

	/**
	 * Rebuilds the registry from the stored providers.
	 *
	 * Everything asynchronous (rows, decrypted keys) is read first and the complete provider list and
	 * custom-model map are built, then the registry is replaced without an await in between: a resolve during a
	 * reload sees the previous configuration or the new one, never an empty registry. Reloads run one after
	 * another, so a reload requested while another runs reads the database only after that reload has finished.
	 */
	async reload(): Promise<void> {
		const run = this.#reloadTail.then(() => this.#rebuild());
		// A failed reload must not block the next one; its caller still sees this reload's error.
		this.#reloadTail = run.catch(() => {});
		await run;
	}

	async #rebuild(): Promise<void> {
		const rows = await this.#db.selectFrom("model_providers").selectAll().where("enabled", "=", 1).execute();
		const builtins = new Map(builtinProviders().map((p) => [p.id, p]));
		const providers: Provider[] = [];
		const customModels = new Map<string, CustomModel>();
		for (const row of rows) {
			const key = await modelProviderApiKey(this.#db, this.#masterKey, row.secret_id);
			if (row.kind === "builtin") {
				const base = builtins.get(row.builtin ?? "");
				if (base) providers.push(withKey(base, key, row.base_url));
			} else {
				for (const model of parseJson<CustomModel[]>(row.models) ?? []) {
					customModels.set(`${row.provider_id}/${model.id}`, model);
				}
				providers.push(customProvider(row, key, (id) => this.resolveProviderSession(id)));
			}
		}
		// From here to the end there is no await: the registry changes in one step. Providers added in code are
		// read here rather than before the waits, so one added while a reload is reading is kept.
		const all = [...this.#extra, ...providers];
		this.#models.clearProviders();
		for (const provider of all) this.#models.setProvider(provider);
		this.#customModels.clear();
		for (const [ref, model] of customModels) this.#customModels.set(ref, model);
	}

	/** Models sessions may pick: those of enabled providers, with their levels and input kinds. */
	available(): AvailableModel[] {
		return this.#models.getModels().map((m) => {
			const custom = this.#customModels.get(`${m.provider}/${m.id}`);
			const thinkingLevels = getSupportedThinkingLevels(m);
			return {
				provider: m.provider,
				providerName: this.#models.getProvider(m.provider)?.name ?? m.provider,
				modelId: m.id,
				name: m.name,
				contextWindow: m.contextWindow,
				thinkingLevels,
				...(custom
					? {
							thinkingLabels: Object.fromEntries(
								thinkingLevels.map((level) => [level, levelDisplayName(custom.thinking?.labels, level)]),
							) as ThinkingLevelLabels,
						}
					: {}),
				input: [...m.input],
			};
		});
	}

	/** Exposes the saved level even if the provider was removed after the reference was stored. */
	modelRefView(ref: ModelRef): ModelRef {
		if (ref.thinkingLevel !== undefined) return ref;
		const model = this.#models.getModel(ref.provider, ref.modelId);
		return model === undefined
			? ref
			: { ...ref, thinkingLevel: defaultThinkingLevel(getSupportedThinkingLevels(model)) };
	}

	/**
	 * Resolves an incoming reference to a concrete level. Explicit levels must be supported.
	 * An inherited level, when supplied by the caller, is clamped to the model's supported levels.
	 */
	resolveRef(ref: ModelRef, inheritedLevel?: ModelThinkingLevel): ResolvedModelRef {
		const model = this.#models.getModel(ref.provider, ref.modelId);
		if (!model) throw new UserError(`model ${ref.provider}/${ref.modelId} is not configured`);
		const supported = getSupportedThinkingLevels(model);
		if (ref.thinkingLevel !== undefined && !supported.includes(ref.thinkingLevel)) {
			throw new UserError(
				`thinking level ${ref.thinkingLevel} is not supported by ${ref.provider}/${ref.modelId}; supported: ${supported.join(", ")}`,
			);
		}
		return {
			provider: ref.provider,
			modelId: ref.modelId,
			thinkingLevel:
				ref.thinkingLevel ??
				(inheritedLevel === undefined ? defaultThinkingLevel(supported) : clampThinkingLevel(model, inheritedLevel)),
		};
	}
}
