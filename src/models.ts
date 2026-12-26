import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseModelRef } from "./config.ts";
import type { EmbeddingAuth } from "./embed.ts";
import type { MemoryConfig } from "./types.ts";

export function resolveToolModel(ctx: ExtensionContext, config: MemoryConfig) {
	if (!config.toolModel) return null;
	const parsed = parseModelRef(config.toolModel);
	if (!parsed) return null;
	return ctx.modelRegistry.find(parsed.provider, parsed.modelId) ?? null;
}

export async function resolveEmbeddingAuth(ctx: ExtensionContext, config: MemoryConfig): Promise<EmbeddingAuth> {
	const auth = await ctx.modelRegistry.getProviderAuth(config.embedding.provider);
	const headers: Record<string, string> = {};
	if (auth?.auth.headers) {
		for (const [key, value] of Object.entries(auth.auth.headers)) {
			if (typeof value === "string") headers[key] = value;
		}
	}
	return {
		apiKey: auth?.auth.apiKey,
		baseUrl: config.embedding.baseUrl || auth?.auth.baseUrl,
		headers,
	};
}

export function describeModels(config: MemoryConfig): { toolModel: string; embedding: string } {
	return {
		toolModel: config.toolModel ?? "(unset)",
		embedding: `${config.embedding.provider}/${config.embedding.model}`,
	};
}
