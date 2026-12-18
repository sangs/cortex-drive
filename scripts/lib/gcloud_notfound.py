"""The one "resource is absent" decision for gcloud probes (budget spec rev 4 section 6). Data: scripts/config/gcloud-notfound.conf.

CLI (used by bash): gcloud_notfound.py --exit N --stderr-file F [--context C] [--conf PATH] -- gcloud <words...>
  exit 0 = the error is a proven NOT_FOUND (with --denied: a classified permission denial, no words needed) of the probed resource; exit 1 = anything else (the caller aborts)."""
import argparse
import os
import re
import sys

DEFAULT_CONF = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "config", "gcloud-notfound.conf")


def load_rules(conf=DEFAULT_CONF):
    rules = []
    with open(conf, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.rstrip("\n")
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            parts = line.split("|", 3)
            if len(parts) != 4 or parts[1] not in ("yes", "no") or parts[2] not in ("-", "repo-verified"):
                raise ValueError("%s:%d: bad row (group|yes/no|context|pattern): %r" % (conf, n, line))
            rules.append({"group": parts[0], "bound": parts[1] == "yes", "context": parts[2], "pattern": parts[3]})
    if not rules:
        raise ValueError("no rules in %s" % conf)
    return rules


DEFAULT_DENIED_CONF = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "config", "gcloud-denied.conf")


def is_permission_denied(stderr_text, exit_code, conf=DEFAULT_DENIED_CONF):
    """True only for a classified permission denial (data: gcloud-denied.conf) with exit code 1; any other failure is not a denial."""
    if exit_code != 1:
        return False
    with open(conf, encoding="utf-8") as f:
        pats = [l.rstrip("\n") for l in f if l.strip() and not l.lstrip().startswith("#")]
    if not pats:
        raise ValueError("no patterns in %s" % conf)
    return any(re.search(p, stderr_text) for p in pats)


def _command_words(words):
    words = list(words)
    if words and os.path.basename(words[0]) == "gcloud":
        words = words[1:]
    return words


def is_not_found(words, stderr_text, exit_code, context="", conf=DEFAULT_CONF):
    """True only for a proven NOT_FOUND of the resource the command probed."""
    if exit_code != 1:
        return False
    words = _command_words(words)
    first = next((l for l in stderr_text.splitlines() if l.startswith("ERROR:")), None)
    if first is None:
        return False
    for r in load_rules(conf):
        g = r["group"].split(".")
        if words[: len(g)] != g:
            continue
        if ("(gcloud.%s)" % r["group"]) not in first:
            return False
        if r["context"] != "-" and context != r["context"]:
            return False
        pat = r["pattern"]
        if r["bound"]:
            name = next((w for w in words[len(g):] if not w.startswith("-")), None)
            if not name:
                return False
            pat = pat.replace("{name}", re.escape(name))
        return re.search(pat, first) is not None
    return False


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--exit", type=int, required=True)
    ap.add_argument("--stderr-file", required=True)
    ap.add_argument("--context", default="")
    ap.add_argument("--conf", default=DEFAULT_CONF)
    ap.add_argument("--denied", action="store_true", help="decide 'permission denied' (gcloud-denied.conf) instead of NOT_FOUND")
    ap.add_argument("words", nargs="*")
    a = ap.parse_args(argv)
    with open(a.stderr_file, encoding="utf-8", errors="replace") as f:
        text = f.read()
    if a.denied:
        return 0 if is_permission_denied(text, a.exit) else 1
    if not a.words:
        ap.error("the gcloud command words are required")
    return 0 if is_not_found(a.words, text, a.exit, a.context, a.conf) else 1


if __name__ == "__main__":
    sys.exit(main())
