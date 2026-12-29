import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { Args, CommandBinding } from "../../gateway";
import { collectRequestHistory } from "../../gateway/request-history";
import { registerCommands } from "./commands";

type Dialog = { title: string; options: string[] };
type Notification = [string, "info" | "warning" | "error"];

function fixture(configured = true, cwd = "/project with spaces") {
	const calls: Array<{ id: string; action: string; args: Args }> = [];
	const dialogs: Dialog[] = [];
	const notices: Notification[] = [];
	const choices: Array<(options: string[]) => string | undefined> = [];
	const observed = new Set(["req-outbound"]);
	const state = {
		active: true,
		hasUI: true,
		canReadIndex: true,
		canSaveIndex: true,
		opened: 0,
		reconnects: 0,
		read: (args: Args): Args =>
			!args.cursor
				? {
						items: [
							{
								payload: {
									kind: "rpc.request",
									operation: "conversation.ask",
									request_id: "req-inbound",
								},
							},
						],
						has_more: true,
						next_cursor: "later",
					}
				: { items: [], has_more: false },
		status: (id: string): Args => ({ request_id: id, status: id === "req-outbound" ? "accepted" : "succeeded" }),
		onInput: (): string | undefined => "  exact message  ",
		onSend: (): Args => ({ message_id: "msg-that", delivery_id: "deliver-that" }),
		list: (args: Args): Args =>
			args.cursor
				? {
						items: [{ session_id: "ses-tail", introduction: "Same peer name\n\x1b[31m\u202e" }],
						has_more: false,
					}
				: {
						items: [{ session_id: "ses-first", introduction: "Same peer name" }],
						has_more: true,
						next_cursor: "peers",
					},
	};
	function check() {
		if (!state.active) {
			throw new Error("mayhem_inactive");
		}
	}
	const binding: CommandBinding = {
		check,
		async conversation(id, action, args) {
			check();
			calls.push({ id, action, args });
			if (action === "list" || action === "list-cwd" || action === "list-machine") {
				return state.list(args);
			}
			return state.onSend();
		},
		history: () =>
			collectRequestHistory({
				check,
				async readInbox(args) {
					check();
					calls.push({ id: "", action: "messages.read", args });
					return state.read(args);
				},
				async knownRequests() {
					return state.canReadIndex ? [...observed] : undefined;
				},
				async rememberRequests(ids) {
					if (!state.canSaveIndex) {
						return false;
					}
					for (const id of ids) {
						observed.add(id);
					}
					return true;
				},
				async status(requestId) {
					check();
					calls.push({ id: "", action: "status", args: { request_id: requestId } });
					return state.status(requestId);
				},
			}),
	};
	const context = {
		cwd,
		get hasUI() {
			return state.hasUI;
		},
		ui: {
			async select(title: string, options: string[]) {
				dialogs.push({ title, options });
				return choices.shift()?.(options);
			},
			async input() {
				return state.onInput();
			},
			notify(message: string, kind: Notification[1]) {
				notices.push([message, kind]);
			},
		},
	};
	const handlers = new Map<string, (args: string, ctx: typeof context) => Promise<void>>();
	registerCommands<typeof context>(
		{
			registerCommand(name, { handler }) {
				expect(handlers.has(name)).toBe(false);
				handlers.set(name, handler);
			},
		},
		configured
			? {
					async openCommand() {
						state.opened++;
						check();
						return binding;
					},
					async reconnect() {
						check();
						state.reconnects++;
					},
				}
			: undefined,
	);
	return {
		state,
		calls,
		dialogs,
		notices,
		choices,
		run: (args: string) => handlers.get("mayhem")!(args, context),
	};
}

test("native command sends only to the selected exact address on the next page", async () => {
	const f = fixture();
	f.choices.push(
		options => options[0],
		() => "Next page",
		options => options[0],
	);
	await f.run("");
	expect(f.calls.map(({ action, args }) => [action, args])).toEqual([
		["list", {}],
		["list", { cursor: "peers" }],
		["send", { recipient_session_id: "ses-tail", text: "  exact message  " }],
	]);
	expect(f.calls[2]?.id).toMatch(/^[\da-f-]{36}$/);
	expect(f.dialogs[2]?.options[0]).toBe(
		"1. ses-tail · machine_name=(missing) · cwd=(missing) · Same peer name\\u{a}\\u{1b}[31m\\u{202e}",
	);
	expect(f.notices).toEqual([
		["Mayhem: accepted for ses-tail · message_id=msg-that · delivery_id=deliver-that", "info"],
	]);
});

test("fully specified send works without interactive UI or discovery and preserves multiline text", async () => {
	const f = fixture();
	f.state.hasUI = false;
	f.state.onInput = () => {
		throw new Error("unexpected input");
	};
	await f.run("send 123  first line\nsecond line  ");
	expect(f.dialogs).toEqual([]);
	expect(f.calls).toHaveLength(1);
	expect(f.calls[0]).toEqual({
		id: expect.stringMatching(/^[\da-f-]{36}$/),
		action: "send",
		args: { recipient_session_id: "123", text: " first line\nsecond line  " },
	});
	expect(f.notices).toEqual([["Mayhem: accepted for 123 · message_id=msg-that · delivery_id=deliver-that", "info"]]);
});

test("malformed direct sends show usage without opening a binding or falling back to a picker", async () => {
	const f = fixture();
	for (const args of [
		"send ",
		"send peer",
		"send peer ",
		"send peer  \n ",
		"send  peer text",
		"send\tpeer text",
		"send peer\ttext",
	]) {
		await f.run(args);
	}
	expect(f.state.opened).toBe(0);
	expect(f.calls).toEqual([]);
	expect(f.dialogs).toEqual([]);
	expect(f.notices).toHaveLength(7);
	expect(f.notices.every(([message, kind]) => message.startsWith("Usage:") && kind === "warning")).toBe(true);
});

test("direct send reports inactive, displaced, rejected and invalid receipt failures without acceptance", async () => {
	const disabled = fixture(false);
	await disabled.run("send peer hello");
	expect(disabled.notices[0]?.[0]).toContain("no active binding");
	const f = fixture();
	f.state.active = false;
	await f.run("send peer hello");
	expect(f.calls).toEqual([]);
	f.state.active = true;
	f.state.onSend = () => {
		f.state.active = false;
		return { message_id: "msg", delivery_id: "delivery" };
	};
	await f.run("send peer hello");
	f.state.active = true;
	f.state.onSend = () => {
		throw new Error("forbidden");
	};
	await f.run("send peer hello");
	f.state.onSend = () => ({ delivery_id: "delivery" });
	await f.run("send peer hello");
	expect(f.notices).toEqual([
		["Mayhem: no active binding or the binding changed. Try /mayhem reconnect.", "error"],
		["Mayhem: no active binding or the binding changed. Try /mayhem reconnect.", "error"],
		["Mayhem: command failed (forbidden).", "error"],
		["Mayhem: command failed (mcp_invalid_response).", "error"],
	]);
	expect(f.calls.map(call => call.action)).toEqual(["send", "send", "send"]);
	expect(f.dialogs).toEqual([]);
});

test("discovery filters retain spaces and remain unchanged on the next page", async () => {
	const f = fixture();
	f.state.hasUI = false;
	f.state.onInput = () => {
		throw new Error("unexpected composer");
	};
	await f.run("list-cwd /a path/with spaces");
	expect(f.calls.map(({ action, args }) => [action, args])).toEqual([
		["list-cwd", { cwd: "/a path/with spaces" }],
		["list-cwd", { cwd: "/a path/with spaces", cursor: "peers" }],
	]);
	await f.run("list-machine desk one");
	await f.run("list");
	expect(f.calls.slice(2).map(({ action, args }) => [action, args])).toEqual([
		["list-machine", { machine_name: "desk one" }],
		["list-machine", { machine_name: "desk one", cursor: "peers" }],
		["list", {}],
		["list", { cursor: "peers" }],
	]);
	expect(f.dialogs).toEqual([]);
	expect(f.notices).toEqual(
		Array(3).fill([
			"Mayhem: peers\nses-first · machine_name=(missing) · cwd=(missing) · Same peer name\nses-tail · machine_name=(missing) · cwd=(missing) · Same peer name\\u{a}\\u{1b}[31m\\u{202e}",
			"info",
		]),
	);
});

test("discovery resolves only the automatic cwd, including later pages", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-menu-"));
	const alias = join(home, "alias");
	try {
		await symlink(home, alias);
		const f = fixture(true, alias),
			physical = await realpath(home);
		await f.run("list-cwd");
		expect(f.calls.map(call => call.args)).toEqual([{ cwd: physical }, { cwd: physical, cursor: "peers" }]);
		await f.run(`list-cwd ${alias}`);
		expect(f.calls[2]?.args).toEqual({ cwd: alias });
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("interactive discovery shows distinct peers without selecting one or sending", async () => {
	const f = fixture();
	f.state.list = () => ({
		items: [
			{ session_id: "first", machine_name: "shared desk", cwd: "/shared path" },
			{ session_id: "second", machine_name: "shared desk", cwd: "/shared path" },
		],
		has_more: false,
	});
	await f.run("list-machine shared desk");
	expect(f.dialogs).toEqual([]);
	expect(f.calls.map(({ action }) => action)).toEqual(["list-machine"]);
	expect(f.notices).toEqual([
		[
			"Mayhem: peers\nfirst · machine_name=shared desk · cwd=/shared path\nsecond · machine_name=shared desk · cwd=/shared path",
			"info",
		],
	]);
});

test("empty, denied and cyclic peer listings are distinct and never open a composer", async () => {
	const f = fixture();
	f.state.list = () => ({ items: [], has_more: false });
	await f.run("list");
	f.state.list = () => {
		throw new Error("forbidden");
	};
	await f.run("list");
	f.state.list = () => ({ items: [], has_more: true, next_cursor: "repeat" });
	await f.run("list");
	expect(f.notices).toEqual([
		["Mayhem: no peers found.", "info"],
		["Mayhem: command failed (forbidden).", "error"],
		["Mayhem: command failed (mcp_invalid_response).", "error"],
	]);
	expect(f.dialogs).toEqual([]);
	expect(f.calls.map(({ action }) => action)).toEqual(["list", "list", "list", "list"]);
});

test("cancelled selection, cancelled input and a displaced binding never write", async () => {
	const f = fixture();
	await f.run("");
	expect(f.state.opened).toBe(0);
	await f.run("send");
	f.choices.push(options => options[0]);
	f.state.onInput = () => undefined;
	await f.run("send");
	expect(f.calls.map(call => call.action)).toEqual(["list", "list"]);
	expect(f.notices).toEqual([]);

	f.choices.push(options => options[0]);
	f.state.onInput = () => {
		f.state.active = false;
		return "old composition";
	};
	await f.run("send");
	expect(f.calls.map(call => call.action)).toEqual(["list", "list", "list"]);
	expect(f.notices[0]?.[0]).toContain("binding changed");
});

test("binding, rejected calls and missing receipts are visibly distinct from acceptance", async () => {
	const disabled = fixture(false);
	await disabled.run("send");
	expect(disabled.notices[0]?.[0]).toContain("no active binding");
	expect(disabled.calls).toEqual([]);
	const f = fixture();
	for (const onSend of [
		() => {
			throw new Error("forbidden");
		},
		() => {
			throw new Error("private bearer must never be printed");
		},
		() => ({ message_id: "not-enough" }),
	]) {
		f.choices.push(options => options[0]);
		f.state.onSend = onSend;
		await f.run("send");
	}
	expect(f.notices).toEqual([
		["Mayhem: command failed (forbidden).", "error"],
		["Mayhem: command failed (mayhem_unavailable).", "error"],
		["Mayhem: command failed (mcp_invalid_response).", "error"],
	]);
});

test("reconnect alone does not send and history refreshes the same request IDs from Core", async () => {
	const f = fixture();
	f.state.hasUI = false;
	await f.run("history");
	expect(f.calls.slice(0, 2).map(call => call.args)).toEqual([
		{ include_acked: true },
		{ include_acked: true, cursor: "later" },
	]);
	await f.run("reconnect");
	f.state.read = () => ({ items: [], has_more: false });
	f.state.status = id => ({ request_id: id, status: id === "req-outbound" ? "cancelled" : "succeeded" });
	await f.run("history");
	expect(f.state.reconnects).toBe(1);
	expect(f.dialogs).toEqual([]);
	expect(f.notices).toEqual([
		["Mayhem: request history\nPending: req-outbound · accepted\nCompleted: req-inbound · succeeded", "info"],
		["Mayhem: reconnected.", "info"],
		["Mayhem: request history\nCompleted: req-outbound · cancelled\nCompleted: req-inbound · succeeded", "info"],
	]);
	expect(f.calls.some(call => call.action === "send")).toBe(false);
});

test("history does not treat wrong or no-longer-visible IDs as completed", async () => {
	const f = fixture();
	f.state.status = id => {
		if (id === "req-outbound") {
			throw new Error("not_found");
		}
		return { request_id: "other", status: "succeeded" };
	};
	await f.run("history");
	expect(f.dialogs).toEqual([]);
	expect(f.notices[0]).toEqual(["Mayhem: command failed (mcp_invalid_response).", "error"]);
	f.state.status = () => {
		throw new Error("not_found");
	};
	await f.run("history");
	expect(f.notices[1]).toEqual([
		"Mayhem: request history\nUnavailable: req-outbound · not_found\nUnavailable: req-inbound · not_found",
		"info",
	]);
});

test("history displays uncertain as a known status", async () => {
	const f = fixture();
	f.state.status = id => ({ request_id: id, status: "uncertain" });
	await f.run("history");
	expect(f.notices).toEqual([
		["Mayhem: request history\nPending: req-outbound · uncertain\nPending: req-inbound · uncertain", "info"],
	]);
});

test("history checks known requests even when the retained inbox is unavailable", async () => {
	const f = fixture();
	f.state.read = () => {
		throw new Error("mcp_forbidden");
	};
	await f.run("history");
	expect(f.calls.map(c => c.action)).toEqual(["messages.read", "status"]);
	expect(f.notices).toEqual([
		["Mayhem: request history\nInbox history unavailable.\nPending: req-outbound · accepted", "warning"],
	]);
});

test("a denied page or status does not discard independently readable requests", async () => {
	const f = fixture(),
		first = f.state.read;
	f.state.read = args => {
		if (args.cursor) {
			throw new Error("forbidden");
		}
		return first(args);
	};
	f.state.status = id => {
		if (id === "req-outbound") {
			throw new Error("forbidden");
		}
		return { request_id: id, status: "succeeded" };
	};
	await f.run("history");
	expect(f.notices).toEqual([
		[
			"Mayhem: request history\nInbox history unavailable.\nCompleted: req-inbound · succeeded\nUnavailable: req-outbound · forbidden",
			"warning",
		],
	]);
	expect(f.calls.map(c => c.action)).toEqual(["messages.read", "messages.read", "status", "status"]);
});

test("readable history survives a lost index, without claiming inaccessible history is empty", async () => {
	const f = fixture();
	f.state.canReadIndex = f.state.canSaveIndex = false;
	await f.run("history");
	expect(f.notices[0]).toEqual([
		"Mayhem: request history\nLocal request index unavailable.\nNew request IDs could not be saved locally.\nCompleted: req-inbound · succeeded",
		"warning",
	]);
	f.state.read = () => {
		throw new Error("forbidden");
	};
	await f.run("history");
	expect(f.notices[1]).toEqual([
		"Mayhem: request history\nLocal request index unavailable.\nInbox history unavailable.",
		"warning",
	]);
	expect(f.dialogs).toEqual([]);
	expect(f.calls.filter(c => c.action === "status").map(c => c.args.request_id)).toEqual(["req-inbound"]);
});
