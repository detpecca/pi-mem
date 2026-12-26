const WORDS_THRESHOLD = 0.05;
const WORDS_ENOUGH = 4;
const WORDS_SHARED = 0.5;
const CJK_CHAR_WEIGHT = 0.3;

const STOP_WORDS = new Set(
	`the a an and or but of to in on at by for from with without as is are was were be been being am do does did
done have has had this that these those it its he she they them his her their we us our you your my me mine what which who whom how why
when where there here can could will would should may might must shall not no yes if then than so too very just also about into over
user users please ok okay
用户 什么 怎么 这个 那个 一个 我们 你们 他们 可以 没有 不是 就是 还是 但是 因为 所以 如果 一下 知道 现在 时候
ユーザー する です ます した して いる こと これ それ`.split(/\s+/),
);

const STOP_CHARS = new Set("的了是在我你他她它们和与及或就都而也很不有这那个一上下来去到说要会着没好吗呢吧啊呀么什怎请把被让给对从为以用户のはがをにでとてもしたすいるんだなかられ");

function isCjk(ch: string): boolean {
	return /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(ch);
}

export function textWords(text: string): Map<string, number> {
	const out = new Map<string, number>();
	let run = "";
	let cjk = false;
	const flush = () => {
		if (!run) return;
		if (!cjk) {
			let word = run;
			if (!STOP_WORDS.has(word) && (word.length > 1 || /\d/.test(word))) {
				if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1);
				out.set(word, 1);
			}
		} else if (!STOP_WORDS.has(run)) {
			const chars = [...run];
			for (let i = 0; i < chars.length; i++) {
				const ch = chars[i];
				if (!STOP_CHARS.has(ch)) out.set(ch, Math.max(out.get(ch) ?? 0, CJK_CHAR_WEIGHT));
				if (i === 0) continue;
				const pair = chars[i - 1] + ch;
				const a = STOP_CHARS.has(chars[i - 1]);
				const b = STOP_CHARS.has(ch);
				if (STOP_WORDS.has(pair) || (a && b)) continue;
				out.set(pair, Math.max(out.get(pair) ?? 0, a || b ? 0.5 : 1));
			}
		}
		run = "";
	};
	for (const ch of text.toLowerCase()) {
		if (isCjk(ch)) {
			if (!cjk) flush();
			cjk = true;
			run += ch;
		} else if (/[\p{L}\p{N}\p{M}]/u.test(ch)) {
			if (cjk) flush();
			cjk = false;
			run += ch;
		} else {
			flush();
		}
	}
	flush();
	return out;
}

export function rankByWords(query: string, rows: Array<{ id: string; content: string }>): Array<{ id: string; score: number }> {
	const q = textWords(query);
	if (q.size === 0 || rows.length === 0) return [];
	const held = rows.map((row) => textWords(row.content));
	const seen = new Map<string, number>();
	for (const words of held) {
		for (const word of words.keys()) {
			if (q.has(word)) seen.set(word, (seen.get(word) ?? 0) + 1);
		}
	}
	let least = 0;
	for (const base of q.values()) least += base;
	least = Math.min(least, WORDS_SHARED);
	const n = rows.length;
	const weight = new Map<string, number>();
	let total = 0;
	for (const [word, base] of q) {
		let w = base;
		const df = seen.get(word) ?? 0;
		if (df > 0) w = (base * Math.log(1 + n / df)) / Math.log(1 + n);
		weight.set(word, w);
		total += w;
	}
	total = Math.min(total, WORDS_ENOUGH);
	if (total <= 0) return [];
	const hits: Array<{ id: string; score: number }> = [];
	for (let i = 0; i < rows.length; i++) {
		let sum = 0;
		let shared = 0;
		for (const word of held[i].keys()) {
			sum += weight.get(word) ?? 0;
			shared += q.get(word) ?? 0;
		}
		const score = Math.min(sum / total, 1);
		if (shared >= least && score >= WORDS_THRESHOLD) hits.push({ id: rows[i].id, score });
	}
	hits.sort((a, b) => b.score - a.score);
	return hits;
}
