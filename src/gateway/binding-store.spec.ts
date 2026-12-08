import type { NativeSessionId } from "../types";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BindingStore } from "./binding-store";
import { McpError, type MayhemAdapter } from "../connector";

const endpoint = "http://127.0.0.1:3000/mcp";
const scope = { workspace: "test-workspace", profile: "test-profile" };
const intro = "Synthetic registration";
const proof = (incarnation: number) => incarnation.toString(16).padStart(64, "0");
let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(import.meta.dir, ".binding-test-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

type Obj = Record<string, unknown>;
class Broker implements Pick<MayhemAdapter, "call"> {
	calls: { name: string; action: string; args: Obj; context: Obj }[] = [];
	constructor(readonly answer: (args: Obj, n: number) => Obj | Promise<Obj> =
		(_, n) => ({ session_id: "logical", incarnation: n, resume_secret: proof(n) })) {}
	async call(name: "mayhem" | "mayhem_ops", action: string, args: Obj, context: Obj): Promise<Obj> {
		this.calls.push({ name, action, args, context });
		return this.answer(args, this.calls.length);
	}
}
const native = "native" as NativeSessionId;

function store(broker: Broker, url = endpoint, bindingScope = scope) {
	return new BindingStore(directory, url, bindingScope, intro, broker);
}
async function savedFile(): Promise<string> {
	const [file] = (await readdir(directory)).filter(name => name.endsWith(".json"));
	if (!file) throw new Error("missing_credential");
	return join(directory, file);
}

// Separate JS heap and PID; it shares only the credential directory. No real transport or host config.
async function childBind(): Promise<string> {
	const script = `
		import { BindingStore } from './binding-store.ts';
		const [root, url, scope] = Bun.argv.slice(1);
		const client = { async call(_tool, _action, args) {
			return { session_id: 'logical', incarnation: args.resume_secret ? 2 : 1,
				resume_secret: (args.resume_secret ? '2' : '1').padStart(64, '0') };
		} };
		try { console.log((await new BindingStore(root, url, JSON.parse(scope), 'synthetic', client).bind('native')).incarnation); }
		catch (error) { console.log(error.message); }
	`;
	const child = Bun.spawn([process.execPath, "-e", script, directory, endpoint, JSON.stringify(scope)], {
		cwd: import.meta.dir, stdin: "ignore", stdout: "pipe", stderr: "ignore",
	});
	try {
		const output = await new Response(child.stdout).text();
		expect(await child.exited).toBe(0);
		return output.trim();
	} finally {
		if (child.exitCode === null) child.kill();
	}
}

test("one registration for parallel readers; release rotates once without changing logical identity", async () => {
	const broker = new Broker();
	const first = store(broker), sibling = store(broker);
	const [a, b] = await Promise.all([first.bind(native), first.bind(native)]);
	expect(b).toBe(a);
	expect(a).toEqual({ scope, session_id: "logical", incarnation: 1 });
	expect(broker.calls).toEqual([{ name: "mayhem_ops", action: "sessions.register", args: {
		host_kind: "omp", introduction: intro,
		capabilities: ["conversation.ask", "explicit_inbox", "messages.receipt.context_enqueued"],
	}, context: { scope } }]);
	expect((await stat(await savedFile())).mode & 0o777).toBe(0o600);
	await first.release(native);
	const [c, d] = await Promise.all([sibling.bind(native), sibling.bind(native)]);
	expect(c).toEqual({ ...a, incarnation: 2 });
	expect(d).toBe(c);
	expect(broker.calls[1]?.args).toMatchObject({ resume_session_id: "logical", resume_secret: proof(1) });
	expect(broker.calls[1]?.args).not.toHaveProperty("introduction");
	expect(broker.calls.length).toBe(2);
	expect(JSON.parse(await readFile(await savedFile(), "utf8")).resume_secret).toBe(proof(2));
	await sibling.release(native);
});

test.each(["pi", "omp"] as const)("%s omits blank introductions and preserves configured values only on initial registration", async kind => {
	for (const [index, value] of [undefined, "", " \t\n", "  configured  "].entries()) {
		const broker = new Broker();
		const first = new BindingStore(directory, endpoint, scope, value, broker, kind);
		const native = `intro-${index}` as NativeSessionId;
		await first.bind(native);
		if (value?.trim()) expect(broker.calls[0]?.args.introduction).toBe(value);
		else expect(broker.calls[0]?.args).not.toHaveProperty("introduction");
		await first.release(native);
		const resumed = new BindingStore(directory, endpoint, scope, "changed", broker, kind);
		await resumed.bind(native);
		expect(broker.calls[1]?.args).toMatchObject({ resume_session_id: "logical", resume_secret: proof(1) });
		expect(broker.calls[1]?.args).not.toHaveProperty("introduction");
		await resumed.release(native);
	}
});

test("a second extension factory cannot start or release the live owner's receiver", async () => {
	const broker = new Broker(), owner = store(broker), contender = store(broker);
	const attempt = owner.bind(native);
	await expect(contender.bind(native)).rejects.toThrow("binding_owned_elsewhere");
	const bound = await attempt;
	await contender.release(native);
	await expect(contender.bind(native)).rejects.toThrow("binding_owned_elsewhere");
	expect(await owner.bind(native)).toBe(bound);
	expect(broker.calls.length).toBe(1);
	await owner.release(native);
	const resumed = await contender.bind(native);
	expect(resumed).toEqual({ ...bound, incarnation: 2 });
	// A late release by the previous factory must not release the new lease either.
	await owner.release(native);
	await expect(owner.bind(native)).rejects.toThrow("binding_owned_elsewhere");
	await contender.release(native);
});

test.each(["pi", "omp"] as const)("%s registers the configured machine only on the first binding", async kind => {
	const broker = new Broker();
	const first = new BindingStore(directory, endpoint, scope, intro, broker, kind, " studio ");
	await first.bind(native);
	await first.release(native);
	const next = new BindingStore(directory, endpoint, scope, intro, broker, kind, "renamed");
	expect((await next.bind(native)).incarnation).toBe(2);
	expect(broker.calls[0]?.args.machine_name).toBe("studio");
	expect(broker.calls[1]?.args).not.toHaveProperty("machine_name");
	await next.release(native);
});

test.each(["pi", "omp"] as const)("%s registers authoritative cwd on new and resume", async kind => {
	const broker = new Broker();
	const first = new BindingStore(directory, endpoint, scope, intro, broker, kind);
	await first.bind(native, "/project with spaces");
	await first.release(native);
	const next = new BindingStore(directory, endpoint, scope, intro, broker, kind);
	await next.bind(native, "/another path");
	expect(broker.calls.map(call => call.args.cwd)).toEqual(["/project with spaces", "/another path"]);
	await next.release(native);
});

test("a competing process cannot register during initial registration or fence a confirmed live owner", async () => {
	const started = Promise.withResolvers<void>(), reply = Promise.withResolvers<Obj>();
	const broker = new Broker(() => { started.resolve(); return reply.promise; });
	const owner = store(broker);
	const binding = owner.bind(native);
	await started.promise;
	try {
		expect(await childBind()).toBe("registration_outcome_uncertain");
	} finally {
		reply.resolve({ session_id: "logical", incarnation: 1, resume_secret: proof(1) });
	}
	await binding;
	expect(await childBind()).toBe("binding_owned_elsewhere");
	await owner.release(native);
	expect(await childBind()).toBe("2");
	// The child exited without release. Its confirmed proof is recoverable, but only by resuming.
	const restart = new Broker(args => {
		expect(args.resume_secret).toBe(proof(2));
		return { session_id: "logical", incarnation: 3, resume_secret: proof(3) };
	});
	const recovered = store(restart);
	expect((await recovered.bind(native)).incarnation).toBe(3);
	await recovered.release(native);
});

test("a competing process cannot spend the old proof while a resume is pending", async () => {
	const started = Promise.withResolvers<void>(), reply = Promise.withResolvers<Obj>();
	const broker = new Broker((_, n) => {
		if (n === 1) return { session_id: "logical", incarnation: 1, resume_secret: proof(1) };
		started.resolve();
		return reply.promise;
	});
	const owner = store(broker);
	await owner.bind(native);
	await owner.release(native);
	const pending = owner.bind(native);
	await started.promise;
	try {
		expect(await childBind()).toBe("resume_outcome_uncertain");
	} finally {
		reply.resolve({ session_id: "logical", incarnation: 2, resume_secret: proof(2) });
	}
	expect((await pending).incarnation).toBe(2);
	await owner.release(native);
});

test("lost initial reply remains uncertain in a fresh process; a pre-dispatch error is retryable", async () => {
	const broker = new Broker((_, n) => {
		if (n === 1) throw new McpError("invalid_bearer_file");
		throw new Error("synthetic-private-diagnostic");
	});
	const owner = store(broker);
	await expect(owner.bind(native)).rejects.toThrow("invalid_bearer_file");
	await expect(owner.bind(native)).rejects.toThrow("registration_outcome_uncertain");
	await owner.release(native);
	expect(await childBind()).toBe("registration_outcome_uncertain");
	await expect(store(broker).bind(native)).rejects.toThrow("registration_outcome_uncertain");
	expect(broker.calls.length).toBe(2);
});

test.each(["lost", "wrong-id", "old-generation", "old-proof", "bad-proof"])(
	"resume %s preserves the previous proof and never silently replaces identity", async fault => {
		const broker = new Broker((_, n) => {
			if (n > 1 && fault === "lost") throw new McpError("mcp_response_unavailable", true);
			return { session_id: n > 1 && fault === "wrong-id" ? "stranger" : "logical",
				incarnation: fault === "old-generation" ? 1 : n,
				resume_secret: n > 1 && fault === "bad-proof" ? "invalid" : proof(fault === "old-proof" ? 1 : n) };
		});
		const owner = store(broker);
		await owner.bind(native);
		await owner.release(native);
		const saved = await savedFile(), bytes = await readFile(saved);
		await expect(owner.bind(native)).rejects.toThrow("resume_outcome_uncertain");
		expect(await readFile(saved)).toEqual(bytes);
		expect(await childBind()).toBe("resume_outcome_uncertain");
		expect(broker.calls.length).toBe(2);
	},
);

test("invalid mode or corrupt credentials block calls rather than triggering a new binding", async () => {
	const broker = new Broker(), owner = store(broker);
	await owner.bind(native);
	await owner.release(native);
	const path = await savedFile();
	await chmod(path, 0o644);
	await expect(owner.bind(native)).rejects.toThrow("invalid_binding_state");
	await chmod(path, 0o600);
	await writeFile(path, '{"resume_secret":"broken"}');
	await expect(owner.bind(native)).rejects.toThrow("invalid_binding_state");
	expect(broker.calls.length).toBe(1);
});

test("endpoint, workspace, profile, host and native ID separate proof files", async () => {
	const broker = new Broker((_, n) => ({ session_id: `logical-${n}`, incarnation: 1, resume_secret: proof(n) }));
	for (const [owner, id] of [
		[store(broker), "native"],
		[store(broker), "another"],
		[store(broker, "http://127.0.0.1:3001/mcp"), "native"],
		[store(broker, endpoint, { ...scope, workspace: "other" }), "native"],
		[store(broker, endpoint, { ...scope, profile: "other" }), "native"],
		[new BindingStore(directory, endpoint, scope, intro, broker, "pi"), "native"],
	] as const) {
		await owner.bind(id as NativeSessionId);
		await owner.release(id as NativeSessionId);
	}
	expect(broker.calls.every(call => !("resume_secret" in call.args))).toBe(true);
	expect(broker.calls.map(call => call.args.host_kind)).toEqual(["omp", "omp", "omp", "omp", "omp", "pi"]);
	expect((await readdir(directory)).length).toBe(6);
});
