"""Two counterfactual editorial runs over native clients; no model inference."""

import argparse
import json
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / "mayhem-core/tests/e2e"))
from six_lab import Lab
from six_pi_omp import NativeHost


BUILDS = ("여울", "나루")
ORIGINAL = ["기존탭닫기", "새링크열기", "저장"]
PLANS = [ORIGINAL, ["새링크열기", "저장"], ["복사", "새링크열기", "붙여넣기", "저장"]]
ROLE = {"O1": "A", "P1": "B", "O2": "C"}
EVALUATE = """
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
const {preview}=await import(pathToFileURL(process.argv[1]));
const {carry, typed, plans, builds}=JSON.parse(fs.readFileSync(0,'utf8'));
console.log(JSON.stringify(builds.flatMap(build=>plans.map(actions=>{
  const {saved}=preview(carry,{build,typed,actions});return {build,actions,saved};
}))));
"""


def pack(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def ask(lab, sender, target, payload):
    sent = lab.call(sender, "ask", {"recipient_session_id": lab.ids[target], "text": pack(payload)})
    assert sent["status"] == "accepted"
    rid = sent["request_id"]
    item = lab.receive(target, lab.delivery_for(rid))
    body = item["payload"]
    assert item["receipt"] == "context_enqueued" and body["operation"] == "conversation.ask"
    assert body["request_id"] == rid and body["payload"] == pack(payload)
    return ({"sender": ROLE[sender], "recipient": ROLE[target], "id": rid,
             "entry": item["entry_id"], "delivery": item["delivery_id"]}, json.loads(body["payload"]))


def result(lab, sender, target, rid, answer):
    replied = lab.call(target, "reply", {"request_id": rid, "text": pack(answer)})
    got = lab.call(sender, "status", {"request_id": rid})
    assert replied["request_id"] == got["request_id"] == rid
    assert got["status"] == replied["status"] == "succeeded" and got["result"] == pack(answer)
    return json.loads(got["result"])


def editorial_choice(typed, observations):
    revised = {}
    for build in BUILDS:
        valid = [r["actions"] for r in observations if r["build"] == build and r["saved"] == typed]
        if not valid:
            return None
        revised[build] = min(valid, key=len)
    return revised


def trial(lab, carry, typed):
    # A's original work item and B's proposed procedures are identical in both runs.
    parent, work = ask(lab, "O1", "P1", {"draft": ORIGINAL, "task": "고객 문장이 그대로 저장되는 절차로 공지를 고치세요."})
    child, probe = ask(lab, "P1", "O2", {"typed": typed, "plans": [work["draft"], *PLANS[1:]], "builds": BUILDS})
    pending = lab.call("P1", "status", {"request_id": child["id"]})
    assert pending["status"] == "accepted" and pending.get("result") is None
    assert editorial_choice(typed, []) is None
    # Only C's simulated product receives the carry setting. Neither editor
    # gets that argument; both consume the actual result of their own request.
    simulated = subprocess.run(["node", "--input-type=module", "-e", EVALUATE, str(HERE / "lilac_preview.mjs")],
                               input=pack({**probe, "carry": carry}), capture_output=True, text=True, check=True, timeout=5)
    frames = result(lab, "P1", "O2", child["id"], json.loads(simulated.stdout))
    assert all(r["saved"] != typed for r in frames if r["actions"] == ORIGINAL)
    revision = editorial_choice(typed, frames)
    assert revision is not None
    final = result(lab, "O1", "P1", parent["id"], {"draft": work["draft"], "edited": typed, "revision": revision})
    return {"carry_build": carry, "parent": parent, "child": child, "before_reply": pending["status"],
            "observations_read_by_B": frames, "result_read_by_A": final,
            "notice": "\n".join(f"{build}판: {' → '.join(actions)}. 저장된 문장: {final['edited']}."
                                for build, actions in final["revision"].items())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--example", default="오후의 매실차")
    args = parser.parse_args()
    if args.output.exists() or not args.example.strip() or args.example == "전환 전 문장":
        parser.error("새 결과 파일과 원문과 다른 고객 문장이 필요합니다.")
    lab = Lab(103)
    with lab.resources:
        lab._broker()
        for alias, kind in (("O1", "omp"), ("P1", "pi"), ("O2", "omp")):
            host = NativeHost(kind, alias, lab.cwds["A"], lab.homes[alias], {
                "MAYHEM_MCP_URL": lab.url + "/mcp", "MAYHEM_BEARER_TOKEN_FILE": str(lab.token_files[alias]),
                "MAYHEM_WORKSPACE": lab.workspace, "MAYHEM_PROFILE": lab.profile, "MAYHEM_INTRODUCTION": alias,
                f"MAYHEM_{kind.upper()}_POLL_MS": "850",
            })
            lab.resources.callback(host.close)
            lab.hosts[alias] = host.start()
            host.call("list", {})
            (sid,) = lab.db.execute("SELECT session_key FROM sessions WHERE introduction=? AND status='ONLINE'", (alias,)).fetchone()
            lab.ids[alias] = sid
        runs = [trial(lab, carry, args.example) for carry in BUILDS]
        x, y = [r["result_read_by_A"] for r in runs]
        assert x["draft"] == y["draft"] and x["edited"] == y["edited"]
        assert x["revision"] == {"여울": PLANS[1], "나루": PLANS[2]}
        assert y["revision"] == {"여울": PLANS[2], "나루": PLANS[1]}
        assert len({r[k]["id"] for r in runs for k in ("parent", "child")}) == 4
        proof = {"mode": "native clients, deterministic local tool driver; not model judgment",
                 "external_model_requests": 0, "hosts": {ROLE[k]: [h.kind, h.version] for k, h in lab.hosts.items()},
                 "same_original_draft": True, "same_customer_input": True, "assignment_reversed": True, "runs": runs}
    with args.output.open("x", encoding="utf8") as stream:
        json.dump(proof, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    print("two revisions verified; four native deliveries, four original-ID replies, no external inference")


if __name__ == "__main__":
    main()
