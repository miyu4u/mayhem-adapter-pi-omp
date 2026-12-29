import { isDeepStrictEqual } from "node:util";
import { assistantKind, conversationTool, toolResultKind } from "../../config";
import { asRecord, isNonBlankString, parseJsonRecord } from "../../validation";
import type { DurableEntry, DurableSnapshot } from "./journal";
import { isActiveAssistant, singleMessage } from "./validation";

export interface InboxCall {
	readonly callEntryId: number;
	readonly toolCallId: string;
}

export interface InboxResult {
	readonly state: "success";
	readonly id: number;
	readonly page: ReadonlyMap<string, Record<string, unknown> | null>;
}

export type RoundResult = InboxResult | { state: "missing" | "failed" | "unavailable" | "blocked" };

function isInboxCall(model: unknown, toolCallId: string): boolean {
	const message = singleMessage(model);
	if (!isActiveAssistant(message) || !Array.isArray(message?.content)) {
		return false;
	}
	let found = false;
	for (const value of message.content) {
		const block = asRecord(value);
		if (block?.type !== "toolCall" || block.id !== toolCallId) {
			continue;
		}
		// A duplicate ID makes the result ambiguous even if both calls are for the inbox.
		if (found || block.name !== conversationTool.name || asRecord(block.arguments)?.action !== "inbox") {
			return false;
		}
		found = true;
	}
	return found;
}

function hasOriginalAssistant(entry: DurableEntry): boolean {
	const { model } = entry.record;
	return entry.head === null && Array.isArray(model) && model.some(isActiveAssistant);
}

export function lastAssistantBoundary(journal: DurableSnapshot, max: number): DurableEntry | undefined {
	let latest: DurableEntry | undefined;
	for (const entry of journal.entries(journal.head ?? 1, max)) {
		// The head's model leads the active context; its append position does not open a later tool round.
		if (entry.head !== null) {
			continue;
		}
		if (hasOriginalAssistant(entry) || journal.activeModel(entry)?.some(isActiveAssistant)) {
			latest = entry;
		}
	}
	return latest;
}

function parsePage(content: unknown): InboxResult["page"] | undefined {
	// Later text blocks can contain host diagnostics, not the inbox response.
	const first = Array.isArray(content) ? asRecord(content[0]) : undefined;
	if (first?.type !== "text" || typeof first.text !== "string") {
		return;
	}
	let page: Record<string, unknown> | undefined;
	try {
		page = parseJsonRecord(first.text);
	} catch {
		return;
	}
	if (!Array.isArray(page?.items)) {
		return;
	}
	const items = new Map<string, Record<string, unknown> | null>();
	for (const raw of page.items) {
		const item = asRecord(raw);
		if (!item || !isNonBlankString(item.delivery_id)) {
			continue;
		}
		// Keep duplicates ambiguous, including a third occurrence of the same ID.
		items.set(item.delivery_id, items.has(item.delivery_id) ? null : item);
	}
	return items;
}

function mayhemResult(model: unknown) {
	const message = singleMessage(model);
	if (message?.role !== "toolResult" || message.toolName !== conversationTool.name) {
		return;
	}
	if (!isNonBlankString(message.toolCallId) || typeof message.isError !== "boolean") {
		return;
	}
	return { toolCallId: message.toolCallId, isError: message.isError, content: message.content };
}

function classifyResult(entry: DurableEntry, visible: readonly unknown[] | undefined, toolCallId: string): RoundResult {
	const original = mayhemResult(entry.record.model);
	if (!original || original.toolCallId !== toolCallId) {
		return { state: "blocked" };
	}
	if (!visible?.length) {
		return { state: "unavailable" };
	}
	if (!isDeepStrictEqual(entry.record.model, visible)) {
		// An edited summary permits a fresh call only if the result identity survived.
		const replacement = mayhemResult(visible);
		if (
			replacement?.toolCallId !== toolCallId ||
			replacement.isError !== original.isError ||
			!Array.isArray(replacement.content)
		) {
			return { state: "blocked" };
		}
		return { state: "unavailable" };
	}
	if (original.isError) {
		return { state: "failed" };
	}
	const page = parsePage(original.content);
	return page ? { state: "success", id: entry.id, page } : { state: "unavailable" };
}

function scanVisibleRound(messages: readonly unknown[] | undefined, toolCallId: string) {
	let hasResult = false;
	for (const raw of messages ?? []) {
		if (isActiveAssistant(raw)) {
			return { hasResult, closesRound: true };
		}
		const message = asRecord(raw);
		if (message?.role === "toolResult" && message.toolCallId === toolCallId) {
			hasResult = true;
		}
	}
	return { hasResult, closesRound: false };
}

/** A result cannot cross an assistant boundary in either the committed or the edited transcript. */
export function findResult(journal: DurableSnapshot, call: InboxCall): RoundResult {
	const { callEntryId, toolCallId } = call;
	const original = journal.entry(callEntryId);
	if (journal.tip === null || original?.kind !== assistantKind || original.head !== null) {
		return { state: "blocked" };
	}
	if (!isInboxCall(original.record.model, toolCallId)) {
		return { state: "blocked" };
	}
	// Compaction can remove the old call and its result, but not the delivery's manual lane.
	if (callEntryId < (journal.head ?? 1)) {
		return { state: "unavailable" };
	}
	if (!isDeepStrictEqual(original.record.model, journal.activeModel(original))) {
		return { state: "blocked" };
	}

	let result: RoundResult | undefined;
	for (const entry of journal.entries(callEntryId + 1, journal.tip)) {
		const visible = entry.head === null ? journal.activeModel(entry) : undefined;
		const round = scanVisibleRound(visible, toolCallId);
		const closesRound = round.closesRound || hasOriginalAssistant(entry);
		const { model } = entry.record;
		const nativeMatch =
			entry.kind === toolResultKind &&
			Array.isArray(model) &&
			model.some(raw => asRecord(raw)?.toolCallId === toolCallId);
		if (!nativeMatch && !round.hasResult) {
			if (closesRound) {
				break;
			}
			continue;
		}
		// Custom contributions and duplicate results compete with the native receipt.
		if (entry.kind !== toolResultKind || entry.head !== null || result || closesRound) {
			return { state: "blocked" };
		}
		result = classifyResult(entry, visible, toolCallId);
	}
	return result ?? { state: "missing" };
}

export function successfulRoundAt(journal: DurableSnapshot, id: number) {
	const entry = journal.entry(id);
	if (entry?.kind !== toolResultKind) {
		return;
	}
	const message = mayhemResult(entry.record.model);
	if (!message || message.isError) {
		return;
	}
	const owner = lastAssistantBoundary(journal, id - 1);
	if (!owner) {
		return;
	}
	const call = { callEntryId: owner.id, toolCallId: message.toolCallId };
	const result = findResult(journal, call);
	if (result.state === "success" && result.id === id) {
		return { call, result };
	}
}
