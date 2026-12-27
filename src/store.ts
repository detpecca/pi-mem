import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cosineSimilarity, normalizeMemoryContent, survivorRank } from "./sleep-helpers.ts";
import { projectRankScore } from "./project.ts";
import { rankByWords } from "./words.ts";
import type {
	Memory,
	MemoryArchiveEntry,
	MemoryArchiveReason,
	MemoryMetadata,
	MemorySleepRun,
	MemoryWithScore,
} from "./types.ts";

interface MemoryRow {
	id: string;
	content: string;
	metadata: string;
	session_id: string | null;
	message_id: string | null;
	created_at: string;
	updated_at: string;
}

function parseMetadata(raw: string): MemoryMetadata {
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as MemoryMetadata) : {};
	} catch {
		return {};
	}
}

function toMemory(row: MemoryRow): Memory {
	return {
		id: row.id,
		content: row.content,
		metadata: parseMetadata(row.metadata),
		sessionId: row.session_id,
		messageId: row.message_id,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export class MemoryStore {
	readonly db: DatabaseSync;
	vecEnabled = false;
	private embeddingCache: Array<{ memory: Memory; embedding: number[]; model: string; dims: number }> | null = null;

	constructor(path: string) {
		mkdirSync(dirname(path), { recursive: true });
		this.db = new DatabaseSync(path);
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("PRAGMA foreign_keys = ON");
		this.migrate();
		this.tryEnableVec();
	}

	close(): void {
		this.db.close();
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS memories (
				id TEXT PRIMARY KEY,
				content TEXT NOT NULL,
				metadata TEXT NOT NULL,
				session_id TEXT,
				message_id TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS memory_embeddings (
				memory_id TEXT PRIMARY KEY,
				embedding TEXT NOT NULL,
				model TEXT NOT NULL,
				dims INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS memory_archive (
				id TEXT PRIMARY KEY,
				original_id TEXT NOT NULL,
				content TEXT NOT NULL,
				metadata TEXT NOT NULL,
				session_id TEXT,
				message_id TEXT,
				original_created_at TEXT NOT NULL,
				original_updated_at TEXT NOT NULL,
				archived_at TEXT NOT NULL,
				archived_reason TEXT NOT NULL,
				archived_by TEXT NOT NULL,
				merged_into TEXT
			);
			CREATE TABLE IF NOT EXISTS memory_sleep_runs (
				id TEXT PRIMARY KEY,
				started_at TEXT NOT NULL,
				ended_at TEXT,
				status TEXT NOT NULL,
				trigger TEXT NOT NULL,
				examined INTEGER NOT NULL DEFAULT 0,
				archived_exact INTEGER NOT NULL DEFAULT 0,
				archived_expired INTEGER NOT NULL DEFAULT 0,
				archived_orphan INTEGER NOT NULL DEFAULT 0,
				archived_similarity INTEGER NOT NULL DEFAULT 0,
				archived_llm INTEGER NOT NULL DEFAULT 0,
				input_tokens INTEGER NOT NULL DEFAULT 0,
				output_tokens INTEGER NOT NULL DEFAULT 0,
				error TEXT
			);
			CREATE TABLE IF NOT EXISTS memory_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS extracted_turns (
				session_id TEXT NOT NULL,
				message_id TEXT NOT NULL,
				extracted_at TEXT NOT NULL,
				PRIMARY KEY (session_id, message_id)
			);
		`);
	}

	private tryEnableVec(): void {
		try {
			this.db.enableLoadExtension(true);
			this.vecEnabled = false;
		} catch {
			this.vecEnabled = false;
		}
	}

	getMeta(key: string): string | null {
		const row = this.db.prepare("SELECT value FROM memory_meta WHERE key = ?").get(key) as { value: string } | undefined;
		return row?.value ?? null;
	}

	setMeta(key: string, value: string): void {
		this.db.prepare("INSERT INTO memory_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
	}

	getStoredEmbeddingModel(): string | null {
		return this.getMeta("embedding_model");
	}

	setStoredEmbeddingModel(model: string): void {
		this.setMeta("embedding_model", model);
	}

	addMemory(
		content: string,
		options?: { sessionId?: string; messageId?: string; metadata?: MemoryMetadata; embedding?: number[]; embeddingModel?: string },
	): Memory {
		const now = new Date().toISOString();
		const memory: Memory = {
			id: crypto.randomUUID(),
			content: content.trim(),
			metadata: { durability: "permanent", source: "manual", importance: 0.5, ...options?.metadata },
			sessionId: options?.sessionId ?? null,
			messageId: options?.messageId ?? null,
			createdAt: now,
			updatedAt: now,
		};
		this.db
			.prepare(
				"INSERT INTO memories (id, content, metadata, session_id, message_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(memory.id, memory.content, JSON.stringify(memory.metadata), memory.sessionId, memory.messageId, memory.createdAt, memory.updatedAt);
		this.invalidateEmbeddings();
		if (options?.embedding && options.embeddingModel) {
			this.putEmbedding(memory.id, options.embedding, options.embeddingModel);
		}
		return memory;
	}

	updateMemory(id: string, patch: { content?: string; metadata?: MemoryMetadata }): Memory | null {
		const current = this.getMemory(id);
		if (!current) return null;
		const now = new Date().toISOString();
		const next: Memory = {
			...current,
			content: patch.content ?? current.content,
			metadata: patch.metadata ?? current.metadata,
			updatedAt: now,
		};
		this.db
			.prepare("UPDATE memories SET content = ?, metadata = ?, updated_at = ? WHERE id = ?")
			.run(next.content, JSON.stringify(next.metadata), next.updatedAt, id);
		this.invalidateEmbeddings();
		return next;
	}

	getMemory(id: string): Memory | null {
		const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as MemoryRow | undefined;
		return row ? toMemory(row) : null;
	}

	listMemories(limit = 200, offset = 0): Memory[] {
		const rows = this.db
			.prepare("SELECT * FROM memories ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?")
			.all(limit, offset) as unknown as MemoryRow[];
		return rows.map(toMemory);
	}

	allMemories(): Memory[] {
		return (this.db.prepare("SELECT * FROM memories ORDER BY created_at DESC, id DESC").all() as unknown as MemoryRow[]).map(toMemory);
	}

	countMemories(): number {
		const row = this.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number };
		return row.n;
	}

	stats(): { total: number; auto: number; manual: number; chat: number } {
		const memories = this.allMemories();
		return {
			total: memories.length,
			auto: memories.filter((m) => m.metadata.source === "auto").length,
			manual: memories.filter((m) => m.metadata.source === "manual").length,
			chat: memories.filter((m) => m.metadata.source === "chat").length,
		};
	}

	deleteMemory(id: string): boolean {
		this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(id);
		const result = this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
		this.invalidateEmbeddings();
		return Number(result.changes) > 0;
	}

	clearMemories(): number {
		const n = this.countMemories();
		this.db.exec("DELETE FROM memory_embeddings; DELETE FROM memories;");
		this.invalidateEmbeddings();
		return n;
	}

	putEmbedding(memoryId: string, embedding: number[], model: string): void {
		this.db
			.prepare(
				"INSERT INTO memory_embeddings (memory_id, embedding, model, dims) VALUES (?, ?, ?, ?) ON CONFLICT(memory_id) DO UPDATE SET embedding = excluded.embedding, model = excluded.model, dims = excluded.dims",
			)
			.run(memoryId, JSON.stringify(embedding), model, embedding.length);
		this.embeddingCache = null;
		this.refreshStoredEmbeddingModel();
	}

	private invalidateEmbeddings(): void {
		this.embeddingCache = null;
	}

	private cachedEmbeddings(): Array<{ memory: Memory; embedding: number[]; model: string; dims: number }> {
		if (this.embeddingCache) return this.embeddingCache;
		const rows = this.db
			.prepare(
				`SELECT m.*, e.embedding AS embedding_json, e.model AS embedding_model, e.dims AS embedding_dims
				 FROM memories m
				 JOIN memory_embeddings e ON e.memory_id = m.id`,
			)
			.all() as unknown as Array<MemoryRow & { embedding_json: string; embedding_model: string; embedding_dims: number }>;
		const cache: Array<{ memory: Memory; embedding: number[]; model: string; dims: number }> = [];
		for (const row of rows) {
			try {
				const parsed = JSON.parse(row.embedding_json) as unknown;
				if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "number" || !Number.isFinite(value))) continue;
				cache.push({
					memory: toMemory(row),
					embedding: parsed as number[],
					model: row.embedding_model,
					dims: row.embedding_dims,
				});
			} catch {
				/* skip broken rows */
			}
		}
		this.embeddingCache = cache;
		return cache;
	}

	refreshStoredEmbeddingModel(): void {
		const rows = this.db.prepare("SELECT DISTINCT model FROM memory_embeddings").all() as unknown as Array<{ model: string }>;
		if (rows.length === 1) this.setStoredEmbeddingModel(rows[0].model);
		else if (rows.length === 0) this.db.prepare("DELETE FROM memory_meta WHERE key = ?").run("embedding_model");
	}

	embeddingModels(): string[] {
		return (this.db.prepare("SELECT DISTINCT model FROM memory_embeddings").all() as unknown as Array<{ model: string }>).map((row) => row.model);
	}

	hasStaleEmbeddings(model: string): boolean {
		const stale = this.db
			.prepare("SELECT 1 AS ok FROM memory_embeddings WHERE model != ? LIMIT 1")
			.get(model) as { ok: number } | undefined;
		return Boolean(stale);
	}

	hasMissingEmbeddings(model: string): boolean {
		const missing = this.db
			.prepare(
				"SELECT 1 AS ok FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ? WHERE e.memory_id IS NULL LIMIT 1",
			)
			.get(model) as { ok: number } | undefined;
		return Boolean(missing);
	}

	needsRebuild(model: string): boolean {
		if (this.countMemories() === 0) return false;
		return this.hasStaleEmbeddings(model) || (this.hasMissingEmbeddings(model) && this.hasSearchableMemories());
	}

	hasCompatibleEmbeddings(model: string, dims?: number): boolean {
		const row =
			dims === undefined
				? (this.db.prepare("SELECT 1 AS ok FROM memory_embeddings WHERE model = ? LIMIT 1").get(model) as { ok: number } | undefined)
				: (this.db.prepare("SELECT 1 AS ok FROM memory_embeddings WHERE model = ? AND dims = ? LIMIT 1").get(model, dims) as
						| { ok: number }
						| undefined);
		return Boolean(row);
	}

	getEmbedding(memoryId: string): number[] | null {
		const row = this.db.prepare("SELECT embedding FROM memory_embeddings WHERE memory_id = ?").get(memoryId) as
			| { embedding: string }
			| undefined;
		if (!row) return null;
		try {
			const parsed = JSON.parse(row.embedding) as unknown;
			return Array.isArray(parsed) && parsed.every((n) => typeof n === "number" && Number.isFinite(n)) ? (parsed as number[]) : null;
		} catch {
			return null;
		}
	}

	allEmbeddings(model?: string): Array<{ id: string; embedding: number[]; model: string; dims: number }> {
		const rows = (
			model
				? this.db.prepare("SELECT memory_id, embedding, model, dims FROM memory_embeddings WHERE model = ?").all(model)
				: this.db.prepare("SELECT memory_id, embedding, model, dims FROM memory_embeddings").all()
		) as unknown as Array<{ memory_id: string; embedding: string; model: string; dims: number }>;
		const out: Array<{ id: string; embedding: number[]; model: string; dims: number }> = [];
		for (const row of rows) {
			try {
				const parsed = JSON.parse(row.embedding) as unknown;
				if (Array.isArray(parsed) && parsed.every((value) => typeof value === "number" && Number.isFinite(value))) {
					out.push({ id: row.memory_id, embedding: parsed as number[], model: row.model, dims: row.dims });
				}
			} catch {
				/* skip broken rows */
			}
		}
		return out;
	}

	hasSearchableMemories(): boolean {
		const row = this.db.prepare("SELECT 1 AS ok FROM memory_embeddings LIMIT 1").get() as { ok: number } | undefined;
		return Boolean(row);
	}

	memoriesWithoutEmbeddings(): Memory[] {
		return this.memoriesNeedingEmbeddings();
	}

	memoriesNeedingEmbeddings(model?: string): Memory[] {
		const rows = (
			model
				? this.db
						.prepare(
							"SELECT m.* FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ? WHERE e.memory_id IS NULL",
						)
						.all(model)
				: this.db
						.prepare("SELECT m.* FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id WHERE e.memory_id IS NULL")
						.all()
		) as unknown as MemoryRow[];
		return rows.map(toMemory);
	}

	searchByVector(
		query: number[],
		options: { limit: number; threshold: number; projectPath?: string; touch?: boolean; embeddingModel?: string },
	): MemoryWithScore[] {
		const scored: MemoryWithScore[] = [];
		for (const row of this.cachedEmbeddings()) {
			if (row.dims !== query.length || row.embedding.length !== query.length) continue;
			if (options.embeddingModel && row.model !== options.embeddingModel) continue;
			const score = cosineSimilarity(query, row.embedding);
			if (score < options.threshold) continue;
			scored.push({
				...row.memory,
				score,
				rankScore: projectRankScore(score, row.memory.metadata.projectPath, options.projectPath),
			});
		}
		scored.sort((a, b) => b.rankScore - a.rankScore || b.score - a.score);
		const results = scored.slice(0, options.limit);
		if (options.touch !== false) this.touch(results.map((m) => m.id));
		return results;
	}

	searchByWords(
		query: string,
		options: { limit: number; projectPath?: string; touch?: boolean },
	): MemoryWithScore[] {
		const memories = this.allMemories();
		const ranked = rankByWords(
			query,
			memories.map((memory) => ({ id: memory.id, content: memory.content })),
		);
		const byId = new Map(memories.map((memory) => [memory.id, memory]));
		const results: MemoryWithScore[] = [];
		for (const hit of ranked) {
			const memory = byId.get(hit.id);
			if (!memory) continue;
			results.push({
				...memory,
				score: hit.score,
				rankScore: projectRankScore(hit.score, memory.metadata.projectPath, options.projectPath),
			});
		}
		results.sort((a, b) => b.rankScore - a.rankScore || b.score - a.score);
		const sliced = results.slice(0, options.limit);
		if (options.touch !== false) this.touch(sliced.map((m) => m.id));
		return sliced;
	}

	touch(ids: string[]): void {
		if (ids.length === 0) return;
		const now = new Date().toISOString();
		const update = this.db.prepare("UPDATE memories SET metadata = ?, updated_at = ? WHERE id = ?");
		this.db.exec("BEGIN");
		try {
			for (const id of ids) {
				const memory = this.getMemory(id);
				if (!memory) continue;
				const metadata = {
					...memory.metadata,
					lastAccessedAt: now,
					accessCount: (memory.metadata.accessCount ?? 0) + 1,
				};
				update.run(JSON.stringify(metadata), now, id);
			}
			this.db.exec("COMMIT");
			this.invalidateEmbeddings();
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	findExactDuplicateGroups(): Array<{ survivor: Memory; duplicates: Memory[] }> {
		const groups = new Map<string, Memory[]>();
		for (const memory of this.allMemories()) {
			const content = normalizeMemoryContent(memory.content);
			if (!content) continue;
			const key = `${memory.metadata.projectPath ?? ""}\n${content}`;
			const list = groups.get(key) ?? [];
			list.push(memory);
			groups.set(key, list);
		}
		const out: Array<{ survivor: Memory; duplicates: Memory[] }> = [];
		for (const list of groups.values()) {
			if (list.length < 2) continue;
			const ranked = [...list].sort((a, b) => survivorRank(b) - survivorRank(a));
			out.push({ survivor: ranked[0], duplicates: ranked.slice(1) });
		}
		return out;
	}

	findExpiredTemporary(ttlDays: number, now = new Date()): Memory[] {
		const cutoff = now.getTime() - ttlDays * 24 * 60 * 60 * 1000;
		return this.allMemories().filter((memory) => {
			if (memory.metadata.durability !== "temporary") return false;
			if (memory.metadata.expiresAt && Date.parse(memory.metadata.expiresAt) <= now.getTime()) return true;
			return Date.parse(memory.createdAt) <= cutoff;
		});
	}

	archiveMemories(ids: string[], reason: MemoryArchiveReason, archivedBy: string, mergedInto?: string): number {
		if (ids.length === 0) return 0;
		const now = new Date().toISOString();
		let archived = 0;
		this.db.exec("BEGIN");
		try {
			for (const id of ids) {
				const memory = this.getMemory(id);
				if (!memory) continue;
				this.db
					.prepare(
						`INSERT INTO memory_archive (
							id, original_id, content, metadata, session_id, message_id,
							original_created_at, original_updated_at, archived_at, archived_reason, archived_by, merged_into
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						crypto.randomUUID(),
						memory.id,
						memory.content,
						JSON.stringify(memory.metadata),
						memory.sessionId,
						memory.messageId,
						memory.createdAt,
						memory.updatedAt,
						now,
						reason,
						archivedBy,
						mergedInto ?? null,
					);
				this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(id);
				this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
				archived++;
			}
			this.db.exec("COMMIT");
			this.invalidateEmbeddings();
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		return archived;
	}

	listArchive(limit = 100): MemoryArchiveEntry[] {
		const rows = this.db
			.prepare("SELECT * FROM memory_archive ORDER BY archived_at DESC LIMIT ?")
			.all(limit) as Array<Record<string, string | null>>;
		return rows.map((row) => ({
			id: String(row.id),
			originalId: String(row.original_id),
			content: String(row.content),
			metadata: parseMetadata(String(row.metadata)),
			sessionId: row.session_id,
			messageId: row.message_id,
			originalCreatedAt: String(row.original_created_at),
			originalUpdatedAt: String(row.original_updated_at),
			archivedAt: String(row.archived_at),
			archivedReason: row.archived_reason as MemoryArchiveReason,
			archivedBy: String(row.archived_by),
			mergedInto: row.merged_into,
		}));
	}

	restoreArchive(archiveId: string): Memory | null {
		const row = this.db.prepare("SELECT * FROM memory_archive WHERE id = ?").get(archiveId) as Record<string, string | null> | undefined;
		if (!row) return null;
		const memory: Memory = {
			id: String(row.original_id),
			content: String(row.content),
			metadata: parseMetadata(String(row.metadata)),
			sessionId: row.session_id,
			messageId: row.message_id,
			createdAt: String(row.original_created_at),
			updatedAt: new Date().toISOString(),
		};
		this.db.exec("BEGIN");
		try {
			this.db
				.prepare(
					"INSERT OR REPLACE INTO memories (id, content, metadata, session_id, message_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				)
				.run(memory.id, memory.content, JSON.stringify(memory.metadata), memory.sessionId, memory.messageId, memory.createdAt, memory.updatedAt);
			this.db.prepare("DELETE FROM memory_archive WHERE id = ?").run(archiveId);
			this.db.exec("COMMIT");
			this.invalidateEmbeddings();
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		return memory;
	}

	purgeArchive(retentionDays: number, now = new Date()): number {
		const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
		const result = this.db.prepare("DELETE FROM memory_archive WHERE archived_at < ?").run(cutoff);
		return Number(result.changes);
	}

	insertSleepRun(run: MemorySleepRun): void {
		this.db
			.prepare(
				`INSERT INTO memory_sleep_runs (
					id, started_at, ended_at, status, trigger, examined, archived_exact, archived_expired,
					archived_orphan, archived_similarity, archived_llm, input_tokens, output_tokens, error
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				run.id,
				run.startedAt,
				run.endedAt,
				run.status,
				run.trigger,
				run.examined,
				run.archivedExact,
				run.archivedExpired,
				run.archivedOrphan,
				run.archivedSimilarity,
				run.archivedLlm,
				run.inputTokens,
				run.outputTokens,
				run.error,
			);
	}

	updateSleepRun(run: MemorySleepRun): void {
		this.db
			.prepare(
				`UPDATE memory_sleep_runs SET ended_at = ?, status = ?, examined = ?, archived_exact = ?, archived_expired = ?,
				 archived_orphan = ?, archived_similarity = ?, archived_llm = ?, input_tokens = ?, output_tokens = ?, error = ?
				 WHERE id = ?`,
			)
			.run(
				run.endedAt,
				run.status,
				run.examined,
				run.archivedExact,
				run.archivedExpired,
				run.archivedOrphan,
				run.archivedSimilarity,
				run.archivedLlm,
				run.inputTokens,
				run.outputTokens,
				run.error,
				run.id,
			);
	}

	recentSleepRuns(limit = 10): MemorySleepRun[] {
		const rows = this.db
			.prepare("SELECT * FROM memory_sleep_runs ORDER BY started_at DESC LIMIT ?")
			.all(limit) as Array<Record<string, string | number | null>>;
		return rows.map((row) => ({
			id: String(row.id),
			startedAt: String(row.started_at),
			endedAt: row.ended_at ? String(row.ended_at) : null,
			status: row.status as MemorySleepRun["status"],
			trigger: row.trigger as MemorySleepRun["trigger"],
			examined: Number(row.examined),
			archivedExact: Number(row.archived_exact),
			archivedExpired: Number(row.archived_expired),
			archivedOrphan: Number(row.archived_orphan),
			archivedSimilarity: Number(row.archived_similarity),
			archivedLlm: Number(row.archived_llm),
			inputTokens: Number(row.input_tokens),
			outputTokens: Number(row.output_tokens),
			error: row.error ? String(row.error) : null,
		}));
	}

	successfulSleepToday(today: string): boolean {
		return this.recentSleepRuns(20).some((run) => run.status === "completed" && localDay(run.startedAt) === today);
	}

	findByIdPrefix(prefix: string): Memory[] {
		const trimmed = prefix.trim();
		if (!trimmed) return [];
		const exact = this.getMemory(trimmed);
		if (exact) return [exact];
		return this.allMemories().filter((memory) => memory.id === trimmed || memory.id.startsWith(trimmed));
	}

	purgeHistory(retentionDays = 90, now = new Date()): void {
		const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
		this.db.prepare("DELETE FROM extracted_turns WHERE extracted_at < ?").run(cutoff);
		this.db.prepare("DELETE FROM memory_sleep_runs WHERE started_at < ? AND status != 'running'").run(cutoff);
	}

	claimExtraction(sessionId: string, messageId: string): boolean {
		const result = this.db
			.prepare("INSERT OR IGNORE INTO extracted_turns (session_id, message_id, extracted_at) VALUES (?, ?, ?)")
			.run(sessionId, messageId, new Date().toISOString());
		return Number(result.changes) > 0;
	}

	releaseExtraction(sessionId: string, messageId: string): void {
		this.db.prepare("DELETE FROM extracted_turns WHERE session_id = ? AND message_id = ?").run(sessionId, messageId);
	}

	markExtracted(sessionId: string, messageId: string): void {
		this.claimExtraction(sessionId, messageId);
	}

	wasExtracted(sessionId: string, messageId: string): boolean {
		const row = this.db
			.prepare("SELECT 1 AS ok FROM extracted_turns WHERE session_id = ? AND message_id = ?")
			.get(sessionId, messageId) as { ok: number } | undefined;
		return Boolean(row);
	}

	clearEmbeddings(): void {
		this.db.exec("DELETE FROM memory_embeddings");
		this.db.prepare("DELETE FROM memory_meta WHERE key = ?").run("embedding_model");
		this.invalidateEmbeddings();
	}

	dropEmbeddingsExcept(model: string): void {
		this.db.prepare("DELETE FROM memory_embeddings WHERE model != ?").run(model);
		this.invalidateEmbeddings();
		this.refreshStoredEmbeddingModel();
	}
}

function localDay(iso: string): string {
	const date = new Date(iso);
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, "0");
	const d = String(date.getDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}
