import { asRecord, isNonBlankString } from "../validation";
import type { Args } from "./conversation";

export function itemsOf(page: Args): unknown[] {
	if (!Array.isArray(page.items)) {
		throw new Error("mcp_invalid_response");
	}
	return page.items;
}

export function inboxRequestIds(page: Args): string[] {
	const ids: string[] = [];
	for (const item of itemsOf(page)) {
		const payload = asRecord(asRecord(item)?.payload);
		if (payload?.kind === "rpc.request" && payload.operation === "conversation.ask") {
			if (!isNonBlankString(payload.request_id)) {
				throw new Error("mcp_invalid_response");
			}
			ids.push(payload.request_id);
		}
	}
	return ids;
}

export function cursorFor(page: Args, seen: Set<string>): string | undefined {
	if (page.has_more === false) {
		return;
	}
	if (page.has_more !== true || !isNonBlankString(page.next_cursor) || seen.has(page.next_cursor)) {
		throw new Error("mcp_invalid_response");
	}
	seen.add(page.next_cursor);
	return page.next_cursor;
}
