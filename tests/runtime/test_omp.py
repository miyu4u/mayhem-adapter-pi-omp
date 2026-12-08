"""Run with `python3 -B tests/runtime/test_omp.py` on macOS with Homebrew OMP."""

import json
import os
from pathlib import Path
from types import SimpleNamespace
import unittest

from omp_native import OMP, SHARED, OmpRpc, observe, require, until
from scripted_peer import ACTIONS, EXPLICIT, PUBLIC_SESSION, peer


AUTO = "delivery-auto"
IDLE = "delivery-idle"


def verified_ack(fixture, rpc, s, path, session, delivery):
    """Independently correlate the submitted ACK with the current persisted leaf."""
    ack = until(fixture, lambda: next((a for a in reversed(s.acks)
                                      if a[0] == s.incarnation and a[1] == delivery), None),
                "native_ack_missing")
    _, _, stage, proof = ack
    require(stage == "context_enqueued" and proof.get("source") == "omp_session_branch" and
            proof.get("session_id") == PUBLIC_SESSION and proof.get("host_session_id") == session
            and proof.get("delivery_id") == delivery, "incorrect_ack_correlation")
    for tip in (proof["branch_id"], rpc.tip()):
        rows = observe(fixture, path, session, tip, delivery)
        require(rows == [(proof["entry_id"], {"branch_id": tip})], "missing_or_duplicate_persistence")
    fixture.evidence.event("hermes", "message_received", "omp", session,
                           message_id="message-" + delivery, delivery_id=delivery)
    fixture.evidence.receipt("omp", PUBLIC_SESSION, delivery, stage)
    return {"delivery_id": delivery, "entry_id": proof["entry_id"], "branch_id": proof["branch_id"]}


def repeated_poll(f, s, delivery):
    start = len(s.polls)
    until(f, lambda: sum(1 for inc, did, explicit in s.polls[start:]
                         if inc == s.incarnation and did == delivery and not explicit) >= 3,
          "auto_replay_not_observed")


class InstalledOmpTests(unittest.TestCase):
    def test_persist_reconcile_and_reject_sibling(self):
        require(OMP.is_file(), "installed_omp_required")
        fixture = SHARED["Fixture"](SimpleNamespace(port=1), {})
        previous = os.umask(0o077)
        try:
            with fixture.isolated(), peer(fixture) as s:
                proc, log = fixture.spawn("omp", [OMP, "--version"])
                fixture.finish(proc, "omp_version")
                installed = log.read_text().strip()
                require(installed in {f"omp{prefix}{version}" for prefix in ("/", " v")
                                      for version in ("19.4.0", "19.4.1")}, "wrong_omp_version")
                with OmpRpc(fixture, s) as first:
                    state = first.rpc("get_state")
                    session, path = state["sessionId"], Path(state["sessionFile"])
                    until(fixture, lambda: s.incarnation == 1, "initial_registration_missing")
                    fixture.evidence.register("omp", session, PUBLIC_SESSION)
                    first.prompt("smoke-seed: establish a persisted native conversation.")
                    require(len(s.requests) == 1 and path.is_file(), "native_seed_not_persisted")
                    names, actions, *_ = s.requests[0]
                    require(names.count("mayhem") == 1 and names.count("mayhem_ops") == 1 and actions == ACTIONS,
                            "incorrect_initial_conversation_tools")
                    fixture.evidence.model_request("omp", session, [{"name": name} for name in names])
                    base = first.tip()

                    s.offer = AUTO
                    automatic = verified_ack(fixture, first, s, path, session, AUTO)
                    repeated_poll(fixture, s, AUTO)
                    require(len(s.requests) == 1, "unsolicited_idle_turn")
                    s.offer = None

                    s.emit_tool = True
                    first.prompt("smoke-seed: read the explicit inbox.")
                    require(any(tag for _, _, tag in s.polls) and any(r[2] for r in s.requests),
                            "explicit_native_tool_result_missing")
                    # Native nextTurn queues a busy send. Returning the tool
                    # result is NOT proof. An unacknowledged delivery remains
                    # available from the broker's ordinary unread page.
                    s.offer = EXPLICIT
                    repeated_poll(fixture, s, EXPLICIT)
                    require(not any(a[1] == EXPLICIT for a in s.acks) and
                            not observe(fixture, path, session, first.tip(), EXPLICIT),
                            "busy_tool_result_treated_as_proof")
                    first.prompt("smoke-seed: consume the queued context.")
                    explicit = verified_ack(fixture, first, s, path, session, EXPLICIT)
                    s.offer = None

                # Same real session file, new OS process, rotated incarnation.
                with OmpRpc(fixture, s, resume=path, start_turn=True) as second:
                    state = second.rpc("get_state")
                    require(state.get("sessionId") == session and Path(state["sessionFile"]) == path,
                            "wrong_native_session_resumed")
                    until(fixture, lambda: s.incarnation == 2, "resume_registration_missing")
                    baseline = len(s.requests)
                    s.offer = AUTO
                    repeated_poll(fixture, s, AUTO)
                    branch_tip = second.tip()
                    resumed = observe(fixture, path, session, branch_tip, AUTO)
                    require(resumed == [(automatic["entry_id"], {"branch_id": branch_tip})]
                            and len(s.requests) == baseline,
                            "duplicate_or_replayed_turn_after_restart")

                    s.offer = IDLE
                    until(fixture, lambda: len(s.requests) > baseline, "enabled_idle_turn_missing")
                    second.settle()
                    idle = verified_ack(fixture, second, s, path, session, IDLE)
                    require(len(s.requests) == baseline + 1 and s.requests[-1][3],
                            "idle_turn_did_not_consume_delivery")
                    s.offer = None
                    second.rpc("navigate_tree", entryId=base, summarize=False)
                    second.prompt("smoke-seed: create a sibling branch.")
                    sibling = second.tip()
                    require(sibling != base and not observe(fixture, path, session, sibling, AUTO),
                            "sibling_used_old_branch_proof")
                    before = len(s.acks)
                    s.offer = AUTO
                    repeated_poll(fixture, s, AUTO)
                    sibling_tip = second.tip()
                    sibling_acks = sum(a[1] == AUTO for a in s.acks[before:])
                    require(not observe(fixture, path, session, sibling_tip, AUTO) and not sibling_acks,
                            "disputed_delivery_acknowledged")
                    s.offer = None
                    # Report the established delivery branch, not the sibling.
                    observe(fixture, path, session, branch_tip, AUTO)
                    report = fixture.evidence.report("native_omp_with_scripted_loopback_peers")
                    host = report["hosts"]["omp"]
                    require("mayhem" in host["first_provider_request"]["tools"] and
                            host["mayhem_ops_loaded"] is True, "first_request_not_linked")
                    observations = report["directions"]["hermes_to_omp"]["observations"]
                    require(any(o["host_persistence"] and o["broker_receipt"] == "context_enqueued"
                                for o in observations), "persistence_and_scripted_receipt_not_linked")
                with path.open("rb") as stream:
                    protected = tuple(value.encode() for value in s.private_values)
                    require(not any(value in line for line in stream for value in protected),
                            "private_mcp_material_in_native_history")
                counts = {"conversational_requests": len(s.requests), "auxiliary_requests": s.auxiliary,
                          "registrations": s.incarnation, "initial_actions": sorted(actions),
                          "ack_source": "scripted_loopback_mcp", "branch_source": "installed_omp_session_jsonl",
                          "native_session_id": session, "session_id": PUBLIC_SESSION,
                          "observed": [automatic, explicit, idle],
                          "resumed": {"delivery_id": AUTO, "entry_id": resumed[0][0], "branch_id": branch_tip},
                          "sibling": {"delivery_id": AUTO, "branch_id": sibling_tip, "acks": sibling_acks}}
            require(not fixture.root.exists(), "fixture_root_not_removed")
            print(json.dumps(counts, sort_keys=True))
        finally:
            os.umask(previous)


if __name__ == "__main__":
    unittest.main()
