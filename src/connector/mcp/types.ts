export type McpObject = Record<string, unknown>;

export function isObject(value: unknown): value is McpObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
