// test/doctor.test.ts — the watch seat (slice-6, verdict 152a lock):
// death certificates ONLY from sealed terminal rows; heartbeat alone is never
// one; face beats board (dissent sealed by path+hash); re-dispatch proposals
// sha256-bound and FROZEN (apply-side frozen pending owner ruling L-10);
// the doctor is structurally read-only (no write/kill/spawn of its own).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const script = join(here, "..", "scripts", "run-doctor.mjs");
const sha256 = (buf: Buffer | string) => createHash("sha256").update(buf).digest("hex");

type Cert = {
  runId: string;
  verdict: string;
  basis: string;
  terminal: string;
  checksums?: string;
  note?: string;
  dissent?: { board: string; sha256: string; row: string };
  "redispatch-proposal"?: { bind: string; command: string; status: string };
};

async function doctor(root: string, stateFile: string, extra: string[] = []): Promise<{ code: number | null; out: string; json: { cert: Cert[] } }> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, "--root", root, "--state", stateFile, "--json", ...extra], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (b: Buffer) => { out += b.toString(); });
    child.stderr.on("data", (b: Buffer) => { out += b.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, json: JSON.parse(out) as { cert: Cert[] } }));
  });
}

async function chamberRun(root: string, id: string, face: Record<string, unknown> | null, opts: { board?: string; checksumFor?: Record<string, string>; pid?: number } = {}): Promise<string> {
  const dir = join(root, `sibyl-run-${id}`);
  await mkdir(dir, { recursive: true });
  if (face !== null) await writeFile(join(dir, "run-record.json"), JSON.stringify(face), "utf8");
  if (opts.board !== undefined) await writeFile(join(dir, "PROGRESS.jsonl"), opts.board, "utf8");
  for (const [rel, content] of Object.entries(opts.checksumFor ?? {})) {
    await mkdir(join(dir, rel, ".."), { recursive: true });
    await writeFile(join(dir, rel), content, "utf8");
    await writeFile(join(dir, "CHECKSUMS.txt"), `${sha256(content)}  ${rel}\n`, "utf8");
  }
  if (opts.pid !== undefined) {
    await mkdir(join(dir, "pids"), { recursive: true });
    await writeFile(join(dir, "pids", "con.pid"), `${String(opts.pid)}\n`, "utf8");
  }
  return dir;
}

test("sealed CONVERGED face certifies ok over CHECKSUMS-sealed material", async () => {
  const root = await mkdtemp(join(tmpdir(), "doctor-ok-"));
  await chamberRun(root, "c1", { runId: "c1", terminal: "CONVERGED", goal: "g" }, { checksumFor: { "pro/round1.md": "case\n" } });
  const res = await doctor(root, join(root, "no-store.json"));
  const c = res.json.cert.find((x) => x.runId === "c1");
  assert.ok(c !== undefined);
  assert.equal(c.verdict, "ok");
  assert.equal(c.basis, "sealed-terminal-row");
  assert.equal(c.checksums, "ok");
  assert.equal(c["redispatch-proposal"], undefined);
});

test("sealed TIMEOUT certifies timeout; re-dispatch proposal is sha256-bound and FROZEN", async () => {
  const root = await mkdtemp(join(tmpdir(), "doctor-to-"));
  await chamberRun(root, "c2", {
    runId: "c2", terminal: "TIMEOUT", goal: "g", target: join(root, "absent-original.md"),
    provenance: { repoPath: "/repo", headSha: "a".repeat(40), targetSha256: "b".repeat(64) },
  });
  const res = await doctor(root, join(root, "no-store.json"));
  const c = res.json.cert.find((x) => x.runId === "c2");
  assert.ok(c !== undefined && c["redispatch-proposal"] !== undefined);
  assert.equal(c.verdict, "timeout");
  assert.match(c["redispatch-proposal"].bind, new RegExp(`input_sha256=${"b".repeat(64)} rules_sha256=${"a".repeat(40)}`));
  assert.match(c["redispatch-proposal"].status, /FROZEN pending owner ruling \(L-10\)/);
});

test("birth-face + dead pid is SUSPECTED — heartbeat alone is never a death certificate", async () => {
  const root = await mkdtemp(join(tmpdir(), "doctor-susp-"));
  await chamberRun(root, "c3", { runId: "c3", terminal: null }, { pid: 999_999 });
  const res = await doctor(root, join(root, "no-store.json"));
  const c = res.json.cert.find((x) => x.runId === "c3");
  assert.ok(c !== undefined);
  assert.equal(c.verdict, "suspected");
  assert.equal(c.basis, "no-sealed-row");
  assert.match(c.note ?? "", /NEVER a death certificate/);
});

test("live pidfile yields live, not death", async () => {
  const root = await mkdtemp(join(tmpdir(), "doctor-live-"));
  await chamberRun(root, "c4", { runId: "c4", terminal: null }, { pid: process.pid });
  const res = await doctor(root, join(root, "no-store.json"));
  const c = res.json.cert.find((x) => x.runId === "c4");
  assert.ok(c !== undefined);
  assert.equal(c.verdict, "live");
});

test("face is the first valid terminal row; a contradicting board row is sealed as dissent (path+hash)", async () => {
  const root = await mkdtemp(join(tmpdir(), "doctor-diss-"));
  const dir = await chamberRun(root, "c5", { runId: "c5", terminal: "NEEDS_ROUND" }, {
    board: JSON.stringify({ ev: "run-end", terminal: "TIMEOUT" }) + "\n",
  });
  const res = await doctor(root, join(root, "no-store.json"));
  const c = res.json.cert.find((x) => x.runId === "c5");
  assert.ok(c !== undefined && c.dissent !== undefined);
  assert.equal(c.verdict, "ok"); // NEEDS_ROUND face wins
  assert.equal(c.dissent.row, "TIMEOUT");
  assert.equal(c.dissent.board, join(dir, "PROGRESS.jsonl"));
  assert.equal(c.dissent.sha256, sha256(await readFile(join(dir, "PROGRESS.jsonl"))));
});

test("lane-store rows: sealed done/failed certify; running rows never do (owner liveness only renames them)", async () => {
  const root = await mkdtemp(join(tmpdir(), "doctor-lane-"));
  const state = join(root, "runs.json");
  await writeFile(state, JSON.stringify([
    { runId: "l-done", kind: "consult", status: "done" },
    { runId: "l-failed", kind: "consult", status: "failed", notes: "ORPHANED-BY-RESTART (pid 5 dead)" },
    { runId: "l-ghost", kind: "swarm", status: "running", ownerPid: 999_999 },
    { runId: "l-live", kind: "audit", status: "running", ownerPid: process.pid },
  ]), "utf8");
  const res = await doctor(root, state);
  const by = new Map(res.json.cert.map((c) => [c.runId, c]));
  assert.equal(by.get("l-done")?.verdict, "ok");
  assert.equal(by.get("l-failed")?.verdict, "error"); // sealed failed row IS a certificate
  assert.equal(by.get("l-ghost")?.verdict, "suspected"); // dead owner alone never certifies
  assert.match(by.get("l-ghost")?.note ?? "", /sealed row, not this line/);
  assert.equal(by.get("l-live")?.verdict, "live");
});

test("the doctor is structurally read-only: no writes, no killing, no spawning", async () => {
  const src = await readFile(script, "utf8");
  for (const forbidden of ["writeFile", "appendFile", "mkdir", "rm(", "rmSync", "unlink", "rename", "spawn", "execFile", "execSync", "fork("]) {
    assert.ok(!src.includes(forbidden), `doctor source must not contain ${forbidden}`);
  }
  for (const m of src.match(/\w*\.kill\([^)]*\)/g) ?? []) {
    assert.ok(/^process\.kill\([A-Za-z()[\].\s]+,\s*0\)$/.test(m), `only signal-0 liveness probes allowed, found: ${m}`);
  }
});
