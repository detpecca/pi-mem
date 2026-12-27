import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { addMemoryWithDedup, deleteMemoriesByQuery, extractFromConversation } from "../src/extract.ts";
import { assistantText } from "../src/llm.ts";
import { retrieveMemories, searchMemories } from "../src/retrieve.ts";
import { rebuildEmbeddings } from "../src/sleep.ts";
import { MemoryStore } from "../src/store.ts";

function tempStore(): MemoryStore {
	const dir = mkdtempSync(join(tmpdir(), "pi-mem-"));
	return new MemoryStore(join(dir, "memory.db"));
}

describe("review fixes", () => {
	it("falls back to word search after the embedding model changes", async () => {
		const store = tempStore();
		store.addMemory("这个仓库使用 pnpm 作为包管理器", {
			embedding: [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		store.addMemory("User likes Go", {
			embedding: [0, 1],
			embeddingModel: "openai/text-embedding-3-large",
		});
		const result = await retrieveMemories({
			store,
			config: DEFAULT_CONFIG,
			query: "包管理器是什么",
			complete: null,
			embed: async () => [0, 1],
			embeddingModel: "openai/text-embedding-3-large",
		});
		assert.equal(result.mode, "words");
		assert.match(result.context, /pnpm/);
		assert.equal(store.needsRebuild("openai/text-embedding-3-large"), true);
		store.close();
	});

	it("keeps vector retrieval when only some memories lack embeddings", async () => {
		const store = tempStore();
		store.addMemory("User prefers tabs for indentation", {
			embedding: [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		store.addMemory("这个仓库使用 pnpm 作为包管理器", {
			metadata: { durability: "permanent" },
		});
		assert.equal(store.hasStaleEmbeddings("openai/text-embedding-3-small"), false);
		assert.equal(store.hasMissingEmbeddings("openai/text-embedding-3-small"), true);
		const result = await retrieveMemories({
			store,
			config: { ...DEFAULT_CONFIG, queryRewriting: false },
			query: "indentation style",
			complete: null,
			embed: async () => [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		assert.equal(result.mode, "vector");
		assert.match(result.context, /tabs/);
		store.close();
	});

	it("archives extracted deletions instead of hard-deleting them", async () => {
		const store = tempStore();
		const memory = store.addMemory("用户喜欢喝咖啡", { metadata: { durability: "permanent" } });
		const complete = async (_system: string, user: string) => {
			if (user.includes("Extract memories")) {
				return '[{"operation":"delete","content":"用户喜欢喝咖啡"}]';
			}
			if (user.includes("which") || user.includes("Which memories should be deleted")) return "[1]";
			return "[]";
		};
		const result = await extractFromConversation({
			store,
			config: { ...DEFAULT_CONFIG, toolModel: "openai/gpt-4o-mini" },
			turns: [
				{ id: "u1", role: "user", text: "忘掉我喜欢喝咖啡", sentAt: "2026-12-26T00:00:00.000Z", timeZone: "UTC" },
				{ id: "a1", role: "assistant", text: "好的。", sentAt: "2026-12-26T00:00:01.000Z", timeZone: "UTC" },
			],
			complete,
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
			sessionId: "s1",
			messageId: "a1",
		});
		assert.equal(result.deleted[0]?.id, memory.id);
		assert.equal(store.getMemory(memory.id), null);
		assert.equal(store.listArchive(10)[0]?.originalId, memory.id);
		store.close();
	});

	it("does not delete memories when the delete judge fails", async () => {
		const store = tempStore();
		store.addMemory("用户喜欢喝咖啡");
		const deleted = await deleteMemoriesByQuery({
			store,
			query: "咖啡",
			complete: async () => {
				throw new Error("timeout");
			},
			embed: null,
		});
		assert.equal(deleted.length, 0);
		assert.equal(store.countMemories(), 1);
		store.close();
	});

	it("keeps old embeddings if rebuild fails midway", async () => {
		const store = tempStore();
		store.addMemory("one", { embedding: [1, 0, 0], embeddingModel: "old/model" });
		store.addMemory("two", { embedding: [0, 1, 0], embeddingModel: "old/model" });
		let calls = 0;
		await assert.rejects(() =>
			rebuildEmbeddings({
				store,
				embeddingModel: "new/model",
				embed: async () => {
					calls++;
					if (calls > 1) throw new Error("rate limited");
					return [1, 0];
				},
			}),
		);
		const remainingOld = store.allMemories().filter((memory) => store.getEmbedding(memory.id)?.length === 3);
		assert.equal(remainingOld.length, 1);
		assert.equal(store.needsRebuild("new/model"), true);
		store.close();
	});

	it("claims a turn once even if extraction is requested twice", async () => {
		const store = tempStore();
		let calls = 0;
		const complete = async () => {
			calls++;
			return '[{"operation":"add","content":"用户偏好 pnpm","durability":"permanent"}]';
		};
		const turns = [
			{ id: "u1", role: "user" as const, text: "请记住我用 pnpm", sentAt: "2026-12-26T00:00:00.000Z", timeZone: "UTC" },
			{ id: "a1", role: "assistant" as const, text: "好的", sentAt: "2026-12-26T00:00:01.000Z", timeZone: "UTC" },
		];
		const options = {
			store,
			config: { ...DEFAULT_CONFIG, toolModel: "openai/gpt-4o-mini" },
			turns,
			complete,
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
			sessionId: "s1",
			messageId: "a1",
		};
		const [first, second] = await Promise.all([extractFromConversation(options), extractFromConversation(options)]);
		assert.equal(first.created.length + second.created.length, 1);
		assert.equal(store.countMemories(), 1);
		assert.ok(calls >= 1);
		store.close();
	});

	it("releases an extraction claim when the tool model aborts or returns invalid JSON", async () => {
		assert.throws(() => assistantText({ content: [], stopReason: "aborted" }));
		const store = tempStore();
		const turns = [
			{ id: "u1", role: "user" as const, text: "请记住我用 pnpm", sentAt: "2026-12-26T00:00:00.000Z", timeZone: "UTC" },
			{ id: "a1", role: "assistant" as const, text: "好的", sentAt: "2026-12-26T00:00:01.000Z", timeZone: "UTC" },
		];
		await assert.rejects(() =>
			extractFromConversation({
				store,
				config: { ...DEFAULT_CONFIG, toolModel: "openai/gpt-4o-mini" },
				turns,
				complete: async () => "not json {{{",
				embed: null,
				embeddingModel: "openai/text-embedding-3-small",
				sessionId: "s1",
				messageId: "a1",
			}),
		);
		assert.equal(store.wasExtracted("s1", "a1"), false);
		const retry = await extractFromConversation({
			store,
			config: { ...DEFAULT_CONFIG, toolModel: "openai/gpt-4o-mini" },
			turns,
			complete: async (_system, user) =>
				user.includes("Extract memories")
					? '[{"operation":"add","content":"用户偏好 pnpm","durability":"permanent"}]'
					: '{"isDuplicate": false}',
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
			sessionId: "s1",
			messageId: "a1",
		});
		assert.equal(retry.created.length, 1);
		store.close();
	});

	it("finds memories that lack embeddings during delete candidate search", async () => {
		const store = tempStore();
		store.addMemory("用户喜欢喝咖啡");
		const deleted = await deleteMemoriesByQuery({
			store,
			query: "咖啡",
			complete: async () => "[1]",
			embed: null,
		});
		assert.equal(deleted.length, 1);
		store.close();
	});

	it("keeps a keyword-only memory even when vector hits fill the limit", async () => {
		const store = tempStore();
		for (let i = 0; i < 5; i++) {
			store.addMemory(`vector filler ${i}`, {
				embedding: [1, 0, 0],
				embeddingModel: "openai/text-embedding-3-small",
			});
		}
		store.addMemory("user prefers tabs for indentation");
		const hits = await searchMemories({
			store,
			config: DEFAULT_CONFIG,
			query: "tabs indentation",
			embed: async () => [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
			limit: 5,
		});
		assert.ok(hits.some((memory) => memory.content.includes("tabs for indentation")));
		store.close();
	});

	it("keeps vector hits when a missing-embedding memory exists", async () => {
		const store = tempStore();
		for (let i = 0; i < 5; i++) {
			store.addMemory(`semantic only memory ${i} zzqx`, {
				embedding: [1, 0, 0],
				embeddingModel: "openai/text-embedding-3-small",
			});
		}
		store.addMemory("unrelated note without vector");
		for (let i = 0; i < 5; i++) {
			store.addMemory(`rust ownership decoy ${i}`);
		}
		const result = await retrieveMemories({
			store,
			config: { ...DEFAULT_CONFIG, queryRewriting: false, maxRetrievedMemories: 5 },
			query: "rust ownership",
			complete: null,
			embed: async () => [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		assert.equal(result.mode, "vector");
		assert.ok(result.used.some((memory) => memory.content.includes("semantic only memory")));
		store.close();
	});

	it("does not mark a turn extracted when dedup fails", async () => {
		const store = tempStore();
		store.addMemory("用户偏好 pnpm 作为包管理器");
		const turns = [
			{ id: "u1", role: "user" as const, text: "请记住我喜欢使用 pnpm", sentAt: "2026-12-26T00:00:00.000Z", timeZone: "UTC" },
			{ id: "a1", role: "assistant" as const, text: "好的", sentAt: "2026-12-26T00:00:01.000Z", timeZone: "UTC" },
		];
		await assert.rejects(() =>
			extractFromConversation({
				store,
				config: { ...DEFAULT_CONFIG, toolModel: "openai/gpt-4o-mini" },
				turns,
				complete: async (_system, user) =>
					user.includes("Extract memories")
						? '[{"operation":"add","content":"用户喜欢使用 pnpm","durability":"permanent"}]'
						: "not json",
				embed: null,
				embeddingModel: "openai/text-embedding-3-small",
				sessionId: "s1",
				messageId: "a1",
			}),
		);
		assert.equal(store.wasExtracted("s1", "a1"), false);
		assert.equal(store.countMemories(), 1);
		store.close();
	});

	it("keeps more than one keyword-only delete candidate", async () => {
		const store = tempStore();
		for (let i = 0; i < 10; i++) {
			store.addMemory(`pnpm vector candidate ${i}`, {
				embedding: [1, 0, 0],
				embeddingModel: "openai/text-embedding-3-small",
			});
		}
		store.addMemory("这个仓库使用 pnpm 作为包管理器");
		store.addMemory("pnpm 安装命令不要用 npm");
		const deleted = await deleteMemoriesByQuery({
			store,
			query: "pnpm",
			complete: async (_system, user) => {
				const first = user.includes("这个仓库使用 pnpm 作为包管理器");
				const second = user.includes("pnpm 安装命令不要用 npm");
				assert.equal(first && second, true);
				return "[9, 10]";
			},
			embed: async () => [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		assert.equal(deleted.length, 2);
		store.close();
	});

	it("lets a keyword-only memory win when retrieval limit is 1", async () => {
		const store = tempStore();
		store.addMemory("embedded tabs memory", {
			embedding: [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		store.addMemory("user prefers tabs for indentation");
		const hits = await searchMemories({
			store,
			config: DEFAULT_CONFIG,
			query: "tabs indentation",
			embed: async () => [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
			limit: 1,
		});
		assert.equal(hits[0]?.content, "user prefers tabs for indentation");
		store.close();
	});

	it("keeps the stronger vector hit when retrieval limit is 1", async () => {
		const store = tempStore();
		store.addMemory("semantic best match about rust ownership and borrowing", {
			embedding: [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		store.addMemory("notes about rust ownership");
		const hits = await searchMemories({
			store,
			config: DEFAULT_CONFIG,
			query: "rust ownership",
			embed: async () => [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
			limit: 1,
		});
		assert.equal(hits[0]?.content, "semantic best match about rust ownership and borrowing");
		store.close();
	});

	it("stores a memory from a single extraction JSON array", async () => {
		const store = tempStore();
		const result = await extractFromConversation({
			store,
			config: { ...DEFAULT_CONFIG, toolModel: "openai/gpt-4o-mini" },
			turns: [
				{ id: "u1", role: "user", text: "请记住我用 pnpm", sentAt: "2026-12-26T00:00:00.000Z", timeZone: "UTC" },
				{ id: "a1", role: "assistant", text: "好的", sentAt: "2026-12-26T00:00:01.000Z", timeZone: "UTC" },
			],
			complete: async (_system, user) => {
				if (user.includes("Extract memories")) {
					return '[{"operation":"add","content":"用户偏好 pnpm","durability":"permanent"}]';
				}
				return '{"isDuplicate": false}';
			},
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
			sessionId: "s1",
			messageId: "a1",
		});
		assert.equal(result.created[0]?.content, "用户偏好 pnpm");
		store.close();
	});

	it("archives the temporary memory id from the cleanup JSON array", async () => {
		const store = tempStore();
		const memory = store.addMemory("interview tomorrow about rust", { metadata: { durability: "temporary" } });
		const result = await extractFromConversation({
			store,
			config: { ...DEFAULT_CONFIG, toolModel: "openai/gpt-4o-mini" },
			turns: [
				{ id: "u1", role: "user", text: "the interview tomorrow is done", sentAt: "2026-12-26T00:00:00.000Z", timeZone: "UTC" },
				{ id: "a1", role: "assistant", text: "noted", sentAt: "2026-12-26T00:00:01.000Z", timeZone: "UTC" },
			],
			complete: async (_system, user) => {
				if (user.includes("Extract memories")) return '["NO_MEMORY"]';
				if (user.includes("Temporary memories")) return `["${memory.id}"]`;
				return '{"isDuplicate": false}';
			},
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
			sessionId: "s1",
			messageId: "a1",
		});
		assert.equal(result.deleted[0]?.id, memory.id);
		assert.equal(store.getMemory(memory.id), null);
		store.close();
	});

	it("skips exact duplicate adds even without a tool model", async () => {
		const store = tempStore();
		const first = await addMemoryWithDedup({
			store,
			content: "User likes Go",
			complete: null,
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
		});
		const second = await addMemoryWithDedup({
			store,
			content: "User likes Go",
			complete: null,
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
		});
		assert.ok(first.memory);
		assert.equal(second.skipped, true);
		assert.equal(store.countMemories(), 1);
		store.close();
	});
});
