import type { JournalEntryId, NativeSessionId, ToolCallId } from "../types";
import { expect, test } from "bun:test";
import { Inbox, type BranchHost, type BranchTarget } from "./inbox";

function barrier<T>() {
	const { promise, resolve } = Promise.withResolvers<T>();
	return { promise, release: resolve };
}

const target = {
	nativeId: "native" as NativeSessionId,
	file: "/fixture/owned.jsonl",
	leaf: "anchor" as JournalEntryId,
};
const item = { delivery_id: "d", payload: "text" };
const proof = {
	source: "omp_session_branch" as const,
	host_session_id: "native",
	session_id: "public",
	branch_id: "tip" as JournalEntryId,
	entry_id: "entry" as JournalEntryId,
	delivery_id: "d",
};
function branch(): BranchHost {
	return { capture: () => target, isCurrent: () => true, reconcile: async () => proof };
}

test("auto poll and concurrent explicit pages coalesce only matching cursors, quarantining duplicate delivery IDs", async () => {
	const requested: unknown[] = [];
	const hold = barrier<void>();
	const inbox = new Inbox(
		async (_name, action, args) => {
			if (action === "messages.ack") {
				throw Error("unexpected ack");
			}
			requested.push(args.cursor);
			if (args.cursor === undefined) {
				await hold.promise;
			}
			return { items: [item, item], cursor: args.cursor, has_more: true, next_cursor: "cont" };
		},
		{
			...branch(),
			async reconcile() {
				throw Error("disputed delivery");
			},
		},
	);
	inbox.start(60_000, false);
	try {
		inbox.start(60_000, false);
		const first = inbox.poll();
		const a = inbox.poll("a");
		const b = inbox.poll("b");
		await Promise.resolve();
		expect(requested).toEqual([undefined]);
		hold.release();
		expect((await first).cursor).toBeUndefined();
		expect((await a).cursor).toBe("a");
		expect((await b).cursor).toBe("b");
		expect(requested.slice(0, 3)).toEqual([undefined, "a", "b"]);
	} finally {
		inbox.stop();
	}
});

test("auto-poll follows an empty continuation page and returns to the head after exhaustion", async () => {
	const cursors: unknown[] = [];
	const done = barrier<void>();
	const inbox = new Inbox(async (_name, _action, args) => {
		cursors.push(args.cursor);
		if (cursors.length === 3) {
			done.release();
		}
		return cursors.length === 1
			? { items: [], has_more: true, next_cursor: "cont" }
			: { items: [], has_more: false };
	}, branch());
	inbox.start(1, false);
	try {
		await done.promise;
	} finally {
		inbox.stop();
	}
	expect(cursors).toEqual([undefined, "cont", undefined]);
});

test("a page requested on one branch is not delivered to a branch selected during the read", async () => {
	let current: BranchTarget = target;
	let enqueued = 0;
	const hold = barrier<void>();
	const inbox = new Inbox(
		async () => {
			await hold.promise;
			return { items: [item] };
		},
		{
			capture: () => current,
			isCurrent: captured => captured.leaf === current.leaf,
			async reconcile() {
				enqueued++;
				return proof;
			},
		},
	);
	const request = inbox.poll();
	current = { ...target, leaf: "sibling" as JournalEntryId };
	hold.release();
	expect((await request).items).toEqual([item]);
	expect(enqueued).toBe(0);
});

test("stop fences a queued read and ACK after a pending receipt check, even when restarted", async () => {
	const checking = barrier<void>(),
		resume = barrier<void>();
	const calls: string[] = [];
	const inbox = new Inbox(
		async (_name, action, args) => {
			calls.push(action);
			return { items: args.cursor === "active" ? [item] : [] };
		},
		{
			...branch(),
			reconcile: async (_target, _item, _mode, signal) => {
				checking.release();
				await resume.promise;
				expect(signal.aborted).toBe(true);
				return proof;
			},
		},
	);
	const active = inbox.poll("active");
	const queued = inbox.poll("queued").then(
		() => false,
		() => true,
	);
	await checking.promise;
	inbox.stop();
	inbox.start(60_000, false);
	try {
		resume.release();
		await active;
		expect(await queued).toBe(true);
		await inbox.poll();
		expect(calls).toEqual(["inbox", "inbox"]);
	} finally {
		inbox.stop();
	}
});

test("automatic drain yields to manual requests and stops after three pages per budget", async () => {
	const hold = barrier<void>(),
		first = barrier<void>(),
		third = barrier<void>(),
		fourth = barrier<void>();
	const cursors: unknown[] = [];
	const inbox = new Inbox(async (_name, action, args) => {
		if (action !== "inbox") {
			throw Error("unexpected ack");
		}
		cursors.push(args.cursor);
		if (args.cursor === undefined) {
			first.release();
			await hold.promise;
		}
		if (args.cursor === "c2") {
			third.release();
		}
		if (args.cursor === "c3") {
			fourth.release();
		}
		if (args.cursor === "manual") {
			return { items: [] };
		}
		const next =
			args.cursor === undefined ? "c1" : args.cursor === "c1" ? "c2" : args.cursor === "c2" ? "c3" : undefined;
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
	} finally {
		inbox.stop();
	}
});

test("repeated unacknowledged deliveries and cursors do not reset policy", async () => {
	const progress: boolean[] = [],
		done = barrier<void>();
	let reads = 0;
	const inbox = new Inbox(async (_name, action) => {
		if (action === "messages.ack") {
			throw Error("ack lost");
		}
		return { items: [item], has_more: true, next_cursor: "same" };
	}, branch());
	inbox.start(1, false, {
		initialDelay: () => 0,
		success: value => {
			progress.push(value);
			if (++reads === 4) {
				done.release();
			}
			return 1;
		},
		failure: () => null,
	});
	try {
		await done.promise;
	} finally {
		inbox.stop();
	}
	expect(progress).toEqual([true, false, false, false]);
});

test("lost ACK is retried with the same evidence and counts only its first confirmed receipt", async () => {
	const acknowledgements: unknown[] = [],
		progress: boolean[] = [],
		done = barrier<void>();
	const inbox = new Inbox(async (_name, action, args) => {
		if (action === "messages.ack") {
			acknowledgements.push(args);
			if (acknowledgements.length === 1) {
				throw Error("lost ACK response");
			}
			return {};
		}
		return { items: [item] };
	}, branch());
	inbox.start(1, true, {
		initialDelay: () => 0,
		success: value => {
			progress.push(value);
			if (progress.length === 3) {
				done.release();
			}
			return 1;
		},
		failure: () => null,
	});
	try {
		await done.promise;
	} finally {
		inbox.stop();
	}
	expect(progress).toEqual([false, true, false]);
	expect(acknowledgements).toEqual([acknowledgements[0], acknowledgements[0], acknowledgements[0]]);
});

test("manual read interrupts only the active long wait; continuation and ACK are not aborted", async () => {
	const waiting = barrier<void>(),
		acking = barrier<void>(),
		ackRelease = barrier<void>();
	const requests: Record<string, unknown>[] = [];
	let waitAborted = false,
		ackAborted = false,
		reads = 0;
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
			return await new Promise((_resolve, reject) =>
				signal?.addEventListener(
					"abort",
					() => {
						waitAborted = true;
						reject(Error("aborted"));
					},
					{ once: true },
				),
			);
		}
		if (args.cursor === "manual") {
			return { items: [item], has_more: true, next_cursor: "next" };
		}
		if (++reads === 1) {
			return { items: [], has_more: true, next_cursor: "cont" };
		}
		return { items: [] };
	}, branch());
	inbox.start(1, false, {
		waitMs: 1000,
		initialDelay: () => 0,
		success: () => 1,
		failure: () => null,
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
	} finally {
		inbox.stop();
	}
});

test("long wait is sent only on the first automatic page, not its continuations", async () => {
	const done = barrier<void>(),
		requests: Record<string, unknown>[] = [];
	const inbox = new Inbox(async (_name, _action, args) => {
		requests.push(args);
		if (args.cursor === "c") {
			done.release();
			return { items: [] };
		}
		return { items: [], has_more: true, next_cursor: "c" };
	}, branch());
	inbox.start(60_000, false, {
		waitMs: 1000,
		initialDelay: () => 0,
		success: () => 60_000,
		failure: () => null,
	});
	try {
		await done.promise;
	} finally {
		inbox.stop();
	}
	expect(requests).toEqual([{ wait_ms: 1000 }, { cursor: "c" }]);
});

test("manual arrival does not cancel an active automatic continuation", async () => {
	const continuation = barrier<void>(),
		release = barrier<void>();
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
		waitMs: 1000,
		initialDelay: () => 0,
		success: () => 60_000,
		failure: () => null,
	});
	try {
		await continuation.promise;
		const manual = inbox.poll("manual");
		release.release();
		await manual;
		expect(aborted).toBe(false);
		expect(calls).toEqual([undefined, "c", "manual"]);
	} finally {
		inbox.stop();
	}
});

test("failure clears the continuation and policy can halt after retry", async () => {
	const done = barrier<void>(),
		requests: unknown[] = [],
		errors: unknown[] = [];
	const expired = Error("cursor_expired");
	const inbox = new Inbox(async (_name, _action, args) => {
		requests.push(args.cursor);
		if (requests.length === 1) {
			return { items: [], has_more: true, next_cursor: "expired" };
		}
		throw expired;
	}, branch());
	inbox.start(1, false, {
		initialDelay: () => 0,
		success: () => 1,
		failure: error => {
			errors.push(error);
			if (errors.length === 2) {
				done.release();
			}
			return errors.length === 1 ? 0 : null;
		},
	});
	try {
		await done.promise;
	} finally {
		inbox.stop();
	}
	expect(requests).toEqual([undefined, "expired", undefined]);
	expect(errors).toEqual([expired, expired]);
});

test("manual receipt progress updates policy and resets the idle timer", async () => {
	const done = barrier<void>(),
		progress: boolean[] = [];
	const inbox = new Inbox(async (_name, action, args) => {
		if (action === "messages.ack") {
			return {};
		}
		if (args.cursor === "manual") {
			return { items: [item] };
		}
		done.release();
		return { items: [] };
	}, branch());
	inbox.start(60_000, false, {
		initialDelay: () => 60_000,
		success: value => {
			progress.push(value);
			return value ? 0 : 60_000;
		},
		failure: () => null,
	});
	try {
		await inbox.poll("manual");
		await done.promise;
		expect(progress[0]).toBe(true);
	} finally {
		inbox.stop();
	}
});

test("manual progress honors a policy retry delay instead of immediately restarting automatic reads", async () => {
	const failed = barrier<void>(),
		retried = barrier<void>();
	let autoReads = 0,
		failures = 0;
	const inbox = new Inbox(async (_name, action, args) => {
		if (action === "messages.ack") {
			return {};
		}
		if (args.cursor === "manual") {
			return { items: [item] };
		}
		autoReads++;
		if (autoReads === 1) {
			throw Error("throttled");
		}
		retried.release();
		return { items: [] };
	}, branch());
	inbox.start(1, false, {
		initialDelay: () => 0,
		success: () => 60,
		failure: () => {
			failures++;
			failed.release();
			return 100;
		},
	});
	try {
		await failed.promise;
		await inbox.poll("manual");
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(autoReads).toBe(1);
		expect(failures).toBe(1);
		await retried.promise;
		expect(autoReads).toBe(2);
	} finally {
		inbox.stop();
	}
});

test("branch replacement during reconcile fences ACK and preserves startTurn", async () => {
	const checking = barrier<void>(),
		release = barrier<void>();
	let current = true,
		turn: boolean | undefined,
		acknowledgements = 0;
	const inbox = new Inbox(
		async (_name, action) => {
			if (action === "messages.ack") {
				acknowledgements++;
			}
			return { items: [item] };
		},
		{
			capture: () => target,
			isCurrent: () => current,
			reconcile: async (_target, _item, startTurn) => {
				turn = startTurn;
				checking.release();
				await release.promise;
				return proof;
			},
		},
	);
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
		return await new Promise((_resolve, reject) =>
			signal?.addEventListener(
				"abort",
				() => {
					cancelled = true;
					reject(Error("cancelled"));
				},
				{ once: true },
			),
		);
	}, branch());
	const request = inbox.poll().catch(() => undefined);
	await started.promise;
	inbox.stop();
	await request;
	expect(cancelled).toBe(true);
});

test("tool-result hosts isolate manual call IDs and never admit a manual page without one", async () => {
	const firstId = "a" as ToolCallId;
	const otherId = "b" as ToolCallId;
	const releaseFirstRead = barrier<void>();
	const requested: Record<string, unknown>[] = [];
	const reconciled: [startTurn: boolean, callId: ToolCallId | undefined][] = [];
	const host: BranchHost = {
		...branch(),
		reconcile: async (_target, _item, startTurn, _signal, id) => {
			reconciled.push([startTurn, id]);
			return null;
		},
		toolResults: { subscribe: () => () => {}, proofs: async () => [] },
	};
	const inbox = new Inbox(async (_name, action, args) => {
		expect(action).toBe("inbox");
		requested.push(args);
		if (requested.length === 1) {
			await releaseFirstRead.promise;
		}
		return { items: [item] };
	}, host);
	inbox.observeToolResults();
	try {
		const firstCall = inbox.poll(undefined, false, firstId);
		const sameCall = inbox.poll(undefined, false, firstId);
		const otherCall = inbox.poll(undefined, false, otherId);
		releaseFirstRead.release();
		await Promise.all([firstCall, sameCall, otherCall]);
		await inbox.poll();
		await inbox.poll(undefined, false, " " as ToolCallId);
		expect(requested).toHaveLength(4);
		expect(reconciled).toEqual([
			[false, firstId],
			[false, otherId],
		]);
	} finally {
		inbox.stop();
	}
});

test("tool-result observation works without auto polling, serializes proof checks and deduplicates events", async () => {
	let notify!: (id: JournalEntryId) => void;
	let unsubscribed = 0;
	let reads = 0;
	let checks = 0;
	const checking = barrier<void>();
	const release = barrier<void>();
	const acked = barrier<void>();
	const acknowledgements: Record<string, unknown>[] = [];
	const inbox = new Inbox(
		async (_name, action, args) => {
			if (action === "inbox") {
				reads++;
				return { items: [] };
			}
			acknowledgements.push(args);
			acked.release();
			return {};
		},
		{
			...branch(),
			toolResults: {
				subscribe(listener) {
					notify = listener;
					return () => {
						unsubscribed++;
					};
				},
				async proofs(_target, id) {
					expect(String(id)).toBe("7");
					checks++;
					checking.release();
					await release.promise;
					return [proof];
				},
			},
		},
	);
	inbox.observeToolResults();
	inbox.observeToolResults();
	const id = "7" as JournalEntryId;
	try {
		notify(id);
		await checking.promise;
		notify(id);
		release.release();
		await acked.promise;
		await inbox.poll(undefined, false, "call" as ToolCallId);
		notify(id); // A confirmed delivery is not acknowledged again by another notification.
		await inbox.poll(undefined, false, "other" as ToolCallId);
		expect(acknowledgements).toEqual([{ delivery_id: "d", stage: "context_enqueued", evidence: proof }]);
		expect(checks).toBe(2);
		expect(reads).toBe(2);
	} finally {
		inbox.stop();
	}
	notify(id);
	await Promise.resolve();
	expect(unsubscribed).toBe(1);
	expect(checks).toBe(2);
});

test.each(["stop", "branch"] as const)(
	"tool-result proof cannot ACK after %s during its SQLite check",
	async transition => {
		let notify!: (id: JournalEntryId) => void;
		let current = true;
		let acknowledgements = 0;
		const checking = barrier<void>();
		const release = barrier<void>();
		const inbox = new Inbox(
			async (_name, action) => {
				if (action === "messages.ack") {
					acknowledgements++;
				}
				return { items: [] };
			},
			{
				...branch(),
				isCurrent: () => current,
				toolResults: {
					subscribe(listener) {
						notify = listener;
						return () => {};
					},
					async proofs() {
						checking.release();
						await release.promise;
						return [proof];
					},
				},
			},
		);
		inbox.observeToolResults();
		try {
			notify("7" as JournalEntryId);
			await checking.promise;
			if (transition === "stop") {
				inbox.stop();
			} else {
				current = false;
			}
			release.release();
			if (transition === "stop") {
				inbox.start(60_000, false, {
					initialDelay: () => 60_000,
					success: () => 60_000,
					failure: () => null,
				});
			}
			await inbox.poll(undefined, false, "flush" as ToolCallId);
			expect(acknowledgements).toBe(0);
		} finally {
			inbox.stop();
		}
	},
);

test("an unavailable subscription drops its events but allows persisted proof recovery through redelivery", async () => {
	let checks = 0;
	let admissions = 0;
	let acknowledgements = 0;
	const inbox = new Inbox(
		async (_name, action) => {
			if (action === "messages.ack") {
				acknowledgements++;
			}
			return { items: [item] };
		},
		{
			...branch(),
			async reconcile() {
				admissions++;
				return proof;
			},
			toolResults: {
				subscribe(notify) {
					notify("7" as JournalEntryId);
					throw Error("unavailable");
				},
				async proofs() {
					checks++;
					return [proof];
				},
			},
		},
	);
	inbox.observeToolResults();
	try {
		await inbox.poll(undefined, false, "call" as ToolCallId);
		expect(checks).toBe(0);
		expect(admissions).toBe(1);
		expect(acknowledgements).toBe(1);
	} finally {
		inbox.stop();
	}
});

test("a read cannot acknowledge proof for a different delivery", async () => {
	let acknowledgements = 0;
	const inbox = new Inbox(
		async (_name, action) => {
			if (action === "messages.ack") {
				acknowledgements++;
			}
			return { items: [item] };
		},
		{ ...branch(), reconcile: async () => ({ ...proof, delivery_id: "other" }) },
	);
	try {
		await inbox.poll();
	} finally {
		inbox.stop();
	}
	expect(acknowledgements).toBe(0);
});

test("tool-result notifications interrupt an automatic long wait without fetching another page themselves", async () => {
	let notify!: (id: JournalEntryId) => void;
	let interrupted = false;
	const waiting = barrier<void>();
	const acked = barrier<void>();
	const reads: Record<string, unknown>[] = [];
	const inbox = new Inbox(
		async (_name, action, args, signal) => {
			if (action === "messages.ack") {
				acked.release();
				return {};
			}
			reads.push(args);
			waiting.release();
			const { promise, reject } = Promise.withResolvers<Record<string, unknown>>();
			signal!.addEventListener(
				"abort",
				() => {
					interrupted = true;
					reject(Error("aborted"));
				},
				{ once: true },
			);
			return promise;
		},
		{
			...branch(),
			toolResults: {
				subscribe(listener) {
					notify = listener;
					return () => {};
				},
				async proofs() {
					return [proof];
				},
			},
		},
	);
	inbox.observeToolResults();
	inbox.start(60_000, false, {
		waitMs: 1000,
		initialDelay: () => 0,
		success: () => 60_000,
		failure: () => null,
	});
	try {
		await waiting.promise;
		notify("7" as JournalEntryId);
		await acked.promise;
		expect(interrupted).toBe(true);
		expect(reads).toEqual([{ wait_ms: 1000 }]);
	} finally {
		inbox.stop();
	}
});

test("durable manual calls have independent cancellation and a cancelled page cannot be admitted", async () => {
	const firstReadStarted = barrier<void>();
	const releaseFirstRead = barrier<void>();
	const firstCaller = new AbortController();
	const secondCaller = new AbortController();
	let reads = 0;
	let admissions = 0;
	let acknowledgements = 0;
	const inbox = new Inbox(
		async (_name, action) => {
			if (action === "messages.ack") {
				acknowledgements++;
				return {};
			}
			reads++;
			if (reads === 1) {
				firstReadStarted.release();
				await releaseFirstRead.promise;
			}
			return { items: [item] };
		},
		{
			...branch(),
			manualCancellation: true,
			async reconcile(_target, _item, _turn, signal) {
				expect(signal.aborted).toBe(false);
				admissions++;
				return proof;
			},
		},
	);
	try {
		const firstReadRejected = inbox.poll(undefined, false, undefined, firstCaller.signal).then(
			() => false,
			() => true,
		);
		await firstReadStarted.promise;
		const secondRead = inbox.poll(undefined, false, undefined, secondCaller.signal);
		firstCaller.abort();
		releaseFirstRead.release();
		expect(await firstReadRejected).toBe(true);
		expect((await secondRead).items).toEqual([item]);
		expect(reads).toBe(2);
		expect(admissions).toBe(1);
		expect(acknowledgements).toBe(1);
	} finally {
		inbox.stop();
	}
});

test.each(["leaf", "cancel"] as const)(
	"ACK rechecks %s at dispatch after asynchronous transport preparation",
	async transition => {
		const preparing = barrier<void>();
		const release = barrier<void>();
		const caller = new AbortController();
		let current = true;
		let sent = 0;
		const inbox = new Inbox(
			async (_name, action, _args, _signal, beforeSend) => {
				if (action === "inbox") {
					return { items: [item] };
				}
				preparing.release();
				await release.promise;
				if (beforeSend?.() !== true) {
					throw Error("not dispatched");
				}
				sent++;
				return {};
			},
			{ ...branch(), manualCancellation: true, isCurrent: () => current },
		);
		try {
			const read = inbox.poll(undefined, false, undefined, caller.signal);
			await preparing.promise;
			if (transition === "leaf") {
				current = false;
			} else {
				caller.abort();
			}
			release.release();
			await read;
			expect(sent).toBe(0);
		} finally {
			inbox.stop();
		}
	},
);
