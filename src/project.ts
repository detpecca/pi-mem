import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

export const SAME_PROJECT_BOOST = 0.05;
export const OTHER_PROJECT_PENALTY = 0.15;

export interface ProjectRef {
	path: string;
	name: string;
}

export function resolveProject(cwd: string): ProjectRef {
	let current = resolve(cwd);
	while (true) {
		if (existsSync(resolve(current, ".git"))) {
			return { path: current, name: basename(current) };
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	const path = resolve(cwd);
	return { path, name: basename(path) };
}

export function projectRankScore(score: number, memoryProject: string | undefined, currentProject: string | undefined): number {
	if (!memoryProject || !currentProject) return score;
	if (memoryProject === currentProject) return score + SAME_PROJECT_BOOST;
	return score - OTHER_PROJECT_PENALTY;
}
