// P1-1 retro carrier tests: proposals from sealed injuries, emit to a temp carrier,
// mechanical replayability (verify), tamper detection, dedup. Script is spawned —
// it is the product surface the owner/seat runs, not an imported helper.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../", import.meta.url));
const RETRO = join(SRC, "scripts", "run-retro.mjs");

type Run =
  | { kind: "chamber"; id: string; terminal: string; notes?: string; gaps?: string[]; board?: string }
  | { kind: "lane"; id: string; status: string; notes: string };

async function fixture(runs: Run[]): Promise<{ root: string; state: string; lessons: string }> {
  const root = await mkdtemp(join(tmpdir(), "sibyl-retro-"));
  const state = join(root, "runs.json");
  const face = (id: string, terminal: string, notes: string, gaps: string[]): string =>
    JSON.stringify({
      schema: 1, runId: id, serial: 2, profile: "review", goal: "g",
      target: join(root, "t.md"), runDir: join(root, `sibyl-run-${id}`),
      createdAt: "x", updatedAt: "y", terminal, roster: [], judgePool: [],
      seed: "s", drawCommit: "0".repeat(64), judgeModelId: "m", rounds: 1,
      artifacts: [], evidenceRows: 0, gaps, ...(notes.length > 0 ? { notes } : {}),
    });
  for (const r of runs) {
    if (r.kind === "chamber") {
      const dir = join(root, `sibyl-run-${r.id}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "run-record.json"), face(r.id, r.terminal, r.notes ?? "", r.gaps ?? []));
      if (r.board !== undefined) await writeFile(join(dir, "PROGRESS.jsonl"), r.board);
    } else {
      await mkdir(join(root, `space-${r.id}`), { recursive: true });
      await writeFile(join(root, `space-${r.id}`, "input.md"), `subject ${r.id}`);
      await writeFile(state, `${JSON.stringify({ runId: r.id, kind: "consult", artifact: "a", goal: "g", status: r.status, ...(r.notes.length > 0 ? { notes: r.notes } : {}), createdAt: "x", updatedAt: "y", spaceDir: join(root, `space-${r.id}`) })}\n`, { flag: "a" });
    }
  }
  if (!existsSync(state)) await writeFile(state, "");
  return { root, state, lessons: join(root, "LESSONS.md") };
}
function run(args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RETRO, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (code) => resolve({ code, out }));
  });
}

test("injured chambers and failed lanes become proposals; healthy ones are skipped", async () => {
  const fx = await fixture([
    { kind: "chamber", id: "abort1", terminal: "NEEDS_HUMAN", notes: "ABORTED: runner crashed" },
    { kind: "chamber", id: "vac1", terminal: "CONVERGED", gaps: ["NAMED-VACANCY con round 1 (draft) absent (timeout, zero bytes)"] },
    { kind: "chamber", id: "dissent1", terminal: "CONVERGED", board: JSON.stringify({ at: "z", ev: "run-end", terminal: "MEMBER_LOST" }) },
    { kind: "chamber", id: "ok1", terminal: "CONVERGED" },
    { kind: "lane", id: "lanebad", status: "failed", notes: "LANE CRASHED: boom" },
    { kind: "lane", id: "lanegood", status: "done", notes: "" },
  ]);
  const first = await run(["--root", fx.root, "--state", fx.state, "--lessons", fx.lessons]);
  assert.match(first.out, /propose abort1 class=abort /);
  assert.match(first.out, /propose vac1 class=vacancy /);
  assert.match(first.out, /propose dissent1 class=dissent /);
  assert.match(first.out, /propose lanebad class=lane-fail /);
  assert.doesNotMatch(first.out, /propose ok1 /);
  assert.doesNotMatch(first.out, /propose lanegood /);
  assert.match(first.out, /scanned-proposals=4 emitted=0/);
  assert.match(first.out, /sop_pin=[0-9a-f]{64}|sop_pin=[0-9a-f]{40}/);
  await rm(fx.root, { recursive: true, force: true });
});

test("emit writes the carrier ledger, verify replays every citation, tamper fails, dedup holds", async () => {
  const fx = await fixture([
    { kind: "chamber", id: "abort2", terminal: "NEEDS_HUMAN", notes: "ABORTED: io" },
  ]);
  const emitted = await run(["--root", fx.root, "--state", fx.state, "--lessons", fx.lessons, "--emit"]);
  assert.match(emitted.out, /emitted=1/);
  assert.ok(existsSync(fx.lessons));
  const verified = await run(["--verify", fx.lessons]);
  assert.equal(verified.code, 0);
  assert.match(verified.out, /PASS/);
  // dedup: same injuries emit nothing new
  const again = await run(["--root", fx.root, "--state", fx.state, "--lessons", fx.lessons, "--emit"]);
  assert.match(again.out, /emitted=0/);
  // tamper the cited run-record -> replay must FAIL with the drift named
  await writeFile(join(fx.root, "sibyl-run-abort2", "run-record.json"), "mutated");
  const after = await run(["--verify", fx.lessons]);
  assert.equal(after.code, 1);
  assert.match(after.out, /hash-drift/);
  await rm(fx.root, { recursive: true, force: true });
});
