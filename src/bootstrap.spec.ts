import { test, expect } from "bun:test";
import { mkdtemp, copyFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("bundle bootstrap uses port 3000 and preserves explicit configuration", async () => {
	const dir = await mkdtemp(join(tmpdir(), "mayhem-bootstrap-"));
	try {
		await copyFile(new URL("../deploy/bootstrap.mjs", import.meta.url), join(dir, "bootstrap.mjs"));
		await writeFile(join(dir, "local-install.json"), JSON.stringify({ tokenFile: "/token" }));
		await writeFile(join(dir, "mayhem.mjs"), "export default () => process.env;\n");
		const run = async (overrides: Record<string, string>) => {
			const proc = Bun.spawn([process.execPath, "-e", `import bootstrap from ${JSON.stringify(join(dir, "bootstrap.mjs"))}; console.log(JSON.stringify(bootstrap()));`], {
				env: { PATH: process.env.PATH, ...overrides }, stdout: "pipe", stderr: "pipe",
			});
			const output = await new Response(proc.stdout).text();
			expect(await proc.exited).toBe(0);
			return JSON.parse(output);
		};
		const defaults = await run({});
		expect(defaults.MAYHEM_MCP_URL).toBe("http://127.0.0.1:3000/mcp");
		expect(defaults.MAYHEM_PI_START_TURN).toBe("1");
		expect(defaults.MAYHEM_OMP_POLL_MODE).toBe("adaptive");
		const explicit = await run({ MAYHEM_MCP_URL: "http://example:8080/mcp", MAYHEM_PI_START_TURN: "0", MAYHEM_OMP_POLL_MODE: "fixed" });
		expect(explicit.MAYHEM_MCP_URL).toBe("http://example:8080/mcp");
		expect(explicit.MAYHEM_PI_START_TURN).toBe("0");
		expect(explicit.MAYHEM_OMP_START_TURN).toBeUndefined();
		expect(explicit.MAYHEM_OMP_POLL_MODE).toBe("fixed");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
