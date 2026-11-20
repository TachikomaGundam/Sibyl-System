#!/usr/bin/env node
// TRIAGE shadow-mode (P1-3, verdict 152a lock, verbatim authority):
//   "mechanically computable features only ... shadow-mode >=5 runs against the
//    closed 1/2/2/1 roster with quorum check, named outcome metrics, fail-to-default;
//    skip-round authority restricted to the evidence-gathering round — PRO/CON clash,
//    cross-critique and judge rounds are never skippable; drop the timeout-tier
//    output entirely in v1."
//
// This tool NEVER influences a live run: the chamber protocol never reads it, and
// its output vocabulary is closed to {full, skip-evidence} — there is mechanically
// no path that skips any other round type (non-skippable by construction, not by
// promise). Timeout tiers are absent from v1 per the lock.
//
// Features (pre-run-observable, mechanical only):
//   F1 target_bytes  = byte size of the sealed target copy.
//   F2 domain_markers = count of backtick-quoted tokens and path-like tokens in
//      goal + first 2 KiB of target. Closed regexes:
//        /`[^`\n]{2,60}`/g   and   /[A-Za-z0-9_\-./]+\.(jsonl?|md|ts|mjs|py|json|txt|csv|yaml|toml|c|h|rs|go)\b/g
//      (evidenceRows is a POST-run quantity: scored, never fed back into prediction.)
// Prediction v1 (closed): F1 < 2048 && F2 <= 1 -> skip-evidence, else full.
// Any malformed/missing input -> fail-to-default pred=full (scored fail-default).
// Named outcome metrics per scored run:
//   pred=skip & actual evidence bytes == 0 -> harmless   (skip would have been safe)
//   pred=skip & actual evidence bytes  > 0 -> HARM       (veto signal for promotion)
//   pred=full & terminal == CONVERGED     -> cover
//   pred=full & terminal != CONVERGED     -> miss
//   anything unreadable/malformed/sealed=false -> fail-default
// Sole write surface: --emit appends TSV rows to .omo/evidence/TRIAGE-SHADOW.tsv
// (every row cites run-dir absolute path + face sha256). Runs are read-only here.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, appendFileSync, statSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? dflt : hit.slice(name.length + 3);
};
const has = (name) => args.includes(`--${name}`);

const ROOT = flag("root", "/tmp");
const LEDGER = flag("ledger", join(import.meta.dirname, "..", ".omo", "evidence", "TRIAGE-SHADOW.tsv"));
const LIMIT = Number(flag("limit", "500"));
if (!Number.isFinite(LIMIT) || LIMIT <= 0) {
  console.error("triage-shadow: --limit must be a positive number");
  process.exit(2);
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function scanDirs() {
  const dirs = readdirSync(ROOT)
    .filter((n) => n.startsWith("sibyl-run-"))
    .map((n) => join(ROOT, n))
    .filter((d) => {
      try {
        return statSync(d).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
  return dirs.slice(-LIMIT);
}

const DOMAIN_RES = [
  /`[^`\n]{2,60}`/g,
  /[A-Za-z0-9_\-./]+\.(?:jsonl?|md|ts|mjs|py|json|txt|csv|yaml|toml|c|h|rs|go)\b/g,
];

function countMarkers(text) {
  let n = 0;
  for (const re of DOMAIN_RES) n += (text.match(re) ?? []).length;
  return n;
}

function scoreOne(dir) {
  const facePath = join(dir, "run-record.json");
  if (!existsSync(facePath)) return null; // no face at all: not a chamber run (skip silently)
  let faceBuf;
  try {
    faceBuf = readFileSync(facePath);
  } catch {
    return { id: dir.split("/").pop(), pred: "full", f1: -1, f2: -1, quorum: "fail", actualEvBytes: -1, terminal: "UNREADABLE", score: "fail-default", faceSha: "-", runDir: dir };
  }
  const faceSha = sha256(faceBuf);
  const id = dir.split("/").pop();
  /** @type {{terminal?: string|null, goal?: string, target?: string, roster?: Array<{role: string}>, artifacts?: Array<{role: string, bytes: number}>}} */
  let face;
  try {
    face = JSON.parse(faceBuf.toString("utf8"));
  } catch {
    return { id, pred: "full", f1: -1, f2: -1, quorum: "fail", actualEvBytes: -1, terminal: "MALFORMED-FACE", score: "fail-default", faceSha, runDir: dir };
  }
  const mk = (pred, f1, f2, quorum, evBytes, terminal, score) => ({ id, pred, f1, f2, quorum, actualEvBytes: evBytes, terminal, score, faceSha, runDir: dir });
  // terminal:null = open run, not yet a chamber OUTCOME — not shadow data (silent skip;
  // the >=5 requirement counts sealed outcomes only, never in-flight noise)
  if (face.terminal === null || face.terminal === undefined) return null;
  const roles = new Set((face.roster ?? []).map((r) => r.role));
  const quorum = ["evidence", "pro", "con", "judge"].every((r) => roles.has(r)) ? "ok" : "fail";
  // pre-run features: target copy bytes + markers over goal + target head 2 KiB
  let f1 = -1;
  let f2 = -1;
  try {
    const tgt = typeof face.target === "string" ? face.target : join(dir, "target");
    const buf = readFileSync(tgt);
    f1 = buf.length;
    const head = buf.subarray(0, 2048).toString("utf8");
    f2 = countMarkers(`${String(face.goal ?? "")}\n${head}`);
  } catch {
    return mk("full", f1, f2, quorum, -1, String(face.terminal), "fail-default");
  }
  const pred = f1 < 2048 && f2 <= 1 ? "skip-evidence" : "full";
  const evBytes = (face.artifacts ?? []).filter((a) => a.role === "evidence").reduce((s, a) => s + (Number(a.bytes) || 0), 0);
  let score;
  if (pred === "skip-evidence") score = evBytes === 0 ? "harmless" : "HARM";
  else score = face.terminal === "CONVERGED" ? "cover" : "miss";
  return mk(pred, f1, f2, quorum, evBytes, String(face.terminal), score);
}

const rows = [];
for (const dir of scanDirs()) {
  const r = scoreOne(dir);
  if (r !== null) rows.push(r);
}
for (const r of rows) {
  console.log(`triage run=${r.id} pred=${r.pred} f1=${r.f1} f2=${r.f2} quorum=${r.quorum} actual_ev_bytes=${r.actualEvBytes} terminal=${r.terminal} score=${r.score} face_sha256=${r.faceSha}`);
}
const t = (s) => rows.filter((r) => r.score === s).length;
const predSkip = rows.filter((r) => r.pred === "skip-evidence").length;
console.log(`summary runs=${rows.length} pred-skip=${predSkip} harmless=${t("harmless")} HARM=${t("HARM")} cover=${t("cover")} miss=${t("miss")} fail-default=${t("fail-default")} quorum-fail=${rows.filter((r) => r.quorum === "fail").length} data-requirement=>=5`);
if (rows.length < 5) console.log("NOTE: shadow data under 5 scored runs — promotion discussion is not allowed on this sample");
if (t("HARM") > 0) console.log("VETO SIGNAL: at least one HARM (skip would have destroyed used evidence) — TRIAGE promotion must not proceed");

if (has("emit")) {
  for (const r of rows) {
    appendFileSync(LEDGER, ["TRIAGE-SHADOW", new Date().toISOString(), r.id, r.runDir, r.faceSha, r.pred, `f1=${r.f1}`, `f2=${r.f2}`, r.quorum, `ev=${r.actualEvBytes}`, r.terminal, r.score].join("\t") + "\n", "utf8");
  }
  console.log(`emitted ${rows.length} row(s) -> ${LEDGER}`);
}
process.exit(0);
