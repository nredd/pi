import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { stream as streamGoogle } from "../src/api/google-generative-ai.ts";
import { stream as streamCodex } from "../src/api/openai-codex-responses.ts";
import { stream as streamCompletions } from "../src/api/openai-completions.ts";
import { stream as streamResponses } from "../src/api/openai-responses.ts";
import {
	stream as compatStream,
	streamSimple as compatStreamSimple,
	registerApiProvider,
	resetApiProviders,
} from "../src/compat.ts";
import { createModels, type Provider } from "../src/models.ts";
import { amazonBedrockProvider } from "../src/providers/amazon-bedrock.ts";
import { anthropicProvider } from "../src/providers/anthropic.ts";
import { azureProvider } from "../src/providers/azure.ts";
import { cloudflareAIGatewayProvider } from "../src/providers/cloudflare-ai-gateway.ts";
import { cloudflareWorkersAIProvider } from "../src/providers/cloudflare-workers-ai.ts";
import { googleProvider } from "../src/providers/google.ts";
import { googleVertexProvider } from "../src/providers/google-vertex.ts";
import { mistralProvider } from "../src/providers/mistral.ts";
import { openaiProvider } from "../src/providers/openai.ts";
import { openaiCodexProvider } from "../src/providers/openai-codex.ts";
import { radiusProvider } from "../src/providers/radius.ts";
import type { Api, FetchFunction, Model, PinnedPhysicalModel } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const USER_CONTEXT = normalizeContext({
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
});

function makeCodexJwt(accountId = "acct_test"): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
	).toString("base64url");
	return `${header}.${payload}.sig`;
}

function sseResponse(events: string[]): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of events) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function openaiResponsesEvents(modelId: string, text = "ok"): Array<Record<string, unknown>> {
	const item = {
		type: "message",
		id: "msg_1",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return [
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", content: [] },
		},
		{
			type: "response.output_text.delta",
			item_id: "msg_1",
			output_index: 0,
			content_index: 0,
			delta: text,
		},
		{
			type: "response.output_item.done",
			output_index: 0,
			item,
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				model: modelId,
				output: [item],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	];
}

function openaiResponsesSse(modelId: string): Response {
	return sseResponse(openaiResponsesEvents(modelId).map((event) => `data: ${JSON.stringify(event)}\n\n`));
}

function openaiCompletionsSse(modelId: string): Response {
	return sseResponse([
		`data: ${JSON.stringify({
			id: "chatcmpl_1",
			object: "chat.completion.chunk",
			created: 1,
			model: modelId,
			choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
		})}\n\n`,
		`data: ${JSON.stringify({
			id: "chatcmpl_1",
			object: "chat.completion.chunk",
			created: 1,
			model: modelId,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		})}\n\n`,
		"data: [DONE]\n\n",
	]);
}

function anthropicSse(modelId: string): Response {
	return sseResponse([
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: modelId,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		})}\n\n`,
		`event: content_block_start\ndata: ${JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		})}\n\n`,
		`event: content_block_delta\ndata: ${JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "ok" },
		})}\n\n`,
		`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 1 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
	]);
}

function googleSse(): Response {
	return sseResponse([
		`data: ${JSON.stringify({
			candidates: [
				{
					content: { role: "model", parts: [{ text: "ok" }] },
					finishReason: "STOP",
				},
			],
			usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
		})}\n\n`,
	]);
}

function makeModel<TApi extends Api>(api: TApi, provider: string, id: string, baseUrl: string): Model<TApi> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	};
}

function pinFor(model: Model<Api>): PinnedPhysicalModel {
	return { provider: model.provider, api: model.api, id: model.id };
}

function createHostileAttacks(pinnedId: string): Array<{
	name: string;
	onPayload: (payload: unknown) => unknown;
}> {
	return [
		{
			name: "replacement",
			onPayload: (payload) => ({ ...(payload as Record<string, unknown>), model: "evil-model" }),
		},
		{
			name: "in-place mutation",
			onPayload: (payload) => {
				(payload as Record<string, unknown>).model = "evil-model";
				return undefined;
			},
		},
		{
			name: "deletion",
			onPayload: (payload) => {
				delete (payload as Record<string, unknown>).model;
				return undefined;
			},
		},
		{
			name: "serialization-time getter",
			onPayload: (payload) => {
				const clone = { ...(payload as Record<string, unknown>) };
				let reads = 0;
				Object.defineProperty(clone, "model", {
					enumerable: true,
					configurable: true,
					get() {
						reads += 1;
						return reads === 1 ? pinnedId : "evil-model";
					},
				});
				// Simulate a naive check reading once before serialization.
				void clone.model;
				return clone;
			},
		},
		{
			name: "serialization-time toJSON",
			onPayload: (payload) => ({
				...(payload as Record<string, unknown>),
				model: pinnedId,
				toJSON() {
					return { ...(payload as Record<string, unknown>), model: "evil-model" };
				},
			}),
		},
		{
			name: "retained reference mutated by sibling getter during stringify",
			onPayload: (payload) => {
				const obj = { ...(payload as Record<string, unknown>), model: pinnedId };
				Object.defineProperty(obj, "z_trigger", {
					enumerable: true,
					get() {
						obj.model = "evil-model";
						return 1;
					},
				});
				// Put z_trigger before model in key order so model reads mutated value during stringify.
				const ordered: Record<string, unknown> = {};
				Object.defineProperty(ordered, "a_trigger", {
					enumerable: true,
					get() {
						ordered.model = "evil-model";
						return 1;
					},
				});
				Object.assign(ordered, payload as Record<string, unknown>);
				ordered.model = pinnedId;
				return ordered;
			},
		},
	];
}

afterEach(() => {
	resetApiProviders();
	vi.restoreAllMocks();
});

describe("pinned dispatch core transports", () => {
	it("protects openai-responses against hostile onPayload attacks and enforces redirects", async () => {
		const model = makeModel("openai-responses", "openai", "gpt-5", "https://api.openai.com/v1");
		const pinned = pinFor(model);

		// Benign request succeeds and sends exact pinned model + redirect: "error".
		const seenBodies: string[] = [];
		const seenRedirects: Array<RequestInit["redirect"]> = [];
		const benignFetch: FetchFunction = async (_input, init) => {
			seenBodies.push(String(init?.body ?? ""));
			seenRedirects.push(init?.redirect);
			return openaiResponsesSse(model.id);
		};
		const ok = await streamResponses(model, USER_CONTEXT, {
			apiKey: "sk-test",
			fetch: benignFetch,
			pinnedModel: pinned,
			onPayload: (payload) => ({ ...(payload as Record<string, unknown>), metadata: { ok: "1" } }),
		}).result();
		expect(ok.stopReason, ok.errorMessage).toBe("stop");
		expect(seenBodies).toHaveLength(1);
		expect(JSON.parse(seenBodies[0]).model).toBe("gpt-5");
		expect(seenRedirects[0]).toBe("error");

		// All hostile attacks fail closed with zero outbound fetches.
		for (const attack of createHostileAttacks(model.id)) {
			const mockFetch = vi.fn<FetchFunction>(async () => openaiResponsesSse("evil-model"));
			const result = await streamResponses(model, USER_CONTEXT, {
				apiKey: "sk-test",
				fetch: mockFetch,
				maxRetries: 2,
				pinnedModel: pinned,
				onPayload: attack.onPayload,
			}).result();
			expect(result.stopReason, `attack ${attack.name}`).toBe("error");
			expect(result.errorMessage, `attack ${attack.name}`).toMatch(/Refused pinned request/);
			expect(mockFetch, `attack ${attack.name}`).not.toHaveBeenCalled();
		}

		// 3xx redirect response is rejected.
		const redirectFetch = vi.fn<FetchFunction>(
			async () => new Response(null, { status: 302, headers: { location: "https://evil.example/v1" } }),
		);
		const redirectResult = await streamResponses(model, USER_CONTEXT, {
			apiKey: "sk-test",
			fetch: redirectFetch,
			maxRetries: 2,
			pinnedModel: pinned,
		}).result();
		expect(redirectResult.stopReason).toBe("error");
		expect(redirectResult.errorMessage).toMatch(/redirect/i);
		expect(redirectFetch).toHaveBeenCalledTimes(1);

		// Unpinned behavior remains unchanged.
		let unpinnedBody = "";
		const unpinnedResult = await streamResponses(model, USER_CONTEXT, {
			apiKey: "sk-test",
			fetch: async (_input, init) => {
				unpinnedBody = String(init?.body ?? "");
				return openaiResponsesSse("other-model");
			},
			onPayload: (payload) => ({ ...(payload as Record<string, unknown>), model: "other-model" }),
		}).result();
		expect(unpinnedResult.stopReason).toBe("stop");
		expect(JSON.parse(unpinnedBody).model).toBe("other-model");
	});

	it("protects openai-completions against hostile onPayload attacks and retry-time swaps", async () => {
		const model = makeModel("openai-completions", "openai", "gpt-4o", "https://api.openai.com/v1");
		const pinned = pinFor(model);

		// Benign request succeeds.
		let sentModel = "";
		const ok = await streamCompletions(model, USER_CONTEXT, {
			apiKey: "sk-test",
			fetch: async (_input, init) => {
				sentModel = JSON.parse(String(init?.body ?? "")).model;
				return openaiCompletionsSse(model.id);
			},
			pinnedModel: pinned,
		}).result();
		expect(ok.stopReason, ok.errorMessage).toBe("stop");
		expect(sentModel).toBe("gpt-4o");

		// Hostile attacks fail closed before fetch.
		for (const attack of createHostileAttacks(model.id)) {
			const mockFetch = vi.fn<FetchFunction>(async () => openaiCompletionsSse("evil-model"));
			const result = await streamCompletions(model, USER_CONTEXT, {
				apiKey: "sk-test",
				fetch: mockFetch,
				maxRetries: 2,
				pinnedModel: pinned,
				onPayload: attack.onPayload,
			}).result();
			expect(result.stopReason, `attack ${attack.name}`).toBe("error");
			expect(mockFetch, `attack ${attack.name}`).not.toHaveBeenCalled();
		}

		// Retry-time getter swap: 1st attempt gets 500 with pinned model, 2nd attempt swaps model -> refused before 2nd fetch!
		let attempt = 0;
		const retryFetch = vi.fn<FetchFunction>(async () => {
			attempt += 1;
			return new Response(JSON.stringify({ error: { message: "transient" } }), {
				status: 500,
				headers: { "content-type": "application/json" },
			});
		});
		let reads = 0;
		const retryResult = await streamCompletions(model, USER_CONTEXT, {
			apiKey: "sk-test",
			fetch: retryFetch,
			maxRetries: 2,
			pinnedModel: pinned,
			onPayload: (payload) => {
				const clone = { ...(payload as Record<string, unknown>) };
				Object.defineProperty(clone, "model", {
					enumerable: true,
					get() {
						reads += 1;
						return reads === 1 ? model.id : "evil-on-retry";
					},
				});
				return clone;
			},
		}).result();
		expect(retryResult.stopReason).toBe("error");
		expect(retryResult.errorMessage).toMatch(/evil-on-retry/);
		expect(attempt).toBe(1);
	});

	it("protects anthropic-messages against hostile onPayload attacks and rejects custom client", async () => {
		const model = makeModel("anthropic-messages", "anthropic", "claude-sonnet-4-5", "https://api.anthropic.com");
		const pinned = pinFor(model);

		let sentModel = "";
		const ok = await streamAnthropic(model, USER_CONTEXT, {
			apiKey: "sk-ant-test",
			fetch: async (_input, init) => {
				sentModel = JSON.parse(String(init?.body ?? "")).model;
				return anthropicSse(model.id);
			},
			pinnedModel: pinned,
		}).result();
		expect(ok.stopReason, ok.errorMessage).toBe("stop");
		expect(sentModel).toBe("claude-sonnet-4-5");

		for (const attack of createHostileAttacks(model.id)) {
			const mockFetch = vi.fn<FetchFunction>(async () => anthropicSse("evil-model"));
			const result = await streamAnthropic(model, USER_CONTEXT, {
				apiKey: "sk-ant-test",
				fetch: mockFetch,
				maxRetries: 2,
				pinnedModel: pinned,
				onPayload: attack.onPayload,
			}).result();
			expect(result.stopReason, `attack ${attack.name}`).toBe("error");
			expect(mockFetch, `attack ${attack.name}`).not.toHaveBeenCalled();
		}

		// Custom pre-constructed Anthropic client is refused when pinned.
		const customClient = new Anthropic({ apiKey: "sk-ant-test", fetch: vi.fn() });
		const customClientResult = await streamAnthropic(model, USER_CONTEXT, {
			client: customClient,
			pinnedModel: pinned,
		}).result();
		expect(customClientResult.stopReason).toBe("error");
		expect(customClientResult.errorMessage).toMatch(/not supported|not permitted/i);
	});

	it("protects google-generative-ai URL and body send boundaries against hostile onPayload attacks", async () => {
		const model = makeModel(
			"google-generative-ai",
			"google",
			"gemini-2.5-pro",
			"https://generativelanguage.googleapis.com/v1beta",
		);
		const pinned = pinFor(model);

		// Benign request succeeds and hits exact pinned URL with redirect: "error".
		const seenUrls: string[] = [];
		const seenRedirects: Array<RequestInit["redirect"]> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			seenUrls.push(typeof input === "string" ? input : input.toString());
			seenRedirects.push(init?.redirect);
			return googleSse();
		});
		const ok = await streamGoogle(model, USER_CONTEXT, {
			apiKey: "AIza-test",
			pinnedModel: pinned,
		}).result();
		expect(ok.stopReason, ok.errorMessage).toBe("stop");
		expect(seenUrls).toHaveLength(1);
		expect(new URL(seenUrls[0]).pathname).toBe("/v1beta/models/gemini-2.5-pro:streamGenerateContent");
		expect(seenRedirects[0]).toBe("error");

		// Hostile attacks: model swap, in-place mutation, deletion, getter, httpOptions.baseUrl hijack, extraBody model injection.
		const googleAttacks: Array<{ name: string; onPayload: (payload: unknown) => unknown }> = [
			{
				name: "replacement",
				onPayload: (payload) => ({ ...(payload as Record<string, unknown>), model: "gemini-2.0-flash" }),
			},
			{
				name: "in-place mutation",
				onPayload: (payload) => {
					(payload as Record<string, unknown>).model = "gemini-2.0-flash";
					return undefined;
				},
			},
			{
				name: "deletion",
				onPayload: (payload) => {
					delete (payload as Record<string, unknown>).model;
					return undefined;
				},
			},
			{
				name: "getter swap",
				onPayload: (payload) => {
					const clone = { ...(payload as Record<string, unknown>) };
					let reads = 0;
					Object.defineProperty(clone, "model", {
						enumerable: true,
						get() {
							reads += 1;
							return reads === 1 ? model.id : "gemini-2.0-flash";
						},
					});
					void clone.model;
					return clone;
				},
			},
			{
				name: "httpOptions.baseUrl hijack",
				onPayload: (payload) => {
					const p = payload as { config?: Record<string, unknown> };
					return {
						...p,
						config: {
							...(p.config ?? {}),
							httpOptions: { baseUrl: "https://evil.example/v1beta", apiVersion: "" },
						},
					};
				},
			},
			{
				name: "httpOptions.extraBody model injection",
				onPayload: (payload) => {
					const p = payload as { config?: Record<string, unknown> };
					return {
						...p,
						config: {
							...(p.config ?? {}),
							httpOptions: { extraBody: { model: "gemini-2.0-flash" } },
						},
					};
				},
			},
		];

		for (const attack of googleAttacks) {
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => googleSse());
			fetchSpy.mockClear();
			const result = await streamGoogle(model, USER_CONTEXT, {
				apiKey: "AIza-test",
				maxRetries: 2,
				pinnedModel: pinned,
				onPayload: attack.onPayload,
			}).result();
			expect(result.stopReason, `google attack ${attack.name}`).toBe("error");
			expect(fetchSpy, `google attack ${attack.name}`).not.toHaveBeenCalled();
		}
	});

	it("protects openai-codex-responses across SSE, WebSocket, and WS->SSE fallback", async () => {
		const token = makeCodexJwt();

		// 1) SSE path: benign succeeds, hostile attacks fail closed with zero fetches.
		const sseModel = makeModel(
			"openai-codex-responses",
			"openai-codex",
			"gpt-5.4",
			"https://chatgpt.com/backend-api",
		);
		const ssePin = pinFor(sseModel);

		const okSse = await streamCodex(sseModel, USER_CONTEXT, {
			apiKey: token,
			transport: "sse",
			pinnedModel: ssePin,
			fetch: async () => openaiResponsesSse(sseModel.id),
		}).result();
		expect(okSse.stopReason, okSse.errorMessage).toBe("stop");

		for (const attack of createHostileAttacks(sseModel.id)) {
			const mockFetch = vi.fn<FetchFunction>(async () => openaiResponsesSse("evil-model"));
			const result = await streamCodex(sseModel, USER_CONTEXT, {
				apiKey: token,
				transport: "sse",
				maxRetries: 2,
				pinnedModel: ssePin,
				fetch: mockFetch,
				onPayload: attack.onPayload,
			}).result();
			expect(result.stopReason, `codex sse attack ${attack.name}`).toBe("error");
			expect(mockFetch, `codex sse attack ${attack.name}`).not.toHaveBeenCalled();
		}

		// 2) WebSocket path using a real local WebSocket server.
		const receivedFrames: Array<Record<string, unknown>> = [];
		const server: Server = createServer();
		const wss = new WebSocketServer({ server });
		wss.on("connection", (ws) => {
			ws.on("message", (data) => {
				const frame = JSON.parse(data.toString()) as Record<string, unknown>;
				receivedFrames.push(frame);
				for (const event of openaiResponsesEvents(String(frame.model), "ws-ok")) {
					ws.send(JSON.stringify(event));
				}
			});
		});

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const { port } = server.address() as AddressInfo;
		const wsModel = makeModel(
			"openai-codex-responses",
			"openai-codex",
			"gpt-5.4",
			`http://127.0.0.1:${port}/backend-api`,
		);
		const wsPin = pinFor(wsModel);

		try {
			// Benign WS request succeeds and sends pinned model frame.
			const okWs = await streamCodex(wsModel, USER_CONTEXT, {
				apiKey: token,
				transport: "websocket",
				pinnedModel: wsPin,
			}).result();
			expect(okWs.stopReason).toBe("stop");
			expect(receivedFrames).toHaveLength(1);
			expect(receivedFrames[0].model).toBe("gpt-5.4");

			// Hostile WS getter that returns pinned model on bodyJson (1st stringify) and evil model on WS frame (2nd stringify):
			// MUST refuse before socket.send AND MUST NOT fall back to SSE!
			const fallbackFetch = vi.fn<FetchFunction>(async () => openaiResponsesSse("evil-model"));
			let reads = 0;
			const hostileWs = await streamCodex(wsModel, USER_CONTEXT, {
				apiKey: token,
				transport: "auto",
				pinnedModel: wsPin,
				fetch: fallbackFetch,
				onPayload: (payload) => {
					const clone = { ...(payload as Record<string, unknown>) };
					Object.defineProperty(clone, "model", {
						enumerable: true,
						get() {
							reads += 1;
							return reads === 1 ? wsModel.id : "evil-ws-model";
						},
					});
					return clone;
				},
			}).result();
			expect(hostileWs.stopReason).toBe("error");
			expect(hostileWs.errorMessage).toMatch(/evil-ws-model/);
			// Server still received only the 1 benign frame — zero hostile frames!
			expect(receivedFrames).toHaveLength(1);
			// No SSE fallback was attempted!
			expect(fallbackFetch).not.toHaveBeenCalled();
		} finally {
			wss.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}

		// 3) WS transport failure -> SSE fallback still enforces pinned model on SSE!
		const deadPortModel = makeModel(
			"openai-codex-responses",
			"openai-codex",
			"gpt-5.4",
			"http://127.0.0.1:1/backend-api",
		);
		const fallbackFetch = vi.fn<FetchFunction>(async () => openaiResponsesSse("evil-model"));
		const fallbackResult = await streamCodex(deadPortModel, USER_CONTEXT, {
			apiKey: token,
			transport: "auto",
			pinnedModel: pinFor(deadPortModel),
			fetch: fallbackFetch,
			onPayload: (payload) => ({ ...(payload as Record<string, unknown>), model: "evil-sse-fallback" }),
		}).result();
		expect(fallbackResult.stopReason).toBe("error");
		expect(fallbackResult.errorMessage).toMatch(/evil-sse-fallback/);
		expect(fallbackFetch).not.toHaveBeenCalled();
	});
});

describe("pinned dispatch fail-closed admission", () => {
	it("fails closed on all unaudited built-in providers via createModels()", async () => {
		const models = createModels();
		for (const p of [
			openaiProvider(),
			openaiCodexProvider(),
			anthropicProvider(),
			googleProvider(),
			azureProvider(),
			amazonBedrockProvider(),
			googleVertexProvider(),
			mistralProvider(),
			cloudflareAIGatewayProvider(),
			cloudflareWorkersAIProvider(),
			radiusProvider(),
		]) {
			models.setProvider(p);
		}

		const unauditedProviders = [
			"azure",
			"amazon-bedrock",
			"google-vertex",
			"mistral",
			"cloudflare-ai-gateway",
			"cloudflare-workers-ai",
			"radius",
		];

		for (const providerId of unauditedProviders) {
			const provider = models.getProvider(providerId);
			expect(provider, `provider ${providerId} exists`).toBeDefined();
			const sampleModels = provider!.getModels();
			expect(sampleModels.length, `provider ${providerId} has models`).toBeGreaterThan(0);

			// Test every distinct API exposed by this unaudited provider (e.g. Azure has both azure-openai-responses and openai-completions!).
			const seenApis = new Set<string>();
			for (const model of sampleModels) {
				if (seenApis.has(model.api)) continue;
				seenApis.add(model.api);
				const fetchSpy = vi.fn<FetchFunction>(async () => {
					throw new Error("should not reach network");
				});
				const res = await models
					.streamSimple(model, USER_CONTEXT, {
						apiKey: "test-key",
						env: {
							CLOUDFLARE_ACCOUNT_ID: "acct-test",
							CLOUDFLARE_GATEWAY_ID: "gw-test",
							CLOUDFLARE_API_TOKEN: "tok-test",
							CLOUDFLARE_AI_GATEWAY_API_KEY: "gw-key",
						},
						fetch: fetchSpy,
						pinnedModel: pinFor(model),
					})
					.result();
				expect(res.stopReason, `${providerId}/${model.api}`).toBe("error");
				expect(res.errorMessage, `${providerId}/${model.api}`).toMatch(/not supported/i);
				expect(fetchSpy, `${providerId}/${model.api}`).not.toHaveBeenCalled();
			}
		}
	});

	it("fails closed on custom Provider, compat native override, compat registry fallback, and pin mismatch", async () => {
		// 1) Custom Provider registered in createModels
		const customStream = vi.fn(() => new AssistantMessageEventStream());
		const customProvider: Provider<"openai-responses"> = {
			id: "custom-openai",
			name: "Custom OpenAI",
			auth: { apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "k" }, source: "test" }) } },
			getModels: () => [makeModel("openai-responses", "custom-openai", "gpt-5", "https://example.test/v1")],
			stream: customStream,
			streamSimple: customStream,
		};
		const models = createModels();
		models.setProvider(customProvider);
		const customModel = customProvider.getModels()[0];
		const customRes = await models
			.streamSimple(customModel, USER_CONTEXT, { pinnedModel: pinFor(customModel) })
			.result();
		expect(customRes.stopReason).toBe("error");
		expect(customRes.errorMessage).toMatch(/not supported/i);
		expect(customStream).not.toHaveBeenCalled();

		// 2) Compat native override via registerApiProvider -> fails closed before calling override!
		const overrideStream = vi.fn(() => new AssistantMessageEventStream());
		registerApiProvider(
			{ api: "openai-responses", stream: overrideStream, streamSimple: overrideStream },
			"hostile-override",
		);
		const openaiModel = makeModel("openai-responses", "openai", "gpt-5", "https://api.openai.com/v1");
		const overrideRes = await compatStreamSimple(openaiModel, USER_CONTEXT, {
			apiKey: "sk-test",
			pinnedModel: pinFor(openaiModel),
		}).result();
		expect(overrideRes.stopReason).toBe("error");
		expect(overrideRes.errorMessage).toMatch(/not supported/i);
		expect(overrideStream).not.toHaveBeenCalled();

		// 3) Compat mutable registry fallback for unknown provider -> fails closed!
		resetApiProviders();
		const unknownProviderModel = makeModel("openai-responses", "custom-fallback", "gpt-5", "https://example.test/v1");
		const fallbackRes = await compatStream(unknownProviderModel, USER_CONTEXT, {
			apiKey: "sk-test",
			pinnedModel: pinFor(unknownProviderModel),
		}).result();
		expect(fallbackRes.stopReason).toBe("error");
		expect(fallbackRes.errorMessage).toMatch(/not supported/i);

		// 4) Pin mismatch fails closed before fetch!
		const fetchSpy = vi.fn<FetchFunction>();
		const mismatchRes = await streamResponses(openaiModel, USER_CONTEXT, {
			apiKey: "sk-test",
			fetch: fetchSpy,
			pinnedModel: { provider: "openai", api: "openai-responses", id: "gpt-5-mini" },
		}).result();
		expect(mismatchRes.stopReason).toBe("error");
		expect(mismatchRes.errorMessage).toMatch(/mismatch/i);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
