import { QUERY_REWRITE_INSTRUCTIONS, formatMemoriesForContext } from "./prompts.ts";
import { rankByWords } from "./words.ts";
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
					? missingEmbeddingHits(
							store,
							store.searchByWords(query, { limit: config.maxRetrievedMemories, projectPath, touch: false }),
							options.embeddingModel,
						)
					: [],
				config.maxRetrievedMemories,
				query,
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

function mergeHits(primary: MemoryWithScore[], extra: MemoryWithScore[], limit: number, query = ""): MemoryWithScore[] {
	if (limit === 1 && primary[0] && extra[0]) {
		const ranked = rankByWords(query, [
			{ id: primary[0].id, content: primary[0].content },
			...extra.map((memory) => ({ id: memory.id, content: memory.content })),
		]);
		const vectorWord = ranked.find((hit) => hit.id === primary[0].id)?.score ?? 0;
		const bestExtra = extra
			.map((memory) => ({ memory, score: ranked.find((hit) => hit.id === memory.id)?.score ?? 0 }))
			.sort((a, b) => b.score - a.score)[0];
		if (bestExtra && bestExtra.score > vectorWord) return [bestExtra.memory];
		return [primary[0]];
	}
	const seen = new Set<string>();
	const merged: MemoryWithScore[] = [];
	for (const memory of primary) {
		if (merged.length >= limit) break;
		merged.push(memory);
		seen.add(memory.id);
	}
	const extras = extra.filter((memory) => !seen.has(memory.id));
	let replaceAt = merged.length - 1;
	for (const memory of extras) {
		if (merged.length < limit) {
			merged.push(memory);
			seen.add(memory.id);
			continue;
		}
		if (primary.length === 0 || replaceAt < 1) break;
		seen.delete(merged[replaceAt].id);
		merged[replaceAt] = memory;
		seen.add(memory.id);
		replaceAt--;
	}
	return merged;
}

function missingEmbeddingHits(store: MemoryStore, hits: MemoryWithScore[], embeddingModel: string): MemoryWithScore[] {
	const missing = new Set(store.memoriesNeedingEmbeddings(embeddingModel).map((memory) => memory.id));
	return hits.filter((memory) => missing.has(memory.id));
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
					missingEmbeddingHits(
						options.store,
						options.store.searchByWords(options.query, { limit, projectPath: options.projectPath, touch: false }),
						options.embeddingModel,
					),
					limit,
					options.query,
				);
			}
		} catch {
			/* fall through */
		}
	}
	return options.store.searchByWords(options.query, { limit, projectPath: options.projectPath });
}
