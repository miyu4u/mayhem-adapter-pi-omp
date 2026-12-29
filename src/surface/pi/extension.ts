import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { conversationTool, inboxMessageType, operationsTool, topicTool } from "../../config";
import { conversationCard, inboxCard, renderCard } from "../common/cards";
import { registerCommands } from "../common/commands";
import { SurfaceRuntime } from "../common/runtime";
import type { SurfaceExtension } from "../interface";
import { createParameters } from "./parameters";
import { PiRuntime } from "./runtime";

export class PiExtension implements SurfaceExtension {
	constructor(private readonly host: ExtensionAPI) {}

	register(): void {
		const ports = new PiRuntime<ExtensionContext>(this.host, (_ctx, tick, ms) => {
			const timer = setInterval(tick, ms);
			timer.unref();
			return () => clearInterval(timer);
		});
		const runtime = SurfaceRuntime.connect(ports);
		registerCommands<ExtensionContext>(this.host, runtime);
		if (!runtime) {
			return;
		}
		this.registerEvents(runtime);
		this.registerRenderers();
		this.registerTools(runtime);
	}

	private registerEvents(runtime: SurfaceRuntime<ExtensionContext>): void {
		// Pi 1.7 rebinds extensions on new/resume/fork/reload; each instance owns one receiver.
		this.host.on("session_start", (_event, ctx) => runtime.begin(ctx));
		this.host.on("session_shutdown", () => runtime.shutdown());
	}

	private registerRenderers(): void {
		this.host.registerMessageRenderer(inboxMessageType, (message, { expanded }, theme) =>
			renderCard(inboxCard(message), expanded, theme),
		);
	}

	private registerTools(runtime: SurfaceRuntime<ExtensionContext>): void {
		const parameters = createParameters();
		this.host.registerTool({
			...conversationTool,
			parameters: parameters.conversation,
			execute: runtime.conversation,
			renderShell: "self",
			renderCall(args, theme, ctx) {
				ctx.state.mayhemResult = false;
				const card = renderCard(conversationCard(args), ctx.expanded, theme, ctx.outputPad);
				return { ...card, render: width => (ctx.state.mayhemResult ? [] : card.render(width)) };
			},
			renderResult(result, { expanded }, theme, ctx) {
				ctx.state.mayhemResult = true;
				return renderCard(
					conversationCard(ctx.args, result, expanded, ctx.durationMs, ctx.isError),
					expanded,
					theme,
					ctx.outputPad,
				);
			},
		});
		this.host.registerTool({
			...operationsTool,
			parameters: parameters.operations,
			execute: runtime.operations,
		});
		this.host.registerTool({
			...topicTool,
			parameters: parameters.topics,
			execute: runtime.topics,
		});
	}
}
