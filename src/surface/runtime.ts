import type { ToolCallId } from "../types";
import { createGateway, type Args, type GatewayContext, type GatewayPorts, type HostKind } from "../gateway";
import { branchHost } from "./branch";
import { toolOutput } from "./tools";

type SurfaceContext = GatewayContext & Parameters<typeof branchHost>[1];

export function createSurfaceRuntime<C extends SurfaceContext>(
	kind: HostKind, host: Parameters<typeof branchHost>[0], heartbeat: GatewayPorts<C>["heartbeat"],
) {
	const gateway = createGateway<C>(kind, {
		branch: (ctx, sessionId, directory) => branchHost(host, ctx, sessionId, kind, directory),
		heartbeat,
	});
	if (!gateway) return;

	return {
		begin: gateway.begin,
		shutdown: gateway.shutdown,
		reconnect: gateway.reconnect,
		openCommand: gateway.openCommand,
		async conversation(id: string, input: unknown, signal: AbortSignal | undefined, _update: unknown, ctx: C) {
			const start = performance.now();
			const result = await gateway.conversation(id as ToolCallId, input, signal, ctx);
			return toolOutput(result, performance.now() - start);
		},
		async operations(_id: string, input: { action: string; args: Args }, signal: AbortSignal | undefined, _update: unknown, ctx: C) {
			return toolOutput(await gateway.operations(input, signal, ctx));
		},
		topics(_id: string, input: unknown, signal: AbortSignal | undefined, _update: unknown, ctx: C) {
			return gateway.topics(input, signal, ctx, toolOutput);
		},
	};
}
