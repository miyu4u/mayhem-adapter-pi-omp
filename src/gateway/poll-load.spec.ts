import { expect, jest, test } from "bun:test";
import { Inbox } from "./inbox";
import { McpError } from "../connector/mcp/errors";
import { pollPolicy } from "./poll-policy";

function generator(seed: number) {
	return () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 2 ** 32;
	};
}

async function peaks(jitter: number) {
	jest.useFakeTimers();
	jest.setSystemTime(new Date(0));
	const readers: Inbox[] = [], starts: number[] = [], retries: number[] = [];
	const gate = Promise.withResolvers<void>();
	const refused = Promise.withResolvers<void>();
	const random = generator(156159);
	let early = 0, overlaps = 0, failures = 0;
	try {
		for (let i = 0; i < 60; i++) {
			let count = 0, active = false;
			const inbox = new Inbox(async () => {
				if (active) overlaps++;
				active = true;
				try {
					if (++count === 1) {
						starts.push(Date.now());
						await gate.promise;
						throw new McpError("mcp_unavailable", false, 3000, 503);
					}
					if (count === 2) {
						retries.push(Date.now());
						if (Date.now() < 4000) early++;
					}
					return { items: [] };
				} finally { active = false; }
			}, { capture: () => null, isCurrent: () => false, reconcile: async () => null });
			readers.push(inbox);
			const policy = pollPolicy({ mode: "adaptive", interval: 1000, jitter }, random);
			inbox.start(1000, false, { ...policy, failure(error) {
				if (++failures === 60) refused.resolve();
				return policy.failure(error);
			} });
		}
		jest.advanceTimersByTime(1000);
		expect(starts).toHaveLength(60);
		gate.resolve(); // every Core refusal arrives at t=1000; none may retry before t=4000
		await refused.promise;
		jest.advanceTimersByTime(3200);
		expect(retries).toHaveLength(60);
		const histogram = (values: number[], base: number, bins: number) => {
			const counts = Array<number>(bins).fill(0);
			for (const t of values) counts[Math.floor((t - base) / 100)]++;
			return counts;
		};
		return { start: histogram(starts, 0, 11), recovery: histogram(retries, 4000, 3), early, overlaps };
	} finally {
		for (const reader of readers) reader.stop();
		jest.useRealTimers();
	}
}

test("60 simultaneous bindings: jitter reduces both 100ms peaks and respects a common 503 floor", async () => {
	const off = await peaks(0), on = await peaks(0.2);
	expect(Math.max(...off.start)).toBe(60);
	expect(Math.max(...off.recovery)).toBe(60);
	expect(Math.max(...on.start)).toBeLessThan(60);
	expect(Math.max(...on.recovery)).toBeLessThan(60);
	expect([off.early, off.overlaps, on.early, on.overlaps]).toEqual([0, 0, 0, 0]);
	console.info("poll-load seed=156159 bin_ms=100", JSON.stringify({ off, on }));
});

test("a new or reconnected binding spreads only the first automatic request, not manual or continuation reads", async () => {
	jest.useFakeTimers();
	const readers: Inbox[] = [];
	try {
		for (const phase of [0.75, 0.25]) {
			const times: [unknown, number][] = [];
			const continued = Promise.withResolvers<void>(), start = Date.now();
			const inbox = new Inbox(async (_name, _action, args) => {
				times.push([args.cursor, Date.now() - start]);
				if (args.cursor === "next") continued.resolve();
				return { items: [], has_more: args.cursor === undefined, next_cursor: "next" };
			}, { capture: () => null, isCurrent: () => false, reconcile: async () => null });
			readers.push(inbox);
			inbox.start(1000, false, pollPolicy({ mode: "adaptive", interval: 1000, jitter: 0.2 }, () => phase));
			await inbox.poll("manual");
			jest.advanceTimersByTime(phase * 1000);
			await continued.promise;
			expect(times).toEqual([["manual", 0], [undefined, phase * 1000], ["next", phase * 1000]]);
			inbox.stop();
		}
	} finally {
		for (const reader of readers) reader.stop();
		jest.useRealTimers();
	}
});
