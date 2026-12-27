import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EmbeddingConfig, MemoryConfig, SleepConfig } from "./types.ts";

export const DEFAULT_SLEEP: SleepConfig = {
	enabled: true,
	dailyTime: "03:00",
	temporaryTtlDays: 30,
	archiveRetentionDays: 30,
	similarityMergeThreshold: 0.95,
	llmMergeLow: 0.75,
	llmEnabled: true,
	llmBatchSize: 20,
};

export const DEFAULT_EMBEDDING: EmbeddingConfig = {
	provider: "openai",
	model: "text-embedding-3-small",
};

export const DEFAULT_CONFIG: MemoryConfig = {
	enabled: true,
	autoRetrieve: true,
	autoSummarize: true,
	maxRetrievedMemories: 5,
	similarityThreshold: 0.1,
	queryRewriting: true,
	embedding: { ...DEFAULT_EMBEDDING },
	sleep: { ...DEFAULT_SLEEP },
};

export function configPath(agentDir: string): string {
	return join(agentDir, "pi-mem.json");
}

export function memoryDir(agentDir: string): string {
	return join(agentDir, "pi-mem");
}

export function memoryDbPath(agentDir: string): string {
	return join(memoryDir(agentDir), "memory.db");
}

function asNumber(value: unknown, fallback: number, min: number, max: number): number {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

function asBoolean(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function parseModelRef(value: string): { provider: string; modelId: string } | null {
	const trimmed = value.trim();
	const slash = trimmed.indexOf("/");
	const colon = trimmed.indexOf(":");
	const sep = slash >= 0 && (colon < 0 || slash < colon) ? slash : colon;
	if (sep <= 0 || sep === trimmed.length - 1) return null;
	return { provider: trimmed.slice(0, sep), modelId: trimmed.slice(sep + 1) };
}

export function normalizeConfig(raw: unknown): MemoryConfig {
	const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const embeddingRaw =
		input.embedding && typeof input.embedding === "object" ? (input.embedding as Record<string, unknown>) : {};
	const sleepRaw = input.sleep && typeof input.sleep === "object" ? (input.sleep as Record<string, unknown>) : {};
	const toolModel = asString(input.toolModel);
	const embedding: EmbeddingConfig = {
		provider: asString(embeddingRaw.provider) ?? DEFAULT_EMBEDDING.provider,
		model: asString(embeddingRaw.model) ?? DEFAULT_EMBEDDING.model,
	};
	const baseUrl = asString(embeddingRaw.baseUrl);
	if (baseUrl) embedding.baseUrl = baseUrl;
	return {
		enabled: asBoolean(input.enabled, DEFAULT_CONFIG.enabled),
		autoRetrieve: asBoolean(input.autoRetrieve, DEFAULT_CONFIG.autoRetrieve),
		autoSummarize: asBoolean(input.autoSummarize, DEFAULT_CONFIG.autoSummarize),
		maxRetrievedMemories: Math.round(asNumber(input.maxRetrievedMemories, DEFAULT_CONFIG.maxRetrievedMemories, 1, 20)),
		similarityThreshold: asNumber(input.similarityThreshold, DEFAULT_CONFIG.similarityThreshold, 0, 1),
		queryRewriting: asBoolean(input.queryRewriting, DEFAULT_CONFIG.queryRewriting),
		...(toolModel ? { toolModel } : {}),
		embedding,
		sleep: {
			enabled: asBoolean(sleepRaw.enabled, DEFAULT_SLEEP.enabled),
			dailyTime: asString(sleepRaw.dailyTime) ?? DEFAULT_SLEEP.dailyTime,
			temporaryTtlDays: Math.round(asNumber(sleepRaw.temporaryTtlDays, DEFAULT_SLEEP.temporaryTtlDays, 1, 3650)),
			archiveRetentionDays: Math.round(
				asNumber(sleepRaw.archiveRetentionDays, DEFAULT_SLEEP.archiveRetentionDays, 1, 3650),
			),
			similarityMergeThreshold: asNumber(
				sleepRaw.similarityMergeThreshold,
				DEFAULT_SLEEP.similarityMergeThreshold,
				0,
				1,
			),
			llmMergeLow: asNumber(sleepRaw.llmMergeLow, DEFAULT_SLEEP.llmMergeLow, 0.5, 1),
			llmEnabled: asBoolean(sleepRaw.llmEnabled, DEFAULT_SLEEP.llmEnabled),
			llmBatchSize: Math.round(asNumber(sleepRaw.llmBatchSize, DEFAULT_SLEEP.llmBatchSize, 2, 50)),
		},
	};
}

export function configFileCorrupt(agentDir: string): boolean {
	try {
		const raw = readFileSync(configPath(agentDir), "utf8");
		JSON.parse(raw);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

export function loadConfig(agentDir: string): MemoryConfig {
	try {
		return normalizeConfig(JSON.parse(readFileSync(configPath(agentDir), "utf8")));
	} catch {
		return normalizeConfig({});
	}
}

export function saveConfig(agentDir: string, config: MemoryConfig): void {
	if (configFileCorrupt(agentDir)) {
		throw new Error(`Refusing to overwrite corrupt config at ${configPath(agentDir)}`);
	}
	const path = configPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export function embeddingKey(embedding: EmbeddingConfig): string {
	return `${embedding.provider}/${embedding.model}`;
}
