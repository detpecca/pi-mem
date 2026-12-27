import { validatedMemoryAnchors } from "./chronology.ts";
import type { Memory, MemoryDurability, MemoryMetadata, MemorySleepRun } from "./types.ts";

export function localDateKey(date: Date): string {
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, "0");
	const d = String(date.getDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

export function parseDailyTime(value: string): { hour: number; minute: number } | null {
	const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
	if (!match) return null;
	const hour = Number.parseInt(match[1], 10);
	const minute = Number.parseInt(match[2], 10);
	if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
	return { hour, minute };
}

export function shouldBackOff(
	recent: Pick<MemorySleepRun, "status" | "startedAt">[],
	today: string,
	threshold: number,
): boolean {
	let consecutiveFailedToday = 0;
	for (const run of recent) {
		if (run.status !== "failed") break;
		if (localDateKey(new Date(run.startedAt)) !== today) break;
		consecutiveFailedToday++;
		if (consecutiveFailedToday >= threshold) return true;
	}
	return false;
}

export function parseMergeResponse(
	text: string,
	cluster: Array<{ id: string }>,
): { deleteIds: string[]; synthesize: Array<{ content: string; durability: MemoryDurability }> } {
	const valid = new Set(cluster.map((memory) => memory.id));
	const empty = { deleteIds: [] as string[], synthesize: [] as Array<{ content: string; durability: MemoryDurability }> };
	const objMatch = text.match(/\{[\s\S]*\}/);
	if (!objMatch) return empty;
	let parsed: unknown;
	try {
		parsed = JSON.parse(objMatch[0]);
	} catch {
		return empty;
	}
	if (!parsed || typeof parsed !== "object") return empty;
	const obj = parsed as Record<string, unknown>;
	const rawDelete = Array.isArray(obj.delete) ? obj.delete : [];
	const rawSynth = Array.isArray(obj.synthesize) ? obj.synthesize : [];
	const deleteIds = rawDelete.filter((id): id is string => typeof id === "string" && valid.has(id));
	const synthesize: Array<{ content: string; durability: MemoryDurability }> = [];
	for (const entry of rawSynth) {
		if (!entry || typeof entry !== "object") continue;
		const row = entry as Record<string, unknown>;
		const content = typeof row.content === "string" ? row.content.trim() : "";
		if (!content) continue;
		synthesize.push({ content, durability: row.durability === "temporary" ? "temporary" : "permanent" });
	}
	return { deleteIds, synthesize };
}

export function normalizeMemoryContent(value: string): string {
	return value.normalize("NFC").replace(/\s+/g, " ").trim();
}

export function survivorRank(memory: Memory): number {
	const meta = memory.metadata;
	const permanentBonus = meta.durability === "permanent" ? 1_000_000 : 0;
	const importance = (meta.importance ?? 0) * 1000;
	const access = Math.min(meta.accessCount ?? 0, 10_000);
	const recency = Math.floor(Date.parse(memory.updatedAt) / 1000);
	return permanentBonus + importance + access + recency / 1e9;
}

export function pickRepresentative(cluster: Memory[]): Memory {
	return [...cluster].sort((a, b) => survivorRank(b) - survivorRank(a))[0];
}

export function buildSynthesisMetadata(
	cluster: Memory[],
	representative: Memory,
	durability: MemoryDurability,
): MemoryMetadata {
	const tagSet = new Set<string>(["sleep-merged"]);
	let maxAccess = 0;
	for (const memory of cluster) {
		for (const tag of memory.metadata.tags ?? []) tagSet.add(tag);
		if ((memory.metadata.accessCount ?? 0) > maxAccess) maxAccess = memory.metadata.accessCount ?? 0;
	}
	return {
		source: "auto",
		durability,
		tags: [...tagSet],
		importance: representative.metadata.importance,
		accessCount: maxAccess,
		originAnchors: validatedMemoryAnchors(
			cluster.flatMap((memory) => validatedMemoryAnchors(memory.metadata.originAnchors)),
		),
		...(representative.metadata.projectPath ? { projectPath: representative.metadata.projectPath } : {}),
		...(representative.metadata.projectName ? { projectName: representative.metadata.projectName } : {}),
	};
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
	if (a.length !== b.length) return 0;
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	if (na === 0 || nb === 0) return 0;
	return dot / Math.sqrt(na * nb);
}

export function nearDuplicates<T extends Memory>(
	cluster: T[],
	isDup: (a: string, b: string) => boolean,
): { merges: Array<{ keep: T; losers: T[] }>; rest: T[] } {
	const ranked = [...cluster].sort((a, b) => survivorRank(b) - survivorRank(a));
	const gone = new Set<string>();
	const merges: Array<{ keep: T; losers: T[] }> = [];
	ranked.forEach((keep, i) => {
		if (gone.has(keep.id)) return;
		const losers = ranked.slice(i + 1).filter((memory) => !gone.has(memory.id) && isDup(keep.id, memory.id));
		if (losers.length === 0) return;
		for (const memory of losers) gone.add(memory.id);
		merges.push({ keep, losers });
	});
	return { merges, rest: cluster.filter((memory) => !gone.has(memory.id)) };
}

export function splitCluster(
	pairs: Array<{ a: string; b: string; sim: number }>,
	limit: number,
): { groups: string[][]; bound: number } {
	const sorted = [...pairs].sort((x, y) => y.sim - x.sim);
	const parent = new Map<string, string>();
	const size = new Map<string, number>();
	const find = (x: string): string => {
		if (!parent.has(x)) {
			parent.set(x, x);
			size.set(x, 1);
		}
		while (parent.get(x) !== x) {
			parent.set(x, parent.get(parent.get(x)!)!);
			x = parent.get(x)!;
		}
		return x;
	};
	const joined = new Set<string>();
	let bound = 0;
	for (const pair of sorted) {
		const ra = find(pair.a);
		const rb = find(pair.b);
		if (ra !== rb) {
			const total = size.get(ra)! + size.get(rb)!;
			if (total > limit) continue;
			parent.set(ra, rb);
			size.set(rb, total);
		}
		bound = pair.sim;
		joined.add(pair.a).add(pair.b);
	}
	const groups = new Map<string, string[]>();
	for (const id of joined) {
		const root = find(id);
		const group = groups.get(root);
		if (group) group.push(id);
		else groups.set(root, [id]);
	}
	return { groups: [...groups.values()], bound };
}

export function dailyTimePassed(now: Date, dailyTime: string): boolean {
	const parsed = parseDailyTime(dailyTime) ?? parseDailyTime("03:00")!;
	return now.getHours() > parsed.hour || (now.getHours() === parsed.hour && now.getMinutes() >= parsed.minute);
}
