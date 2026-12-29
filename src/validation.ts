export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

export function isNonBlankString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Leave syntax errors to the caller: corrupt storage and truncated tool output have different recovery paths. */
export function parseJsonRecord(text: string): Record<string, unknown> | undefined {
	return asRecord(JSON.parse(text));
}
