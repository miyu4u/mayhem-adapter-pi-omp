export class McpError extends Error {
	constructor(code: string, readonly outcomeUnknown = false, readonly retryAfterMs?: number, readonly httpStatus?: number) {
		super(code);
	}
}
