import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { workbenchArgs } from "../src/workbench-arguments.ts";
import {
  createWorkbenchFixture,
  scripts,
} from "./workbench-command-fixture.ts";
import { fixturePython } from "./support/python.ts";
import { createTemporaryDirectories } from "./support/temporary-directories.ts";

const plugin = dirname(scripts);
const temporary = createTemporaryDirectories(true);
after(() => temporary.cleanup());
const exec = promisify(execFile);

function isolated(...args: string[]) {
  return exec(fixturePython, ["-I", "-X", "utf8", ...args], { cwd: scripts });
}

for (const script of [
  "deep_scan_config.py",
  "finalize_scan_contract.py",
  "snapshot_sqlite.py",
  "threat_model_projection.py",
  "validate_scan_contract.py",
  "workbench_db.py",
  "workbench_publication.py",
]) {
  test(`${script} shows usage in an isolated interpreter`, async () => {
    assert.match((await isolated(script, "--help")).stdout, /usage:/i);
  });
}

test("all plugin scripts import in one fresh interpreter", async () => {
  const program = `import importlib, sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
for script in sorted(Path(sys.argv[1]).glob("*.py")):
    importlib.import_module(script.stem)`;
  await isolated("-c", program, scripts);
});

test("the finalizer and validator complete the legacy example", async () => {
  const directory = await temporary.create("legacy-scan-");
  await cp(join(plugin, "examples/legacy-completed-scan"), directory, {
    recursive: true,
  });
  await unlink(join(directory, "report.md"));
  const args = ["--scan-dir", directory];
  const schema = ["--schema-dir", join(plugin, "schemas")];
  await isolated("finalize_scan_contract.py", ...args, ...schema);
  assert.ok((await stat(join(directory, "exports/results.sarif"))).isFile());
  const result = await isolated("validate_scan_contract.py", ...args);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.status, "valid");
  assert.equal(receipt.manifestPath, join(directory, "scan-manifest.json"));
  assert.equal(result.stderr, "");
});

const workspaceId = "00000000-0000-4000-8000-000000000001";
// Exercise argparse's abbreviated flag as well as the full --user-context-stdin.
const workspace = { workspaceId, userContextS: true };
const invalid = Buffer.from([0xff]);

for (const [extra, code, stderr] of [
  [[], 1, /UnicodeDecodeError/],
  [["--user-context="], 2, /not allowed with argument/],
  [["--unknown"], 2, /unrecognized arguments/],
  [["--help"], 0],
] as const) {
  test(`create-workspace handles invalid stdin before opening state (${extra[0] ?? "stdin alone"})`, async (t) => {
    const { state, runWorkbench } = await createWorkbenchFixture(t);
    const args = workbenchArgs("create-workspace", workspace);
    const result = runWorkbench([...args, ...extra], invalid, "text");
    if (code === 0) assert.match(await result, /usage:/i);
    else await assert.rejects(result, { code, stderr });
    await assert.rejects(stat(state), { code: "ENOENT" });
  });
}

for (const [name, field, mode] of [
  ["start-prompt-only-scan", "scan", "standard"],
  ["start-headless-standard-scan", "scan"],
  ["begin-deep-scan", "deepScan"],
] as const) {
  test(`${name} preserves stdin line endings and Unicode`, async (t) => {
    const { request, command } = await createWorkbenchFixture(t);
    const context = "first\r\nsecond\rcafé";
    const stdin = { userContextS: true, userContextStdin: true };
    const fields = { ...request, mode, ...stdin };
    const result = await command(name, fields, context);
    assert.equal(result[field].userContext, context);
  });
}

test("workspace context survives create, save and scan update", async (t) => {
  const { targetPath, scanRoot, command } = await createWorkbenchFixture(t);
  const created = "created\r\ncontext";
  const saved = "saved\rcontext";
  const updated = "updated\r\ncontext";
  const setup = { ...workspace, targetPath, scope: ".", mode: "standard" };
  const first = await command("create-workspace", workspace, created);
  assert.equal(first.userContext, created);
  const second = await command("save-workspace", setup, saved);
  assert.equal(second.userContext, saved);
  const { results } = await command("start-scan", { workspaceId, scanRoot });
  const fields = { scanId: results.scanId, ...workspace };
  const { scan } = await command("update-scan-context", fields, updated);
  assert.equal(scan.userContext, updated);
});

test("invalid stdin cannot change a joined deep scan", async (t) => {
  const { request, command, openDatabase } = await createWorkbenchFixture(t);
  await command("begin-deep-scan", { ...request, model: "original-model" });
  const changed = { ...request, model: "changed-model", userContextS: true };
  await assert.rejects(command("begin-deep-scan", changed, invalid), {
    code: 1,
    stderr: /UnicodeDecodeError/,
  });
  const scans = openDatabase().prepare("SELECT model FROM scans").all();
  assert.equal(scans.length, 1);
  assert.equal(scans[0].model, "original-model");
});
