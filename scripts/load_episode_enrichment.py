#!/usr/bin/env python3
"""
Restore podcast episode concepts and reference links from episode_data/episode_input*.json (D-25, 2026-12-02).

Why: the original loader (notebooks/neo4j-episode-loader.ipynb, 2026-03-11) wrote
Topic-[:COVERS_CONCEPT]->Concept and Episode-[:HAS_REFERENCE_LINK]->ReferenceLink. Two unscoped deletes later removed
them (nuclear_cleanup.py, removed 2026-12-03 under D-29 (see git history); migrate_tenant_and_episode_dates.py Phase 2.6, also removed). This script is the
re-runnable, tenant-scoped replacement for those notebook cells. It never creates or changes Episode / Topic nodes:
it only attaches to the ones that exist.

Writes (all MERGE, so re-running changes nothing):
  - (Topic)-[:COVERS_CONCEPT]->(Concept {tenant_id, name}) for each topic's concepts;
  - (Episode)-[:HAS_REFERENCE]->(ReferenceLink {tenant_id, url}) for each reference link. HAS_REFERENCE is the
    adopted name (owner, 2026-12-02; websites, documents and career already use it).
Nodes it creates get created_by = RESTORE_TAG and the episode's owner_id; links it creates get restored_by =
RESTORE_TAG, so --rollback removes exactly what this script added (an existing Concept / ReferenceLink that is
reused is never deleted).

--write-tuples (separate, owner-approved step; needs the engine settings in authz_engine.json "env"):
writes Permify tuples for what this script created, the same ones ingestion writes (ingestion_engine.py:424-428):
owner tuple per created node, parent tuple per restored HAS_REFERENCE (link inherits its episode's access), and
organization-wide access only where the parent (episode / topic) already has it. Reads every tuple back.
Not done here: metadata embeddings (paid), entity catalog version bump (AP-30).

    .venv/bin/python scripts/load_episode_enrichment.py --tenant <org_id>              # dry run: the write plan
    .venv/bin/python scripts/load_episode_enrichment.py --tenant <org_id> --apply
    .venv/bin/python scripts/load_episode_enrichment.py --tenant <org_id> --rollback
"""
import argparse
import glob
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

DEFAULT_INPUT_GLOB = os.path.join(ROOT, "episode_data", "episode_input*.json")
RESTORE_TAG = "load_episode_enrichment"
CONCEPT_REL = "COVERS_CONCEPT"
LINK_REL = "HAS_REFERENCE"
PROTECTED_TIERS = {"SYSTEM", "PUBLIC"}

PLAN_CONCEPT = f"""
OPTIONAL MATCH (:Episode {{tenant_id: $tenant, number: $number}})-[:HAS_TOPIC]->(t:Topic {{name: $topic}})
OPTIONAL MATCH (t)-[lk:{CONCEPT_REL}]->(:Concept {{tenant_id: $tenant, name: $name}})
OPTIONAL MATCH (c:Concept {{tenant_id: $tenant, name: $name}})
RETURN count(DISTINCT t) AS topics, count(DISTINCT c) AS existing, count(DISTINCT lk) AS linked
"""
WRITE_CONCEPT = f"""
MATCH (e:Episode {{tenant_id: $tenant, number: $number}})-[:HAS_TOPIC]->(t:Topic {{name: $topic}})
MERGE (c:Concept {{tenant_id: $tenant, name: $name}})
  ON CREATE SET c.node_id = randomUUID(), c.description = $description, c.owner_id = e.owner_id,
                c.created_by = $tag
MERGE (t)-[r:{CONCEPT_REL}]->(c)
  ON CREATE SET r.restored_by = $tag
"""
PLAN_LINK = f"""
OPTIONAL MATCH (e:Episode {{tenant_id: $tenant, number: $number}})
OPTIONAL MATCH (e)-[lk:{LINK_REL}]->(:ReferenceLink {{tenant_id: $tenant, url: $url}})
OPTIONAL MATCH (l:ReferenceLink {{tenant_id: $tenant, url: $url}})
RETURN count(DISTINCT e) AS episodes, count(DISTINCT l) AS existing, count(DISTINCT lk) AS linked
"""
WRITE_LINK = f"""
MATCH (e:Episode {{tenant_id: $tenant, number: $number}})
MERGE (l:ReferenceLink {{tenant_id: $tenant, url: $url}})
  ON CREATE SET l.node_id = randomUUID(), l.text = $text, l.owner_id = e.owner_id, l.created_by = $tag
MERGE (e)-[r:{LINK_REL}]->(l)
  ON CREATE SET r.restored_by = $tag
"""
ROLLBACK = """
MATCH ()-[r]->() WHERE r.restored_by = $tag AND startNode(r).tenant_id = $tenant DELETE r
WITH count(*) AS rels
MATCH (n {tenant_id: $tenant}) WHERE n.created_by = $tag AND NOT (n)--()
DELETE n
RETURN rels, count(n) AS nodes
"""


def load_items(pattern=DEFAULT_INPUT_GLOB):
    """(concepts, links) as flat lists of parameter dicts, de-duplicated by episode number."""
    concepts, links, seen = {}, {}, set()
    for path in sorted(glob.glob(pattern)):
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        for entry in data if isinstance(data, list) else [data]:
            ep = entry["episode"]
            number = ep["number"]
            if number in seen:
                continue
            seen.add(number)
            for topic in ep.get("topics") or []:
                for c in topic.get("concepts") or []:
                    c = c if isinstance(c, dict) else {"name": c}
                    concepts[(number, topic["name"], c["name"])] = {
                        "number": number, "topic": topic["name"], "name": c["name"],
                        "description": c.get("description")}
            for link in ep.get("reference_links") or []:
                if link.get("url"):
                    links[(number, link["url"])] = {"number": number, "url": link["url"], "text": link.get("text")}
    return list(concepts.values()), list(links.values()), sorted(seen)


def plan(session, tenant, concepts, links):
    out = {"concepts": {"total": len(concepts), "to_link": 0, "to_create": 0, "already_linked": 0, "no_topic": []},
           "links": {"total": len(links), "to_link": 0, "to_create": 0, "already_linked": 0, "no_episode": []}}
    for c in concepts:
        r = session.run(PLAN_CONCEPT, tenant=tenant, **{k: c[k] for k in ("number", "topic", "name")}).single()
        if not r["topics"]:
            out["concepts"]["no_topic"].append(f"{c['number']}: {c['topic']}")
        elif r["linked"]:
            out["concepts"]["already_linked"] += 1
        else:
            out["concepts"]["to_link"] += 1
            out["concepts"]["to_create"] += 0 if r["existing"] else 1
    for l in links:
        r = session.run(PLAN_LINK, tenant=tenant, number=l["number"], url=l["url"]).single()
        if not r["episodes"]:
            out["links"]["no_episode"].append(l["number"])
        elif r["linked"]:
            out["links"]["already_linked"] += 1
        else:
            out["links"]["to_link"] += 1
            out["links"]["to_create"] += 0 if r["existing"] else 1
    out["links"]["no_episode"] = sorted(set(out["links"]["no_episode"]))
    return out


TUPLE_TARGETS = f"""
MATCH (parent)-[r]->(n {{tenant_id: $tenant}})
WHERE n.created_by = $tag AND r.restored_by = $tag
RETURN n.node_id AS child, n.owner_id AS owner, parent.node_id AS parent, type(r) = '{LINK_REL}' AS composition
"""


def write_tuples(session, tenant):
    """Owner + parent (+ tenant-wide where the parent has it) tuples for the restored nodes; verified by read-back."""
    import asyncio
    import authz_engine as pu
    pu.init_from_env()   # spicedb mode: shared ZedToken store from REDIS_URL, before _configured(); no-op in permify mode
    if not pu._configured():
        sys.exit("the authorization engine is not configured")
    rows = [dict(r) for r in session.run(TUPLE_TARGETS, tenant=tenant, tag=RESTORE_TAG)]

    async def run():
        written = {"owner": 0, "parent": 0, "tenant_wide": 0}
        parent_wide, owned = {}, set()
        for r in rows:
            if r["parent"] not in parent_wide:
                access = await pu.list_node_access(r["parent"])
                parent_wide[r["parent"]] = any(t.get("relation") == "tenant_viewer" for t in access)
            if r["child"] not in owned:
                await pu.register_node_owner(r["child"], r["owner"])
                owned.add(r["child"]); written["owner"] += 1
                if parent_wide[r["parent"]]:
                    await pu.make_tenant_wide(r["child"], tenant); written["tenant_wide"] += 1
            if r["composition"]:
                await pu.write_parent_tuple(child_node_id=r["child"], parent_node_id=r["parent"]); written["parent"] += 1
        missing = []
        for r in rows:
            got = await pu.list_node_access(r["child"])
            rel = {(t.get("relation"), (t.get("subject") or {}).get("id")) for t in got}
            if ("owner", r["owner"]) not in rel or (r["composition"] and ("parent", r["parent"]) not in rel):
                missing.append(r["child"])
        return written, sorted(set(missing))

    written, missing = asyncio.run(run())
    print(json.dumps({"tuples_written": written, "targets": len(rows), "missing_after_readback": missing}))
    return 0 if not missing else 1


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tenant", required=True)
    ap.add_argument("--input", default=DEFAULT_INPUT_GLOB)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--rollback", action="store_true")
    mode.add_argument("--write-tuples", action="store_true")
    a = ap.parse_args(argv)
    if a.tenant in PROTECTED_TIERS:
        sys.exit(f"refusing to write to tier {a.tenant}")

    import os as _d37_os, sys as _d37_sys  # D-37: the shared env loader lives in src/mcp_server
    _d37_dir = _d37_os.path.join(_d37_os.path.dirname(_d37_os.path.abspath(__file__)), '..', 'src', 'mcp_server')
    _d37_sys.path.append(_d37_dir) if _d37_dir not in _d37_sys.path else None
    from local_env import load_dotenv  # noqa: E402  (.env + Secret Manager, local only)
    load_dotenv(os.path.join(ROOT, ".env"))
    from neo4j_connection import create_driver

    concepts, links, episodes = load_items(a.input)
    with create_driver() as d, d.session() as s:
        if a.write_tuples:
            return write_tuples(s, a.tenant)
        if a.rollback:
            r = s.run(ROLLBACK, tenant=a.tenant, tag=RESTORE_TAG).single()
            print(json.dumps({"rollback": {"links_removed": r["rels"] if r else 0, "nodes_removed": r["nodes"] if r else 0}}))
            return 0
        before = plan(s, a.tenant, concepts, links)
        print(json.dumps({"tenant": a.tenant, "episodes_in_input": episodes, "plan": before}, indent=1))
        if not a.apply:
            print("dry run: nothing written (pass --apply)")
            return 0
        for c in concepts:
            s.run(WRITE_CONCEPT, tenant=a.tenant, tag=RESTORE_TAG, **c)
        for l in links:
            s.run(WRITE_LINK, tenant=a.tenant, tag=RESTORE_TAG, **l)
        after = plan(s, a.tenant, concepts, links)
        print(json.dumps({"after": after}, indent=1))
        ok = (after["concepts"]["to_link"] == 0 and after["links"]["to_link"] == 0)
        print("restore complete" if ok else "restore incomplete: see 'after'")
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
