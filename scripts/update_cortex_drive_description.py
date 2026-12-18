#!/usr/bin/env python3
"""
update_cortex_drive_description.py — OPERATOR-ONLY Surgical Node Updater

RESTRICTED TO AUTHORIZED PLATFORM OPERATORS ONLY
Required roles / secrets:
  - Platform Owner or Platform Operator with direct Neo4j write credentials
    (NEO4J_URI, NEO4J_PASSWORD, TENANT_ID) and OpenAI embedding access
    (OPENAI_API_KEY) loaded via .env / GCP Secret Manager (D-37).
  - Do NOT expose this script via any API route, MCP tool, UI button, or cron.

Why this exists:
  Re-running scripts/seed_resume_graph.py against live production mutates every
  career entity, runs destructive Step 3a DELETE cleanups, and calls
  promote_founder_career_graph(). This script surgically updates ONLY the
  single (:Startup:Project {name: "Cortex-Drive"}) node's `description` and
  `metadata_embedding` properties—touching zero other nodes, labels, edges,
  epochs, or PreparatoryNotes.

Usage (defaults to --dry-run, zero writes):
  .venv/bin/python scripts/update_cortex_drive_description.py --dry-run
  .venv/bin/python scripts/update_cortex_drive_description.py --apply
  .venv/bin/python scripts/update_cortex_drive_description.py --rollback-v1 --dry-run
  .venv/bin/python scripts/update_cortex_drive_description.py --rollback-v1 --apply
"""

import argparse
import hashlib
import os
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MCP_SERVER_DIR = REPO_ROOT / "src" / "mcp_server"
if str(MCP_SERVER_DIR) not in sys.path:
    sys.path.append(str(MCP_SERVER_DIR))

from local_env import load_dotenv  # noqa: E402  (D-37: .env + Secret Manager)

load_dotenv(REPO_ROOT / ".env", override=True)

from domain_registry import EMBEDDABLE_LABELS  # noqa: E402
from expert_tools import ExpertTools  # noqa: E402

TARGET_NODE_NAME = "Cortex-Drive"

V1_DESCRIPTION = (
    "Cortex-Drive is the living memory for your AI and your Enterprise. It solves the "
    "'Context Amnesia' problem inherent in modern LLMs by providing a stable, traceable "
    "source of truth. It transforms AI from a stateless chatbot into a deeply informed "
    "collaborator that remembers historical preferences, understands the 'Why' behind your "
    "institutional intent, and provides the 'Long-Term Memory' required for mission-critical "
    "enterprise workflows."
)

V2_OPTION_A_DESCRIPTION = (
    "CortexDrive is the living memory primitive for people, teams, and AI. Instead of "
    "leaving knowledge trapped in isolated folders or relying on prompts to guard data, "
    "it maps how documents, decisions, and evidence connect—and why decisions were made. "
    "Deterministic routing and relationship-based access control enforce every shared "
    "slice at the database layer before the AI reads, keeping every answer grounded to "
    "verifiable sources and revocable in one click."
)


def _sha256_short(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Operator-only surgical updater for Cortex-Drive description & metadata_embedding."
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview the matched node, description diff, and embedding input with zero Neo4j writes (default).",
    )
    mode.add_argument(
        "--apply",
        action="store_true",
        help="Execute the single-node update and recompute metadata_embedding in Neo4j.",
    )
    parser.add_argument(
        "--rollback-v1",
        action="store_true",
        help="Target the archived v1 description from seed_resume_graph_v1.py instead of v2 Option A.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    apply_changes = bool(args.apply)
    target_version = "v1 (archived rollback)" if args.rollback_v1 else "v2 (Option A)"
    target_desc = V1_DESCRIPTION if args.rollback_v1 else V2_OPTION_A_DESCRIPTION

    tenant_id = os.environ.get("TENANT_ID")
    owner_id = os.environ.get("OWNER_USER_ID", "operator-surgical-update")
    if not tenant_id:
        print("ERROR: TENANT_ID not set in environment (.env / Secret Manager).", file=sys.stderr)
        return 1

    expert = ExpertTools(tenant_id=tenant_id, requesting_user_id=owner_id)

    try:
        res = expert._exec_query(
            """
            MATCH (pj:Startup:Project {name: $name})
            RETURN elementId(pj) AS eid,
                   labels(pj) AS all_labels,
                   labels(pj)[0] AS primary_label,
                   properties(pj) AS props
            """,
            name=TARGET_NODE_NAME,
        )
    except Exception as exc:
        print(f"ERROR querying Neo4j: {exc}", file=sys.stderr)
        return 1

    records = res.records
    if len(records) != 1:
        print(
            f"ABORT: Expected exactly 1 (:Startup:Project {{name: {TARGET_NODE_NAME!r}}}) node, "
            f"matched {len(records)}. Zero changes applied.",
            file=sys.stderr,
        )
        return 1

    rec = records[0]
    eid = rec["eid"]
    all_labels = list(rec["all_labels"] or [])
    primary_label = rec["primary_label"]
    props = dict(rec["props"] or {})

    if primary_label not in EMBEDDABLE_LABELS:
        print(
            f"WARNING: primary_label={primary_label!r} is not in EMBEDDABLE_LABELS "
            f"({EMBEDDABLE_LABELS}). Continuing because all_labels={all_labels}.",
            file=sys.stderr,
        )

    node_id = props.get("node_id")
    old_desc = props.get("description") or ""
    old_emb = props.get("metadata_embedding")
    old_emb_dim = len(old_emb) if isinstance(old_emb, list) else 0

    updated_props = {**props, "description": target_desc}
    embed_text = ExpertTools._resolve_embeddable_text(primary_label, updated_props)

    print("=== Operator Surgical Node Update Preview ===")
    print(f"Mode           : {'APPLY (WRITE)' if apply_changes else 'DRY-RUN (read-only)'}")
    print(f"Target version : {target_version}")
    print(f"Matched count  : 1 (strict guard passed)")
    print(f"node_id        : {node_id}")
    print(f"elementId      : {eid}")
    print(f"labels         : {all_labels} (primary_label={primary_label!r})")
    print(f"old sha256     : {_sha256_short(old_desc)}")
    print(f"new sha256     : {_sha256_short(target_desc)}")
    print(f"old emb dim    : {old_emb_dim}")
    print(f"current desc   : {old_desc}")
    print(f"target desc    : {target_desc}")
    print(f"embed input    : {embed_text}")

    if not apply_changes:
        print("\nDry-run complete. Zero writes performed. Pass --apply to execute.")
        return 0

    if not os.environ.get("OPENAI_API_KEY"):
        print("ERROR: OPENAI_API_KEY is required for --apply to recompute metadata_embedding.", file=sys.stderr)
        return 1

    print("\nRecomputing metadata_embedding via ExpertTools.get_embedding(...)...")
    new_embedding = expert.get_embedding(embed_text)
    if not isinstance(new_embedding, list) or not new_embedding:
        print("ERROR: get_embedding() returned an invalid or empty vector. Aborting write.", file=sys.stderr)
        return 1

    write_res = expert._exec_query(
        """
        MATCH (pj:Startup:Project {name: $name})
        WHERE elementId(pj) = $eid
        SET pj.description = $description,
            pj.metadata_embedding = $embedding
        SET pj:Embeddable
        RETURN elementId(pj) AS eid,
               pj.node_id AS node_id,
               pj.description AS description,
               size(pj.metadata_embedding) AS emb_dim
        """,
        name=TARGET_NODE_NAME,
        eid=eid,
        description=target_desc,
        embedding=new_embedding,
    )

    if len(write_res.records) != 1:
        print(f"ERROR: Post-write verification matched {len(write_res.records)} node(s).", file=sys.stderr)
        return 1

    verified = write_res.records[0]
    if verified["description"] != target_desc:
        print("ERROR: Stored description mismatch after write!", file=sys.stderr)
        return 1

    print("\n=== Applied Successfully (Single Node Only) ===")
    print(f"node_id        : {verified['node_id']}")
    print(f"elementId      : {verified['eid']}")
    print(f"old sha256     : {_sha256_short(old_desc)}")
    print(f"new sha256     : {_sha256_short(target_desc)}")
    print(f"new emb dim    : {verified['emb_dim']}")
    print("\nNext operator steps (run separately if approved):")
    print("  1. source scripts/cloud-env.sh && bash scripts/refresh-link-copies.sh --apply")
    print("  2. Invalidate Redis /query cache via POST /api/cache/invalidate ({\"scope\": \"all\"})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
