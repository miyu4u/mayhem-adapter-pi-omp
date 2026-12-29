import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { SurfaceRuntime } from "../common/runtime";
import { context } from "../common/runtime-fixture";
import { OmpRuntime } from "./runtime";

test("an OMP reload releases its previous receiver and resumes the same native binding", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-omp-reload-"));
	const token = join(home, "token");
	const registrations: Record<string, unknown>[] = [],
		filters: Record<string, unknown>[] = [];
	const removed: number[] = [],
		live = new Set<number>();
	const peer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const { id, method, params } = await req.json();
			const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
			if (method === "initialize") {
				return reply({ protocolVersion: "2025-03-26" });
			}
			if (method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			const { action, args, context: binding } = params.arguments;
			if (action === "sessions.register") {
				const incarnation = registrations.push(args);
				return reply({
					structuredContent: {
						session_id: "same-peer",
						incarnation,
						resume_secret: String(incarnation).repeat(64),
					},
				});
			}
			if (action === "list-cwd" || action === "list") {
				filters.push(args);
			}
			return reply({ structuredContent: { items: [], incarnation: binding.incarnation } });
		},
	});
	const env = {
		PI_CODING_AGENT_DIR: home,
		MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token,
		MAYHEM_WORKSPACE: "w",
		MAYHEM_PROFILE: "p",
		MAYHEM_INTRODUCTION: "T",
		MAYHEM_OMP_AUTO_POLL: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	const make = (instance: number) =>
		SurfaceRuntime.connect(
			new OmpRuntime({ appendEntry() {}, sendMessage() {} }, () => {
				expect(live.size).toBe(0);
				live.add(instance);
				return () => {
					live.delete(instance);
					removed.push(instance);
				};
			}),
		)!;
	const alias = join(home, "alias");
	const first = make(1),
		loaded = make(2),
		latest = make(3),
		ctx = {
			...context("reload"),
			cwd: alias,
			get durableSession(): never {
				throw new Error("OMP must not inspect the Pi Durable port");
			},
		};
	const list = (runtime: typeof first) =>
		runtime.conversation("list", { action: "list-cwd", args: {} }, undefined, undefined, ctx);
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		await symlink(home, alias);
		await first.begin(ctx);
		expect((await list(first)).details.incarnation).toBe(1);
		const physical = await realpath(home);
		expect(registrations[0]?.cwd).toBe(physical);
		expect(filters[0]?.cwd).toBe(physical);
		await first.conversation("explicit", { action: "list-cwd", args: { cwd: alias } }, undefined, undefined, ctx);
		expect(filters[1]?.cwd).toBe(alias);
		await loaded.begin(ctx);
		await first.begin(ctx); // A lingering event must not retake the replacement.
		await expect(list(first)).rejects.toThrow("mayhem_inactive");
		expect((await list(loaded)).details.incarnation).toBe(2);
		expect(registrations[1]).toMatchObject({ resume_session_id: "same-peer", resume_secret: "1".repeat(64) });
		await first.shutdown();
		await latest.begin(ctx);
		expect((await list(latest)).details.incarnation).toBe(3);
		expect(removed).toEqual([1, 2]);
		expect([...live]).toEqual([3]);
	} finally {
		await Promise.all([first.shutdown(), loaded.shutdown(), latest.shutdown()]);
		for (const [key, value] of previous) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		await peer.stop(true);
		await rm(home, { recursive: true, force: true });
	}
});

test("a native OMP child owns its binding across projections, reload and shutdown without retiring the parent", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-omp-child-"));
	const token = join(home, "token");
	const registrations: Record<string, unknown>[] = [];
	const peer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const { id, method, params } = await req.json();
			const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
			if (method === "initialize") {
				return reply({ protocolVersion: "2025-03-26" });
			}
			if (method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			const { action, args, context: binding } = params.arguments;
			if (action === "sessions.register") {
				const n = registrations.push(args);
				return reply({
					structuredContent: {
						session_id: args.resume_session_id ?? `peer-${n}`,
						incarnation: args.resume_session_id ? 2 : 1,
						resume_secret: String(n).repeat(64),
					},
				});
			}
			return reply({
				structuredContent: { items: [], session_id: binding.session_id, incarnation: binding.incarnation },
			});
		},
	});
	const env = {
		PI_CODING_AGENT_DIR: home,
		MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token,
		MAYHEM_WORKSPACE: "w",
		MAYHEM_PROFILE: "p",
		MAYHEM_INTRODUCTION: "T",
		MAYHEM_OMP_AUTO_POLL: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	const live = new Set<number>();
	const make = (instance: number) =>
		SurfaceRuntime.connect(
			new OmpRuntime({ appendEntry() {}, sendMessage() {} }, () => {
				live.add(instance);
				return () => {
					live.delete(instance);
				};
			}),
		)!;
	const child = make(1),
		parent = make(2),
		reloaded = make(3);
	const c = { ...context("native-child"), agent: { kind: "sub", id: "worker" } };
	const p = { ...context("native-parent"), agent: { kind: "main", id: "Main" } };
	const projected = { ...p, agent: c.agent };
	const next = { ...context("native-child"), agent: c.agent };
	const list = (runtime: typeof child, ctx: typeof c) =>
		runtime.conversation("list", { action: "list", args: {} }, undefined, undefined, ctx);
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		await child.begin(c); // No parent registration to borrow.
		await parent.begin(p);
		expect((await list(child, c)).details).toMatchObject({ session_id: "peer-1", incarnation: 1 });
		expect((await list(parent, p)).details).toMatchObject({ session_id: "peer-2", incarnation: 1 });

		await parent.begin(projected);
		await parent.shutdown(projected);
		await expect(list(parent, projected)).rejects.toThrow("mayhem_inactive");
		await expect(parent.openCommand(projected)).rejects.toThrow("mayhem_inactive");
		await expect(parent.reconnect(projected)).rejects.toThrow("mayhem_inactive");
		await child.begin(projected);
		await expect(list(child, projected)).rejects.toThrow("mayhem_inactive");
		await reloaded.begin(projected); // An occupied native ID is not another agent's reload.
		await expect(list(reloaded, projected)).rejects.toThrow("mayhem_inactive");
		expect(registrations).toHaveLength(2);

		const stale = await child.openCommand(c);
		await reloaded.begin(next);
		await child.begin(c);
		await child.shutdown(c);
		await expect(list(child, c)).rejects.toThrow("mayhem_inactive");
		await expect(stale.history()).rejects.toThrow("mayhem_inactive");
		await expect(list(reloaded, c)).rejects.toThrow("mayhem_inactive");
		expect(registrations[2]).toMatchObject({ resume_session_id: "peer-1", resume_secret: "1".repeat(64) });
		expect((await list(reloaded, next)).details).toMatchObject({ session_id: "peer-1", incarnation: 2 });
		expect([...live]).toEqual([2, 3]);

		await reloaded.shutdown(next);
		await reloaded.begin(next);
		await expect(list(reloaded, next)).rejects.toThrow("mayhem_inactive");
		expect((await list(parent, p)).details).toMatchObject({ session_id: "peer-2", incarnation: 1 });
		expect(registrations).toHaveLength(3);
		expect([...live]).toEqual([2]);
	} finally {
		await Promise.all([child.shutdown(), parent.shutdown(), reloaded.shutdown()]);
		for (const [key, value] of previous) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		await peer.stop(true);
		await rm(home, { recursive: true, force: true });
	}
});
