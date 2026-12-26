import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { extractFromConversation } from "../src/extract.ts";
import { retrieveMemories } from "../src/retrieve.ts";
import { MemoryStore } from "../src/store.ts";

function tempStore(): MemoryStore {
	const dir = mkdtempSync(join(tmpdir(), "pi-mem-"));
	return new MemoryStore(join(dir, "memory.db"));
}

describe("retrieve and extract", () => {
	it("retrieves by words when embeddings are unavailable", async () => {
		const store = tempStore();
		store.addMemory("这个仓库使用 pnpm 作为包管理器", { metadata: { durability: "permanent" } });
		const result = await retrieveMemories({
			store,
			config: DEFAULT_CONFIG,
			query: "包管理器是什么",
			complete: null,
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
		});
		assert.equal(result.mode, "words");
		assert.match(result.context, /pnpm/);
		store.close();
	});

	it("extracts memories with the tool model and skips duplicates", async () => {
		const store = tempStore();
		const complete = async (_system: string, user: string) => {
			if (user.includes("Extract memories")) {
				return '[{"operation":"add","content":"用户偏好简洁的代码风格","durability":"permanent"}]';
			}
			return '{"isDuplicate": false}';
		};
		const turns = [
			{
				id: "u1",
				role: "user" as const,
				text: "请记住我喜欢简洁的代码风格",
				sentAt: "2026-12-26T00:00:00.000Z",
				timeZone: "Asia/Shanghai",
			},
			{
				id: "a1",
				role: "assistant" as const,
				text: "好的，我会按这个风格来。",
				sentAt: "2026-12-26T00:00:01.000Z",
				timeZone: "Asia/Shanghai",
			},
		];
		const first = await extractFromConversation({
			store,
			config: { ...DEFAULT_CONFIG, toolModel: "openai/gpt-4o-mini" },
			turns,
			complete,
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
			sessionId: "s1",
			messageId: "a1",
		});
		assert.equal(first.created.length, 1);
		const second = await extractFromConversation({
			store,
			config: { ...DEFAULT_CONFIG, toolModel: "openai/gpt-4o-mini" },
			turns,
			complete,
			embed: null,
			embeddingModel: "openai/text-embedding-3-small",
			sessionId: "s1",
			messageId: "a1",
		});
		assert.equal(second.created.length, 0);
		assert.equal(store.countMemories(), 1);
		store.close();
	});
});
