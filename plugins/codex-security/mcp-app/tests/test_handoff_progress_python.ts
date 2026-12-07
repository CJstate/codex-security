import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import {
  migrations,
  migrationsThrough,
  open,
  pythonMigrations,
} from "./workbench-database-fixture.ts";
import { createTemporaryDirectories } from "./support/temporary-directories.ts";

const temporary = createTemporaryDirectories(true);
after(() => temporary.cleanup());

async function history(t: TestContext, version: number, foreignKeys = false) {
  const dir = await temporary.create("workbench-repair-");
  const path = join(dir, "history.sqlite3");
  const db = open(t, path, migrationsThrough(version));
  const pragma = `PRAGMA foreign_keys = ${Number(foreignKeys)}`;
  db.exec(pragma);
  function upgrade(seed: string) {
    // Exercise the migrator's commit of the caller's pending writes.
    pythonMigrations([path], `${pragma}; BEGIN; ${seed}`);
    const names = rows("SELECT version, name FROM schema_migrations");
    assert.partialDeepStrictEqual(Object.fromEntries(names), {
      12: "scan continuation threads",
      13: "scan scope file counts",
      18: "clear legacy delivered handoff claims",
      19: "persist setup workspace preference",
      20: "phase-specific scan progress",
      21: "current scan preflight state",
      22: "replayable scan launch recipes",
    });
  }
  const rows = (sql: string) => db.prepare(sql).all().map(Object.values);
  return { db, upgrade, rows };
}

const scanColumns = `id, workspace_id, scan_dir, status, started_at, created_at, updated_at,
  target_path, target_revision, scope, mode, phase`;
const scanDefaults =
  "'/legacy/target', 'legacy-revision', '.', 'standard', 'discovery'";
const insertWorkspace = "INSERT INTO workspaces (id, created_at, updated_at)";
const legacyScan = `${insertWorkspace} VALUES ('legacy-workspace', 'then', 'then');
  INSERT INTO scans (${scanColumns})
    VALUES ('legacy-scan', 'legacy-workspace', '/legacy/scan', 'running', 'then', 'then', 'then', ${scanDefaults});`;

test("restores missing handoff fields over newer receipts", async (t) => {
  const { db, upgrade } = await history(t, 8);
  upgrade(`DELETE FROM schema_migrations WHERE version IN (4, 5);
    ALTER TABLE scans DROP COLUMN handoff_claimed_at;
    ALTER TABLE scans DROP COLUMN handoff_claim_token;
    ALTER TABLE finding_remediation_attempts DROP COLUMN pending_action_claimed_at;
    ALTER TABLE finding_remediation_attempts DROP COLUMN pending_action_claim_token;`);
  db.exec(`SELECT handoff_claimed_at, handoff_claim_token FROM scans;
    SELECT pending_action_claimed_at, pending_action_claim_token FROM finding_remediation_attempts;`);
});

test("clears delivered claims once and preserves pending claims", async (t) => {
  const { upgrade, rows } = await history(t, 18);
  const claims =
    "SELECT handoff_claimed_at, handoff_claim_token FROM scans ORDER BY id";
  const pending = ["then", "claim-pending"];
  upgrade(`UPDATE schema_migrations SET name = 'scan target summaries' WHERE version = 18;
    ${insertWorkspace} VALUES ('delivered', 'then', 'then'), ('pending', 'then', 'then');
    INSERT INTO scans (${scanColumns}, handoff_status, handoff_claimed_at, handoff_claim_token)
      SELECT id, id, '/' || id, 'running', 'then', 'then', 'then', ${scanDefaults},
        id, 'then', 'claim-' || id FROM workspaces;`);
  assert.deepEqual(rows(claims), [[null, null], pending]);
  upgrade(`UPDATE scans SET handoff_claimed_at = 'today', handoff_claim_token = 'current'
    WHERE id = 'delivered'`);
  assert.deepEqual(rows(claims), [["today", "current"], pending]);
});

const phase = migrations[19].statements.join("\n");
const preflight = migrations[20].statements.join("\n");
const missingColumns = `INSERT INTO schema_migrations VALUES
  (19, 'structured scan guidance context', 'then'),
  (20, 'retain superseded scan lifecycle requests', 'then'),
  (21, 'scan progress projection and activity', 'then');`;
const savedCounts = `${phase}
  UPDATE scan_progress SET phase_items_total = 8, phase_items_completed = 3, phase_progress_unit = 'checks';
  INSERT INTO schema_migrations VALUES
    (19, 'idempotent scan lifecycle requests', 'then'),
    (20, 'threat model publication receipts', 'then'),
    (21, 'deep coordinator manifest receipts', 'then');`;
const earlyReceipts = `${phase}
  ${preflight}
  INSERT INTO schema_migrations VALUES
    (12, 'phase-specific scan progress', 'preview'),
    (13, 'current scan preflight state', 'preview');
  UPDATE scan_progress SET phase_items_total = 5, phase_items_completed = 2, phase_progress_unit = 'checks',
    preflight_checks_total = 6, preflight_checks_completed = 4;`;
for (const [layout, version, seed, counts] of [
  ["missing columns", 18, missingColumns, [0, 0, null, 0, 0]],
  ["saved counts", 18, savedCounts, [8, 3, "checks", 0, 0]],
  ["preview receipts", 11, earlyReceipts, [5, 2, "checks", 6, 4]],
] as const) {
  test(`repairs progress with ${layout}`, async (t) => {
    const { db, upgrade, rows } = await history(t, version);
    upgrade(`${legacyScan}
      INSERT INTO scan_progress (scan_id, updated_at) VALUES ('legacy-scan', 'then');
      ${seed}`);
    if (version === 18) {
      upgrade(`INSERT INTO setup_preferences (singleton, skip_setup_ui, updated_at)
        VALUES (1, 1, 'then')`);
      assert.deepEqual(rows("SELECT skip_setup_ui FROM setup_preferences"), [
        [1],
      ]);
    }
    const progress = `SELECT phase_items_total, phase_items_completed, phase_progress_unit,
      preflight_checks_total, preflight_checks_completed, preflight_issues_json, scope_file_count
      FROM scan_progress`;
    assert.deepEqual(rows(progress), [[...counts, "[]", null]]);
    assert.deepEqual(rows("SELECT continuation_thread_id FROM scans"), [
      [null],
    ]);
    const invalid = "UPDATE scan_progress SET phase_progress_unit = 'invalid'";
    assert.throws(() => db.exec(invalid), /CHECK constraint failed/u);
  });
}

test("detaches the child after recipe repair and parent deletion", async (t) => {
  const { db, upgrade, rows } = await history(t, 21, true);
  upgrade(`INSERT INTO schema_migrations VALUES (22, 'dynamic scan execution profiles', 'then');
    ${legacyScan}
    UPDATE scans SET status = 'complete'`);
  const recipe = rows("SELECT recipe_json, parent_scan_id FROM scans");
  assert.deepEqual(recipe, [[null, null]]);
  db.exec(`BEGIN;
    INSERT INTO scans (${scanColumns}, parent_scan_id)
    VALUES ('child', 'legacy-workspace', '/child', 'running', 'now', 'now', 'now', ${scanDefaults}, 'legacy-scan');
    DELETE FROM scans WHERE id = 'legacy-scan';
    COMMIT;`);
  const child = rows("SELECT id, parent_scan_id FROM scans");
  assert.deepEqual(child, [["child", null]]);
});
