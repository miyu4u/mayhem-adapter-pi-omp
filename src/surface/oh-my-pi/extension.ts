import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { conversationTool, inboxMessageType, operationsTool, topicTool } from "../../config";
import { conversationCard, inboxCard, renderCard } from "../common/cards";
import { registerCommands } from "../common/commands";
import { SurfaceRuntime } from "../common/runtime";
import type { SurfaceExtension } from "../interface";
import { createParameters } from "./parameters";
import { OmpRuntime } from "./runtime";

export class OmpExtension implements SurfaceExtension {
	constructor(private readonly host: ExtensionAPI) {}

	register(): void {
		const ports = new OmpRuntime<ExtensionContext>(this.host, (ctx, tick, ms) => {
			const timer = ctx.setInterval(tick, ms);
			return () => ctx.clearTimer(timer);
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
		this.host.on("session_start", (_event, ctx) => runtime.begin(ctx));
		this.host.on("session_switch", (_event, ctx) => runtime.begin(ctx));
		this.host.on("session_branch", (_event, ctx) => runtime.begin(ctx));
		this.host.on("session_shutdown", (_event, ctx) => runtime.shutdown(ctx));
		this.host.on("before_agent_start", (_event, ctx) => runtime.begin(ctx));
	}

	private registerRenderers(): void {
		this.host.registerMessageRenderer(inboxMessageType, (message, { expanded }, theme) =>
			renderCard(inboxCard(message), expanded, theme),
		);
	}

	private registerTools(runtime: SurfaceRuntime<ExtensionContext>): void {
		const parameters = createParameters(this.host.arktype);
		this.host.registerTool({
			...conversationTool,
			loadMode: "essential",
			parameters: parameters.conversation,
			execute: runtime.conversation,
			renderCall: () => undefined,
			renderResult(result, { expanded }, theme, args) {
				return renderCard(conversationCard(args, result, expanded), expanded, theme);
			},
		});
		this.host.registerTool({
			...operationsTool,
			loadMode: "essential",
			parameters: parameters.operations,
			execute: runtime.operations,
		});
		this.host.registerTool({
			...topicTool,
			loadMode: "essential",
			parameters: parameters.topics,
			execute: runtime.topics,
		});
	}
}
