#!/usr/bin/env node
// run-retro.mjs — RETROSPECTOR carriers + mechanical lesson-verifier (P1-1, owner-approved m01755).
// Rule-based, ZERO LLM. Carriers are the EXISTING ones named by verdict 152a: this script only
// PROPOSES lesson rows into .omo/evidence/LESSONS.md (a ledger, never an injection surface).
// A lesson may guide future SOP only after a HUMAN flips its status proposed->approved; the
// approval decision is the owner's, never this tool's. Every reference is path+sha256 measured
// NOW, so any lesson stays mechanically replayable: --verify re-checks all of them, forever.
//
// SOP/ruler pin: the LESSONS header carries instrumentFace().rulesHash imported from the SAME
// authoritative source the runtime uses (L-SINGLE-SOURCE), next to a copy — never a re-typed one.
//
// Usage:
//   node scripts/run-retro.mjs                       # scan sealed runs, print proposals
//   node scripts/run-retro.mjs --emit                # append NEW proposals (dedup by run+class)
//   node scripts/run-retro.mjs --verify [file]       # re-check every lesson's citations
// Exit: 0 ok; 1 verify found FAILs; 2 root unreadable.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = process.argv.includes("--root") ? argAfter("--root") : "/tmp";
const STATE_FILE = argAfter("--state") ?? process.env.SIBYL_STATE_FILE ?? join(process.env.HOME ?? "", ".sibyl", "runs.json");
const LESSONS = argAfter("--lessons") ?? join(HERE, "..", ".omo", "evidence", "LESSONS.md");

function argAfter(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function sha256File(path) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (d) => h.update(d)).on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}
function rulesPin() {
  // Same authoritative source as the runtime (import, never re-type); degrade with the reason named.
  try {
    const { instrumentFace } = await_import_instrument();
    return { rulesHash: instrumentFace().rulesHash, source: "instrumentFace()" };
  } catch (err) {
    try {
      const head = execFileSync("git", ["-C", join(HERE, ".."), "rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
      return { rulesHash: null, headSha: head, source: `git HEAD fallback (instrument import failed: ${String(err).slice(0, 60)})` };
    } catch (err2) {
      return { rulesHash: null, headSha: null, source: `no pin available (${String(err2).slice(0, 60)})` };
    }
  }
}
// instrumentFace is TS; ESM sync import is impossible. Compute the pin by asking a child
// (same repo, --import hook) ONCE — degrade to git HEAD when src/ is absent (installed-package runs).
function await_import_instrument() {
  const cli = join(HERE, "..", "src", "instrument.ts");
  if (!existsSync(cli)) throw new Error("src/instrument.ts absent");
  const abs = fileURLToPath(new URL("../src/instrument.ts", import.meta.url));
  const out = execFileSync(process.execPath, ["--import", join(HERE, "..", "tools", "register-ts.mjs"), "-e",
    `import('file://${abs}').then(m=>process.stdout.write(JSON.stringify(m.instrumentFace())))`], {
    cwd: join(HERE, ".."), encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"] });
  return { instrumentFace: () => JSON.parse(out) };
}

const CLASSES = new Set(["timeout", "vacancy", "member-lost", "abort", "dissent", "lane-fail"]);
function classify(face) {
  const gaps = Array.isArray(face.gaps) ? face.gaps : [];
  const out = [];
  for (const g of gaps) {
    if (String(g).startsWith("NAMED-VACANCY")) out.push("vacancy");
    else if (/\btimeout\b/i.test(String(g))) out.push("timeout");
  }
  if (face.terminal === "MEMBER_LOST") out.push("member-lost");
  if (face.terminal === "TIMEOUT") out.push("timeout");
  if (face.terminal === "NEEDS_HUMAN" && String(face.notes ?? "").includes("ABORTED")) out.push("abort");
  return [...new Set(out)].filter((c) => CLASSES.has(c));
}

async function scanChambers() {
  const proposals = [];
  const dirs = readdirSync(ROOT).filter((n) => n.startsWith("sibyl-run-"));
  for (const dir of dirs) {
    const runDir = join(ROOT, dir);
    const facePath = join(runDir, "run-record.json");
    if (!existsSync(facePath)) continue;
    let face;
    try { face = JSON.parse(readFileSync(facePath, "utf8")); } catch { continue; }
    if (face.terminal === null || face.terminal === undefined) continue;
    const classes = classify(face);
    const boardPath = join(runDir, "PROGRESS.jsonl");
    // dissent: board run-end terminal differs from the face
    if (existsSync(boardPath)) {
      try {
        const rows = readFileSync(boardPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.ev === "run-end");
        if (rows.length > 0 && rows[rows.length - 1].terminal !== face.terminal) classes.push("dissent");
      } catch { /* board unreadable is not dissent */ }
    }
    for (const cls of [...new Set(classes)]) {
      const refs = [];
      for (const p of [facePath, join(runDir, "CHECKSUMS.txt"), boardPath]) {
        if (existsSync(p)) refs.push({ path: p, sha256: await sha256File(p) });
      }
      proposals.push({
        run: String(face.runId ?? dir.replace("sibyl-run-", "")), cls,
        symptom: `terminal=${face.terminal}` + (cls === "vacancy" || cls === "timeout" ? `; ${(face.gaps ?? []).filter((g) => (cls === "vacancy" ? g.startsWith("NAMED-VACANCY") : /\btimeout\b/i.test(g))).slice(0, 2).join(" | ").slice(0, 140)}` : "") + (face.notes ? `; notes=${String(face.notes).slice(0, 80)}` : ""),
        carrier: "journal", refs,
      });
    }
  }
  return proposals;
}
async function scanLanes() {
  const proposals = [];
  if (!existsSync(STATE_FILE)) return proposals;
  // keep only latest row per runId; only failed ones propose
  const latest = new Map();
  for (const line of readFileSync(STATE_FILE, "utf8").split("\n").filter(Boolean)) {
    let rec; try { rec = JSON.parse(line); } catch { continue; }
    latest.set(rec.runId, rec);
  }
  for (const rec of latest.values()) {
    if (rec.status !== "failed") continue;
    const cls = String(rec.notes ?? "").includes("ORPHANED") ? "abort" : "lane-fail";
    const space = rec.spaceDir && existsSync(join(rec.spaceDir, "input.md")) ? join(rec.spaceDir, "input.md") : null;
    const refs = [{ path: STATE_FILE, sha256: await sha256File(STATE_FILE) }];
    if (space !== null) refs.push({ path: space, sha256: await sha256File(space) });
    proposals.push({ run: rec.runId, cls, symptom: `lane status=failed kind=${rec.kind} notes=${String(rec.notes ?? "").slice(0, 120)}`, carrier: "FOLLOWUPS", refs });
  }
  return proposals.filter((p) => p.run !== undefined);
}

function renderEntry(e, pin) {
  const ts = new Date().toISOString();
  const id = `L-${ts.replaceAll(/[-:]/g, "").slice(0, 15)}-${e.run.slice(-4)}-${e.cls}`;
  return `\nlesson-id: ${id} | status: proposed | added: ${ts} | sop_pin: ${pin.rulesHash ?? pin.headSha ?? "none"} (${pin.source})\nlesson-run: ${e.run} | class: ${e.cls} | carrier: ${e.carrier}\nsymptom: ${e.symptom}\n` + e.refs.map((r) => `ref: ${r.path} sha256=${r.sha256}`).join("\n") + "\n";
}
function existingIds(file) {
  if (!existsSync(file)) return new Set();
  return new Set([...readFileSync(file, "utf8").matchAll(/^lesson-run: (\S+) \| class: (\S+)/gm)].map((m) => `${m[1]}#${m[2]}`));
}
async function emit(proposals, pin) {
  const have = existingIds(LESSONS);
  const fresh = proposals.filter((p) => !have.has(`${p.run}#${p.cls}`));
  if (fresh.length === 0) return { emitted: 0, file: LESSONS };
  const dir = LESSONS.slice(0, LESSONS.lastIndexOf("/"));
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (!existsSync(LESSONS)) {
    appendFileSync(LESSONS, `# LESSONS — retro carrier (proposed/approved only; NEVER an injection surface)\n# approval = a human flips status proposed -> approved; SOP injection needs owner approval (verdict 152a lock).\nsop_pin: ${pin.rulesHash ?? "none"} | source: ${pin.source}\n`);
  }
  for (const p of fresh) appendFileSync(LESSONS, renderEntry(p, pin));
  return { emitted: fresh.length, file: LESSONS };
}
async function verify(file) {
  const text = readFileSync(file, "utf8");
  const blocks = text.split(/\n(?=lesson-id:)/).filter((b) => b.startsWith("lesson-id:"));
  const results = [];
  for (const b of blocks) {
    const id = (b.match(/lesson-id: (\S+)/) ?? [])[1] ?? "?";
    const refs = [...b.matchAll(/^ref: (\S+) sha256=([0-9a-f]{64})$/gm)];
    const problems = [];
    for (const [, path, want] of refs) {
      if (!existsSync(path)) { problems.push(`missing ${path}`); continue; }
      const got = await sha256File(path);
      if (got !== want) problems.push(`hash-drift ${path}`);
    }
    results.push({ id, refs: refs.length, ok: refs.length > 0 && problems.length === 0, problems });
  }
  return results;
}

const pin = rulesPin();
if (process.argv.includes("--verify")) {
  const file = resolve(argAfter("--verify") ?? LESSONS);
  if (!existsSync(file)) { console.error(`verify: unreadable file ${file}`); process.exit(2); }
  const results = await verify(file);
  let bad = 0;
  for (const r of results) {
    if (!r.ok) bad += 1;
    console.log(`verify ${r.id} refs=${String(r.refs)} ${r.ok ? "PASS" : `FAIL ${r.problems.join("; ")}`}`);
  }
  console.log(`retro-verify lessons=${String(results.length)} pass=${String(results.length - bad)} fail=${String(bad)}`);
  process.exit(bad > 0 ? 1 : 0);
}
if (!existsSync(ROOT)) { console.error(`root unreadable: ${ROOT}`); process.exit(2); }
// scan is READ-ONLY against runs and the lane store; the only write face is --emit to LESSONS.
const proposals = [...(await scanChambers()), ...(await scanLanes())];
for (const p of proposals) {
  console.log(`propose ${p.run} class=${p.cls} carrier=${p.carrier} refs=${String(p.refs.length)} :: ${p.symptom.slice(0, 110)}`);
}
let emitted = { emitted: 0, file: LESSONS };
if (process.argv.includes("--emit")) emitted = await emit(proposals, pin);
console.log(`retro scanned-proposals=${String(proposals.length)} emitted=${String(emitted.emitted)} lessons=${emitted.file} sop_pin=${pin.rulesHash ?? pin.headSha ?? "none"}`);
