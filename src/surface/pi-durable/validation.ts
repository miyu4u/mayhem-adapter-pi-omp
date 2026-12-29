import { isAbsolute } from "node:path";
import { durableRootId } from "../../config";
import { asRecord, isNonBlankString, isRecord, parseJsonRecord } from "../../validation";
import type { DurableSessionV1 } from "./interface";

export function isDurableSession(value: unknown): value is DurableSessionV1 {
	if (!isRecord(value) || value.version !== 1 || value.conversationId !== durableRootId) {
		return false;
	}
	const { file } = value;
	if (typeof file !== "string" || !isAbsolute(file) || !file.endsWith(".sqlite")) {
		return false;
	}
	if (typeof value.isActive !== "function" || typeof value.submit !== "function") {
		return false;
	}
	return value.onToolResultCommitted === undefined || typeof value.onToolResultCommitted === "function";
}

/** A SQLite path alone is not a capability and must never enter the Pi JSONL writer. */
export function selectPiJournal(port: unknown, file: string | undefined) {
	if (port === undefined) {
		return file?.endsWith(".sqlite") ? null : "jsonl";
	}
	if (!isDurableSession(port) || (file !== undefined && file !== port.file)) {
		return null;
	}
	return port;
}

export function assertSnapshot(condition: unknown): asserts condition {
	if (!condition) {
		throw new Error("Invalid Durable snapshot");
	}
}

export function parseSnapshotRecord(value: unknown): Record<string, unknown> {
	assertSnapshot(typeof value === "string");
	const record = parseJsonRecord(value);
	assertSnapshot(record);
	return record;
}

export function isDurableId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseDurableId(text: string): number | undefined {
	const id = Number(text);
	return isDurableId(id) && String(id) === text ? id : undefined;
}

export function singleMessage(model: unknown): Record<string, unknown> | undefined {
	if (Array.isArray(model) && model.length === 1) {
		return asRecord(model[0]);
	}
}

export function isActiveAssistant(value: unknown): boolean {
	const message = asRecord(value);
	if (message?.role !== "assistant") {
		return false;
	}
	const { stopReason } = message;
	return stopReason !== "aborted" && stopReason !== "error" && stopReason !== "deferred";
}

export interface DeliveryIdentity {
	readonly deliveryId: string;
	readonly messageId: string | null;
}

export function deliveryIdentity(item: Record<string, unknown>, sessionId: string): DeliveryIdentity | undefined {
	const { delivery_id, message_id, recipient_session_id } = item;
	if (!isNonBlankString(delivery_id)) {
		return;
	}
	if (message_id !== undefined && !isNonBlankString(message_id)) {
		return;
	}
	if (recipient_session_id !== undefined && recipient_session_id !== sessionId) {
		return;
	}
	return { deliveryId: delivery_id, messageId: message_id ?? null };
}

export function matchesDelivery(
	data: Record<string, unknown>,
	nativeSessionId: string,
	sessionId: string,
	delivery: DeliveryIdentity,
): boolean {
	return (
		data.version === 1 &&
		data.nativeSessionId === nativeSessionId &&
		data.sessionId === sessionId &&
		data.deliveryId === delivery.deliveryId &&
		data.messageId === delivery.messageId
	);
}
