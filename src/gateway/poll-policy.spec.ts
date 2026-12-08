import { expect, test } from "bun:test";
import { McpError } from "../connector/mcp/errors";
import { inboxActivation, pollPolicy, pollSettings, requestedInboxWait } from "./poll-policy";

test.each(["MAYHEM_PI", "MAYHEM_OMP"])("%s defaults to receiving and starting turns, with independent opt-outs", prefix => {
	const other = prefix === "MAYHEM_PI" ? "MAYHEM_OMP" : "MAYHEM_PI";
	expect(inboxActivation({}, prefix)).toEqual({ autoPoll: true, startTurn: true });
	expect(inboxActivation({ [`${other}_AUTO_POLL`]: "0", [`${other}_START_TURN`]: "0" }, prefix))
		.toEqual({ autoPoll: true, startTurn: true });
	expect(inboxActivation({ [`${prefix}_AUTO_POLL`]: "0" }, prefix)).toEqual({ autoPoll: false, startTurn: true });
	expect(inboxActivation({ [`${prefix}_START_TURN`]: "0" }, prefix)).toEqual({ autoPoll: true, startTurn: false });
});

const adaptive = pollSettings({ P_POLL_MODE: "adaptive", P_POLL_JITTER_PERCENT: "0" }, "P");

test("only explicit single-Core local HTTP with a strictly larger proxy budget qualifies for capability discovery", () => {
	const env = { P_SINGLE_CORE: "1", P_POLL_WAIT_MS: "2500", P_PROXY_IDLE_MS: "4501" };
	const url = "http://127.0.0.1/mcp";
	expect(requestedInboxWait(env, "P", url, "long")).toBe(2500);
	for (const variant of [{ P_SINGLE_CORE: "0" }, { P_PROXY_IDLE_MS: undefined }, { P_PROXY_IDLE_MS: "4500" }]) {
		expect(requestedInboxWait({ ...env, ...variant }, "P", url, "long")).toBeUndefined();
	}
	expect(requestedInboxWait(env, "P", "https://example.invalid/mcp", "long")).toBeUndefined();
	expect(requestedInboxWait(env, "P", url, "adaptive")).toBeUndefined();
	expect(() => requestedInboxWait({ ...env, P_POLL_WAIT_MS: "30001" }, "P", url, "long")).toThrow();
});

test("idle and unavailable delay step independently; new progress and a normal reply clear the right counter", () => {
	const policy = pollPolicy(adaptive);
	const fail = () => policy.failure(new McpError("mcp_response_unavailable"));
	const empty = () => policy.success(false);
	expect([empty(), empty(), empty(), empty(), empty()]).toEqual([1000, 2000, 4000, 8000, 8000]);
	expect(Array.from({ length: 8 }, fail)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
	expect(empty()).toBe(8000);
	expect(fail()).toBe(1000);
	expect(policy.success(true)).toBe(1000);
	expect(empty()).toBe(1000);
	expect(policy.failure(Error("cursor_expired"))).toBe(0);
	policy.success(true, false); // recovered head points to the same expired continuation
	expect(policy.failure(Error("cursor_expired"))).toBeNull();
	for (const code of ["forbidden", "mcp_forbidden", "stale_incarnation", "invalid_bearer_file"]) {
		expect(policy.failure(Error(code))).toBeNull();
	}
});

test("settings retain fixed and explicit intervals; both jitter endpoints stay within the selected range", () => {
	for (const value of ["-1", "51", "", "1e1", "NaN"]) {
		expect(() => pollSettings({ P_POLL_JITTER_PERCENT: value }, "P")).toThrow();
	}
	for (const value of ["", "0", "49", "300001", "1.5"]) expect(() => pollSettings({ P_POLL_MS: value }, "P")).toThrow();
	expect(() => pollSettings({ P_POLL_MODE: "unknown" }, "P")).toThrow();
	const fixed = pollPolicy(pollSettings({ P_POLL_MS: "12000" }, "P"));
	expect([fixed.initialDelay(), fixed.success(false), fixed.success(false), fixed.failure(Error())]).toEqual([0,12000,12000,12000]);
	for (const [random, expected] of [[0, 8000], [1, 6400]]) {
		const policy = pollPolicy(pollSettings({ P_POLL_MODE: "adaptive" }, "P"), () => random);
		expect(policy.initialDelay()).toBe(random * 1000);
		for (let i = 0; i < 3; i++) policy.success(false);
		expect(policy.success(false)).toBe(expected);
	}
});

test("a manual success cannot bring the next automatic retry before the server's floor", () => {
	let now = 25;
	const policy = pollPolicy({ ...adaptive, jitter: 0.2 }, () => 1, undefined, () => now);
	expect(policy.failure(new McpError("mcp_unavailable", false, 9000, 429))).toBe(9200);
	now += 100;
	expect(policy.success(true)).toBe(9100);
	expect(policy.failure(new McpError("mcp_unavailable", false, 2**31, 503))).toBeNull();
});
