import type { ProviderStreams } from "../types.ts";
import { markAuditedPinnedApi } from "../utils/pinned-dispatch.ts";
import { lazyApi } from "./lazy.ts";

export const openAICompletionsApi = (): ProviderStreams =>
	markAuditedPinnedApi(
		"openai-completions",
		lazyApi(() => import("./openai-completions.ts")),
	);
