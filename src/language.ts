export function memoryLanguage(text: string): "" | "Chinese" | "Japanese" | "Korean" {
	let han = 0;
	let kana = 0;
	let hangul = 0;
	let latin = 0;
	text.split("```").forEach((part, i) => {
		for (const tok of part.split(/\s+/)) {
			const codeish = i % 2 === 1 || /[/\\._`~=$@{}<>[\]|#]/.test(tok);
			for (const ch of tok) {
				if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) kana++;
				else if (/\p{Script=Hangul}/u.test(ch)) hangul++;
				else if (/\p{Script=Han}/u.test(ch)) han++;
				else if (!codeish && /[A-Za-z]/.test(ch)) latin++;
			}
		}
	});
	const cjk = han + kana + hangul;
	if (cjk < 4 || cjk * 4 < latin) return "";
	if (kana >= 2) return "Japanese";
	if (hangul > han) return "Korean";
	return "Chinese";
}

export function memoriesLanguage(contents: string[]): "" | "Chinese" | "Japanese" | "Korean" {
	const votes = new Map<string, number>();
	for (const content of contents) {
		const lang = memoryLanguage(content);
		votes.set(lang, (votes.get(lang) ?? 0) + 1);
	}
	let best: "" | "Chinese" | "Japanese" | "Korean" = "";
	for (const lang of ["Chinese", "Japanese", "Korean"] as const) {
		if ((votes.get(lang) ?? 0) > (votes.get(best) ?? 0)) best = lang;
	}
	return best;
}

export function memoryLanguageLine(lang: "" | "Chinese" | "Japanese" | "Korean"): string {
	if (!lang) return "";
	return `\n\nLANGUAGE: The user writes in ${lang}. Write every memory's "content" in ${lang}, not English, keeping names, code, file paths and product names as they are.`;
}

export function memoryLanguageHint(userText: string): string {
	return memoryLanguageLine(memoryLanguage(userText));
}
