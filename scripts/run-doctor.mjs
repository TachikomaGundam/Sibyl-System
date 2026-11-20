#!/usr/bin/env node
// run-doctor.mjs — the watch seat (守望席): issues DEATH CERTIFICATES for Sibyl
// runs, strictly read-only. Slice-6 of the org-redesign (verdict 152a lock):
//   "death declarable only via W2 terminal-row grammar (ok|error|timeout;
//    heartbeat alone is never a death certificate); re-dispatch sha256-bound
//    to the original input+rules bundle; first valid terminal row authoritative,
//    late/duplicate replies sealed as dissent by path+hash; finalization
//    apply-side frozen pending the owner ruling (journal L-10)."
// Therefore: verdicts error/timeout are issued ONLY from a sealed terminal row
// (chamber run-record face / lane-store row). Pids and board staleness yield
// `live`/`suspected` — never a death certificate. The doctor never writes,
// never kills, never re-dispatches: proposals are printed and marked FROZEN.
// The only authority read here is the faces themselves (same faces the wait
// door and run-progress read; no new fact-source, no second judging voice).
// Usage: node scripts/run-doctor.mjs [--root /tmp] [--state <runs.json>]
//                                     [--run <id>] [--json]
// Exit: 0 scan completed (verdicts may include suspected), 2 bad usage/paths.
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const argv = process.argv.slice(2);
const flags = new Map();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--json" || a === "--help") { flags.set(a.slice(2), true); continue; }
  if (a.startsWith("--")) flags.set(a.slice(2), argv[++i]);
}
if (flags.has("help")) {
  console.log("usage: run-doctor [--root /tmp] [--state <runs.json>] [--run <id>] [--json]");
  process.exit(0);
}
const root = flags.get("root") ?? "/tmp";
const stateFile = flags.get("state") ?? process.env.SIBYL_STATE_FILE ?? join(homedir(), ".sibyl", "runs.json");
const onlyRun = flags.get("run");
const at = new Date().toISOString();

// closed vocab (152a grammar): a sealed row maps to ok|error|timeout; nothing
// else may produce one of those three words.
const CHAMBER_MAP = { CONVERGED: "ok", NEEDS_ROUND: "ok", TIMEOUT: "timeout", MEMBER_LOST: "error", NEEDS_HUMAN: "error" };
const LANE_MAP = { done: "ok", failed: "error" };

const verifyChecksums = (dir) => {
  // CHECKSUMS.txt sealed the material; certify over it, never edit it.
  try {
    const text = readFileSync(join(dir, "CHECKSUMS.txt"), "utf8");
    let checked = 0;
    for (const line of text.split("\n")) {
      const m = line.match(/^([0-9a-f]{64})  (.+)$/);
      if (!m) continue;
      const want = m[1]; const rel = m[2];
      const got = sha256(readFileSync(join(dir, rel)));
      if (got !== want) return { state: "FAILED", detail: rel };
      checked += 1;
    }
    return { state: "ok", checked };
  } catch { return { state: "none", checked: 0 }; }
};

const cert = [];

/* ── chamber faces ─────────────────────────────────────────────────────── */
try {
  for (const name of readdirSync(root)) {
    if (!name.startsWith("sibyl-run-")) continue;
    if (onlyRun && !name.includes(onlyRun)) continue;
    const dir = join(root, name);
    let faceRaw;
    try { faceRaw = readFileSync(join(dir, "run-record.json")); } catch { faceRaw = null; }
    let face = null;
    try { face = faceRaw === null ? null : JSON.parse(faceRaw.toString("utf8")); } catch { face = null; }
    const runId = name.slice("sibyl-run-".length);
    const terminal = typeof face?.terminal === "string" ? face.terminal : null;
    const chk = verifyChecksums(dir);
    const rec = { runId, kind: "chamber", source: join(dir, "run-record.json"), face_sha256: faceRaw === null ? "absent" : sha256(faceRaw), checksums: chk.state };
    if (terminal !== null) {
      rec.verdict = CHAMBER_MAP[terminal] ?? "error"; // a sealed row never dies uncertified
      rec.basis = "sealed-terminal-row";
      rec.terminal = terminal;
      // first valid terminal row = the face; board run-end rows are telemetry.
      // a contradicting board row is SEALED AS DISSENT (path + hash), not obeyed.
      try {
        const boardRaw = readFileSync(join(dir, "PROGRESS.jsonl"));
        let boardT = null;
        for (const l of boardRaw.toString("utf8").split("\n")) {
          try { const e = JSON.parse(l); if (e.ev === "run-end" && typeof e.terminal === "string") boardT = e.terminal; } catch { /* torn tail */ }
        }
        if (boardT !== null && boardT !== terminal) {
          rec.dissent = { board: join(dir, "PROGRESS.jsonl"), sha256: sha256(boardRaw), row: boardT, "face-wins": terminal };
        }
      } catch { /* pre-board wheel: nothing to dissent from */ }
      if (rec.verdict !== "ok") {
        // re-dispatch PROPOSAL, sha256-bound to the original input+rules bundle.
        // apply-side FROZEN (152a / journal L-10): printed, never executed.
        let inputSha = typeof face?.provenance?.targetSha256 === "string" ? face.provenance.targetSha256 : "unknown";
        if (inputSha === "unknown" && typeof face?.target === "string" && existsSync(face.target)) {
          try { inputSha = sha256(readFileSync(face.target)); } catch { /* keep unknown */ }
        }
        const rules = typeof face?.provenance?.headSha === "string" ? face.provenance.headSha : "unknown";
        const repo = typeof face?.provenance?.repoPath === "string" ? face.provenance.repoPath : "<repo>";
        rec["redispatch-proposal"] = {
          bind: `input_sha256=${inputSha} rules_sha256=${rules}`,
          command: `cd ${repo} && node dist/cli.js run --target <ORIGINAL TARGET> --goal '<ORIGINAL GOAL>' --config <OWNER-SUPPLIED CONFIG>`,
          status: "FROZEN pending owner ruling (L-10) — proposal only; doctor never applies",
        };
      }
    } else {
      // no sealed row: liveness only — heartbeat evidence NEVER certifies death
      let alive = false;
      try {
        for (const f of readdirSync(join(dir, "pids"))) {
          const pid = Number(readFileSync(join(dir, "pids", f), "utf8").trim());
          if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) { alive = true; break; }
        }
      } catch { /* no pidfiles */ }
      rec.verdict = alive ? "live" : "suspected";
      rec.basis = "no-sealed-row";
      rec.terminal = "none";
      rec.note = rec.verdict === "suspected" ? "heartbeat/pid evidence alone is NEVER a death certificate; no sealed terminal row exists — certify via the wait door or accept as unreplayable litter" : "";
    }
    cert.push(rec);
  }
} catch { console.error(`doctor: cannot scan ${root}`); process.exit(2); }

/* ── lane-store rows (consult/swarm/audit) ─────────────────────────────── */
try {
  const records = JSON.parse(readFileSync(stateFile, "utf8"));
  for (const r of Array.isArray(records) ? records : [records]) {
    if (!r || typeof r.runId !== "string") continue;
    if (onlyRun && !(r.runId.includes(onlyRun) || r.runId.endsWith(onlyRun))) continue;
    const rec = { runId: r.runId, kind: r.kind ?? "?", source: stateFile, face_sha256: "row", checksums: "n/a" };
    if (typeof r.status === "string" && r.status !== "running") {
      rec.verdict = LANE_MAP[r.status] ?? "error";
      rec.basis = "sealed-terminal-row";
      rec.terminal = r.status;
    } else {
      const owner = Number.isInteger(r.ownerPid) ? r.ownerPid : null;
      rec.verdict = owner !== null && !pidAlive(owner) ? "suspected" : "live";
      rec.basis = "no-sealed-row";
      rec.terminal = "none";
      rec.note = rec.verdict === "suspected" ? `owner pid ${String(owner)} dead; the reaper (plugin setup / wait door) seals ORPHANED-BY-RESTART — that sealed row, not this line, is the certificate` : "";
    }
    cert.push(rec);
  }
} catch { /* no store: chambers-only diagnosis */ }

cert.sort((a, b) => a.verdict.localeCompare(b.verdict) || a.runId.localeCompare(b.runId));
if (flags.get("json")) { console.log(JSON.stringify({ at, root, stateFile, cert }, null, 1)); process.exit(0); }
console.log(`# sibyl run-doctor — ${at}  (read-only; verdicts error/timeout ONLY from sealed terminal rows)`);
for (const c of cert) {
  const line = [`doctor ${c.runId}`, `verdict=${c.verdict}`, `basis=${c.basis}`, `terminal=${c.terminal}`,
    `kind=${c.kind}`, `face_sha256=${String(c.face_sha256).slice(0, 12)}`, `checksums=${c.checksums}`].join(" ");
  console.log(line);
  if (c.dissent !== undefined) console.log(`  dissent board=${c.dissent.board} sha256=${c.dissent.sha256.slice(0, 12)} row=${c.dissent.row} face-wins=${c.dissent["face-wins"]}`);
  if (c.note !== undefined && c.note !== "") console.log(`  note: ${c.note}`);
  const p = c["redispatch-proposal"];
  if (p !== undefined) {
    console.log(`  redispatch-proposal ${p.bind}`);
    console.log(`    ${p.command}`);
    console.log(`    STATUS=${p.status}`);
  }
}
const dead = cert.filter((c) => c.verdict === "error" || c.verdict === "timeout").length;
console.log(`# runs=${String(cert.length)} certified-dead=${String(dead)} suspected=${String(cert.filter((c) => c.verdict === "suspected").length)} live=${String(cert.filter((c) => c.verdict === "live").length)} ok=${String(cert.filter((c) => c.verdict === "ok").length)}`);
// FREEZE MUST BE LOUD (owner ruling 2026-11-20: frozen-by-design is fine,
// SILENTLY frozen is the defect): every scan states the apply-side status,
// the awaiting-ruling count, and where the ruling lives.
{
  const frozen = cert.filter((c) => c["redispatch-proposal"] !== undefined).length;
  console.log(
    `# apply-side=FROZEN (by design, ruling ref journal L-10): ${String(frozen)} redispatch proposal(s) printed above await owner ruling; ` +
      `frozen means the doctor PRINTS commands and never runs them — a human may execute any printed command today.`,
  );
}
