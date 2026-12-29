import { waitInterrupted } from "../config";
import type { JournalEntryId, NativeSessionId, ToolCallId } from "../types";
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

export interface BranchToolResults {
	subscribe(notify: (entryId: JournalEntryId) => void): () => void;
	proofs(target: BranchTarget, entryId: JournalEntryId, signal: AbortSignal): Promise<BranchEvidence[]>;
}

export interface BranchHost {
	/** Durable jobs honor the calling tool's signal without changing legacy page coalescing. */
	readonly manualCancellation?: true;
	capture(): BranchTarget | null;
	isCurrent(target: BranchTarget, entryId?: JournalEntryId): boolean;
	reconcile(
		target: BranchTarget,
		delivery: InboxDelivery,
		startTurn: boolean,
		signal: AbortSignal,
		toolCallId?: ToolCallId,
	): Promise<BranchEvidence | null>;
	readonly toolResults?: BranchToolResults;
}

type Call = (
	name: "mayhem" | "mayhem_ops",
	action: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
	beforeSend?: () => boolean,
) => Promise<Record<string, unknown>>;

type PageResult = { page: Record<string, unknown>; progress: boolean; waited: boolean };
type ReadJob = {
	cursor: string | undefined;
	startTurn: boolean;
	target: BranchTarget | null;
	signal: AbortSignal;
	auto: boolean;
	waitMs: number | undefined;
	toolCallId: ToolCallId | undefined;
	resolve: (result: PageResult) => void;
	reject: (error: unknown) => void;
};
type ResultJob = { entryId: JournalEntryId; target: BranchTarget; signal: AbortSignal };

function isDelivery(value: unknown): value is InboxDelivery {
	return (
		typeof value === "object" &&
		value !== null &&
		"delivery_id" in value &&
		typeof value.delivery_id === "string" &&
		value.delivery_id.trim().length > 0 &&
		"payload" in value
	);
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
	private readonly results: ResultJob[] = [];
	private readonly pendingResults = new Map<JournalEntryId, AbortSignal>();
	private readonly pages = new Map<string, Promise<PageResult>>();
	private readonly acknowledged = new Set<string>();
	private readonly cursors = new Set<string>();
	private readonly signalIds = new WeakMap<AbortSignal, number>();
	private nextSignalId = 0;
	private unsubscribeResults?: () => void;
	private observingResults = false;
	private resultsUnavailable = false;

	constructor(
		private readonly call: Call,
		private readonly host: BranchHost,
	) {}

	/** Notifications trigger a journal check; they are never receipt evidence. */
	observeToolResults(): void {
		if (!this.host.toolResults || this.observingResults || this.lifetime.signal.aborted) {
			return;
		}
		this.observingResults = true;
		const signal = this.lifetime.signal;
		let subscribed = false;
		try {
			const unsubscribe = this.host.toolResults.subscribe(entryId => {
				if (signal.aborted || this.resultsUnavailable || this.pendingResults.has(entryId)) {
					return;
				}
				const target = this.host.capture();
				if (!target) {
					return;
				}
				this.pendingResults.set(entryId, signal);
				this.results.push({ entryId, target, signal });
				this.activeWait?.abort();
				// A synchronous notification stays queued until subscription succeeds.
				if (subscribed) {
					this.pump();
				}
			});
			if (typeof unsubscribe !== "function") {
				throw new Error("invalid_tool_result_subscription");
			}
			if (signal.aborted) {
				unsubscribe();
				return;
			}
			this.unsubscribeResults = unsubscribe;
			subscribed = true;
			this.pump();
		} catch {
			this.resultsUnavailable = true;
			this.results.length = 0;
			this.pendingResults.clear();
		}
	}

	start(intervalMs: number, startTurn: boolean, policy?: InboxPollPolicy): void {
		if (this.running) {
			return;
		}
		this.running = true;
		if (this.lifetime.signal.aborted) {
			this.lifetime = new AbortController();
		}
		const signal = this.lifetime.signal;
		let cursor: string | undefined;
		let budget = 0;
		const visited = new Set<string>();
		const schedule = (delay: number) => {
			if (signal.aborted) {
				return;
			}
			this.timer = setTimeout(() => {
				this.timer = undefined;
				void tick();
			}, delay);
		};
		const tick = async () => {
			if (signal.aborted) {
				return;
			}
			try {
				const waitMs = cursor === undefined ? policy?.waitMs : undefined;
				const { page, progress, waited } = await this.enqueue(cursor, startTurn, true, waitMs);
				if (signal.aborted) {
					return;
				}
				const next =
					page.has_more === true &&
					typeof page.next_cursor === "string" &&
					page.next_cursor.length > 0 &&
					page.next_cursor !== cursor &&
					!visited.has(page.next_cursor)
						? page.next_cursor
						: undefined;
				// Recovering the head is not a successful resync if its continuation
				// immediately expires again. Avoid an endless head/expired cycle.
				const delay = policy?.success(progress, cursor !== undefined || next === undefined) ?? intervalMs;
				if (next !== undefined) {
					visited.add(next);
				}
				cursor = next;
				budget++;
				if (cursor !== undefined && budget < 3) {
					void tick();
					return;
				}
				if (cursor === undefined) {
					visited.clear();
				}
				budget = 0;
				// A full empty wait already paced this reader. Re-arm it without
				// adding a second idle interval; fast empty/repeated pages back off.
				schedule(waited ? 0 : delay);
			} catch (error) {
				if (signal.aborted) {
					return;
				}
				if (error === waitInterrupted) {
					schedule(0);
					return;
				}
				// A cursor is not a receipt. Revisit unacknowledged items after a read failure.
				cursor = undefined;
				visited.clear();
				budget = 0;
				const delay = policy ? policy.failure(error) : intervalMs;
				if (delay !== null) {
					schedule(delay);
				}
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
		if (initial === 0) {
			void tick();
		} else {
			schedule(initial);
		}
	}

	private manualProgress?: () => void;

	stop(): void {
		this.lifetime.abort();
		try {
			this.unsubscribeResults?.();
		} catch {
			// The lifetime also fences late callbacks.
		}
		this.unsubscribeResults = undefined;
		this.observingResults = false;
		this.resultsUnavailable = false;
		this.results.length = 0;
		this.pendingResults.clear();
		this.running = false;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.manualProgress = undefined;
		this.pages.clear();
	}

	poll(
		cursor?: string,
		startTurn = false,
		toolCallId?: ToolCallId,
		signal?: AbortSignal,
	): Promise<Record<string, unknown>> {
		this.activeWait?.abort();
		return this.enqueue(cursor, startTurn, false, undefined, toolCallId, signal).then(({ page }) => page);
	}

	private enqueue(
		cursor: string | undefined,
		startTurn: boolean,
		auto: boolean,
		waitMs?: number,
		toolCallId?: ToolCallId,
		caller?: AbortSignal,
	): Promise<PageResult> {
		const callSignal = this.host.manualCancellation && !auto ? caller : undefined;
		const signal = callSignal ? AbortSignal.any([this.lifetime.signal, callSignal]) : this.lifetime.signal;
		if (signal.aborted) {
			return Promise.reject(new Error("inbox_stopped"));
		}
		if (callSignal && !this.signalIds.has(callSignal)) {
			this.signalIds.set(callSignal, ++this.nextSignalId);
		}
		const target = this.host.capture();
		const key = JSON.stringify([
			target?.nativeId,
			target?.file,
			target?.leaf,
			cursor,
			startTurn,
			...(this.host.toolResults ? [auto, toolCallId] : []),
			...(callSignal ? [this.signalIds.get(callSignal)] : []),
		]);
		const existingRead = this.pages.get(key);
		if (existingRead) {
			return existingRead;
		}
		const read = new Promise<PageResult>((resolve, reject) => {
			const queue = auto ? this.automatic : this.manual;
			queue.push({ cursor, startTurn, target, signal, auto, waitMs, toolCallId, resolve, reject });
		});
		// An explicit read must not inherit a long wait that is still queued
		// behind another job (and therefore does not yet have an AbortController).
		if (!waitMs) {
			this.pages.set(key, read);
		}
		const forgetRead = () => {
			if (this.pages.get(key) === read) {
				this.pages.delete(key);
			}
		};
		void read.then(({ progress }) => {
			forgetRead();
			if (!auto && progress && !signal.aborted) {
				this.manualProgress?.();
			}
		}, forgetRead);
		this.pump();
		return read;
	}

	private pump(): void {
		if (this.active) {
			return;
		}
		const job = this.manual.shift() ?? this.results.shift() ?? this.automatic.shift();
		if (!job) {
			return;
		}
		this.active = true;
		const isResultJob = "entryId" in job;
		const running = isResultJob
			? this.checkToolResult(job).catch(() => {
					// Retry through a later notification or redelivery.
				})
			: this.read(job).then(job.resolve, job.reject);
		void running.finally(() => {
			if (isResultJob && this.pendingResults.get(job.entryId) === job.signal) {
				this.pendingResults.delete(job.entryId);
			}
			this.active = false;
			this.pump();
		});
	}

	private async checkToolResult({ entryId, target, signal }: ResultJob): Promise<void> {
		if (this.resultsUnavailable || signal.aborted || !this.host.toolResults || !this.host.isCurrent(target)) {
			return;
		}
		const proofs = await this.host.toolResults.proofs(target, entryId, signal);
		for (const proof of proofs) {
			if (signal.aborted || !this.host.isCurrent(target)) {
				break;
			}
			if (this.acknowledged.has(proof.delivery_id)) {
				continue;
			}
			if (await this.acknowledge(target, proof, signal)) {
				this.manualProgress?.();
			}
		}
	}

	private async acknowledge(target: BranchTarget, proof: BranchEvidence, signal: AbortSignal): Promise<boolean> {
		if (signal.aborted || !proof.delivery_id.trim() || !this.host.isCurrent(target, proof.branch_id)) {
			return false;
		}
		try {
			const beforeSend = () => !signal.aborted && this.host.isCurrent(target, proof.branch_id);
			await this.call(
				"mayhem_ops",
				"messages.ack",
				{
					delivery_id: proof.delivery_id,
					stage: "context_enqueued",
					evidence: proof,
				},
				signal,
				beforeSend,
			);
			if (!signal.aborted && !this.acknowledged.has(proof.delivery_id)) {
				this.acknowledged.add(proof.delivery_id);
				return true;
			}
		} catch {
			// The broker may already have committed. A redelivery reconciles the journal again.
		}
		return false;
	}

	private async read({ cursor, startTurn, target, signal, auto, waitMs, toolCallId }: ReadJob): Promise<PageResult> {
		signal.throwIfAborted();
		const args: Record<string, unknown> = cursor === undefined ? {} : { cursor };
		if (auto && waitMs !== undefined) {
			args.wait_ms = waitMs;
		}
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
			if (wait?.signal.aborted && !signal.aborted) {
				throw waitInterrupted;
			}
			throw error;
		} finally {
			signal.removeEventListener("abort", abortWait);
			if (this.activeWait === wait) {
				this.activeWait = undefined;
			}
		}
		signal.throwIfAborted();
		if (wait?.signal.aborted) {
			throw waitInterrupted;
		}
		const waited =
			!!wait &&
			waitMs !== undefined &&
			performance.now() - started >= waitMs &&
			Array.isArray(page.items) &&
			page.items.length === 0 &&
			page.has_more !== true;
		let progress = false;
		if (
			page.has_more === true &&
			typeof page.next_cursor === "string" &&
			page.next_cursor.length > 0 &&
			page.next_cursor !== cursor
		) {
			if (!this.cursors.has(page.next_cursor)) {
				progress = true;
			}
			this.cursors.add(page.next_cursor);
		}
		if (!target || !Array.isArray(page.items)) {
			return { page, progress, waited };
		}
		if (this.host.toolResults && !auto && !toolCallId?.trim()) {
			return { page, progress, waited };
		}

		const disputed = new Set<string>();
		const seen = new Set<string>();
		for (const item of page.items) {
			if (!isDelivery(item)) {
				continue;
			}
			if (seen.has(item.delivery_id)) {
				disputed.add(item.delivery_id);
			}
			seen.add(item.delivery_id);
		}
		for (const item of page.items) {
			if (signal.aborted || !this.host.isCurrent(target)) {
				break;
			}
			if (!isDelivery(item) || disputed.has(item.delivery_id)) {
				continue;
			}
			const proof = await this.host.reconcile(target, item, startTurn, signal, toolCallId);
			if (!proof || proof.delivery_id !== item.delivery_id) {
				continue;
			}
			if (await this.acknowledge(target, proof, signal)) {
				progress = true;
			}
		}
		return { page, progress, waited };
	}
}
