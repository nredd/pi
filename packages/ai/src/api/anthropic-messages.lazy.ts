import type { ProviderStreams } from "../types.ts";
import { markAuditedPinnedApi } from "../utils/pinned-dispatch.ts";
import { lazyApi } from "./lazy.ts";

export const anthropicMessagesApi = (): ProviderStreams =>
	markAuditedPinnedApi(
		"anthropic-messages",
		lazyApi(() => import("./anthropic-messages.ts")),
	);
