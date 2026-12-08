import { publicError, type GatewayResult } from "../gateway";

const durations = new WeakMap<object, number>();

export function toolDuration(details: unknown): number | undefined {
	if (typeof details === "object" && details !== null) return durations.get(details);
}

export const conversationTool = {
	name: "mayhem",
	label: "Mayhem",
	description: "With a recipient_session_id, use send for a one-way message or ask for a tracked request. To find a recipient, use list for this scope, list-cwd with empty args for this directory, or list-machine for a device. Read deliveries with inbox, answer with reply on the original request_id, and use status with that ID to read the request state and result.",
};

export const topicTool = {
	name: "mayhem_topics",
	label: "Mayhem topics",
	description: "Use the current session's topic grants. subscribe: topic, optional mode (durable/ephemeral), start (latest); publish: topic, payload_type, payload, optional ttl_ms and idempotency_key; read: subscription_id, optional cursor, limit, include_acked and wait_ms; ack: subscription_id, delivery_id, stage (delivered); unsubscribe: subscription_id.",
};

export function toolOutput({ ok, details }: GatewayResult, durationMs?: number) {
	try {
		const content = [{ type: "text" as const, text: JSON.stringify(details) }];
		if (durationMs !== undefined) durations.set(details, durationMs);
		return {
			content,
			details,
			...(ok ? {} : { isError: true }),
		};
	} catch (error) {
		throw new Error(publicError(error));
	}
}
