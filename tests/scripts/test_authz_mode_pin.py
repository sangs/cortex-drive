"""AUTHZ_ENGINE_MODE is pinned from ONE config value (scripts/config/authz-engine-mode.conf) read by scripts/cloud-env.sh; every deploy
script and post-deploy subshell takes it from there. No cloud call: static checks plus the real drift-guard snippets on fake live state."""
import json
import os
import re
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CONF = os.path.join(ROOT, "scripts", "config", "authz-engine-mode.conf")
PY = sys.executable


def read(rel):
    return open(os.path.join(ROOT, rel), encoding="utf-8").read()


def conf_value():
    lines = [l.strip() for l in read("scripts/config/authz-engine-mode.conf").splitlines() if l.strip() and not l.strip().startswith("#")]
    assert len(lines) == 1, lines
    return lines[0]


class AuthzModePin(unittest.TestCase):
    def test_conf_value_is_an_implemented_mode(self):
        cfg = json.load(open(os.path.join(ROOT, "cortex-gateway", "config", "authz_engine.json")))
        self.assertIn(conf_value(), cfg["modes"]["implemented"])

    def test_every_deploy_env_takes_the_pin_and_nothing_hardcodes_a_mode(self):
        for rel in ["scripts/build-deploy-gateway.sh", "scripts/build-deploy-mcp.sh", "scripts/build-deploy-bento.sh",
                    "scripts/build-deploy-worker.sh", "scripts/deploy-maintenance-job.sh"]:
            s = read(rel)
            self.assertRegex(s, r"AUTHZ_ENGINE_MODE=\$\{AUTHZ_ENGINE_MODE_PIN:\?", rel)
            self.assertNotRegex(s, r"AUTHZ_ENGINE_MODE=(permify|spicedb)\b", rel)

    def test_gateway_post_deploy_subshells_pin_the_mode(self):
        s = read("scripts/build-deploy-gateway.sh")
        tail = s[s.index("Reconciling organization membership"):]
        self.assertEqual(len(re.findall(r'export AUTHZ_ENGINE_MODE="\$\{AUTHZ_ENGINE_MODE_PIN:\?', tail)), 2)

    def test_cloud_env_overrides_an_operator_value(self):
        out = subprocess.run(["bash", "-c", 'AUTHZ_ENGINE_MODE=spicedb; set -- ; source scripts/cloud-env.sh >/dev/null 2>&1; echo "$AUTHZ_ENGINE_MODE|$AUTHZ_ENGINE_MODE_PIN"'],
                             cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(out.stdout.strip().splitlines()[-1], f"{conf_value()}|{conf_value()}", out.stderr[-300:])

    def test_offboarding_sweep_runs_through_the_maintenance_lock(self):
        s = read("scripts/build-deploy-gateway.sh")
        self.assertIn("maintenance_run.js --mode=offboarding_sweep", s)
        self.assertNotRegex(s, r"node scripts/reconcile_offboarding\.js \$\{SWEEP_MODE\}")
        mode = json.load(open(os.path.join(ROOT, "cortex-gateway", "config", "maintenance.json")))["modes"]["offboarding_sweep"]
        self.assertEqual(mode["steps"], ["reconcile_offboarding"])

    def test_drift_guard_accepts_a_new_variable_without_allow_env_var_change(self):
        s = read("scripts/build-deploy-gateway.sh")
        snippets = re.findall(r"-c '\n(.*?)\n' \"\$NEW_ENV_VARS\"\)", s, re.S)
        self.assertEqual(len(snippets), 2)
        live = {"spec": {"template": {"spec": {"containers": [{"env": [{"name": "NODE_ENV", "value": "production"}]}]}}}}
        new = "AUTHZ_ENGINE_MODE=permify,NODE_ENV=production"
        for code in snippets:
            r = subprocess.run([PY, "-c", code, new], input=json.dumps(live), capture_output=True, text=True)
            self.assertEqual((r.returncode, r.stdout.strip()), (0, ""), r.stderr)


if __name__ == "__main__":
    unittest.main()
