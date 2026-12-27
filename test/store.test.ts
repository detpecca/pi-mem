import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MemoryStore } from "../src/store.ts";
import { MemorySleep } from "../src/sleep.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";

function tempStore(): MemoryStore {
	const dir = mkdtempSync(join(tmpdir(), "pi-mem-"));
	return new MemoryStore(join(dir, "memory.db"));
}

describe("MemoryStore", () => {
	it("stores, searches, archives and restores memories", () => {
		const store = tempStore();
		const first = store.addMemory("User prefers pnpm", {
			metadata: { source: "manual", durability: "permanent", projectPath: "/repo/a" },
			embedding: [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		store.addMemory("User lives in Shanghai", {
			metadata: { source: "chat", durability: "permanent", projectPath: "/repo/b" },
			embedding: [0, 1, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		const hits = store.searchByVector([0.9, 0.1, 0], { limit: 5, threshold: 0.1, projectPath: "/repo/a" });
		assert.equal(hits[0]?.id, first.id);
		const words = store.searchByWords("pnpm", { limit: 5, projectPath: "/repo/a" });
		assert.equal(words[0]?.id, first.id);
		store.archiveMemories([first.id], "manual", "test");
		assert.equal(store.getMemory(first.id), null);
		const archived = store.listArchive(10)[0];
		assert.ok(archived);
		const restored = store.restoreArchive(archived.id);
		assert.equal(restored?.content, "User prefers pnpm");
		store.close();
	});

	it("finds exact duplicates and expired temporary memories", () => {
		const store = tempStore();
		store.addMemory("User likes Go", { metadata: { durability: "permanent" } });
		store.addMemory("User likes Go", { metadata: { durability: "permanent" } });
		store.addMemory("Interview tomorrow", {
			metadata: { durability: "temporary", expiresAt: "2020-01-01T00:00:00.000Z" },
		});
		assert.equal(store.findExactDuplicateGroups().length, 1);
		assert.equal(store.findExpiredTemporary(30).length, 1);
		store.close();
	});

	it("keeps same-text memories from different projects", () => {
		const store = tempStore();
		store.addMemory("Use pnpm for installs", { metadata: { projectPath: "/repo/a" } });
		store.addMemory("Use pnpm for installs", { metadata: { projectPath: "/repo/b" } });
		assert.equal(store.findExactDuplicateGroups().length, 0);
		store.close();
	});

	it("does not treat mixed embedding models as rebuilt", () => {
		const store = tempStore();
		const first = store.addMemory("User prefers pnpm", {
			embedding: [1, 0, 0],
			embeddingModel: "openai/text-embedding-3-small",
		});
		store.addMemory("User likes Go", {
			embedding: [0, 1],
			embeddingModel: "openai/text-embedding-3-large",
		});
		assert.equal(store.needsRebuild("openai/text-embedding-3-large"), true);
		const hits = store.searchByVector([0, 1], {
			limit: 5,
			threshold: 0.1,
			embeddingModel: "openai/text-embedding-3-large",
		});
		assert.equal(hits.length, 1);
		assert.notEqual(hits[0]?.id, first.id);
		store.close();
	});

	it("skips non-numeric embeddings during sleep reads", () => {
		const store = tempStore();
		const memory = store.addMemory("broken vector");
		store.db.prepare("INSERT INTO memory_embeddings (memory_id, embedding, model, dims) VALUES (?, ?, ?, ?)").run(
			memory.id,
			JSON.stringify([1, "x"]),
			"test/model",
			2,
		);
		assert.equal(store.allEmbeddings().length, 0);
		store.close();
	});

	it("matches memories by id prefix", () => {
		const store = tempStore();
		const memory = store.addMemory("User prefers pnpm");
		assert.equal(store.findByIdPrefix(memory.id.slice(0, 8))[0]?.id, memory.id);
		store.close();
	});
});

describe("MemorySleep projects", () => {
	it("does not merge near-duplicate memories from different projects", async () => {
		const store = tempStore();
		store.addMemory("Use pnpm for installs", {
			metadata: { durability: "permanent", projectPath: "/repo/a" },
			embedding: [1, 0, 0],
			embeddingModel: "test/model",
		});
		store.addMemory("Use pnpm for installs please", {
			metadata: { durability: "permanent", projectPath: "/repo/b" },
			embedding: [0.99, 0.01, 0],
			embeddingModel: "test/model",
		});
		const sleep = new MemorySleep(
			store,
			() => DEFAULT_CONFIG,
			() => null,
			() => null,
		);
		const run = await sleep.run("manual");
		assert.equal(run.status, "completed");
		assert.equal(store.countMemories(), 2);
		store.close();
	});
});

describe("MemorySleep", () => {
	it("archives exact duplicates and expired temporary memories", async () => {
		const store = tempStore();
		store.addMemory("User likes Go", { metadata: { durability: "permanent", importance: 0.9 } });
		store.addMemory("User likes Go", { metadata: { durability: "permanent", importance: 0.1 } });
		store.addMemory("Old temporary note", {
			metadata: { durability: "temporary", expiresAt: "2020-01-01T00:00:00.000Z" },
		});
		const sleep = new MemorySleep(
			store,
			() => DEFAULT_CONFIG,
			() => null,
			() => null,
		);
		const run = await sleep.run("manual");
		assert.equal(run.status, "completed");
		assert.equal(run.archivedExact, 1);
		assert.equal(run.archivedExpired, 1);
		assert.equal(store.countMemories(), 1);
		store.close();
	});
});
