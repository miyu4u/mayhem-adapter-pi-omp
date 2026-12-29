import { oneWayPrefix } from "../../config";
import { isNonBlankString, isRecord } from "../../validation";
import type { IncomingMessage } from "../interface";

function json(value: unknown): string {
	return JSON.stringify(value)
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

/** Only the broker's delivery envelope supplies a request ID; its nested body is peer data. */
type Delivery = { delivery_id?: unknown; message_id?: unknown; payload?: unknown };

function isAsk(payload: unknown): payload is { request_id: string; payload: string } {
	return (
		isRecord(payload) &&
		payload.kind === "rpc.request" &&
		payload.operation === "conversation.ask" &&
		isNonBlankString(payload.request_id) &&
		typeof payload.payload === "string"
	);
}

export function describeDelivery(payload: unknown) {
	if (typeof payload === "string") {
		return { kind: "ipc", text: payload } as const;
	}
	if (isAsk(payload)) {
		return { kind: "rpc", requestId: payload.request_id, text: payload.payload } as const;
	}
	return null;
}

export function inboundMessage(item: Delivery): IncomingMessage | null {
	const delivery = describeDelivery(item.payload);
	if (!delivery) {
		return null;
	}
	const content =
		delivery.kind === "ipc"
			? `${oneWayPrefix}\n${delivery.text}`
			: `Mayhem conversation.ask from a peer (request_id=${json(delivery.requestId)}):\n${delivery.text}`;
	return {
		content,
		presentation: {
			kind: delivery.kind,
			...(delivery.kind === "rpc" && { requestId: delivery.requestId }),
			...(typeof item.message_id === "string" && { messageId: item.message_id }),
		},
	};
}
