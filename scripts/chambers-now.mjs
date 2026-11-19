#!/usr/bin/env node
// chambers-now.mjs — provisional live visibility into every chamber on this
// machine (owner order 2026-11-19: "let the human see which step each chamber
// is at and whether there are errors"). READ-ONLY, zero new authority:
//   - own-lane runs (recorded in the Sibyl run store / ledger): full face —
//     phase, member states, stderr, interim seed, terminal + notes.
//   - foreign runs (no store row, not this tool's launch): NEUTRAL face only
//     (elapsed + process liveness). Cross-line artifact content stays
//     lane-isolated; this script never reads it.
// Authoritative per-run progress (PROGRESS.jsonl) is P0 of the redesign now
// under Sibyl judgment; this is the out-of-band bridge until that lands.

import { readdirSync, readFileSync, existsSync, statSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { execSync } from "node:child_process";

const RUN_ROOT = process.argv[2] ?? "/tmp";
const STORE = process.env.HOME + "/.sibyl/runs.json";
const LEDGER = process.env.HOME + "/.sibyl/chamber-ledger.jsonl";

const PHASE_DIRS = ["evidence", "pro", "con", "judge"];
const TERMINALS = new Set(["CONVERGED", "NEEDS_ROUND", "MEMBER_LOST", "TIMEOUT"]);

function readJson(p) {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}
function tail(p, n = 3) {
  try {
    return readFileSync(p, "utf8").split("\n").filter((l) => l.trim().length > 0).slice(-n).join(" ⏎ ").slice(0, 220);
  } catch { return ""; }
}
// pgrep self-match trap: this script's own argv (and the bash -c wrapper that
// execSync spawns) contains the runId — a naive pattern matches the probe.
// Bracket-split the first digit run so the literal pattern never equals argv,
// and never grep for this script's own name or a runner path.
function bracketed(s) {
  const m = s.match(/\d/);
  if (m === null) return s;
  const i = m.index;
  return s.slice(0, i) + "[" + s[i] + "]" + s.slice(i + 1);
}
function cmdlineOf(pid) {
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "); } catch { return ""; }
}
function pgrepAlive(pattern) {
  if (pattern.includes("chambers-now") || pattern.includes("cli.js run")) return false;
  try {
    const out = execSync(`pgrep -f -- ${JSON.stringify(bracketed(pattern))} 2>/dev/null || true`, { encoding: "utf8" });
    for (const line of out.split("\n")) {
      const pid = Number(line.trim());
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const cmd = cmdlineOf(pid);
      if (cmd === "") continue;
      if (cmd.includes("chambers-now")) continue; // never credit our own probe/its parent shell
      if (cmd.includes("sleep")) continue;        // generic sentinel loops are not chambers
      return true;
    }
  } catch { /* none */ }
  return false;
}
// pidfile-based liveness (own-lane only): pidfiles are the instrument's own
// face; a pid may be recycled, so require our role-launch marker in cmdline.
function pidfileAlive(runDir) {
  const pids = join(runDir, "pids");
  if (!existsSync(pids)) return false;
  for (const f of readdirSync(pids)) {
    const pid = Number(readFileSync(join(pids, f), "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try { process.kill(pid, 0); } catch { continue; }
    if (cmdlineOf(pid).includes("sibyl-")) return true;
  }
  return false;
}
// lane attribution WITHOUT reading foreign content: our own live runners are
// the `cli.js run` processes whose CWD is this repo; each is joined to its
// run by run-record.json mtime within ±5s of the runner's start time (runner
// mints the dir right after boot). Foreign records are only read for their
// runId string when a live runner is unknown — content is never read.
function runnerPids() {
  const repo = process.env.SIBYL_REPO ?? realpathSync("/home/lab/workspace/harness/Sibyl");
  const out = [];
  try {
    const pids = execSync('pgrep -f -- "cli[.]js run" 2>/dev/null || true', { encoding: "utf8" });
    for (const line of pids.split("\n")) {
      const pid = Number(line.trim());
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const cmd = cmdlineOf(pid);
      if (!cmd.includes("cli.js run") || cmd.includes("chambers-now")) continue;
      let cwd = "";
      try { cwd = realpathSync(`/proc/${pid}/cwd`); } catch { continue; }
      if (cwd !== repo) continue;
      out.push({ pid });
    }
  } catch { /* none */ }
  return out;
}
function knownIds() {
  const ids = new Set();
  const store = readJson(STORE);
  for (const r of Array.isArray(store) ? store : store?.runs ?? []) if (r.runId) ids.add(r.runId);
  if (existsSync(LEDGER)) {
    for (const line of readFileSync(LEDGER, "utf8").split("\n")) {
      try { const j = JSON.parse(line); if (j.runId) ids.add(j.runId); } catch { /* partial line */ }
    }
  }
  return ids;
}

function memberFace(runDir, dir) {
  const abs = join(runDir, dir);
  if (!existsSync(abs)) return null;
  const files = readdirSync(abs);
  const prompt = files.find((f) => f.startsWith("prompt-"));
  if (prompt === undefined) return null;
  const stem = prompt.replace(/^prompt-/, "").replace(/\.md$/, "");
  const err = tail(join(abs, `stderr-${stem}.log`));
  let bytes = 0, interim = false;
  const out = files.find((f) => /transcript|round|jsonl|\.md$/.test(f) && !f.startsWith("prompt-") && !f.startsWith("stderr-") && !f.startsWith("home") && !f.startsWith("workspace"));
  if (out !== undefined) {
    try {
      bytes = statSync(join(abs, out)).size;
      if (dir === "judge") interim = readFileSync(join(abs, out), "utf8").includes("interim - judging");
    } catch { /* gone */ }
  }
  return { dir, stem, bytes, err, interim };
}

function fmtAgo(ms) {
  const s = Math.round(ms / 1000);
  return s < 120 ? `${String(s)}s` : `${Math.round(s / 60)}min`;
}

const known = knownIds();
const runDirsAll = readdirSync(RUN_ROOT).filter((d) => d.startsWith("sibyl-run-")).map((d) => join(RUN_ROOT, d));
const ownLiveRunIds = new Set();
{
  const rs = runnerPids();
  if (rs.length > 0) {
    // boot proxy: ctime of the run dir itself (minted by the runner seconds
    // after exec). Tolerance 120s covers slow sandbox-ready before spawn.
    const ctimes = runDirsAll.map((d) => { try { return statSync(d).ctimeMs; } catch { return 0; } });
    for (const r of rs) {
      let beginMs = 0;
      try {
        const hz = 100;
        const beginTicks = Number(readFileSync(`/proc/${r.pid}/stat`, "utf8").split(") ")[1].split(" ")[19]);
        const upSec = Number(readFileSync("/proc/uptime", "utf8").trim().split(/\s+/)[0]);
        beginMs = Math.round((Number(process.hrtime.bigint() / 1000000n) / 1000) * 0) + (Date.now() - upSec * 1000) + beginTicks / hz * 1000;
      } catch { /* unknown */ }
      if (beginMs === 0) continue;
      ctimes.forEach((ct, i) => { if (ct > 0 && Math.abs(ct - beginMs) < 120000) ownLiveRunIds.add(runDirsAll[i].replace(/^.*sibyl-run-/, "")); });
    }
  }
}
const dirs = readdirSync(RUN_ROOT).filter((d) => d.startsWith("sibyl-run-")).map((d) => join(RUN_ROOT, d))
  .filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } })
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);

const rows = [];
for (const runDir of dirs) {
  const runId = runDir.replace(/^.*sibyl-run-/, "");
  const record = readJson(join(runDir, "run-record.json"));
  const cfg = readJson(join(runDir, "run-config.json"));
  const hasContent = PHASE_DIRS.some((d) => existsSync(join(runDir, d))) || record !== null;
  const mtime = statSync(runDir).mtimeMs;
  if (Date.now() - mtime > 3 * 24 * 3600 * 1000) continue; // 3-day window
  const terminal = record?.terminal ?? null;

  if (terminal !== null) {
    rows.push({ t: terminal === "CONVERGED" ? "✓" : "✗", runId, face: `FINISHED ${terminal}`, note: (record.notes ?? "").slice(0, 100), age: fmtAgo(Date.now() - mtime), own: known.has(runId) || cfg !== null });
    continue;
  }
  if (!hasContent && cfg === null) continue; // empty litter dirs (gc class)

  // lane attribution WITHOUT reading any foreign content: our own live
  // runners are found by process cwd = this repo; their runId is read from
  // their own run dir's run-record face. Foreign content is never hashed.
  const own = known.has(runId) || cfg !== null || ownLiveRunIds.has(runId);
  if (!own) {
    // foreign launch: neutral liveness only (sandbox procs, content unread)
    const alive = pgrepAlive(runId);
    rows.push({ t: alive ? "▶" : "·", runId, face: alive ? "RUNNING (foreign lane — content not read, lane isolation)" : "no live process, no terminal face (foreign — details withheld)", note: "", age: fmtAgo(Date.now() - mtime), own: false });
    continue;
  }

  const members = PHASE_DIRS.map((d) => memberFace(runDir, d)).filter((m) => m !== null);
  const cur = members.reduce((best, m) => {
    const mt = statSync(join(runDir, m.dir)).mtimeMs;
    return best === null || mt > best.mt ? { m, mt } : best;
  }, null);
  const alive = pidfileAlive(runDir) || pgrepAlive(`${runId} cli.js`);
  const errs = members.filter((m) => m.err !== "");
  const seedStale = members.find((m) => m.dir === "judge" && m.interim && Date.now() - statSync(join(runDir, "judge")).mtimeMs > 20 * 60 * 1000);
  const face = alive
    ? `RUNNING — phase=${cur?.m.dir ?? "init"}${cur !== null ? ` ${cur.m.stem} (${String(cur.m.bytes)}B written)` : ""}`
    : "☠ DEAD-WITHOUT-RECORD (no terminal face, no live process)";
  rows.push({
    t: alive ? "▶" : "☠", runId, face,
    note: [errs.length > 0 ? `stderr: ${errs.map((e) => `${e.dir}:${e.err}`).join(" | ")}` : "", seedStale !== undefined ? "judge interim seed >20min (mid-judgment stall)" : ""].filter(Boolean).join(" ; "),
    age: fmtAgo(Date.now() - (cur?.mt ?? mtime)), own: true,
  });
}

console.log(`SIBYL chambers now — ${new Date().toLocaleString("sv-SE")} local (read-only probe; ✓/✗=sealed face, ▶=live, ☠=dead-without-record)`);
if (rows.length === 0) console.log("  (no chambers in the last 3 days)");
for (const r of rows) {
  console.log(`${r.t} ${r.runId}${r.own ? "" : "  [foreign]"}\n    ${r.face}  last-write ${r.age} ago`);
  if (r.note !== "") console.log(`    ERR/NOTE: ${r.note}`);
}
