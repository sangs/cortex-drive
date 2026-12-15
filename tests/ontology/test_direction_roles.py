"""
DIRECTION_ROLES (direction-aware bridge answers, design 2026-12-15 §3.2, §11 step 1): one definition of influencer /
influenced, generated for the MCP server (ontology_generated.py) and the gateway (config/relationship_sets.json).
- the gateway file and the generated module equal what the registry produces (parity; also `generate_ontology.py --check`);
- an unknown set name in a role fails the generator instead of becoming an empty set;
- every relationship type that leaves a Person is classified, and the table agrees with the role definitions.

    .venv/bin/python -m unittest tests.ontology.test_direction_roles -v
"""
import copy
import json
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

import generate_ontology as gen  # noqa: E402


class DirectionRolesTest(unittest.TestCase):
    def test_gateway_file_matches_registry(self):
        with open(os.path.join(ROOT, "cortex-gateway", "config", "relationship_sets.json"), encoding="utf-8") as f:
            on_disk = json.load(f)
        self.assertEqual(on_disk["DIRECTION_ROLES"], gen.resolve_direction_roles(gen.load()))

    def test_services_read_the_generated_roles(self):
        import ontology_generated as og
        import schema_guard as sg
        self.assertIs(sg.DIRECTION_ROLES, og.DIRECTION_ROLES)
        self.assertEqual(og.DIRECTION_ROLES["influencer"]["include"], sg.CONSUMPTION_RELATIONSHIPS)
        self.assertEqual(og.DIRECTION_ROLES["influenced"]["exclude"],
                         sg.CONSUMPTION_RELATIONSHIPS + sg.SIMILARITY_RELATIONSHIPS)

    def test_unknown_set_in_a_role_fails_loudly(self):
        doc = copy.deepcopy(gen.load())
        doc["direction_roles"]["roles"]["influencer"] = {"include": "CONSUMPTION_RELATIONSHIPZ"}
        with self.assertRaises(gen.RegistryError):
            gen.validate(doc)

    def test_every_person_outgoing_type_is_classified(self):
        doc = gen.load()
        outgoing = gen.person_outgoing_types(doc)
        self.assertTrue({"LEARNING_FROM", "HOSTS", "GUEST_ON", "AUTHORED", "CONTRIBUTED_TO"} <= outgoing)
        self.assertEqual(sorted(outgoing - set(doc["direction_roles"]["classification"])), [])

    def test_unclassified_person_type_fails_the_build(self):
        doc = copy.deepcopy(gen.load())
        doc["relationship_sets"]["OWN_WORK_RELATIONSHIPS"]["relationships"].append("MENTORED")
        with self.assertRaises(gen.RegistryError) as cm:
            gen.validate(doc)
        self.assertIn("MENTORED", str(cm.exception))

    def test_classification_must_agree_with_roles(self):
        doc = copy.deepcopy(gen.load())
        doc["direction_roles"]["classification"]["HOSTS"] = "influencer"
        with self.assertRaises(gen.RegistryError):
            gen.validate(doc)

    def test_stored_direction_is_person_outgoing_only(self):
        """Ontology half of design §3.2a: no classified work type is declared with a Person as its target."""
        doc = gen.load()
        for e in doc["baml_enums"]["enums"]:
            for r in (e.get("prompt_rules") or {}).get("rules") or []:
                if r["name"] in doc["direction_roles"]["classification"]:
                    self.assertTrue(str(r["ends"]).startswith("Person ->"), f"{r['name']} {r['ends']}")


if __name__ == "__main__":
    unittest.main()
