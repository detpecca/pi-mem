import type { EmbeddingConfig } from "./types.ts";

export interface EmbeddingAuth {
	apiKey?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
}

function joinUrl(base: string, path: string): string {
	return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function defaultBaseUrl(provider: string): string {
	if (provider === "google" || provider === "google-generative-ai") {
		return "https://generativelanguage.googleapis.com/v1beta";
	}
	return "https://api.openai.com/v1";
}

export const EMBED_TIMEOUT_MS = 10_000;

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onAbort = () => controller.abort();
	if (signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	return {
		signal: controller.signal,
		dispose: () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		},
	};
}

export async function embedText(
	text: string,
	embedding: EmbeddingConfig,
	auth: EmbeddingAuth,
	signal?: AbortSignal,
): Promise<number[]> {
	const timed = withTimeout(signal, EMBED_TIMEOUT_MS);
	try {
		if (embedding.provider === "google" || embedding.provider === "google-generative-ai") {
			return await embedGoogle(text, embedding, auth, timed.signal);
		}
		return await embedOpenAI(text, embedding, auth, timed.signal);
	} finally {
		timed.dispose();
	}
}

async function embedOpenAI(
	text: string,
	embedding: EmbeddingConfig,
	auth: EmbeddingAuth,
	signal?: AbortSignal,
): Promise<number[]> {
	const baseUrl = embedding.baseUrl || auth.baseUrl || defaultBaseUrl(embedding.provider);
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		...(auth.headers ?? {}),
	};
	if (auth.apiKey) headers.Authorization = `Bearer ${auth.apiKey}`;
	const response = await fetch(joinUrl(baseUrl, "embeddings"), {
		method: "POST",
		headers,
		body: JSON.stringify({ input: text, model: embedding.model }),
		signal,
	});
	if (!response.ok) {
		throw new Error(`Embedding API error: ${response.status} ${await response.text()}`);
	}
	const data = (await response.json()) as { data?: Array<{ embedding?: number[] }> };
	const vector = data.data?.[0]?.embedding;
	if (!vector?.length) throw new Error("Embedding API returned an empty vector");
	return vector;
}

async function embedGoogle(
	text: string,
	embedding: EmbeddingConfig,
	auth: EmbeddingAuth,
	signal?: AbortSignal,
): Promise<number[]> {
	const baseUrl = embedding.baseUrl || auth.baseUrl || defaultBaseUrl(embedding.provider);
	const model = embedding.model || "text-embedding-004";
	const headers: Record<string, string> = { "Content-Type": "application/json", ...(auth.headers ?? {}) };
	if (auth.apiKey) headers["x-goog-api-key"] = auth.apiKey;
	const response = await fetch(joinUrl(baseUrl, `models/${model}:embedContent`), {
		method: "POST",
		headers,
		body: JSON.stringify({
			model: `models/${model}`,
			content: { parts: [{ text }] },
		}),
		signal,
	});
	if (!response.ok) {
		throw new Error(`Google embedding API error: ${response.status} ${await response.text()}`);
	}
	const data = (await response.json()) as { embedding?: { values?: number[] } };
	const vector = data.embedding?.values;
	if (!vector?.length) throw new Error("Google embedding API returned an empty vector");
	return vector;
}
