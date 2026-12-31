import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from uuid import UUID

from codex_handoff.catalog import catalog

A, B, C, D, E = (str(UUID(int=i)) for i in range(1, 6))


class FamilyTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)

    def read(self, columns, rows, edges=None):
        with closing(sqlite3.connect(self.home / "state_5.sqlite")) as con:
            con.execute(f"CREATE TABLE threads({columns})")
            placeholders = ",".join("?" for _ in rows[0])
            con.executemany(f"INSERT INTO threads VALUES({placeholders})", rows)
            if edges is not None:
                con.execute("CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status)")
                con.executemany("INSERT INTO thread_spawn_edges VALUES(?,?,'closed')", edges)
            con.commit()
        entries, warnings = catalog(self.home)
        self.assertFalse(warnings)
        return {tid: (e.agent, e.parent, e.root) for tid, e in entries.items()}

    def test_same_title_does_not_link_main_threads(self):
        families = self.read("id,title,source", [
            (A, "shared", "cli"), (B, "shared", '{"other":"subagent"}'),
            (C, "shared", "vscode"), (D, "different", "cli"),
        ], [(A, C), (C, D)])
        self.assertEqual(families, {A: (False, "", A), B: (False, "", B),
                                    C: (True, A, A), D: (True, C, A)})

    def test_source_only_nested_and_unknown_internal_tasks(self):
        families = self.read("id,source", [
            (D, json.dumps({"subagent": {"thread_spawn": {"parent_thread_id": B}}})),
            (C, json.dumps({"subagent": {"other": "internal"}})),
            (B, json.dumps({"subagent": {"threadSpawn": {"parentThreadId": A}}})),
            (A, "cli"), (E, "subagent"),
        ])
        self.assertEqual(families, {A: (False, "", A), B: (True, A, A), D: (True, B, A),
                                    C: (True, "", ""), E: (True, "", "")})

    def test_sparse_metadata_and_invalid_source(self):
        families = self.read("id,agent_path,agent_nickname,agent_role,thread_source,source", [
            (A, "/root", None, None, "user", None),
            (B, "/root/child", None, None, None, None),
            (C, None, "helper", None, None, None),
            (D, None, None, "reviewer", None, '{"subagent":'),
            (E, None, None, None, "subagent", '{"subagent":{"parent_thread_id":[]}}'),
        ])
        self.assertEqual(families[A], (False, "", A))
        for tid in (B, C, D, E):
            self.assertEqual(families[tid], (True, "", ""))

    def test_archived_and_missing_ancestors(self):
        missing = str(UUID(int=6))
        families = self.read("id,archived", [(A, 1), (B, 1), (D, "0"), (E, 0)],
                             [(A, B), (B, C), (C, D), (missing, E)])
        self.assertEqual(families, {D: (True, C, A), E: (True, missing, "")})

    def test_attachment_is_only_used_for_explicit_agents(self):
        families = self.read("id,thread_source,attached_thread_parent_id", [
            (A, None, None), (B, "user", A), (C, "subagent", B),
            (D, json.dumps({"subAgent": {"threadSpawn": {"parentThreadId": C}}}), None),
        ])
        self.assertEqual(families, {A: (False, "", A), B: (False, "", B),
                                    C: (True, B, B), D: (True, C, B)})

    def test_cycles_and_conflicting_parent_records(self):
        families = self.read("id,parent_thread_id", [(A, None), (B, A), (C, D), (D, C), (E, E)],
                             [(A, B), (C, B)])
        self.assertEqual(families, {A: (False, "", A), B: (True, "", ""),
                                    C: (True, D, ""), D: (True, C, ""), E: (True, E, "")})

    def test_archived_and_missing_children_with_live_locks_are_still_children(self):
        self.read("id,archived,title", [(A, 0, "main"), (B, 1, "private")], [(A, B), (A, C)])
        entries, _ = catalog(self.home, locked={B, C})
        for tid in (B, C):
            self.assertTrue(entries[tid].agent)
            self.assertEqual(entries[tid].root, A)
            self.assertEqual(entries[tid].title, "")
        self.assertEqual(set(catalog(self.home)[0]), {A})

    def test_old_index_without_database(self):
        path = self.home / "session_index.jsonl"
        path.write_text("".join(json.dumps({"id": tid, "thread_name": "same"}) + "\n"
                                for tid in (A, B, A)))
        entries, warnings = catalog(self.home)
        self.assertFalse(warnings)
        self.assertEqual({tid: e.root for tid, e in entries.items()}, {A: A, B: B})
