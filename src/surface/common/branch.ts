import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open, lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { conversationTool, inboxIntentType, inboxMessageType } from "../../config";
import type { BranchEvidence, BranchHost, BranchTarget, HostKind, InboxDelivery } from "../../gateway";
import type {
	JournalEntryId,
	MayhemSessionId,
	ModelResponseId,
	NativeSessionId,
	RequestId,
	ToolCallId,
} from "../../types";
import { isRecord } from "../../validation";
import type { ExtensionActions, SurfaceContext } from "../interface";
import { inboundMessage } from "./inbound";

type Marker = {
	id: JournalEntryId;
	fields: Record<string, unknown>;
};

type Correlation = {
	intent?: Marker;
	message?: Marker;
	disputed?: boolean;
};

type Journal = {
	// Detached usage rows have an ID (duplicates are invalid), but no conversation ancestry.
	parents: Map<JournalEntryId, JournalEntryId | null | undefined>;
	forks: Set<JournalEntryId | null>;
	deliveries: Map<string, Correlation>;
	firstDialogue?: { id: JournalEntryId; assistantResponse: boolean };
	retriedAsk?: { inboxId: JournalEntryId; resultId: JournalEntryId; requestId: RequestId };
};

type RetryCall =
	| { name: "read"; id: ToolCallId }
	| { name: typeof conversationTool.name; id: ToolCallId; requestId: RequestId };

function retryCall(message: Record<string, unknown>): RetryCall | undefined {
	if (message.role !== "assistant" || message.stopReason !== "toolUse" || !Array.isArray(message.content)) {
		return;
	}
	let call: Record<string, unknown> | undefined;
	for (const block of message.content) {
		if (!isRecord(block)) {
			return;
		}
		if (block.type === "toolCall" && !call) {
			call = block;
		} else if (block.type !== "thinking" && block.type !== "text") {
			return;
		}
	}
	if (!call || typeof call.id !== "string" || !call.id || !isRecord(call.arguments)) {
		return;
	}
	if (call.name === "read" && typeof call.arguments.path === "string" && call.arguments.path) {
		return { name: "read", id: call.id as ToolCallId };
	}
	if (call.name !== conversationTool.name || call.arguments.action !== "reply" || !isRecord(call.arguments.args)) {
		return;
	}
	const requestId = call.arguments.args.request_id as RequestId | undefined;
	if (typeof requestId === "string" && requestId) {
		return { name: conversationTool.name, id: call.id as ToolCallId, requestId };
	}
}

function recoveredResponseId(message: Record<string, unknown>): ModelResponseId | undefined {
	const recovery = message.retryRecovery;
	if (
		isRecord(recovery) &&
		recovery.kind === "auto-retry" &&
		recovery.status === "recovered" &&
		isRecord(recovery.supersededBy) &&
		typeof recovery.supersededBy.responseId === "string" &&
		recovery.supersededBy.responseId
	) {
		return recovery.supersededBy.responseId as ModelResponseId;
	}
}

function commandMountNotice(entry: Record<string, unknown>): boolean {
	const { details } = entry;
	return (
		entry.type === "custom_message" &&
		entry.customType === "tool-command-mount-notice" &&
		entry.attribution === "agent" &&
		entry.display === false &&
		isRecord(details) &&
		Array.isArray(details.added) &&
		Array.isArray(details.removed) &&
		(details.added.length > 0 || details.removed.length > 0) &&
		details.added.every(name => typeof name === "string") &&
		details.removed.every(name => typeof name === "string")
	);
}

function sameSnapshot(a: BigIntStats, b: BigIntStats): boolean {
	return (
		a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs
	);
}

async function parseJournal(
	file: Awaited<ReturnType<typeof open>>,
	nativeId: NativeSessionId,
	signal: AbortSignal,
): Promise<Journal | null> {
	const input = file.createReadStream({ autoClose: false, signal });
	const lines = createInterface({ input, crlfDelay: Infinity });
	try {
		const journal: Journal = { parents: new Map(), forks: new Set(), deliveries: new Map() };
		const parentsWithChild = new Set<JournalEntryId | null>();
		// Retry proof applies only to the sole native inbound before the first dialogue.
		let firstInput: JournalEntryId | null | undefined;
		let retry:
			| {
					inboxId: JournalEntryId;
					tip: JournalEntryId;
					recoveryId?: ModelResponseId;
					call?: RetryCall;
					readId?: ToolCallId;
			  }
			| undefined;
		let lastEntry: JournalEntryId | null = null;
		let lineNo = 0;
		let header = false;
		for await (const line of lines) {
			const entry: unknown = JSON.parse(line);
			if (!isRecord(entry)) {
				return null;
			}
			if (!header) {
				if (++lineNo === 1 && entry.type === "title") {
					continue;
				}
				if (entry.type !== "session" || entry.id !== nativeId) {
					return null;
				}
				header = true;
				continue;
			}
			const { id, parentId } = entry as { id?: JournalEntryId; parentId?: JournalEntryId | null };
			if (
				entry.type === "session" ||
				typeof id !== "string" ||
				!id ||
				journal.parents.has(id) ||
				!(parentId === null || typeof parentId === "string")
			) {
				return null;
			}
			if (
				typeof parentId === "string" &&
				journal.parents.has(parentId) &&
				journal.parents.get(parentId) === undefined
			) {
				return null;
			}
			// OMP writes side-channel usage under the initiating node, with the actual leaf it preserved.
			// Do not count it as navigation, or allow it to become receipt evidence itself.
			if (
				entry.type === "model_usage" &&
				typeof entry.activeLeafId === "string" &&
				entry.activeLeafId === lastEntry &&
				parentId !== lastEntry &&
				(parentId === null || journal.parents.has(parentId))
			) {
				journal.parents.set(id, undefined);
				continue;
			}
			lastEntry = id;
			journal.parents.set(id, parentId);
			if (parentsWithChild.has(parentId)) {
				journal.forks.add(parentId);
			}
			parentsWithChild.add(parentId);
			if (retry && parentId !== retry.tip) {
				retry = undefined;
			}
			if (retry) {
				retry.tip = id;
				const msg = entry.message;
				if (entry.type === "message" && isRecord(msg)) {
					const call = retry.call;
					if (call) {
						if (
							msg.role !== "toolResult" ||
							msg.toolName !== call.name ||
							msg.toolCallId !== call.id ||
							msg.isError !== false
						) {
							retry = undefined;
						} else if (call.name === "read") {
							retry.readId = call.id;
							retry.call = undefined;
						} else {
							if (
								isRecord(msg.details) &&
								msg.details.status === "succeeded" &&
								msg.details.request_id === call.requestId
							) {
								journal.retriedAsk = {
									inboxId: retry.inboxId,
									resultId: id,
									requestId: call.requestId,
								};
							}
							retry = undefined;
						}
					} else {
						const next = retryCall(msg);
						// A preparatory read is not a reply. Accept it only as the response OMP
						// explicitly linked to the failed attempt; never infer recovery from text.
						if (
							!next ||
							next.id === retry.readId ||
							(next.name === "read" &&
								(retry.readId || !retry.recoveryId || msg.responseId !== retry.recoveryId))
						) {
							retry = undefined;
						} else {
							retry.call = next;
						}
					}
				} else if (
					!(retry.readId && !retry.call && commandMountNotice(entry)) &&
					(entry.type !== "custom" ||
						(entry.customType !== "system-prompt-digest" &&
							!(
								entry.customType === "tool_execution_start" &&
								retry.call &&
								isRecord(entry.data) &&
								entry.data.toolName === retry.call.name &&
								entry.data.toolCallId === retry.call.id
							)))
				) {
					// Unknown transitions, including another inbound, cannot attest to this retry.
					retry = undefined;
				}
			}
			if (!journal.firstDialogue && entry.type === "custom_message") {
				firstInput = firstInput === undefined && entry.customType === inboxMessageType ? id : null;
			} else if (!journal.firstDialogue && entry.type === "message" && isRecord(entry.message)) {
				const { role, stopReason } = entry.message;
				if (role === "user" || role === "assistant") {
					journal.firstDialogue = {
						id,
						assistantResponse: role === "assistant" && stopReason !== "error" && stopReason !== "aborted",
					};
					if (
						firstInput &&
						role === "assistant" &&
						stopReason === "error" &&
						Array.isArray(entry.message.content) &&
						entry.message.content.length === 0
					) {
						retry = { inboxId: firstInput, tip: id, recoveryId: recoveredResponseId(entry.message) };
					}
				}
			}
			const kind =
				entry.type === "custom" && entry.customType === inboxIntentType
					? "intent"
					: entry.type === "custom_message" && entry.customType === inboxMessageType
						? "message"
						: null;
			if (!kind) {
				continue;
			}
			const fields = kind === "intent" ? entry.data : entry.details;
			if (!isRecord(fields) || typeof fields.deliveryId !== "string") {
				continue;
			}
			let delivery = journal.deliveries.get(fields.deliveryId);
			if (!delivery) {
				journal.deliveries.set(fields.deliveryId, (delivery = {}));
			}
			if (delivery[kind] || (kind === "message" && entry.excludeFromContext === true)) {
				delivery.disputed = true;
			}
			// Never cache native message bodies or unrelated details.
			const { nativeSessionId, sessionId, targetLeafId, intentId, dispatchLeaf, messageId, firstTurn } = fields;
			delivery[kind] = {
				id,
				fields: { nativeSessionId, sessionId, targetLeafId, intentId, dispatchLeaf, messageId, firstTurn },
			};
		}
		return header && !signal.aborted ? journal : null;
	} finally {
		lines.close();
		input.destroy();
	}
}

/** The active owner retains one metadata-only snapshot, never another session file. */
class SessionJournal {
	private cached?: { file: string; stat: BigIntStats; journal: Journal };

	async read(target: BranchTarget, signal: AbortSignal): Promise<Journal | "missing" | null> {
		try {
			const before = await lstat(target.file, { bigint: true }).catch((error: unknown) => {
				if (isMissing(error)) {
					return undefined;
				}
				throw error;
			});
			if (!before) {
				return "missing";
			}
			if (!before.isFile() || signal.aborted) {
				return null;
			}
			if (this.cached?.file === target.file && sameSnapshot(before, this.cached.stat)) {
				return this.cached.journal;
			}
			const file = await open(target.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				if (!sameSnapshot(before, await file.stat({ bigint: true })) || signal.aborted) {
					return null;
				}
				const journal = await parseJournal(file, target.nativeId, signal);
				if (!journal || !sameSnapshot(before, await lstat(target.file, { bigint: true }))) {
					return null;
				}
				this.cached = { file: target.file, stat: before, journal };
				return journal;
			} finally {
				await file.close();
			}
		} catch {
			// An incomplete/replaced file, denied read or aborted scan is never proof.
			return null;
		}
	}
}

function ancestry(journal: Journal, leaf: JournalEntryId | null): Map<JournalEntryId, number> | null {
	const path = new Map<JournalEntryId, number>();
	let id: JournalEntryId | null = leaf;
	while (id !== null) {
		const parent = journal.parents.get(id);
		if (parent === undefined || path.has(id)) {
			return null;
		}
		path.set(id, path.size);
		id = parent;
	}
	return path;
}

function ancestor(path: Map<JournalEntryId, number>, older: unknown, newer: JournalEntryId): boolean {
	if (older === null) {
		return path.has(newer);
	}
	if (typeof older !== "string") {
		return false;
	}
	const a = path.get(older as JournalEntryId),
		b = path.get(newer);
	return a !== undefined && b !== undefined && a >= b;
}

// Navigation between descendants of the same anchor is not necessarily a continuation.
// Call only after validating the entire path and the order of these two IDs.
function unforked(journal: Journal, ancestorId: JournalEntryId | null, entryId: JournalEntryId | null): boolean {
	let id = entryId;
	while (id !== ancestorId) {
		if (id === null) {
			return false;
		}
		const parent = journal.parents.get(id);
		if (parent === undefined || journal.forks.has(parent)) {
			return false;
		}
		id = parent;
	}
	return true;
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function journalClaim(path: string, directory: string, firstTurn: boolean): Promise<boolean> {
	if (!firstTurn) {
		try {
			await lstat(path);
		} catch (error) {
			return isMissing(error);
		}
		return false;
	}
	try {
		// Pi and OMP buffer native setup entries until the first conversation.
		// A process can lose its in-memory journal after submitting to the host.
		const claim = await open(path, "wx", 0o600);
		try {
			await claim.sync();
		} finally {
			await claim.close();
		}
		const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		try {
			await parent.sync();
		} finally {
			await parent.close();
		}
		return true;
	} catch {
		return false;
	}
}

export class JsonlBranch implements BranchHost {
	private readonly manager: SurfaceContext["sessionManager"];
	private readonly nativeId: NativeSessionId;
	// Only the process that prepared an intent and has NOT called sendMessage may submit it.
	// A recovered intent without its custom_message could already be in a host queue.
	private readonly attempts = new Map<string, string | null>();
	private readonly receiveAs: "followUp" | "nextTurn";
	private readonly history = new SessionJournal();

	constructor(
		private readonly actions: ExtensionActions,
		private readonly ctx: SurfaceContext,
		private readonly sessionId: MayhemSessionId,
		private readonly host: HostKind,
		private readonly directory: string,
	) {
		this.manager = ctx.sessionManager;
		this.nativeId = this.manager.getSessionId() as NativeSessionId;
		this.receiveAs = host === "pi" ? "followUp" : "nextTurn";
	}

	capture(): BranchTarget | null {
		const file = this.manager.getSessionFile(),
			leaf = this.manager.getLeafId() as JournalEntryId | null;
		return file && this.manager.getSessionId() === this.nativeId ? { nativeId: this.nativeId, file, leaf } : null;
	}

	private atLeaf(target: BranchTarget, leaf: JournalEntryId | null): boolean {
		return (
			this.manager.getSessionId() === target.nativeId &&
			this.manager.getSessionFile() === target.file &&
			this.manager.getLeafId() === leaf
		);
	}

	isCurrent(target: BranchTarget, entryId?: JournalEntryId): boolean {
		const now = this.capture();
		if (!now || target.nativeId !== now.nativeId || target.file !== now.file) {
			return false;
		}
		if (target.leaf === now.leaf && (!entryId || entryId === now.leaf)) {
			return true;
		}
		const branch = this.manager.getBranch();
		return (
			(target.leaf === null || branch.some(e => e.id === target.leaf)) &&
			(!entryId || branch.some(e => e.id === entryId))
		);
	}

	private owns(marker: Marker): boolean {
		return marker.fields.nativeSessionId === this.nativeId && marker.fields.sessionId === this.sessionId;
	}

	private async inspect(target: BranchTarget, deliveryId: string, signal: AbortSignal) {
		if (signal.aborted || !this.isCurrent(target)) {
			return null;
		}
		const journal = await this.history.read(target, signal);
		const leaf = this.manager.getLeafId() as JournalEntryId | null;
		if (!journal || signal.aborted || !this.isCurrent(target)) {
			return null;
		}
		if (journal === "missing") {
			return leaf === target.leaf ? { leaf } : null;
		}
		const path = ancestry(journal, leaf);
		if (!path || (target.leaf !== null && !path.has(target.leaf)) || !unforked(journal, target.leaf, leaf)) {
			return null;
		}
		const correlation = journal.deliveries.get(deliveryId);
		return correlation?.disputed ? null : { journal, path, leaf, correlation };
	}

	async reconcile(
		target: BranchTarget,
		item: InboxDelivery,
		startTurn: boolean,
		signal: AbortSignal,
	): Promise<BranchEvidence | null> {
		const deliveryId = item.delivery_id;
		if (item.recipient_session_id !== undefined && item.recipient_session_id !== this.sessionId) {
			return null;
		}
		const fields = { nativeSessionId: this.nativeId, sessionId: this.sessionId, deliveryId };
		let state = await this.inspect(target, deliveryId, signal);
		if (!state || signal.aborted || !this.atLeaf(target, state.leaf)) {
			return null;
		}
		const incoming = inboundMessage(item);
		if (!incoming) {
			return null;
		}
		const { content, presentation } = incoming;
		if (!state.correlation && !this.attempts.has(deliveryId)) {
			const emptyConversation = !state.journal?.firstDialogue;
			const firstTurn = emptyConversation && startTurn;
			const messageId = item.message_id;
			if (
				emptyConversation &&
				(state.leaf !== target.leaf ||
					!this.ctx.isIdle() ||
					this.manager
						.getBranch()
						.some(
							e =>
								e.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant"),
						))
			) {
				return null;
			}
			if (firstTurn && (typeof messageId !== "string" || !messageId)) {
				return null;
			}
			const key = createHash("sha256")
				.update(JSON.stringify([this.nativeId, this.sessionId, deliveryId]))
				.digest("hex");
			const claim = join(this.directory, `${key}.first-turn`);
			if (!(await journalClaim(claim, this.directory, firstTurn))) {
				return null;
			}
			if (signal.aborted || !this.atLeaf(target, state.leaf) || (emptyConversation && !this.ctx.isIdle())) {
				// The session changed while reserving, before calling either native write.
				if (firstTurn) {
					await unlink(claim);
				}
				return null;
			}
			try {
				this.actions.appendEntry(inboxIntentType, {
					...fields,
					targetLeafId: target.leaf,
					...(firstTurn ? { firstTurn, messageId } : {}),
				});
			} catch {
				return null;
			}
			const intentId = this.manager.getLeafId() as JournalEntryId | null;
			if (!intentId || intentId === state.leaf || !this.isCurrent(target, intentId)) {
				return null;
			}
			if (emptyConversation) {
				// A new host buffers setup entries until the first conversation. Record
				// receive-only dispatch in memory and wait for durable branch evidence.
				if (!firstTurn) {
					this.attempts.set(deliveryId, null);
				}
				try {
					this.actions.sendMessage(
						{
							customType: inboxMessageType,
							details: {
								...fields,
								...(firstTurn ? { messageId } : {}),
								intentId,
								dispatchLeaf: intentId,
								presentation: { ...presentation, turn: firstTurn ? "first" : "receive" },
							},
							content,
							display: true,
						},
						firstTurn ? { triggerTurn: true } : { deliverAs: this.receiveAs, triggerTurn: false },
					);
				} catch {
					// Admission may have occurred before the error. Keep the dispatch record.
				}
				return null;
			}
			this.attempts.set(deliveryId, intentId);
			state = await this.inspect(target, deliveryId, signal);
		}
		if (!state?.journal || !state.leaf || signal.aborted || !this.atLeaf(target, state.leaf)) {
			return null;
		}
		const intent = state.correlation?.intent;
		if (
			!intent ||
			!this.owns(intent) ||
			intent.fields.targetLeafId === intent.id ||
			!ancestor(state.path, intent.fields.targetLeafId, intent.id)
		) {
			return null;
		}
		if (!state.correlation?.message && this.attempts.get(deliveryId) === intent.id) {
			const dispatchLeaf = this.manager.getLeafId();
			if (!dispatchLeaf || !this.isCurrent(target, intent.id)) {
				return null;
			}
			this.attempts.set(deliveryId, null);
			try {
				// Pi 1.7 always holds nextTurn for a future prompt, even while idle.
				// followUp with triggerTurn:false appends now or after the active tool results.
				this.actions.sendMessage(
					{
						customType: inboxMessageType,
						details: {
							...fields,
							intentId: intent.id,
							dispatchLeaf,
							presentation: { ...presentation, turn: startTurn ? "auto" : "receive" },
						},
						content,
						display: true,
					},
					{ deliverAs: this.receiveAs, triggerTurn: startTurn },
				);
			} catch {
				// Some host failures surface after queue admission. Never submit the intent twice.
			}
			state = await this.inspect(target, deliveryId, signal);
		}
		if (!state?.journal || !state.path || !state.leaf || signal.aborted || !this.atLeaf(target, state.leaf)) {
			return null;
		}
		const message = state.correlation?.message,
			durableIntent = state.correlation?.intent;
		if (
			!message ||
			!durableIntent ||
			durableIntent.id !== intent.id ||
			!this.owns(durableIntent) ||
			!this.owns(message) ||
			message.fields.intentId !== intent.id ||
			typeof message.fields.dispatchLeaf !== "string" ||
			!ancestor(state.path, durableIntent.fields.targetLeafId, intent.id) ||
			!ancestor(state.path, intent.id, message.fields.dispatchLeaf as JournalEntryId) ||
			message.id === message.fields.dispatchLeaf ||
			!ancestor(state.path, message.fields.dispatchLeaf, message.id) ||
			!unforked(state.journal, message.fields.dispatchLeaf as JournalEntryId, message.id)
		) {
			return null;
		}
		if (durableIntent.fields.firstTurn === true) {
			const first = state.journal.firstDialogue;
			if (
				!first ||
				!ancestor(state.path, message.id, first.id) ||
				typeof item.message_id !== "string" ||
				item.message_id !== durableIntent.fields.messageId ||
				item.message_id !== message.fields.messageId
			) {
				return null;
			}
			if (!first.assistantResponse) {
				const retry = state.journal.retriedAsk,
					payload = item.payload;
				if (
					!retry ||
					retry.inboxId !== message.id ||
					!isRecord(payload) ||
					payload.kind !== "rpc.request" ||
					payload.operation !== "conversation.ask" ||
					payload.request_id !== retry.requestId ||
					!ancestor(state.path, first.id, retry.resultId) ||
					!unforked(state.journal, null, state.leaf)
				) {
					return null;
				}
			}
		}
		this.attempts.delete(deliveryId);
		return {
			source: this.host === "pi" ? "pi_session_branch" : "omp_session_branch",
			host_session_id: this.nativeId,
			session_id: this.sessionId,
			branch_id: state.leaf,
			entry_id: message.id,
			delivery_id: deliveryId,
		};
	}
}
