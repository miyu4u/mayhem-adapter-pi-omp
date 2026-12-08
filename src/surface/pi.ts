import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { topicActions, topicArgKeys } from "../gateway";
import { conversationCard, inboxCard, renderCard } from "./cards";
import { conversationParameters } from "./conversation-schema";
import { registerCommands } from "./commands";
import { inboxMessageType } from "./inbound";
import { createSurfaceRuntime } from "./runtime";
import { conversationTool, topicTool } from "./tools";
import { piOpsInput, piOpsTool } from "./pi-ops";

export function registerPi(pi: ExtensionAPI) {
	const runtime = createSurfaceRuntime<ExtensionContext>("pi", pi, (_ctx, tick, ms) => {
		const timer = setInterval(tick, ms);
		timer.unref();
		return () => clearInterval(timer);
	});
	registerCommands<ExtensionContext>(pi, runtime);
	if (!runtime) return;
	// Pi 1.7 rebinds extensions on new/resume/fork/reload; each instance owns one receiver.
	pi.on("session_start", (_event, ctx) => runtime.begin(ctx));
	pi.on("session_shutdown", () => runtime.shutdown());
	pi.registerMessageRenderer(inboxMessageType, (message, { expanded }, theme) =>
		renderCard(inboxCard(message), expanded, theme));

	const text = { type: "string", minLength: 1 };
	const topicFields = {
		topic: text, mode: { type: "string", enum: ["durable", "ephemeral"] }, start: { type: "string", const: "latest" },
		payload_type: text, payload: {}, ttl_ms: { type: "integer" }, idempotency_key: text,
		subscription_id: text, cursor: text, limit: { type: "integer" }, include_acked: { type: "boolean" },
		wait_ms: { type: "integer" }, delivery_id: text, stage: { type: "string", const: "delivered" },
	};
	pi.registerTool({
		...conversationTool,
		parameters: conversationParameters,
		execute: runtime.conversation,
		renderShell: "self",
		renderCall(args, theme, ctx) {
			ctx.state.mayhemResult = false;
			const card = renderCard(conversationCard(args), ctx.expanded, theme, ctx.outputPad);
			return { ...card, render: width => ctx.state.mayhemResult ? [] : card.render(width) };
		},
		renderResult(result, { expanded }, theme, ctx) {
			ctx.state.mayhemResult = true;
			return renderCard(conversationCard(ctx.args, result, expanded, ctx.durationMs, ctx.isError), expanded, theme, ctx.outputPad);
		},
	});
	pi.registerTool({
		...piOpsTool,
		execute: (id: string, input: unknown, signal: AbortSignal | undefined, update: unknown, ctx: ExtensionContext) => {
			if (!piOpsInput(input)) throw new Error("invalid_input");
			return runtime.operations(id, input, signal, update, ctx);
		},
	});
	pi.registerTool({
		...topicTool,
		parameters: {
			type: "object", additionalProperties: false, required: ["action", "args"],
			properties: {
				action: { type: "string", enum: topicActions },
				args: { anyOf: topicArgKeys.map(keys => ({
					type: "object", additionalProperties: false, required: keys,
					properties: Object.fromEntries(keys.map(key => [key, topicFields[key]])),
				})) },
			},
		},
		execute: runtime.topics,
	});
}
