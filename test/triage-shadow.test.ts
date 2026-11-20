import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// P1-3 TRIAGE shadow-mode (verdict 152a lock): mechanical features, closed vocab,
// fail-to-default, never skips anything by construction, sole write = --emit ledger.

const SCRIPT = new URL("../scripts/triage-shadow.mjs", import.meta.url).pathname;

async function sealedRun(root: string, id: string, opts: { targetBytes: number; goal: string; evBytes: number; terminal: string | null; broken?: boolean }): Promise<void> {
  const dir = join(root, `sibyl-run-${id}`);
  await mkdir(join(dir, "target"), { recursive: true });
  await writeFile(join(dir, "target", "t.md"), "x".repeat(opts.targetBytes), "utf8");
  const face = opts.broken === true
    ? "{not json"
    : JSON.stringify({
        schema: 1, runId: id, serial: 1, profile: "review", goal: opts.goal,
        target: join(dir, "target", "t.md"), runDir: dir,
        createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:10:00.000Z",
        terminal: opts.terminal,
        roster: ["evidence", "pro", "con", "judge"].map((role) => ({ role, slot: "default", modelId: "m", policyCheck: "allow" })),
        judgePool: ["default"], seed: "s", drawCommit: "0".repeat(64), judgeModelId: "m", rounds: 1,
        artifacts: opts.evBytes > 0 ? [{ role: "evidence", round: 0, phase: "draft", relPath: "evidence/evidence.jsonl", sha256: "0".repeat(64), bytes: opts.evBytes, presentAt: "", rc: 0, signal: null, timedOut: false }] : [],
        evidenceRows: 0, instrument: "i", independence: "UNVERIFIABLE", notes: "",
      });
  await writeFile(join(dir, "run-record.json"), face, "utf8");
}

async function runScript(root: string, extra: string[] = []): Promise<{ code: number | null; out: string }> {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [SCRIPT, `--root=${root}`, ...extra], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (b: Buffer) => { out += b.toString(); });
  child.stderr.on("data", (b: Buffer) => { out += b.toString(); });
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out };
}

test("LAW: shadow vocab is closed — only full|skip-evidence exist, timeout tiers absent", async () => {
  const src = await readFile(SCRIPT, "utf8");
  // strip line comments: the header QUOTES the verdict lock (which contains the words
  // "timeout-tier"/"skippable") — the guard judges CODE, not cited authority text
  const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  // structural read-only guard: fs/crypto/path only, no process/net writers
  const imports = [...code.matchAll(/^import .*?from "([^"]+)"/gm)].map((m) => m[1] as string);
  for (const imp of imports) {
    assert.ok(["node:crypto", "node:fs", "node:path"].includes(imp), `unexpected import: ${imp}`);
  }
  assert.ok(!/child_process|fetch\(|net\.|dgram/.test(code), "no process-spawn or network surface allowed");
  // the only skippable thing in the vocabulary is the evidence round
  assert.ok(!/\bskip(?!-evidence|-shadow\b)(?!ed\b)\w*\s*(pro|con|judge|clash|cross|round-[23])/i.test(code), "non-evidence skip surface must not exist");
  assert.ok(!/timeout-tier|timeoutTier/i.test(code), "timeout-tier output was dropped from v1 by the verdict lock");
});

test("shadow scoring on fixtures: HARM veto fires, full runs cover, open faces skipped, malformed fail-defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "sibyl-triage-"));
  // tiny target + valuable evidence -> the naive skip rule HARMs (this is the point:
  // shadow data exists to VETO premature promotion, not to please it)
  await sealedRun(root, "h1", { targetBytes: 100, goal: "plain claim no marks", evBytes: 4000, terminal: "CONVERGED" });
  // big target -> full -> cover
  await sealedRun(root, "c1", { targetBytes: 3000, goal: "review `module.py` and docs/config.yaml thoroughly", evBytes: 5000, terminal: "CONVERGED" });
  // open run: not shadow data, silently skipped
  await sealedRun(root, "o1", { targetBytes: 500, goal: "g", evBytes: 0, terminal: null });
  // malformed face: fail-default
  await sealedRun(root, "m1", { targetBytes: 1, goal: "g", evBytes: 0, terminal: "CONVERGED", broken: true });
  const ledger = join(root, "ledger.tsv");
  const { code, out } = await runScript(root, [`--emit`, `--ledger=${ledger}`]);
  assert.equal(code, 0);
  assert.match(out, /run=sibyl-run-h1 pred=skip-evidence .*score=HARM/);
  assert.match(out, /run=sibyl-run-c1 pred=full .*score=cover/);
  assert.doesNotMatch(out, /run=sibyl-run-o1/, "open faces are not shadow data");
  assert.match(out, /run=sibyl-run-m1 pred=full .*score=fail-default/);
  assert.match(out, /VETO SIGNAL/);
  assert.match(out, /summary runs=3 pred-skip=1 harmless=0 HARM=1 cover=1 miss=0 fail-default=1/);
  const emitted = await readFile(ledger, "utf8");
  assert.equal(emitted.trim().split("\n").length, 3);
  assert.ok(emitted.includes(join(root, "sibyl-run-h1")), "rows cite run-dir absolute path");
  assert.match(emitted, /[0-9a-f]{64}/, "rows cite face sha256");
});
