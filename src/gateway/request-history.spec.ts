import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestHistory } from "./request-history";

test("known IDs survive incarnation changes but not scope, session or endpoint changes", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-command-history-"));
	try {
		const endpoint = "http://127.0.0.1:8080/mcp";
		const current = { scope: { workspace: "wa", profile: "pa" }, session_id: "ses-first", incarnation: 1 };
		const history = new RequestHistory(root, endpoint, current);
		expect(await history.ids()).toEqual([]);
		await Promise.all([
			history.remember(["req-b", "req-a", "../outside"]),
			history.remember(["req-a", "req-a"]),
		]);
		const resumed = new RequestHistory(root, endpoint, { ...current, incarnation: 2 });
		expect(await resumed.ids()).toEqual(["req-a", "req-b"]);
		expect(await new RequestHistory(root, endpoint, { ...current, session_id: "ses-other" }).ids()).toEqual([]);
		expect(await new RequestHistory(root, endpoint, { ...current, scope: { workspace: "wa", profile: "pb" } }).ids()).toEqual([]);
		expect(await new RequestHistory(root, "http://127.0.0.1:8081/mcp", current).ids()).toEqual([]);
		const scopeDirectory = join(root, "request-history", (await readdir(join(root, "request-history")))[0]!);
		const marker = await stat(join(scopeDirectory, "req-a"));
		expect(marker.mode & 0o777).toBe(0o600);
		expect(marker.size).toBe(0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
