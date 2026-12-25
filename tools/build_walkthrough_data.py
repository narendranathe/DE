"""Build input tables and example calls from the same fixtures as the grader."""
import ast
import json
import sqlite3
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "docs" / "sprint"


def build(lesson):
    # Run only the repository's author-provided fixture, never learner text.
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript(lesson["sql"]["setup"])
        tables = []
        names = db.execute("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY rowid")
        for (name,) in names:
            quoted = '"' + name.replace('"', '""') + '"'
            result = db.execute(f'SELECT * FROM {quoted}')
            tables.append(dict(name=name, columns=[col[0] for col in result.description],
                               rows=result.fetchall()))
    calls = []
    for test in ast.parse(lesson["python"]["tests"]).body:
        if not isinstance(test, ast.Assert):
            raise ValueError("Expected a plain assertion")
        node = test.test
        if isinstance(node, ast.Compare):
            node = node.left
        if not isinstance(node, ast.Call) or "solve(" not in ast.unparse(node):
            raise ValueError(ast.unparse(test))
        calls.append("print(" + ast.unparse(node) + ")")
    return dict(tables=tables, calls=calls)


if __name__ == "__main__":
    lessons = json.loads((ROOT / "lessons.json").read_text(encoding="utf-8"))
    data = {item["day"]: build(item) for item in lessons}
    (ROOT / "samples.json").write_text(json.dumps(data, ensure_ascii=False) + "\n", encoding="utf-8")
