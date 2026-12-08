"""Run against the installed Pi and OMP with the scripted loopback provider."""
from itertools import combinations
import os
from types import SimpleNamespace
import unittest

from omp_native import OmpRpc, SHARED
from pi_native import PiRpc, prepare_pi
from pi_peer import peer as pi_peer
from scripted_peer import ACTIONS, action_values, peer as omp_peer


class ConversationSchemaTests(unittest.TestCase):
    def strict_branches(self, schema):
        self.assertEqual(schema["type"], "object")
        self.assertCountEqual(schema["required"], ("action", "args"))
        self.assertIs(schema["additionalProperties"], False)
        args = schema["properties"]["args"]
        if "$ref" in args:
            prefix = "#/$defs/"
            self.assertTrue(args["$ref"].startswith(prefix))
            args = schema["$defs"][args["$ref"][len(prefix):]]
        for branch in args["anyOf"]:
            self.assertEqual(branch["type"], "object")
            self.assertIs(branch["additionalProperties"], False)
            properties = branch.get("properties", {})
            # Strict providers require every advertised field.
            self.assertCountEqual(branch.get("required", []), properties)
            yield properties

    def assert_wire_contract(self, schema):
        self.assertEqual(action_values(schema), ACTIONS)
        filters = ("cursor", "cwd", "machine_name")
        expected: set[frozenset[str]] = {
            frozenset(combo) for n in range(len(filters) + 1) for combo in combinations(filters, n)
        }
        expected.update(frozenset(keys) for keys in [("recipient_session_id", "text"), ("request_id",), ("request_id", "text")])
        actual = []
        for properties in self.strict_branches(schema):
            for value in properties.values():
                self.assertEqual(value["type"], "string")
                self.assertEqual(value["minLength"], 1)
            actual.append(frozenset(properties))
        self.assertCountEqual(actual, expected)

    def assert_operation_contracts(self, schemas):
        ops = schemas["mayhem_ops"]
        self.assertEqual(action_values(ops), {"messages.status", "sessions.update_introduction"})
        self.assertCountEqual([set(branch) for branch in self.strict_branches(ops)],
                              [{"message_id"}, {"introduction"}])
        topics = schemas["mayhem_topics"]
        self.assertEqual(action_values(topics), {"topics.subscribe", "topics.publish", "topics.read",
                                               "topics.ack", "topics.unsubscribe"})
        expected = {frozenset(("subscription_id", "delivery_id", "stage"))}
        for required, options in [(("topic",), ("mode", "start")),
                                  (("topic", "payload_type", "payload"), ("ttl_ms", "idempotency_key")),
                                  (("subscription_id",), ("cursor", "limit", "include_acked", "wait_ms"))]:
            expected.update(frozenset((*required, *extra)) for n in range(len(options) + 1)
                            for extra in combinations(options, n))
        branches = list(self.strict_branches(topics))
        self.assertCountEqual([frozenset(branch) for branch in branches], expected)
        field_types = {"include_acked": "boolean", "limit": "integer", "ttl_ms": "integer", "wait_ms": "integer"}
        for branch in branches:
            for field, expected_type in field_types.items():
                if field in branch:
                    with self.subTest(tool="mayhem_topics", branch=sorted(branch), field=field):
                        self.assertEqual(branch[field]["type"], expected_type)

    def test_native_provider_wire(self):
        for host, rpc, peer in [("pi", PiRpc, pi_peer), ("omp", OmpRpc, omp_peer)]:
            with self.subTest(host=host):
                fixture = SHARED["Fixture"](SimpleNamespace(port=1), {})
                previous = os.umask(0o077)
                try:
                    with fixture.isolated():
                        if host == "pi":
                            prepare_pi(fixture)
                        with peer(fixture) as server, rpc(fixture, server) as session:
                            session.prompt("smoke-seed: inspect the conversation tool.")
                            self.assert_wire_contract(server.first_mayhem_schemas["mayhem"])
                            self.assert_operation_contracts(server.first_mayhem_schemas)
                finally:
                    os.umask(previous)


if __name__ == "__main__":
    unittest.main()
