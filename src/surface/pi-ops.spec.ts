import { expect, test } from "bun:test";
import { piOpsInput, piOpsTool } from "./pi-ops";

test("Pi operations accept only the two exact model inputs", () => {
	expect(piOpsTool.parameters.properties.action.enum).toEqual(["messages.status", "sessions.update_introduction"]);
	for (const input of [
		{ action: "messages.status", args: { message_id: "message" } },
		{ action: "sessions.update_introduction", args: { introduction: "new introduction" } },
	]) expect(piOpsInput(input)).toBe(true);
	for (const input of [
		null, [], {}, { action: "sessions.register", args: {} },
		{ action: "messages.ack", args: { delivery_id: "d" } },
		{ action: "messages.status", args: { message_id: " " } },
		{ action: "messages.status", args: { introduction: "x" } },
		{ action: "messages.status", args: { message_id: "m", session_id: "other" } },
		{ action: "sessions.update_introduction", args: { introduction: "x", session_id: "other" } },
		{ action: "sessions.update_introduction", args: { introduction: "x" }, context: {} },
	]) expect(piOpsInput(input)).toBe(false);
});
