import { embeddingKey, loadConfig, memoryDbPath, saveConfig } from "./config.ts";
import { embedText } from "./embed.ts";
import { addMemoryWithDedup, deleteMemoriesByQuery, extractFromConversation, type ConversationTurn } from "./extract.ts";
import { createToolCompleter } from "./llm.ts";
import { resolveEmbeddingAuth } from "./models.ts";
import { resolveProject } from "./project.ts";
import { retrieveMemories, searchMemories } from "./retrieve.ts";
import { fillMissingEmbeddings, MemorySleep, rebuildEmbeddings } from "./sleep.ts";
import { MemoryStore } from "./store.ts";
import type { Completer, Embedder, MemoryConfig, MemoryWithScore } from "./types.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export class MemoryService {
	store: MemoryStore | null = null;
	config: MemoryConfig;
	paused = false;
	agentDir: string;
	private sleep: MemorySleep | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private ctx: ExtensionContext | null = null;
	private pending = new Set<Promise<unknown>>();
	private extractChain: Promise<unknown> = Promise.resolve();
	private abort = new AbortController();
	private closed = false;

	constructor(agentDir: string) {
		this.agentDir = agentDir;
		this.config = loadConfig(agentDir);
	}

	open(ctx: ExtensionContext): void {
		this.closed = false;
		this.abort = new AbortController();
		this.ctx = ctx;
		this.config = loadConfig(this.agentDir);
		if (!this.store) this.store = new MemoryStore(memoryDbPath(this.agentDir));
		if (!this.sleep) {
			this.sleep = new MemorySleep(
				this.store,
				() => this.config,
				() => this.completer(),
				() => {
					const embed = this.embedder();
					return embed ? { embed, model: embeddingKey(this.config.embedding) } : null;
				},
			);
		}
		if (!this.timer) {
			this.timer = setInterval(() => {
				this.track(this.maybeScheduledSleep());
			}, 60_000);
			this.timer.unref?.();
		}
		this.track(this.maybeScheduledSleep());
		this.track(this.fillVectors());
	}

	async close(): Promise<void> {
		this.closed = true;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		this.abort.abort();
		const wait = Promise.allSettled([...this.pending]);
		await Promise.race([wait, new Promise((resolve) => setTimeout(resolve, 35_000))]);
		this.store?.close();
		this.store = null;
		this.sleep = null;
		this.ctx = null;
	}

	private track(job: Promise<unknown>): void {
		this.pending.add(job);
		void job.then(
			() => this.pending.delete(job),
			() => this.pending.delete(job),
		);
	}

	private ensureOpen(): MemoryStore {
		if (!this.store || this.closed) throw new Error("Memory store is not open");
		return this.store;
	}

	reloadConfig(): MemoryConfig {
		this.config = loadConfig(this.agentDir);
		return this.config;
	}

	updateConfig(patch: Partial<MemoryConfig>): MemoryConfig {
		this.config = { ...this.config, ...patch, embedding: patch.embedding ?? this.config.embedding, sleep: patch.sleep ?? this.config.sleep };
		saveConfig(this.agentDir, this.config);
		return this.config;
	}

	active(): boolean {
		return this.config.enabled && !this.paused && Boolean(this.store);
	}

	completer(): Completer | null {
		if (!this.ctx) return null;
		const complete = createToolCompleter(this.ctx, this.config);
		if (!complete) return null;
		return (system, user, options) => complete(system, user, { ...options, signal: options?.signal ?? this.abort.signal });
	}

	embedder(): Embedder | null {
		if (!this.ctx) return null;
		const ctx = this.ctx;
		const config = this.config;
		return async (text, signal) => {
			const auth = await resolveEmbeddingAuth(ctx, config);
			return embedText(text, config.embedding, auth, signal ?? this.abort.signal);
		};
	}

	project(cwd: string) {
		return resolveProject(cwd);
	}

	async retrieve(query: string, cwd: string) {
		if (!this.store || !this.active() || !this.config.autoRetrieve) {
			return { context: "", used: [] as MemoryWithScore[], mode: "none" as const };
		}
		const project = this.project(cwd);
		const job = retrieveMemories({
			store: this.store,
			config: this.config,
			query,
			projectPath: project.path,
			complete: this.completer(),
			embed: this.embedder(),
			embeddingModel: embeddingKey(this.config.embedding),
		});
		this.track(job);
		return job;
	}

	async search(query: string, cwd: string, limit?: number) {
		if (!this.store || !this.active()) return [];
		const project = this.project(cwd);
		const job = searchMemories({
			store: this.store,
			config: this.config,
			query,
			projectPath: project.path,
			embed: this.embedder(),
			embeddingModel: embeddingKey(this.config.embedding),
			limit: limit === undefined ? undefined : Math.min(20, Math.max(1, Math.round(limit))),
		});
		this.track(job);
		return job;
	}

	async add(content: string, cwd: string, durability: "permanent" | "temporary" = "permanent", source: "manual" | "chat" = "manual") {
		if (!this.active()) throw new Error("Memory is disabled or paused");
		const store = this.ensureOpen();
		const project = this.project(cwd);
		const job = addMemoryWithDedup({
			store,
			content,
			complete: this.completer(),
			embed: this.embedder(),
			embeddingModel: embeddingKey(this.config.embedding),
			metadata: {
				source,
				durability,
				importance: 0.5,
				projectPath: project.path,
				projectName: project.name,
			},
		});
		this.track(job);
		const result = await job;
		if (result.memory && !store.getEmbedding(result.memory.id)) this.track(this.fillVectors());
		return result;
	}

	async forget(query: string, cwd?: string) {
		if (!this.store || !this.active()) return [];
		const project = cwd ? this.project(cwd) : undefined;
		const job = deleteMemoriesByQuery({
			store: this.store,
			query,
			complete: this.completer(),
			embed: this.embedder(),
			embeddingModel: embeddingKey(this.config.embedding),
			projectPath: project?.path,
			archivedBy: "manual",
		});
		this.track(job);
		return job;
	}

	archiveById(id: string): boolean {
		if (!this.store || !this.active()) return false;
		return this.store.archiveMemories([id], "manual", "manual") > 0;
	}

	async extract(turns: ConversationTurn[], cwd: string, sessionId?: string, messageId?: string) {
		if (!this.store || !this.active() || !this.config.autoSummarize) {
			return { created: [], deleted: [] };
		}
		const project = this.project(cwd);
		const job = this.extractChain.then(() =>
			extractFromConversation({
				store: this.store!,
				config: this.config,
				turns,
				complete: this.completer(),
				embed: this.embedder(),
				embeddingModel: embeddingKey(this.config.embedding),
				sessionId,
				messageId,
				projectPath: project.path,
				projectName: project.name,
			}),
		);
		this.extractChain = job.catch(() => undefined);
		this.track(job);
		return job;
	}

	async runSleep(trigger: "manual" | "scheduled") {
		if (!this.sleep) throw new Error("Memory sleep is not ready");
		const job = this.sleep.run(trigger);
		this.track(job);
		return job;
	}

	async rebuild(onProgress?: (current: number, total: number) => void) {
		const store = this.ensureOpen();
		const embed = this.embedder();
		if (!embed) throw new Error("No embedding model available");
		const job = rebuildEmbeddings({
			store,
			embed,
			embeddingModel: embeddingKey(this.config.embedding),
			onProgress,
		});
		this.track(job);
		return job;
	}

	needsRebuild(): boolean {
		if (!this.store) return false;
		return this.store.needsRebuild(embeddingKey(this.config.embedding));
	}

	fillMissing(): Promise<void> {
		const job = this.fillVectors();
		this.track(job);
		return job;
	}

	private async maybeScheduledSleep(): Promise<void> {
		try {
			if (this.sleep?.shouldRunScheduled()) await this.sleep.run("scheduled");
		} catch (error) {
			console.error("[pi-mem] scheduled sleep failed", error);
		}
	}

	private async fillVectors(): Promise<void> {
		if (!this.store) return;
		const embed = this.embedder();
		if (!embed) return;
		try {
			await fillMissingEmbeddings(this.store, embed, embeddingKey(this.config.embedding));
		} catch (error) {
			console.error("[pi-mem] filling embeddings failed", error);
		}
	}
}
