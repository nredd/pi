import type { ProviderStreams } from "../types.ts";
import { markAuditedPinnedApi } from "../utils/pinned-dispatch.ts";
import { lazyApi } from "./lazy.ts";

export const googleGenerativeAIApi = (): ProviderStreams =>
	markAuditedPinnedApi(
		"google-generative-ai",
		lazyApi(() => import("./google-generative-ai.ts")),
	);
