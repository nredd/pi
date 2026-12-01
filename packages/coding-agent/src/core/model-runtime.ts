import { dirname, join } from "node:path";
import {
	type AnyModel,
	type Api,
	type ApiStreamOptions,
	type AssistantImages,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type AuthCheck,
	type AuthInteraction,
	type AuthOperationOptions,
	type AuthResult,
	type AuthType,
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierOptions,
	type ClassifierResult,
	type Context,
	type Credential,
	type CredentialInfo,
	type CredentialStore,
	clampThinkingLevel,
	createModels,
	type DeferredCancelOptions,
	type DeferredFetchOptions,
	type DeferredHandle,
	type ImageApi,
	type ImageModel,
	type ImagesContext,
	type ImagesOptions,
	type LoginOptions,
	lazyStream,
	type Message,
	type Model,
	type Models,
	type ModelsApiStreamOptions,
	type ModelsClassifierOptions,
	type ModelsDeferredCancelOptions,
	type ModelsDeferredFetchOptions,
	ModelsError,
	type ModelsImagesOptions,
	type ModelsRefreshOptions,
	type ModelsRefreshResult,
	type ModelsRequestTransforms,
	type ModelsSimpleStreamOptions,
	type ModelsStore,
	type ModelThinkingLevel,
	type ModelType,
	type ModelTypeMap,
	type MutableModels,
	normalizeContext,
	type Provider,
	type ProviderHeaders,
	type ProviderRequestOptions,
	type SimpleStreamOptions,
	type StreamOptions,
} from "@earendil-works/pi-ai";
import * as builtinProviderCatalog from "@earendil-works/pi-ai/providers/all";
import { personalizeOpenRouterCatalog } from "@earendil-works/pi-ai/providers/openrouter";
import {
	assertChatModel,
	assertClassifierInputSupported,
	assertClassifierModel,
	assertImageModel,
	classifierErrorResult,
	imageErrorResult,
} from "@earendil-works/pi-ai/utils/model-operations";
import {
	type AuditedPinnedDispatchTarget,
	capturePinnedModel,
	createUnsupportedPinnedTransportError,
	normalizePinnedModel,
	type PinnedDispatchMode,
	resolveAuditedPinnedProviderTarget,
} from "@earendil-works/pi-ai/utils/pinned-dispatch";
import { getAgentDir } from "../config.ts";
import { operationSignal, raceWithAbortSignal } from "../utils/abort.ts";
import { AuthStorage as DefaultAuthStorage } from "./auth-storage.ts";
import { ModelConfig } from "./model-config.ts";
import { ModelRegistry } from "./model-registry.ts";
import { FileModelsStore, InMemoryCodingAgentModelsStore } from "./models-store.ts";
import {
	type AuthStatus,
	type CompatibilityRequestConfig,
	composeModelProvider,
	configuredRequestAuthStatus,
	hasConfiguredCommandApiKey,
	invalidateConfiguredApiKey,
	type ProviderConfigInput,
	resolveCompatibilityRequestConfig,
	resolveConfiguredModelHeaders,
	validateExtensionProvider,
} from "./provider-composer.ts";
import { withPersonalizedCatalog, withRemoteCatalog } from "./remote-catalog-provider.ts";
import { clearCommandSecretCache } from "./resolve-config-value.ts";
import { RuntimeCredentials } from "./runtime-credentials.ts";
import {
	createVirtualModel,
	findLatestResponse,
	isVirtualModel,
	type ModelRoute,
	type ModelRouteContext,
	type ModelRouteReason,
	type VirtualModelDefinition,
	withVirtualModels,
} from "./virtual-models.ts";

/** One full availability check, not yet written to the snapshot. */
interface AvailabilityPass {
	/** Copy of `providerGeneration` when the pass began; a provider absent from it was untouched (generation 0). */
	generations: ReadonlyMap<string, number>;
	available: Model<Api>[];
	checks: [string, AuthCheck | undefined][];
	storedProviders: Set<string>;
}

/** Most newer availability passes one awaited refresh waits for before resolving. */
const MAX_SUPERSEDING_PASS_WAITS = 4;

/**
 * A provider rejecting the request's credentials: HTTP 401/403 from `onResponse`, or, when an
 * SDK adapter throws before a response, the status it leads its message with or names, or a
 * provider's auth error code (Anthropic `authentication_error` / `permission_error`, OpenAI
 * `invalid_api_key`). Bare words like "unauthorized" are not enough: proxies and models say them.
 */
const AUTH_REJECTION_RE =
	/^\s*(?:401|403)\b|\bstatus(?: code)?:?\s*(?:401|403)\b|\b(?:authentication_error|permission_error|invalid_api_key)\b/;

function isAuthRejection(event: AssistantMessageEvent, status: number | undefined): boolean {
	if (event.type !== "error" || event.reason !== "error") return false;
	return status === 401 || status === 403 || AUTH_REJECTION_RE.test(event.error.errorMessage ?? "");
}

interface RegisteredVirtualModel {
	model: Model<Api>;
	route: VirtualModelDefinition["route"];
}

interface ModelRuntimeSnapshot {
	all: readonly Model<Api>[];
	available: readonly Model<Api>[];
	configuredProviders: ReadonlySet<string>;
	storedProviders: ReadonlySet<string>;
	auth: ReadonlyMap<string, AuthCheck | undefined>;
}

export interface CreateModelRuntimeOptions {
	/** Credential storage. Defaults to the file at authPath. */
	credentials?: CredentialStore;
	authPath?: string;
	modelsPath?: string | null;
	modelsStore?: ModelsStore;
	modelsStorePath?: string;
	/** Allow create() to refresh model catalogs over the network. Defaults to false. */
	allowModelNetwork?: boolean;
	/** Timeout for the create-time network model refresh. */
	modelRefreshTimeoutMs?: number;
	catalogBaseUrl?: string;
	/** Optional caller cancellation for initial cache restoration and availability checks. */
	signal?: AbortSignal;
	/** Skip initial catalog and availability refresh. Static models remain available. */
	refreshOnCreate?: boolean;
}

export interface ModelRuntimeAuthOverrides extends AuthOperationOptions {
	apiKey?: string;
	env?: Record<string, string>;
	/** Require this much remaining OAuth-token validity; defaults to five minutes. */
	minOAuthValidityMs?: number;
}

/** A session-local check made after request preparation, immediately before provider dispatch. */
export interface BeforeProviderRequestOptions {
	/** Resolves to a synchronous final check that runs immediately before provider dispatch. */
	beforeProviderRequest?: () => Promise<() => void>;
	/** Session-owned routing context, evaluated when routing starts, not at registration. */
	routeContext?: () => ModelRouteContext;
}

/** Compose the existing provider gate with the captured requester's runner generation. */
export function withRequestGeneration(
	beforeProviderRequest: BeforeProviderRequestOptions["beforeProviderRequest"],
	session: ModelRouteContext["session"],
): NonNullable<BeforeProviderRequestOptions["beforeProviderRequest"]> {
	return async () => {
		const recheck = await beforeProviderRequest?.();
		void session?.cwd;
		return () => {
			recheck?.();
			void session?.cwd;
		};
	};
}

export type CredentialSynchronizationOperation = "login" | "logout" | "setRuntimeApiKey" | "removeRuntimeApiKey";

/** Credentials changed successfully, but the local model/auth snapshot could not be synchronized. */
export class CredentialSynchronizationError extends Error {
	readonly providerId: string;
	readonly operation: CredentialSynchronizationOperation;
	readonly credential: Credential | undefined;

	constructor(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		options: ErrorOptions,
	) {
		super(`Credential ${operation} committed for ${providerId}, but local synchronization failed`, options);
		this.name = "CredentialSynchronizationError";
		this.providerId = providerId;
		this.operation = operation;
		this.credential = credential;
	}
}

function mergeHeaders(
	base: ProviderHeaders | undefined,
	override: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
	if (!base && !override) return undefined;
	const merged = { ...base };
	for (const [name, value] of Object.entries(override ?? {})) {
		const lowerName = name.toLowerCase();
		for (const existingName of Object.keys(merged)) {
			if (existingName.toLowerCase() === lowerName) delete merged[existingName];
		}
		merged[name] = value;
	}
	return merged;
}

/** Configured pi-ai Models collection used by coding-agent and SDK consumers. */
export class ModelRuntime implements Models {
	private readonly models: MutableModels;
	private readonly credentials: RuntimeCredentials;
	private readonly defaultBuiltins: ReadonlyMap<string, Provider>;
	private readonly builtins = new Map<string, Provider>();
	private readonly nativeExtensionProviders = new Map<string, Provider>();
	private readonly extensionProviders = new Map<string, ProviderConfigInput>();
	/** Virtual models by provider id, then model id. */
	private readonly virtualModels = new Map<string, Map<string, RegisteredVirtualModel>>();
	private readonly compositionErrors = new Map<string, string>();
	private readonly modelsPath: string | undefined;
	private readonly modelNetworkEnabled: boolean;
	private config: ModelConfig;
	private snapshot: ModelRuntimeSnapshot = {
		all: [],
		available: [],
		configuredProviders: new Set(),
		storedProviders: new Set(),
		auth: new Map(),
	};
	private availabilityRefreshSeq = 0;
	private availabilityErrorSeq = 0;
	/** Seq of the last full pass written to the snapshot. */
	private lastWrittenPassSeq = 0;
	/**
	 * Per-provider change counter, bumped when a provider is registered, unregistered or refreshed on
	 * its own. A full pass only writes entries for providers whose generation is unchanged since it began.
	 */
	private readonly providerGeneration = new Map<string, number>();
	/** The most recently queued full availability pass; later passes supersede earlier ones. */
	private latestAvailabilityPass: { seq: number; settled: Promise<void> } | undefined;
	private readonly providerAvailabilitySeq = new Map<string, number>();
	private availabilityError: string | undefined;
	private readonly credentialOperations = new Map<string, Promise<unknown>>();
	private constructor(
		credentials: RuntimeCredentials,
		config: ModelConfig,
		modelsPath: string | undefined,
		modelsStore: ModelsStore,
		providers: readonly Provider[],
		modelNetworkEnabled: boolean,
	) {
		this.credentials = credentials;
		this.config = config;
		this.modelsPath = modelsPath;
		this.modelNetworkEnabled = modelNetworkEnabled;
		this.defaultBuiltins = new Map(providers.map((provider) => [provider.id, provider]));
		for (const [providerId, provider] of this.defaultBuiltins) this.builtins.set(providerId, provider);
		this.models = createModels({ credentials, modelsStore });
		this.rebuildProviders();
	}

	static async create(options: CreateModelRuntimeOptions = {}): Promise<ModelRuntime> {
		const credentials = new RuntimeCredentials(options.credentials ?? DefaultAuthStorage.create(options.authPath));
		const modelsPath =
			options.modelsPath === null ? undefined : (options.modelsPath ?? join(getAgentDir(), "models.json"));
		const config = await ModelConfig.load(modelsPath);
		const modelsStore =
			options.modelsStore ??
			(modelsPath
				? new FileModelsStore(options.modelsStorePath ?? join(dirname(modelsPath), "models-store.json"))
				: new InMemoryCodingAgentModelsStore());
		const builtinModelDataGeneratedAt = builtinProviderCatalog.getBuiltinModelDataGeneratedAt();
		const providers = builtinProviderCatalog.builtinProviders().map((provider) => {
			if (provider.id === "radius") return provider;
			// OpenRouter narrows the catalog to the models, limits and prices of the user's key.
			if (provider.id === "openrouter") {
				return withPersonalizedCatalog(
					provider,
					personalizeOpenRouterCatalog,
					options.catalogBaseUrl,
					builtinModelDataGeneratedAt,
				);
			}
			return withRemoteCatalog(provider, options.catalogBaseUrl, builtinModelDataGeneratedAt);
		});
		const runtime = new ModelRuntime(
			credentials,
			config,
			modelsPath,
			modelsStore,
			providers,
			process.env.PI_OFFLINE === undefined,
		);
		runtime.configureRadiusProviders();
		runtime.rebuildProviders();
		const refreshFromNetwork = runtime.modelNetworkEnabled && options.allowModelNetwork === true;
		const controller =
			refreshFromNetwork && options.modelRefreshTimeoutMs !== undefined ? new AbortController() : undefined;
		const timeout = controller ? setTimeout(() => controller.abort(), options.modelRefreshTimeoutMs) : undefined;
		const signal = controller
			? options.signal
				? AbortSignal.any([options.signal, controller.signal])
				: controller.signal
			: options.signal;
		try {
			if (options.refreshOnCreate !== false) {
				await runtime.refresh({ allowNetwork: refreshFromNetwork, signal });
			}
		} finally {
			if (timeout) clearTimeout(timeout);
		}
		return runtime;
	}

	private configureRadiusProviders(): void {
		this.builtins.clear();
		for (const [providerId, provider] of this.defaultBuiltins) this.builtins.set(providerId, provider);
		for (const providerId of this.config.getProviderIds()) {
			const config = this.config.getProvider(providerId);
			if (config?.oauth !== "radius" || !config.baseUrl) continue;
			this.builtins.set(
				providerId,
				builtinProviderCatalog.radiusProvider({
					id: providerId,
					name: config.name ?? providerId,
					gateway: config.baseUrl.replace(/\/v1\/?$/u, ""),
				}),
			);
		}
	}

	private providerIds(): Set<string> {
		return new Set([
			...this.builtins.keys(),
			...this.nativeExtensionProviders.keys(),
			...this.config.getProviderIds(),
			...this.extensionProviders.keys(),
			...this.virtualModels.keys(),
		]);
	}

	/** Returns the provider without virtual models, or undefined when only virtual models define it. */
	private recomposeProvider(providerId: string): Provider | undefined {
		const provider = this.composeProvider(providerId);
		const virtualModels = [...(this.virtualModels.get(providerId)?.values() ?? [])].map((entry) => entry.model);
		if (virtualModels.length > 0) this.models.setProvider(withVirtualModels(providerId, provider, virtualModels));
		else if (provider) this.models.setProvider(provider);
		else this.models.deleteProvider(providerId);
		return provider;
	}

	/** The provider without virtual models, or undefined when nothing defines it. */
	private composeProvider(providerId: string): Provider | undefined {
		const base = this.nativeExtensionProviders.get(providerId) ?? this.builtins.get(providerId);
		const extension = this.extensionProviders.get(providerId);
		if (!this.config.getProvider(providerId) && !extension) {
			// No overlays: use the builtin untouched so its auth/login/stream behavior is exact.
			this.compositionErrors.delete(providerId);
			return base;
		}
		try {
			const provider = composeModelProvider(providerId, base, this.config, extension);
			this.compositionErrors.delete(providerId);
			return provider;
		} catch (error) {
			this.compositionErrors.set(providerId, error instanceof Error ? error.message : String(error));
			return base;
		}
	}

	private rebuildProviders(): void {
		this.models.clearProviders();
		this.compositionErrors.clear();
		for (const providerId of this.providerIds()) this.recomposeProvider(providerId);
		this.updateModelSnapshot();
	}

	private updateModelSnapshot(): void {
		const all = [...this.models.getModels()];
		this.snapshot = {
			...this.snapshot,
			all,
			available: all.filter((model) => this.snapshot.configuredProviders.has(model.provider)),
		};
	}

	/** Check every provider known now. Pure: the caller decides whether the result may be written. */
	private async checkAvailability(signal: AbortSignal): Promise<AvailabilityPass> {
		const providers = this.models.getProviders();
		const generations = new Map(this.providerGeneration);
		const [available, checks, credentials] = await Promise.all([
			this.models.getAvailable(undefined, { signal }),
			Promise.all(
				providers.map(
					async (provider): Promise<[string, AuthCheck | undefined]> => [
						provider.id,
						await this.models.checkAuth(provider.id, { signal }),
					],
				),
			),
			this.credentials.list({ signal }),
		]);
		return {
			generations,
			available: [...available],
			checks,
			storedProviders: new Set(credentials.map((entry) => entry.providerId)),
		};
	}

	private generationOf(providerId: string): number {
		return this.providerGeneration.get(providerId) ?? 0;
	}

	private touchProvider(providerId: string): void {
		this.providerGeneration.set(providerId, this.generationOf(providerId) + 1);
	}

	/**
	 * Write a pass. Entries are replaced only for providers the pass listed and that have not changed
	 * since (no registration, unregistration or provider-level refresh). For any other provider the
	 * pass's view is stale, so the current snapshot entry stays, or is dropped if the provider is gone (#101).
	 */
	private writeAvailability(pass: AvailabilityPass, seq: number): void {
		const all = [...this.models.getModels()];
		const known = new Set(this.models.getProviders().map((provider) => provider.id));
		const fresh = (providerId: string) =>
			known.has(providerId) && (pass.generations.get(providerId) ?? 0) === this.generationOf(providerId);
		const keep = (providerId: string) => known.has(providerId) && !fresh(providerId);
		const auth = new Map(pass.checks.filter(([providerId]) => fresh(providerId)));
		const configuredProviders = new Set(
			[...auth]
				.filter((entry): entry is [string, AuthCheck] => entry[1] !== undefined)
				.map(([providerId]) => providerId),
		);
		for (const [providerId, check] of this.snapshot.auth) {
			if (keep(providerId)) auth.set(providerId, check);
		}
		for (const providerId of this.snapshot.configuredProviders) {
			if (keep(providerId)) configuredProviders.add(providerId);
		}
		const modelKey = (model: Model<Api>) => `${model.provider}/${model.id}`;
		const availableKeys = new Set(pass.available.filter((model) => fresh(model.provider)).map(modelKey));
		for (const model of this.snapshot.available) {
			if (keep(model.provider)) availableKeys.add(modelKey(model));
		}
		// A credential may exist for a provider the runtime does not know yet, so this does not use `known`.
		const unchanged = (providerId: string) =>
			(pass.generations.get(providerId) ?? 0) === this.generationOf(providerId);
		const storedProviders = new Set(
			[...pass.storedProviders, ...this.snapshot.storedProviders].filter((providerId) =>
				unchanged(providerId)
					? pass.storedProviders.has(providerId)
					: this.snapshot.storedProviders.has(providerId),
			),
		);
		this.snapshot = {
			all,
			available: all.filter((model) => availableKeys.has(modelKey(model))),
			configuredProviders,
			storedProviders,
			auth,
		};
		this.lastWrittenPassSeq = seq;
	}

	private queueAvailabilityRefresh(signal?: AbortSignal): Promise<void> {
		const seq = ++this.availabilityRefreshSeq;
		for (const [providerId, providerSeq] of this.providerAvailabilitySeq) {
			this.providerAvailabilitySeq.set(providerId, providerSeq + 1);
		}
		const errorSeq = ++this.availabilityErrorSeq;
		const effectiveSignal = operationSignal(signal);
		const pass = this.checkAvailability(effectiveSignal).then(
			(result) => {
				// Only the newest pass writes; an older one waits to see whether a newer one does.
				if (seq === this.availabilityRefreshSeq) {
					this.writeAvailability(result, seq);
					if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
				}
				return result;
			},
			(error) => {
				if (errorSeq === this.availabilityErrorSeq && !effectiveSignal.aborted) {
					this.availabilityError = error instanceof Error ? error.message : String(error);
				}
				throw error;
			},
		);
		this.latestAvailabilityPass = {
			seq,
			settled: pass.then(
				() => undefined,
				() => undefined,
			),
		};
		return this.settleSupersededPass(pass, seq, errorSeq, effectiveSignal);
	}

	/**
	 * A pass superseded by a newer one discards its result, so resolving right after it would hand
	 * the awaiting caller a snapshot that is not yet current. Wait for the newer passes (their errors
	 * are recorded by those passes, not rethrown here). If none of them wrote, because they failed or
	 * were aborted, write this pass's own result rather than resolve without any write. Every wait is
	 * on a strictly newer pass and a pass never waits on another, so this cannot deadlock; the loop is
	 * capped so a steady stream of refreshes cannot hold a caller forever.
	 */
	private async settleSupersededPass(
		passPromise: Promise<AvailabilityPass>,
		seq: number,
		errorSeq: number,
		signal: AbortSignal,
	): Promise<void> {
		const pass = await passPromise;
		let waitedSeq = seq;
		for (let i = 0; i < MAX_SUPERSEDING_PASS_WAITS && !signal.aborted; i++) {
			const latest = this.latestAvailabilityPass;
			if (!latest || latest.seq <= waitedSeq) break;
			waitedSeq = latest.seq;
			await raceWithAbortSignal(latest.settled, signal);
		}
		if (this.lastWrittenPassSeq >= seq || signal.aborted) return;
		this.writeAvailability(pass, seq);
		if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
	}

	private async refreshProviderAvailability(providerId: string, signal: AbortSignal): Promise<void> {
		// A full pass that began before this keeps the provider's current entry. One that begins later is authoritative.
		this.touchProvider(providerId);
		const providerSeq = (this.providerAvailabilitySeq.get(providerId) ?? 0) + 1;
		this.providerAvailabilitySeq.set(providerId, providerSeq);
		const errorSeq = ++this.availabilityErrorSeq;
		try {
			const [available, auth, credential] = await Promise.all([
				this.models.getAvailable(providerId, { signal }),
				this.models.checkAuth(providerId, { signal }),
				this.credentials.read(providerId, { signal }),
			]);
			signal.throwIfAborted();
			if (this.providerAvailabilitySeq.get(providerId) !== providerSeq) return;
			const configuredProviders = new Set(this.snapshot.configuredProviders);
			const storedProviders = new Set(this.snapshot.storedProviders);
			const authByProvider = new Map(this.snapshot.auth);
			if (auth) {
				configuredProviders.add(providerId);
				authByProvider.set(providerId, auth);
			} else {
				configuredProviders.delete(providerId);
				authByProvider.delete(providerId);
			}
			if (credential) storedProviders.add(providerId);
			else storedProviders.delete(providerId);
			const all = [...this.models.getModels()];
			const availableById = new Map(
				[...this.snapshot.available.filter((model) => model.provider !== providerId), ...available].map((model) => [
					`${model.provider}\0${model.id}`,
					model,
				]),
			);
			this.snapshot = {
				all,
				available: all.flatMap((model) => availableById.get(`${model.provider}\0${model.id}`) ?? []),
				configuredProviders,
				storedProviders,
				auth: authByProvider,
			};
			if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
		} catch (error) {
			if (
				this.providerAvailabilitySeq.get(providerId) === providerSeq &&
				errorSeq === this.availabilityErrorSeq &&
				!signal.aborted
			) {
				this.availabilityError = error instanceof Error ? error.message : String(error);
			}
			throw error;
		}
	}

	/** A session-owned view that gates only its provider requests; raw runtime users remain ungated. */
	withBeforeProviderRequest(
		beforeProviderRequest: () => Promise<() => void>,
		routeContext?: () => ModelRouteContext,
	): Models {
		const withGate = <T extends object | undefined>(options: T): T & BeforeProviderRequestOptions => {
			// Captured once per call, before auth/transforms can await a reload, so the call owns
			// its original runner until dispatch. A reload in progress holds the gate until its
			// new runner exists, so the capture waits for that instead of taking the invalidated one.
			// The wait ignores gate failures: the dispatch gate reports those itself.
			let captured: ModelRouteContext | undefined;
			const settled = beforeProviderRequest()
				.then(
					() => undefined,
					() => undefined,
				)
				.then(() => {
					try {
						captured = routeContext?.();
						return { context: captured };
					} catch (error) {
						return { error };
					}
				});
			return {
				...options,
				beforeProviderRequest: async () => {
					const outcome = await settled;
					if ("error" in outcome) throw outcome.error;
					const recheck = await beforeProviderRequest();
					return await withRequestGeneration(async () => recheck, outcome.context?.session)();
				},
				routeContext: routeContext ? () => captured ?? routeContext() : undefined,
			};
		};
		return {
			getProviders: () => this.getProviders(),
			getProvider: (id) => this.getProvider(id),
			getModels: (provider) => this.getModels(provider),
			getModel: (provider, id) => this.getModel(provider, id),
			getModelsOfType: (type, provider) => this.getModelsOfType(type, provider),
			getModelOfType: (type, provider, id) => this.getModelOfType(type, provider, id),
			getAllModels: (provider) => this.getAllModels(provider),
			refresh: (options) => this.refresh(options),
			checkAuth: (provider, options) => this.checkAuth(provider, options),
			getAvailable: (provider, options) => this.getAvailable(provider, options),
			getAvailableOfType: (type, provider, options) => this.getAvailableOfType(type, provider, options),
			getAllAvailable: (provider, options) => this.getAllAvailable(provider, options),
			getAuth: this.getAuth.bind(this),
			login: (provider, type, interaction, options) => this.login(provider, type, interaction, options),
			logout: (provider, options) => this.logout(provider, options),
			stream: (model, context, options) => this.stream(model, context, withGate(options)),
			complete: (model, context, options) => this.complete(model, context, withGate(options)),
			streamSimple: (model, context, options) => this.streamSimple(model, context, withGate(options)),
			completeSimple: (model, context, options) => this.completeSimple(model, context, withGate(options)),
			streamDeferred: (model, handle, options) => this.streamDeferred(model, handle, withGate(options)),
			fetchDeferred: (model, handle, options) => this.fetchDeferred(model, handle, withGate(options)),
			cancelDeferred: (model, handle, options) => this.cancelDeferred(model, handle, withGate(options)),
			generateImages: (model, context, options) => this.generateImages(model, context, withGate(options)),
			classify: (model, context, options) => this.classify(model, context, withGate(options)),
		} satisfies Models;
	}

	getProviders(): readonly Provider[] {
		return this.models.getProviders();
	}

	getProvider(providerId: string): Provider | undefined {
		return this.models.getProvider(providerId);
	}

	getModels(providerId?: string): readonly Model<Api>[] {
		return this.models.getModels(providerId);
	}

	getModel(providerId: string, modelId: string): Model<Api> | undefined {
		return this.models.getModel(providerId, modelId);
	}

	getModelsOfType<TType extends ModelType>(type: TType, providerId?: string): readonly ModelTypeMap[TType][] {
		return this.models.getModelsOfType(type, providerId);
	}

	getModelOfType<TType extends ModelType>(
		type: TType,
		providerId: string,
		modelId: string,
	): ModelTypeMap[TType] | undefined {
		return this.models.getModelOfType(type, providerId, modelId);
	}

	getAllModels(providerId?: string): readonly AnyModel[] {
		return this.models.getAllModels(providerId);
	}

	getAvailableOfType<TType extends ModelType>(
		type: TType,
		providerId?: string,
		options?: AuthOperationOptions,
	): Promise<readonly ModelTypeMap[TType][]> {
		return this.models.getAvailableOfType(type, providerId, options);
	}

	getAllAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly AnyModel[]> {
		return this.models.getAllAvailable(providerId, options);
	}

	async checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined> {
		return this.models.checkAuth(providerId, options);
	}

	async getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]> {
		if (providerId) {
			const errorSeq = ++this.availabilityErrorSeq;
			try {
				const available = await this.models.getAvailable(providerId, options);
				if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
				return available;
			} catch (error) {
				if (errorSeq === this.availabilityErrorSeq && !options?.signal?.aborted) {
					this.availabilityError = error instanceof Error ? error.message : String(error);
				}
				throw error;
			}
		}
		await this.queueAvailabilityRefresh(options?.signal);
		return this.snapshot.available;
	}

	getAvailableSnapshot(): readonly Model<Api>[] {
		return this.snapshot.available;
	}

	getError(): string | undefined {
		const errors: string[] = [];
		const configError = this.config.getError();
		if (configError) errors.push(configError);
		for (const [providerId, error] of this.compositionErrors) {
			errors.push(`Provider "${providerId}": ${error}`);
		}
		if (this.availabilityError) errors.push(`Availability refresh: ${this.availabilityError}`);
		return errors.length > 0 ? errors.join("\n\n") : undefined;
	}

	getRegisteredProviderConfig(providerId: string): ProviderConfigInput | undefined {
		return this.extensionProviders.get(providerId);
	}

	getRegisteredProviderIds(): readonly string[] {
		return [...new Set([...this.extensionProviders.keys(), ...this.nativeExtensionProviders.keys()])];
	}

	getRegisteredNativeProvider(providerId: string): Provider | undefined {
		return this.nativeExtensionProviders.get(providerId);
	}

	/** @internal Compatibility fallback for ModelRegistry when provider auth is unconfigured. */
	getCompatibilityRequestConfig(model: Model<Api>): CompatibilityRequestConfig {
		return resolveCompatibilityRequestConfig(
			model,
			this.config.getProvider(model.provider),
			this.extensionProviders.get(model.provider),
		);
	}

	isUsingOAuth(providerId: string): boolean {
		return this.snapshot.auth.get(providerId)?.type === "oauth";
	}

	isUsingSubscription(providerId: string): boolean {
		return this.isUsingOAuth(providerId) && this.models.getProvider(providerId)?.auth.oauth?.isSubscription === true;
	}

	hasConfiguredAuth(providerId: string): boolean {
		return this.snapshot.configuredProviders.has(providerId);
	}

	getAuth(providerId: string, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	getAuth(model: AnyModel, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	async getAuth(
		providerOrModel: string | AnyModel,
		overrides: ModelRuntimeAuthOverrides = {},
	): Promise<AuthResult | undefined> {
		if (typeof providerOrModel === "string") return this.models.getAuth(providerOrModel, overrides);
		const resolution = await this.models.getAuth(providerOrModel, overrides);
		if (!resolution) return undefined;
		const configuredHeaders = resolveConfiguredModelHeaders(
			providerOrModel,
			this.config.getProvider(providerOrModel.provider),
			this.extensionProviders.get(providerOrModel.provider),
			{ ...(resolution.env ?? {}), ...(overrides.env ?? {}) },
		);
		return {
			...resolution,
			auth: {
				...resolution.auth,
				headers: mergeHeaders(resolution.auth.headers, configuredHeaders),
			},
		};
	}

	private enqueueCredentialOperation<T>(providerId: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
		const previous = this.credentialOperations.get(providerId) ?? Promise.resolve();
		let markStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const operation = (async () => {
			await previous.catch(() => {});
			signal.throwIfAborted();
			markStarted?.();
			return task();
		})();
		const tail = operation.catch(() => {});
		this.credentialOperations.set(providerId, tail);
		void tail.then(() => {
			if (this.credentialOperations.get(providerId) === tail) this.credentialOperations.delete(providerId);
		});
		return raceWithAbortSignal(started, signal).then(() => operation);
	}

	private async synchronizeCredentialState(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		signal: AbortSignal,
	): Promise<void> {
		try {
			signal.throwIfAborted();
			this.recomposeProvider(providerId);
			const compositionError = this.compositionErrors.get(providerId);
			if (compositionError) throw new Error(compositionError);
			const result = await this.models.refresh({ allowNetwork: false, providers: [providerId], signal });
			if (result.aborted) signal.throwIfAborted();
			const refreshError = result.errors.get(providerId);
			if (refreshError) throw refreshError;
			this.updateModelSnapshot();
			await this.refreshProviderAvailability(providerId, signal);
		} catch (cause) {
			throw new CredentialSynchronizationError(providerId, operation, credential, { cause });
		}
	}

	setRuntimeApiKey(providerId: string, apiKey: string, options: AuthOperationOptions = {}): Promise<void> {
		const signal = operationSignal(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.setRuntimeApiKey(providerId, apiKey);
			await this.synchronizeCredentialState(
				providerId,
				"setRuntimeApiKey",
				{ type: "api_key", key: apiKey },
				signal,
			);
		});
	}

	removeRuntimeApiKey(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		const signal = operationSignal(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.removeRuntimeApiKey(providerId);
			await this.synchronizeCredentialState(providerId, "removeRuntimeApiKey", undefined, signal);
		});
	}

	listCredentials(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		return this.credentials.list(options);
	}

	getProviderAuthStatus(providerId: string): AuthStatus {
		if (this.credentials.hasRuntimeApiKey(providerId)) return { configured: true, source: "runtime" };
		if (this.snapshot.storedProviders.has(providerId)) return { configured: true, source: "stored" };
		const configured = configuredRequestAuthStatus(
			this.config.getProvider(providerId),
			this.extensionProviders.get(providerId),
		);
		if (configured) return configured;
		const check = this.snapshot.auth.get(providerId);
		return check ? { configured: true, source: "environment", label: check.source } : { configured: false };
	}

	private async prepareRequest<
		TModel extends AnyModel,
		TOptions extends ProviderRequestOptions<TModel> & ModelsRequestTransforms,
	>(
		model: TModel,
		options: TOptions | undefined,
	): Promise<{
		provider: Provider;
		model: TModel;
		options: Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>;
		authSource: string | undefined;
	}> {
		const provider = this.models.getProvider(model.provider);
		if (!provider) throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
		const resolution = await this.getAuth(model, {
			apiKey: options?.apiKey,
			env: options?.env,
			signal: options?.signal,
		});
		if (!resolution) throw new ModelsError("auth", `Provider is not configured: ${model.provider}`);

		const {
			transformHeaders,
			beforeProviderRequest: _beforeProviderRequest,
			routeContext: _routeContext,
			...rawProviderOptions
		} = (options ?? {}) as TOptions & BeforeProviderRequestOptions;
		const providerOptions = rawProviderOptions as Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>;
		let headers = mergeHeaders(resolution.auth.headers, providerOptions.headers);
		if (transformHeaders) headers = await transformHeaders(headers ?? {});
		const env =
			resolution.env || providerOptions.env
				? { ...(resolution.env ?? {}), ...(providerOptions.env ?? {}) }
				: undefined;
		const requestModel: TModel = resolution.auth.baseUrl ? { ...model, baseUrl: resolution.auth.baseUrl } : model;
		return {
			provider,
			model: requestModel,
			options: {
				...providerOptions,
				apiKey: providerOptions.apiKey ?? resolution.auth.apiKey,
				headers,
				env,
			} as Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>,
			authSource: providerOptions.apiKey === undefined ? resolution.source : "request option",
		};
	}

	/**
	 * Prepare and dispatch one request. When the provider rejects the credentials (401/403),
	 * a cached `!command` API key is dropped so no later request reuses it. If this request used
	 * that configured key, it is resolved fresh and the request is sent once more; a second
	 * rejection is returned as is, so a persistently rejected key never loops. Events before
	 * the rejection (at most `start`) are held back so a retried attempt reads as one response.
	 */
	private async dispatch<
		TModel extends Model<Api>,
		TOptions extends ProviderRequestOptions<TModel> & ModelsRequestTransforms & BeforeProviderRequestOptions,
	>(
		model: TModel,
		options: TOptions | undefined,
		mode: PinnedDispatchMode,
		send: (
			provider: Provider,
			model: TModel,
			options: ProviderRequestOptions<TModel>,
			auditedTarget?: AuditedPinnedDispatchTarget,
		) => AssistantMessageEventStream,
	): Promise<AsyncIterable<AssistantMessageEvent> & { result(): Promise<AssistantMessage> }> {
		const pinned = capturePinnedModel(options?.pinnedModel, model);
		const attempt = async () => {
			let status: number | undefined;
			const onResponse: ProviderRequestOptions<TModel>["onResponse"] = async (response, responseModel) => {
				status = response.status;
				await options?.onResponse?.(response, responseModel);
			};
			const prepared = await this.prepareRequest(model, { ...options, onResponse } as TOptions);
			const recheck = await options?.beforeProviderRequest?.();
			// A request cancelled while it was being prepared (a fatal startup aborts in-flight
			// work) must not dispatch once its transforms resume, recovery or not.
			options?.signal?.throwIfAborted();
			recheck?.();
			let auditedTarget: AuditedPinnedDispatchTarget | undefined;
			let dispatchOptions = prepared.options;
			if (pinned) {
				capturePinnedModel(pinned, prepared.model);
				auditedTarget = resolveAuditedPinnedProviderTarget(prepared.provider, prepared.model, mode);
				if (!auditedTarget) {
					throw createUnsupportedPinnedTransportError(prepared.model);
				}
				dispatchOptions = { ...prepared.options, pinnedModel: pinned };
			}
			const events = send(prepared.provider, prepared.model, dispatchOptions, auditedTarget);
			return { events, authSource: prepared.authSource, apiKey: prepared.options.apiKey, status: () => status };
		};
		const first = await attempt();
		// Only a rejected configured `!command` key is worth re-resolving: a caller's, stored or
		// inherited key would come back unchanged, and must not cost the command key its cache.
		const providerConfig = this.config.getProvider(model.provider);
		const extensionConfig = this.extensionProviders.get(model.provider);
		const retryable =
			first.authSource === "configured API key" && hasConfiguredCommandApiKey(providerConfig, extensionConfig);
		const retryAfterRejection = (event: AssistantMessageEvent) =>
			retryable &&
			isAuthRejection(event, first.status()) &&
			invalidateConfiguredApiKey(model.provider, providerConfig, extensionConfig, first.apiKey);
		// The stream whose events were forwarded; its result is the request's result.
		let source = first.events;
		const events = (async function* () {
			// Only a request that can be retried holds `start` back until the first other event, so a
			// retry before any output leaves no trace. Every other request forwards `start` at once:
			// consumers (activity, stall detection) must not wait for the first token. Once output
			// has been forwarded the request is never retried.
			const held: AssistantMessageEvent[] = [];
			let forwarded = false;
			for await (const event of first.events) {
				if (retryable && !forwarded && event.type === "start") {
					held.push(event);
					continue;
				}
				if (!forwarded && retryAfterRejection(event)) {
					source = (await attempt()).events;
					yield* source;
					return;
				}
				forwarded = true;
				yield* held.splice(0);
				yield event;
			}
			yield* held;
		})();
		return Object.assign(events, { result: () => source.result() });
	}

	stream<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi> & BeforeProviderRequestOptions,
	): AssistantMessageEventStream {
		const transcript = normalizeContext(context);
		return lazyStream(model, async () => {
			assertChatModel(model);
			return this.dispatch(
				model,
				options as (StreamOptions & ModelsRequestTransforms & BeforeProviderRequestOptions) | undefined,
				"stream",
				(provider, requestModel, requestOptions, auditedTarget) =>
					auditedTarget
						? auditedTarget.invoke(requestModel, transcript, requestOptions as ApiStreamOptions<TApi>)
						: provider.stream(requestModel, transcript, requestOptions as ApiStreamOptions<TApi>),
			);
		});
	}

	complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi> & BeforeProviderRequestOptions,
	): Promise<AssistantMessage> {
		return this.stream(model, context, options).result();
	}

	streamSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions & BeforeProviderRequestOptions,
	): AssistantMessageEventStream {
		const transcript = normalizeContext(context);
		if (isVirtualModel(model)) {
			// Requests outside the agent loop are routed here. Callers sized them before routing, so
			// cap the output budget to the routed model.
			return lazyStream(model, async () => {
				const pinned = normalizePinnedModel(options?.pinnedModel);
				// Routing reads the route context, which must not predate a reload in progress.
				// A refusal is left to the dispatch gate, after routing as before.
				await options?.beforeProviderRequest?.().catch(() => undefined);
				const route = await this.resolveModel(model, transcript.messages, {
					reason: "direct",
					thinkingLevel: options?.reasoning ?? "off",
					signal: options?.signal,
					routeContext: options?.routeContext,
				});
				const { maxTokens: limit } = route.model;
				const maxTokens = options?.maxTokens && limit > 0 ? Math.min(options.maxTokens, limit) : options?.maxTokens;
				const reasoning = route.thinkingLevel === "off" ? undefined : route.thinkingLevel;
				// Caller credentials were resolved for the virtual model's provider. Another provider
				// resolves its own, so they are not sent to the wrong vendor.
				const { apiKey, headers, env, ...rest } = options ?? {};
				const auth = route.model.provider === model.provider ? { apiKey, headers, env } : {};
				return this.streamSimple(route.model, context, {
					...rest,
					...auth,
					maxTokens,
					reasoning,
					...(pinned ? { pinnedModel: pinned } : {}),
				});
			});
		}
		return lazyStream(model, async () => {
			assertChatModel(model);
			return this.dispatch(
				model,
				options,
				"streamSimple",
				(provider, requestModel, requestOptions, auditedTarget) =>
					auditedTarget
						? auditedTarget.invoke(requestModel, transcript, requestOptions as SimpleStreamOptions)
						: provider.streamSimple(requestModel, transcript, requestOptions as SimpleStreamOptions),
			);
		});
	}

	completeSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions & BeforeProviderRequestOptions,
	): Promise<AssistantMessage> {
		return this.streamSimple(model, context, options).result();
	}

	streamDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions & BeforeProviderRequestOptions,
	): AssistantMessageEventStream {
		return lazyStream(model, async () => {
			assertChatModel(model);
			const prepared = await this.prepareRequest(model, options);
			if (!prepared.provider.fetchDeferred) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
			}
			const recheck = await options?.beforeProviderRequest?.();
			// A request cancelled while it was being prepared (a fatal startup aborts in-flight
			// work) must not dispatch once its transforms resume, recovery or not.
			options?.signal?.throwIfAborted();
			recheck?.();
			return prepared.provider.fetchDeferred(prepared.model, handle, prepared.options as DeferredFetchOptions);
		});
	}

	async fetchDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions & BeforeProviderRequestOptions,
	): Promise<AssistantMessage> {
		return this.streamDeferred(model, handle, options).result();
	}

	async cancelDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredCancelOptions & BeforeProviderRequestOptions,
	): Promise<void> {
		assertChatModel(model);
		const prepared = await this.prepareRequest(model, options);
		if (!prepared.provider.cancelDeferred) {
			throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
		}
		const recheck = await options?.beforeProviderRequest?.();
		options?.signal?.throwIfAborted();
		recheck?.();
		return prepared.provider.cancelDeferred(prepared.model, handle, prepared.options as DeferredCancelOptions);
	}

	async generateImages(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ModelsImagesOptions & BeforeProviderRequestOptions,
	): Promise<AssistantImages> {
		try {
			assertImageModel(model);
			const prepared = await this.prepareRequest(model, options);
			if (!prepared.provider.generateImages) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support image generation`);
			}
			const recheck = await options?.beforeProviderRequest?.();
			// A request cancelled while it was being prepared (a fatal startup aborts in-flight
			// work) must not dispatch once its transforms resume, recovery or not.
			options?.signal?.throwIfAborted();
			recheck?.();
			return await prepared.provider.generateImages(prepared.model, context, prepared.options as ImagesOptions);
		} catch (error) {
			return imageErrorResult(model, error, options?.signal?.aborted);
		}
	}

	async classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ModelsClassifierOptions & BeforeProviderRequestOptions,
	): Promise<ClassifierResult> {
		try {
			assertClassifierModel(model);
			assertClassifierInputSupported(model, context);
			const prepared = await this.prepareRequest(model, options);
			if (!prepared.provider.classify) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support classification`);
			}
			const recheck = await options?.beforeProviderRequest?.();
			// A request cancelled while it was being prepared (a fatal startup aborts in-flight
			// work) must not dispatch once its transforms resume, recovery or not.
			options?.signal?.throwIfAborted();
			recheck?.();
			return await prepared.provider.classify(prepared.model, context, prepared.options as ClassifierOptions);
		} catch (error) {
			return classifierErrorResult(model, error, options?.signal?.aborted);
		}
	}

	login(
		providerId: string,
		type: AuthType,
		interaction: AuthInteraction,
		options?: LoginOptions,
	): Promise<Credential> {
		const signal = operationSignal(interaction.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			const credential = await this.models.login(providerId, type, { ...interaction, signal }, options);
			await this.synchronizeCredentialState(providerId, "login", credential, signal);
			return credential;
		});
	}

	logout(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		const signal = operationSignal(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			await this.models.logout(providerId, { signal });
			await this.synchronizeCredentialState(providerId, "logout", undefined, signal);
		});
	}

	async refresh(options: ModelsRefreshOptions = {}): Promise<ModelsRefreshResult> {
		const previous = this.config;
		this.config = await ModelConfig.load(this.modelsPath);
		// A changed models.json may change what a `!command` key resolves to: run it again. An
		// unchanged one keeps the cache, which other runtimes in this process share.
		if (!previous.sameProviders(this.config)) clearCommandSecretCache();
		this.configureRadiusProviders();
		if (options.providers) {
			for (const providerId of new Set(options.providers)) this.recomposeProvider(providerId);
			this.updateModelSnapshot();
		} else {
			this.rebuildProviders();
		}
		const refreshOptions = {
			...options,
			allowNetwork: options.allowNetwork ?? this.modelNetworkEnabled,
		};
		// Published pi-ai builds before ModelsStore returned void and accepted a provider ID.
		// The fallback keeps source-mode CLI tests working without rebuilding workspace dependencies.
		const result = ((await this.models.refresh(refreshOptions)) as ModelsRefreshResult | undefined) ?? {
			aborted: refreshOptions.signal?.aborted ?? false,
			errors: new Map(),
		};
		const errors = new Map(result.errors);
		this.updateModelSnapshot();
		if (options.providers) {
			await Promise.all(
				[...new Set(options.providers)].map(async (providerId) => {
					try {
						await this.refreshProviderAvailability(providerId, operationSignal(options.signal));
					} catch (error) {
						if (!options.signal?.aborted) {
							errors.set(providerId, error instanceof Error ? error : new Error(String(error)));
						}
					}
				}),
			);
		} else {
			try {
				await this.queueAvailabilityRefresh(options.signal);
			} catch {
				// Availability errors are recorded by the latest pass; refreshed models remain usable.
			}
		}
		return { aborted: result.aborted || (options.signal?.aborted ?? false), errors };
	}

	registerNativeProvider(provider: Provider): void {
		if (!provider.id.trim()) throw new Error("Provider id must not be empty.");
		this.extensionProviders.delete(provider.id);
		this.nativeExtensionProviders.set(provider.id, provider);
		this.touchProvider(provider.id);
		this.recomposeProvider(provider.id);
		this.updateModelSnapshot();
		this.markProvisionallyConfigured(
			provider.id,
			configuredRequestAuthStatus(this.config.getProvider(provider.id), undefined),
			provider.auth.oauth && !provider.auth.apiKey ? "oauth" : "api_key",
		);
		void this.refresh({ allowNetwork: false });
	}

	/**
	 * Mark a newly registered provider as configured when it has a stored credential or a configured
	 * API key. Availability checks run asynchronously, and callers such as initial model selection
	 * read the snapshot before they finish. The next availability pass replaces this entry.
	 */
	private markProvisionallyConfigured(
		providerId: string,
		configuredStatus: AuthStatus | undefined,
		type: AuthType,
	): void {
		if (!this.snapshot.storedProviders.has(providerId) && !configuredStatus?.configured) return;
		this.markConfigured(providerId, { type, source: "configured provider" });
	}

	/**
	 * Mark a provider configured ahead of its availability check. A pass already in flight never
	 * listed it, so its write keeps this entry; the next pass that lists it replaces it.
	 */
	private markConfigured(providerId: string, check: AuthCheck): void {
		const configuredProviders = new Set(this.snapshot.configuredProviders).add(providerId);
		const auth = new Map(this.snapshot.auth);
		// Never clobber a real check result.
		if (!auth.get(providerId)) auth.set(providerId, check);
		this.snapshot = {
			...this.snapshot,
			auth,
			configuredProviders,
			available: this.snapshot.all.filter((model) => configuredProviders.has(model.provider)),
		};
	}

	registerProvider(providerId: string, config: ProviderConfigInput): void {
		// Validate the incoming registration on its own, like the legacy registry:
		// a broken re-registration must throw without touching the stored config.
		validateExtensionProvider(providerId, this.builtins.get(providerId), this.config.getProvider(providerId), config);
		this.nativeExtensionProviders.delete(providerId);
		// Re-registration merges defined values over the previous registration and
		// preserves undefined ones, matching the legacy ModelRegistry contract.
		const previous = this.extensionProviders.get(providerId);
		const effective: ProviderConfigInput = { ...previous };
		for (const [key, value] of Object.entries(config)) {
			if (value !== undefined) (effective as Record<string, unknown>)[key] = value;
		}
		this.extensionProviders.set(providerId, effective);
		this.touchProvider(providerId);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot();
		this.markProvisionallyConfigured(
			providerId,
			configuredRequestAuthStatus(this.config.getProvider(providerId), effective),
			effective.oauth && !effective.apiKey ? "oauth" : "api_key",
		);
		void this.refresh({ allowNetwork: false });
	}

	unregisterProvider(providerId: string): void {
		this.extensionProviders.delete(providerId);
		this.nativeExtensionProviders.delete(providerId);
		this.touchProvider(providerId);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot();
		void this.refresh({ allowNetwork: false });
	}

	/**
	 * Register a virtual model under `definition.provider`, which may also list physical models or
	 * several virtual models. Re-registering the same provider and id replaces the virtual model.
	 * Throws when the id belongs to a physical model of that provider.
	 */
	registerVirtualModel(definition: VirtualModelDefinition): void {
		const { provider: providerId, id } = definition;
		if (!providerId.trim() || !id.trim()) throw new Error("Virtual model provider and id must not be empty.");
		const existing = this.models.getModel(providerId, id);
		if (existing && !isVirtualModel(existing)) {
			throw new Error(`Virtual model ${providerId}/${id} conflicts with a physical model.`);
		}
		const models = this.virtualModels.get(providerId) ?? new Map<string, RegisteredVirtualModel>();
		models.set(id, {
			model: createVirtualModel(definition),
			route: (request, ctx) => definition.route(request, ctx),
		});
		this.virtualModels.set(providerId, models);
		this.touchProvider(providerId);
		if (!this.recomposeProvider(providerId) && !this.snapshot.configuredProviders.has(providerId)) {
			// A provider of only virtual models needs no credentials. Mark it configured now: session
			// restore checks auth before the refresh below lands.
			this.markConfigured(providerId, { type: "api_key", source: "virtual" });
		}
		this.updateModelSnapshot();
		void this.refresh({ allowNetwork: false });
	}

	unregisterVirtualModel(providerId: string, id: string): void {
		const models = this.virtualModels.get(providerId);
		if (!models?.delete(id)) return;
		if (models.size === 0) this.virtualModels.delete(providerId);
		this.touchProvider(providerId);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot();
		void this.refresh({ allowNetwork: false });
	}

	/**
	 * Ask a virtual model's router for the model and thinking level of one request. The router must
	 * return a physical catalog model whose provider has credentials; the thinking level is clamped
	 * to that model. Throws when routing fails.
	 *
	 * `previous` reports the latest successful response in `messages`. A retry passes the failed
	 * response as `options.failed`; `messages` no longer contains it. `options.state` is the router
	 * state stored by the caller, which also stores the returned state.
	 */
	async resolveModel(
		model: Model<Api>,
		messages: readonly Message[],
		options: {
			reason: ModelRouteReason;
			thinkingLevel: ModelThinkingLevel;
			signal?: AbortSignal;
			failed?: AssistantMessage;
			state?: unknown;
			routeContext?: () => ModelRouteContext;
		},
	): Promise<ModelRoute> {
		const name = `Virtual model ${model.provider}/${model.id}`;
		const virtual = this.virtualModels.get(model.provider)?.get(model.id);
		if (!virtual) throw new Error(`${name} is not registered.`);
		const { failed, routeContext, ...request } = options;
		const latest = findLatestResponse(messages);
		const previousModel = latest && this.getPhysicalModel(latest.provider, latest.model);
		// A failed routing attempt names the virtual model; there is no physical request to report.
		const failedModel = failed && this.getPhysicalModel(failed.provider, failed.model);
		const ctx: ModelRouteContext = routeContext?.() ?? { modelRegistry: new ModelRegistry(this) };
		void ctx.session?.cwd; // Refuse a request whose runner was already replaced.
		const route = await virtual.route(
			{
				...request,
				model,
				previous: previousModel && { model: previousModel, thinkingLevel: latest?.thinkingLevel },
				failed: failedModel &&
					failed && { model: failedModel, thinkingLevel: failed.thinkingLevel, message: failed },
				messages,
			},
			ctx,
		);
		// Routing can await nested models or other work while its requester reloads.
		void ctx.session?.cwd;
		const target = this.getPhysicalModel(route.model.provider, route.model.id);
		const routed = `${name} routed to ${route.model.provider}/${route.model.id}`;
		if (!target) throw new Error(`${routed}, which is not a physical model.`);
		if (!this.hasConfiguredAuth(target.provider)) throw new Error(`${routed}, which has no credentials.`);
		return { model: target, thinkingLevel: clampThinkingLevel(target, route.thinkingLevel), state: route.state };
	}

	/** A catalog chat model that is not virtual. */
	getPhysicalModel(providerId: string, modelId: string): Model<Api> | undefined {
		const model = this.models.getModel(providerId, modelId);
		return model && !isVirtualModel(model) ? model : undefined;
	}
}
