import { expect, test } from "bun:test";
import { conversationCard, inboxCard, renderCard } from "./cards";
import { toolOutput } from "./tools";

const theme = { fg: (_color: string, text: string) => text };
const screen = (card: Parameters<typeof renderCard>[0], width = 72, expanded = false) =>
	renderCard(card, expanded, theme).render(width).join("\n");

test("a send card separates the peer and message from the broker receipt", () => {
	const details = { message_id: "msg_one", delivery_id: "dly_one" };
	const result = toolOutput({ ok: true, details }, 21);
	const card = conversationCard(
		{ action: "send", args: { recipient_session_id: "ses_peer", text: "한글 메시지" } },
		result,
	);
	const rows = screen(card);
	expect(rows).toMatch(
		/Mayhem : Send[\s\S]*To: ses_peer[\s\S]*한글 메시지[\s\S]*Output[\s\S]*Accepted by broker[\s\S]*msg_one[\s\S]*dly_one[\s\S]*execute · 21 ms/,
	);
	expect(rows).not.toContain('{"delivery_id"');
	expect(result.content[0]?.text).toBe(JSON.stringify(details));
});

test("manual inbox and RPC cards distinguish messages, questions, replies and errors", () => {
	const ask = { kind: "rpc.request", operation: "conversation.ask", request_id: "req_one", payload: "A question" };
	const inbox = screen(
		conversationCard(
			{ action: "inbox" },
			{
				details: {
					items: [
						{ delivery_id: "dly_one", payload: "A note" },
						{ delivery_id: "dly_two", payload: ask },
					],
				},
			},
		),
		72,
		true,
	);
	expect(inbox).toContain("2 deliveries on this page");
	expect(inbox).toMatch(/IPC Message[\s\S]*A note[\s\S]*RPC Ask[\s\S]*req_one[\s\S]*A question/);
	const reply = screen(
		conversationCard(
			{ action: "reply", args: { request_id: "req_one", text: "An answer" } },
			{ details: { status: "succeeded", request_id: "req_one" } },
		),
	);
	expect(reply).toMatch(/Mayhem : RPC Reply[\s\S]*req_one[\s\S]*An answer[\s\S]*Status: succeeded/);
	const error = screen(
		conversationCard(
			{ action: "inbox" },
			{ isError: true, details: { error: "inbox_item_too_large", resume_cursor: "next" } },
		),
	);
	expect(error).toMatch(/Output[\s\S]*inbox_item_too_large[\s\S]*Resume cursor: next/);
});

test.each([
	["receive", "Receive only"],
	["first", "First auto turn requested"],
	["auto", "Auto turn requested"],
])("inbound mode %s has an accurate receive footer", (turn, label) => {
	const rows = screen(
		inboxCard({
			content: "Model-facing envelope\nIncoming body",
			details: { deliveryId: "dly_one", presentation: { kind: "rpc", requestId: "req_one", turn } },
		}),
	);
	expect(rows).toMatch(/Mayhem : Inbox · RPC Ask[\s\S]*Request: req_one[\s\S]*Incoming body/);
	expect(rows).toContain(label);
	expect(rows).not.toContain("Model-facing envelope");
});

test("untrusted text cannot break the card or emit terminal controls", () => {
	const card = conversationCard({
		action: "send",
		args: {
			text: "안녕하세요 👩‍💻 \x1b]52;c;evil\x07\u202e\n" + "긴 메시지 ".repeat(180),
		},
	});
	const lines = renderCard(card, false, theme).render(28);
	expect(lines.every(row => Bun.stringWidth(row) === 28)).toBe(true);
	expect(lines.join("\n")).toContain("👩‍💻");
	expect(lines.join("\n")).toContain("expand to view more");
	expect(lines.join("\n")).not.toMatch(/[\x07\x1b\u202e]/);
	expect(
		renderCard(card, true, theme)
			.render(4)
			.every(row => Bun.stringWidth(row) <= 4),
	).toBe(true);
});
