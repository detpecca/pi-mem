import { MEMORY_TIME_RULES, memoryTemporalContext } from "./chronology.ts";
import { findSlidingWindowExactDuplicate, parseIdArray, parseIndexArray, parseJsonObject, parseMemoryOperations, formatExtractionPrompt } from "./extract-helpers.ts";
import { memoriesLanguage, memoryLanguage, memoryLanguageLine } from "./language.ts";
import { DEDUP_EXAMPLE_REASON, MEMORY_SUMMARIZATION_PROMPT, TEMPORARY_MEMORY_CLEANUP_PROMPT } from "./prompts.ts";
import type { MemoryStore } from "./store.ts";
import type { Completer, Embedder, Memory, MemoryConfig, MemoryMetadata, MemoryOriginAnchor } from "./types.ts";

export interface ConversationTurn {
	id: string;
	role: "user" | "assistant";
	text: string;
	sentAt: string;
	timeZone: string;
}

export interface ExtractResult {
	created: Array<{ id: string; content: string }>;
	deleted: Array<{ id: string; content: string }>;
}

async function embedOrNull(embed: Embedder | null, text: string): Promise<number[] | null> {
	if (!embed) return null;
	try {
		return await embed(text);
	} catch {
		return null;
	}
}

function sameProject(memory: Memory, projectPath?: string): boolean {
	if (!projectPath) return true;
	return !memory.metadata.projectPath || memory.metadata.projectPath === projectPath;
}

async function findCandidates(
	store: MemoryStore,
	text: string,
	embed: Embedder | null,
	limit: number,
	threshold: number,
	options?: { vector?: number[] | null; embeddingModel?: string; projectPath?: string },
): Promise<Array<Memory & { score: number }>> {
	const vector = options?.vector === undefined ? await embedOrNull(embed, text) : options.vector;
	const projectPath = options?.projectPath;
	const wide = Math.max(limit * 6, 30);
	const vectorHits =
		vector && store.hasCompatibleEmbeddings(options?.embeddingModel ?? "", vector.length)
			? store.searchByVector(vector, {
					limit: wide,
					threshold,
					touch: false,
					embeddingModel: options?.embeddingModel,
				})
			: [];
	const wordHits = store.searchByWords(text, { limit: wide, touch: false });
	const projectVector = vectorHits.filter((hit) => sameProject(hit, projectPath));
	const projectWords = wordHits.filter((hit) => sameProject(hit, projectPath));
	const merged: Array<Memory & { score: number }> = [];
	const seen = new Set<string>();
	for (const hit of projectVector) {
		if (merged.length >= limit) break;
		merged.push(hit);
		seen.add(hit.id);
	}
	let replaceAt = merged.length - 1;
	const minKeep = limit <= 1 ? 0 : 1;
	for (const hit of projectWords) {
		if (seen.has(hit.id)) continue;
		if (merged.length < limit) {
			merged.push(hit);
			seen.add(hit.id);
			continue;
		}
		if (projectVector.length === 0 || replaceAt < minKeep) break;
		seen.delete(merged[replaceAt].id);
		merged[replaceAt] = hit;
		seen.add(hit.id);
		replaceAt--;
	}
	return merged;
}

function findExactTextDuplicate(store: MemoryStore, content: string, projectPath?: string): Memory | null {
	const normalized = content.normalize("NFC").replace(/\s+/g, " ").trim();
	return (
		store.allMemories().find((memory) => {
			if (!sameProject(memory, projectPath)) return false;
			return memory.content.normalize("NFC").replace(/\s+/g, " ").trim() === normalized;
		}) ?? null
	);
}

function archiveDeleted(store: MemoryStore, memories: Memory[], archivedBy: string): Memory[] {
	const deleted: Memory[] = [];
	for (const memory of memories) {
		if (store.archiveMemories([memory.id], "manual", archivedBy) > 0) deleted.push(memory);
	}
	return deleted;
}

export async function addMemoryWithDedup(options: {
	store: MemoryStore;
	content: string;
	complete: Completer | null;
	embed: Embedder | null;
	embeddingModel: string;
	metadata?: MemoryMetadata;
	sessionId?: string;
	messageId?: string;
}): Promise<{ memory: Memory | null; skipped: boolean; reason?: string }> {
	const trimmed = options.content.trim();
	if (!trimmed) return { memory: null, skipped: true, reason: "empty content" };
	const vector = await embedOrNull(options.embed, trimmed);
	const projectPath = typeof options.metadata?.projectPath === "string" ? options.metadata.projectPath : undefined;
	const candidates = await findCandidates(options.store, trimmed, options.embed, 5, 0.3, {
		vector,
		embeddingModel: options.embeddingModel,
		projectPath,
	});
	const exactText = findExactTextDuplicate(options.store, trimmed, projectPath);
	if (exactText) {
		return { memory: null, skipped: true, reason: `exact duplicate of ${exactText.id}` };
	}
	if (candidates.length > 0) {
		const exact = findSlidingWindowExactDuplicate(trimmed, options.metadata, candidates);
		if (exact) {
			return { memory: null, skipped: true, reason: `exact duplicate of ${exact.candidate.id}` };
		}
		if (options.complete) {
			const candidateList = candidates
				.map((memory, i) => {
					const durability = memory.metadata.durability === "temporary" ? "[temporary]" : "[permanent]";
					return `${i + 1}. ${durability} ${memory.content} ${memoryTemporalContext(memory)}`;
				})
				.join("\n");
			const prompt = `${MEMORY_TIME_RULES}

New memory to add: "${trimmed}" ${memoryTemporalContext({ createdAt: new Date().toISOString(), metadata: options.metadata })}

Existing memories in the database:
${candidateList}

Is the new memory essentially a duplicate of any existing memory? Consider it a duplicate if ANY of these hold:
- It carries the same core fact (even if worded differently).
- It is a subset of an existing memory (the existing one already implies it) — adding it would be redundant.
- It is a vaguer or noisier restatement of an existing, cleaner memory.

It is NOT a duplicate if it adds a materially new fact, constraint, or detail not present in any existing memory.

Respond with ONLY a JSON object:
- If duplicate: {"isDuplicate": true, "reason": "${DEDUP_EXAMPLE_REASON}", "duplicateOf": <number>}
- If not duplicate: {"isDuplicate": false}

Prefer keeping the store clean: when the new memory adds no genuinely new information, mark it a duplicate.`;
			const reply = await options.complete("You judge whether a new memory is redundant.", prompt);
			const parsed = parseJsonObject(reply);
			if (!parsed) throw new Error("dedup reply was not valid JSON");
			if (parsed.isDuplicate === true) {
				return { memory: null, skipped: true, reason: typeof parsed.reason === "string" ? parsed.reason : "duplicate" };
			}
		}
	}
	const memory = options.store.addMemory(trimmed, {
		sessionId: options.sessionId,
		messageId: options.messageId,
		metadata: options.metadata,
		embedding: vector ?? undefined,
		embeddingModel: vector ? options.embeddingModel : undefined,
	});
	return { memory, skipped: false };
}

export async function deleteMemoriesByQuery(options: {
	store: MemoryStore;
	query: string;
	complete: Completer | null;
	embed: Embedder | null;
	limit?: number;
	threshold?: number;
	embeddingModel?: string;
	projectPath?: string;
	archivedBy?: string;
}): Promise<Memory[]> {
	const candidates = await findCandidates(options.store, options.query, options.embed, options.limit ?? 10, options.threshold ?? 0, {
		embeddingModel: options.embeddingModel,
		projectPath: options.projectPath,
	});
	if (candidates.length === 0) return [];
	if (!options.complete) return [];
	const candidateList = candidates
		.map((memory, i) => {
			const durability = memory.metadata.durability === "temporary" ? "[temporary]" : "[permanent]";
			return `${i + 1}. ${durability} ${memory.content}`;
		})
		.join("\n");
	const prompt = `The user wants to delete memories about: "${options.query}"

Here are the candidate memories from the database:
${candidateList}

Which memories should be deleted? Respond with ONLY a JSON array of the numbers (1-indexed) of memories that should be deleted.
If none should be deleted, respond with [].
Example response: [1, 3, 5] or []

Be precise - only select memories that truly match what the user wants to delete.`;
	let selected: typeof candidates = [];
	try {
		const reply = await options.complete("You decide which stored memories to delete.", prompt);
		if (!/\[[\d,\s]*\]/.test(reply)) return [];
		const indices = parseIndexArray(reply);
		selected = indices.map((index) => candidates[index - 1]).filter((memory): memory is (typeof candidates)[number] => Boolean(memory));
	} catch {
		return [];
	}
	return archiveDeleted(options.store, selected, options.archivedBy ?? "extract");
}

export async function extractFromConversation(options: {
	store: MemoryStore;
	config: MemoryConfig;
	turns: ConversationTurn[];
	complete: Completer | null;
	embed: Embedder | null;
	embeddingModel: string;
	sessionId?: string;
	messageId?: string;
	projectPath?: string;
	projectName?: string;
}): Promise<ExtractResult> {
	const empty: ExtractResult = { created: [], deleted: [] };
	if (!options.config.enabled || !options.config.autoSummarize || !options.complete) return empty;
	if (options.turns.length < 2) return empty;
	if (options.sessionId && options.messageId && !options.store.claimExtraction(options.sessionId, options.messageId)) {
		return empty;
	}

	try {
		return await extractClaimed(options);
	} catch (error) {
		if (options.sessionId && options.messageId) options.store.releaseExtraction(options.sessionId, options.messageId);
		throw error;
	}
}

async function extractClaimed(options: {
	store: MemoryStore;
	config: MemoryConfig;
	turns: ConversationTurn[];
	complete: Completer | null;
	embed: Embedder | null;
	embeddingModel: string;
	sessionId?: string;
	messageId?: string;
	projectPath?: string;
	projectName?: string;
}): Promise<ExtractResult> {
	const complete = options.complete!;
	const recent = options.turns.slice(-4);
	const lines = recent.map((turn) => `${turn.role}: ${turn.text}`);
	const userWords = recent.filter((turn) => turn.role === "user").map((turn) => turn.text).join("\n");
	const language =
		memoryLanguage(userWords) ||
		memoryLanguage(options.turns.filter((turn) => turn.role === "user").map((turn) => turn.text).join("\n")) ||
		memoriesLanguage(options.store.listMemories(40).map((memory) => memory.content));
	const anchors: MemoryOriginAnchor[] = recent
		.filter((turn) => turn.role === "user")
		.map((turn) => ({ messageId: turn.id, sentAt: turn.sentAt, timeZone: turn.timeZone }));

	const operations = parseMemoryOperations(
		await complete(
			MEMORY_SUMMARIZATION_PROMPT + memoryLanguageLine(language),
			formatExtractionPrompt(lines),
		),
	);
	if (!operations) throw new Error("Memory extraction reply was not valid JSON");

	const created: ExtractResult["created"] = [];
	const deleted: ExtractResult["deleted"] = [];

	for (const op of operations.filter((item) => item.operation === "delete")) {
		if (!op.content.trim()) continue;
		const removed = await deleteMemoriesByQuery({
			store: options.store,
			query: op.content,
			complete,
			embed: options.embed,
			embeddingModel: options.embeddingModel,
			projectPath: options.projectPath,
			archivedBy: "extract",
		});
		for (const memory of removed) deleted.push({ id: memory.id, content: memory.content });
	}

	for (const op of operations.filter((item) => item.operation === "add")) {
		const result = await addMemoryWithDedup({
			store: options.store,
			content: op.content,
			complete,
			embed: options.embed,
			embeddingModel: options.embeddingModel,
			sessionId: options.sessionId,
			messageId: options.messageId,
			metadata: {
				source: "chat",
				durability: op.durability,
				importance: 0.5,
				originAnchors: anchors,
				...(options.projectPath ? { projectPath: options.projectPath, projectName: options.projectName } : {}),
			},
		});
		if (result.memory) created.push({ id: result.memory.id, content: result.memory.content });
	}

	await cleanupTemporaryMemories({
		store: options.store,
		conversationText: lines.join("\n\n"),
		complete,
		embed: options.embed,
		deleted,
		embeddingModel: options.embeddingModel,
		projectPath: options.projectPath,
	});

	return { created, deleted };
}

async function cleanupTemporaryMemories(options: {
	store: MemoryStore;
	conversationText: string;
	complete: Completer;
	embed: Embedder | null;
	deleted: ExtractResult["deleted"];
	embeddingModel?: string;
	projectPath?: string;
}): Promise<void> {
	const related = await findCandidates(options.store, options.conversationText, options.embed, 20, 0.3, {
		embeddingModel: options.embeddingModel,
		projectPath: options.projectPath,
	});
	const temporary = related.filter((memory) => memory.metadata.durability === "temporary");
	if (temporary.length === 0) return;
	const now = new Date();
	const memoryList = temporary
		.map((memory) => `- id: "${memory.id}", created: "${memory.createdAt}", content: "${memory.content}"`)
		.join("\n");
	const prompt = `Current date and time: ${now.toISOString()}

Current conversation context:
${options.conversationText}

Temporary memories:
${memoryList}`;
	try {
		const allowed = new Set(temporary.map((memory) => memory.id));
		const ids = parseIdArray(await options.complete(TEMPORARY_MEMORY_CLEANUP_PROMPT, prompt));
		if (!ids) return;
		for (const id of ids) {
			if (!allowed.has(id)) continue;
			const memory = options.store.getMemory(id);
			if (!memory || memory.metadata.durability !== "temporary") continue;
			if (options.store.archiveMemories([id], "manual", "extract") > 0) {
				options.deleted.push({ id: memory.id, content: memory.content });
			}
		}
	} catch {
		/* cleanup is best-effort */
	}
}
