"""
Ontology no-regression gate (Ontology Registry P1, D-22/D-23, 2026-12-01).

Every ontology value the product reads today (schema_guard / domain_registry constants, the derived per-domain and
per-label functions, the gateway JSON mirror, the BAML enums, the gateway composition list and the entity-catalog
bridge relations) must equal the committed golden snapshot, under both values of ENABLE_DOCUMENT_DOMAIN.
The registry refactor (generated constants) is accepted only while this passes unchanged.

Changing the ontology on purpose: regenerate the golden file with
    .venv/bin/python tests/ontology/test_ontology_golden.py --update
and review the diff in the PR (the diff IS the ontology change).

    .venv/bin/python -m unittest tests.ontology.test_ontology_golden -v
"""
import json
import os
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
GOLDEN = os.path.join(ROOT, "tests", "ontology", "golden_ontology_snapshot.json")
FLAGS = ["true", "false"]


def current(flag):
    env = {**os.environ, "ENABLE_DOCUMENT_DOMAIN": flag}
    out = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "ontology_snapshot.py")],
                         capture_output=True, text=True, env=env, check=True).stdout
    return json.loads(out)


def first_difference(a, b, path=""):
    if type(a) is not type(b):
        return f"{path}: type {type(a).__name__} != {type(b).__name__}"
    if isinstance(a, dict):
        for k in sorted(set(a) | set(b)):
            if k not in a or k not in b:
                return f"{path}/{k}: only in {'golden' if k in a else 'current'}"
            d = first_difference(a[k], b[k], f"{path}/{k}")
            if d:
                return d
        return None
    if a != b:
        return f"{path}: golden {json.dumps(a)[:200]} != current {json.dumps(b)[:200]}"
    return None


class OntologyGoldenTest(unittest.TestCase):
    def test_ontology_unchanged(self):
        with open(GOLDEN, encoding="utf-8") as f:
            golden = json.load(f)
        for flag in FLAGS:
            with self.subTest(flag=flag):
                key = f"ENABLE_DOCUMENT_DOMAIN={flag}"
                diff = first_difference(golden[key], current(flag), key)
                self.assertIsNone(diff, f"ontology changed: {diff}")


if __name__ == "__main__":
    if "--update" in sys.argv:
        data = {f"ENABLE_DOCUMENT_DOMAIN={f}": current(f) for f in FLAGS}
        with open(GOLDEN, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1, sort_keys=True)
            f.write("\n")
        print("golden snapshot updated:", GOLDEN)
    else:
        unittest.main()
