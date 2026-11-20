// provenance: v1.1 chamber tests — the 民主 engine (rounds, receipts, blind
// isolation, terminals L6, kill-injection A2-mechanism) and the 集中 voice
// (ONE conclusion, fail-closed, sealed dissent). Scripted Lane: every role is
// a fake member writing its artifact then reporting process facts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  artifactRel,
  parseJudgeRound,
  runChamber,
  type ChamberConfig,
  type ChamberRole,
  type LaunchFacts,
  type Lane,
} from "../src/chamber/protocol.ts";
import { buildVoice, renderVoice, singleVoiceCheck, conclude } from "../src/chamber/synthesis.ts";
import { computeDrawCommit } from "../src/lane/seating.ts";
import { loadLedger } from "../src/state/chamber.ts";

type Behavior = (role: string, message: string, rel: string) => Promise<LaunchFacts> | LaunchFacts;

const TITLE_RE = /-(evidence|pro|con|judge)-r(\d+)-(draft|rebuttal|verdict)$/;

function relFromTitle(title: string): string {
  const m = TITLE_RE.exec(title);
  assert.ok(m !== null, `stub cannot parse title: ${title}`);
  return artifactRel(m[1] as ChamberRole, Number(m[2]), m[3] as "draft" | "rebuttal" | "verdict");
}

function stubLane(behavior: Behavior): Lane & { messages: string[]; killed: string[]; launches: number } {
  const lane = {
    messages: [] as string[],
    killed: [] as string[],
    launches: 0,
    async launch(req: { role: string; title: string; modelId: string; message: string }): Promise<LaunchFacts> {
      lane.launches += 1;
      lane.messages.push(req.message);
      return await behavior(req.role, req.message, relFromTitle(req.title));
    },
    async kill(role: string): Promise<{ ok: boolean }> {
      lane.killed.push(role);
      return { ok: true };
    },
  };
  return lane;
}

const POOL = {
  default: { providerID: "local-qwen", modelID: "m1" },
  alt: { providerID: "local-qwen", modelID: "m2" },
};
const SLOTS: Record<ChamberRole, string> = { evidence: "default", pro: "default", con: "alt", judge: "default" };

function ok(): LaunchFacts {
  return { ok: true, rc: 0, signal: null, timedOut: false };
}
function dead(): LaunchFacts {
  return { ok: false, rc: null, signal: "SIGKILL", timedOut: false };
}
function timeout(): LaunchFacts {
  return { ok: false, rc: null, signal: "SIGKILL", timedOut: true };
}
function salvaged(): LaunchFacts {
  return { ok: true, rc: 0, signal: null, timedOut: false, salvagedMs: 4_321 };
}

test("salvage disclosure reaches the chamber face: kept work converges AND the gap line lands in notes (judge b33e named gap; no prior chamber-level test)", async (t) => {
  const { dir, cfgBase } = await fixture("salv");
  t.after(() => rm(dir, { recursive: true, force: true }));
  let salvagedOnce = false;
  const lane = stubLane(async (role, _msg, rel) => {
    const content = DEFAULT_CONTENT(role, rel);
    if (content !== null) {
      const abs = join(dir, "run", rel);
      await mkdir(join(abs, ".."), { recursive: true });
      await writeFile(abs, content, "utf8");
    }
    if (role === "con" && !salvagedOnce) {
      salvagedOnce = true;
      return salvaged();
    }
    return ok();
  });
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "CONVERGED", "work completed within grace is KEPT — convergence proceeds");
  assert.equal(res.gaps.length, 1);
  assert.match(res.gaps[0] ?? "", /^con round 1 \(draft\): SALVAGED — completed 4321ms past its deadline within grace/);
  assert.match(res.record.notes ?? "", /SALVAGED/, "the run record face carries the disclosure, not just the live gaps array");
  // Design pinned as-shipped (owner-ratified patch rides the gap channel): ANY gap
  // downgrades a converged verdict to NEEDS_HUMAN — incl. the SALVAGED disclosure.
  // Whether the disclosure class should be exempt is an open semantic fork for the
  // owner; this test locks current behavior, not the desired one.
  const voice = buildVoice(res);
  assert.equal(voice.conclusion, "NEEDS_HUMAN", "gap-channel demotion — current design");
  assert.ok((voice.confidence ?? 1) <= 0.5, "demoted confidence capped at 0.5");
  assert.match(voice.rationale.join(" "), /SALVAGED/, "the voice names why it demoted");
});

const JUDGE_CONVERGED = JSON.stringify({
  convergence: "CONVERGED",
  conclusion: "APPROVE",
  confidence: 0.8,
  reasons: ["merit A holds against evidence"],
  must_fix: [],
  charges: [],
});

async function fixture(label: string): Promise<{ dir: string; cfgBase: Omit<ChamberConfig, "lane"> }> {
  const dir = await mkdtemp(join(tmpdir(), `sibyl-proto-${label}-`));
  const runDir = join(dir, "run");
  await mkdir(runDir, { recursive: true });
  const targetPath = join(dir, "target.md");
  await writeFile(targetPath, "# artifact\nclaims to review\n", "utf8");
  return {
    dir,
    cfgBase: {
      runId: `r-${label}`,
      runDir,
      goal: "is the artifact sound",
      targetPath,
      ledgerPath: join(dir, "chamber-ledger.jsonl"),
      seed: "seed-1",
      maxRounds: 3,
      pool: POOL,
      policy: { allowedPrefixes: ["local-"] },
      slots: SLOTS,
      judgePoolIds: ["local-qwen/m1", "local-qwen/m2"],
    },
  };
}

function writer(dir: string, contentFor: (role: string, rel: string) => string | null): Behavior {
  return async (role, _msg, rel) => {
    const content = contentFor(role, rel);
    if (content === null) return role === "judge" ? dead() : ok();
    const abs = join(dir, "run", rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content, "utf8");
    return ok();
  };
}

const DEFAULT_CONTENT = (role: string, _rel: string): string | null =>
  role === "judge"
    ? JUDGE_CONVERGED
    : role === "evidence"
      ? `{"probe":"ls","found":"target.md","class":"doc","note":"t"}\n`
      : `## ${role} body ${role.toUpperCase()}-MARKER\ncontent\n`;

test("chamber CONVERGED path: 6 artifacts recorded, ledger serial 1, spotcheck verifies, voice APPROVE", async (t) => {
  const { dir, cfgBase } = await fixture("conv");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(writer(dir, DEFAULT_CONTENT));
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "CONVERGED");
  assert.equal(res.record.artifacts.length, 6); // ev + pro + con + 2 rebuttals + judge
  assert.equal(res.record.evidenceRows, 1);
  assert.equal(res.gaps.length, 0);
  const voice = buildVoice(res);
  assert.equal(voice.conclusion, "APPROVE");
  assert.equal(voice.serial, 1);
  const rendered = renderVoice(voice);
  assert.ok(singleVoiceCheck(rendered, res.record).ok, rendered);
  execFileSync("sha256sum", ["-c", "CHECKSUMS.txt"], { cwd: join(dir, "run"), stdio: "pipe" });
  const ledger = await loadLedger(cfgBase.ledgerPath);
  assert.equal(ledger.rows.length, 1);
  assert.equal(ledger.rows[0]?.terminal, "CONVERGED");
  assert.equal(ledger.dropped.length, 0);
});

test("blind isolation: round-1 pro/con prompts never carry the other's marker; cross-critique DOES", async (t) => {
  const { dir, cfgBase } = await fixture("blind");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(writer(dir, DEFAULT_CONTENT));
  await runChamber({ ...cfgBase, lane });
  const [proDraft, conDraft] = [lane.messages[1] ?? "", lane.messages[2] ?? ""];
  assert.ok(!proDraft.includes("CON-MARKER") && !conDraft.includes("PRO-MARKER"), "drafts are blind");
  const rebs = lane.messages.slice(3, 5);
  assert.ok(rebs.some((m) => m.includes(join(dir, "run", "con", "round-1.md"))), "pro cross-critique is given con's written path");
  assert.ok(rebs.some((m) => m.includes(join(dir, "run", "pro", "round-1.md"))), "con cross-critique is given pro's written path");
});

test("E2 start-line law: drawCommit binds pool+seed and exists on the record at ZERO launches", async (t) => {
  const { dir, cfgBase } = await fixture("draw");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(writer(dir, DEFAULT_CONTENT));
  let commitAtStart = "";
  let launchesAtStart = -1;
  await runChamber({ ...cfgBase, lane }, (rec) => {
    commitAtStart = rec.drawCommit;
    launchesAtStart = lane.launches;
  });
  assert.equal(launchesAtStart, 0, "commit recorded before any launch");
  assert.equal(commitAtStart, computeDrawCommit(cfgBase.judgePoolIds, cfgBase.seed));
});

test("NEEDS_ROUND round 2 then CONVERGED; charges flow into prompts; disagreement log grows", async (t) => {
  const { dir, cfgBase } = await fixture("r2");
  t.after(() => rm(dir, { recursive: true, force: true }));
  let judgeSeen = 0;
  const lane = stubLane(
    writer(dir, (role, rel) => {
      if (role !== "judge") return DEFAULT_CONTENT(role, rel);
      judgeSeen += 1;
      return judgeSeen === 1
        ? JSON.stringify({
            convergence: "NEEDS_ROUND",
            conclusion: "REJECT",
            confidence: 0.4,
            reasons: ["charge N1 uncited"],
            must_fix: ["cite N1"],
            charges: ["N1 uncited claim"],
          })
        : JUDGE_CONVERGED;
    }),
  );
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "CONVERGED");
  assert.equal(res.record.rounds, 2);
  const r2Pro = lane.messages.find((m) => m.includes("Prior open charges"));
  assert.ok(r2Pro !== undefined && r2Pro.includes("N1 uncited claim"), "charges flow into the next round");
  const log = await readFile(join(dir, "run", "DISAGREEMENT-LOG.md"), "utf8");
  assert.match(log, /## round 1 — NEEDS_ROUND/);
  assert.match(log, /## round 2 — CONVERGED/);
});

test("A2 mechanism: judge killed mid-phase → MEMBER_LOST, partials kept, voice NEEDS_HUMAN", async (t) => {
  const { dir, cfgBase } = await fixture("kill");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(
    writer(dir, (role, rel) => (role === "judge" ? null : DEFAULT_CONTENT(role, rel))),
  );
  const res = await runChamber({ ...cfgBase, lane, killInjection: { role: "judge", afterMs: 1 } });
  assert.equal(res.terminal, "MEMBER_LOST");
  // Order between the injected kill and the close() sweep is a scheduler race under load;
  // the deterministic facts are the COUNTS: judge killed TWICE (injection + sweep) and every
  // role swept (slice-2 law: no survivor outlives the terminal transition).
  assert.deepEqual([...lane.killed].sort(), ["con", "evidence", "judge", "judge", "pro"], "injection kill recorded (judge appears twice: injected + swept) plus one sweep kill per role");
  assert.equal(res.record.artifacts.length, 6, "five clash receipts survive AND the judge's interim seed is recorded (parseable partial, L5)");
  const jDead = res.record.artifacts.find((a) => a.role === "judge");
  assert.equal(jDead?.signal, "SIGKILL", "the dead judge's receipt carries its process fact, not a clean exit");
  const voice = buildVoice(res);
  assert.equal(voice.conclusion, "NEEDS_HUMAN");
  assert.equal(voice.confidence, 0);
  assert.match(voice.rationale.join(" "), /judge round 1/);
});

// SimpleCut failure 2026-11-19 class: a member timeout WITH bytes must not
// execute the completed roles — the partial is hashed+sealed, so the chamber
// consumes it and the judge still speaks. Zero-byte absence is the NAMED-VACANCY
// class (slice-5): the drawn judge advances once and the run floors at
// NEEDS_HUMAN — see the vacancy tests below (old all-or-nothing MEMBER_LOST
// stands only out of quota).
test("member draft timeout WITH partial bytes → partial consumed, judge speaks, gap discloses", async (t) => {
  const { dir, cfgBase } = await fixture("partial");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(async (role, _msg, rel) => {
    const abs = join(dir, "run", rel);
    await mkdir(join(abs, ".."), { recursive: true });
    if (role === "con" && rel === artifactRel("con", 1, "draft")) {
      await writeFile(abs, "partial con case: two of five points written", "utf8");
      return timeout();
    }
    await writeFile(abs, DEFAULT_CONTENT(role, rel) ?? "", "utf8");
    return ok();
  });
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "CONVERGED", "one timed-out partial does not kill the run — judging proceeds");
  assert.ok(res.gaps.some((g) => /con round 1 \(draft\): timeout; artifact PARTIAL kept — CONSUMED downstream/.test(g)), res.gaps.join(" | "));
  const conArt = res.record.artifacts.find((a) => a.role === "con" && a.round === 1 && a.phase === "draft");
  assert.ok(conArt !== undefined && conArt.timedOut && conArt.bytes > 0, "partial recorded with its process facts");
  assert.match(res.record.notes ?? "", /PARTIAL kept — CONSUMED/, "disclosure rides the run record face");
});

// ── NAMED-VACANCY law (slice-5, verdict 152a pillar-4): one absent debater
// advances the drawn judge once; the run can NEVER speak an approvable grade.
test("named-vacancy: zero-byte con draft (timeout) → judge advanced, voice NEEDS_HUMAN never approvable", async (t) => {
  const { dir, cfgBase } = await fixture("vac-tmo");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(async (role, _msg, rel) => {
    const abs = join(dir, "run", rel);
    await mkdir(join(abs, ".."), { recursive: true });
    if (role === "con" && rel === artifactRel("con", 1, "draft")) return timeout(); // no bytes at all
    await writeFile(abs, DEFAULT_CONTENT(role, rel) ?? "", "utf8");
    return ok();
  });
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "CONVERGED", "the debate reaches the judge instead of annihilating");
  const vline = res.gaps.find((g) => g.startsWith("NAMED-VACANCY"));
  assert.ok(vline !== undefined && /con round 1 \(draft\) absent \(timeout, zero bytes\)/.test(vline), res.gaps.join(" | "));
  const jPrompt = lane.messages.find((m) => m.includes("NAMED-VACANCY (disclosed)"));
  assert.ok(jPrompt !== undefined, "the SAME drawn judge is told about the vacancy (no second judging voice)");
  const voice = buildVoice(res);
  assert.equal(voice.conclusion, "NEEDS_HUMAN", "judge signed APPROVE yet the vacancy floor holds — never approvable");
  assert.ok((voice.confidence ?? 1) <= 0.3, "vacancy confidence capped at 0.3");
  assert.ok((voice.rationale[0] ?? "").startsWith("NAMED-VACANCY"), "the named absence leads the external voice");
});

test("named-vacancy: zero-bytes-WRITTEN pro rebuttal → advance with survivor material, seen-list has no phantoms", async (t) => {
  const { dir, cfgBase } = await fixture("vac-reb");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(
    writer(dir, (role, rel) =>
      role === "pro" && rel === artifactRel("pro", 1, "rebuttal") ? "" : DEFAULT_CONTENT(role, rel),
    ),
  );
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "CONVERGED");
  assert.ok(res.gaps.some((g) => g.startsWith("NAMED-VACANCY") && g.includes("pro round 1 (rebuttal) absent (alive, zero bytes)")), res.gaps.join(" | "));
  const jPrompt = lane.messages.find((m) => m.includes("INDEPENDENT JUDGE")) ?? "";
  assert.ok(!jPrompt.includes(join(dir, "run", artifactRel("pro", 1, "rebuttal"))), "absent artifact never handed to the judge as a phantom path");
  assert.ok(jPrompt.includes(join(dir, "run", artifactRel("con", 1, "rebuttal"))), "survivor material IS in the seen-list");
  assert.equal(buildVoice(res).conclusion, "NEEDS_HUMAN");
});

test("named-vacancy QUOTA: both round-1 drafts absent → old fail-closed MEMBER_LOST stands", async (t) => {
  const { dir, cfgBase } = await fixture("vac-quota");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(
    writer(dir, (role, rel) =>
      (role === "pro" || role === "con") && rel === artifactRel(role, 1, "draft") ? "" : DEFAULT_CONTENT(role, rel),
    ),
  );
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "MEMBER_LOST", "zero debate faces = no judge to advance to (duality quota)");
  assert.ok(!res.gaps.some((g) => g.startsWith("NAMED-VACANCY")), "quota-exhausted path keeps the L6 gap, not a vacancy line");
  assert.equal(buildVoice(res).conclusion, "NEEDS_HUMAN");
});

test("named-vacancy QUOTA: evidence absence is NEVER vacatable — foundation missing stays MEMBER_LOST", async (t) => {
  const { dir, cfgBase } = await fixture("vac-ev");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(writer(dir, (role) => (role === "evidence" ? "" : DEFAULT_CONTENT(role, ""))));
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "MEMBER_LOST", "evidence vacancy tolerated = 0");
  assert.equal(lane.launches, 1, "no debate launched without a foundation");
});

test("judge timeout with PARTIAL artifact → TIMEOUT terminal, partial hashed into record", async (t) => {
  const { dir, cfgBase } = await fixture("tmo");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(
    async (role, _msg, rel) => {
      const abs = join(dir, "run", rel);
      await mkdir(join(abs, ".."), { recursive: true });
      if (role === "judge") {
        await writeFile(abs, '{"convergence":"CONVER', "utf8"); // half-written
        return timeout();
      }
      await writeFile(abs, DEFAULT_CONTENT(role, rel) ?? "", "utf8");
      return ok();
    },
  );
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "TIMEOUT");
  const jArt = res.record.artifacts.find((a) => a.role === "judge");
  assert.ok(jArt !== undefined && jArt.timedOut, "partial judge artifact recorded");
  assert.equal(buildVoice(res).conclusion, "NEEDS_HUMAN");
});

test("rounds exhausted → NEEDS_ROUND + open charges surface; conclude never defaults to APPROVE", async (t) => {
  const { dir, cfgBase } = await fixture("exh");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(
    writer(dir, (role, rel) => {
      if (role !== "judge") return DEFAULT_CONTENT(role, rel);
      return JSON.stringify({
        convergence: "NEEDS_ROUND",
        conclusion: "REJECT",
        confidence: 0.3,
        reasons: ["unresolved"],
        must_fix: ["x"],
        charges: ["C-open", "D-open"],
      });
    }),
  );
  const res = await runChamber({ ...cfgBase, lane, maxRounds: 2 });
  assert.equal(res.terminal, "NEEDS_ROUND");
  assert.equal(res.record.rounds, 2);
  const voice = buildVoice(res);
  assert.equal(voice.conclusion, "NEEDS_HUMAN");
  assert.equal(voice.open_charges, 2);
  assert.ok(singleVoiceCheck(renderVoice(voice), res.record).ok);
});

test("start-line denials launch NOTHING: denied seat, denied judge pool id, malformed judge JSON grammar", async (t) => {
  const { dir, cfgBase } = await fixture("deny");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane1 = stubLane(writer(dir, DEFAULT_CONTENT));
  const r1 = await runChamber({
    ...cfgBase,
    lane: lane1,
    pool: { ...POOL, cloud: { providerID: "openai", modelID: "gpt-x" } },
    slots: { ...SLOTS, con: "cloud" },
  });
  assert.equal(lane1.launches, 0, "policy-denied resolved seat => zero launches (E4/F1)");
  assert.equal(r1.terminal, "NEEDS_ROUND");
  assert.match(r1.record.notes ?? "", /seats denied/);

  const lane2 = stubLane(writer(dir, DEFAULT_CONTENT));
  const r2 = await runChamber({ ...cfgBase, lane: lane2, judgePoolIds: ["local-qwen/m1", "openai/cloudy"] });
  assert.equal(lane2.launches, 0, "policy-violating pool entry => zero launches");
  assert.match(r2.record.notes ?? "", /policy-denied ids/);

  const { dir: dir3, cfgBase: cfg3 } = await fixture("grammar");
  t.after(() => rm(dir3, { recursive: true, force: true }));
  const lane3 = stubLane(
    writer(dir3, (role, rel) => (role === "judge" ? "the artifact is good, i like it" : DEFAULT_CONTENT(role, rel))),
  );
  const r3 = await runChamber({ ...cfg3, lane: lane3 });
  assert.equal(r3.terminal, "NEEDS_ROUND", "unparseable verdict is fail-closed, never laundered");
  assert.equal(conclude(r3).conclusion, "NEEDS_HUMAN");
});

test("parseJudgeRound grammar: strict acceptance and refusal table", () => {
  assert.ok(parseJudgeRound(JUDGE_CONVERGED));
  const fence = String.fromCharCode(96, 96, 96);
  assert.ok(parseJudgeRound(fence + "json\n" + JUDGE_CONVERGED + "\n" + fence));
  assert.equal(parseJudgeRound(JSON.stringify({ ...JSON.parse(JUDGE_CONVERGED), convergence: "MAYBE" })), null);
  assert.equal(parseJudgeRound(JSON.stringify({ ...JSON.parse(JUDGE_CONVERGED), confidence: 2 })), null);
  assert.equal(
    parseJudgeRound(JSON.stringify({ convergence: "CONVERGED", conclusion: "REJECT", confidence: 0.5, reasons: [], must_fix: [], charges: [] })),
    null,
    "REJECT without reasons is unactionable",
  );
  assert.equal(parseJudgeRound("prose only"), null);
});

test("voice independence leg: an UNVERIFIABLE launch names itself in the ONE VOICE render", async (t) => {
  const { dir, cfgBase } = await fixture("v-ind-unver");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(writer(dir, DEFAULT_CONTENT));
  const res = await runChamber({
    ...cfgBase,
    lane,
    independence: { status: "UNVERIFIABLE", convenerChain: [], evidence: "bare CLI launch: test-probe" },
  });
  const voice = buildVoice(res);
  assert.equal(voice.independence, "UNVERIFIABLE — bare CLI launch: test-probe");
  const rendered = renderVoice(voice);
  assert.match(rendered, /^independence: UNVERIFIABLE — bare CLI launch: test-probe$/m);
  assert.ok(singleVoiceCheck(rendered, res.record).ok, "one-voice verify still true with the added face line");
});

test("voice independence leg: a record without the leg (pre-W1 shape) self-marks MISSING, never silent", async (t) => {
  const { dir, cfgBase } = await fixture("v-ind-missing");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(writer(dir, DEFAULT_CONTENT));
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.record.independence, undefined);
  assert.match(buildVoice(res).independence, /^MISSING-PRE-W1/);
});

/* ── slice-2 blackboard (PROGRESS.jsonl): telemetry DATA face, closed enum ── */

test("slice-2 board: PROGRESS.jsonl carries run-start, every phase start/end, run-end; reaps count survivors", async (t) => {
  const { dir, cfgBase } = await fixture("board");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lane = stubLane(writer(dir, DEFAULT_CONTENT));
  await runChamber({ ...cfgBase, lane });
  const rows = (await readFile(join(dir, "run", "PROGRESS.jsonl"), "utf8"))
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(rows[0]?.["ev"], "run-start", "board opens with the run birth");
  assert.equal(rows[rows.length - 1]?.["ev"], "run-end");
  assert.equal(rows[rows.length - 1]?.["terminal"], "CONVERGED");
  const starts = rows.filter((r) => r["ev"] === "phase-start").length;
  const ends = rows.filter((r) => r["ev"] === "phase-end").length;
  assert.equal(starts, lane.launches, "one phase-start per launch");
  assert.equal(ends, lane.launches, "one phase-end per launch");
  assert.ok(rows.some((r) => r["ev"] === "phase-start" && r["role"] === "judge" && r["kind"] === "verdict"), "judge phase is visible while it runs");
  // stub lane reports every sweep kill as a survivor (real lane refuses dead
  // roles with no pidfile) — the board must have reaped exactly those:
  assert.equal(rows.filter((r) => r["ev"] === "orphan-reap").length, 4);
});

test("LAW: birth attribution rides every face — START carries birth + serial forward", async () => {
  // live-load retest 2026-11-20 wound: startRecord overwrote the CLI birth face,
  // so RUNNING runs showed no attribution on the progress face.
  const { dir, cfgBase } = await fixture("birthlaw");
  const facePath = join(dir, "run", "run-record.json");
  await mkdir(join(dir, "run"), { recursive: true });
  await writeFile(facePath, JSON.stringify({
    schema: 1, runId: cfgBase.runId, serial: 1, profile: "review", goal: "g",
    target: cfgBase.targetPath, runDir: cfgBase.runDir, createdAt: "x", updatedAt: "x",
    terminal: null, birth: { pid: 4242, cwd: "/some/cwd", at: "2026-11-20T00:00:00.000Z" },
    roster: [], judgePool: [], seed: "s", drawCommit: "0".repeat(64), judgeModelId: "", rounds: 0, artifacts: [], evidenceRows: 0,
  }), "utf8");
  const lane = stubLane(writer(dir, DEFAULT_CONTENT));
  const res = await runChamber({ ...cfgBase, lane });
  assert.equal(res.terminal, "CONVERGED");
  const face = JSON.parse(await readFile(facePath, "utf8")) as Record<string, unknown>;
  const birth = face["birth"] as Record<string, unknown> | undefined;
  assert.ok(birth !== undefined, "face must carry birth after START");
  assert.equal(birth["pid"], 4242);
  assert.equal(birth["cwd"], "/some/cwd");
  assert.equal(face["serial"], 1, "serial must carry forward from the birth face, not reset");
  const closed = JSON.parse(await readFile(join(dir, "run", "run-record.json"), "utf8")) as Record<string, unknown>;
  assert.ok(closed["birth"] !== undefined, "closed face keeps birth too");
});
