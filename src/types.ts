export type MemoryDurability = "permanent" | "temporary";
export type MemorySource = "chat" | "manual" | "auto";
export type MemoryArchiveReason =
	| "exact_dup"
	| "expired"
	| "orphan"
	| "similarity_merge"
	| "llm_merge"
	| "manual";

export interface MemoryOriginAnchor {
	messageId: string;
	sentAt: string;
	timeZone: string;
}

export interface MemoryMetadata {
	source?: MemorySource;
	tags?: string[];
	importance?: number;
	lastAccessedAt?: string;
	accessCount?: number;
	durability?: MemoryDurability;
	expiresAt?: string;
	originAnchors?: MemoryOriginAnchor[];
	projectPath?: string;
	projectName?: string;
	[key: string]: unknown;
}

export interface Memory {
	id: string;
	content: string;
	metadata: MemoryMetadata;
	sessionId: string | null;
	messageId: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface MemoryWithScore extends Memory {
	score: number;
	rankScore: number;
}

export interface MemoryArchiveEntry {
	id: string;
	originalId: string;
	content: string;
	metadata: MemoryMetadata;
	sessionId: string | null;
	messageId: string | null;
	originalCreatedAt: string;
	originalUpdatedAt: string;
	archivedAt: string;
	archivedReason: MemoryArchiveReason;
	archivedBy: string;
	mergedInto: string | null;
}

export interface MemorySleepRun {
	id: string;
	startedAt: string;
	endedAt: string | null;
	status: "running" | "completed" | "failed" | "cancelled";
	trigger: "manual" | "scheduled";
	examined: number;
	archivedExact: number;
	archivedExpired: number;
	archivedOrphan: number;
	archivedSimilarity: number;
	archivedLlm: number;
	inputTokens: number;
	outputTokens: number;
	error: string | null;
}

export interface EmbeddingConfig {
	provider: string;
	model: string;
	baseUrl?: string;
}

export interface SleepConfig {
	enabled: boolean;
	dailyTime: string;
	temporaryTtlDays: number;
	archiveRetentionDays: number;
	similarityMergeThreshold: number;
	llmMergeLow: number;
	llmEnabled: boolean;
	llmBatchSize: number;
}

export interface MemoryConfig {
	enabled: boolean;
	autoRetrieve: boolean;
	autoSummarize: boolean;
	maxRetrievedMemories: number;
	similarityThreshold: number;
	queryRewriting: boolean;
	toolModel?: string;
	embedding: EmbeddingConfig;
	sleep: SleepConfig;
}

export interface ParsedMemoryOp {
	content: string;
	durability: MemoryDurability;
	operation: "add" | "delete";
}

export type Completer = (
	system: string,
	user: string,
	options?: { signal?: AbortSignal; timeoutMs?: number },
) => Promise<string>;

export type Embedder = (text: string, signal?: AbortSignal) => Promise<number[]>;
