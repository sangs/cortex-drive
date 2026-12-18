"""Routing-catalog topic aliases (catalog clean-up 2026-12-03, decision D-28).

A bracket part becomes an alias only when one side is an acronym of the other; "AI Agent (OpenAI)" made "OpenAI" an
alias, so questions naming OpenAI could route to that topic. Expected values = every bracketed name in the
production catalog on 2026-12-02, with only "OpenAI" removed.
"""
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "src", "mcp_server"))

from entity_catalog import topic_aliases  # noqa: E402

EXPECTED = {
    "A2A (Application to Application)": ["A2A", "Application to Application"],
    "AI Agent (OpenAI)": ["AI Agent"],
    "BAML (Binding and Modeling Language)": ["BAML", "Binding and Modeling Language"],
    "Language Server Protocol (LSP)": ["LSP", "Language Server Protocol"],
    "Language models (LLMs)": ["LLMs", "Language models"],
    "Model Context Protocol (MCP)": ["MCP", "Model Context Protocol"],
    "RAG (Retrieval-Augmented Generation)": ["RAG", "Retrieval-Augmented Generation"],
    "Lakehouse Architectures": ["Lakehouse"],
    "Zero Trust Architecture": ["Zero Trust"],
}


class TopicAliasTest(unittest.TestCase):
    def test_production_names(self):
        for name, aliases in EXPECTED.items():
            self.assertEqual(topic_aliases(name), aliases, name)

    def test_bracket_without_acronym_is_not_an_alias(self):
        self.assertEqual(topic_aliases("Delta (airline)"), ["Delta"])
        self.assertNotIn("OpenAI", topic_aliases("AI Agent (OpenAI)"))

    def test_plain_names_unchanged(self):
        self.assertEqual(topic_aliases("Kafka"), [])
        self.assertEqual(topic_aliases("Graph Databases"), [])


if __name__ == "__main__":
    unittest.main()
