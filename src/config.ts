import type { BranchHost } from "./gateway";
import type { OpenDurableJournal } from "./surface/pi-durable/journal";
import type { HostAgentId } from "./types";

// Tool metadata shared by Pi and OMP.
export const conversationTool = {
	name: "mayhem",
	label: "Mayhem",
	description:
		"With a recipient_session_id, use send for a one-way message or ask for a tracked request. To find a recipient, use list for this scope, list-cwd with empty args for this directory, or list-machine for a device. Read deliveries with inbox, answer with reply on the original request_id, and use status with that ID to read the request state and result.",
} as const;

export const operationsTool = {
	name: "mayhem_ops",
	label: "Mayhem operations",
	description: "Inspect delivery status for a message you sent, or update this session's introduction.",
} as const;

export const topicTool = {
	name: "mayhem_topics",
	label: "Mayhem topics",
	description:
		"Use the current session's topic grants. subscribe: topic, optional mode (durable/ephemeral), start (latest); publish: topic, payload_type, payload, optional ttl_ms and idempotency_key; read: subscription_id, optional cursor, limit, include_acked and wait_ms; ack: subscription_id, delivery_id, stage (delivered); unsubscribe: subscription_id.",
} as const;

export const operationsArgsDescription =
	"messages.status requires message_id; sessions.update_introduction requires introduction.";

export const mayhemCommand = {
	name: "mayhem",
	description: "Send a Mayhem message, browse peers by cwd or machine, view request history, or reconnect",
	usage: "Usage: /mayhem [send [recipient_session_id text]|list|list-cwd [cwd]|list-machine [machine_name]|history|reconnect]",
	send: "Send a message",
	history: "View request history",
	reconnect: "Reconnect",
	nextPage: "Next page",
	historyNotes: {
		index_unavailable: "Local request index unavailable.",
		inbox_unavailable: "Inbox history unavailable.",
		index_write_failed: "New request IDs could not be saved locally.",
	},
} as const;

export const ACTIONS = ["list", "list-cwd", "list-machine", "send", "ask", "inbox", "reply", "status"] as const;

export const conversationFields: Record<(typeof ACTIONS)[number], readonly string[]> = {
	list: ["cursor", "cwd", "machine_name"],
	"list-cwd": ["cursor", "cwd"],
	"list-machine": ["cursor", "machine_name"],
	inbox: ["cursor"],
	send: ["recipient_session_id", "text"],
	ask: ["recipient_session_id", "text"],
	reply: ["request_id", "text"],
	status: ["request_id"],
};

// Strict providers require every declared property. Keep each valid key set
// in a closed branch so a caller can still supply the empty object.
export const conversationArgKeys = [
	[],
	["cursor"],
	["cwd"],
	["machine_name"],
	["cursor", "cwd"],
	["cursor", "machine_name"],
	["cwd", "machine_name"],
	["cursor", "cwd", "machine_name"],
	["recipient_session_id", "text"],
	["request_id"],
	["request_id", "text"],
] as const;

export const operationArguments = {
	"messages.status": "message_id",
	"sessions.update_introduction": "introduction",
} as const;

export const cardTitles: Record<string, string> = {
	send: "Send",
	inbox: "Inbox",
	ask: "RPC Ask",
	reply: "RPC Reply",
	status: "RPC Status",
	list: "Peers",
	"list-cwd": "Peers in Directory",
	"list-machine": "Peers on Machine",
};

export const unsafeForTerminal = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export const displayLimits = {
	introduction: 100,
	messagePreview: 180,
	text: 8192,
	minimumPaddedWidth: 20,
	minimumCardWidth: 8,
	collapsed: { items: 3, lines: 12 },
	expanded: { items: 20, lines: 60 },
} as const;

export const inboxMessageType = "mayhem.inbox";
export const inboxIntentType = "mayhem.inbox.intent";
export const oneWayPrefix = "One-way message from a Mayhem peer:";

// Pi Durable journal
export const durableRootId = 1;
export const durableEntryColumns = "id, conversation_id, head, record";
export const toolResultKind = "pi.tool-result";
export const assistantKind = "pi.assistant";
export const userKind = "pi.user";
export const manualWithoutProof = { kind: "manual", proof: null } as const;

export const unavailableBranch: BranchHost = {
	capture: () => null,
	isCurrent: () => false,
	reconcile: async () => null,
};

// Transport and polling limits (milliseconds unless noted).
export const maxResponseBytes = 1 << 20;
export const maxBearerBytes = 4096;
export const maxWaitMs = 30_000;
export const requestTimeoutMs = 2000;
export const heartbeatIntervalMs = 30_000;
export const recoveryBackoffMs = { initial: 250, maximum: 30_000 } as const;

export const bundleUsage = "Usage: bun scripts/build-local-bundle.ts <new-release-dir> <absolute-token-file>";

// Keep broker errors separate from errors exposed to a host.
export const brokerPublicCodes: ReadonlySet<string> = new Set([
	"forbidden",
	"stale_incarnation",
	"inactive_session",
	"invalid_input",
	"idempotency_conflict",
	"cursor_expired",
	"not_found",
	"uncertain",
	"inbox_payload_too_large",
]);
export const registrationRefusals: ReadonlySet<string> = new Set(["unauthorized", "resume_unavailable", "conflict"]);
export const privateFields: ReadonlySet<string> = new Set([
	"resume_secret",
	"resume_secret_digest",
	"claim_proof",
	"proof",
	"proof_digest",
	"evidence",
	"evidence_digest",
	"bearer",
	"token",
	"authorization",
]);
export const hostPublicCodes: ReadonlySet<string> = new Set([
	"invalid_input",
	"forbidden",
	"not_found",
	"stale_incarnation",
	"cursor_expired",
	"idempotency_conflict",
	"uncertain",
	"mayhem_inactive",
	"inbox_payload_too_large",
	"inbox_item_too_large",
	"mcp_invalid_response",
	"mcp_response_unavailable",
	"mcp_session_expired",
	"mcp_unavailable",
	"mcp_action_rejected",
	"mcp_cancelled",
	"invalid_bearer_file",
	"binding_owned_elsewhere",
	"invalid_binding_directory",
	"invalid_binding_state",
	"mayhem_binding_unavailable",
	"inactive_session",
	"resume_unavailable",
	"unauthorized",
	"binding_changed",
	"conflict",
	"registration_outcome_uncertain",
	"resume_outcome_uncertain",
	"outbound_journal_unavailable",
]);
export const uncertainCodes: ReadonlySet<string> = new Set([
	"mcp_invalid_response",
	"mcp_response_unavailable",
	"mcp_session_expired",
	"mcp_unavailable",
	"uncertain",
]);

// Module-local caches. Loading config must not open SQLite or read a host environment.
export const toolDurations = new WeakMap<object, number>();
export const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const waitInterrupted = Symbol("manual inbox read interrupted automatic wait");
export const durableDriver: { opening?: Promise<OpenDurableJournal> } = {};

// Only the OMP owner registry spans separately loaded copies of the extension.
const ompOwnersKey = Symbol.for("mayhem.omp.runtime-owners.v1");
export type OmpOwner = { agentId?: HostAgentId; retire(): Promise<void> };
export function getOmpOwners(): Map<string, OmpOwner> {
	const processGlobals = globalThis as typeof globalThis & { [ompOwnersKey]?: Map<string, OmpOwner> };
	return (processGlobals[ompOwnersKey] ??= new Map());
}
