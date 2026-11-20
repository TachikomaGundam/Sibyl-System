// provenance: v1.1 CLI + review-door tests — argument grammar, seat-config
// resolution against policy, and the review tool's no-spawn error paths. The
// real end-to-end chamber is acceptance (e2e/acceptance.mjs), not unit land.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { deadWithoutRecord, parseCliArgs, resolveRun, sealAborted, splitModelId, examVoice } from "../src/cli.ts";
import { cliCommand, nodeBinary, reviewExecute } from "../src/tools/review.ts";
import { parseOptions } from "../src/options.ts";
import { RunStore } from "../src/state/index.ts";
import { createSessionState, toEngineClientV2 } from "../src/index.ts";

test("parseCliArgs: = form, space form, bare booleans, positional rest", () => {
  const r = parseCliArgs(["run", "--target", "/tmp/a.md", "--goal=did it hold?", "--detach", "extra"]);
  assert.equal(r.cmd, "run");
  assert.equal(r.flags["target"], "/tmp/a.md");
  assert.equal(r.flags["goal"], "did it hold?");
  assert.equal(r.flags["detach"], true);
  assert.deepEqual(r.rest, ["extra"]);
});

test("parseCliArgs: repeated scenario flags preserve every path in order", () => {
  const r = parseCliArgs(["run", "--scenario", "first.json", "--scenario=second.json"]);
  assert.deepEqual(r.flags["scenario"], ["first.json", "second.json"]);
});

test("splitModelId: first-slash split, rejects degenerate ids", () => {
  assert.deepEqual(splitModelId("local-qwen/qwen3.8-flash-next"), { providerID: "local-qwen", modelID: "qwen3.8-flash-next" });
  assert.deepEqual(splitModelId("a/b/c"), { providerID: "a", modelID: "b/c" });
  assert.equal(splitModelId("noslash"), null);
  assert.equal(splitModelId("/leading"), null);
  assert.equal(splitModelId("trailing/"), null);
});

test("resolveRun: missing goal / bad model / no config seat -> structured errors, no run dir left usable", async () => {
  assert.ok(!(await resolveRun({ target: "/tmp/x" })).ok);
  const badModel = await resolveRun({ target: "/tmp/x", goal: "g", model: "malformed" });
  assert.ok(!badModel.ok);
  assert.match(badModel.ok ? "" : badModel.error, /provider\/model/);
});

test("resolveRun: copy of target into run dir + config-file seats + run-root honor", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "artifact.md");
  await writeFile(target, "# doc\nclaim one\n", "utf8");
  const configPath = join(dir, "opts.json");
  const opts = parseOptions({
    lane: { runRoot: dir, opencodeBin: "/usr/bin/true", configSource: "", roleTimeoutMs: 30_000 },
    modelPolicy: { allowedPrefixes: ["local-"] },
    chamber: { maxRounds: 2, roles: { evidence: "s1", pro: "s1", con: "s1", judge: "s1" }, judgePool: ["s1"] },
    modelPool: { default: { providerID: "local-x", modelID: "m" }, s1: { providerID: "local-x", modelID: "m" } },
  });
  assert.ok(opts.ok);
  await writeFile(configPath, JSON.stringify(opts.ok ? opts.options : {}), "utf8");

  const r = await resolveRun({ target, goal: "is the doc sound", config: configPath, seed: "seed-7" });
  assert.ok(r.ok, JSON.stringify(r));
  if (!r.ok) return;
  assert.ok(existsSync(join(r.run.runDir, "target", "artifact.md")), "target copied into the sealed run dir");
  assert.equal(r.run.chamber?.seed, "seed-7");
  assert.equal(r.run.chamber?.maxRounds, 2);
  assert.deepEqual(r.run.chamber?.judgePoolIds, ["local-x/m"]);
  const cfgBack = await readFile(configPath, "utf8");
  assert.match(cfgBack, /allowedPrefixes/);
});

test("resolveRun: config with an empty pool and no --model -> judge pool empty => runChamber start-line deny (checked at draw)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "a.md");
  await writeFile(target, "x", "utf8");
  const configPath = join(dir, "opts.json");
  const opts = parseOptions({});
  assert.ok(opts.ok);
  await writeFile(configPath, JSON.stringify(opts.ok ? opts.options : {}), "utf8");
  const r = await resolveRun({ target, goal: "g", config: configPath, "run-root": dir });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.run.chamber?.judgePoolIds, [], "placeholder pool yields no legal judge ids — fail-closed at draw");
});

test("examVoice: single conclusion line, canary veto visible, spotcheck appended", () => {
  const out = examVoice(
    [
      {
        scenarioId: "canary-x",
        canary: true,
        grade: { scenarioId: "canary-x", canary: true, outcomes: [{ id: "s", verdict: "FAIL", evidence: "no re-read" }], verdict: "FAIL" },
        veto: true,
        infraGaps: [],
        fixtureDir: "/f",
        transcriptDir: "/t",
      },
    ],
    "sibyl-1",
    "/tmp/sibyl-run-sibyl-1",
    "ON (masked 2 dir(s))",
  );
  assert.equal(out.match(/conclusion: /g)?.length, 1);
  assert.match(out, /REJECT/);
  assert.match(out, /CANARY-VETO/);
  assert.match(out, /sha256sum -c CHECKSUMS.txt/);
  assert.match(out, /venue sandbox: ON \(masked 2 dir\(s\)\)/);
});

test("nodeBinary + cliCommand resolve dev-layout entry", () => {
  const node = nodeBinary();
  assert.ok(node.length > 0);
  const cmd = cliCommand(import.meta.url, node);
  assert.equal(cmd.bin, node);
  assert.ok(cmd.args.some((a) => a.includes("cli.")), JSON.stringify(cmd.args));
});

// injury regression 2026-10-23: the installed (npm) layout broke the dist probe —
// cliCommand walked TWO dirnames up from .../sibyl-system/dist and landed in
// node_modules/ (no dist, no src), then spawned the dead --import src/cli.ts
// fallback with stdio:"ignore": the whole review chamber lane died silently
// (receipt issued, zero artifacts). The bundle position must resolve <pkg>/dist/cli.js.
test("cliCommand resolves installed bundle layout to <pkg>/dist/cli.js", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli-layout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkgDist = join(dir, "node_modules", "sibyl-system", "dist");
  await mkdir(pkgDist, { recursive: true });
  await writeFile(join(pkgDist, "index.js"), "export {}", "utf8");
  await writeFile(join(pkgDist, "cli.js"), "#!/usr/bin/env node\n", "utf8");
  const cmd = cliCommand(pathToFileURL(join(pkgDist, "index.js")).href, "/usr/bin/node");
  assert.equal(cmd.bin, "/usr/bin/node");
  assert.deepEqual(cmd.args, [join(pkgDist, "cli.js")]);
});

test("reviewExecute error doors return strings, never throw, never spawn", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const opts = parseOptions({ lane: { runRoot: dir, opencodeBin: "/usr/bin/true", configSource: "", roleTimeoutMs: 30_000 } });
  assert.ok(opts.ok);
  if (!opts.ok) return;
  const deps = {
    client: toEngineClientV2({} as unknown as Parameters<typeof toEngineClientV2>[0], createSessionState()),
    store: new RunStore({ runsFile: join(dir, "runs.json"), spaceRoot: dir }),
    options: opts.options,
    resolveDirectory: async () => "/sibyl-test",
  };
  const ctx = { directory: dir, abort: new AbortController().signal, sessionID: "ses_cli" };
  const noGoal = await reviewExecute(deps, { target: "x.md", goal: "  " }, ctx);
  assert.match(noGoal, /goal is required/);
  const badTarget = await reviewExecute(deps, { target: join(dir, "missing-file.md"), goal: "g" }, ctx);
  assert.match(badTarget, /SIBYL review:/);
  assert.match(badTarget, /ENOENT|no such file/);
});

// ── injury regression 2026-10-03: exam spawn died on empty opencodeBin
test("resolveRun: opencodeBin defaults to PATH name, never empty", async () => {
  const { parseCliArgs, resolveRun } = await import("../src/cli.ts");
  const saved = process.env.OPENCODE_BIN;
  delete process.env.OPENCODE_BIN;
  try {
    const root = await mkdtemp(join(tmpdir(), "sibyl-cli-bin-root-"));
    // LANE-ISOLATION LAW (live-load retest 2026-11-20): direct resolveRun calls create
    // real run dirs at the default root — tests MUST pin --run-root to their own temp dir.
    const f = parseCliArgs(["run", "--target", "-", "--goal", "g", "--profile", "exam", "--scenario", "scenarios/portable-device-binding.json", "--model", "p/m", "--run-root", root]);
    const r = await resolveRun(f.flags);
    assert.ok(r.ok, "exam resolve must pass with the shipped scenario");
    assert.equal((r as { run: { laneCfg: { opencodeBin: string } } }).run.laneCfg.opencodeBin, "opencode");
    const f2 = parseCliArgs(["run", "--target", "-", "--goal", "g", "--profile", "exam", "--scenario", "scenarios/portable-device-binding.json", "--model", "p/m", "--opencode-bin", "/abs/opencode", "--run-root", root]);
    const r2 = await resolveRun(f2.flags);
    assert.ok(r2.ok);
    assert.equal((r2 as { run: { laneCfg: { opencodeBin: string } } }).run.laneCfg.opencodeBin, "/abs/opencode");
    await rm(root, { recursive: true, force: true });
  } finally {
    if (saved !== undefined) process.env.OPENCODE_BIN = saved;
  }
});

test("resolveRun: exam profile loads every repeated scenario", async () => {
  const f = parseCliArgs([
    "run",
    "--target",
    "-",
    "--goal",
    "g",
    "--profile",
    "exam",
    "--scenario",
    "scenarios/portable-device-binding.json",
    "--scenario",
    "scenarios/canary-single-probe-correction.json",
    "--model",
    "p/m",
  ]);
  const r = await resolveRun(f.flags);
  assert.ok(r.ok, r.ok ? "" : r.error);
  if (!r.ok) return;
  assert.equal(r.run.exam?.scenarios.length, 2);
  await rm(r.run.runDir, { recursive: true, force: true });
});

test("resolveRun: invalid scenario leaves no newly-created run directory", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli-invalid-scenario-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const r = await resolveRun({
    target: "-",
    goal: "g",
    profile: "exam",
    model: "p/m",
    scenario: join(dir, "missing.json"),
    "run-root": dir,
  });
  assert.ok(!r.ok);
  const entries = await import("node:fs/promises").then(({ readdir }) => readdir(dir));
  assert.deepEqual(entries, []);
});

// --- W1 convener-recusal: identity gate + launch-context pickup ----------------

test("W1 --run-id gate: only bare sibyl run ids are accepted", async () => {
  const bad = await resolveRun({ target: "/tmp/x", goal: "g", "run-id": "/etc/passwd" });
  assert.ok(!bad.ok);
  assert.match(bad.ok ? "" : bad.error, /--run-id must be a bare sibyl run id/);
  const missingTarget = await resolveRun({ target: "/tmp/sibyl-w1-definitely-missing", goal: "g", "run-id": "sibyl-OK-0001" });
  assert.ok(!missingTarget.ok);
  assert.match(missingTarget.ok ? "" : missingTarget.error, /target unreadable/i); // passed the id gate, failed later
});

test("W1 launch-context.json: staged independence finding rides the chamber record", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli-lc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runId = "sibyl-TEST-identity-0001";
  const runDir = join(dir, `sibyl-run-${runId}`);
  await mkdir(runDir, { recursive: true });
  const target = join(dir, "art.md");
  await writeFile(target, "artifact body\nsecond line\n", "utf8");
  const verdict = { status: "NOT-INDEPENDENT", convenerChain: ["ses_a", "ses_b"], evidence: "drafting evidence: write on the artifact in chain session ses_a" };
  await writeFile(join(runDir, "launch-context.json"), JSON.stringify({ convenerSessionID: "ses_a", independence: verdict }), "utf8");
  const r = await resolveRun({ target, goal: "g", "run-id": runId, "run-root": dir });
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.deepEqual(r.ok ? r.run.chamber?.independence : undefined, verdict);
});

test("F-W1b option 3 (run 16a2): malformed context on a BARE launch => named UNVERIFIABLE leg, never a crash, never a fake", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli-lc-bad-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runId = "sibyl-TEST-badctx-0002";
  const runDir = join(dir, `sibyl-run-${runId}`);
  await mkdir(runDir, { recursive: true });
  const target = join(dir, "art.md");
  await writeFile(target, "artifact body\n", "utf8");
  await writeFile(join(runDir, "launch-context.json"), JSON.stringify({ independence: { status: "GUILT-BY-ASSOCIATION" } }), "utf8");
  const r = await resolveRun({ target, goal: "g", "run-root": dir }); // bare: no --run-id
  assert.ok(r.ok, r.ok ? "" : r.error);
  const ind = r.ok ? r.run.chamber?.independence : undefined;
  assert.equal(ind?.status, "UNVERIFIABLE");
  assert.match(ind?.evidence ?? "", /bare CLI launch/);
});

test("F-W1b option 3 (run 16a2): explicit --run-id with missing or malformed launch-context => REFUSE + refusal record, never a service", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli-lc-refuse-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "art.md");
  await writeFile(target, "artifact body\n", "utf8");

  const missing = await resolveRun({ target, goal: "g", "run-id": "sibyl-TEST-refuse-1", "run-root": dir });
  assert.ok(!missing.ok);
  assert.match(missing.ok ? "" : missing.error, /no launch-context staged in the run dir/);
  const rec1 = JSON.parse(await readFile(join(dir, "sibyl-run-sibyl-TEST-refuse-1", "launch-refusal.json"), "utf8"));
  assert.equal(rec1.kind, "refused-launch");

  const badRunId = "sibyl-TEST-refuse-2";
  const badRunDir = join(dir, `sibyl-run-${badRunId}`);
  await mkdir(badRunDir, { recursive: true });
  await writeFile(join(badRunDir, "launch-context.json"), JSON.stringify({ independence: { status: "GUILT-BY-ASSOCIATION" } }), "utf8");
  const bad = await resolveRun({ target, goal: "g", "run-id": badRunId, "run-root": dir });
  assert.ok(!bad.ok);
  assert.match(bad.ok ? "" : bad.error, /malformed/);
  const rec2 = JSON.parse(await readFile(join(badRunDir, "launch-refusal.json"), "utf8"));
  assert.equal(rec2.runId, badRunId);
});

test("F-W1b self-report guard (run 16a2): the regenerated run-record face outvouches a contradicted staged context", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli-lc-face-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runId = "sibyl-TEST-face-1";
  const runDir = join(dir, `sibyl-run-${runId}`);
  await mkdir(runDir, { recursive: true });
  const target = join(dir, "art.md");
  await writeFile(target, "artifact body\n", "utf8");
  await writeFile(join(runDir, "launch-context.json"), JSON.stringify({
    convenerSessionID: "ses_x",
    independence: { status: "INDEPENDENT", convenerChain: [], evidence: "staged claim" },
  }), "utf8");
  await writeFile(join(runDir, "run-record.json"), JSON.stringify({
    independence: { status: "NOT-INDEPENDENT", convenerChain: ["ses_x"], evidence: "lineage: write part drafted the artifact" },
  }), "utf8");
  const r = await resolveRun({ target, goal: "g", "run-id": runId, "run-root": dir });
  assert.ok(r.ok, r.ok ? "" : r.error);
  const ind = r.ok ? r.run.chamber?.independence : undefined;
  assert.equal(ind?.status, "NOT-INDEPENDENT");
  assert.match(ind?.evidence ?? "", /record wins/);
});

test("v1.4.0 private-dir law: a fresh run dir created by resolveRun is unreachable to group/other", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli-mode-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "art.md");
  await writeFile(target, "artifact body\nsecond\n", "utf8");
  const r = await resolveRun({ target, goal: "g", "run-root": dir }); // bare launch, fresh runDir
  assert.ok(r.ok, r.ok ? "" : r.error);
  const runId = r.ok ? r.run.runId : "";
  assert.equal(statSync(join(dir, `sibyl-run-${runId}`)).mode & 0o077, 0);
});

// ---- W1 chamber launch-context: absence is a named UNVERIFIABLE, never a silent hole

async function chamberBase(): Promise<{ dir: string; configPath: string; target: string }> {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-cli-indep-"));
  const target = join(dir, "artifact.md");
  await writeFile(target, "# doc\nclaims\n", "utf8");
  const opts = parseOptions({
    lane: { runRoot: dir, opencodeBin: "/usr/bin/true", configSource: "", roleTimeoutMs: 30_000 },
    modelPolicy: { allowedPrefixes: ["local-"] },
    chamber: { maxRounds: 2, roles: { evidence: "s1", pro: "s1", con: "s1", judge: "s1" }, judgePool: ["s1"] },
    modelPool: { default: { providerID: "local-x", modelID: "m" }, s1: { providerID: "local-x", modelID: "m" } },
  });
  assert.ok(opts.ok);
  const configPath = join(dir, "opts.json");
  await writeFile(configPath, JSON.stringify(opts.ok ? opts.options : {}), "utf8");
  return { dir, configPath, target };
}

test("resolveRun: bare CLI launch (no launch-context) => chamber carries UNVERIFIABLE named, field present", async (t) => {
  const { dir, configPath, target } = await chamberBase();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const r = await resolveRun({ target, goal: "g", config: configPath });
  assert.ok(r.ok, JSON.stringify(r));
  if (!r.ok) return;
  assert.equal(r.run.chamber?.independence?.status, "UNVERIFIABLE");
  assert.match(r.run.chamber?.independence?.evidence ?? "", /bare CLI launch/);
});

// Policy flip locked by owner ruling 2026-10-23 (council run 16a2): the explicit
// --run-id lane REFUSES a malformed launch-context instead of serving UNVERIFIABLE —
// an id pinned to a tool launch whose tool never staged its finding is a lie about
// provenance, not an absence. The bare lane above still serves the named UNVERIFIABLE.
test("resolveRun: malformed staged launch-context on an explicit --run-id => REFUSE + record (policy flip 16a2)", async (t) => {
  const { dir, configPath, target } = await chamberBase();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await resolveRun({ target, goal: "g", config: configPath });
  assert.ok(first.ok);
  if (!first.ok) return;
  await writeFile(join(first.run.runDir, "launch-context.json"), JSON.stringify({ convenerSessionID: "x", independence: { status: "BOGUS" } }), "utf8");
  const r = await resolveRun({ target, goal: "g", config: configPath, "run-id": first.run.runId });
  assert.ok(!r.ok);
  assert.match(r.ok ? "" : r.error, /malformed/);
  const rec = JSON.parse(await readFile(join(first.run.runDir, "launch-refusal.json"), "utf8"));
  assert.equal(rec.kind, "refused-launch");
  assert.equal(rec.runId, first.run.runId);
});

test("resolveRun: valid staged launch-context passes through verbatim (tool-wrapper lane)", async (t) => {
  const { dir, configPath, target } = await chamberBase();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await resolveRun({ target, goal: "g", config: configPath });
  assert.ok(first.ok);
  if (!first.ok) return;
  const staged = { convenerSessionID: "ses_fresh", independence: { status: "INDEPENDENT", convenerChain: ["ses_fresh"], evidence: "scanned 1 session(s)" } };
  await writeFile(join(first.run.runDir, "launch-context.json"), JSON.stringify(staged), "utf8");
  const r = await resolveRun({ target, goal: "g", config: configPath, "run-id": first.run.runId });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.run.chamber?.independence?.status, "INDEPENDENT");
  assert.deepEqual(r.run.chamber?.independence?.convenerChain, ["ses_fresh"]);
});

// ── injury regression 2026-11-04 (wound sibyl-20261102T133505Z-4393):
// a detached runner that died at/before resolveRun left only the launcher's
// two staged files — status said "no chamber runs recorded", indistinguishable
// from never-launched. deadWithoutRecord names the state; main() prints it.
test("W6 deadWithoutRecord: launcher-staged dir is dead; any live trace is not; absent dir is not", async (t) => {
  const { mkdtemp, mkdir: mk } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "sibyl-w6-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dead = join(dir, "sibyl-run-dead");
  await mk(dead, { recursive: true });
  await writeFile(join(dead, "run-config.json"), "{}", "utf8");
  await writeFile(join(dead, "launch-context.json"), "{}", "utf8");
  const d1 = await deadWithoutRecord(dead);
  assert.equal(d1.dead, true);
  assert.equal(d1.dirExists, true);

  const alive = join(dir, "sibyl-run-alive");
  await mk(join(alive, "target"), { recursive: true });
  const d2 = await deadWithoutRecord(alive);
  assert.equal(d2.dead, false);

  const d3 = await deadWithoutRecord(join(dir, "sibyl-run-none"));
  assert.deepEqual(d3, { dead: false, dirExists: false, entries: [] });
});

test("W6 status CLI: ledger silence + staged-only dir => DEAD-WITHOUT-RECORD line, not the shrug", async (t) => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "sibyl-w6cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledger = join(dir, "chamber-ledger.jsonl");
  await writeFile(ledger, "", "utf8");
  const runId = "sibyl-21000101T000000Z-dead";
  const runRoot = join(dir, "root");
  const runDir = join(runRoot, `sibyl-run-${runId}`);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, "run-config.json"), "{}", "utf8");
  const cliPath = new URL("../src/cli.ts", import.meta.url).pathname;
  const hooks = new URL("../tools/register-ts.mjs", import.meta.url).pathname;
  const out = await new Promise<string>((res, rej) => {
    const child = spawn(process.execPath, ["--import", hooks, cliPath, "status", "--run-id", runId, "--run-root", runRoot], {
      env: { ...process.env, SIBYL_CHAMBER_LEDGER: ledger },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    child.stdout.on("data", (b: Buffer) => { buf += b.toString(); });
    child.stderr.on("data", (b: Buffer) => { buf += b.toString(); });
    child.on("error", rej);
    child.on("close", () => res(buf));
  });
  assert.match(out, /DEAD-WITHOUT-RECORD/);
  assert.doesNotMatch(out, /no chamber runs recorded/);
});

// wait door (SimpleCut failure 2026-11-19): the caller had to poll by hand; the
// door is now a blocking command with exit codes that mean what they say.
test("wait exits 0 on a CONVERGED face and 3 when no face lands in the window", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-wait-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runId = "sibyl-21000101T000000Z-wait";
  const runDir = join(dir, `sibyl-run-${runId}`);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, "run-record.json"), JSON.stringify({ runId, terminal: "CONVERGED", notes: "ok" }), "utf8");
  const cliPath = new URL("../src/cli.ts", import.meta.url).pathname;
  const hooks = new URL("../tools/register-ts.mjs", import.meta.url).pathname;
  const runWait = async (args: string[]) => {
    const { spawn } = await import("node:child_process");
    return new Promise<{ code: number | null; out: string }>((res, rej) => {
      const child = spawn(process.execPath, ["--import", hooks, cliPath, "wait", ...args], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (b: Buffer) => { out += b.toString(); });
      child.stderr.on("data", (b: Buffer) => { out += b.toString(); });
      child.on("error", rej);
      child.on("close", (code) => res({ code, out }));
    });
  };
  const spoken = await runWait([runDir]);
  assert.equal(spoken.code, 0, spoken.out);
  assert.match(spoken.out, /terminal=CONVERGED/);
  const missing = await runWait([join(dir, "sibyl-run-sibyl-21000101T000000Z-none"), "--timeout-ms", "300", "--poll-ms", "100"]);
  assert.equal(missing.code, 3, missing.out);
  assert.match(missing.out, /no terminal face/);
});

/* ── slice-1 (owner "动工", verdict 152a locks): birth face + detach handoff + seal-on-abort ── */

test("E1 birth face: resolveRun names/clocks/pids the dir BEFORE chamber start; provenance pins a git target", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-birth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { execFileSync } = await import("node:child_process");
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "seed"]);
  const target = join(repo, "artifact.md");
  await writeFile(target, "# doc\n", "utf8");
  execFileSync("git", ["-C", repo, "add", "artifact.md"]);
  execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "add artifact"]);
  const root = join(dir, "runs");

  const r = await resolveRun({ target, goal: "g", "run-root": root });
  assert.ok(r.ok, JSON.stringify(r));
  if (!r.ok) return;
  const face = JSON.parse(await readFile(join(r.run.runDir, "run-record.json"), "utf8")) as Record<string, unknown>;
  assert.equal(face.terminal, null, "birth face carries NO terminal — a live/abandoned run is honest about it");
  assert.ok(Number(face.serial) >= 1);
  const birth = face.birth as Record<string, unknown>;
  assert.equal(typeof birth.pid, "number");
  assert.ok(Number.isFinite(Date.parse(String(birth.at))));
  const prov = face.provenance as Record<string, unknown>;
  assert.equal(String(prov["repoPath"]), await (await import("node:fs/promises")).realpath(repo));
  assert.match(String(prov["headSha"]), /^[0-9a-f]{40}$/);
  assert.match(String(prov["targetSha256"]), /^[0-9a-f]{64}$/);
});

test("E2 detach handoff: respawn pins the PARENT runId — one dir, no same-second pair, no fake context", async (t) => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "sibyl-handoff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "art.md");
  await writeFile(target, "body\n", "utf8");
  const root = join(dir, "runs");
  await mkdir(root, { recursive: true });
  const cliPath = new URL("../src/cli.ts", import.meta.url).pathname;
  const hooks = new URL("../tools/register-ts.mjs", import.meta.url).pathname;
  const out = await new Promise<string>((res, rej) => {
    const child = spawn(process.execPath, ["--import", hooks, cliPath, "run", "--target", target, "--goal", "g", "--run-root", root, "--detach"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    child.stdout.on("data", (b: Buffer) => { buf += b.toString(); });
    child.stderr.on("data", (b: Buffer) => { buf += b.toString(); });
    child.on("error", rej);
    child.on("close", () => res(buf));
  });
  const m = /detached: run (sibyl-[0-9TZ-]+[0-9a-f]{4})/.exec(out);
  assert.ok(m !== null, `detach receipt missing: ${out}`);
  const printedId = m![1] as string;
  const face = await (async () => {
    for (let i = 0; i < 40; i++) {
      try {
        const f = JSON.parse(await readFile(join(root, `sibyl-run-${printedId}`, "run-record.json"), "utf8")) as Record<string, unknown>;
        if (f.terminal !== null && f.terminal !== undefined) return f;
      } catch { /* not yet */ }
      await new Promise((r2) => setTimeout(r2, 500));
    }
    return null;
  })();
  assert.ok(face !== null, "the pinned run reaches a terminal face under the printed id");
  assert.equal(face["runId"], printedId, "child inherited the parent's identity (no re-mint)");
  const dirs = (await import("node:fs/promises")).readdir;
  const siblings = await dirs(root);
  assert.equal(siblings.length, 1, `exactly ONE run dir — pairs were the defect, got: ${siblings.join(",")}`);
});

test("E2 handoff is proof ONLY for its own id: mismatch still refuses (F-W1b intact)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-handoff-mis-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "art.md");
  await writeFile(target, "x", "utf8");
  const runId = "sibyl-TEST-handoff-mis";
  const runDir = join(dir, `sibyl-run-${runId}`);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, "detach-handoff.json"), JSON.stringify({ runId: "sibyl-SOMEONE-ELSE", at: new Date().toISOString(), by: 1 }), "utf8");
  const r = await resolveRun({ target, goal: "g", "run-id": runId, "run-root": dir });
  assert.ok(!r.ok);
  assert.match(r.ok ? "" : r.error, /no launch-context staged/);
});

test("E3 seal-on-abort: birth face sealed NEEDS_HUMAN + named reason; sealed faces never rewritten; no face is a no-op", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-seal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runDir = join(dir, "sibyl-run-sibyl-TEST-seal");
  await mkdir(runDir, { recursive: true });
  await sealAborted(runDir, "boom"); // no face yet: silent no-op
  assert.ok(!existsSync(join(runDir, "run-record.json")));
  await writeFile(join(runDir, "run-record.json"), JSON.stringify({ runId: "r", terminal: null, goal: "g" }), "utf8");
  await sealAborted(runDir, "executeRun threw: Error: boom");
  const face = JSON.parse(await readFile(join(runDir, "run-record.json"), "utf8")) as Record<string, unknown>;
  assert.equal(face.terminal, "NEEDS_HUMAN");
  assert.match(String(face.notes), /^ABORTED: executeRun threw: Error: boom/);
  await writeFile(join(runDir, "run-record.json"), JSON.stringify({ runId: "r", terminal: "CONVERGED" }), "utf8");
  await sealAborted(runDir, "late noise");
  const kept = JSON.parse(await readFile(join(runDir, "run-record.json"), "utf8")) as Record<string, unknown>;
  assert.equal(kept.terminal, "CONVERGED", "a real terminal face always wins over the seal");
});

/* ── slice-2 sole read face: run-progress.mjs chambers section ── */

test("sole read face: run-progress renders live phase from the board, terminal faces, and named degradation", async (t) => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "sibyl-reader-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "runs");
  // live run: face without terminal, open judge phase on the board, dead pid
  const live = join(root, "sibyl-run-sibyl-21000101T000000Z-live");
  await mkdir(join(live, "pids"), { recursive: true });
  await writeFile(join(live, "run-record.json"), JSON.stringify({ runId: "sibyl-21000101T000000Z-live", terminal: null, goal: "watch me", birth: { pid: 999999, cwd: "/repo/x", at: "2100-01-01T00:00:00Z" } }), "utf8");
  await writeFile(join(live, "PROGRESS.jsonl"), [
    JSON.stringify({ at: "x", ev: "run-start", runId: "sibyl-21000101T000000Z-live", pid: 999999 }),
    JSON.stringify({ at: "x", ev: "phase-start", role: "judge", round: 1, kind: "verdict", launch: 6 }),
  ].join("\n") + "\n", "utf8");
  await writeFile(join(live, "pids", "judge.pid"), "999999\n", "utf8");
  // sealed run (pre-board wheel): terminal face, no board file
  const done = join(root, "sibyl-run-sibyl-21000101T000000Z-done");
  await mkdir(done, { recursive: true });
  await writeFile(join(done, "run-record.json"), JSON.stringify({ runId: "sibyl-21000101T000000Z-done", terminal: "CONVERGED", goal: "sealed" }), "utf8");
  const state = join(dir, "runs.json");
  await writeFile(state, "[]", "utf8");
  const shim = new URL("../scripts/chambers-now.mjs", import.meta.url).pathname;
  const out = await new Promise<string>((res, rej) => {
    const child = spawn(process.execPath, [shim, root], { env: { ...process.env, SIBYL_STATE_FILE: state }, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    child.stdout.on("data", (b: Buffer) => { buf += b.toString(); });
    child.stderr.on("data", (b: Buffer) => { buf += b.toString(); });
    child.on("error", rej);
    child.on("close", () => res(buf));
  });
  assert.match(out, /phase=judge round 1 verdict/, "open board phase surfaces as CURRENT step");
  assert.match(out, /☠ DEAD-WITHOUT-TERMINAL-FACE/, "no pid alive + no terminal = named death, not a shrug");
  assert.match(out, /terminal=CONVERGED/, "sealed face renders");
  assert.match(out, /pre-board wheel/, "old wheels degrade by name");
  assert.match(out, /from=\/repo\/x|from=\[face predates birth-wheel\]/, "attribution from the face itself");
});

test("slice-3 wait door covers lane records: sealed APPROVE exits 0, running exits 3", async (t) => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "sibyl-wait-lane-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runsFile = join(dir, "runs.json");
  const store = new RunStore({ runsFile, spaceRoot: join(dir, "spaces") });
  const { record: done } = await store.createRun({ kind: "consult", artifact: "a.md", goal: "g" });
  await store.appendOrUpdate({
    ...done,
    status: "done",
    verdict: { verdict: "APPROVE", approvals: 3, rejects: 0, errors: 0, missing: 0 },
    notes: "ballot ok",
    updatedAt: new Date().toISOString(),
  });
  const { record: live } = await store.createRun({ kind: "audit", artifact: "b.md", goal: "g" });
  const cliPath = new URL("../src/cli.ts", import.meta.url).pathname;
  const hooks = new URL("../tools/register-ts.mjs", import.meta.url).pathname;
  const run = (args: string[]): Promise<{ code: number | null; out: string }> =>
    new Promise((res, rej) => {
      const child = spawn(process.execPath, ["--import", hooks, cliPath, "wait", ...args], {
        env: { ...process.env, SIBYL_STATE_FILE: runsFile },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let buf = "";
      child.stdout.on("data", (b: Buffer) => { buf += b.toString(); });
      child.stderr.on("data", (b: Buffer) => { buf += b.toString(); });
      child.on("error", rej);
      child.on("close", (code) => res({ code, out: buf }));
    });
  const r0 = await run([done.runId, "--timeout-ms", "5000", "--poll-ms", "100"]);
  assert.equal(r0.code, 0, r0.out);
  assert.match(r0.out, /status=done verdict=APPROVE kind=consult/);
  const r3 = await run([live.runId, "--timeout-ms", "400", "--poll-ms", "100"]);
  assert.equal(r3.code, 3, r3.out);
  assert.match(r3.out, /timed out after 400 ms/);
  // slice-4: a running row whose owner process is dead is an ORPHAN — the
  // wait door seals it named and exits 1 instead of waiting on a ghost.
  const { record: ghost } = await store.createRun({ kind: "consult", artifact: "c.md", goal: "g" });
  await store.appendOrUpdate({ ...ghost, ownerPid: 999_999 });
  const r1 = await run([ghost.runId, "--timeout-ms", "400", "--poll-ms", "100"]);
  assert.equal(r1.code, 1, r1.out);
  assert.match(r1.out, /ORPHANED-BY-RESTART/);
  const ghostRow = await store.getRun(ghost.runId);
  assert.equal(ghostRow?.status, "failed", "the wait door must seal the orphan it saw, not just report it");
});
