import type { Provider } from "../models.ts";
import type {
	Api,
	AssistantMessageEventStream,
	FetchFunction,
	Model,
	PinnedPhysicalModel,
	ProviderStreams,
	SimpleStreamOptions,
	StreamOptions,
	TranscriptContext,
} from "../types.ts";

export type PinnedModelViolationCode =
	| "invalid_pin"
	| "pin_mismatch"
	| "unsupported_transport"
	| "payload_model_rewrite"
	| "redirect_blocked";

export class PinnedModelViolationError extends Error {
	readonly code: PinnedModelViolationCode;
	readonly expected?: PinnedPhysicalModel;
	readonly actual?: string;

	constructor(
		code: PinnedModelViolationCode,
		message: string,
		details?: { expected?: PinnedPhysicalModel; actual?: string },
	) {
		super(message);
		this.name = "PinnedModelViolationError";
		this.code = code;
		this.expected = details?.expected;
		this.actual = details?.actual;
	}
}

export function findPinnedModelViolationError(error: unknown): PinnedModelViolationError | undefined {
	let current: unknown = error;
	const seen = new Set<unknown>();
	while (current && typeof current === "object" && !seen.has(current)) {
		if (current instanceof PinnedModelViolationError) return current;
		seen.add(current);
		current = (current as { cause?: unknown }).cause;
	}
	return undefined;
}

export type AuditedPinnedApi =
	| "openai-responses"
	| "openai-codex-responses"
	| "anthropic-messages"
	| "google-generative-ai"
	| "openai-completions";

export type PinnedDispatchMode = "stream" | "streamSimple";

export interface AuditedPinnedDispatchTarget {
	readonly api: AuditedPinnedApi;
	readonly invoke: (
		model: Model<Api>,
		context: TranscriptContext,
		options?: StreamOptions | SimpleStreamOptions,
	) => AssistantMessageEventStream;
}

interface AuditedStreamsRecord {
	readonly api: AuditedPinnedApi;
	readonly stream: ProviderStreams["stream"];
	readonly streamSimple: ProviderStreams["streamSimple"];
}

type ProviderTargetResolver = (model: Model<Api>, mode: PinnedDispatchMode) => AuditedPinnedDispatchTarget | undefined;

// Module-private capability registries: external callers cannot inspect, copy, or forge entries.
const auditedStreamsRegistry = new WeakMap<ProviderStreams, AuditedStreamsRecord>();
const auditedProviderResolvers = new WeakMap<Provider, ProviderTargetResolver>();
const auditedTargets = new WeakSet<AuditedPinnedDispatchTarget>();

export function normalizePinnedModel(pinnedModel: PinnedPhysicalModel | undefined): PinnedPhysicalModel | undefined {
	if (pinnedModel === undefined) return undefined;
	if (!pinnedModel || typeof pinnedModel !== "object") {
		throw new PinnedModelViolationError("invalid_pin", "Pinned physical model must be an object");
	}
	const provider = pinnedModel.provider;
	const api = pinnedModel.api;
	const id = pinnedModel.id;
	if (
		typeof provider !== "string" ||
		provider.length === 0 ||
		typeof api !== "string" ||
		api.length === 0 ||
		typeof id !== "string" ||
		id.length === 0
	) {
		throw new PinnedModelViolationError(
			"invalid_pin",
			"Pinned physical model must specify non-empty provider, api, and id strings",
		);
	}
	return Object.freeze({ provider, api: api as Api, id });
}

/**
 * Capture an immutable physical model identity before any `onPayload` / `before_provider_request`
 * hook runs, and verify that the request model matches the pin.
 */
export function capturePinnedModel(
	pinnedModel: PinnedPhysicalModel | undefined,
	requestModel: Model<Api>,
): PinnedPhysicalModel | undefined {
	const pinned = normalizePinnedModel(pinnedModel);
	if (!pinned) return undefined;
	const actualProvider = requestModel.provider;
	const actualApi = requestModel.api;
	const actualId = requestModel.id;
	if (actualProvider !== pinned.provider || actualApi !== pinned.api || actualId !== pinned.id) {
		throw new PinnedModelViolationError(
			"pin_mismatch",
			`Pinned physical model mismatch: expected ${pinned.provider}/${pinned.api}/${pinned.id}, got ${String(actualProvider)}/${String(actualApi)}/${String(actualId)}`,
			{ expected: pinned, actual: `${String(actualProvider)}/${String(actualApi)}/${String(actualId)}` },
		);
	}
	return pinned;
}

export function createUnsupportedPinnedTransportError(model: Model<Api>, reason?: string): PinnedModelViolationError {
	const detail = reason ? ` (${reason})` : "";
	return new PinnedModelViolationError(
		"unsupported_transport",
		`Pinned model dispatch is not supported for transport ${model.provider}/${model.api}${detail}`,
		{
			expected: Object.freeze({ provider: model.provider, api: model.api, id: model.id }),
			actual: `${model.provider}/${model.api}`,
		},
	);
}

/**
 * Bind an audited core `ProviderStreams` instance and its concrete callables to a private capability.
 * Only called by the 5 core audited API factories.
 */
export function markAuditedPinnedApi(api: AuditedPinnedApi, streams: ProviderStreams): ProviderStreams {
	auditedStreamsRegistry.set(streams, {
		api,
		stream: streams.stream,
		streamSimple: streams.streamSimple,
	});
	return streams;
}

/**
 * Propagate audited capability through an audited header-only wrapper (e.g. OpenCode session header)
 * without minting a new capability for unaudited streams.
 */
export function preserveAuditedPinnedApi(source: ProviderStreams, wrapped: ProviderStreams): ProviderStreams {
	const record = auditedStreamsRegistry.get(source);
	if (!record) return wrapped;
	auditedStreamsRegistry.set(wrapped, {
		api: record.api,
		stream: wrapped.stream,
		streamSimple: wrapped.streamSimple,
	});
	return wrapped;
}

export function resolveAuditedPinnedStreamsTarget(
	streams: ProviderStreams | undefined,
	api: Api,
	mode: PinnedDispatchMode,
): AuditedPinnedDispatchTarget | undefined {
	if (!streams) return undefined;
	const record = auditedStreamsRegistry.get(streams);
	if (!record || record.api !== api) return undefined;
	const target: AuditedPinnedDispatchTarget = Object.freeze({
		api: record.api,
		invoke: (
			model: Model<Api>,
			context: TranscriptContext,
			options?: StreamOptions | SimpleStreamOptions,
		): AssistantMessageEventStream =>
			mode === "streamSimple"
				? record.streamSimple(model, context, options as SimpleStreamOptions | undefined)
				: record.stream(model, context, options),
	});
	auditedTargets.add(target);
	return target;
}

/** Register a provider created by `createProvider()` so pinned dispatch resolves its audited streams directly. */
export function registerAuditedPinnedProvider(provider: Provider, resolver: ProviderTargetResolver): void {
	auditedProviderResolvers.set(provider, resolver);
}

/**
 * Delegate a composed provider's pinned-dispatch resolution to an underlying `Provider` without
 * allowing callers outside `@earendil-works/pi-ai` to mint audited targets.
 */
export function delegateAuditedPinnedProvider(
	wrapper: Provider,
	resolveBase: (model: Model<Api>, mode: PinnedDispatchMode) => Provider | undefined,
): void {
	auditedProviderResolvers.set(wrapper, (model, mode) => {
		const base = resolveBase(model, mode);
		if (!base) return undefined;
		return resolveAuditedPinnedProviderTarget(base, model, mode);
	});
}

export function resolveAuditedPinnedProviderTarget(
	provider: Provider | undefined,
	model: Model<Api>,
	mode: PinnedDispatchMode,
): AuditedPinnedDispatchTarget | undefined {
	if (!provider) return undefined;
	const resolver = auditedProviderResolvers.get(provider);
	if (!resolver) return undefined;
	const target = resolver(model, mode);
	if (!target || !auditedTargets.has(target) || target.api !== model.api) return undefined;
	return target;
}

function decodeUtf8(bytes: Uint8Array): string {
	return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function copyBodyBytes(body: ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
	if (body instanceof ArrayBuffer) {
		return new Uint8Array(body.slice(0));
	}
	const copy = new Uint8Array(body.byteLength);
	copy.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
	return copy;
}

/**
 * Verify a serialized JSON string payload has a top-level `model` field strictly matching `pinned.id`.
 */
export function verifySerializedJsonBodyModel(
	bodyText: unknown,
	pinned: PinnedPhysicalModel,
	options?: { expectedType?: string },
): void {
	if (typeof bodyText !== "string") {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			`Refused pinned request for ${pinned.provider}/${pinned.id}: outbound JSON payload was not a string`,
			{ expected: pinned, actual: typeof bodyText },
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			`Refused pinned request for ${pinned.provider}/${pinned.id}: outbound payload was not valid JSON`,
			{ expected: pinned },
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			`Refused pinned request for ${pinned.provider}/${pinned.id}: outbound JSON payload must be an object`,
			{ expected: pinned },
		);
	}
	const record = parsed as Record<string, unknown>;
	if (options?.expectedType !== undefined && record.type !== options.expectedType) {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			`Refused pinned request for ${pinned.provider}/${pinned.id}: unexpected frame type "${String(record.type)}"`,
			{ expected: pinned, actual: String(record.type) },
		);
	}
	if (!Object.hasOwn(record, "model") || typeof record.model !== "string") {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			`Refused pinned request for ${pinned.provider}/${pinned.id}: outbound payload is missing string "model" field`,
			{ expected: pinned, actual: record.model === undefined ? "<missing>" : String(record.model) },
		);
	}
	if (record.model !== pinned.id) {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			`Refused pinned request: outbound payload model "${record.model}" does not match pinned model "${pinned.id}"`,
			{ expected: pinned, actual: record.model },
		);
	}
}

export interface PinnedJsonFetchOptions {
	/**
	 * Pre-verified immutable compressed bytes (e.g. Codex zstd SSE body). When supplied,
	 * `pinnedFetch` accepts this exact byte buffer (verified before compression) and rejects
	 * any other binary body.
	 */
	verifiedCompressedBody?: Uint8Array<ArrayBuffer>;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/**
 * Wrap `fetch` at the actual HTTP send boundary for pinned JSON-body transports.
 * Verifies the exact serialized outbound body bytes/string before calling `baseFetch`,
 * passes an immutable verified body forward without re-serialization, and blocks redirects.
 */
export function createPinnedJsonFetch(
	baseFetch: FetchFunction | undefined,
	pinned: PinnedPhysicalModel,
	fetchOptions?: PinnedJsonFetchOptions,
): FetchFunction {
	const underlyingFetch = baseFetch ?? globalThis.fetch;
	const expectedCompressed = fetchOptions?.verifiedCompressedBody
		? copyBodyBytes(fetchOptions.verifiedCompressedBody)
		: undefined;

	return async (input, init) => {
		let url: string;
		let outboundBody: string | Uint8Array<ArrayBuffer>;
		let nextInit: RequestInit;

		if (input instanceof Request) {
			url = input.url;
			const rawBody = init?.body !== undefined ? init.body : await input.clone().arrayBuffer();
			outboundBody = verifyAndFreezeOutboundBody(rawBody, pinned, expectedCompressed);
			nextInit = {
				method: init?.method ?? input.method,
				headers: init?.headers ?? input.headers,
				signal: init?.signal ?? input.signal,
				body: outboundBody,
				redirect: "error",
			};
		} else {
			url = typeof input === "string" ? input : input.toString();
			outboundBody = verifyAndFreezeOutboundBody(init?.body, pinned, expectedCompressed);
			nextInit = {
				...init,
				body: outboundBody,
				redirect: "error",
			};
		}

		const response = await underlyingFetch(url, nextInit);
		if (response.status >= 300 && response.status < 400) {
			throw new PinnedModelViolationError(
				"redirect_blocked",
				`Refused HTTP redirect (${response.status}) on pinned request for ${pinned.provider}/${pinned.id}`,
				{ expected: pinned, actual: String(response.status) },
			);
		}
		return response;
	};
}

function verifyAndFreezeOutboundBody(
	body: RequestInit["body"],
	pinned: PinnedPhysicalModel,
	expectedCompressed: Uint8Array<ArrayBuffer> | undefined,
): string | Uint8Array<ArrayBuffer> {
	if (typeof body === "string") {
		verifySerializedJsonBodyModel(body, pinned);
		return body;
	}
	if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
		const frozenBytes = copyBodyBytes(body);
		if (expectedCompressed && bytesEqual(frozenBytes, expectedCompressed)) {
			return frozenBytes;
		}
		let decoded: string;
		try {
			decoded = decodeUtf8(frozenBytes);
		} catch {
			throw new PinnedModelViolationError(
				"payload_model_rewrite",
				`Refused pinned request for ${pinned.provider}/${pinned.id}: outbound binary body was not valid UTF-8 JSON`,
				{ expected: pinned },
			);
		}
		verifySerializedJsonBodyModel(decoded, pinned);
		return frozenBytes;
	}
	throw new PinnedModelViolationError(
		"payload_model_rewrite",
		`Refused pinned request for ${pinned.provider}/${pinned.id}: unsupported outbound request body type`,
		{ expected: pinned },
	);
}

/** Normalize a Google Generative AI (mldev) model id the same way `@google/genai`'s `tModel()` does. */
export function normalizeGoogleGenerativeAIModelPath(modelId: string): string {
	if (!modelId || modelId.includes("..") || modelId.includes("?") || modelId.includes("&")) {
		throw new PinnedModelViolationError("invalid_pin", `Invalid pinned Google Generative AI model id: "${modelId}"`);
	}
	if (modelId.startsWith("models/") || modelId.startsWith("tunedModels/")) {
		return modelId;
	}
	return `models/${modelId}`;
}

/**
 * Verify a Google Generative AI outbound HTTP request URL and serialized body at the send boundary.
 */
export function verifyGoogleGenerativeAIOutboundRequest(
	url: string,
	body: unknown,
	expectedOrigin: string,
	expectedPathname: string,
	pinned: PinnedPhysicalModel,
): void {
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url);
	} catch {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			`Refused pinned Google Generative AI request: invalid outbound URL "${url}"`,
			{ expected: pinned, actual: url },
		);
	}
	if (parsedUrl.origin !== expectedOrigin || parsedUrl.pathname !== expectedPathname) {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			`Refused pinned Google Generative AI request: outbound target "${parsedUrl.origin}${parsedUrl.pathname}" does not match pinned target "${expectedOrigin}${expectedPathname}"`,
			{ expected: pinned, actual: `${parsedUrl.origin}${parsedUrl.pathname}` },
		);
	}
	if (typeof body !== "string") {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			"Refused pinned Google Generative AI request: outbound body must be a JSON string",
			{ expected: pinned, actual: typeof body },
		);
	}
	let parsedBody: unknown;
	try {
		parsedBody = JSON.parse(body);
	} catch {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			"Refused pinned Google Generative AI request: outbound body was not valid JSON",
			{ expected: pinned },
		);
	}
	if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
		throw new PinnedModelViolationError(
			"payload_model_rewrite",
			"Refused pinned Google Generative AI request: outbound body must be a JSON object",
			{ expected: pinned },
		);
	}
	const record = parsedBody as Record<string, unknown>;
	if (Object.hasOwn(record, "model")) {
		const normalizedExpected = normalizeGoogleGenerativeAIModelPath(pinned.id);
		if (record.model !== pinned.id && record.model !== normalizedExpected) {
			throw new PinnedModelViolationError(
				"payload_model_rewrite",
				`Refused pinned Google Generative AI request: outbound body model "${String(record.model)}" does not match pinned model "${pinned.id}"`,
				{ expected: pinned, actual: String(record.model) },
			);
		}
	}
}
