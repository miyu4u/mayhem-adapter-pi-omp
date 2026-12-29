import type { MayhemSessionId, ToolCallId } from "../types";
import type { Args } from "./conversation";
import type { BranchHost } from "./inbox";

export type HostKind = "pi" | "omp";

export type GatewayContext = {
	readonly cwd?: string;
	readonly agent?: { readonly id: string };
	readonly sessionManager: { getSessionId(): string };
};

export interface BranchScope {
	readonly endpoint: string;
	readonly workspace: string;
	readonly profile: string;
}

export interface GatewayPorts<C extends GatewayContext> {
	branch(ctx: C, sessionId: MayhemSessionId, directory: string, scope: BranchScope): BranchHost;
	heartbeat(ctx: C, tick: () => Promise<void>, interval: number): () => void;
}

export type GatewayResult = { ok: boolean; details: Args };

export interface OperationsInput {
	action: string;
	args: Args;
}

export interface Gateway<C extends GatewayContext> {
	begin(ctx: C): Promise<void>;
	shutdown(ctx?: C): Promise<void>;
	reconnect(ctx: C): Promise<void>;
	openCommand(ctx: C): Promise<CommandBinding>;
	conversation(id: ToolCallId, input: unknown, signal: AbortSignal | undefined, ctx: C): Promise<GatewayResult>;
	operations(input: OperationsInput, signal: AbortSignal | undefined, ctx: C): Promise<GatewayResult>;
	topics<R>(
		input: unknown,
		signal: AbortSignal | undefined,
		ctx: C,
		present: (result: GatewayResult) => R,
	): Promise<R>;
}

type HistoryRow = { id: string; status: string };

export type RequestHistoryResult = {
	rows: { pending: HistoryRow[]; completed: HistoryRow[]; unavailable: HistoryRow[] };
	notes: ("index_unavailable" | "inbox_unavailable" | "index_write_failed")[];
};

export interface CommandBinding {
	check(): void;
	conversation(id: ToolCallId | "", action: "list" | "list-cwd" | "list-machine" | "send", args: Args): Promise<Args>;
	history(): Promise<RequestHistoryResult>;
}
