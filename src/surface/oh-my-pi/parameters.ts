import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ACTIONS, conversationArgKeys, operationArguments } from "../../config";
import { topicActions, topicArgKeys } from "../../gateway";

export function createParameters(t: ExtensionAPI["arktype"]) {
	const text = t.string.atLeastLength(1);
	const [empty, ...otherArgs] = conversationArgKeys.map(keys =>
		t(Object.fromEntries(keys.map(key => [key, text]))).onUndeclaredKey("reject"),
	);
	const args = otherArgs.reduce((union, shape) => union.or(shape), empty);

	const conversation = t({ action: t.enumerated(...ACTIONS), args }).onUndeclaredKey("reject");
	const [firstOperation, ...otherOperations] = Object.values(operationArguments).map(key => t({ [key]: text }));
	const operations = t({
		action: t.enumerated(...Object.keys(operationArguments)),
		args: otherOperations.reduce((union, shape) => union.or(shape), firstOperation),
	});

	// These literals constrain values, not the choice of argument shape. A
	// direct enum property is treated by OMP as a union discriminator: it can
	// repair an ACK by stripping fields from the "delivered" branch.
	const topicTypes = t.scope({
		SubscriptionMode: t.enumerated("durable", "ephemeral"),
		SubscriptionStart: "'latest'",
		ReceiptStage: "'delivered'",
	});
	const topicFields = {
		topic: text,
		mode: "SubscriptionMode",
		start: "SubscriptionStart",
		payload_type: text,
		payload: "unknown",
		ttl_ms: "number.integer",
		idempotency_key: text,
		subscription_id: text,
		cursor: text,
		limit: "number.integer",
		include_acked: "boolean",
		wait_ms: "number.integer",
		delivery_id: text,
		stage: "ReceiptStage",
	} as const;
	const [first, ...others] = topicArgKeys.map(keys =>
		topicTypes.type(Object.fromEntries(keys.map(key => [key, topicFields[key]]))).onUndeclaredKey("reject"),
	);
	const topics = t({
		action: t.enumerated(...topicActions),
		args: others.reduce((union, shape) => union.or(shape), first),
	});
	return { conversation, operations, topics };
}
