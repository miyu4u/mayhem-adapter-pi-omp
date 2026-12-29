import { maxWaitMs, requestTimeoutMs } from "../config";
import { McpError } from "../connector/mcp/errors";

export interface InboxPollPolicy {
	readonly waitMs?: number;
	initialDelay(): number;
	success(progress: boolean, cursorSettled?: boolean): number;
	failure(error: unknown): number | null;
}

export type PollSettings = {
	mode: "fixed" | "adaptive" | "long";
	interval: number;
	jitter: number;
};

/** Only the local HTTP path is eligible. A missing topology or idle budget fails closed. */
export function requestedInboxWait(env: NodeJS.ProcessEnv, prefix: string, endpoint: string, mode: PollSettings["mode"]) {
	if (mode !== "long" || env[`${prefix}_SINGLE_CORE`] !== "1") return undefined;
	const url = new URL(endpoint);
	if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)) return undefined;
	const wait = Number(env[`${prefix}_POLL_WAIT_MS`] ?? maxWaitMs);
	const proxyIdle = Number(env[`${prefix}_PROXY_IDLE_MS`]);
	if (!Number.isSafeInteger(wait) || wait < 1 || wait > maxWaitMs) {
		throw new Error(`invalid ${prefix}_POLL_WAIT_MS`);
	}
	return Number.isSafeInteger(proxyIdle) && wait + requestTimeoutMs < proxyIdle ? wait : undefined;
}

export function inboxActivation(env: NodeJS.ProcessEnv, prefix: string) {
	return {
		autoPoll: (env[`${prefix}_AUTO_POLL`] ?? "1") === "1",
		startTurn: (env[`${prefix}_START_TURN`] ?? "1") === "1",
	};
}

export function pollSettings(env: NodeJS.ProcessEnv, prefix: string): PollSettings {
	const mode = env[`${prefix}_POLL_MODE`] ?? "fixed";
	if (mode !== "fixed" && mode !== "adaptive" && mode !== "long") throw new Error(`invalid ${prefix}_POLL_MODE`);
	const interval = Number(env[`${prefix}_POLL_MS`] ?? "1000");
	if (!Number.isSafeInteger(interval) || interval < 50 || interval > 300_000) throw new Error(`invalid ${prefix}_POLL_MS`);
	const percent = env[`${prefix}_POLL_JITTER_PERCENT`] ?? "20";
	if (!/^\d+(?:\.\d+)?$/.test(percent) || Number(percent) > 50) throw new Error(`invalid ${prefix}_POLL_JITTER_PERCENT`);
	return { mode, interval, jitter: mode === "fixed" ? 0 : Number(percent) / 100 };
}

/** One instance per binding; the reader owns the only retry timer. */
export function pollPolicy(
	{ mode, interval, jitter }: PollSettings, random = Math.random, waitMs?: number, now = Date.now,
): InboxPollPolicy {
	let idle = interval, failed = interval, resync = false;
	let notBefore = 0;
	const spread = (delay: number) => jitter === 0 ? delay : delay - Math.floor(random() * jitter * delay);
	return {
		waitMs,
		initialDelay: () => jitter === 0 ? 0 : Math.round(random() * interval),
		success(progress, cursorSettled = false) {
			if (cursorSettled) resync = false;
			failed = interval;
			if (progress) idle = interval;
			const delay = idle;
			if (!progress && mode !== "fixed") idle = Math.min(idle * 2, Math.max(interval, 8000));
			return Math.max(spread(delay), notBefore - now());
		},
		failure(error) {
			const code = error instanceof Error ? error.message : "";
			if (code === "cursor_expired") {
				if (resync) return null;
				resync = true;
				return 0;
			}
			if (["forbidden", "mcp_forbidden", "invalid_bearer_file", "stale_incarnation", "mcp_cancelled"].includes(code)) {
				return null;
			}
			const delay = failed;
			if (mode !== "fixed") failed = Math.min(failed * 2, Math.max(interval, 60_000));
			const floor = error instanceof McpError ? error.retryAfterMs : undefined;
			if (floor === undefined) return spread(delay);
			// Never subtract jitter from the server's minimum. Avoid timer overflow
			// (Node/Bun would otherwise turn an excessive delay into a 1ms retry).
			const retry = Math.max(floor, delay) + (jitter ? Math.floor(random() * jitter * delay) : 0);
			notBefore = now() + retry;
			return retry <= 2_147_483_647 ? retry : null;
		},
	};
}
