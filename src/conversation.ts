import type { ConversationTurn } from "./extract.ts";
import { hostTimeZone } from "./chronology.ts";

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (!block || typeof block !== "object") return "";
			const row = block as { type?: string; text?: string };
			return row.type === "text" && typeof row.text === "string" ? row.text : "";
		})
		.filter(Boolean)
		.join("\n")
		.trim();
}

export function turnsFromEntries(
	entries: Array<{ type: string; id: string; timestamp: string; message?: { role?: string; content?: unknown; timestamp?: number } }>,
): ConversationTurn[] {
	const zone = hostTimeZone();
	const turns: ConversationTurn[] = [];
	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message) continue;
		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = textFromContent(entry.message.content) || (role === "assistant" ? "(tool call)" : "");
		if (!text) continue;
		const sentAt =
			typeof entry.message.timestamp === "number"
				? new Date(entry.message.timestamp).toISOString()
				: entry.timestamp;
		turns.push({ id: entry.id, role, text, sentAt, timeZone: zone });
	}
	return turns;
}

export function lastAssistantId(
	entries: Array<{ type: string; id: string; message?: { role?: string } }>,
): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message" && entry.message?.role === "assistant") return entry.id;
	}
	return undefined;
}
