import type { ToolCallId } from "../types";
import { randomUUID } from "node:crypto";
import { asRecord, cursorFor, itemsOf, physicalCwd, publicError, type Args, type CommandBinding } from "../gateway";

type CommandContext = {
	readonly hasUI: boolean;
	readonly cwd?: string;
	readonly ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
		input(title: string, placeholder?: string): Promise<string | undefined>;
		notify(message: string, kind: "info" | "warning" | "error"): void;
	};
};

interface CommandRuntime<C> {
	openCommand(ctx: C): Promise<CommandBinding>;
	reconnect(ctx: C): Promise<void>;
}

interface CommandHost<C> {
	registerCommand(name: string, options: {
		description: string;
		handler(args: string, ctx: C): Promise<void>;
	}): void;
}

const send = "Send a message";
const history = "View request history";
const reconnect = "Reconnect";
const nextPage = "Next page";
const usage = "Usage: /mayhem [send [recipient_session_id text]|list|list-cwd [cwd]|list-machine [machine_name]|history|reconnect]";
const unsafeForTerminal = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function visible(text: string): string {
	return text.replace(unsafeForTerminal, char => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && !!value.trim();
}

async function sendMessage(ui: CommandContext["ui"], binding: CommandBinding, recipient: string, text: string) {
	binding.check();
	const result = await binding.conversation(randomUUID() as ToolCallId, "send", { recipient_session_id: recipient, text });
	binding.check();
	if (!nonempty(result.message_id) || !nonempty(result.delivery_id)) throw new Error("mcp_invalid_response");
	ui.notify(`Mayhem: accepted for ${visible(recipient)} · message_id=${visible(result.message_id)} · delivery_id=${visible(result.delivery_id)}`, "info");
}

async function* peerPages(binding: CommandBinding, action: "list" | "list-cwd" | "list-machine", filter: Args) {
	const cursors = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await binding.conversation("", action, { ...filter, ...(cursor ? { cursor } : {}) });
		binding.check();
		cursor = cursorFor(page, cursors);
		const items = itemsOf(page);
		if (action === "list-machine") items.sort((a, b) =>
			String(asRecord(a)?.machine_name ?? "").localeCompare(String(asRecord(b)?.machine_name ?? "")));
		const peers = items.map(item => {
			const peer = asRecord(item);
			if (!nonempty(peer?.session_id)) throw new Error("mcp_invalid_response");
			const introduction = typeof peer.introduction === "string" ? peer.introduction.slice(0, 100) : "";
			const machine = typeof peer.machine_name === "string" ? visible(peer.machine_name) : "(missing)";
			const cwd = typeof peer.cwd === "string" ? visible(peer.cwd) : "(missing)";
			const label = `${visible(peer.session_id)} · machine_name=${machine} · cwd=${cwd}${introduction ? ` · ${visible(introduction)}` : ""}`;
			return { id: peer.session_id, label };
		});
		yield { peers, hasMore: cursor !== undefined };
	} while (cursor);
}

async function showPeers(ui: CommandContext["ui"], binding: CommandBinding,
	action: "list" | "list-cwd" | "list-machine", filter: Args) {
	const lines: string[] = [];
	for await (const { peers } of peerPages(binding, action, filter)) {
		for (const peer of peers) lines.push(peer.label);
	}
	binding.check();
	ui.notify(lines.length ? `Mayhem: peers\n${lines.join("\n")}` : "Mayhem: no peers found.", "info");
}

async function compose(ui: CommandContext["ui"], binding: CommandBinding) {
	for await (const { peers, hasMore } of peerPages(binding, "list", {})) {
		const recipients = new Map<string, string>(peers.map(({ id, label }, i) => [`${i + 1}. ${label}`, id]));
		const options = [...recipients.keys(), ...(hasMore ? [nextPage] : [])];
		if (!options.length) {
			ui.notify("Mayhem: no more peers in this scope.", "info");
			return;
		}
		const selected = await ui.select("Mayhem: choose a recipient", options);
		if (selected === undefined) return;
		binding.check();
		if (selected === nextPage && hasMore) continue;
		const recipient = recipients.get(selected);
		if (!recipient) throw new Error("invalid_input");
		const text = await ui.input(`Mayhem: message to ${visible(recipient)}`, "Message text");
		if (text === undefined) return;
		binding.check();
		if (!text.trim()) {
			ui.notify("Mayhem: enter a nonblank message.", "warning");
			return;
		}
		await sendMessage(ui, binding, recipient, text);
		return;
	}
}

const historyNotes = {
	index_unavailable: "Local request index unavailable.",
	inbox_unavailable: "Inbox history unavailable.",
	index_write_failed: "New request IDs could not be saved locally.",
};

async function showHistory(ui: CommandContext["ui"], binding: CommandBinding) {
	const { rows, notes } = await binding.history();
	binding.check();
	const groups = { Pending: rows.pending, Completed: rows.completed, Unavailable: rows.unavailable };
	const lines = Object.entries(groups).flatMap(([group, entries]) => entries.map(({ id, status }) =>
		`${group}: ${visible(id)} · ${status}`));
	if (!notes.length && !lines.length) ui.notify("Mayhem: no known requests.", "info");
	else ui.notify(["Mayhem: request history", ...notes.map(note => historyNotes[note]), ...lines].join("\n"),
		notes.length ? "warning" : "info");
}

export function registerCommands<C extends CommandContext>(host: CommandHost<C>, runtime?: CommandRuntime<C>) {
	host.registerCommand("mayhem", {
		description: "Send a Mayhem message, browse peers by cwd or machine, view request history, or reconnect",
		async handler(args, ctx) {
			const direct = /^send ([^\s]+) ([\s\S]*)$/.exec(args);
			const match = /^(list-cwd|list-machine)(?: (.*))?$/.exec(args);
			let action: string | undefined = direct ? "send" : match ? match[1] : args.trim();
			if ((direct && !direct[2]!.trim()) || (!direct && /^send\s/.test(args)) ||
				(action && action !== "send" && action !== "history" && action !== "reconnect" &&
				action !== "list" && action !== "list-cwd" && action !== "list-machine")) {
				ctx.ui.notify(usage, "warning");
				return;
			}
			if (!runtime) {
				ctx.ui.notify("Mayhem: no active binding. Check the adapter configuration.", "error");
				return;
			}
			if (!ctx.hasUI && (!action || (action === "send" && !direct))) {
				ctx.ui.notify(usage, "info");
				return;
			}
			try {
				if (!action) {
					action = await ctx.ui.select("Mayhem", [send, history, reconnect]);
					if (action === undefined) return;
				}
				if (action === reconnect || action === "reconnect") {
					await runtime.reconnect(ctx);
					ctx.ui.notify("Mayhem: reconnected.", "info");
					return;
				}
				const binding = await runtime.openCommand(ctx);
				binding.check();
				if (direct) await sendMessage(ctx.ui, binding, direct[1]!, direct[2]!);
				else if (action === send || action === "send") await compose(ctx.ui, binding);
				else if (action === "list" || action === "list-cwd" || action === "list-machine") {
					const value = match?.[2];
					if (value !== undefined && !value.trim()) throw new Error("invalid_input");
					const filter = action === "list-cwd" ? { ...((value ?? ctx.cwd) !== undefined && { cwd: value ?? physicalCwd(ctx.cwd) }) }
						: action === "list-machine" ? { ...(value !== undefined && { machine_name: value }) } : {};
					await showPeers(ctx.ui, binding, action, filter);
				}
				else if (action === history || action === "history") await showHistory(ctx.ui, binding);
			} catch (error) {
				const code = publicError(error);
				ctx.ui.notify(code === "mayhem_inactive"
					? "Mayhem: no active binding or the binding changed. Try /mayhem reconnect."
					: `Mayhem: ${action === "reconnect" || action === reconnect ? "reconnection" : "command"} failed (${code}).`, "error");
			}
		},
	});
}
