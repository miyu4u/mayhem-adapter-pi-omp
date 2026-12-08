import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createMayhemAdapter } from "../../src/connector";

// One registration belongs to this principal only. Its resume secret never leaves
// the private binding file, and is not used to act on behalf of Pi.
const [url, tokenFile, bindingFile, workspace, profile, operation, input] = process.argv.slice(2);
if (!url || new URL(url).hostname !== "127.0.0.1" || !tokenFile || !bindingFile ||
    !workspace || !profile || !operation || !input) throw new Error("isolated_peer_inputs_required");
const client = createMayhemAdapter(url, tokenFile);
const scope = { workspace, profile };
const args = JSON.parse(input) as Record<string, unknown>;
if (operation === "register") {
    const saved = await client.call("mayhem_ops", "sessions.register", {
        host_kind: "pi", introduction: "Independent command acceptance peer", capabilities: ["conversation.ask"],
    }, { scope });
    if (typeof saved.session_id !== "string" || !Number.isSafeInteger(saved.incarnation) ||
        typeof saved.resume_secret !== "string") throw new Error("peer_binding_missing");
    await writeFile(bindingFile, JSON.stringify(saved), { mode: 0o600, flag: "wx" });
    console.log(JSON.stringify({ session_id: saved.session_id, incarnation: saved.incarnation }));
} else {
    const saved = JSON.parse(await readFile(bindingFile, "utf8"));
    if (typeof saved.session_id !== "string" || !Number.isSafeInteger(saved.incarnation)) {
        throw new Error("peer_binding_invalid");
    }
    if (!["ask", "send", "inbox", "reply", "status", "list"].includes(operation)) {
        throw new Error("unsupported_peer_operation");
    }
    const context = { scope, session_id: saved.session_id, incarnation: saved.incarnation,
        ...(["ask", "send"].includes(operation) ? { idempotency_key: randomUUID() } : {}) };
    const result = await client.call("mayhem", operation, args, context);
    console.log(JSON.stringify(result));
}
