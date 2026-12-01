import type { ProviderStreams } from "../types.ts";
import { markAuditedPinnedApi } from "../utils/pinned-dispatch.ts";
import { lazyApi } from "./lazy.ts";

export const openAICodexResponsesApi = (): ProviderStreams =>
	markAuditedPinnedApi(
		"openai-codex-responses",
		lazyApi(() => import("./openai-codex-responses.ts")),
	);
