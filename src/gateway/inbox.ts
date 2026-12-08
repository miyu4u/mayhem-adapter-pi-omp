import type { JournalEntryId, NativeSessionId } from "../types";
import type { InboxPollPolicy } from "./poll-policy";

export type BranchTarget = {
	readonly nativeId: NativeSessionId;
	readonly file: string;
	readonly leaf: JournalEntryId | null;
};

export type InboxDelivery = {
	delivery_id: string;
	message_id?: unknown;
	payload: unknown;
	recipient_session_id?: unknown;
};

export type BranchEvidence = {
	source: "omp_session_branch" | "pi_session_branch";
	host_session_id: string;
	session_id: string;
	branch_id: JournalEntryId;
	entry_id: JournalEntryId;
	delivery_id: string;
};

export interface BranchHost {
	capture(): BranchTarget | null;
	isCurrent(target: BranchTarget, entryId?: JournalEntryId): boolean;
	reconcile(
		target: BranchTarget, delivery: InboxDelivery, startTurn: boolean, signal: AbortSignal,
	): Promise<BranchEvidence | null>;
}

type Call = (
	name: "mayhem" | "mayhem_ops", action: string, args: Record<string, unknown>,
	signal?: AbortSignal,
) => Promise<Record<string, unknown>>;

type PageResult = { page: Record<string, unknown>; progress: boolean; waited: boolean };
type ReadJob = {
	cursor: string | undefined;
	startTurn: boolean;
	target: BranchTarget | null;
	signal: AbortSignal;
	auto: boolean;
	waitMs: number | undefined;
	resolve: (result: PageResult) => void;
	reject: (error: unknown) => void;
};

function isDelivery(value: unknown): value is InboxDelivery {
	return typeof value === "object" && value !== null && "delivery_id" in value
		&& typeof value.delivery_id === "string" && value.delivery_id.trim().length > 0 && "payload" in value;
}

/** Both the timer and the native tool enter the same serialized, branch-bound reader. */
export class Inbox {
	private lifetime = new AbortController();
	private timer?: ReturnType<typeof setTimeout>;
	private running = false;
	private active = false;
	private activeWait?: AbortController;
	private readonly manual: ReadJob[] = [];
	private readonly automatic: ReadJob[] = [];
	private readonly pages = new Map<string, Promise<PageResult>>();
	private readonly acknowledged = new Set<string>();
	private readonly cursors = new Set<string>();

	constructor(private readonly call: Call, private readonly host: BranchHost) {}

	start(intervalMs: number, startTurn: boolean, policy?: InboxPollPolicy): void {
		if (this.running) return;
		this.running = true;
		if (this.lifetime.signal.aborted) this.lifetime = new AbortController();
		const signal = this.lifetime.signal;
		let cursor: string | undefined;
		let budget = 0;
		const visited = new Set<string>();
		const schedule = (delay: number) => {
			if (!signal.aborted) this.timer = setTimeout(() => {
				this.timer = undefined;
				void tick();
			}, delay);
		};
		const tick = async () => {
			if (signal.aborted) return;
			try {
				const { page, progress, waited } = await this.enqueue(cursor, startTurn, true, cursor === undefined ? policy?.waitMs : undefined);
				if (signal.aborted) return;
				const next = page.has_more === true && typeof page.next_cursor === "string" && page.next_cursor.length > 0
					&& page.next_cursor !== cursor && !visited.has(page.next_cursor) ? page.next_cursor : undefined;
				// Recovering the head is not a successful resync if its continuation
				// immediately expires again. Avoid an endless head/expired cycle.
				const delay = policy?.success(progress, cursor !== undefined || next === undefined) ?? intervalMs;
				if (next !== undefined) visited.add(next);
				cursor = next;
				budget++;
				if (cursor !== undefined && budget < 3) {
					void tick();
					return;
				}
				if (cursor === undefined) visited.clear();
				budget = 0;
				// A full empty wait already paced this reader. Re-arm it without
				// adding a second idle interval; fast empty/repeated pages back off.
				schedule(waited ? 0 : delay);
			} catch (error) {
				if (signal.aborted) return;
				if (error === waitInterrupted) {
					schedule(0);
					return;
				}
				// A cursor is not a receipt. Revisit unacknowledged items after a read failure.
				cursor = undefined;
				visited.clear();
				budget = 0;
				const delay = policy ? policy.failure(error) : intervalMs;
				if (delay !== null) schedule(delay);
			}
		};
		this.manualProgress = () => {
			if (!signal.aborted && policy) {
				const delay = policy.success(true);
				if (this.timer !== undefined) {
					clearTimeout(this.timer);
					schedule(delay);
				}
			}
		};
		const initial = policy?.initialDelay() ?? 0;
		if (initial === 0) void tick();
		else schedule(initial);
	}

	private manualProgress?: () => void;

	stop(): void {
		this.lifetime.abort();
		this.running = false;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.manualProgress = undefined;
		this.pages.clear();
	}

	poll(cursor?: string, startTurn = false): Promise<Record<string, unknown>> {
		this.activeWait?.abort();
		return this.enqueue(cursor, startTurn, false).then(({ page }) => page);
	}

	private enqueue(cursor: string | undefined, startTurn: boolean, auto: boolean, waitMs?: number): Promise<PageResult> {
		const signal = this.lifetime.signal;
		if (signal.aborted) return Promise.reject(new Error("inbox_stopped"));
		const target = this.host.capture();
		const key = JSON.stringify([target?.nativeId, target?.file, target?.leaf, cursor, startTurn]);
		const active = this.pages.get(key);
		if (active) return active;
		const read = new Promise<PageResult>((resolve, reject) => {
			(auto ? this.automatic : this.manual).push({ cursor, startTurn, target, signal, auto, waitMs, resolve, reject });
		});
		// An explicit read must not inherit a long wait that is still queued
		// behind another job (and therefore does not yet have an AbortController).
		if (!waitMs) this.pages.set(key, read);
		void read.then(({ progress }) => {
			if (this.pages.get(key) === read) this.pages.delete(key);
			if (!auto && progress && !signal.aborted) this.manualProgress?.();
		}, () => {
			if (this.pages.get(key) === read) this.pages.delete(key);
		});
		this.pump();
		return read;
	}

	private pump(): void {
		if (this.active) return;
		const job = this.manual.shift() ?? this.automatic.shift();
		if (!job) return;
		this.active = true;
		void this.read(job).then(job.resolve, job.reject).finally(() => {
			this.active = false;
			this.pump();
		});
	}

	private async read({ cursor, startTurn, target, signal, auto, waitMs }: ReadJob): Promise<PageResult> {
		signal.throwIfAborted();
		const args: Record<string, unknown> = cursor === undefined ? {} : { cursor };
		if (auto && waitMs !== undefined) args.wait_ms = waitMs;
		const wait = auto && waitMs !== undefined && waitMs > 0 ? new AbortController() : undefined;
		if (wait) {
			this.activeWait = wait;
		}
		const abortWait = () => wait?.abort();
		signal.addEventListener("abort", abortWait, { once: true });
		let page: Record<string, unknown>;
		const started = wait ? performance.now() : 0;
		try {
			page = await this.call("mayhem", "inbox", args, wait?.signal ?? signal);
		} catch (error) {
			if (wait?.signal.aborted && !signal.aborted) throw waitInterrupted;
			throw error;
		} finally {
			signal.removeEventListener("abort", abortWait);
			if (this.activeWait === wait) this.activeWait = undefined;
		}
		signal.throwIfAborted();
		if (wait?.signal.aborted) throw waitInterrupted;
		const waited = !!wait && waitMs !== undefined && performance.now() - started >= waitMs
			&& Array.isArray(page.items) && page.items.length === 0 && page.has_more !== true;
		let progress = false;
		if (page.has_more === true && typeof page.next_cursor === "string" && page.next_cursor.length > 0 && page.next_cursor !== cursor) {
			if (!this.cursors.has(page.next_cursor)) progress = true;
			this.cursors.add(page.next_cursor);
		}
		if (target && Array.isArray(page.items)) {
			const disputed = new Set<string>();
			const seen = new Set<string>();
			for (const item of page.items) {
				if (!isDelivery(item)) continue;
				if (seen.has(item.delivery_id)) disputed.add(item.delivery_id);
				seen.add(item.delivery_id);
			}
			for (const item of page.items) {
				if (signal.aborted || !this.host.isCurrent(target)) break;
				if (!isDelivery(item) || disputed.has(item.delivery_id)) continue;
				const proof = await this.host.reconcile(target, item, startTurn, signal);
				if (!proof || signal.aborted || !this.host.isCurrent(target, proof.branch_id)) continue;
				try {
					await this.call("mayhem_ops", "messages.ack", {
						delivery_id: item.delivery_id, stage: "context_enqueued", evidence: proof,
					}, signal);
					if (!signal.aborted && !this.acknowledged.has(item.delivery_id)) {
						this.acknowledged.add(item.delivery_id);
						progress = true;
					}
				} catch {
					// The broker may already have committed. A redelivery reconciles the journal again.
				}
			}
		}
		return { page, progress, waited };
	}
}

const waitInterrupted = Symbol("manual inbox read interrupted automatic wait");
