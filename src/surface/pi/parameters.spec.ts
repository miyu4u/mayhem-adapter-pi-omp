import { expect, test } from "bun:test";
import { createParameters } from "./parameters";

test("Pi exposes only the two model-facing operations", () => {
	const { operations } = createParameters();
	expect(operations.properties.action.enum).toEqual(["messages.status", "sessions.update_introduction"]);
	expect(operations.properties.args.anyOf.map(shape => shape.required)).toEqual([["message_id"], ["introduction"]]);
});
