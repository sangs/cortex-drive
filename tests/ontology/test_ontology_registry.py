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

    def test_readers_use_the_registry(self):
        import ontology_generated as og
        import schema_guard as sg
        import domain_registry as dr
        sets = [n for n in vars(og) if n.isupper() and n != "DOMAIN_MANIFESTS"]
        self.assertGreaterEqual(len(sets), 25)
        for n in sets:
            self.assertIs(getattr(sg, n), getattr(og, n), f"schema_guard.{n} must come from the registry")
        self.assertIs(dr.DOMAIN_MANIFESTS, og.DOMAIN_MANIFESTS, "domain_registry.DOMAIN_MANIFESTS must come from the registry")

    def test_gateway_manifest_is_generated(self):
        path = os.path.join(ROOT, "cortex-gateway", "config", "domain_manifests.json")
        with open(path, encoding="utf-8") as f:
            self.assertEqual(f.read(), gen.render_gateway_json(gen.load()))

    def test_baml_enums_are_generated(self):   # D-27
        path = os.path.join(ROOT, "src", "mcp_server", "baml_src", "ontology_enums.baml")
        with open(path, encoding="utf-8") as f:
            self.assertEqual(f.read(), gen.render_baml_enums(gen.load()))
        for name in ("extract.baml", "web_extract.baml", "document_extract.baml"):
            with open(os.path.join(ROOT, "src", "mcp_server", "baml_src", name), encoding="utf-8") as f:
                text = f.read()
                self.assertNotRegex(text, r"(?m)^enum ", f"{name} must not define enums by hand")
                # no hand-written relationship rules list in a prompt (D-27 B2): rules come from prompt_rules
                self.assertNotRegex(text, r"(?m)^\s*- [A-Z_]{3,} \(\w+ ->", f"{name} lists relationships by hand")

    def test_one_file_per_domain(self):
        doc = gen.load()
        self.assertEqual([d["id"] for d in doc["domains"]], list(gen.manifests(doc)))
        self.assertEqual(len({d["id"] for d in doc["domains"]}), len(doc["domains"]))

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
            "unknown set in a domain": lambda d: d["domains"][0]["manifest"].update({"node_set": {"compose": [{"set": "NO_SUCH_SET"}]}}),
            "duplicate domain id": lambda d: d["domains"].append(copy.deepcopy(d["domains"][0])),
            "gateway lists unknown domain": lambda d: d["gateway_manifest"]["domains"].append("nope"),
            "model may output a name the code cannot write": lambda d: d["relationship_sets"]["WEB_EXTRACTION_RELATIONSHIPS"]["relationships"].append("HAS_EPISODE"),
            "BAML enum names an unknown set": lambda d: d["baml_enums"]["enums"][0].update({"set": "NO_SUCH_SET"}),
            "prompt names a relationship the enum lacks": lambda d: d["baml_enums"]["enums"][0]["prompt_rules"]["rules"].append({"name": "HAS_EPISODE", "ends": "A -> B"}),
            "prompt rule without ends": lambda d: d["baml_enums"]["enums"][0]["prompt_rules"]["rules"].append({"name": "HOSTS"}),
            "unknown prompt_rules key": lambda d: d["baml_enums"]["enums"][0]["prompt_rules"].update({"extra": 1}),
        }
        for label, mutate in cases.items():
            with self.subTest(label):
                d = copy.deepcopy(good)
                mutate(d)
                with self.assertRaises(gen.RegistryError):
                    gen.validate(d)


if __name__ == "__main__":
    unittest.main()
