"""
Ontology Registry (D-22/D-23 P1): the generated file matches the registry (CI drift check), schema_guard reads the
generated values, and the validator refuses malformed registries.

    .venv/bin/python -m unittest tests.ontology.test_ontology_registry -v
"""
import copy
import os
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

import generate_ontology as gen  # noqa: E402


class RegistryTest(unittest.TestCase):
    def test_generated_file_is_up_to_date(self):
        r = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "generate_ontology.py"), "--check"],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_schema_guard_reads_the_registry(self):
        import ontology_generated as og
        import schema_guard as sg
        names = [n for n in vars(og) if n.isupper()]
        self.assertGreaterEqual(len(names), 25)
        for n in names:
            self.assertIs(getattr(sg, n), getattr(og, n), f"{n} must come from the registry, not a local copy")

    def test_render_is_deterministic(self):
        doc = gen.load()
        self.assertEqual(gen.render(doc), gen.render(copy.deepcopy(doc)))

    def test_validator_refuses_bad_registries(self):
        good = gen.load()
        cases = {
            "unknown top key": lambda d: d.update({"extra": 1}),
            "lower-case set name": lambda d: d["label_sets"].update({"bad_name": {"labels": ["X"]}}),
            "empty set": lambda d: d["label_sets"].update({"EMPTY_SET": {"labels": []}}),
            "bad label": lambda d: d["label_sets"].update({"BAD_LABELS": {"labels": ["has space"]}}),
            "bad relationship": lambda d: d["relationship_sets"].update({"BAD_RELS": {"relationships": ["lower"]}}),
            "unknown set key": lambda d: d["label_sets"]["CORTEX_DRIVE_NODES"].update({"colour": "red"}),
            "same name twice": lambda d: d["relationship_sets"].update({"CORTEX_DRIVE_NODES": {"relationships": ["X"]}}),
            "wrong version": lambda d: d.update({"version": 2}),
        }
        for label, mutate in cases.items():
            with self.subTest(label):
                d = copy.deepcopy(good)
                mutate(d)
                with self.assertRaises(gen.RegistryError):
                    gen.validate(d)


if __name__ == "__main__":
    unittest.main()
