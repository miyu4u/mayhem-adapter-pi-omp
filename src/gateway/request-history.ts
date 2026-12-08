import { createHash } from "node:crypto";
import { mkdir, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { publicError, type Args, type Context } from "./conversation";
import type { RequestHistoryResult } from "./interface";
import { cursorFor, inboxRequestIds } from "./result-page";

// Core mints request IDs from an ASCII prefix and a UUID. Allow other printable
// opaque IDs in the same alphabet without treating them as path components.
const requestId = /^[A-Za-z0-9_-]{1,128}$/;

/** Store only known request IDs, never text or potentially stale RPC states. */
export class RequestHistory {
	private readonly directory: string;

	constructor(root: string, endpoint: string, binding: Context) {
		const key = createHash("sha256").update(JSON.stringify([
			new URL(endpoint).href, binding.scope.workspace, binding.scope.profile, binding.session_id,
		])).digest("hex");
		this.directory = join(root, "request-history", key);
	}

	async remember(ids: Iterable<string>): Promise<boolean> {
		const keys = [...new Set(ids)].filter(id => requestId.test(id));
		if (!keys.length) return true;
		try { await mkdir(this.directory, { recursive: true, mode: 0o700 }); }
		catch { return false; }
		for (const id of keys) {
			try {
				const marker = await open(join(this.directory, id), "wx", 0o600);
				await marker.close();
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
			}
		}
		return true;
	}

	async ids(): Promise<string[] | undefined> {
		try {
			const entries = await readdir(this.directory, { withFileTypes: true });
			return entries.filter(entry => entry.isFile() && requestId.test(entry.name)).map(entry => entry.name).sort();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			return undefined;
		}
	}
}

const pending = new Set(["accepted", "running", "cancel_requested", "uncertain"]);
const completed = new Set(["succeeded", "failed", "cancelled"]);

interface HistorySource {
	check(): void;
	knownRequests(): Promise<readonly string[] | undefined>;
	readInbox(args: Args): Promise<Args>;
	rememberRequests(ids: Iterable<string>): Promise<boolean>;
	status(id: string): Promise<Args>;
}

export async function collectRequestHistory(source: HistorySource): Promise<RequestHistoryResult> {
	const known = await source.knownRequests();
	const ids = new Set(known);
	const discovered = new Set<string>();
	const cursors = new Set<string>();
	const notes: RequestHistoryResult["notes"] = [];
	if (!known) notes.push("index_unavailable");
	let cursor: string | undefined;
	do {
		let page: Args;
		try {
			page = await source.readInbox({ include_acked: true, ...(cursor ? { cursor } : {}) });
		} catch (error) {
			if (publicError(error) !== "forbidden") throw error;
			notes.push("inbox_unavailable");
			break;
		}
		source.check();
		for (const id of inboxRequestIds(page)) {
			if (!ids.has(id)) {
				ids.add(id);
				discovered.add(id);
			}
		}
		cursor = cursorFor(page, cursors);
	} while (cursor);
	if (discovered.size && !await source.rememberRequests(discovered)) {
		notes.push("index_write_failed");
	}

	const rows: RequestHistoryResult["rows"] = { pending: [], completed: [], unavailable: [] };
	for (const id of ids) {
		let status: unknown;
		try {
			const result = await source.status(id);
			if (result.request_id !== id) throw new Error("mcp_invalid_response");
			status = result.status;
		} catch (error) {
			const code = publicError(error);
			if (code !== "not_found" && code !== "forbidden") throw error;
			rows.unavailable.push({ id, status: code });
			continue;
		}
		if (typeof status !== "string") throw new Error("mcp_invalid_response");
		if (pending.has(status)) rows.pending.push({ id, status });
		else if (completed.has(status)) rows.completed.push({ id, status });
		else throw new Error("mcp_invalid_response");
	}
	source.check();
	return { rows, notes };
}
