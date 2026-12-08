import type { JournalEntryId, NativeSessionId } from "../types";
import { expect, test } from "bun:test";
import { Inbox, type BranchHost, type BranchTarget } from "./inbox";

function barrier<T>() {
	let release!: (value: T) => void;
	const promise = new Promise<T>(resolve => { release = resolve; });
	return { promise, release };
}

const target = { nativeId: "native" as NativeSessionId, file: "/fixture/owned.jsonl", leaf: "anchor" as JournalEntryId };
const item = { delivery_id: "d", payload: "text" };
const proof = { source: "omp_session_branch" as const, host_session_id: "native", session_id: "public",
	branch_id: "tip" as JournalEntryId, entry_id: "entry" as JournalEntryId, delivery_id: "d" };
function branch(): BranchHost {
	return { capture: () => target, isCurrent: () => true, reconcile: async () => proof };
}

test("auto poll and concurrent explicit pages coalesce only matching cursors, quarantining duplicate delivery IDs", async () => {
	const requested: unknown[] = [];
	const hold = barrier<void>();
	const inbox = new Inbox(async (_name, action, args) => {
		if (action === "messages.ack") throw Error("unexpected ack");
		requested.push(args.cursor);
		if (args.cursor === undefined) await hold.promise;
		return { items: [item, item], cursor: args.cursor, has_more: true, next_cursor: "cont" };
	}, { ...branch(), reconcile: async () => { throw Error("disputed delivery"); } });
	inbox.start(60_000, false);
	try {
		inbox.start(60_000, false);
		const first = inbox.poll(), a = inbox.poll("a"), b = inbox.poll("b");
		await Promise.resolve();
		expect(requested).toEqual([undefined]);
		hold.release();
		expect((await first).cursor).toBeUndefined();
		expect((await a).cursor).toBe("a");
		expect((await b).cursor).toBe("b");
		expect(requested.slice(0, 3)).toEqual([undefined, "a", "b"]);
	} finally { inbox.stop(); }
});

test("auto-poll follows an empty continuation page and returns to the head after exhaustion", async () => {
	const cursors: unknown[] = [];
	const done = barrier<void>();
	const inbox = new Inbox(async (_name, _action, args) => {
		cursors.push(args.cursor);
		if (cursors.length === 3) done.release();
		return cursors.length === 1 ? { items: [], has_more: true, next_cursor: "cont" }
			: { items: [], has_more: false };
	}, branch());
	inbox.start(1, false);
	try { await done.promise; } finally { inbox.stop(); }
	expect(cursors).toEqual([undefined, "cont", undefined]);
});

test("a page requested on one branch is not delivered to a branch selected during the read", async () => {
	let current: BranchTarget = target, enqueued = 0;
	const hold = barrier<void>();
	const inbox = new Inbox(async () => {
		await hold.promise;
		return { items: [item] };
	}, {
		capture: () => current,
		isCurrent: captured => captured.leaf === current.leaf,
		reconcile: async () => { enqueued++; return proof; },
	});
	const request = inbox.poll();
	current = { ...target, leaf: "sibling" as JournalEntryId };
	hold.release();
	expect((await request).items).toEqual([item]);
	expect(enqueued).toBe(0);
});

test("stop fences a queued read and ACK after a pending receipt check, even when restarted", async () => {
	const checking = barrier<void>(), resume = barrier<void>();
	const calls: string[] = [];
	const inbox = new Inbox(async (_name, action, args) => {
		calls.push(action);
		return { items: args.cursor === "active" ? [item] : [] };
	}, { ...branch(), reconcile: async (_target, _item, _mode, signal) => {
		checking.release();
		await resume.promise;
		expect(signal.aborted).toBe(true);
		return proof;
	} });
	const active = inbox.poll("active");
	const queued = inbox.poll("queued").then(() => false, () => true);
	await checking.promise;
	inbox.stop();
	inbox.start(60_000, false);
	try {
		resume.release();
		await active;
		expect(await queued).toBe(true);
		await inbox.poll();
		expect(calls).toEqual(["inbox", "inbox"]);
	} finally { inbox.stop(); }
});

test("automatic drain yields to manual requests and stops after three pages per budget", async () => {
	const hold = barrier<void>(), first = barrier<void>(), third = barrier<void>(), fourth = barrier<void>();
	const cursors: unknown[] = [];
	const inbox = new Inbox(async (_name, action, args) => {
		if (action !== "inbox") throw Error("unexpected ack");
		cursors.push(args.cursor);
		if (args.cursor === undefined) { first.release(); await hold.promise; }
		if (args.cursor === "c2") third.release();
		if (args.cursor === "c3") fourth.release();
		if (args.cursor === "manual") return { items: [] };
		const next = args.cursor === undefined ? "c1" : args.cursor === "c1" ? "c2"
			: args.cursor === "c2" ? "c3" : undefined;
		return { items: [], has_more: next !== undefined, next_cursor: next };
	}, branch());
	inbox.start(40, false);
	try {
		await first.promise;
		const manual = inbox.poll("manual");
		hold.release();
		await manual;
		await third.promise;
		expect(cursors).toEqual([undefined, "manual", "c1", "c2"]);
		await fourth.promise;
		expect(cursors).toEqual([undefined, "manual", "c1", "c2", "c3"]);
	} finally { inbox.stop(); }
});

test("repeated unacknowledged deliveries and cursors do not reset policy", async () => {
	const progress: boolean[] = [], done = barrier<void>();
	let reads = 0;
	const inbox = new Inbox(async (_name, action) => {
		if (action === "messages.ack") throw Error("ack lost");
		return { items: [item], has_more: true, next_cursor: "same" };
	}, branch());
	inbox.start(1, false, {
		initialDelay: () => 0,
		success: value => { progress.push(value); if (++reads === 4) done.release(); return 1; },
		failure: () => null,
	});
	try { await done.promise; } finally { inbox.stop(); }
	expect(progress).toEqual([true, false, false, false]);
});

test("lost ACK is retried with the same evidence and counts only its first confirmed receipt", async () => {
	const acknowledgements: unknown[] = [], progress: boolean[] = [], done = barrier<void>();
	const inbox = new Inbox(async (_name, action, args) => {
		if (action === "messages.ack") {
			acknowledgements.push(args);
			if (acknowledgements.length === 1) throw Error("lost ACK response");
			return {};
		}
		return { items: [item] };
	}, branch());
	inbox.start(1, true, {
		initialDelay: () => 0,
		success: value => { progress.push(value); if (progress.length === 3) done.release(); return 1; },
		failure: () => null,
	});
	try { await done.promise; } finally { inbox.stop(); }
	expect(progress).toEqual([false, true, false]);
	expect(acknowledgements).toEqual([acknowledgements[0], acknowledgements[0], acknowledgements[0]]);
});

test("manual read interrupts only the active long wait; continuation and ACK are not aborted", async () => {
	const waiting = barrier<void>(), acking = barrier<void>(), ackRelease = barrier<void>();
	const requests: Record<string, unknown>[] = [];
	let waitAborted = false, ackAborted = false, reads = 0;
	const inbox = new Inbox(async (_name, action, args, signal) => {
		if (action === "messages.ack") {
			acking.release();
			await ackRelease.promise;
			ackAborted = signal?.aborted ?? false;
			return {};
		}
		requests.push(args);
		if (args.wait_ms) {
			waiting.release();
			return await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => {
				waitAborted = true;
				reject(Error("aborted"));
			}, { once: true }));
		}
		if (args.cursor === "manual") return { items: [item], has_more: true, next_cursor: "next" };
		if (++reads === 1) return { items: [], has_more: true, next_cursor: "cont" };
		return { items: [] };
	}, branch());
	inbox.start(1, false, {
		waitMs: 1000, initialDelay: () => 0, success: () => 1, failure: () => null,
	});
	try {
		await waiting.promise;
		const manual = inbox.poll("manual");
		await acking.promise;
		const second = inbox.poll("other");
		ackRelease.release();
		await Promise.all([manual, second]);
		expect(waitAborted).toBe(true);
		expect(ackAborted).toBe(false);
		expect(requests.slice(0, 3)).toEqual([{ wait_ms: 1000 }, { cursor: "manual" }, { cursor: "other" }]);
	} finally { inbox.stop(); }
});

test("long wait is sent only on the first automatic page, not its continuations", async () => {
	const done = barrier<void>(), requests: Record<string, unknown>[] = [];
	const inbox = new Inbox(async (_name, _action, args) => {
		requests.push(args);
		if (args.cursor === "c") { done.release(); return { items: [] }; }
		return { items: [], has_more: true, next_cursor: "c" };
	}, branch());
	inbox.start(60_000, false, {
		waitMs: 1000, initialDelay: () => 0, success: () => 60_000, failure: () => null,
	});
	try { await done.promise; } finally { inbox.stop(); }
	expect(requests).toEqual([{ wait_ms: 1000 }, { cursor: "c" }]);
});

test("manual arrival does not cancel an active automatic continuation", async () => {
	const continuation = barrier<void>(), release = barrier<void>();
	let aborted = false;
	const calls: unknown[] = [];
	const inbox = new Inbox(async (_name, _action, args, signal) => {
		calls.push(args.cursor);
		if (args.cursor === "c") {
			continuation.release();
			await release.promise;
			aborted = signal?.aborted ?? false;
		}
		return args.cursor === undefined ? { items: [], has_more: true, next_cursor: "c" } : { items: [] };
	}, branch());
	inbox.start(60_000, false, {
		waitMs: 1000, initialDelay: () => 0, success: () => 60_000, failure: () => null,
	});
	try {
		await continuation.promise;
		const manual = inbox.poll("manual");
		release.release();
		await manual;
		expect(aborted).toBe(false);
		expect(calls).toEqual([undefined, "c", "manual"]);
	} finally { inbox.stop(); }
});

test("failure clears the continuation and policy can halt after retry", async () => {
	const done = barrier<void>(), requests: unknown[] = [], errors: unknown[] = [];
	const expired = Error("cursor_expired");
	const inbox = new Inbox(async (_name, _action, args) => {
		requests.push(args.cursor);
		if (requests.length === 1) return { items: [], has_more: true, next_cursor: "expired" };
		throw expired;
	}, branch());
	inbox.start(1, false, {
		initialDelay: () => 0, success: () => 1,
		failure: error => { errors.push(error); if (errors.length === 2) done.release(); return errors.length === 1 ? 0 : null; },
	});
	try { await done.promise; } finally { inbox.stop(); }
	expect(requests).toEqual([undefined, "expired", undefined]);
	expect(errors).toEqual([expired, expired]);
});

test("manual receipt progress updates policy and resets the idle timer", async () => {
	const done = barrier<void>(), progress: boolean[] = [];
	const inbox = new Inbox(async (_name, action, args) => {
		if (action === "messages.ack") return {};
		if (args.cursor === "manual") return { items: [item] };
		done.release();
		return { items: [] };
	}, branch());
	inbox.start(60_000, false, {
		initialDelay: () => 60_000,
		success: value => { progress.push(value); return value ? 0 : 60_000; },
		failure: () => null,
	});
	try {
		await inbox.poll("manual");
		await done.promise;
		expect(progress[0]).toBe(true);
	} finally { inbox.stop(); }
});

test("manual progress honors a policy retry delay instead of immediately restarting automatic reads", async () => {
	const failed = barrier<void>(), retried = barrier<void>();
	let autoReads = 0, failures = 0;
	const inbox = new Inbox(async (_name, action, args) => {
		if (action === "messages.ack") return {};
		if (args.cursor === "manual") return { items: [item] };
		autoReads++;
		if (autoReads === 1) throw Error("throttled");
		retried.release();
		return { items: [] };
	}, branch());
	inbox.start(1, false, {
		initialDelay: () => 0,
		success: () => 60,
		failure: () => { failures++; failed.release(); return 100; },
	});
	try {
		await failed.promise;
		await inbox.poll("manual");
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(autoReads).toBe(1);
		expect(failures).toBe(1);
		await retried.promise;
		expect(autoReads).toBe(2);
	} finally { inbox.stop(); }
});

test("branch replacement during reconcile fences ACK and preserves startTurn", async () => {
	const checking = barrier<void>(), release = barrier<void>();
	let current = true, turn: boolean | undefined, acknowledgements = 0;
	const inbox = new Inbox(async (_name, action) => {
		if (action === "messages.ack") acknowledgements++;
		return { items: [item] };
	}, {
		capture: () => target, isCurrent: () => current,
		reconcile: async (_target, _item, startTurn) => {
			turn = startTurn;
			checking.release();
			await release.promise;
			return proof;
		},
	});
	const request = inbox.poll(undefined, true);
	await checking.promise;
	current = false;
	release.release();
	await request;
	expect(turn).toBe(true);
	expect(acknowledgements).toBe(0);
});

test("stop aborts outstanding inbox IO", async () => {
	const started = barrier<void>();
	let cancelled = false;
	const inbox = new Inbox(async (_name, _action, _args, signal) => {
		started.release();
		return await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => {
			cancelled = true;
			reject(Error("cancelled"));
		}, { once: true }));
	}, branch());
	const request = inbox.poll().catch(() => undefined);
	await started.promise;
	inbox.stop();
	await request;
	expect(cancelled).toBe(true);
});
