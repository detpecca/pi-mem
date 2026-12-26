import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("tracked promise cleanup", () => {
	it("does not surface an unhandled rejection from cleanup", async () => {
		const pending = new Set<Promise<unknown>>();
		const job = Promise.reject(new Error("provider 503"));
		pending.add(job);
		void job.then(
			() => pending.delete(job),
			() => pending.delete(job),
		);
		await assert.rejects(() => job);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(pending.size, 0);
	});
});
