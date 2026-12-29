import { createGateway, type Gateway } from "../../gateway";
import type { ToolCallId } from "../../types";
import type { CommandRuntime, HostRuntime, SurfaceContext, ToolHandler } from "../interface";
import { isOperationsInput } from "./operations";
import { toolOutput } from "./tools";

export class SurfaceRuntime<C extends SurfaceContext> implements CommandRuntime<C> {
	readonly begin;
	readonly shutdown;
	readonly reconnect;
	readonly openCommand;

	private constructor(private readonly gateway: Gateway<C>) {
		this.begin = gateway.begin;
		this.shutdown = gateway.shutdown;
		this.reconnect = gateway.reconnect;
		this.openCommand = gateway.openCommand;
	}

	static connect<C extends SurfaceContext>(ports: HostRuntime<C>): SurfaceRuntime<C> | undefined {
		const gateway = createGateway(ports.kind, ports);
		return gateway && new SurfaceRuntime(gateway);
	}

	// Both SDKs invoke execute independently of the runtime instance.
	readonly conversation: ToolHandler<C> = async (id, input, signal, _update, ctx) => {
		const start = performance.now();
		const result = await this.gateway.conversation(id as ToolCallId, input, signal, ctx);
		return toolOutput(result, performance.now() - start);
	};

	readonly operations: ToolHandler<C> = (_id, input, signal, _update, ctx) => {
		if (!isOperationsInput(input)) {
			throw new Error("invalid_input");
		}
		return this.gateway.operations(input, signal, ctx).then(result => toolOutput(result));
	};

	readonly topics: ToolHandler<C> = (_id, input, signal, _update, ctx) => {
		return this.gateway.topics(input, signal, ctx, toolOutput);
	};
}
