import type { Args } from "../gateway";

const argument = {
	"messages.status": "message_id",
	"sessions.update_introduction": "introduction",
} as const;

export const piOpsTool = {
	name: "mayhem_ops",
	label: "Mayhem operations",
	description: "Inspect delivery status for a message you sent, or update this session's introduction.",
	parameters: {
		type: "object", additionalProperties: false, required: ["action", "args"],
		properties: {
			action: { type: "string", enum: Object.keys(argument) },
			args: {
				anyOf: Object.values(argument).map(key => ({
					type: "object", additionalProperties: false, required: [key],
					properties: { [key]: { type: "string", minLength: 1 } },
				})),
				description: "messages.status requires message_id; sessions.update_introduction requires introduction.",
			},
		},
	},
};

export function piOpsInput(input: unknown): input is { action: string; args: Args } {
	if (!input || typeof input !== "object" || Array.isArray(input)) return false;
	const value = input as Record<string, unknown>;
	if (Object.keys(value).length !== 2 || typeof value.action !== "string" ||
		!Object.hasOwn(argument, value.action) || !value.args ||
		typeof value.args !== "object" || Array.isArray(value.args)) return false;
	const args = value.args as Record<string, unknown>;
	const key = argument[value.action as keyof typeof argument];
	return Object.keys(args).length === 1 && typeof args[key] === "string" && !!args[key].trim();
}
