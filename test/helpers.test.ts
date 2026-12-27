import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeConfig, parseModelRef } from "../src/config.ts";
import { formatExtractionPrompt, findSlidingWindowExactDuplicate, parseIdArray, parseJsonObject, parseMemoryOperations } from "../src/extract-helpers.ts";
import { memoryLanguage } from "../src/language.ts";
import { projectRankScore } from "../src/project.ts";
import { formatMemoriesForContext } from "../src/prompts.ts";
import { dailyTimePassed, normalizeMemoryContent, parseMergeResponse, shouldBackOff, splitCluster } from "../src/sleep-helpers.ts";
import { rankByWords } from "../src/words.ts";

describe("config", () => {
	it("parses provider/model refs", () => {
		assert.deepEqual(parseModelRef("openai/gpt-4o-mini"), { provider: "openai", modelId: "gpt-4o-mini" });
		assert.deepEqual(parseModelRef("openai:text-embedding-3-small"), {
			provider: "openai",
			modelId: "text-embedding-3-small",
		});
		assert.equal(parseModelRef("gpt-4o-mini"), null);
	});

	it("keeps tool model optional and embedding defaults", () => {
		const config = normalizeConfig({});
		assert.equal(config.toolModel, undefined);
		assert.equal(config.embedding.model, "text-embedding-3-small");
		assert.equal(config.maxRetrievedMemories, 5);
		assert.equal(config.similarityThreshold, 0.1);
	});
});

describe("language", () => {
	it("detects Chinese user text", () => {
		assert.equal(memoryLanguage("请记住我喜欢简洁的代码风格"), "Chinese");
	});

	it("does not treat English with a few汉字 as Chinese", () => {
		assert.equal(memoryLanguage("Please remember that I prefer concise code"), "");
	});
});

describe("extraction helpers", () => {
	it("separates prior context from the latest turn", () => {
		const prompt = formatExtractionPrompt(["user: a", "assistant: b", "user: c", "assistant: d"]);
		assert.match(prompt, /Prior Context/);
		assert.match(prompt, /Latest Turn/);
		assert.match(prompt, /user: c/);
	});

	it("parses add/delete operations and NO_MEMORY", () => {
		assert.deepEqual(parseMemoryOperations('["NO_MEMORY"]'), []);
		assert.deepEqual(parseMemoryOperations('[{"operation":"add","content":"User likes Go","durability":"permanent"}]'), [
			{ operation: "add", content: "User likes Go", durability: "permanent" },
		]);
	});

	it("does not store a natural-language reply as a memory", () => {
		assert.equal(parseMemoryOperations("Nothing in this conversation is worth remembering."), null);
	});

	it("parses the last valid JSON array in a noisy reply", () => {
		assert.deepEqual(parseMemoryOperations('Notes [draft]: [{"operation":"add","content":"User likes Go","durability":"permanent"}]'), [
			{ operation: "add", content: "User likes Go", durability: "permanent" },
		]);
	});

	it("returns quickly for truncated JSON and ignores a trailing empty array", () => {
		assert.equal(parseMemoryOperations('[{"operation":"add","content":"x"}'), null);
		assert.deepEqual(
			parseMemoryOperations('[{"operation":"add","content":"用户偏好 pnpm","durability":"permanent"}]\n[]'),
			[{ operation: "add", content: "用户偏好 pnpm", durability: "permanent" }],
		);
		assert.deepEqual(parseJsonObject('{"isDuplicate": true, "reason": "same"}\n{"score": 1}'), {
			isDuplicate: true,
			reason: "same",
		});
		assert.equal(parseJsonObject('{"isDuplicate": false'), null);
		assert.deepEqual(
			parseMemoryOperations('Prior context: []\n[{"operation":"add","content":"用户偏好 pnpm","durability":"permanent"}]'),
			[{ operation: "add", content: "用户偏好 pnpm", durability: "permanent" }],
		);
		assert.deepEqual(
			parseMemoryOperations('["NO_MEMORY"]\n[{"operation":"add","content":"用户偏好 pnpm","durability":"permanent"}]'),
			[{ operation: "add", content: "用户偏好 pnpm", durability: "permanent" }],
		);
		assert.deepEqual(
			parseMemoryOperations('Keywords: ["pnpm"]\n[{"operation":"add","content":"用户偏好 pnpm","durability":"permanent"}]'),
			[{ operation: "add", content: "用户偏好 pnpm", durability: "permanent" }],
		);
		assert.deepEqual(parseJsonObject('{"result":{"isDuplicate": true, "reason": "same"}}'), {
			isDuplicate: true,
			reason: "same",
		});
		assert.deepEqual(parseIdArray('{"ids":["temp-1","temp-2"]}'), ["temp-1", "temp-2"]);
	});

	it("treats overlapping exact text as a sliding-window duplicate", () => {
		const metadata = { originAnchors: [{ messageId: "m1", sentAt: "2026-01-01T00:00:00.000Z", timeZone: "UTC" }] };
		const hit = findSlidingWindowExactDuplicate("User likes Go", metadata, [
			{ content: "User likes Go", metadata },
		]);
		assert.ok(hit);
	});
});

describe("words and ranking", () => {
	it("finds Chinese memories by character pairs", () => {
		const hits = rankByWords("包管理器", [
			{ id: "1", content: "这个仓库使用 pnpm 作为包管理器" },
			{ id: "2", content: "User likes coffee" },
		]);
		assert.equal(hits[0]?.id, "1");
	});

	it("boosts the current project and penalizes another", () => {
		assert.ok(projectRankScore(0.5, "/repo/a", "/repo/a") > 0.5);
		assert.ok(projectRankScore(0.5, "/repo/b", "/repo/a") < 0.5);
	});

	it("formats retrieved memories for the prompt section", () => {
		const text = formatMemoriesForContext(
			[{ content: "User prefers pnpm", metadata: { durability: "permanent" }, createdAt: "2026-01-01T00:00:00.000Z" }],
			"/repo",
		);
		assert.match(text, /User prefers pnpm/);
		assert.match(text, /memory_search/);
	});
});

describe("sleep helpers", () => {
	it("normalizes duplicate content", () => {
		assert.equal(normalizeMemoryContent("  User   likes Go\n"), "User likes Go");
	});

	it("parses a merge response and drops unknown ids", () => {
		const parsed = parseMergeResponse('{"delete":["a","zzz"],"synthesize":[{"content":"User is Alex","durability":"permanent"}]}', [
			{ id: "a" },
			{ id: "b" },
		]);
		assert.deepEqual(parsed.deleteIds, ["a"]);
		assert.equal(parsed.synthesize[0]?.content, "User is Alex");
	});

	it("backs off after repeated failures today", () => {
		const today = "2026-12-26";
		const recent = [
			{ status: "failed" as const, startedAt: "2026-12-26T03:00:00" },
			{ status: "failed" as const, startedAt: "2026-12-26T02:00:00" },
			{ status: "failed" as const, startedAt: "2026-12-26T01:00:00" },
		];
		assert.equal(shouldBackOff(recent, today, 3), true);
	});

	it("knows whether the daily sleep time has passed", () => {
		assert.equal(dailyTimePassed(new Date("2026-12-26T03:00:00"), "03:00"), true);
		assert.equal(dailyTimePassed(new Date("2026-12-26T02:59:00"), "03:00"), false);
	});

	it("keeps clustering later pairs after a cluster hits the size limit", () => {
		const pairs = [
			...Array.from({ length: 51 }, (_, i) => ({ a: `a${i}`, b: `a${(i + 1) % 51}`, sim: 0.99 })),
			{ a: "rust-1", b: "rust-2", sim: 0.98 },
		];
		const { groups } = splitCluster(pairs, 50);
		assert.ok(groups.some((group) => group.includes("rust-1") && group.includes("rust-2")));
	});
});
