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

	const canVector =
		Boolean(options.embed) && store.hasCompatibleEmbeddings(options.embeddingModel) && !store.hasStaleEmbeddings(options.embeddingModel);

	if (canVector && options.embed) {
		try {
			const searchQuery = config.queryRewriting ? await rewriteQuery(query, options.complete, true) : query;
			const vector = await options.embed(searchQuery);
			const vectorHits = store.searchByVector(vector, {
				limit: config.maxRetrievedMemories,
				threshold: config.similarityThreshold,
				projectPath,
				embeddingModel: options.embeddingModel,
			});
			const used = mergeHits(
				vectorHits,
				store.hasMissingEmbeddings(options.embeddingModel)
					? store.searchByWords(query, { limit: config.maxRetrievedMemories, projectPath, touch: false })
					: [],
				config.maxRetrievedMemories,
			);
			if (used.length > 0) {
				return { context: formatMemoriesForContext(used, projectPath), used, mode: "vector" };
			}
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

function mergeHits(primary: MemoryWithScore[], extra: MemoryWithScore[], limit: number): MemoryWithScore[] {
	const seen = new Set(primary.map((memory) => memory.id));
	const reserved = extra.filter((memory) => !seen.has(memory.id));
	const room = Math.max(0, limit - reserved.length);
	const merged = [...primary.slice(0, room)];
	for (const memory of reserved) {
		if (merged.length >= limit) break;
		merged.push(memory);
	}
	return merged;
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
	if (options.embed && options.store.hasCompatibleEmbeddings(options.embeddingModel) && !options.store.hasStaleEmbeddings(options.embeddingModel)) {
		try {
			const vector = await options.embed(options.query);
			const hits = options.store.searchByVector(vector, {
				limit,
				threshold: 0,
				projectPath: options.projectPath,
				embeddingModel: options.embeddingModel,
			});
			if (hits.length > 0) {
				if (!options.store.hasMissingEmbeddings(options.embeddingModel)) return hits;
				return mergeHits(
					hits,
					options.store.searchByWords(options.query, { limit, projectPath: options.projectPath, touch: false }),
					limit,
				);
			}
		} catch {
			/* fall through */
		}
	}
	return options.store.searchByWords(options.query, { limit, projectPath: options.projectPath });
}
