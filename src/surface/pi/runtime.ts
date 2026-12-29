import { unavailableBranch } from "../../config";
import type { BranchHost, BranchScope, GatewayPorts } from "../../gateway";
import type { MayhemSessionId } from "../../types";
import { JsonlBranch } from "../common/branch";
import type { ExtensionActions, HostRuntime, SurfaceContext } from "../interface";
import { PiDurableBranch } from "../pi-durable/branch";
import type { DurableBranchContext } from "../pi-durable/interface";
import { selectPiJournal } from "../pi-durable/validation";

export class PiRuntime<C extends SurfaceContext> implements HostRuntime<C> {
	readonly kind = "pi";

	constructor(
		private readonly host: ExtensionActions,
		readonly heartbeat: GatewayPorts<C>["heartbeat"],
	) {}

	branch(ctx: C, sessionId: MayhemSessionId, directory: string, scope: BranchScope): BranchHost {
		const port = "durableSession" in ctx ? ctx.durableSession : undefined;
		const journal = selectPiJournal(port, ctx.sessionManager.getSessionFile());
		if (journal === "jsonl") {
			return new JsonlBranch(this.host, ctx, sessionId, this.kind, directory);
		}
		if (journal === null) {
			return unavailableBranch;
		}
		return new PiDurableBranch(ctx as C & DurableBranchContext, sessionId, scope);
	}
}
