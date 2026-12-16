"""Loads authz_engine.json, the contract shared with the gateway (cortex-gateway/config/authz_engine.json; a test asserts they are equal)."""
import json
import os

with open(os.path.join(os.path.dirname(__file__), "authz_engine.json"), encoding="utf-8") as _f:
    CFG: dict = json.load(_f)
