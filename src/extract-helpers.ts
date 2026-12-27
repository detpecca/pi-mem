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

// Alma takes the JSON span from the reply and parses it. The tool model is asked to return only JSON.
export function parseMemoryOperations(text: string): ParsedMemoryOp[] | null {
	const arrayMatch = text.match(/\[[\s\S]*\]/);
	if (!arrayMatch) return null;
	try {
		const parsed = JSON.parse(arrayMatch[0]) as unknown;
		if (!Array.isArray(parsed)) return null;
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
	} catch {
		return null;
	}
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
	const match = text.match(/\{[\s\S]*\}/);
	if (!match) return null;
	try {
		const parsed = JSON.parse(match[0]) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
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
	const match = text.match(/\[[\s\S]*?\]/);
	if (!match) return null;
	try {
		const parsed = JSON.parse(match[0]) as unknown;
		if (!Array.isArray(parsed)) return null;
		return parsed.filter((id): id is string => typeof id === "string");
	} catch {
		return null;
	}
}
