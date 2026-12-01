import type { ProviderStreams } from "../types.ts";
import { markAuditedPinnedApi } from "../utils/pinned-dispatch.ts";
import { lazyApi } from "./lazy.ts";

export const openAIResponsesApi = (): ProviderStreams =>
	markAuditedPinnedApi(
		"openai-responses",
		lazyApi(() => import("./openai-responses.ts")),
	);
