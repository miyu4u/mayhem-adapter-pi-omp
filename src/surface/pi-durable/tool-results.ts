import { createHash } from "node:crypto";
import { conversationTool, inboxIntentType, inboxMessageType, manualWithoutProof } from "../../config";
import type { BranchEvidence, BranchTarget, BranchToolResults, InboxDelivery } from "../../gateway";
import type { JournalEntryId, ToolCallId } from "../../types";
import { asRecord, isNonBlankString } from "../../validation";
import { inboundMessage } from "../common/inbound";
import type { DurableDraft, DurableSessionV1 } from "./interface";
import type { DurableEntry, DurableSnapshot, DurableSubmission } from "./journal";
import {
	findResult,
	lastAssistantBoundary,
	successfulRoundAt,
	type InboxCall,
	type InboxResult,
	type RoundResult,
} from "./tool-round";
import { deliveryIdentity, isDurableId, matchesDelivery, parseDurableId, type DeliveryIdentity } from "./validation";

interface Delivery extends DeliveryIdentity {
	readonly contentHash: string;
}

interface Intent extends InboxCall {
	readonly id: number;
}

export type DurableToolDecision =
	| { kind: "core" }
	| { kind: "manual"; proof: BranchEvidence | null; draft?: DurableDraft };

interface Hooks {
	port: DurableSessionV1;
	nativeId: string;
	sessionId: string;
	requestId(deliveryId: string): string;
	read<T>(target: BranchTarget, signal: AbortSignal, inspect: (snapshot: DurableSnapshot) => T): Promise<T | null>;
	evidence(tip: number, entryId: number, deliveryId: string): BranchEvidence;
}

export interface DurableToolResults {
	inspect(
		journal: DurableSnapshot,
		item: InboxDelivery,
		content: string,
		toolCallId?: ToolCallId,
	): DurableToolDecision;
	readonly toolResults?: BranchToolResults;
}

function hash(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

/** The base remains the delivery key. Only a fresh explicit call gets a secondary retry marker key. */
function retryKey(baseKey: string, { callEntryId, toolCallId }: InboxCall): string {
	return `${baseKey}:tool:${hash(JSON.stringify([callEntryId, toolCallId]))}`;
}

function isVisibleMarker(journal: DurableSnapshot, marker: Intent, result: InboxResult): boolean {
	if (marker.id >= result.id) {
		return false;
	}
	const entry = journal.entry(marker.id);
	return entry !== undefined && journal.activeModel(entry)?.length === 0;
}

export class PiDurableToolResults implements DurableToolResults, BranchToolResults {
	private readonly subscribeToPort: DurableSessionV1["onToolResultCommitted"];
	private subscriptionFailed = false;

	constructor(private readonly hooks: Hooks) {
		this.subscribeToPort = hooks.port.onToolResultCommitted;
	}

	get toolResults(): BranchToolResults | undefined {
		return this.subscribeToPort ? this : undefined;
	}

	private readIntent(entry: DurableEntry | undefined, delivery: Delivery): Intent | undefined {
		if (entry?.kind !== inboxIntentType || entry.head !== null) {
			return;
		}
		const { record } = entry;
		if (record.model !== undefined || record.edits !== undefined) {
			return;
		}
		const data = asRecord(record.data);
		if (
			!data ||
			!matchesDelivery(data, this.hooks.nativeId, this.hooks.sessionId, delivery) ||
			data.contentHash !== delivery.contentHash
		) {
			return;
		}
		const { callEntryId, toolCallId } = data;
		if (!isDurableId(callEntryId) || callEntryId >= entry.id || !isNonBlankString(toolCallId)) {
			return;
		}
		return { id: entry.id, callEntryId, toolCallId };
	}

	private committedIntent(
		journal: DurableSnapshot,
		submission: DurableSubmission | undefined,
		delivery: Delivery,
	): Intent | undefined {
		if (submission?.type === "write") {
			return this.readIntent(journal.entry(submission.entry), delivery);
		}
	}

	private pageDelivery(result: InboxResult, deliveryId: string): Delivery | undefined {
		const item = result.page.get(deliveryId);
		if (!item) {
			return;
		}
		const incoming = inboundMessage(item);
		const identity = deliveryIdentity(item, this.hooks.sessionId);
		if (incoming && identity) {
			return { ...identity, contentHash: hash(incoming.content) };
		}
	}

	private proofFor(
		journal: DurableSnapshot,
		marker: Intent,
		result: RoundResult,
		delivery: Delivery,
	): BranchEvidence | null {
		if (journal.tip === null || result.state !== "success" || !isVisibleMarker(journal, marker, result)) {
			return null;
		}
		const received = this.pageDelivery(result, delivery.deliveryId);
		if (!received || received.messageId !== delivery.messageId || received.contentHash !== delivery.contentHash) {
			return null;
		}
		return this.hooks.evidence(journal.tip, result.id, delivery.deliveryId);
	}

	private retryProof(journal: DurableSnapshot, key: string, base: Intent, delivery: Delivery): BranchEvidence | null {
		if (journal.tip === null) {
			return null;
		}
		// Finish the kind-filtered cursor before finding calls/results through the same cached statement.
		const attempts: Intent[] = [];
		const start = Math.max(base.id + 1, journal.head ?? 1);
		for (const entry of journal.entries(start, journal.tip, inboxIntentType)) {
			const candidate = this.readIntent(entry, delivery);
			if (candidate && candidate.callEntryId > base.callEntryId) {
				attempts.push(candidate);
			}
		}
		for (const candidate of attempts) {
			const submission = journal.submission(retryKey(key, candidate));
			if (submission?.type !== "write" || submission.entry !== candidate.id) {
				continue;
			}
			const proof = this.proofFor(journal, candidate, findResult(journal, candidate), delivery);
			if (proof) {
				return proof;
			}
		}
		return null;
	}

	/** Both markers are metadata-only; retrying an unavailable result never adds model input. */
	private admitCall(
		journal: DurableSnapshot,
		key: string,
		delivery: Delivery,
		toolCallId?: ToolCallId,
		base?: Intent,
	): DurableToolDecision {
		if (!this.subscribeToPort || this.subscriptionFailed || !isNonBlankString(toolCallId) || journal.tip === null) {
			return manualWithoutProof;
		}
		const latest = lastAssistantBoundary(journal, journal.tip);
		if (!latest || (base && latest.id <= base.callEntryId)) {
			return manualWithoutProof;
		}
		const call = { callEntryId: latest.id, toolCallId };
		if (findResult(journal, call).state !== "missing") {
			return manualWithoutProof;
		}
		const nextKey = base ? retryKey(key, call) : key;
		if (base && journal.submission(nextKey)) {
			return manualWithoutProof;
		}
		const { nativeId, sessionId } = this.hooks;
		const data = { version: 1, nativeSessionId: nativeId, sessionId, ...delivery, ...call };
		return {
			...manualWithoutProof,
			draft: { type: "write", requestId: nextKey, entry: { kind: inboxIntentType, data } },
		};
	}

	inspect(
		journal: DurableSnapshot,
		item: InboxDelivery,
		content: string,
		toolCallId?: ToolCallId,
	): DurableToolDecision {
		const { requestId, sessionId } = this.hooks;
		const identity = deliveryIdentity(item, sessionId);
		if (!identity) {
			return manualWithoutProof;
		}
		const key = requestId(identity.deliveryId);
		const submission = journal.submission(key);
		if (!submission) {
			if (!this.subscribeToPort || toolCallId === undefined) {
				return { kind: "core" };
			}
			return this.admitCall(journal, key, { ...identity, contentHash: hash(content) }, toolCallId);
		}
		if (journal.entry(submission.entry)?.kind === inboxMessageType) {
			return { kind: "core" };
		}

		const delivery = { ...identity, contentHash: hash(content) };
		const base = this.committedIntent(journal, submission, delivery);
		if (!base) {
			return manualWithoutProof;
		}
		const result = findResult(journal, base);
		const proof = this.proofFor(journal, base, result, delivery) ?? this.retryProof(journal, key, base, delivery);
		if (proof) {
			return { kind: "manual", proof };
		}
		// A valid but mismatched page or ambiguous ownership must not authorize another write.
		if (result.state === "success" || result.state === "blocked") {
			return manualWithoutProof;
		}
		return this.admitCall(journal, key, delivery, toolCallId, base);
	}

	private markerForCall(journal: DurableSnapshot, delivery: Delivery, call: InboxCall): Intent | undefined {
		const key = this.hooks.requestId(delivery.deliveryId);
		const base = this.committedIntent(journal, journal.submission(key), delivery);
		if (!base || call.callEntryId < base.callEntryId) {
			return;
		}
		if (call.callEntryId === base.callEntryId) {
			return base.toolCallId === call.toolCallId ? base : undefined;
		}
		const retry = this.committedIntent(journal, journal.submission(retryKey(key, call)), delivery);
		if (!retry || retry.id <= base.id) {
			return;
		}
		if (retry.callEntryId === call.callEntryId && retry.toolCallId === call.toolCallId) {
			return retry;
		}
	}

	private resultProofs(journal: DurableSnapshot, id: number): BranchEvidence[] {
		if (journal.tip === null) {
			return [];
		}
		const round = successfulRoundAt(journal, id);
		if (!round) {
			return [];
		}
		const proofs: BranchEvidence[] = [];
		for (const deliveryId of round.result.page.keys()) {
			const delivery = this.pageDelivery(round.result, deliveryId);
			if (!delivery) {
				continue;
			}
			const marker = this.markerForCall(journal, delivery, round.call);
			if (marker && isVisibleMarker(journal, marker, round.result)) {
				proofs.push(this.hooks.evidence(journal.tip, id, deliveryId));
			}
		}
		return proofs;
	}

	subscribe(notify: (entryId: JournalEntryId) => void): () => void {
		let subscribed = false;
		try {
			const unsubscribe = this.subscribeToPort?.call(this.hooks.port, ({ toolName, entryId }) => {
				if (subscribed && toolName === conversationTool.name && isDurableId(entryId)) {
					notify(String(entryId) as JournalEntryId);
				}
			});
			if (typeof unsubscribe !== "function") {
				throw new Error("Invalid Durable tool result subscription");
			}
			subscribed = true;
			return () => {
				subscribed = false;
				unsubscribe();
			};
		} catch (error) {
			this.subscriptionFailed = true;
			throw error;
		}
	}

	async proofs(target: BranchTarget, entryId: JournalEntryId, signal: AbortSignal): Promise<BranchEvidence[]> {
		const id = parseDurableId(entryId);
		if (signal.aborted || id === undefined) {
			return [];
		}
		const proofs = await this.hooks.read(target, signal, journal => this.resultProofs(journal, id));
		return signal.aborted ? [] : (proofs ?? []);
	}
}
