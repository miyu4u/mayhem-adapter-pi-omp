import { getOmpOwners, heartbeatIntervalMs, recoveryBackoffMs, type OmpOwner } from "../config";
import type { HostAgentId, MayhemSessionId, NativeSessionId, ToolCallId } from "../types";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BindingStore } from "./binding-store";
import {
	conversation,
	publicError,
	recoverOutbound,
	validAction,
	type Args,
	type Call,
	type Context,
} from "./conversation";
import { Inbox } from "./inbox";
import { createMayhemAdapter, InboxItemTooLarge, McpError } from "../connector";
import { inboxActivation, pollPolicy, pollSettings, requestedInboxWait } from "./poll-policy";
import type {
	CommandBinding,
	Gateway,
	GatewayContext,
	GatewayPorts,
	GatewayResult,
	HostKind,
	OperationsInput,
} from "./interface";
import { inboxRequestIds } from "./result-page";
import { collectRequestHistory, RequestHistory } from "./request-history";
import { TopicReader, topicInput } from "./topics";
import { physicalCwd } from "./cwd";

interface Live {
	binding: Context;
	inbox: Inbox;
	history: RequestHistory;
	topics: TopicReader;
	call: Call;
	check(): void;
}

interface Owner {
	id: NativeSessionId;
	abort: AbortController;
	ready: Promise<Live>;
	recovering: boolean;
	recovery: boolean;
	stop?: () => void;
}

export function createGateway<C extends GatewayContext>(
	kind: HostKind,
	ports: GatewayPorts<C>,
): Gateway<C> | undefined {
	const env = process.env;
	const configuredEndpoint = env.MAYHEM_MCP_URL;
	const tokenFile = env.MAYHEM_BEARER_TOKEN_FILE;
	const introduction = env.MAYHEM_INTRODUCTION;
	const workspace = env.MAYHEM_WORKSPACE;
	const profile = env.MAYHEM_PROFILE;
	if (!configuredEndpoint || !tokenFile || !workspace || !profile) {
		return;
	}
	const endpoint = configuredEndpoint;

	const root = join(env.PI_CODING_AGENT_DIR || join(homedir(), `.${kind}`, "agent"), "mayhem");
	const prefix = `MAYHEM_${kind.toUpperCase()}`;
	const { autoPoll, startTurn } = inboxActivation(env, prefix);
	const polling = pollSettings(env, prefix);
	const adapter = createMayhemAdapter(endpoint, tokenFile);
	const requestedWait = requestedInboxWait(env, prefix, endpoint, polling.mode);
	const bindings = new BindingStore(
		root,
		endpoint,
		{ workspace, profile },
		introduction,
		adapter,
		kind,
		env.MAYHEM_MACHINE_NAME,
	);
	const ompOwners = getOmpOwners();
	const ownershipScope = [root, new URL(endpoint).href, workspace, profile];
	let selectedId: NativeSessionId | undefined;
	let selection = 0;
	let reconnecting: { selection: number; done: Promise<void> } | undefined;
	let active: Owner | undefined;
	let releasing: Promise<void> = Promise.resolve();
	let ownerKey: string | undefined;
	let runnerManager: C["sessionManager"] | undefined;
	let retired = false;
	const runtimeOwner: OmpOwner = { retire: () => shutdown() };

	// OMP rebinds the extension factory per native session. Its runner keeps one manager
	// through /new and /resume; an event on behalf of another agent is not that owner.
	function ownsContext(ctx: C) {
		return !runnerManager || (runnerManager === ctx.sessionManager && runtimeOwner.agentId === ctx.agent?.id);
	}

	function unclaim() {
		if (ownerKey !== undefined && ompOwners.get(ownerKey) === runtimeOwner) {
			ompOwners.delete(ownerKey);
		}
		ownerKey = undefined;
	}

	function shutdown(ctx?: C) {
		if (ctx && !ownsContext(ctx)) {
			return releasing;
		}
		if (kind === "omp") {
			retired = true;
		}
		unclaim();
		selectedId = undefined;
		selection++;
		return detach();
	}

	function detach() {
		const old = active;
		if (old) {
			active = undefined;
			old.abort.abort();
			old.stop?.();
			// Even a cancelled registration may have durably acquired a new incarnation.
			releasing = old.ready.catch(() => undefined).then(() => bindings.release(old.id));
		}
		return releasing;
	}

	function selected(ctx: C) {
		const id = ctx.sessionManager.getSessionId() as NativeSessionId;
		// Only a native lifecycle event may select a session. A late tool cannot reselect it.
		if (retired || !id || selectedId !== id || !ownsContext(ctx)) {
			throw new Error("mayhem_inactive");
		}
		return id;
	}

	function acquire(ctx: C, forReconnect = false, expired?: Context) {
		const id = selected(ctx);
		if (!forReconnect && reconnecting?.selection === selection) {
			throw new Error("mayhem_inactive");
		}
		if (active) {
			return active;
		}
		const manager = ctx.sessionManager;
		const abort = new AbortController();
		const check = () => {
			abort.signal.throwIfAborted();
			if (manager.getSessionId() !== id) {
				throw new Error("mayhem_inactive");
			}
		};
		const owner: Owner = {
			id,
			abort,
			recovering: expired !== undefined,
			recovery: expired !== undefined,
			ready: releasing.then(async () => {
				check();
				const cwd = physicalCwd(ctx.cwd);
				const binding = expired
					? await resumeBinding(id, expired, cwd, abort.signal)
					: await bindings.bind(id, cwd);
				check();
				const call: Call = async (name, action, args, context, signal = abort.signal, beforeSend) => {
					check();
					try {
						return await adapter.call(name, action, args, context, signal, undefined, beforeSend);
					} catch (error) {
						if (active === owner && owner.stop && !abort.signal.aborted && context === binding) {
							const code = publicError(error);
							if (code === "stale_incarnation") {
								abort.abort(new Error(code));
								owner.stop();
							} else if (
								code === "inactive_session" ||
								(name === "mayhem_ops" && action === "sessions.heartbeat" && code === "not_found")
							) {
								recover(ctx, owner, binding);
							}
						}
						throw error;
					}
				};
				const history = new RequestHistory(root, endpoint, binding);
				const branch = ports.branch(ctx, binding.session_id as MayhemSessionId, root, {
					endpoint: new URL(endpoint).href,
					workspace: binding.scope.workspace,
					profile: binding.scope.profile,
				});
				const inbox = new Inbox(async (name, action, args, signal, beforeSend) => {
					const inboxSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
					const page = await call(name, action, args, binding, inboxSignal, beforeSend);
					if (action === "inbox") {
						check();
						try {
							await history.remember(inboxRequestIds(page));
						} catch {
							// The local history index is not part of delivery.
						}
					}
					return page;
				}, branch);
				if (!forReconnect && binding.incarnation > 1) {
					const recovered = await recoverOutbound(call, root, endpoint, binding, abort.signal, () => {
						console.warn("Mayhem: outbound_journal_unavailable");
					});
					await history.remember(recovered);
					check();
				}
				let pending = false;
				const stopHeartbeat = ports.heartbeat(
					ctx,
					async () => {
						if (pending || abort.signal.aborted) {
							return;
						}
						pending = true;
						try {
							await call("mayhem_ops", "sessions.heartbeat", {}, binding);
						} catch {
							// The bound call handles expiry and stale ownership; transient failures wait for the next tick.
						} finally {
							pending = false;
						}
					},
					heartbeatIntervalMs,
				);
				owner.stop = () => {
					inbox.stop();
					stopHeartbeat();
				};
				inbox.observeToolResults();
				if (autoPoll) {
					const fallback = pollPolicy(polling);
					if (requestedWait) {
						// An unavailable probe honors Retry-After before the first ordinary read.
						void adapter.supportsInboxWait(abort.signal).then(
							supported => {
								if (!abort.signal.aborted) {
									const policy = supported
										? pollPolicy(polling, Math.random, requestedWait)
										: fallback;
									inbox.start(polling.interval, startTurn, policy);
								}
							},
							error => {
								const delay = fallback.failure(error);
								if (!abort.signal.aborted && delay !== null) {
									inbox.start(polling.interval, startTurn, {
										...fallback,
										initialDelay: () => delay,
									});
								}
							},
						);
					} else {
						inbox.start(polling.interval, startTurn, fallback);
					}
				}
				return { binding, inbox, history, topics: new TopicReader(call, binding), call, check };
			}),
		};
		active = owner;
		return owner;
	}

	async function resumeBinding(id: NativeSessionId, expected: Context, cwd: string | undefined, signal: AbortSignal) {
		let backoff: number = recoveryBackoffMs.initial;
		while (!signal.aborted) {
			adapter.resetSession();
			try {
				return await bindings.resume(id, expected, cwd, signal);
			} catch (error) {
				if (
					!(error instanceof McpError) ||
					error.outcomeUnknown ||
					!["mcp_response_unavailable", "mcp_session_expired", "mcp_unavailable"].includes(error.message)
				) {
					throw error;
				}
				await delay(
					Math.min(recoveryBackoffMs.maximum, Math.max(backoff, error.retryAfterMs ?? 0)),
					undefined,
					{ signal },
				);
				backoff = Math.min(recoveryBackoffMs.maximum, backoff * 2);
			}
		}
		throw new Error("mayhem_inactive");
	}

	function recover(ctx: C, expired: Owner, binding: Context) {
		if (
			active !== expired ||
			reconnecting?.selection === selection ||
			retired ||
			ctx.sessionManager.getSessionId() !== expired.id
		) {
			return;
		}
		expired.abort.abort();
		expired.stop?.();
		active = undefined;
		const owner = acquire(ctx, false, binding);
		void owner.ready
			.catch(error => {
				if (!owner.abort.signal.aborted) {
					console.warn("Mayhem: automatic resume:", publicError(error), "(use /mayhem reconnect)");
				}
			})
			.finally(() => {
				owner.recovering = false;
			});
	}

	async function ready(owner: Owner) {
		try {
			return await owner.ready;
		} catch (error) {
			// Retry only on a subsequent call for the still-selected native session.
			if (active === owner && !owner.recovery) {
				await detach();
			}
			throw error;
		}
	}

	async function begin(ctx: C) {
		if (retired || !ownsContext(ctx)) {
			return;
		}
		const id = ctx.sessionManager.getSessionId() as NativeSessionId;
		if (selectedId !== id) {
			const key = kind === "omp" && id ? JSON.stringify([...ownershipScope, id]) : undefined;
			const previous = key === undefined ? undefined : ompOwners.get(key);
			if (previous && previous.agentId !== ctx.agent?.id) {
				return;
			}
			detach();
			unclaim();
			selectedId = id;
			selection++;
			if (key !== undefined) {
				runnerManager = ctx.sessionManager;
				runtimeOwner.agentId = ctx.agent?.id as HostAgentId | undefined;
				ompOwners.set(key, runtimeOwner);
				ownerKey = key;
				if (previous && previous !== runtimeOwner) {
					// Extension modules can be reloaded without shutting down the old runner.
					// Stop its reader before reopening the same logical session.
					releasing = Promise.all([releasing, previous.retire()]).then(() => undefined);
				}
			}
		}
		try {
			await ready(acquire(ctx));
		} catch {
			// Explicit tools can retry; startup is not a model-facing failure.
		}
	}

	async function reconnect(ctx: C): Promise<void> {
		const id = selected(ctx);
		if (reconnecting?.selection === selection) {
			return reconnecting.done;
		}
		if (active?.recovering) {
			await ready(active);
			return;
		}
		const generation = selection;
		const done = Promise.resolve().then(async () => {
			if (selection !== generation || selected(ctx) !== id) {
				throw new Error("mayhem_inactive");
			}
			await detach();
			if (selection !== generation || selected(ctx) !== id) {
				throw new Error("mayhem_inactive");
			}
			adapter.resetSession();
			const owner = acquire(ctx, true);
			const live = await ready(owner);
			if (active !== owner || selected(ctx) !== id) {
				throw new Error("mayhem_inactive");
			}
			live.check();
		});
		reconnecting = { selection: generation, done };
		try {
			await done;
		} finally {
			if (reconnecting?.done === done) {
				reconnecting = undefined;
			}
		}
	}

	async function openCommand(ctx: C): Promise<CommandBinding> {
		const owner = acquire(ctx);
		const live = await ready(owner);
		const check = () => {
			if (
				active !== owner ||
				owner.abort.signal.aborted ||
				selected(ctx) !== owner.id ||
				reconnecting?.selection === selection
			) {
				throw new Error("mayhem_inactive");
			}
			live.check();
		};
		async function bound<T>(run: () => Promise<T>): Promise<T> {
			check();
			try {
				return await run();
			} finally {
				check();
			}
		}
		check();
		return {
			check,
			conversation: (id, action, args) =>
				bound(() =>
					conversation(live.call, root, endpoint, live.binding, id, action, args, owner.abort.signal),
				),
			history: () =>
				bound(() =>
					collectRequestHistory({
						check,
						// Inspect retained deliveries without consuming them or admitting them to the host.
						readInbox: args => bound(() => live.call("mayhem_ops", "messages.read", args, live.binding)),
						knownRequests: () => bound(() => live.history.ids()),
						rememberRequests: ids => bound(() => live.history.remember(ids)),
						status: requestId =>
							bound(() =>
								conversation(
									live.call,
									root,
									endpoint,
									live.binding,
									"",
									"status",
									{ request_id: requestId },
									owner.abort.signal,
								),
							),
					}),
				),
		};
	}

	async function execute<R>(
		ctx: C,
		signal: AbortSignal | undefined,
		run: (live: Live, signal: AbortSignal) => Promise<Args>,
		present: (result: GatewayResult) => R,
		observe?: (live: Live, result: Args) => void,
	): Promise<R> {
		try {
			signal?.throwIfAborted();
			const owner = acquire(ctx);
			const live = await ready(owner);
			const combined = signal ? AbortSignal.any([signal, owner.abort.signal]) : owner.abort.signal;
			combined.throwIfAborted();
			live.check();
			const result = await run(live, combined);
			combined.throwIfAborted();
			live.check();
			const output = present({ ok: true, details: result });
			observe?.(live, result);
			return output;
		} catch (error) {
			if (error instanceof InboxItemTooLarge) {
				const details = { error: error.message, ...error.item };
				return present({ ok: false, details });
			}
			// Never expose private tokens, MCP response bodies or native resume proofs.
			throw new Error(publicError(error));
		}
	}

	return {
		begin,
		shutdown,
		reconnect,
		openCommand,
		async conversation(toolCallId: ToolCallId, input: unknown, signal: AbortSignal | undefined, ctx: C) {
			if (!validAction(input)) {
				throw new Error("invalid_input");
			}
			return execute(
				ctx,
				signal,
				async (live, combined) => {
					let result: Args;
					if (input.action === "inbox") {
						result = await live.inbox.poll(
							input.args.cursor as string | undefined,
							false,
							toolCallId,
							combined,
						);
					} else {
						const args =
							input.action === "list-cwd" && input.args.cwd === undefined && ctx.cwd
								? { ...input.args, cwd: physicalCwd(ctx.cwd) }
								: input.args;
						result = await conversation(
							live.call,
							root,
							endpoint,
							live.binding,
							toolCallId,
							input.action,
							args,
							combined,
						);
					}
					if (["ask", "reply", "status"].includes(input.action) && typeof result.request_id === "string") {
						await live.history.remember([result.request_id]);
					}
					return result;
				},
				result => result,
			);
		},
		operations(input: OperationsInput, signal: AbortSignal | undefined, ctx: C) {
			return execute(
				ctx,
				signal,
				(live, combined) => live.call("mayhem_ops", input.action, input.args, live.binding, combined),
				result => result,
			);
		},
		topics<R>(input: unknown, signal: AbortSignal | undefined, ctx: C, present: (result: GatewayResult) => R) {
			if (!topicInput(input)) {
				throw new Error("invalid_input");
			}
			return execute(
				ctx,
				signal,
				(live, combined) => live.topics.execute(input, combined),
				present,
				(live, result) => live.topics.observe(input, result),
			);
		},
	};
}
