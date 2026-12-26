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

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

function abortSignal(timeoutMs: number, upstream?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onAbort = () => controller.abort();
	if (upstream) {
		if (upstream.aborted) controller.abort();
		else upstream.addEventListener("abort", onAbort, { once: true });
	}
	return {
		signal: controller.signal,
		dispose: () => {
			clearTimeout(timer);
			upstream?.removeEventListener("abort", onAbort);
		},
	};
}

export function createToolCompleter(ctx: ExtensionContext, config: MemoryConfig): Completer | null {
	const model = resolveToolModel(ctx, config);
	if (!model) return null;
	return async (system, user, options) => {
		const timeout = options?.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
		const { signal, dispose } = abortSignal(timeout, options?.signal);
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
			dispose();
		}
	};
}
