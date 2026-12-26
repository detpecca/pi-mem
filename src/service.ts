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
	private pending: Promise<unknown> = Promise.resolve();

	constructor(agentDir: string) {
		this.agentDir = agentDir;
		this.config = loadConfig(agentDir);
	}

	open(ctx: ExtensionContext): void {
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
				void this.maybeScheduledSleep();
			}, 60_000);
			this.timer.unref?.();
		}
		void this.maybeScheduledSleep();
		void this.fillVectors();
	}

	async close(): Promise<void> {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		await this.pending.catch(() => undefined);
		this.store?.close();
		this.store = null;
		this.sleep = null;
		this.ctx = null;
	}

	private track(job: Promise<unknown>): void {
		this.pending = this.pending.then(() => job).catch(() => undefined);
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
		return createToolCompleter(this.ctx, this.config);
	}

	embedder(): Embedder | null {
		if (!this.ctx) return null;
		const ctx = this.ctx;
		const config = this.config;
		return async (text, signal) => {
			const auth = await resolveEmbeddingAuth(ctx, config);
			return embedText(text, config.embedding, auth, signal);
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
		return retrieveMemories({
			store: this.store,
			config: this.config,
			query,
			projectPath: project.path,
			complete: this.completer(),
			embed: this.embedder(),
			embeddingModel: embeddingKey(this.config.embedding),
		});
	}

	async search(query: string, cwd: string, limit?: number) {
		if (!this.store) return [];
		const project = this.project(cwd);
		return searchMemories({
			store: this.store,
			config: this.config,
			query,
			projectPath: project.path,
			embed: this.embedder(),
			embeddingModel: embeddingKey(this.config.embedding),
			limit,
		});
	}

	async add(content: string, cwd: string, durability: "permanent" | "temporary" = "permanent", source: "manual" | "chat" = "manual") {
		if (!this.store) throw new Error("Memory store is not open");
		const project = this.project(cwd);
		return addMemoryWithDedup({
			store: this.store,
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
	}

	async forget(query: string) {
		if (!this.store) return [];
		return deleteMemoriesByQuery({
			store: this.store,
			query,
			complete: this.completer(),
			embed: this.embedder(),
		});
	}

	async extract(turns: ConversationTurn[], cwd: string, sessionId?: string, messageId?: string) {
		if (!this.store || !this.active() || !this.config.autoSummarize) {
			return { created: [], deleted: [] };
		}
		const project = this.project(cwd);
		const job = extractFromConversation({
			store: this.store,
			config: this.config,
			turns,
			complete: this.completer(),
			embed: this.embedder(),
			embeddingModel: embeddingKey(this.config.embedding),
			sessionId,
			messageId,
			projectPath: project.path,
			projectName: project.name,
		});
		this.track(job);
		return job;
	}

	async runSleep(trigger: "manual" | "scheduled") {
		if (!this.sleep) throw new Error("Memory sleep is not ready");
		return this.sleep.run(trigger);
	}

	async rebuild(onProgress?: (current: number, total: number) => void) {
		if (!this.store) throw new Error("Memory store is not open");
		const embed = this.embedder();
		if (!embed) throw new Error("No embedding model available");
		return rebuildEmbeddings({
			store: this.store,
			embed,
			embeddingModel: embeddingKey(this.config.embedding),
			onProgress,
		});
	}

	needsRebuild(): boolean {
		if (!this.store) return false;
		const stored = this.store.getStoredEmbeddingModel();
		return Boolean(stored && stored !== embeddingKey(this.config.embedding) && this.store.hasSearchableMemories());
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
