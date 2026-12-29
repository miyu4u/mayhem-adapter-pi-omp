import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ACTIONS, conversationFields, hostPublicCodes, uncertainCodes } from "../config";
import type { ToolCallId } from "../types";
import { isNonBlankString, isRecord, parseJsonRecord } from "../validation";

export type Action = (typeof ACTIONS)[number];
export type Args = Record<string, unknown>;
export type Context = {
	scope: { workspace: string; profile: string };
	session_id: string;
	incarnation: number;
};
export type Call = (
	name: "mayhem" | "mayhem_ops",
	action: string,
	args: Args,
	context: Args,
	signal?: AbortSignal,
	beforeSend?: () => boolean,
) => Promise<Args>;

function isAction(value: unknown): value is Action {
	return typeof value === "string" && Object.hasOwn(conversationFields, value);
}

export function validAction(input: unknown): input is { action: Action; args: Args } {
	if (!isRecord(input) || !isRecord(input.args) || !isAction(input.action)) {
		return false;
	}
	if (Object.keys(input).some(key => key !== "action" && key !== "args")) {
		return false;
	}
	const { action, args } = input;
	const allowed = conversationFields[action];
	for (const [key, value] of Object.entries(args)) {
		if (!allowed.includes(key) || !isNonBlankString(value)) {
			return false;
		}
	}
	const allOptional = action === "list" || action === "list-cwd" || action === "list-machine" || action === "inbox";
	return allOptional || allowed.every(key => isNonBlankString(args[key]));
}

export function publicError(error: unknown): string {
	if (!(error instanceof Error)) {
		return "mayhem_unavailable";
	}
	// Use the same terminal classification for HTTP and tool-level permission refusals.
	if (error.message === "mcp_forbidden") {
		return "forbidden";
	}
	return hostPublicCodes.has(error.message) ? error.message : "mayhem_unavailable";
}

function fsCode(error: unknown, code: string) {
	return (error as NodeJS.ErrnoException)?.code === code;
}

async function syncDir(path: string) {
	const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

async function checkPrivateDirectory(path: string) {
	const stat = await lstat(path);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) {
		throw new Error("outbound_journal_unavailable");
	}
}

async function publish(dir: string, path: string, content: string) {
	const temporary = join(dir, `.${randomUUID()}`);
	await writeFile(temporary, content, { mode: 0o600, flag: "wx", flush: true });
	try {
		await link(temporary, path);
		await syncDir(dir);
		return true;
	} catch (error) {
		if (!fsCode(error, "EEXIST")) {
			throw error;
		}
		return false;
	} finally {
		await unlink(temporary);
	}
}

function pendingDir(root: string, endpoint: string, context: Context) {
	const owner = createHash("sha256")
		.update(JSON.stringify([endpoint, context.scope.workspace, context.scope.profile, context.session_id]))
		.digest("hex");
	return join(root, `pending-${owner}`);
}

async function reconcile(
	call: Call,
	root: string,
	pending: string,
	context: Context,
	action: "ask" | "send",
	key: string,
	args: Args,
	first: boolean,
	signal?: AbortSignal,
): Promise<Args> {
	const dir = join(root, action),
		resultPath = join(dir, `${key}.result`);
	const bound = { ...context, idempotency_key: key };
	let saved: Args | undefined;
	try {
		await checkPrivateDirectory(dir);
		const text = await readJournalFile(resultPath).catch((error: unknown) => {
			if (!fsCode(error, "ENOENT")) {
				throw error;
			}
		});
		if (text !== undefined) {
			saved = JSON.parse(text);
		}
	} catch (error) {
		throw new Error("outbound_journal_unavailable", { cause: error });
	}
	let result: Args;
	if (saved) {
		result = saved;
	} else if (action === "send") {
		result = await call("mayhem", action, args, bound, signal);
		if (!isNonBlankString(result.message_id) || !isNonBlankString(result.delivery_id)) {
			throw new Error("mcp_invalid_response");
		}
	} else {
		let accepted: Args | undefined;
		if (first) {
			try {
				accepted = await call("mayhem", action, args, bound, signal);
				if (!isNonBlankString(accepted.request_id)) {
					throw new Error("mcp_invalid_response");
				}
			} catch (error) {
				if (!uncertainCodes.has(publicError(error))) {
					throw error;
				}
				accepted = undefined;
			}
		}
		if (!accepted) {
			const lookup = await call(
				"mayhem_ops",
				"rpc.lookup",
				{
					target_session_id: args.recipient_session_id,
					operation: "conversation.ask",
					payload: args.text,
				},
				bound,
				signal,
			);
			if (lookup.outcome === "ambiguous") {
				return { outcome: "ambiguous" };
			}
			if (lookup.outcome !== "found" || !isRecord(lookup.record) || !isNonBlankString(lookup.record.request_id)) {
				throw new Error("mcp_invalid_response");
			}
			accepted = lookup.record;
		}
		result = accepted;
	}
	if (!saved) {
		await publish(dir, resultPath, JSON.stringify(result));
	}
	await rm(join(pending, `${action}-${key}`), { force: true });
	return result;
}

function pendingArgs(text: string, context: Context, action: string, key: string): Args | undefined {
	const intent = parseJsonRecord(text);
	if (!intent || !isRecord(intent.scope) || intent.session_id !== context.session_id) {
		return;
	}
	if (intent.scope.workspace !== context.scope.workspace || intent.scope.profile !== context.scope.profile) {
		return;
	}
	if (intent.idempotency_key !== key || intent.operation !== `conversation.${action}`) {
		return;
	}
	if (!isNonBlankString(intent.target_session_id) || !isNonBlankString(intent.payload)) {
		return;
	}
	return { recipient_session_id: intent.target_session_id, text: intent.payload };
}

/** Only the currently bound logical sender may replay its pending intents. */
export async function recoverOutbound(
	call: Call,
	root: string,
	endpoint: string,
	context: Context,
	signal: AbortSignal,
	onUnreadable: () => void = () => {},
) {
	const pending = pendingDir(root, endpoint, context);
	signal.throwIfAborted();
	let entries: string[];
	try {
		await checkPrivateDirectory(root);
		await checkPrivateDirectory(pending);
		entries = await readdir(pending);
	} catch (error) {
		signal.throwIfAborted();
		if (!fsCode(error, "ENOENT")) {
			onUnreadable();
		}
		return [];
	}
	let unreadable = false;
	const ids: string[] = [];
	for (const name of entries) {
		signal.throwIfAborted();
		const match = /^(send|ask)-([a-f0-9]{64})$/.exec(name);
		if (!match) {
			continue;
		}
		const [, action, key] = match;
		let args: Args | undefined;
		try {
			args = pendingArgs(await readJournalFile(join(pending, name)), context, action, key);
		} catch {
			signal.throwIfAborted();
			unreadable = true;
			continue;
		}
		if (!args) {
			unreadable = true;
			continue;
		}
		try {
			const result = await reconcile(
				call,
				root,
				pending,
				context,
				action === "ask" ? "ask" : "send",
				key,
				args,
				false,
				signal,
			);
			if (isNonBlankString(result.request_id)) {
				ids.push(result.request_id);
			}
		} catch (error) {
			signal.throwIfAborted();
			if (publicError(error) === "stale_incarnation") {
				throw error;
			}
			if (publicError(error) === "outbound_journal_unavailable") {
				unreadable = true;
			}
			// Keep this intent pending; other requests and session registration are independent.
		}
	}
	if (unreadable) {
		onUnreadable();
	}
	return ids;
}

async function readJournalFile(path: string) {
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) {
			throw new Error("outbound_journal_unavailable");
		}
		return await file.readFile("utf8");
	} finally {
		await file.close();
	}
}

export async function persistOutboundMarker(source: string, marker: string, intent: string, sync = syncDir) {
	const directory = dirname(marker);
	try {
		await link(source, marker);
	} catch (error) {
		if (!fsCode(error, "EEXIST")) {
			throw error;
		}
		if ((await readJournalFile(marker)) !== intent) {
			throw new Error("outbound_journal_unavailable");
		}
		await sync(directory);
		return false;
	}
	try {
		await sync(directory);
	} catch (error) {
		try {
			await rm(marker, { force: true });
			await sync(directory);
		} catch {
			throw new Error("uncertain", { cause: error });
		}
		throw error;
	}
	return true;
}

async function prepareOutbound(root: string, pending: string, action: "ask" | "send", key: string, intent: string) {
	const dir = join(root, action);
	const path = join(dir, `${key}.json`);
	const marker = join(pending, `${action}-${key}`);
	try {
		await mkdir(root, { recursive: true, mode: 0o700 });
		await checkPrivateDirectory(root);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await checkPrivateDirectory(dir);
		await mkdir(pending, { recursive: true, mode: 0o700 });
		await checkPrivateDirectory(pending);
		await syncDir(root);
		const created = await publish(dir, path, intent);
		if (!created && (await readJournalFile(path)) !== intent) {
			throw new Error("idempotency_conflict");
		}
		// A retained marker represents a potentially dispatched ask. A saved result is checked before dispatch.
		const first = await persistOutboundMarker(path, marker, intent);
		return { first, marker };
	} catch (error) {
		if (["uncertain", "idempotency_conflict"].includes(publicError(error))) {
			throw error;
		}
		throw new Error("outbound_journal_unavailable", { cause: error });
	}
}

export async function conversation(
	call: Call,
	privateRoot: string,
	endpoint: string,
	context: Context,
	toolCallId: ToolCallId | "",
	action: Exclude<Action, "inbox">,
	args: Args,
	signal?: AbortSignal,
): Promise<Args> {
	if (action !== "ask" && action !== "send") {
		return call("mayhem", action, args, context, signal);
	}
	if (!isNonBlankString(toolCallId)) {
		throw new Error("invalid_input");
	}
	const key = createHash("sha256")
		.update(
			JSON.stringify([
				endpoint,
				context.scope.workspace,
				context.scope.profile,
				context.session_id,
				action,
				toolCallId,
			]),
		)
		.digest("hex");
	const intent = JSON.stringify({
		scope: context.scope,
		session_id: context.session_id,
		idempotency_key: key,
		target_session_id: args.recipient_session_id,
		operation: `conversation.${action}`,
		payload: args.text,
	});
	const pending = pendingDir(privateRoot, endpoint, context);
	const { first, marker } = await prepareOutbound(privateRoot, pending, action, key, intent);
	try {
		return await reconcile(call, privateRoot, pending, context, action, key, args, first, signal);
	} catch (error) {
		if (
			["forbidden", "not_found", "invalid_input", "idempotency_conflict", "inbox_payload_too_large"].includes(
				publicError(error),
			)
		) {
			await rm(marker, { force: true });
		}
		throw error;
	}
}
