import { McpError } from "../mcp/errors";
import type { ActionFields } from "./interface";

export class InboxItemTooLarge extends McpError {
	constructor(readonly item: { delivery_id: string; message_id: string; resume_cursor: string }) {
		super("inbox_item_too_large");
	}

	static fromResult(data: ActionFields): InboxItemTooLarge {
		const required = (field: string): string => {
			const value = data[field];
			if (typeof value !== "string" || !value.trim()) throw new McpError("mcp_invalid_response");
			return value;
		};
		return new InboxItemTooLarge({
			delivery_id: required("delivery_id"), message_id: required("message_id"), resume_cursor: required("resume_cursor"),
		});
	}
}
