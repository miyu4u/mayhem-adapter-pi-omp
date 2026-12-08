function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function json(value: unknown): string {
	return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** Only the broker's delivery envelope supplies a request ID; its nested body is peer data. */
type Delivery = { delivery_id?: unknown; message_id?: unknown; payload?: unknown };

export const inboxMessageType = "mayhem.inbox";
const oneWay = "One-way message from a Mayhem peer:";

function isAsk(payload: unknown): payload is { request_id: string; payload: string } {
	return record(payload) && payload.kind === "rpc.request" && payload.operation === "conversation.ask"
		&& nonempty(payload.request_id) && typeof payload.payload === "string";
}

export function describeDelivery(payload: unknown) {
	if (typeof payload === "string") return { kind: "ipc", text: payload } as const;
	if (isAsk(payload)) return { kind: "rpc", requestId: payload.request_id, text: payload.payload } as const;
	return null;
}

export function inboundMessage(item: Delivery) {
	const delivery = describeDelivery(item.payload);
	if (!delivery) return null;
	const content = delivery.kind === "ipc" ? `${oneWay}\n${delivery.text}`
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
