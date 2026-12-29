import { toolDurations } from "../../config";
import { publicError, type GatewayResult } from "../../gateway";
import type { ToolOutput } from "../interface";

export function toolDuration(details: unknown): number | undefined {
	if (typeof details === "object" && details !== null) {
		return toolDurations.get(details);
	}
}

export function toolOutput({ ok, details }: GatewayResult, durationMs?: number): ToolOutput {
	try {
		const content = [{ type: "text" as const, text: JSON.stringify(details) }];
		if (durationMs !== undefined) {
			toolDurations.set(details, durationMs);
		}
		return {
			content,
			details,
			...(ok ? {} : { isError: true }),
		};
	} catch (error) {
		throw new Error(publicError(error));
	}
}
