import { QUERY_REWRITE_INSTRUCTIONS, formatMemoriesForContext } from "./prompts.ts";
import type { MemoryStore } from "./store.ts";
import type { Completer, Embedder, MemoryConfig, MemoryWithScore } from "./types.ts";

export const REWRITE_BUDGET_MS = 1500;

export interface RetrievalResult {
	context: string;
	used: MemoryWithScore[];
	mode: "vector" | "words" | "none";
}

export async function rewriteQuery(query: string, complete: Completer | null, enabled: boolean): Promise<string> {
	if (!enabled || !complete) return query;
	try {
		const rewritten = await complete(QUERY_REWRITE_INSTRUCTIONS, query, { timeoutMs: REWRITE_BUDGET_MS });
		return rewritten.trim() || query;
	} catch {
		return query;
	}
}

export async function retrieveMemories(options: {
	store: MemoryStore;
	config: MemoryConfig;
	query: string;
	projectPath?: string;
	complete: Completer | null;
	embed: Embedder | null;
	embeddingModel: string;
}): Promise<RetrievalResult> {
	const { store, config, query, projectPath } = options;
	if (!config.enabled || !config.autoRetrieve || !query.trim()) {
		return { context: "", used: [], mode: "none" };
	}
	if (store.countMemories() === 0) return { context: "", used: [], mode: "none" };

	const storedModel = store.getStoredEmbeddingModel();
	const canVector =
		Boolean(options.embed) && store.hasSearchableMemories() && (!storedModel || storedModel === options.embeddingModel);

	if (canVector && options.embed) {
		try {
			const searchQuery =
				store.hasSearchableMemories() && config.queryRewriting
					? await rewriteQuery(query, options.complete, true)
					: query;
			const vector = await options.embed(searchQuery);
			const used = store.searchByVector(vector, {
				limit: config.maxRetrievedMemories,
				threshold: config.similarityThreshold,
				projectPath,
			});
			if (used.length > 0) {
				return { context: formatMemoriesForContext(used, projectPath), used, mode: "vector" };
			}
			return { context: "", used: [], mode: "vector" };
		} catch {
			/* fall through to words */
		}
	}

	const used = store.searchByWords(query, {
		limit: config.maxRetrievedMemories,
		projectPath,
	});
	if (used.length === 0) return { context: "", used: [], mode: "words" };
	return { context: formatMemoriesForContext(used, projectPath), used, mode: "words" };
}

export async function searchMemories(options: {
	store: MemoryStore;
	config: MemoryConfig;
	query: string;
	projectPath?: string;
	embed: Embedder | null;
	embeddingModel: string;
	limit?: number;
}): Promise<MemoryWithScore[]> {
	const limit = options.limit ?? options.config.maxRetrievedMemories;
	const storedModel = options.store.getStoredEmbeddingModel();
	if (options.embed && options.store.hasSearchableMemories() && (!storedModel || storedModel === options.embeddingModel)) {
		try {
			const vector = await options.embed(options.query);
			return options.store.searchByVector(vector, {
				limit,
				threshold: 0,
				projectPath: options.projectPath,
			});
		} catch {
			/* fall through */
		}
	}
	return options.store.searchByWords(options.query, { limit, projectPath: options.projectPath });
}
