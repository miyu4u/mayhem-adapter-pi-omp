import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { assistantKind, conversationTool, inboxMessageType, userKind } from "../../config";
import type {
	BranchEvidence,
	BranchHost,
	BranchScope,
	BranchTarget,
	BranchToolResults,
	InboxDelivery,
} from "../../gateway";
import type { JournalEntryId, MayhemSessionId, NativeSessionId, ToolCallId } from "../../types";
import { asRecord } from "../../validation";
import { inboundMessage } from "../common/inbound";
import type { IncomingMessage } from "../interface";
import type { DurableBranchContext, DurableDraft, DurableSessionV1 } from "./interface";
import { PiDurableJournal, type DurableEntry, type DurableSnapshot, type DurableSubmission } from "./journal";
import { PiDurableToolResults, type DurableToolResults } from "./tool-results";
import {
	deliveryIdentity,
	isDurableSession,
	matchesDelivery,
	parseDurableId,
	singleMessage,
	type DeliveryIdentity,
} from "./validation";

export function durableRequestId(scope: BranchScope, nativeId: string, sessionId: string, deliveryId: string): string {
	const key = [scope.endpoint, scope.workspace, scope.profile, nativeId, 1, sessionId, deliveryId];
	return `mayhem.inbox.v1:${createHash("sha256").update(JSON.stringify(key), "utf8").digest("hex")}`;
}

function parseLeaf(leaf: string | null): number | null {
	if (leaf === null) {
		return null;
	}
	const id = parseDurableId(leaf);
	if (id === undefined) {
		throw new Error("Invalid Durable leaf");
	}
	return id;
}

interface FileIdentity {
	dev: bigint;
	ino: bigint;
}

function fileIdentity(file: string): FileIdentity | undefined {
	try {
		const stat = lstatSync(file, { bigint: true });
		if (stat.isFile() && stat.nlink === 1n) {
			return { dev: stat.dev, ino: stat.ino };
		}
	} catch {
		// A changed or missing SQLite path is never a new binding.
	}
}

function assistantResponse(model: unknown): "stop" | "length" | "toolUse" | undefined {
	const message = singleMessage(model);
	if (message?.role !== "assistant" || !Array.isArray(message.content)) {
		return;
	}
	const { stopReason } = message;
	if (stopReason === "stop" || stopReason === "length") {
		return stopReason;
	}
	if (stopReason !== "toolUse") {
		return;
	}
	for (const raw of message.content) {
		const block = asRecord(raw);
		if (block?.type !== "toolCall" || typeof block.id !== "string" || !block.id) {
			continue;
		}
		if (typeof block.name === "string" && block.name) {
			return stopReason;
		}
	}
}

function interruptsFirstTurn(kind: string, model: unknown): boolean {
	const messages = Array.isArray(model) ? model : [];
	if (kind === userKind || messages.some(raw => asRecord(raw)?.role === "user")) {
		return true;
	}
	const hasAssistant = kind === assistantKind || messages.some(raw => asRecord(raw)?.role === "assistant");
	return hasAssistant && assistantResponse(model) !== "toolUse";
}

function isFirstResponse(journal: DurableSnapshot, messageId: number, answerId: number): boolean {
	for (const entry of journal.entries(messageId + 1, answerId)) {
		const original = entry.record.model;
		const visible = journal.activeModel(entry);
		if (entry.id === answerId) {
			if (entry.head !== null || entry.kind !== assistantKind) {
				return false;
			}
			return assistantResponse(original) !== undefined && assistantResponse(visible) !== undefined;
		}
		// Edits cannot erase an intervening input or an unrelated earlier response.
		if (interruptsFirstTurn(entry.kind, original) || interruptsFirstTurn(entry.kind, visible)) {
			return false;
		}
	}
	return false;
}

interface ReceiptOwner extends DeliveryIdentity {
	nativeSessionId: string;
	sessionId: string;
}

function matchesPresentation(value: unknown, turn: string, expected: IncomingMessage["presentation"]): boolean {
	const stored = asRecord(value);
	return (
		stored?.turn === turn &&
		stored.kind === expected.kind &&
		stored.messageId === expected.messageId &&
		stored.requestId === expected.requestId
	);
}

function received(
	journal: DurableSnapshot,
	entry: DurableEntry,
	submission: DurableSubmission,
	owner: ReceiptOwner,
	incoming: IncomingMessage,
): boolean {
	if (entry.head !== null || entry.kind !== inboxMessageType) {
		return false;
	}
	const data = asRecord(entry.record.data);
	if (!data || !matchesDelivery(data, owner.nativeSessionId, owner.sessionId, owner)) {
		return false;
	}
	const { firstTurn, targetLeafId } = data;
	if (typeof firstTurn !== "boolean") {
		return false;
	}
	let anchor = 0;
	if (targetLeafId !== null) {
		if (typeof targetLeafId !== "string") {
			return false;
		}
		const id = parseDurableId(targetLeafId);
		if (id === undefined || id >= entry.id || !journal.entry(id)) {
			return false;
		}
		anchor = id;
	}
	const expectedTurn = submission.type === "write" ? "receive" : firstTurn ? "first" : "auto";
	if (!matchesPresentation(data.presentation, expectedTurn, incoming.presentation)) {
		return false;
	}
	const message = singleMessage(journal.activeModel(entry));
	if (message?.role !== "user" || message.content !== incoming.content || !Number.isFinite(message.timestamp)) {
		return false;
	}
	if (submission.type === "write") {
		return !firstTurn;
	}
	if (!firstTurn) {
		return journal.hasDialogueThrough(anchor);
	}
	if (journal.hasDialogueThrough(entry.id - 1) || owner.messageId === null || submission.status !== "done") {
		return false;
	}
	return isFirstResponse(journal, entry.id, submission.answer);
}

function inboxDraft(
	requestId: string,
	owner: ReceiptOwner,
	incoming: IncomingMessage,
	tip: number | null,
	startTurn: boolean,
	firstTurn: boolean,
): DurableDraft {
	const { content, presentation } = incoming;
	const turn = firstTurn ? "first" : startTurn ? "auto" : "receive";
	const data = {
		version: 1,
		...owner,
		targetLeafId: tip === null ? null : String(tip),
		firstTurn,
		presentation: { ...presentation, turn },
	};
	const entry = { kind: inboxMessageType, data };
	if (startTurn) {
		return { type: "input", requestId, content, entry, whenBusy: "followUp", onAbort: "keep" };
	}
	return { type: "write", requestId, entry: { ...entry, model: [{ role: "user", content, timestamp: Date.now() }] } };
}

type Admission =
	| { kind: "existing"; proof: BranchEvidence | null }
	| { kind: "marker"; tip: number | null; draft: DurableDraft }
	| { kind: "inbox"; tip: number | null; firstTurn: boolean };

export class PiDurableBranch implements BranchHost {
	readonly manualCancellation = true;
	readonly toolResults?: BranchToolResults;
	private readonly port: DurableSessionV1;
	private readonly manager: DurableBranchContext["sessionManager"];
	private readonly nativeId: NativeSessionId;
	private readonly file: string;
	private readonly boundFile: FileIdentity | undefined;
	private readonly journal: PiDurableJournal;
	private readonly manual: DurableToolResults;

	constructor(
		private readonly ctx: DurableBranchContext,
		private readonly sessionId: MayhemSessionId,
		private readonly scope: BranchScope,
	) {
		this.port = ctx.durableSession;
		this.manager = ctx.sessionManager;
		this.nativeId = this.manager.getSessionId() as NativeSessionId;
		this.file = this.port.file;
		this.boundFile = fileIdentity(this.file);
		this.journal = new PiDurableJournal(this.file);
		this.manual = new PiDurableToolResults({
			port: this.port,
			nativeId: this.nativeId,
			sessionId,
			requestId: this.requestId.bind(this),
			read: (target, signal, inspect) => this.journal.inspect(() => this.current(target), signal, inspect),
			evidence: this.evidence.bind(this),
		});
		this.toolResults = this.manual.toolResults;
	}

	capture(): BranchTarget | null {
		const { boundFile, ctx, file, manager, nativeId, port } = this;
		try {
			if (!boundFile || !nativeId || ctx.durableSession !== port) {
				return null;
			}
			if (!isDurableSession(port) || port.file !== file || port.isActive() !== true) {
				return null;
			}
			if (manager.getSessionId() !== nativeId) {
				return null;
			}
			const sessionFile = manager.getSessionFile();
			if (sessionFile !== undefined && sessionFile !== file) {
				return null;
			}
			const leaf = manager.getLeafId() as JournalEntryId | null;
			parseLeaf(leaf);
			const now = fileIdentity(file);
			return now?.dev === boundFile.dev && now.ino === boundFile.ino ? { nativeId, file, leaf } : null;
		} catch {
			return null;
		}
	}

	private current(target: BranchTarget, branchId?: JournalEntryId) {
		const now = this.capture();
		if (
			!now ||
			now.nativeId !== target.nativeId ||
			now.file !== target.file ||
			(branchId !== undefined && branchId !== now.leaf)
		) {
			return null;
		}
		try {
			const older = parseLeaf(target.leaf);
			const latest = parseLeaf(now.leaf);
			return older === null || (latest !== null && latest >= older) ? { older, latest } : null;
		} catch {
			return null;
		}
	}

	isCurrent(target: BranchTarget, branchId?: JournalEntryId): boolean {
		if (!this.current(target, branchId)) {
			return false;
		}
		if (branchId === undefined) {
			return true;
		}
		// Evidence must still be current just before the gateway's ACK.
		return (
			this.journal.snapshot(
				() => this.current(target),
				new AbortController().signal,
				journal => String(journal.tip) === branchId,
			) === true
		);
	}

	private requestId(deliveryId: string): string {
		return durableRequestId(this.scope, this.nativeId, this.sessionId, deliveryId);
	}

	private evidence(tip: number, entryId: number, deliveryId: string): BranchEvidence {
		return {
			source: "pi_session_branch",
			host_session_id: this.nativeId,
			session_id: this.sessionId,
			branch_id: String(tip) as JournalEntryId,
			entry_id: String(entryId) as JournalEntryId,
			delivery_id: deliveryId,
		};
	}

	async reconcile(
		target: BranchTarget,
		item: InboxDelivery,
		startTurn: boolean,
		signal: AbortSignal,
		toolCallId?: ToolCallId,
	): Promise<BranchEvidence | null> {
		const identity = deliveryIdentity(item, this.sessionId);
		if (!identity) {
			return null;
		}
		const incoming = inboundMessage(item);
		if (!incoming) {
			return null;
		}
		const owner = { nativeSessionId: this.nativeId, sessionId: this.sessionId, ...identity };
		const key = this.requestId(owner.deliveryId);
		const verify = (journal: DurableSnapshot, submission: DurableSubmission): BranchEvidence | null => {
			const entry = journal.entry(submission.entry);
			if (journal.tip === null || !entry || !received(journal, entry, submission, owner, incoming)) {
				return null;
			}
			return this.evidence(journal.tip, entry.id, owner.deliveryId);
		};

		const current = () => this.current(target);
		const admission = await this.journal.inspect(current, signal, (journal): Admission => {
			const { tip } = journal;
			const decision = this.manual.inspect(journal, item, incoming.content, toolCallId);
			if (decision.kind === "manual") {
				if (decision.draft) {
					return { kind: "marker", tip, draft: decision.draft };
				}
				return { kind: "existing", proof: decision.proof };
			}
			const submission = journal.submission(key);
			if (submission) {
				return { kind: "existing", proof: verify(journal, submission) };
			}
			const firstTurn = startTurn && (tip === null || !journal.hasDialogueThrough(tip));
			return { kind: "inbox", tip, firstTurn };
		});
		if (!admission || admission.kind === "existing") {
			return admission?.proof ?? null;
		}
		const draft =
			admission.kind === "marker"
				? admission.draft
				: inboxDraft(key, owner, incoming, admission.tip, startTurn, admission.firstTurn);
		try {
			if (
				admission.kind === "inbox" &&
				admission.firstTurn &&
				(owner.messageId === null || this.ctx.isIdle() !== true)
			) {
				return null;
			}
			const canSubmit = this.journal.snapshot(
				current,
				signal,
				journal => journal.tip === admission.tip && journal.submission(draft.requestId) === undefined,
			);
			if (!canSubmit) {
				return null;
			}
			await this.port.submit(draft, signal);
		} catch {
			// The host may have committed. A later poll will look up the same request key.
			return null;
		}
		if (admission.kind === "marker") {
			// A metadata write alone is not proof that the tool result reached the model.
			return null;
		}
		return this.journal.inspect(current, signal, journal => {
			const submission = journal.submission(key);
			return submission ? verify(journal, submission) : null;
		});
	}
}
