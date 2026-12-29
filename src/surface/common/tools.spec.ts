import { expect, test } from "bun:test";
import { toolOutput } from "./tools";

test("toolOutput formats successful results", () => {
	const details = { message_id: "msg-sent" };
	expect(toolOutput({ ok: true, details })).toEqual({
		content: [{ type: "text", text: '{"message_id":"msg-sent"}' }],
		details,
	});
});

test("toolOutput preserves the inbox error result", () => {
	const details = {
		error: "inbox_item_too_large",
		delivery_id: "blocked",
		message_id: "original",
		resume_cursor: "after-blocked",
	};
	expect(toolOutput({ ok: false, details })).toEqual({
		content: [
			{
				type: "text",
				text: '{"error":"inbox_item_too_large","delivery_id":"blocked","message_id":"original","resume_cursor":"after-blocked"}',
			},
		],
		details,
		isError: true,
	});
});

test("toolOutput exposes only a public error when JSON serialization fails", () => {
	let details: Record<string, unknown> = {};
	for (let depth = 0; depth < 50_000; depth++) {
		details = { nested: details };
	}

	expect(() => toolOutput({ ok: true, details })).toThrow(/^mayhem_unavailable$/);
});
