import type { NativeSessionId } from "../types";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { McpError, type MayhemAdapter } from "../connector";

type Scope = { workspace: string; profile: string };
type Binding = { scope: Scope; session_id: string; incarnation: number };
type Credential = {
	key: string; owner: number | null; session_id: string; incarnation: number; resume_secret: string;
};

class BindingError extends Error {}

// Serialize filesystem transitions across factories, but do not share receiver ownership.
const pending = new Map<string, Promise<unknown>>();

function serialized<T>(path: string, run: () => Promise<T>): Promise<T> {
	const previous = pending.get(path);
	const next = previous ? previous.then(run, run) : run();
	pending.set(path, next);
	return next.catch((error: unknown) => {
		if (error instanceof BindingError || error instanceof McpError) throw error;
		throw new BindingError("mayhem_binding_unavailable");
	}).finally(() => {
		if (pending.get(path) === next) pending.delete(path);
	});
}

function fsError(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function validId(id: unknown): id is string {
	return typeof id === "string" && id.length > 0 && id.length <= 256 && !/[^!-~]/.test(id);
}

function validProof(proof: unknown): proof is string {
	return typeof proof === "string" && proof.length === 64 && !/[^a-f0-9]/.test(proof);
}

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function liveOwner(pid: number | null): boolean {
	if (pid === null) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// An inaccessible or reused PID is not evidence that it is safe to fence the owner.
		return !fsError(error, "ESRCH");
	}
}

async function readCredential(path: string, key: string): Promise<Credential | undefined> {
	let file;
	try {
		file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (fsError(error, "ENOENT")) return;
		throw error;
	}
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600 ||
			stat.size < 1 || stat.size > 4096) throw new BindingError("invalid_binding_state");
		const bytes = Buffer.alloc(stat.size + 1);
		const { bytesRead } = await file.read(bytes);
		if (bytesRead !== stat.size) throw new BindingError("invalid_binding_state");
		const saved: unknown = JSON.parse(bytes.toString("utf8", 0, bytesRead));
		if (!saved || typeof saved !== "object" || !("key" in saved) || saved.key !== key ||
			!("owner" in saved) || (saved.owner !== null && !positive(saved.owner)) ||
			!("session_id" in saved) || !validId(saved.session_id) ||
			!("incarnation" in saved) || !positive(saved.incarnation) ||
			!("resume_secret" in saved) || !validProof(saved.resume_secret)) {
			throw new BindingError("invalid_binding_state");
		}
		return { key, owner: saved.owner, session_id: saved.session_id, incarnation: saved.incarnation,
			resume_secret: saved.resume_secret };
	} finally {
		await file.close();
	}
}

async function syncDirectory(directory: string) {
	const fd = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		await fd.sync();
	} finally {
		await fd.close();
	}
}

async function save(directory: string, path: string, value: Credential) {
	const temp = join(directory, `.${randomUUID()}.tmp`);
	const file = await open(temp, "wx", 0o600);
	try {
		try {
			await file.writeFile(JSON.stringify(value));
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(temp, path);
		await syncDirectory(directory);
	} finally {
		await unlink(temp).catch((error: unknown) => { if (!fsError(error, "ENOENT")) throw error; });
	}
}

export class BindingStore {
	readonly #root: string;
	readonly #endpoint: string;
	readonly #scope: Scope;
	readonly #introduction: string | undefined;
	readonly #adapter: Pick<MayhemAdapter, "call">;
	readonly #hostKind: "omp" | "pi";
	readonly #machineName?: string;
	readonly #active = new Map<string, Binding>();

	constructor(privateRoot: string, endpoint: string, scope: Scope, introduction: string | undefined, adapter: Pick<MayhemAdapter, "call">, hostKind: "omp" | "pi" = "omp", machineName?: string) {
		this.#root = resolve(privateRoot);
		try {
			this.#endpoint = new URL(endpoint).href;
		} catch {
			throw new BindingError("invalid_mcp_configuration");
		}
		this.#scope = Object.freeze({ workspace: scope.workspace, profile: scope.profile });
		this.#introduction = introduction;
		this.#adapter = adapter;
		this.#hostKind = hostKind;
		this.#machineName = machineName?.trim();
	}

	async bind(nativeSessionId: NativeSessionId, cwd?: string): Promise<Binding> {
		return this.#register(nativeSessionId, cwd);
	}

	async resume(nativeSessionId: NativeSessionId, expected: Binding, cwd: string | undefined, signal: AbortSignal): Promise<Binding> {
		return this.#register(nativeSessionId, cwd, { expected, signal });
	}

	async #register(nativeSessionId: NativeSessionId, cwd?: string,
		recovery?: { expected: Binding; signal: AbortSignal }): Promise<Binding> {
		const { key, path } = this.#location(nativeSessionId);
		return serialized(path, async () => {
			const cached = this.#active.get(path);
			if (recovery) {
				recovery.signal.throwIfAborted();
				if (cached !== recovery.expected) throw new BindingError("binding_changed");
			} else if (cached) return cached;
			await mkdir(this.#root, { recursive: true, mode: 0o700 });
			const root = await lstat(this.#root);
			if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o7777) !== 0o700) {
				throw new BindingError("invalid_binding_directory");
			}
			const prior = await readCredential(path, key);
			if (recovery) {
				if (!prior || prior.owner !== process.pid || prior.session_id !== recovery.expected.session_id ||
					prior.incarnation !== recovery.expected.incarnation) throw new BindingError("binding_changed");
			} else if (prior && liveOwner(prior.owner)) throw new BindingError("binding_owned_elsewhere");
			// One durable claim per input generation. A crash/lost reply leaves the claim in place;
			// once a new proof is durable its higher generation is independent of the old claim.
			const claim = `${path}.${prior?.incarnation ?? 0}.claim`;
			const uncertain = prior ? "resume_outcome_uncertain" : "registration_outcome_uncertain";
			try {
				const file = await open(claim, "wx", 0o600);
				await file.close();
			} catch (error) {
				if (fsError(error, "EEXIST")) throw new BindingError(uncertain);
				throw error;
			}
			let removeClaim = true;
			try {
				await syncDirectory(this.#root);
				// Another writer may have completed the generation between our read and claim.
				const latest = await readCredential(path, key);
				if (latest?.incarnation !== prior?.incarnation || latest?.owner !== prior?.owner ||
					latest?.resume_secret !== prior?.resume_secret) throw new BindingError("binding_changed");
				recovery?.signal.throwIfAborted();
				removeClaim = false;
				const args = prior ? { resume_session_id: prior.session_id, resume_secret: prior.resume_secret } :
					{ ...(this.#introduction?.trim() && { introduction: this.#introduction }),
						...(this.#machineName && { machine_name: this.#machineName }) };
				let result: Record<string, unknown>;
				try {
					result = await this.#adapter.call("mayhem_ops", "sessions.register", {
						host_kind: this.#hostKind, capabilities: ["conversation.ask", "explicit_inbox", "messages.receipt.context_enqueued"], ...args,
						...(cwd !== undefined && { cwd }),
					}, { scope: this.#scope }, undefined, recovery?.signal);
				} catch (error) {
					if (error instanceof McpError && !error.outcomeUnknown) {
						removeClaim = true;
						throw error;
					}
					throw new BindingError(uncertain);
				}
				const { session_id, incarnation, resume_secret } = result;
				if (!validId(session_id) || !positive(incarnation) || !validProof(resume_secret) ||
					(prior && (session_id !== prior.session_id || incarnation <= prior.incarnation || resume_secret === prior.resume_secret))) {
					throw new BindingError(uncertain);
				}
				try {
					await save(this.#root, path, { key, owner: process.pid, session_id, incarnation, resume_secret });
				} catch {
					// Broker committed, but we cannot promise a durable replacement proof.
					throw new BindingError(uncertain);
				}
				removeClaim = true;
				const binding = Object.freeze({ scope: this.#scope, session_id, incarnation });
				this.#active.set(path, binding);
				return binding;
			} finally {
				if (removeClaim) await unlink(claim);
			}
		});
	}

	async release(nativeSessionId: NativeSessionId): Promise<void> {
		const { key, path } = this.#location(nativeSessionId);
		await serialized(path, async () => {
			const binding = this.#active.get(path);
			if (!binding) return;
			const credential = await readCredential(path, key);
			if (!credential || credential.owner !== process.pid || credential.session_id !== binding.session_id ||
				credential.incarnation !== binding.incarnation) {
				this.#active.delete(path);
				throw new BindingError("binding_changed");
			}
			this.#active.delete(path);
			await save(this.#root, path, { ...credential, owner: null });
		});
	}

	#location(nativeSessionId: NativeSessionId) {
		if (!nativeSessionId?.trim()) throw new BindingError("native_session_required");
		const key = createHash("sha256").update(JSON.stringify([
			this.#endpoint, this.#scope.workspace, this.#scope.profile, nativeSessionId,
			// Preserve the installed OMP key format without sharing its resume proof with Pi.
			...(this.#hostKind === "pi" ? ["pi"] : []),
		])).digest("hex");
		return { key, path: join(this.#root, `${key}.json`) };
	}
}
