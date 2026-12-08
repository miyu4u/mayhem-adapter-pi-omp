import stringWidth from "string-width";
import { describeDelivery } from "./inbound";
import { toolDuration } from "./tools";

type Theme = {
	fg(color: "accent" | "borderMuted" | "error" | "muted", text: string): string;
};
type Card = { title: string; input: string[]; output?: string[]; footer: string; failed?: boolean };
type RenderResult = { details?: unknown; content?: readonly unknown[]; isError?: boolean };

const titles: Record<string, string> = {
	send: "Send", inbox: "Inbox", ask: "RPC Ask", reply: "RPC Reply", status: "RPC Status",
	list: "Peers", "list-cwd": "Peers in Directory", "list-machine": "Peers on Machine",
};
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function record(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
}

function field(label: string, value: unknown): string[] {
	if ((typeof value === "string" && value.length > 0) || typeof value === "number" || typeof value === "boolean") {
		return [`${label}: ${value}`];
	}
	return [];
}

function body(label: string, value: unknown): string[] {
	return typeof value === "string" && value.length ? [label, value] : [];
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content)
		? content.flatMap(block => {
			const entry = record(block);
			return entry?.type === "text" && typeof entry.text === "string" ? [entry.text] : [];
		}).join("\n")
		: "";
}

function listRows(action: string, details: Record<string, unknown>, expanded: boolean) {
	const items = Array.isArray(details.items) ? details.items : [];
	const inbox = action === "inbox";
	if (!items.length) return [inbox ? "No deliveries on this page." : "No peers on this page."];
	const limit = expanded ? 20 : 3;
	const rows = [`${items.length} ${inbox ? "deliveries" : "peers"} on this page`];
	if (details.has_more === true) rows.push("More pages available", ...field("Next cursor", details.next_cursor));
	for (const item of items.slice(0, limit)) {
		const entry = record(item);
		if (!entry) continue;
		if (inbox) {
			const message = describeDelivery(entry.payload);
			rows.push("", `${message?.kind === "rpc" ? "RPC Ask" : message?.kind === "ipc" ? "IPC Message" : "Delivery"}`,
				...field("Delivery", entry.delivery_id), ...field("Message ID", entry.message_id));
			if (message?.kind === "rpc") rows.push(...field("Request", message.requestId));
			if (message) rows.push(...body("Text", expanded ? message.text : message.text.slice(0, 180) +
				(message.text.length > 180 ? "…" : "")));
		} else {
			rows.push("", ...field("Peer", entry.session_id), ...field("Introduction", entry.introduction),
				...field("Machine", entry.machine_name), ...field("Directory", entry.cwd));
		}
	}
	if (items.length > limit) rows.push(`… ${items.length - limit} more on this page`);
	return rows;
}

function resultRows(action: string, result: RenderResult, expanded: boolean, failed: boolean) {
	const details = record(result.details);
	if (failed) {
		const error = details?.error ?? details?.code;
		return [
			...body("Error", typeof error === "string" ? error : contentText(result.content) || "Mayhem request failed"),
			...field("Delivery", details?.delivery_id), ...field("Message ID", details?.message_id),
			...field("Resume cursor", details?.resume_cursor),
		];
	}
	if (!details) return [contentText(result.content) || "No output."];
	if (action === "inbox" || action === "list" || action === "list-cwd" || action === "list-machine") {
		return listRows(action, details, expanded);
	}
	const reply = record(details.result ?? details.response);
	const rows = [
		...field("Status", details.status ?? (action === "send" && details.delivery_id ? "Accepted by broker" : undefined)),
		...field("Outcome", details.outcome), ...field("Request", details.request_id),
		...field("Message ID", details.message_id), ...field("Delivery", details.delivery_id),
		...field("Code", details.error_code), ...body("Reply", reply?.text ?? reply?.payload ?? details.result),
	];
	return rows.length ? rows : ["No output."];
}

export function conversationCard(
	input: unknown, result?: RenderResult, expanded = false, durationMs?: number, isError = false,
): Card {
	const request = record(input);
	const action = typeof request?.action === "string" ? request.action : "";
	const args = record(request?.args);
	const details = record(result?.details);
	const failed = isError || result?.isError === true || typeof details?.error === "string";
	const elapsed = durationMs ?? toolDuration(result?.details);
	return {
		title: `Mayhem : ${Object.hasOwn(titles, action) ? titles[action] : "Conversation"}`,
		input: [
			...(action === "send" ? ["IPC · one-way message"] : []),
			...field("To", args?.recipient_session_id), ...field("Request", args?.request_id),
			...field("Directory", args?.cwd), ...field("Machine", args?.machine_name), ...field("Cursor", args?.cursor),
			...body(action === "ask" ? "Question" : action === "reply" ? "Reply" : "Message", args?.text),
		],
		output: result ? resultRows(action, result, expanded, failed) : undefined,
		footer: result ? `execute${elapsed === undefined ? "" : ` · ${Math.round(elapsed)} ms`}` : "execute · pending",
		failed,
	};
}

export function inboxCard(message: { content: unknown; details?: unknown }): Card {
	const details = record(message.details), meta = record(details?.presentation);
	const content = contentText(message.content);
	const structured = meta?.kind === "ipc" || meta?.kind === "rpc";
	const endOfHeader = content.indexOf("\n");
	return {
		title: `Mayhem : Inbox${meta?.kind === "ipc" ? " · IPC Message" : meta?.kind === "rpc" ? " · RPC Ask" : ""}`,
		input: [
			...field("Request", meta?.requestId), ...field("Delivery", details?.deliveryId),
			...field("Message ID", meta?.messageId ?? details?.messageId),
			...body("Received", structured && endOfHeader !== -1 ? content.slice(endOfHeader + 1) : content),
		],
		footer: meta?.turn === "first" ? "receive · First auto turn requested"
			: meta?.turn === "auto" ? "receive · Auto turn requested"
				: meta?.turn === "receive" ? "receive · Receive only" : "receive",
	};
}

function safeText(text: string) {
	return text.slice(0, 8192).replace(/\r\n/g, "\n").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => {
		if (char === "\n" || char === "\u200d") return char;
		if (char === "\t") return "    ";
		return `\\u{${char.codePointAt(0)!.toString(16)}}`;
	}) + (text.length > 8192 ? "…" : "");
}

function* displayLines(text: string, width: number) {
	for (const paragraph of text.split("\n")) {
		let row = "", cells = 0;
		for (const { segment } of graphemes.segment(paragraph)) {
			const size = stringWidth(segment);
			if (cells + size > width && cells > 0) {
				yield row;
				row = "";
				cells = 0;
			}
			row += segment;
			cells += size;
		}
		yield row;
	}
}

function fit(text: string, width: number) {
	if (stringWidth(text) <= width) return text;
	if (width <= 1) return "…";
	const prefix = displayLines(text, width - 1).next().value ?? "";
	return stringWidth(prefix) < width ? `${prefix}…` : "…";
}

export function renderCard(card: Card, expanded: boolean, theme: Theme, padding = 0) {
	return {
		invalidate() {},
		render(width: number): string[] {
			const inset = " ".repeat(Math.min(padding, Math.max(0, Math.floor((width - 20) / 2))));
			const available = width - inset.length * 2;
			if (available < 8) return width > 0 ? [fit(card.title, width)] : [];
			const inner = available - 4;
			const border = (text: string) => theme.fg("borderMuted", text);
			const rule = (left: string, title: string, right: string, color: "accent" | "error" | "muted") => {
				const label = fit(` ${title} `, available - 4);
				return `${border(`${left}─`)}${theme.fg(color, label)}${border(`${"─".repeat(available - 3 - stringWidth(label))}${right}`)}`;
			};
			const section = (lines: string[]) => {
				const budget = expanded ? 60 : 12;
				const rows: string[] = [];
				for (const line of lines) {
					for (const wrapped of displayLines(safeText(line), inner)) {
						if (rows.length > budget) break;
						rows.push(wrapped);
					}
					if (rows.length > budget) break;
				}
				if (rows.length > budget) rows[budget] = expanded ? "…" : "… expand to view more";
				return rows.map(row => {
					const label = fit(row, inner);
					return `${border("│")} ${label}${" ".repeat(inner - stringWidth(label))} ${border("│")}`;
				});
			};
			const statusColor = card.failed ? "error" : "muted";
			return [
				rule("╭", card.title, "╮", "accent"), ...section(card.input),
				...(card.output ? [rule("├", "Output", "┤", statusColor), ...section(card.output)] : []),
				rule("╰", card.footer, "╯", statusColor),
			].map(row => `${inset}${row}`);
		},
	};
}
