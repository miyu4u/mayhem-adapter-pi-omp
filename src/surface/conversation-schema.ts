import { ACTIONS } from "../gateway";

// Strict providers require every declared property. Keep each valid key set
// in a closed branch so a caller can still supply the empty object.
export const conversationArgKeys = [
	[], ["cursor"], ["cwd"], ["machine_name"],
	["cursor", "cwd"], ["cursor", "machine_name"], ["cwd", "machine_name"],
	["cursor", "cwd", "machine_name"],
	["recipient_session_id", "text"], ["request_id"], ["request_id", "text"],
] as const;

const text = { type: "string", minLength: 1 } as const;

export const conversationParameters = {
	type: "object", additionalProperties: false, required: ["action", "args"],
	properties: {
		action: { type: "string", enum: ACTIONS },
		args: { anyOf: conversationArgKeys.map(keys => ({
			type: "object", additionalProperties: false, required: [...keys],
			properties: Object.fromEntries(keys.map(key => [key, text])),
		})) },
	},
} as const;
