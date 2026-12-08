import type { MayhemSessionId, ToolCallId } from "../types";
import type { Args } from "./conversation";
import type { BranchHost } from "./inbox";

export type HostKind = "pi" | "omp";

export type GatewayContext = {
	readonly cwd?: string;
	readonly agent?: { readonly id: string };
	readonly sessionManager: { getSessionId(): string };
};

export interface GatewayPorts<C extends GatewayContext> {
	branch(ctx: C, sessionId: MayhemSessionId, directory: string): BranchHost;
	heartbeat(ctx: C, tick: () => Promise<void>, interval: number): () => void;
}

export type GatewayResult = { ok: boolean; details: Args };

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
