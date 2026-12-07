import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { applyMigrations, migrations } from "../src/workbench/migrations.ts";

export { applyMigrations, migrations };

export function pythonMigrations(
  paths: string[],
  setup = "PRAGMA foreign_keys = ON",
) {
  const script = `
import sqlite3, sys
from contextlib import closing
sys.path.insert(0, sys.argv[1])
import workbench_db

setup = sys.stdin.read()
for path in sys.argv[2:]:
    with closing(sqlite3.connect(path)) as database:
        database.row_factory = sqlite3.Row
        database.executescript(setup)
        foreign_keys = database.execute("PRAGMA foreign_keys").fetchone()
        workbench_db.apply_migrations(database)
        assert database.execute("PRAGMA foreign_keys").fetchone() == foreign_keys
        assert not database.execute("PRAGMA ignore_check_constraints").fetchone()[0]
`;
  const scripts = fileURLToPath(new URL("../../scripts", import.meta.url));
  const python = process.env.PYTHON?.trim() || "python3";
  execFileSync(python, ["-I", "-B", "-c", script, scripts, ...paths], {
    input: setup,
  });
}

export function migrationsThrough(version: number) {
  return migrations.filter((item) => item.version <= version);
}

export function openRaw(t: TestContext, path = ":memory:") {
  const database = new DatabaseSync(path);
  t.after(() => database.close());
  return database;
}

export function open(t: TestContext, path = ":memory:", selected = migrations) {
  const database = openRaw(t, path);
  applyMigrations(database, selected);
  return database;
}
