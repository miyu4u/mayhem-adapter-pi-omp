import type { BranchHost, GatewayPorts } from "../../gateway";
import type { MayhemSessionId } from "../../types";
import { JsonlBranch } from "../common/branch";
import type { ExtensionActions, HostRuntime, SurfaceContext } from "../interface";

export class OmpRuntime<C extends SurfaceContext> implements HostRuntime<C> {
	readonly kind = "omp";

	constructor(
		private readonly host: ExtensionActions,
		readonly heartbeat: GatewayPorts<C>["heartbeat"],
	) {}

	branch(ctx: C, sessionId: MayhemSessionId, directory: string): BranchHost {
		return new JsonlBranch(this.host, ctx, sessionId, this.kind, directory);
	}
}
