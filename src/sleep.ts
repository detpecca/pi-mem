import { memoryTemporalContext, requiresTemporalMediation } from "./chronology.ts";
import { LAYER3_MERGE_SYSTEM_PROMPT } from "./prompts.ts";
import {
	buildSynthesisMetadata,
	cosineSimilarity,
	dailyTimePassed,
	localDateKey,
	nearDuplicates,
	parseMergeResponse,
	pickRepresentative,
	shouldBackOff,
	splitCluster,
} from "./sleep-helpers.ts";
import type { MemoryStore } from "./store.ts";
import type { Completer, Embedder, Memory, MemoryConfig, MemorySleepRun, SleepConfig } from "./types.ts";

const BACKOFF_THRESHOLD = 3;
const MAX_CLUSTER_SIZE = 50;

export class MemorySleep {
	private running = false;
	private readonly store: MemoryStore;
	private readonly getConfig: () => MemoryConfig;
	private readonly getComplete: () => Completer | null;
	private readonly getEmbed: () => { embed: Embedder; model: string } | null;

	constructor(
		store: MemoryStore,
		getConfig: () => MemoryConfig,
		getComplete: () => Completer | null,
		getEmbed: () => { embed: Embedder; model: string } | null,
	) {
		this.store = store;
		this.getConfig = getConfig;
		this.getComplete = getComplete;
		this.getEmbed = getEmbed;
	}

	isRunning(): boolean {
		return this.running;
	}

	shouldRunScheduled(now = new Date()): boolean {
		const config = this.getConfig();
		if (!config.enabled || !config.sleep.enabled || this.running) return false;
		if (!dailyTimePassed(now, config.sleep.dailyTime)) return false;
		const today = localDateKey(now);
		if (this.store.successfulSleepToday(today)) return false;
		if (shouldBackOff(this.store.recentSleepRuns(10), today, BACKOFF_THRESHOLD)) return false;
		return true;
	}

	async run(trigger: "manual" | "scheduled"): Promise<MemorySleepRun> {
		if (this.running) throw new Error("Memory sleep is already running");
		this.running = true;
		const run: MemorySleepRun = {
			id: crypto.randomUUID(),
			startedAt: new Date().toISOString(),
			endedAt: null,
			status: "running",
			trigger,
			examined: 0,
			archivedExact: 0,
			archivedExpired: 0,
			archivedOrphan: 0,
			archivedSimilarity: 0,
			archivedLlm: 0,
			inputTokens: 0,
			outputTokens: 0,
			error: null,
		};
		this.store.insertSleepRun(run);
		try {
			const config = this.getConfig().sleep;
			run.archivedExact = this.runExact(run.id);
			run.archivedExpired = this.runExpired(run.id, config);
			const similarity = await this.runSimilarity(run.id, config);
			run.examined = similarity.examined;
			run.archivedSimilarity = similarity.archivedSimilarity;
			run.archivedLlm = similarity.archivedLlm;
			this.store.purgeArchive(config.archiveRetentionDays);
			this.store.purgeHistory();
			run.status = "completed";
		} catch (error) {
			run.status = "failed";
			run.error = error instanceof Error ? error.message : String(error);
		} finally {
			run.endedAt = new Date().toISOString();
			try {
				this.store.updateSleepRun(run);
			} catch {
				/* store may already be closed during shutdown */
			}
			this.running = false;
		}
		return run;
	}

	private runExact(runId: string): number {
		let archived = 0;
		for (const group of this.store.findExactDuplicateGroups()) {
			archived += this.store.archiveMemories(
				group.duplicates.map((memory) => memory.id),
				"exact_dup",
				runId,
				group.survivor.id,
			);
		}
		return archived;
	}

	private runExpired(runId: string, config: SleepConfig): number {
		const expired = this.store.findExpiredTemporary(config.temporaryTtlDays);
		return this.store.archiveMemories(
			expired.map((memory) => memory.id),
			"expired",
			runId,
		);
	}

	private async runSimilarity(
		runId: string,
		config: SleepConfig,
	): Promise<{ examined: number; archivedSimilarity: number; archivedLlm: number }> {
		const embeddings = this.store.allEmbeddings().filter((row) => row.embedding.length >= 2);
		if (embeddings.length < 2) return { examined: embeddings.length, archivedSimilarity: 0, archivedLlm: 0 };
		const memories = new Map(this.store.allMemories().map((memory) => [memory.id, memory]));
		const pairs: Array<{ a: string; b: string; sim: number }> = [];
		let compared = 0;
		for (let i = 0; i < embeddings.length; i++) {
			for (let j = i + 1; j < embeddings.length; j++) {
				if (embeddings[i].model !== embeddings[j].model || embeddings[i].dims !== embeddings[j].dims) continue;
				const left = memories.get(embeddings[i].id);
				const right = memories.get(embeddings[j].id);
				if ((left?.metadata.projectPath ?? "") !== (right?.metadata.projectPath ?? "")) continue;
				const sim = cosineSimilarity(embeddings[i].embedding, embeddings[j].embedding);
				if (sim >= config.llmMergeLow) pairs.push({ a: embeddings[i].id, b: embeddings[j].id, sim });
				compared++;
				if (compared % 64 === 0) await new Promise((resolve) => setImmediate(resolve));
			}
		}
		const { groups } = splitCluster(pairs, MAX_CLUSTER_SIZE);
		let archivedSimilarity = 0;
		let archivedLlm = 0;
		for (const ids of groups) {
			const cluster = ids.map((id) => memories.get(id)).filter((memory): memory is Memory => Boolean(memory));
			if (cluster.length < 2) continue;
			const dups = new Set<string>();
			for (const pair of pairs) {
				if (pair.sim >= config.similarityMergeThreshold && ids.includes(pair.a) && ids.includes(pair.b)) {
					dups.add(`${pair.a}\n${pair.b}`).add(`${pair.b}\n${pair.a}`);
				}
			}
			const { merges, rest } = requiresTemporalMediation(cluster)
				? { merges: [], rest: cluster }
				: nearDuplicates(cluster, (a, b) => dups.has(`${a}\n${b}`));
			for (const merge of merges) {
				archivedSimilarity += this.store.archiveMemories(
					merge.losers.map((memory) => memory.id),
					"similarity_merge",
					runId,
					merge.keep.id,
				);
			}
			if (config.llmEnabled && rest.length >= 2) {
				archivedLlm += await this.runLayer3(rest, runId, config.llmBatchSize);
			}
		}
		return { examined: embeddings.length, archivedSimilarity, archivedLlm };
	}

	private async runLayer3(cluster: Memory[], runId: string, batchSize: number): Promise<number> {
		const complete = this.getComplete();
		if (!complete) return 0;
		let archived = 0;
		const sorted = [...cluster].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
		for (let i = 0; i < sorted.length; i += batchSize) {
			const batch = sorted.slice(i, i + batchSize);
			if (batch.length < 2) continue;
			archived += await this.mergeBatch(batch, runId, complete);
		}
		return archived;
	}

	private async mergeBatch(cluster: Memory[], runId: string, complete: Completer): Promise<number> {
		const memoryList = cluster.map((memory) => `- id: "${memory.id}", content: "${memory.content}" ${memoryTemporalContext(memory)}`).join("\n");
		let raw = "";
		try {
			raw = await complete(LAYER3_MERGE_SYSTEM_PROMPT, `Cluster of related memories:\n${memoryList}`);
		} catch {
			return 0;
		}
		const { deleteIds, synthesize } = parseMergeResponse(raw, cluster);
		if (deleteIds.length === 0 && synthesize.length === 0) return 0;
		const remaining = cluster.filter((memory) => !deleteIds.includes(memory.id));
		if (remaining.length === 0 && synthesize.length === 0) return 0;
		const representative = pickRepresentative(cluster);
		const embedder = this.getEmbed();
		let mergedInto: string | undefined;
		for (const item of synthesize) {
			let embedding: number[] | undefined;
			if (embedder) {
				try {
					embedding = await embedder.embed(item.content);
				} catch {
					embedding = undefined;
				}
			}
			const created = this.store.addMemory(item.content, {
				metadata: buildSynthesisMetadata(cluster, representative, item.durability),
				embedding,
				embeddingModel: embedding && embedder ? embedder.model : undefined,
			});
			mergedInto ??= created.id;
		}
		return this.store.archiveMemories(deleteIds, "llm_merge", runId, mergedInto);
	}
}

export async function rebuildEmbeddings(options: {
	store: MemoryStore;
	embed: Embedder;
	embeddingModel: string;
	onProgress?: (current: number, total: number) => void;
}): Promise<{ total: number; rebuilt: number }> {
	const memories = options.store.allMemories();
	let rebuilt = 0;
	for (let i = 0; i < memories.length; i++) {
		const vector = await options.embed(memories[i].content);
		options.store.putEmbedding(memories[i].id, vector, options.embeddingModel);
		rebuilt++;
		options.onProgress?.(i + 1, memories.length);
	}
	options.store.dropEmbeddingsExcept(options.embeddingModel);
	if (memories.length === 0) options.store.setStoredEmbeddingModel(options.embeddingModel);
	return { total: memories.length, rebuilt };
}

export async function fillMissingEmbeddings(store: MemoryStore, embed: Embedder, embeddingModel: string): Promise<number> {
	const missing = store.memoriesNeedingEmbeddings(embeddingModel);
	let filled = 0;
	for (const memory of missing) {
		try {
			const vector = await embed(memory.content);
			store.putEmbedding(memory.id, vector, embeddingModel);
			filled++;
		} catch {
			continue;
		}
	}
	if (!store.needsRebuild(embeddingModel)) store.dropEmbeddingsExcept(embeddingModel);
	return filled;
}
