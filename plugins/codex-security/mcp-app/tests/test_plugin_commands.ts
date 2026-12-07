import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fixturePython } from "./support/python.ts";
import { createTemporaryDirectories } from "./support/temporary-directories.ts";

const plugin = join(import.meta.dirname, "../..");
const scripts = join(plugin, "scripts");
const temporary = createTemporaryDirectories(true);
after(() => temporary.cleanup());

function python(args: string[], input?: string | Buffer, env = process.env) {
  const result = spawnSync(fixturePython, args, {
    env,
    input,
    encoding: "utf8",
    maxBuffer: Infinity,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function success(result: ReturnType<typeof python>) {
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function isolated(script: string, ...args: string[]) {
  return success(python(["-I", join(scripts, script), ...args]));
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
  test(`${script} shows usage in an isolated interpreter`, () => {
    assert.match(isolated(script, "--help").stdout, /usage:/i);
  });
}

test("all plugin scripts import in one fresh interpreter", async () => {
  const modules = (await readdir(scripts))
    .filter((name) => name.endsWith(".py"))
    .map((name) => name.slice(0, -3))
    .sort();
  const program = `import importlib, sys
sys.path.insert(0, sys.argv[1])
for name in sys.argv[2:]:
    importlib.import_module(name)`;
  success(python(["-I", "-c", program, scripts, ...modules]));
});

test("the finalizer and validator complete the legacy example", async () => {
  const directory = await temporary.create("legacy-scan-");
  await cp(join(plugin, "examples/legacy-completed-scan"), directory, {
    recursive: true,
  });
  await unlink(join(directory, "report.md"));
  const args = ["--scan-dir", directory];
  const schema = ["--schema-dir", join(plugin, "schemas")];
  isolated("finalize_scan_contract.py", ...args, ...schema);
  assert.ok((await stat(join(directory, "exports/results.sarif"))).isFile());
  const result = isolated("validate_scan_contract.py", ...args);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.status, "valid");
  assert.equal(receipt.manifestPath, join(directory, "scan-manifest.json"));
  assert.equal(result.stderr, "");
});

const workspace = ["--workspace-id", "00000000-0000-4000-8000-000000000001"];
const contextFlag = "--user-context-s";
const invalid = Buffer.from([0xff]);
const standard = ["--mode", "standard"];
const create = ["create-workspace", ...workspace, contextFlag];

async function workbench() {
  const root = await temporary.create("context-");
  const state = join(root, "state");
  const target = join(root, "target");
  await mkdir(target);
  const location = ["--target-path", target];
  const scanRoot = ["--scan-root", join(root, "scans")];
  const env = {
    ...process.env,
    CODEX_SECURITY_STATE_DIR: state,
    CODEX_HOME: join(root, "codex-home"),
  };
  const run = (args: string[], input?: string | Buffer) =>
    python([join(scripts, "workbench_db.py"), ...args], input, env);
  return {
    state,
    target: [...location, "--scope", "."],
    launch: ["--thread-id", "thread-context", ...location, ...scanRoot],
    scanRoot,
    run,
    json: (args: string[], input?: string) =>
      JSON.parse(success(run(args, input)).stdout),
  };
}

for (const [extra, status, diagnostic] of [
  [[], 1, "UnicodeDecodeError"],
  [["--user-context="], 2, "not allowed with argument"],
  [["--unknown"], 2, "unrecognized arguments"],
  [["--help"], 0, ""],
] as const) {
  test(`create-workspace handles invalid stdin before opening state (${extra[0] ?? "stdin alone"})`, async () => {
    const { state, run } = await workbench();
    const result = run([...create, ...extra], invalid);
    assert.equal(result.status, status, result.stderr);
    assert.ok(result.stderr.includes(diagnostic), result.stderr);
    assert.ok(!existsSync(state));
  });
}

for (const [command, field, extra] of [
  ["start-prompt-only-scan", "scan", standard],
  ["start-headless-standard-scan", "scan", []],
  ["begin-deep-scan", "deepScan", []],
] as const) {
  test(`${command} preserves stdin line endings and Unicode`, async () => {
    const { launch, json } = await workbench();
    const context = "first\r\nsecond\rcafé";
    const input = ["--scope", ".", contextFlag, "--user-context-stdin"];
    const args = [command, ...launch, ...input, ...extra];
    assert.equal(json(args, context)[field].userContext, context);
  });
}

test("workspace context survives create, save and scan update", async () => {
  const { target, scanRoot, json } = await workbench();
  const created = "created\r\ncontext";
  const saved = "saved\rcontext";
  const updated = "updated\r\ncontext";
  const save = [
    "save-workspace",
    ...workspace,
    ...target,
    ...standard,
    contextFlag,
  ];
  assert.equal(json(create, created).userContext, created);
  assert.equal(json(save, saved).userContext, saved);
  const { scanId } = json(["start-scan", ...workspace, ...scanRoot]).results;
  const update = [
    "update-scan-context",
    "--scan-id",
    scanId,
    ...workspace,
    contextFlag,
  ];
  assert.equal(json(update, updated).scan.userContext, updated);
});

test("invalid stdin cannot change a joined deep scan", async (t) => {
  const { state, launch, run, json } = await workbench();
  const begin = ["begin-deep-scan", ...launch];
  json([...begin, "--model", "original-model"]);
  const result = run(
    [...begin, contextFlag, "--model", "changed-model"],
    invalid,
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /UnicodeDecodeError/);
  const db = new DatabaseSync(join(state, "workbench.sqlite3"), {
    readOnly: true,
  });
  t.after(() => db.close());
  const scans = db.prepare("SELECT model FROM scans").all();
  assert.equal(scans.length, 1);
  assert.equal(scans[0].model, "original-model");
});
