import { ACTIONS, conversationArgKeys, operationArguments, operationsArgsDescription } from "../../config";
import { topicActions, topicArgKeys } from "../../gateway";

export function createParameters() {
	const text = { type: "string", minLength: 1 } as const;

	const conversation = {
		type: "object",
		additionalProperties: false,
		required: ["action", "args"],
		properties: {
			action: { type: "string", enum: ACTIONS },
			args: {
				anyOf: conversationArgKeys.map(keys => ({
					type: "object",
					additionalProperties: false,
					required: [...keys],
					properties: Object.fromEntries(keys.map(key => [key, text])),
				})),
			},
		},
	} as const;

	const operations = {
		type: "object",
		additionalProperties: false,
		required: ["action", "args"],
		properties: {
			action: { type: "string", enum: Object.keys(operationArguments) },
			args: {
				anyOf: Object.values(operationArguments).map(key => ({
					type: "object",
					additionalProperties: false,
					required: [key],
					properties: { [key]: text },
				})),
				description: operationsArgsDescription,
			},
		},
	};

	const topicFields = {
		topic: text,
		mode: { type: "string", enum: ["durable", "ephemeral"] },
		start: { type: "string", const: "latest" },
		payload_type: text,
		payload: {},
		ttl_ms: { type: "integer" },
		idempotency_key: text,
		subscription_id: text,
		cursor: text,
		limit: { type: "integer" },
		include_acked: { type: "boolean" },
		wait_ms: { type: "integer" },
		delivery_id: text,
		stage: { type: "string", const: "delivered" },
	};
	const topics = {
		type: "object",
		additionalProperties: false,
		required: ["action", "args"],
		properties: {
			action: { type: "string", enum: topicActions },
			args: {
				anyOf: topicArgKeys.map(keys => ({
					type: "object",
					additionalProperties: false,
					required: keys,
					properties: Object.fromEntries(keys.map(key => [key, topicFields[key]])),
				})),
			},
		},
	};
	return { conversation, operations, topics };
}
