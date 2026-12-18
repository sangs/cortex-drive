"""scripts/check_main_matches_live.sh, scripts/lib/git-commit.sh and the promote.sh hook (S2-114, D-113) against a STUB gcloud and a throwaway
git repository with a local bare `origin`: no cloud and no network call. The live state is the `git-commit` label of each serving revision."""
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_spicedb_scripts import Base, ROOT  # noqa: E402
import gcloud_stub  # noqa: E402

SVCS = ["cortex-gateway", "cortex-bento", "cortex-ui", "cortex-mcp"]
CHECK = "scripts/check_main_matches_live.sh"


class MainSync(Base):
    def setUp(self):
        super().setUp()
        self.origin = os.path.join(self.dir, "origin.git")
        self.repo = os.path.join(self.dir, "repo")
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", self.origin], check=True)
        subprocess.run(["git", "init", "-q", "-b", "integration", self.repo], check=True)
        self.git("remote", "add", "origin", self.origin)
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "t")
        self.c = {}
        self.live_state = {}

    def git(self, *a):
        return subprocess.run(["git", "-C", self.repo, *a], check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, name, content=None):
        with open(os.path.join(self.repo, "f.txt"), "w") as f:
            f.write(content or name)
        self.git("add", "f.txt")
        self.git("commit", "-q", "-m", name)
        self.c[name] = self.git("rev-parse", "HEAD")
        return self.c[name]

    def set_main(self, sha):
        self.git("push", "-q", "origin", f"{sha}:refs/heads/main")

    def main(self):
        return subprocess.run(["git", "--git-dir", self.origin, "rev-parse", "main"], capture_output=True, text=True).stdout.strip()

    def serve(self, svc, sha, dirty=False):
        labels = {"git-commit": sha} if sha else {}
        labels["git-dirty"] = "true" if dirty else "false"
        rev = svc + "-00001"
        gcloud_stub._w(os.path.join(self.dir, "live", "revisions", rev + ".json"), {"metadata": {"name": rev, "labels": labels}})
        t = [{"revisionName": rev, "percent": 100}]
        self.live.raw_service(svc, {"metadata": {"name": svc}, "spec": {"traffic": t}, "status": {"traffic": t, "latestReadyRevisionName": rev}})

    def serve_all(self, sha, **per):
        for s in SVCS:
            self.serve(s, per.get(s, sha))

    def run_check(self, *args, **env):
        return self.run_script(CHECK, *args, REPO=self.repo, MAIN_SYNC_REMOTE="origin", **env)

    def test_ok_when_main_has_the_same_tree(self):
        a = self.commit("a")
        self.set_main(a)
        self.serve_all(a)
        p = self.run_check()
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("OK", p.stdout)
        self.assertEqual(self.mutating(), [])

    def test_main_behind_prints_the_fast_forward_command_and_does_not_push(self):
        a = self.commit("a")
        self.set_main(a)
        b = self.commit("b")
        self.serve_all(b)
        p = self.run_check("--plan")
        self.assertEqual(p.returncode, 1)
        self.assertIn(f"git fetch origin && git push origin {b}:main", p.stdout)
        self.assertEqual(self.main(), a, "nothing may be pushed without --sync-main")

    def test_services_promoted_at_different_times_main_must_equal_the_newest(self):
        a = self.commit("a")
        b = self.commit("b")
        self.set_main(a)
        self.serve_all(a, **{"cortex-gateway": b})
        p = self.run_check()
        self.assertEqual(p.returncode, 1)
        self.assertIn("newest live commit " + b[:12], p.stdout)
        self.assertIn("does not contain cortex-gateway", p.stderr)
        self.set_main(b)
        self.assertEqual(self.run_check().returncode, 0)

    def test_diverged_live_commits_are_reported(self):
        a = self.commit("a")
        self.git("checkout", "-q", "-b", "other", a)
        x = self.commit("x", "x")
        self.git("checkout", "-q", "integration")
        y = self.commit("y", "y")
        self.set_main(y)
        self.serve_all(y, **{"cortex-ui": x})
        p = self.run_check()
        self.assertEqual(p.returncode, 1)
        self.assertIn("not on one line of history", p.stderr)

    def test_main_ahead_with_other_tree_gets_a_tree_exact_merge_command(self):
        a = self.commit("a")
        self.git("checkout", "-q", "-b", "mainline", a)
        m = self.commit("m", "only on main")
        self.set_main(m)
        self.git("checkout", "-q", "integration")
        b = self.commit("b")
        self.serve_all(b)
        p = self.run_check("--plan")
        self.assertEqual(p.returncode, 1)
        self.assertIn(f"git commit-tree {b}^{{tree}} -p {m} -p {b}", p.stdout)
        # run the printed command: main gets production's exact tree, no force needed
        cmd = [l for l in p.stdout.splitlines() if "commit-tree" in l][0].strip()
        subprocess.run(["bash", "-c", cmd], cwd=self.repo, check=True, capture_output=True)
        self.assertEqual(self.git("rev-parse", "origin/main^{tree}"), self.git("rev-parse", b + "^{tree}"))
        self.assertEqual(self.run_check().returncode, 0)

    def test_sync_main_pushes_a_pure_fast_forward(self):
        a = self.commit("a")
        self.set_main(a)
        b = self.commit("b")
        self.serve_all(b)
        p = self.run_check("--sync-main")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.main(), b)

    def test_sync_main_refuses_when_not_a_fast_forward(self):
        a = self.commit("a")
        self.git("checkout", "-q", "-b", "mainline", a)
        m = self.commit("m", "only on main")
        self.set_main(m)
        self.git("checkout", "-q", "integration")
        b = self.commit("b")
        self.serve_all(b)
        p = self.run_check("--sync-main")
        self.assertEqual(p.returncode, 1)
        self.assertIn("not a pure fast-forward", p.stderr)
        self.assertEqual(self.main(), m)

    def test_revision_without_a_commit_label_fails_loudly_and_assume_covers_it(self):
        a = self.commit("a")
        self.set_main(a)
        self.serve_all(a, **{"cortex-mcp": ""})
        p = self.run_check()
        self.assertEqual(p.returncode, 2)
        self.assertIn("cortex-mcp: revision cortex-mcp-00001 has no git-commit label", p.stderr)
        self.assertEqual(self.run_check("--assume", f"cortex-mcp={a}").returncode, 0)

    def test_dirty_deploy_is_not_trusted(self):
        a = self.commit("a")
        self.set_main(a)
        self.serve_all(a)
        self.serve("cortex-ui", a, dirty=True)
        p = self.run_check()
        self.assertEqual(p.returncode, 2)
        self.assertIn("dirty tree", p.stderr)

    def test_commit_not_in_this_clone_is_reported(self):
        a = self.commit("a")
        self.set_main(a)
        self.serve_all(a, **{"cortex-bento": "f" * 40})
        p = self.run_check()
        self.assertEqual(p.returncode, 2)
        self.assertIn("does not have", p.stderr)

    def test_split_traffic_is_a_failure_not_a_guess(self):
        a = self.commit("a")
        self.set_main(a)
        self.serve_all(a)
        t = [{"revisionName": "r1", "percent": 50}, {"revisionName": "r2", "percent": 50}]
        self.live.raw_service("cortex-ui", {"metadata": {"name": "cortex-ui"}, "status": {"traffic": t}})
        p = self.run_check()
        self.assertEqual(p.returncode, 2)
        self.assertIn("cortex-ui", p.stderr)

    def test_every_service_in_the_conf_is_checked_and_permify_is_not(self):
        conf = open(os.path.join(ROOT, "scripts", "config", "main-sync-services.conf")).read()
        for s in SVCS:
            self.assertIn(s, conf)
        self.assertNotIn("permify", conf)
        self.assertNotIn("spicedb", conf)

    def stamp(self, *paths):
        script = f'. "{ROOT}/scripts/lib/git-commit.sh"; compute_commit_stamp {" ".join(paths) or "f.txt"} && echo "$COMMIT_STAMP_FLAG"'
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, env={**os.environ, "REPO": self.repo})

    def test_deploy_stamp_always_writes_dirty_true_or_false(self):
        a = self.commit("a")
        self.assertEqual(self.stamp().stdout.strip(), f"--update-labels=git-commit={a},git-dirty=false")
        with open(os.path.join(self.repo, "f.txt"), "w") as f:
            f.write("changed")
        r = self.stamp()
        self.assertEqual(r.stdout.strip(), f"--update-labels=git-commit={a},git-dirty=true")
        self.assertIn("WARNING", r.stderr)
        self.git("checkout", "--", "f.txt")   # a clean deploy after a dirty one ends up clean: the label is rewritten, not left
        self.assertEqual(self.stamp().stdout.strip(), f"--update-labels=git-commit={a},git-dirty=false")

    def test_dirty_is_limited_to_the_build_context_and_counts_untracked_files(self):
        self.commit("a")
        os.makedirs(os.path.join(self.repo, "other"))
        open(os.path.join(self.repo, "other", "x"), "w").write("x")
        self.assertIn("git-dirty=false", self.stamp("f.txt").stdout)       # untracked, but outside the context
        self.assertIn("git-dirty=true", self.stamp("other").stdout)        # untracked inside the context

    def test_deploy_stamp_refuses_without_a_readable_head(self):
        r = self.stamp()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("refusing to deploy an unstamped revision", r.stderr)

    def test_a_64_char_sha_is_refused(self):
        subprocess.run(["git", "init", "-q", "--object-format=sha256", os.path.join(self.dir, "r256")], check=True)
        r256 = os.path.join(self.dir, "r256")
        subprocess.run(["git", "-C", r256, "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-q", "--allow-empty", "-m", "x"], check=True)
        r = subprocess.run(["bash", "-c", f'. "{ROOT}/scripts/lib/git-commit.sh"; compute_commit_stamp .'], capture_output=True, text=True, env={**os.environ, "REPO": r256})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("not a 40-hex", r.stderr)

    def test_a_malformed_label_or_assume_value_is_undecidable(self):
        a = self.commit("a")
        self.set_main(a)
        self.serve_all(a, **{"cortex-ui": "main"})
        p = self.run_check()
        self.assertEqual(p.returncode, 2)
        self.assertIn("not a 40-hex", p.stderr)
        self.serve_all(a)
        p = self.run_check("--assume", "cortex-ui=abc123")
        self.assertEqual(p.returncode, 2)
        self.assertIn("--assume value", p.stderr)

    def test_one_known_service_is_undecidable_and_prints_no_plan_and_pushes_nothing(self):
        a = self.commit("a")
        self.set_main(a)
        b = self.commit("b")
        self.serve_all("", **{"cortex-gateway": b})     # only the gateway has a label
        p = self.run_check("--plan")
        self.assertEqual(p.returncode, 2)
        self.assertNotIn("git push", p.stdout)
        self.assertNotIn("newest live commit", p.stdout)
        p = self.run_check("--sync-main")
        self.assertEqual(p.returncode, 2)
        self.assertEqual(self.main(), a)

    def test_sync_main_exit_code_is_the_verification_after_the_push(self):
        a = self.commit("a")
        self.set_main(a)
        b = self.commit("b")
        self.serve_all(b)
        self.assertEqual(self.run_check("--sync-main").returncode, 0)
        self.assertEqual(self.run_check().returncode, 0)

    def test_the_build_scripts_stamp_before_the_build_and_upstream_images_skip_explicitly(self):
        for name in ("gateway", "mcp", "bento", "ui"):
            t = open(os.path.join(ROOT, "scripts", f"build-deploy-{name}.sh")).read()
            self.assertLess(t.index("compute_commit_stamp "), t.index("IMAGE_REF=\"$(build_image_digest"), name)
        for name in ("permify", "spicedb"):
            self.assertIn("COMMIT_STAMP_SKIP=1", open(os.path.join(ROOT, "scripts", f"build-deploy-{name}.sh")).read())

    def test_an_exported_stamp_skip_is_refused_for_a_tracked_service(self):
        snippet = 'source "$0"; echo DEPLOY-FLAGS="$CANDIDATE_FLAGS"'
        dc = os.path.join(ROOT, "scripts", "deploy-candidate.sh")
        for svc, ok in (("cortex-gateway", False), ("cortex-ui", False), ("cortex-permify", True)):
            env = dict(os.environ, COMMIT_STAMP_SKIP="1", CANDIDATE_SERVICE=svc)
            env.pop("CANDIDATE_TAG", None)
            p = subprocess.run(["bash", "-c", snippet, dc], env=env, capture_output=True, text=True)
            if ok:
                self.assertEqual(p.returncode, 0, p.stderr)
            else:
                self.assertNotEqual(p.returncode, 0, svc)
                self.assertIn("COMMIT_STAMP_SKIP=1 is refused for " + svc, p.stderr)

    def test_every_candidate_deploy_gets_the_stamp(self):
        s = open(os.path.join(ROOT, "scripts", "deploy-candidate.sh")).read()
        self.assertIn("COMMIT_STAMP_FLAG", s)
        for name in ("gateway", "mcp", "bento", "ui"):
            self.assertIn("deploy-candidate.sh", open(os.path.join(ROOT, "scripts", f"build-deploy-{name}.sh")).read())


if __name__ == "__main__":
    import unittest
    unittest.main()
