import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseModelRef } from "./config.ts";
import { lastAssistantId, turnsFromEntries } from "./conversation.ts";
import { describeModels } from "./models.ts";
import { MemoryService } from "./service.ts";

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(message, type);
	else console.log(`[pi-mem] ${message}`);
}

function statusText(service: MemoryService): string {
	const stats = service.store?.stats() ?? { total: 0, auto: 0, manual: 0, chat: 0 };
	const models = describeModels(service.config);
	const lines = [
		`Memory: ${service.config.enabled ? "on" : "off"}${service.paused ? " (paused this session)" : ""}`,
		`Auto-retrieve: ${service.config.autoRetrieve ? "on" : "off"}; auto-summarize: ${service.config.autoSummarize ? "on" : "off"}`,
		`Tool model: ${models.toolModel}`,
		`Embedding: ${models.embedding}${service.needsRebuild() ? " (rebuild needed)" : ""}`,
		`Stored: ${stats.total} (chat ${stats.chat}, manual ${stats.manual}, auto ${stats.auto})`,
	];
	if (!service.config.toolModel) {
		lines.push("Set a cheap tool model with /memory model provider/modelId. Memory LLM work does not use the chat model.");
	}
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	const service = new MemoryService(getAgentDir());

	pi.on("session_start", async (_event, ctx) => {
		try {
			service.open(ctx);
		} catch (error) {
			console.error("[pi-mem] failed to open memory store", error);
		}
	});

	pi.on("session_shutdown", async () => {
		await service.close();
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		if (!service.active() || !service.config.autoRetrieve) return;
		try {
			const result = await service.retrieve(event.prompt, ctx.cwd);
			if (result.context) {
				event.systemPromptOptions.sections.memories = result.context;
			}
		} catch (error) {
			console.error("[pi-mem] retrieval failed", error);
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted) return;
		if (!service.active() || !service.config.autoSummarize) return;
		const entries = ctx.sessionManager.buildContextEntries();
		const turns = turnsFromEntries(entries);
		const sessionId = ctx.sessionManager.getSessionId();
		const messageId = lastAssistantId(entries);
		void service.extract(turns, ctx.cwd, sessionId, messageId).catch((error) => {
			console.error("[pi-mem] extraction failed", error);
		});
	});

	pi.registerTool({
		name: "memory_search",
		label: "Memory Search",
		description:
			"Search long-term memories. Use memory_search when auto-retrieved memories are missing something relevant, or when the user asks what you remember.",
		promptSnippet: "Search stored long-term memories",
		promptGuidelines: [
			"Use memory_search when the auto-retrieved memories do not cover a fact you need.",
			"Use memory_search when the user asks what you remember about them or the project.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "What to look up in long-term memory" }),
			limit: Type.Optional(Type.Number({ description: "Maximum memories to return (1-20)" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!service.active()) {
				return { content: [{ type: "text", text: "Memory is disabled or paused." }], details: { count: 0 } };
			}
			const results = await service.search(params.query, ctx.cwd, params.limit);
			const text =
				results.length === 0
					? "No matching memories."
					: results.map((memory, i) => `${i + 1}. [${memory.id}] (${memory.score.toFixed(3)}) ${memory.content}`).join("\n");
			return { content: [{ type: "text", text }], details: { count: results.length } };
		},
	});

	pi.registerTool({
		name: "memory_operate",
		label: "Memory Operate",
		description: `Manage long-term memories by adding or deleting them.

IMPORTANT: Only use memory_operate when the user EXPLICITLY asks you to:
- Remember something (e.g., "remember that I...", "save this preference")
- Forget something (e.g., "forget that...", "delete the memory about...")
- Update stored information (e.g., "that's no longer true")

Do NOT use memory_operate proactively. Automatic extraction already runs after the turn.`,
		promptSnippet: "Add or delete a long-term memory when the user explicitly asks",
		promptGuidelines: [
			"Use memory_operate only when the user explicitly asks to remember or forget something.",
			"Do not use memory_operate to store ordinary task details from the current turn.",
		],
		parameters: Type.Object({
			operation: StringEnum(["add", "delete"] as const),
			content: Type.String({ description: "Memory text to add, or a description of memories to delete" }),
			durability: Type.Optional(StringEnum(["permanent", "temporary"] as const)),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!service.active()) {
				return { content: [{ type: "text", text: "Memory is disabled or paused." }], details: { skipped: true } };
			}
			if (params.operation === "add") {
				const durability = params.durability === "temporary" ? "temporary" : "permanent";
				const result = await service.add(params.content, ctx.cwd, durability, "manual");
				const text = result.skipped
					? `Memory was not stored: ${result.reason ?? "duplicate"}`
					: `Remembered: ${result.memory?.content ?? params.content}`;
				return { content: [{ type: "text", text }], details: { skipped: result.skipped, id: result.memory?.id } };
			}
			if (!service.config.toolModel) {
				return {
					content: [{ type: "text", text: "Set a memory tool model before forgetting by description." }],
					details: { deleted: [] },
				};
			}
			const deleted = await service.forget(params.content, ctx.cwd);
			const text =
				deleted.length === 0
					? "No matching memories were deleted."
					: `Archived ${deleted.length} memor${deleted.length === 1 ? "y" : "ies"}:\n${deleted.map((memory) => `- ${memory.content}`).join("\n")}`;
			return { content: [{ type: "text", text }], details: { deleted: deleted.map((memory) => memory.id) } };
		},
	});

	pi.registerCommand("memory", {
		description: "Show or manage long-term memory",
		getArgumentCompletions: (prefix) => {
			const items = ["search", "add", "list", "forget", "model", "embed", "rebuild", "sleep", "pause", "resume", "on", "off", "restore"].map(
				(value) => ({ value, label: value }),
			);
			const filtered = items.filter((item) => item.value.startsWith(prefix.trim()));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			service.reloadConfig();
			const trimmed = args.trim();
			const [command, ...rest] = trimmed.split(/\s+/);
			const tail = rest.join(" ").trim();
			try {
				if (!command) {
					notify(ctx, statusText(service));
					return;
				}
				if (command === "on" || command === "off") {
					service.updateConfig({ enabled: command === "on" });
					notify(ctx, `Memory ${command === "on" ? "enabled" : "disabled"}.`);
					return;
				}
				if (command === "pause") {
					service.paused = true;
					notify(ctx, "Memory paused for this session.");
					return;
				}
				if (command === "resume") {
					service.paused = false;
					notify(ctx, "Memory resumed.");
					return;
				}
				if (command === "list") {
					const memories = service.store?.listMemories(30) ?? [];
					notify(
						ctx,
						memories.length === 0
							? "No memories stored."
							: memories.map((memory) => `- [${memory.id.slice(0, 8)}] ${memory.content}`).join("\n"),
					);
					return;
				}
				if (command === "search") {
					if (!tail) {
						notify(ctx, "Usage: /memory search <query>", "warning");
						return;
					}
					if (!service.active()) {
						notify(ctx, "Memory is disabled or paused.", "warning");
						return;
					}
					const results = await service.search(tail, ctx.cwd, 10);
					notify(
						ctx,
						results.length === 0
							? "No matching memories."
							: results.map((memory) => `- (${memory.score.toFixed(3)}) ${memory.content}`).join("\n"),
					);
					return;
				}
				if (command === "add") {
					if (!tail) {
						notify(ctx, "Usage: /memory add <text>", "warning");
						return;
					}
					if (!service.active()) {
						notify(ctx, "Memory is disabled or paused.", "warning");
						return;
					}
					const result = await service.add(tail, ctx.cwd, "permanent", "manual");
					notify(ctx, result.skipped ? `Not stored: ${result.reason ?? "duplicate"}` : `Remembered: ${tail}`);
					return;
				}
				if (command === "forget") {
					if (!tail) {
						notify(ctx, "Usage: /memory forget <id or query>", "warning");
						return;
					}
					if (!service.active()) {
						notify(ctx, "Memory is disabled or paused.", "warning");
						return;
					}
					const matches = service.store?.findByIdPrefix(tail) ?? [];
					if (matches.length === 1) {
						if (!service.archiveById(matches[0].id)) {
							notify(ctx, "Memory is disabled or paused.", "warning");
							return;
						}
						notify(ctx, `Archived memory ${matches[0].id}. Restore it with /memory restore.`);
						return;
					}
					if (matches.length > 1) {
						notify(ctx, `Ambiguous memory id prefix ${tail}. Use a longer id.`, "warning");
						return;
					}
					if (!service.config.toolModel) {
						notify(ctx, "Set a tool model with /memory model provider/modelId before forgetting by description.", "warning");
						return;
					}
					const deleted = await service.forget(tail, ctx.cwd);
					notify(ctx, deleted.length === 0 ? "No matching memories were deleted." : `Archived ${deleted.length} memories.`);
					return;
				}
				if (command === "model") {
					if (!tail) {
						notify(ctx, `Tool model: ${service.config.toolModel ?? "(unset)"}`);
						return;
					}
					if (!parseModelRef(tail)) {
						notify(ctx, "Use provider/modelId, for example openai/gpt-4o-mini.", "warning");
						return;
					}
					service.updateConfig({ toolModel: tail });
					notify(ctx, `Memory tool model set to ${tail}. Do not use a reasoning model.`);
					return;
				}
				if (command === "embed") {
					if (!tail) {
						notify(ctx, `Embedding: ${service.config.embedding.provider}/${service.config.embedding.model}`);
						return;
					}
					const parsed = parseModelRef(tail);
					if (!parsed) {
						notify(ctx, "Use provider/modelId, for example openai/text-embedding-3-small.", "warning");
						return;
					}
					const previous = `${service.config.embedding.provider}/${service.config.embedding.model}`;
					service.updateConfig({
						embedding: { ...service.config.embedding, provider: parsed.provider, model: parsed.modelId },
					});
					const next = `${parsed.provider}/${parsed.modelId}`;
					if (previous !== next && (service.store?.hasSearchableMemories() ?? false)) {
						notify(ctx, `Embedding model set to ${next}. Run /memory rebuild to refresh stored vectors.`, "warning");
					} else {
						notify(ctx, `Embedding model set to ${next}.`);
					}
					return;
				}
				if (command === "rebuild") {
					notify(ctx, "Rebuilding memory embeddings...");
					const result = await service.rebuild((current, total) => {
						if (ctx.hasUI) ctx.ui.setStatus("pi-mem", `Rebuilding embeddings ${current}/${total}`);
					});
					if (ctx.hasUI) ctx.ui.setStatus("pi-mem", undefined);
					notify(ctx, `Rebuilt ${result.rebuilt}/${result.total} embeddings.`);
					return;
				}
				if (command === "sleep") {
					notify(ctx, "Running memory sleep...");
					const run = await service.runSleep("manual");
					notify(
						ctx,
						`Sleep ${run.status}: exact ${run.archivedExact}, expired ${run.archivedExpired}, similar ${run.archivedSimilarity}, llm ${run.archivedLlm}.`,
						run.status === "completed" ? "info" : "error",
					);
					return;
				}
				if (command === "restore") {
					if (!tail) {
						const archived = service.store?.listArchive(10) ?? [];
						notify(
							ctx,
							archived.length === 0
								? "Archive is empty."
								: archived.map((entry) => `- [${entry.id.slice(0, 8)}] ${entry.content}`).join("\n"),
						);
						return;
					}
					const matches =
						service.store?.listArchive(200).filter((entry) => entry.id === tail || entry.id.startsWith(tail)) ?? [];
					if (matches.length === 0) {
						notify(ctx, "Archive entry not found.", "warning");
						return;
					}
					if (matches.length > 1) {
						notify(ctx, `Ambiguous archive id prefix ${tail}. Use a longer id.`, "warning");
						return;
					}
					const match = matches[0];
					service.store?.restoreArchive(match.id);
					void service.fillMissing();
					notify(ctx, "Memory restored from archive. Missing embeddings will be filled in the background.");
					return;
				}
				notify(ctx, statusText(service));
			} catch (error) {
				notify(ctx, error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
