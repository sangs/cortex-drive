"""The gateway build context holds every tracked file the image needs, sub-folders included (2026-12-18:
a flat `cp utils/*` skipped utils/authz_engine/). Runs the real copy block from build-deploy-gateway.sh."""
import os
import re
import subprocess
import tempfile
import unittest

REPO = subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip()
SCRIPT = os.path.join(REPO, "scripts", "build-deploy-gateway.sh")


def copy_block():
    text = open(SCRIPT).read()
    m = re.search(r'^cp "\$REPO/cortex-gateway/Dockerfile".*?^fi$', text, re.S | re.M)
    assert m, "copy block not found in build-deploy-gateway.sh"
    return m.group(0)


def run(block, bctx):
    for d in ("cortex-gateway/config", "cortex-gateway/utils", "cortex-gateway/scripts", "prompts"):
        os.makedirs(os.path.join(bctx, d), exist_ok=True)
    env = dict(os.environ, REPO=REPO, BCTX=bctx)
    return subprocess.run(["bash", "-euo", "pipefail", "-c", block], env=env, capture_output=True, text=True)


class GatewayBuildContext(unittest.TestCase):
    def test_every_tracked_file_is_copied_including_subfolders(self):
        with tempfile.TemporaryDirectory() as bctx:
            r = run(copy_block(), bctx)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            tracked = subprocess.check_output(
                ["git", "ls-files", "cortex-gateway/config", "cortex-gateway/utils", "prompts"], cwd=REPO, text=True).split()
            self.assertTrue(any("/utils/authz_engine/" in f for f in tracked))
            for f in tracked:
                self.assertTrue(os.path.isfile(os.path.join(bctx, f)), f)

    def test_untracked_files_are_not_shipped(self):
        stray = os.path.join(REPO, "cortex-gateway", "utils", "zz_untracked_test_file.env")
        with open(stray, "w") as fh:
            fh.write("not shipped")
        try:
            with tempfile.TemporaryDirectory() as bctx:
                self.assertEqual(run(copy_block(), bctx).returncode, 0)
                self.assertFalse(os.path.exists(os.path.join(bctx, "cortex-gateway/utils/zz_untracked_test_file.env")))
        finally:
            os.remove(stray)

    def test_a_missing_tracked_file_aborts(self):
        block = copy_block()
        check = block[block.index("# Fail loudly"):]
        with tempfile.TemporaryDirectory() as bctx:
            self.assertEqual(run(block, bctx).returncode, 0)
            os.remove(os.path.join(bctx, "cortex-gateway/utils/authz_engine/index.js"))
            r = run(check, bctx)
            self.assertEqual(r.returncode, 1)
            self.assertIn("cortex-gateway/utils/authz_engine/index.js", r.stdout)


if __name__ == "__main__":
    unittest.main()
