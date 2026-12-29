import type { Args, CommandBinding, GatewayContext, GatewayPorts, HostKind } from "../gateway";

export interface SurfaceExtension {
	register(): void;
}

export interface HostRuntime<C extends SurfaceContext> extends GatewayPorts<C> {
	readonly kind: HostKind;
}

export interface ExtensionActions {
	appendEntry(customType: string, data: Record<string, unknown>): void;
	sendMessage(
		message: { customType: string; content: string; display: boolean; details: Record<string, unknown> },
		options: { deliverAs?: "nextTurn" | "followUp"; triggerTurn: boolean },
	): void;
}

export interface SurfaceContext extends GatewayContext {
	isIdle(): boolean;
	readonly sessionManager: {
		getSessionId(): string;
		getSessionFile(): string | undefined;
		getLeafId(): string | null;
		getBranch(): readonly { id: string; type?: string; message?: { role: string } }[];
	};
}

export interface CommandContext {
	readonly hasUI: boolean;
	readonly cwd?: string;
	readonly ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
		input(title: string, placeholder?: string): Promise<string | undefined>;
		notify(message: string, kind: "info" | "warning" | "error"): void;
	};
}

export interface CommandRuntime<C> {
	openCommand(ctx: C): Promise<CommandBinding>;
	reconnect(ctx: C): Promise<void>;
}

export interface CommandHost<C> {
	registerCommand(
		name: string,
		options: {
			description: string;
			handler(args: string, ctx: C): Promise<void>;
		},
	): void;
}

export interface IncomingMessage {
	content: string;
	presentation: { kind: "ipc" | "rpc"; requestId?: string; messageId?: string };
}

export interface ToolOutput {
	content: { type: "text"; text: string }[];
	details: Args;
	isError?: boolean;
}

export type ToolHandler<C> = (
	id: string,
	input: unknown,
	signal: AbortSignal | undefined,
	update: unknown,
	ctx: C,
) => Promise<ToolOutput>;
