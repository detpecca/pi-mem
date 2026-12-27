import { validatedMemoryAnchors } from "./chronology.ts";
import { normalizeMemoryContent } from "./sleep-helpers.ts";
import type { MemoryDurability, ParsedMemoryOp } from "./types.ts";

export function formatExtractionPrompt(lines: string[]): string {
	if (lines.length <= 2) {
		return `Extract memories from this conversation:\n\n${lines.join("\n\n")}`;
	}
	const split = lines.length - 2;
	return [
		"Extract memories from this conversation.",
		"## Prior Context (for reference only — already processed in an earlier turn; do not re-extract facts stated only here)",
		lines.slice(0, split).join("\n\n"),
		"## Latest Turn (extract new memories or delete requests only from this turn)",
		lines.slice(split).join("\n\n"),
	].join("\n\n");
}

export function findSlidingWindowExactDuplicate<T extends { content: string; metadata: unknown }>(
	content: string,
	metadata: unknown,
	candidates: T[],
): { candidate: T; index: number } | null {
	const normalizedNew = normalizeMemoryContent(content);
	if (!normalizedNew || !metadata || typeof metadata !== "object") return null;
	const newAnchors = validatedMemoryAnchors((metadata as Record<string, unknown>).originAnchors);
	if (newAnchors.length === 0) return null;
	const newAnchorIds = new Set(newAnchors.map((anchor) => anchor.messageId));
	for (let i = 0; i < candidates.length; i++) {
		const candidate = candidates[i];
		if (normalizeMemoryContent(candidate.content) !== normalizedNew) continue;
		const candMeta =
			candidate.metadata && typeof candidate.metadata === "object" ? (candidate.metadata as Record<string, unknown>) : null;
		if (!candMeta) continue;
		const candAnchors = validatedMemoryAnchors(candMeta.originAnchors);
		if (candAnchors.some((anchor) => newAnchorIds.has(anchor.messageId))) {
			return { candidate, index: i };
		}
	}
	return null;
}

function extractJsonSlice(text: string, start: number): string | null {
	const stack: string[] = [];
	let inString = false;
	let escape = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escape) escape = false;
			else if (ch === "\\") escape = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === "[" || ch === "{") stack.push(ch);
		else if (ch === "]" || ch === "}") {
			const open = stack.pop();
			if ((ch === "]" && open !== "[") || (ch === "}" && open !== "{")) return null;
			if (stack.length === 0) return text.slice(start, i + 1);
		}
	}
	return null;
}

function scanJsonValues(text: string): unknown[] {
	const values: unknown[] = [];
	for (let i = 0; i < text.length; i++) {
		if (text[i] !== "[" && text[i] !== "{") continue;
		const slice = extractJsonSlice(text, i);
		if (!slice) continue;
		try {
			values.push(JSON.parse(slice));
		} catch {
			/* keep scanning */
		}
	}
	return values;
}

function isStructuredMemoryOps(value: unknown[]): boolean {
	return value.some((item) => Boolean(item && typeof item === "object" && ("content" in item || "operation" in item)));
}

function isNoMemoryArray(value: unknown[]): boolean {
	return value.length === 0 || value.every((item) => item === "NO_MEMORY");
}

function findJsonArray(text: string): unknown[] | null {
	const arrays = scanJsonValues(text).filter((value): value is unknown[] => Array.isArray(value));
	return arrays.find(isStructuredMemoryOps) ?? arrays.find(isNoMemoryArray) ?? null;
}

export function parseMemoryOperations(text: string): ParsedMemoryOp[] | null {
	const parsed = findJsonArray(text);
	if (!parsed) return null;
	return parsed
		.filter((item) => {
			if (typeof item === "string") return item !== "NO_MEMORY";
			if (item && typeof item === "object") return (item as { content?: unknown }).content !== "NO_MEMORY";
			return false;
		})
		.map((item): ParsedMemoryOp | null => {
			if (typeof item === "string") {
				return { content: item, durability: "permanent", operation: "add" };
			}
			if (item && typeof item === "object" && typeof (item as { content?: unknown }).content === "string") {
				const row = item as { content: string; operation?: unknown; durability?: unknown };
				const operation = row.operation === "delete" ? "delete" : "add";
				const durability: MemoryDurability = row.durability === "temporary" ? "temporary" : "permanent";
				return { content: row.content, durability, operation };
			}
			return null;
		})
		.filter((item): item is ParsedMemoryOp => item !== null);
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
	const objects = scanJsonValues(text).filter(
		(value): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value)),
	);
	return objects.find((value) => "isDuplicate" in value) ?? objects[0] ?? null;
}

function findIdArray(text: string): unknown[] | null {
	const arrays = scanJsonValues(text).filter((value): value is unknown[] => Array.isArray(value));
	return arrays.find((value) => value.every((item) => typeof item === "string")) ?? null;
}

export function parseIndexArray(text: string): number[] {
	const match = text.match(/\[[\d,\s]*\]/);
	if (!match) return [];
	try {
		const parsed = JSON.parse(match[0]) as unknown;
		return Array.isArray(parsed) ? parsed.filter((n): n is number => typeof n === "number") : [];
	} catch {
		return [];
	}
}

export function parseIdArray(text: string): string[] | null {
	const parsed = findIdArray(text);
	if (!parsed) return null;
	return parsed.filter((id): id is string => typeof id === "string");
}
