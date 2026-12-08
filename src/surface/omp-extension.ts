import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ACTIONS, topicActions, topicArgKeys } from "../gateway";
import { conversationCard, inboxCard, renderCard } from "./cards";
import { conversationArgKeys } from "./conversation-schema";
import { registerCommands } from "./commands";
import { inboxMessageType } from "./inbound";
import { createSurfaceRuntime } from "./runtime";
import { conversationTool, topicTool } from "./tools";
import { piOpsInput, piOpsTool } from "./pi-ops";

export function registerOmp(pi: ExtensionAPI) {
	const runtime = createSurfaceRuntime<ExtensionContext>("omp", pi, (ctx, tick, ms) => {
		const timer = ctx.setInterval(tick, ms);
		return () => ctx.clearTimer(timer);
	});
	registerCommands<ExtensionContext>(pi, runtime);
	if (!runtime) return;
	pi.on("session_start", (_event, ctx) => runtime.begin(ctx));
	pi.on("session_switch", (_event, ctx) => runtime.begin(ctx));
	pi.on("session_branch", (_event, ctx) => runtime.begin(ctx));
	pi.on("session_shutdown", (_event, ctx) => runtime.shutdown(ctx));
	pi.on("before_agent_start", (_event, ctx) => runtime.begin(ctx));
	pi.registerMessageRenderer(inboxMessageType, (message, { expanded }, theme) =>
		renderCard(inboxCard(message), expanded, theme));

	const t = pi.arktype;
	const text = t.string.atLeastLength(1);
	const [empty, ...otherArgs] = conversationArgKeys.map(keys =>
		t(Object.fromEntries(keys.map(key => [key, text]))).onUndeclaredKey("reject"));
	const args = otherArgs.reduce((union, shape) => union.or(shape), empty);
	pi.registerTool({
		...conversationTool,
		loadMode: "essential",
		parameters: t({ action: t.enumerated(...ACTIONS), args }).onUndeclaredKey("reject"),
		execute: runtime.conversation,
		renderCall: () => undefined,
		renderResult(result, { expanded }, theme, args) {
			return renderCard(conversationCard(args, result, expanded), expanded, theme);
		},
	});
	pi.registerTool({
		...piOpsTool,
		loadMode: "essential",
		parameters: t({
			action: t.enumerated("messages.status", "sessions.update_introduction"),
			args: t({ message_id: text }).or({ introduction: text }),
		}),
		execute: (id, input, signal, update, ctx) => {
			if (!piOpsInput(input)) throw new Error("invalid_input");
			return runtime.operations(id, input, signal, update, ctx);
		},
	});
	// These literals constrain values, not the choice of argument shape. A
	// direct enum property is treated by OMP as a union discriminator: it can
	// repair an ACK by stripping fields from the "delivered" branch.
	const topicTypes = t.scope({
		SubscriptionMode: t.enumerated("durable", "ephemeral"), SubscriptionStart: "'latest'", ReceiptStage: "'delivered'",
	});
	const topicFields = {
		topic: text, mode: "SubscriptionMode", start: "SubscriptionStart",
		payload_type: text, payload: "unknown", ttl_ms: "number.integer", idempotency_key: text,
		subscription_id: text, cursor: text, limit: "number.integer", include_acked: "boolean",
		wait_ms: "number.integer", delivery_id: text, stage: "ReceiptStage",
	} as const;
	const [first, ...others] = topicArgKeys.map(keys =>
		topicTypes.type(Object.fromEntries(keys.map(key => [key, topicFields[key]]))).onUndeclaredKey("reject"));
	pi.registerTool({
		...topicTool,
		loadMode: "essential",
		parameters: t({
			action: t.enumerated(...topicActions),
			args: others.reduce((union, shape) => union.or(shape), first),
		}),
		execute: runtime.topics,
	});
}
