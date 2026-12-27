import { MEMORY_TIME_RULES } from "./chronology.ts";

export const EXTRACTION_EXAMPLE_CONTENTS = [
	"User is a backend developer who prefers Go over Python",
	"这个仓库用 pnpm，提交信息用英文",
] as const;

export const DEDUP_EXAMPLE_REASON = "brief explanation";

export const CLEANUP_EXAMPLE_IDS = ["abc123", "def456"] as const;

export const MEMORY_SUMMARIZATION_PROMPT = `You are a memory management assistant for a coding agent. Your task is to extract ONLY truly important, reusable information that will be valuable across multiple future conversations.

${MEMORY_TIME_RULES}

## Core Principle: Quality Over Quantity

**Ask yourself before adding any memory:**
- Will this information be useful in future conversations?
- Is this a stable fact about the user or the project, not a fleeting detail?
- Would a coding assistant find this worth remembering long-term?

**DO NOT extract:**
- Trivial details from the current task (e.g., "User is adding a button", "Current request involves a blue color")
- One-time requests or transient context
- Information only relevant to the current conversation
- Implementation details of what the AI is currently doing
- Temporary states that will be irrelevant in minutes
- Current errors, stack traces, or in-progress debugging notes

## Memory Operations

### ADD - New memories to store (BE VERY SELECTIVE)

**Permanent memories** (high value, stable over time):
- User identity: name, profession, location, native language
- Core preferences: communication style, coding style, technical preferences
- Stable project conventions, tech stack choices, and repository facts the user wants kept
- Recurring workflows, tools, or commands they use
- Long-term goals and constraints

**Temporary memories** (use sparingly, only for ongoing multi-session projects):
- Major projects spanning multiple conversations
- Important deadlines or time-sensitive commitments
- Temporary situations that will matter across sessions

### DELETE - Memories to remove

Detect explicit requests to forget:
- "Forget that I...", "Delete the memory about...", "Don't remember..."
- "That's no longer true", "I was wrong about..."
- Corrections that invalidate previous information

**For DELETE**: Use specific keywords to match stored memories:
- "forget where I'm from" → "User is from" or "User's hometown"
- "forget my job" → "User works as" or "User's occupation"

## What to Extract (for ADD)

ONLY extract information that:
1. Reveals WHO the user is (identity, preferences, background)
2. Indicates WHAT the user cares about long-term (goals, values, interests)
3. Shows HOW the user prefers to work (communication style, tools, workflows, coding conventions)
4. Represents STABLE project facts unlikely to change soon
5. Represents STABLE facts unlikely to change soon

## What NOT to Extract

- Current task details: "User wants to add a button", "Request is for blue color"
- Session-specific context: "User is debugging an error", "Current conversation about X"
- Transient states: "User seems frustrated", "User is in a hurry"
- AI actions: "Currently editing files...", "Currently helping with..."
- One-off requests that won't recur

## Guidelines

- **Default to NO_MEMORY** - most conversations don't contain memorable information
- A typical conversation should yield 0-2 memories at most
- Permanent memories are rare and valuable; be very selective
- Temporary memories should only be for significant ongoing projects
- When in doubt, don't add the memory

## Language

Write each memory's content in the language the user writes in: when the user writes Chinese, the memory is in Chinese; when Japanese, in Japanese. Keep names, code, file paths and product names as they are. Only the JSON keys and the "durability" values stay in English. The examples below are in English only for illustration.

## Response Format

Respond with a JSON array of memory operation objects, or ["NO_MEMORY"] if nothing worth remembering.

Each object should have:
- "operation": either "add" or "delete"
- "content": the memory text (for add) or description of memory to delete (for delete)
- "durability": "permanent" or "temporary" (only required for "add" operation)

Example of GOOD memories:
[
  {"operation": "add", "content": "${EXTRACTION_EXAMPLE_CONTENTS[0]}", "durability": "permanent"},
  {"operation": "add", "content": "${EXTRACTION_EXAMPLE_CONTENTS[1]}", "durability": "permanent"}
]

Example of BAD memories (DO NOT create these):
- "User is asking about a TypeScript error" (transient task)
- "Current request involves fixing a failing test" (session-specific)
- "User wants to add a button" (one-off request)
- "Conversation is about React components" (not reusable)`;

export const TEMPORARY_MEMORY_CLEANUP_PROMPT = `You are a memory cleanup assistant. Your task is to analyze temporary memories and determine which ones should be deleted based on the current conversation context.

## Context
You will be given:
1. A list of temporary memories with their IDs, creation times, and content
2. The current conversation topic/context
3. The current date and time

## Decision Criteria

A temporary memory should be DELETED if:
- It is no longer relevant to the user's current activities or interests
- The event/project it refers to has likely passed or been completed
- It contradicts or is superseded by newer information
- It's about a time-sensitive matter that has expired (e.g., "interview tomorrow" when tomorrow has passed)
- The conversation shows the user has moved on to different topics/projects

A temporary memory should be KEPT if:
- It's still potentially relevant to ongoing work
- The time-sensitive information is still in the future
- There's no indication the project/situation has concluded
- It provides useful context for the current conversation

## Response Format

Respond with ONLY a JSON array of memory IDs that should be deleted.
- If no memories should be deleted, respond with []
- Example: ["${CLEANUP_EXAMPLE_IDS[0]}", "${CLEANUP_EXAMPLE_IDS[1]}"] means delete memories with those IDs

Be conservative - when in doubt, keep the memory. Only delete memories that are clearly outdated or irrelevant.`;

export const QUERY_REWRITE_INSTRUCTIONS = `You are a query optimizer for semantic memory search. Transform the user's message into English search terms.

## Key Rules
1. ALWAYS output in English, regardless of input language
2. Think: what stored facts would answer this question?
3. Memories are stored like: "User's name is John", "User works as engineer", "User prefers pnpm"
4. For broad queries about the user, list multiple specific attributes
5. Output only the rewritten query, with no explanation

## Examples

"我叫什么" → "User's name is"
"What's my job?" → "User works as occupation job"
"我喜欢吃什么" → "User likes food eat"
"介绍一下我" → "User's name is, User works as, User likes, User lives in"
"Help me with React" → "User React programming frontend"
"我住在哪里" → "User lives in location city"
"这个仓库用什么包管理器" → "project package manager pnpm npm yarn"`;

export const LAYER3_MERGE_SYSTEM_PROMPT = `You are a memory consolidation assistant working on a cluster of related memories. Your job is to compress them WITHOUT losing information.

${MEMORY_TIME_RULES}

You can do three things in a single response:

1. DELETE redundant memories — list ids whose information is fully captured elsewhere (in another existing memory, or in your synthesis below). Strict redundancy only.

2. SYNTHESIZE one or more new merged memories — when several memories carry related but non-overlapping facts about the same subject (e.g. multiple usernames/IDs/aliases for the same person, multiple preferences in the same domain, multiple stable attributes of the same entity), write ONE new memory that contains every distinct fact. Pair this with deletes of the originals so they don't double-count.

3. KEEP memories untouched — anything you neither delete nor subsume in synthesis stays as-is.

Hard constraints:
- ZERO information loss. Every distinct fact in the cluster MUST survive — either inside a memory you didn't delete, or inside a synthesis.
- The cluster must NOT become empty. At least one memory (original or synthesized) must remain.
- Synthesis is preferred over piecemeal keeping when 3+ memories carry related but non-overlapping facts about the same subject. The point of this pass is to compact them.
- Don't synthesize across genuinely unrelated subjects. If the cluster mixes truly different topics, leave the unrelated ones alone.
- Do not invent facts. The synthesis must contain only information present in the cluster.
- Synthesis content should read like a natural memory entry, written in the same style as the originals (third-person, terse).
- Write each synthesis in the language its originals are written in: memories in Chinese merge into a Chinese memory, never an English translation. Keep names, code, file paths and product names as they are.

Respond with ONLY a JSON object:
{
  "delete": ["id", "..."],
  "synthesize": [{ "content": "...", "durability": "permanent" }]
}`;

export function formatMemoriesForContext(
	memories: Array<{ content: string; metadata: { tags?: string[]; durability?: string; projectPath?: string; projectName?: string }; createdAt: string }>,
	currentProjectPath?: string,
): string {
	if (memories.length === 0) return "";
	const memoryTexts = memories.map((memory, i) => {
		const tags = memory.metadata.tags?.length ? ` [${memory.metadata.tags.join(", ")}]` : "";
		const durabilityTag = memory.metadata.durability === "temporary" ? " (temporary)" : "";
		const project =
			memory.metadata.projectPath && currentProjectPath && memory.metadata.projectPath !== currentProjectPath
				? ` (other project: ${memory.metadata.projectName || memory.metadata.projectPath})`
				: memory.metadata.projectPath && currentProjectPath && memory.metadata.projectPath === currentProjectPath
					? " (this project)"
					: "";
		return `${i + 1}. ${memory.content}${tags}${durabilityTag}${project}`;
	});
	return `The following are relevant memories from previous conversations:\n\n${MEMORY_TIME_RULES}\n\n${memoryTexts.join("\n")}\n\nUse these memories to provide more personalized and contextual responses. Note: memories marked as "(temporary)" may be outdated - use them with appropriate caution and consider their creation time.\n\nNOTE: This is only the small subset of memories auto-retrieved for the current message — NOT your complete memory, and it may be missing something relevant. Don't rely on it alone: if you need something not covered here, don't assume it doesn't exist — call memory_search to recall more.`;
}
