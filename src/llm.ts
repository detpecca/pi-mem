import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveToolModel } from "./models.ts";
import type { Completer, MemoryConfig } from "./types.ts";

function assistantText(message: { content: Array<{ type: string; text?: string }>; errorMessage?: string; stopReason?: string }): string {
	if (message.stopReason === "error") {
		throw new Error(message.errorMessage || "Tool model request failed");
	}
	return message.content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("")
		.trim();
}

export function createToolCompleter(ctx: ExtensionContext, config: MemoryConfig): Completer | null {
	const model = resolveToolModel(ctx, config);
	if (!model) return null;
	return async (system, user, options) => {
		const timeout = options?.timeoutMs;
		const controller = timeout ? new AbortController() : null;
		const timer = timeout && controller ? setTimeout(() => controller.abort(), timeout) : null;
		const signal = options?.signal ?? controller?.signal;
		if (options?.signal && controller) {
			options.signal.addEventListener("abort", () => controller.abort(), { once: true });
		}
		try {
			const stream = ctx.modelRegistry.streamSimple(
				model,
				{
					systemPrompt: system,
					messages: [{ role: "user", content: user, timestamp: Date.now() }],
				},
				{ reasoning: "minimal", signal },
			);
			const message = await stream.result();
			return assistantText(message);
		} finally {
			if (timer) clearTimeout(timer);
		}
	};
}
