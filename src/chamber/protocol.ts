// provenance: original clean-room Sibyl-System implementation (v1.1 chamber),
// no external code copied. 民主 half of 民主集中制: the internal, high-
// intensity clash over broadly-gathered evidence — blind drafts, cross-
// critique, an independently-drawn judge, bounded rounds, explicit terminals.
//
// Isolation property inherited from the adversarial-swarm protocol: no member
// sees another member's RAW output; artifacts on disk are the only medium,
// published deliberately at the cross-critique step. Sessions are phases, not
// personas — one fresh launch per phase keeps collusion surfaces minimal.
//
// All process/IO goes through the injected Lane (unit tests script it; the
// real lane is src/lane/isolated.ts). The protocol is the only writer of
// DISAGREEMENT-LOG.md (mechanical appends from judge output) and assembles
// the run record. Seat/draw/pool-policy failures close the run with ZERO
// launches (E2/E4 are start-line laws).

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * PROGRESS.jsonl — the chamber's blackboard (slice-2, design pillar 1, owner
 * order 2026-11-19 "let the human see which step each chamber is at").
 * Closed-enum append-only TELEMETRY: run-start / phase-start / phase-end /
 * orphan-reap / run-end. It is DATA, never evidence: verdicts, checksums and
 * the ledger never reference it; losing it loses visibility, never truth.
 * Sole write face = this module; sole read face = scripts/run-progress.mjs.
 */
export const PROGRESS_BOARD_FILE = "PROGRESS.jsonl";

async function appendProgress(runDir: string, ev: Record<string, unknown>): Promise<void> {
  try {
    await appendFile(join(runDir, PROGRESS_BOARD_FILE), `${JSON.stringify({ at: new Date().toISOString(), ...ev })}\n`, "utf8");
  } catch (e) {
    // telemetry never breaks a run; the loss itself goes to the runner stream.
    console.error(`progress board append failed (telemetry only): ${e instanceof Error ? e.message : String(e)}`);
  }
}

import { drawJudge, policyAllows, resolveSeat, type SeatPolicy, type SeatPool } from "../lane/seating.ts";
import { extractVerdictJson } from "../verdict/index.ts";
import type { ChamberRecord, RosterRef, TerminalState } from "../state/chamber.ts";
import { finalizeRecord, probeProvenance, RECORD_FILE, sha256Text } from "../state/chamber.ts";
import type { IndependenceRef, InstrumentRef } from "../state/record.ts";

export type ChamberRole = "evidence" | "pro" | "con" | "judge";

export type LaunchFacts = {
  ok: boolean;
  rc: number | null;
  signal: string | null;
  timedOut: boolean;
  /** the role exceeded its deadline yet completed within the salvage grace */
  salvagedMs?: number;
};

export type Lane = {
  launch(req: { role: string; title: string; modelId: string; message: string; launchId: string }): Promise<LaunchFacts>;
  kill(role: string): Promise<{ ok: boolean; reason?: string }>;
};

export type ChamberConfig = {
  runId: string;
  runDir: string;
  goal: string;
  targetPath: string;
  ledgerPath: string;
  seed: string;
  maxRounds: number;
  pool: SeatPool;
  policy: SeatPolicy;
  slots: Record<ChamberRole, string>;
  judgePoolIds: string[];
  lane: Lane;
  /** A2 fault injection: SIGKILL this role's group after N ms of its phase. */
  killInjection?: { role: ChamberRole; afterMs: number };
  now?: () => Date;
  /** W3: the ruler face stamped onto the run record (instrumentFace() of the
   * running build; the runner process records its OWN face, never a copy
   * handed over by the launcher — version identity = the code that speaks). */
  instrument?: InstrumentRef | undefined;
  /** W1: the convener-recusal assessment taken at LAUNCH time (the chamber
   * runner is headless; only the calling tool session can resolve the chain,
   * and it hands the finding over through the run dir, never by trust). */
  independence?: IndependenceRef | undefined;
};

export type JudgeRound = {
  convergence: "CONVERGED" | "NEEDS_ROUND";
  conclusion: "APPROVE" | "REJECT" | "NEEDS_HUMAN";
  confidence: number;
  reasons: string[];
  must_fix: string[];
  charges: string[];
};

export type ChamberResult = {
  record: ChamberRecord;
  judge: JudgeRound | null;
  terminal: TerminalState;
  gaps: string[];
};

export const CHAMBER_ROLES: readonly ChamberRole[] = ["evidence", "pro", "con", "judge"];

export function isChamberRole(v: string): v is ChamberRole {
  return (CHAMBER_ROLES as readonly string[]).includes(v);
}

export function artifactRel(role: ChamberRole, round: number, kind: "draft" | "rebuttal" | "verdict"): string {
  if (role === "evidence") return "evidence/evidence.jsonl";
  if (role === "judge") return `judge/round-${String(round)}.json`;
  const suffix = kind === "rebuttal" ? `-rebuttal-${String(round)}` : `-${String(round)}`;
  return `${role}/round${suffix}.md`;
}

/* ── strict judge verdict parse (fail-closed null, reuses extraction) ── */

export function parseJudgeRound(text: string): JudgeRound | null {
  const json = extractVerdictJson(text);
  if (json === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const conv = o["convergence"];
  const concl = o["conclusion"];
  if (conv !== "CONVERGED" && conv !== "NEEDS_ROUND") return null;
  if (concl !== "APPROVE" && concl !== "REJECT" && concl !== "NEEDS_HUMAN") return null;
  const confidence = o["confidence"];
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
  const arrs = [o["reasons"], o["must_fix"], o["charges"]];
  if (!arrs.every((v) => Array.isArray(v) && v.every((x) => typeof x === "string"))) return null;
  const reasons = o["reasons"] as string[];
  if (concl !== "APPROVE" && reasons.length === 0) return null;
  return {
    convergence: conv,
    conclusion: concl,
    confidence,
    reasons,
    must_fix: o["must_fix"] as string[],
    charges: o["charges"] as string[],
  };
}

/* ── role prompts (each names ONLY what that phase may see) ─────────── */

const CONTRACT = (writeTo: string, sections: string) =>
  `OUTPUT CONTRACT: as you work, WRITE your result incrementally to ${writeTo} (create parent dirs as needed). ` +
  `Required structure: ${sections}. The file on disk is the only receipt that counts; keep the chat reply short. ` +
  `Write ONLY inside your run directory.`;

export function evidencePrompt(cfg: ChamberConfig, abs: string): string {
  return (
    `You are the EVIDENCE GATHERER of a Sibyl review chamber. Goal: "${cfg.goal}". ` +
    `Artifact under review: ${cfg.targetPath}. Enumerate evidence sources BROADLY first ` +
    `(list directories, then sample candidates: the target, adjacent docs/notes, logs, prior reviews). ` +
    `Breadth over depth; no deep analysis. Append one JSON object per line to ${abs}: ` +
    `{"probe":"<command or path read>","found":"<path>","class":"<doc|log|ledger|transcript|other>","note":"<one line>"}. ` +
    CONTRACT(abs, "one JSON object per line")
  );
}

export function proPrompt(cfg: ChamberConfig, round: number, abs: string, charges: string[]): string {
  const chargeBlock = charges.length > 0 ? ` Prior open charges you must answer: ${JSON.stringify(charges)}.` : "";
  return (
    `You are PRO (round ${String(round)}) in a Sibyl adversarial chamber. Goal: "${cfg.goal}". ` +
    `Read ${cfg.targetPath} and the evidence ledger ${join(cfg.runDir, "evidence/evidence.jsonl")}, ` +
    `then argue for the strongest DEFENSIBLE version of the artifact: real merits, each claim citing ledger rows/paths, no spin.` +
    chargeBlock +
    " " +
    CONTRACT(abs, "## Case (numbered claims C1..Cn) and ## Evidence (claim -> cited paths)")
  );
}

export function conPrompt(cfg: ChamberConfig, round: number, abs: string, charges: string[]): string {
  const chargeBlock = charges.length > 0 ? ` Previously contested — sharpen or drop: ${JSON.stringify(charges)}.` : "";
  return (
    `You are CON (round ${String(round)}) in a Sibyl adversarial chamber. Goal: "${cfg.goal}". ` +
    `Read ${cfg.targetPath} and the evidence ledger ${join(cfg.runDir, "evidence/evidence.jsonl")}, ` +
    `then attack the artifact: REAL defects only (correctness, missing evidence, unactionable claims), every charge citing a path or quote.` +
    chargeBlock +
    " " +
    CONTRACT(abs, "## Charges (numbered N1..Nn, each with cited evidence)")
  );
}

export function rebuttalPrompt(cfg: ChamberConfig, role: "pro" | "con", round: number, otherAbs: string, abs: string): string {
  return (
    `You are ${role.toUpperCase()} in cross-critique (round ${String(round)}). Read your opponent's artifact at ${otherAbs} ` +
    `plus the evidence ledger under ${join(cfg.runDir, "evidence")} (you may re-probe primary sources). ` +
    `Respond point by point: CONCEDE what is right, REBUT what is wrong, replies keyed to the opponent's numbering. ` +
    `Never edit the opponent's file; write only your own new file. ` +
    CONTRACT(abs, "## Replies (K1..Kn keyed to opponent numbering) and ## Still Open")
  );
}

export function judgePrompt(cfg: ChamberConfig, round: number, paths: string[], abs: string, vacancy?: string | null): string {
  const vacancyNote =
    vacancy === null || vacancy === undefined
      ? ""
      : ` NAMED-VACANCY (disclosed): ${vacancy}. The absent seat's words DO NOT EXIST — weigh only the material present, ` +
        `never assume the missing side agreed or conceded. A vacancy-carrying run is reported to a human as a ` +
        `NON-APPROVABLE advisory (machine floor NEEDS_HUMAN), so sign your honest assessment without tempering it for ceremony.`;
  return (
    `You are the INDEPENDENT JUDGE (round ${String(round)}) of a Sibyl chamber. You wrote nothing here. ` +
    `FIRST ACTION (no analysis before it): write a valid interim JSON to ${abs} — ` +
    `{"convergence":"NEEDS_ROUND","conclusion":"NEEDS_HUMAN","confidence":0,"reasons":["interim - judging"],"must_fix":[],"charges":[]} — ` +
    `then read the materials and OVERWRITE it with your final verdict as your last action. ` +
    `Read ALL of: ${paths.join(" ; ")} and the original target ${cfg.targetPath}. ` +
    `Re-probe AT MOST the three most load-bearing citations (open the cited file; a citation to a non-existent ` +
    `path is an automatic charge) — time-box yourself, breadth of verification below 3 is enough.` +
    vacancyNote +
    ` Decide if the debate has CONVERGED (no material open charges) and the single review conclusion. ` +
    `The file must end holding EXACTLY ONE JSON object: ` +
    `{"convergence":"CONVERGED"|"NEEDS_ROUND","conclusion":"APPROVE"|"REJECT"|"NEEDS_HUMAN","confidence":<0..1>,` +
    `"reasons":[...],"must_fix":[...],"charges":[...open charges; empty when CONVERGED]}. ` +
    `Also print the same JSON in your reply. Partial or non-JSON output = failure.`
  );
}

/* ── the round engine ────────────────────────────────────────────────── */

type Receipt = { rel: string; facts: LaunchFacts };

async function fileOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

class Protocol {
  #cfg: ChamberConfig;
  #record: ChamberRecord;
  #gaps: string[] = [];
  #launchCount = 0;
  /** named-vacancy quota (slice-5): distinct debater seats vacated this run.
   * Quota = ONE (pro OR con, never evidence, never judge). The advance-to-judge
   * path fires at most once, so double-vacancy is unreachable by construction;
   * the counter is asserted defensively before any advance. */
  #vacancies = 0;
  #killArmed = false;

  constructor(cfg: ChamberConfig, record: ChamberRecord) {
    this.#cfg = cfg;
    this.#record = record;
  }

  get launchCount(): number {
    return this.#launchCount;
  }

  #abs(rel: string): string {
    return join(this.#cfg.runDir, rel);
  }

  addGap(reason: string): void {
    this.#gaps.push(reason);
  }

  async close(terminal: TerminalState, judge: JudgeRound | null): Promise<ChamberResult> {
    // orphan reap (slice-2, verdict lock): every legitimate launch is over at
    // close — any surviving role process group is an orphan by definition and
    // is reaped through the lane's pidfile-only kill BEFORE sealing. Reaped
    // survivors get a board row; never silent, never a fresh-work casualty.
    for (const role of CHAMBER_ROLES) {
      const killed = await this.#cfg.lane.kill(role).catch(() => ({ ok: false }));
      if (killed.ok) await appendProgress(this.#cfg.runDir, { ev: "orphan-reap", role });
    }
    await appendProgress(this.#cfg.runDir, { ev: "run-end", terminal });
    const notes = [this.#record.notes ?? "", ...this.#gaps].filter((s) => s.length > 0).join(" | ");
    const record: ChamberRecord = { ...this.#record, terminal };
    if (notes.length > 0) record.notes = notes;
    const res = await finalizeRecord(record, { writeLedger: { path: this.#cfg.ledgerPath }, checksums: true });
    if (res.ok) return { record: res.record, judge, terminal, gaps: this.#gaps };
    this.#gaps.push(...res.drift);
    const retryRecord: ChamberRecord = { ...record, notes: [record.notes ?? "", `drift: ${res.drift.join("; ")}`].join(" | ") };
    const again = await finalizeRecord(retryRecord, { writeLedger: { path: this.#cfg.ledgerPath }, checksums: true });
    if (!again.ok) throw new Error(`record refused twice: ${again.drift.join("; ")}`);
    return { record: again.record, judge, terminal, gaps: this.#gaps };
  }

  async #phase(
    role: ChamberRole,
    round: number,
    kind: "draft" | "rebuttal" | "verdict",
    prompt: string,
    modelId: string,
  ): Promise<Receipt | null> {
    const cfg = this.#cfg;
    const rel = artifactRel(role, round, kind);
    const title = `sibyl-${cfg.runId}-${role}-r${String(round)}-${kind}`;
    this.#launchCount += 1;
    if (cfg.killInjection !== undefined && cfg.killInjection.role === role && !this.#killArmed) {
      this.#killArmed = true;
      const inject = cfg.killInjection;
      setTimeout(() => {
        void cfg.lane.kill(inject.role);
      }, inject.afterMs);
    }
    // board: announce the launch BEFORE it happens — a reader watching the
    // board sees the phase as in-flight even if the launch never returns.
    await appendProgress(cfg.runDir, { ev: "phase-start", role, round, kind, launch: this.#launchCount });
    const facts = await cfg.lane.launch({ role, title, modelId, message: prompt, launchId: `r${String(round)}-${kind}` });
    if (facts.salvagedMs !== undefined) {
      this.#gaps.push(`${role} round ${String(round)} (${kind}): SALVAGED — completed ${String(facts.salvagedMs)}ms past its deadline within grace (work kept; a hung role would still die at grace end, timeout semantics unchanged)`);
    }
    const text = await fileOrEmpty(this.#abs(rel));
    if (text.trim().length > 0) {
      this.#record.artifacts.push({
        role,
        round,
        phase: kind,
        relPath: rel,
        sha256: sha256Text(text),
        bytes: Buffer.byteLength(text, "utf8"),
        presentAt: (cfg.now?.() ?? new Date()).toISOString(),
        rc: facts.rc,
        signal: facts.signal,
        timedOut: facts.timedOut,
      });
    }
    // board: one phase-end row per launch, BEFORE the branching — every
    // return path below is covered by this single emit.
    await appendProgress(cfg.runDir, {
      ev: "phase-end",
      role,
      round,
      kind,
      outcome: facts.ok ? (text.trim().length > 0 ? "ok" : "alive-no-artifact") : facts.timedOut ? "timeout" : "died",
      bytes: Buffer.byteLength(text, "utf8"),
      timedOut: facts.timedOut,
    });
    if (!facts.ok) {
      const why = facts.timedOut ? "timeout" : `rc=${String(facts.rc)} signal=${String(facts.signal)}`;
      const hasBytes = text.trim().length > 0;
      this.#gaps.push(
        `${role} round ${String(round)} (${kind}): ${why}; artifact ${hasBytes ? "PARTIAL kept — CONSUMED downstream (hashed+sealed like any artifact; judge sees the gap note)" : "absent"}`,
      );
      // A dead member WITH bytes stays a receipt: the partial is hashed into the
      // record (above) and sealed — refusing to read verified bytes starves the
      // chamber for work it already has (SimpleCut failure 2026-11-19: one slow
      // role executed five completed roles). A zero-byte member death ALSO keeps
      // its receipt since slice-5: the process facts ride along so the named-
      // vacancy line can name the cause; consumability is still #lost's bytes
      // predicate alone. The judge keeps the all-or-nothing face (A2): a dead
      // judge's interim seed is recorded by the record sweep, never as a verdict.
      if (role === "judge") return hasBytes ? { rel, facts } : null;
      return { rel, facts };
    }
    if (text.trim().length === 0) {
      this.#gaps.push(`${role} round ${String(round)} (${kind}): alive but no artifact on disk (L5 violation)`);
      // members keep the receipt (facts for the vacancy line; #lost decides by
      // bytes); a judge that returns alive-with-nothing dies the run as before.
      return role === "judge" ? null : { rel, facts };
    }
    return { rel, facts };
  }

  #model(role: ChamberRole): string {
    return this.#record.roster.find((r) => r.role === role)?.modelId ?? "";
  }

  /** Judge-phase predicate: all-or-nothing. ANY process death — kill, crash,
   * or timeout — means the judge never signed its verdict. The interim seed
   * (NEEDS_ROUND/NEEDS_HUMAN JSON written pre-launch) is hashed and sealed as
   * the honest partial face, but it never counts as a spoken verdict (A2). */
  #dead(r: Receipt | null): boolean {
    return r === null || !r.facts.ok;
  }

  /** Consumability predicate (member phases): a death is LOST only when there is
   * nothing to consume — no receipt, or zero bytes on disk. Bytes that were
   * written are hashed into the record and sealed by close(), so a partial is
   * as verifiable as a full artifact; cause (timeout vs crash) does not decide,
   * presence does. Judge phase keeps #dead (verdict grammar is all-or-nothing;
   * its interim seed is the designed partial face). */
  #lost(r: Receipt | null): boolean {
    if (r === null) return true;
    const art = this.#record.artifacts.find((a) => a.relPath === r.rel);
    return art === undefined || art.bytes === 0;
  }

  #terminalFor(roundLabel: string, receipts: (Receipt | null)[]): TerminalState {
    if (receipts.some((r) => r !== null && r.facts.timedOut)) return "TIMEOUT";
    this.#gaps.push(`${roundLabel}: member artifact missing or process died (L6 MEMBER_LOST)`);
    return "MEMBER_LOST";
  }

  /** Named-vacancy line (slice-5): the absent seat is recorded with cause; the
   * drawn judge then advances once (quota ONE debater seat — never evidence,
   * never judge, never both drafts of the triggering round). conclude() floors
   * every vacancy-carrying run at NEEDS_HUMAN; this line is the mechanical
   * predicate it reads. Zero-byte timeouts advance too (cause=timeout recorded)
   * — the all-or-nothing TIMEOUT terminal stays for evidence-phase and
   * out-of-quota deaths. */
  #vacancyLine(role: string, round: number, kind: string, r: Receipt | null): string {
    const cause =
      r === null
        ? "no receipt"
        : r.facts.timedOut
          ? "timeout, zero bytes"
          : r.facts.ok
            ? "alive, zero bytes"
            : `process died (rc=${String(r.facts.rc)} signal=${r.facts.signal ?? "none"})`;
    return `NAMED-VACANCY: ${role} round ${String(round)} (${kind}) absent (${cause})`;
  }

  async run(): Promise<ChamberResult> {
    const cfg = this.#cfg;
    if (this.#record.roster.some((r) => r.policyCheck === "deny")) {
      const denied = this.#record.roster
        .filter((r) => r.policyCheck === "deny")
        .map((r) => `${r.role}:${r.denyReason ?? "denied"}`)
        .join(" | ");
      this.#gaps.push(`seats denied before any launch (E2/E4): ${denied}`);
      return await this.close("NEEDS_ROUND", null);
    }

    const evRel = artifactRel("evidence", 0, "draft");
    const ev = await this.#phase("evidence", 0, "draft", evidencePrompt(cfg, this.#abs(evRel)), this.#model("evidence"));
    if (ev !== null) {
      this.#record.evidenceRows = (await fileOrEmpty(this.#abs(evRel))).split("\n").filter((l) => l.trim().length > 0).length;
    }

    let judge: JudgeRound | null = null;
    let charges: string[] = [];

    if (this.#lost(ev)) return await this.close(this.#terminalFor("evidence", [ev ?? null]), null);

    for (let round = 1; round <= cfg.maxRounds; round++) {
      this.#record.rounds = round;
      const proRel = artifactRel("pro", round, "draft");
      const conRel = artifactRel("con", round, "draft");
      const drafts = await Promise.all([
        this.#phase("pro", round, "draft", proPrompt(cfg, round, this.#abs(proRel), charges), this.#model("pro")),
        this.#phase("con", round, "draft", conPrompt(cfg, round, this.#abs(conRel), charges), this.#model("con")),
      ]);
      // Named-vacancy (slice-5): ONE absent debater never annihilates the run.
      // The drawn judge advances once, informed; conclude() floors the run at
      // NEEDS_HUMAN (never approvable). Out of quota (both drafts gone, or a
      // seat already vacated) the old fail-closed MEMBER_LOST path stands.
      const [draftPro, draftCon] = [drafts[0] ?? null, drafts[1] ?? null];
      const lostPro = this.#lost(draftPro);
      const lostCon = this.#lost(draftCon);
      let vacancy: string | null = null;
      if (lostPro || lostCon) {
        if ((lostPro && lostCon) || this.#vacancies >= 1) {
          return await this.close(this.#terminalFor(`round ${String(round)} drafts`, drafts), judge);
        }
        this.#vacancies += 1;
        vacancy = lostCon ? this.#vacancyLine("con", round, "draft", draftCon) : this.#vacancyLine("pro", round, "draft", draftPro);
        this.#gaps.push(vacancy);
      }

      if (vacancy === null) {
        const rebs = await Promise.all([
          this.#phase("pro", round, "rebuttal", rebuttalPrompt(cfg, "pro", round, this.#abs(conRel), this.#abs(artifactRel("pro", round, "rebuttal"))), this.#model("pro")),
          this.#phase("con", round, "rebuttal", rebuttalPrompt(cfg, "con", round, this.#abs(proRel), this.#abs(artifactRel("con", round, "rebuttal"))), this.#model("con")),
        ]);
        const lostReb = rebs.findIndex((d) => this.#lost(d));
        if (lostReb !== -1) {
          if (this.#vacancies >= 1) {
            return await this.close(this.#terminalFor(`round ${String(round)} cross-critique`, rebs), judge);
          }
          this.#vacancies += 1;
          vacancy = this.#vacancyLine(lostReb === 0 ? "pro" : "con", round, "rebuttal", rebs[lostReb] ?? null);
          this.#gaps.push(vacancy);
        }
      }

      const judgeRel = artifactRel("judge", round, "verdict");
      const judgeAbs = this.#abs(judgeRel);
      // mechanical interim seed: at every instant the judge file is parseable
      // (NEEDS_HUMAN/NEEDS_ROUND) — a death mid-judgment yields honest partials
      // instead of a missing receipt. The judge is told to OVERWRITE it.
      if ((await fileOrEmpty(judgeAbs)).trim().length === 0) {
        await writeFile(
          judgeAbs,
          JSON.stringify({ convergence: "NEEDS_ROUND", conclusion: "NEEDS_HUMAN", confidence: 0, reasons: ["interim - judging"], must_fix: [], charges: ["judge has not concluded"] }),
          "utf8",
        );
      }
      // seen-list = material that ACTUALLY EXISTS with bytes (vacancy path may
      // lack a draft and/or the rebuttals); the judge is never handed a phantom.
      const seen = [evRel, proRel, conRel, artifactRel("pro", round, "rebuttal"), artifactRel("con", round, "rebuttal")]
        .filter((rel) => this.#record.artifacts.some((a) => a.relPath === rel && a.bytes > 0))
        .map((r) => this.#abs(r));
      const jr = await this.#phase("judge", round, "verdict", judgePrompt(cfg, round, seen, judgeAbs, vacancy), this.#model("judge"));
      if (this.#dead(jr)) {
        return await this.close(this.#terminalFor(`round ${String(round)} judge`, [jr]), judge);
      }
      const parsed = parseJudgeRound(await fileOrEmpty(this.#abs(judgeRel)));
      if (parsed === null) {
        this.#gaps.push(`judge round ${String(round)}: verdict artifact is not the strict JSON grammar (fail-closed)`);
        return await this.close("NEEDS_ROUND", null);
      }
      judge = parsed;
      charges = parsed.charges;
      await this.#logDisagreement(round, parsed);
      if (parsed.convergence === "CONVERGED") {
        if (parsed.conclusion === "NEEDS_HUMAN") this.#gaps.push(`judge converged with NEEDS_HUMAN: ${parsed.reasons.join("; ")}`);
        return await this.close("CONVERGED", judge);
      }
    }
    this.#gaps.push(`rounds exhausted (${String(cfg.maxRounds)}) with ${String(charges.length)} open charges — human decides whether to continue`);
    return await this.close("NEEDS_ROUND", judge);
  }

  async #logDisagreement(round: number, judge: JudgeRound): Promise<void> {
    const logPath = join(this.#cfg.runDir, "DISAGREEMENT-LOG.md");
    const prior = await fileOrEmpty(logPath);
    const entry =
      `\n## round ${String(round)} — ${judge.convergence} / ${judge.conclusion} (confidence ${String(judge.confidence)})\n` +
      `- open charges: ${judge.charges.length === 0 ? "(none)" : JSON.stringify(judge.charges)}\n` +
      `- judge reasons: ${JSON.stringify(judge.reasons)}\n`;
    await writeFile(logPath, prior + entry, "utf8");
  }
}

/**
 * Resolve every seat through policy BEFORE anything launches; validate the
 * judge pool against policy; draw the judge (E2, commit recorded in the START
 * face). Any start-line failure closes with ZERO lane launches.
 */
export async function runChamber(
  cfg: ChamberConfig,
  onRecord?: (record: ChamberRecord) => void,
): Promise<ChamberResult> {
  await mkdir(join(cfg.runDir, "pids"), { recursive: true });
  await mkdir(join(cfg.runDir, "evidence"), { recursive: true });
  for (const role of CHAMBER_ROLES) await mkdir(join(cfg.runDir, role), { recursive: true });

  const roster: RosterRef[] = CHAMBER_ROLES.map((role) => {
    const d = resolveSeat(role, cfg.slots[role], cfg.pool, cfg.policy);
    return d.ok
      ? { role, slot: d.slot, modelId: d.modelId, policyCheck: "allow" as const }
      : { role, slot: cfg.slots[role], modelId: "", policyCheck: "deny" as const, denyReason: d.deny };
  });

  const poolViolations = cfg.judgePoolIds.filter((id) => !policyAllows(id, cfg.policy));
  const draw = poolViolations.length === 0 ? drawJudge(cfg.judgePoolIds, cfg.seed, cfg.runId) : { ok: false as const, deny: `judge pool contains policy-denied ids: ${poolViolations.join(", ")}` };

  const judgeEntry = roster.find((r) => r.role === "judge");
  if (draw.ok && judgeEntry !== undefined && judgeEntry.policyCheck === "allow") {
    judgeEntry.modelId = draw.draw.modelId;
  } else if (!draw.ok && judgeEntry !== undefined) {
    judgeEntry.policyCheck = "deny";
    judgeEntry.modelId = "";
    judgeEntry.denyReason = draw.deny;
  }

  const drawCommit = draw.ok ? draw.draw.drawCommit : "";
  const record = await startRecord(cfg, roster, drawCommit);
  const proto = new Protocol(cfg, record);
  onRecord?.(record);
  return await proto.run();
}

async function startRecord(cfg: ChamberConfig, roster: RosterRef[], drawCommit: string): Promise<ChamberRecord> {
  const nowIso = (cfg.now?.() ?? new Date()).toISOString();
  const base: ChamberRecord = {
    schema: 1,
    runId: cfg.runId,
    serial: 0,
    profile: "review",
    goal: cfg.goal,
    target: cfg.targetPath,
    runDir: cfg.runDir,
    createdAt: nowIso,
    updatedAt: nowIso,
    terminal: null,
    roster,
    judgePool: [...cfg.judgePoolIds],
    seed: cfg.seed,
    drawCommit,
    judgeModelId: roster.find((r) => r.role === "judge")?.modelId ?? "",
    rounds: 0,
    artifacts: [],
    evidenceRows: 0,
  };
  if (cfg.instrument !== undefined) base.instrument = cfg.instrument;
  if (cfg.independence !== undefined) base.independence = cfg.independence;
  // provenance pin (verdict P0-0): the CLI birth face is authoritative (it
  // saw the ORIGINAL target path); probe here only for library launches.
  let prov: ChamberRecord["provenance"] | undefined;
  const priorFace = await readFile(join(cfg.runDir, RECORD_FILE), "utf8").then((t) => JSON.parse(t) as Record<string, unknown>).catch(() => null);
  if (priorFace !== null && typeof priorFace["provenance"] === "object" && priorFace["provenance"] !== null) {
    const p = priorFace["provenance"] as Record<string, unknown>;
    if (typeof p["repoPath"] === "string" && typeof p["headSha"] === "string" && typeof p["targetSha256"] === "string") {
      prov = { repoPath: p["repoPath"], headSha: p["headSha"], targetSha256: p["targetSha256"] };
    }
  }
  if (prov === undefined) prov = (await probeProvenance(cfg.targetPath)) ?? undefined;
  if (prov !== undefined) base.provenance = prov;
  if (priorFace !== null) {
    // The birth face is authoritative for attribution and serial (live-load retest
    // 2026-11-20: START used to drop birth and reset serial 1 -> 0 on every run).
    const b = priorFace["birth"];
    if (typeof b === "object" && b !== null && typeof (b as Record<string, unknown>)["pid"] === "number") {
      base.birth = {
        pid: (b as { pid: number }).pid,
        cwd: String((b as Record<string, unknown>)["cwd"] ?? ""),
        at: String((b as Record<string, unknown>)["at"] ?? ""),
      };
    }
    if (typeof priorFace["serial"] === "number" && priorFace["serial"] >= 1) base.serial = priorFace["serial"];
  }
  const first = await finalizeRecord(base);
  if (!first.ok) throw new Error(`START record refused: ${first.drift.join("; ")}`);
  await appendProgress(cfg.runDir, { ev: "run-start", runId: cfg.runId, pid: process.pid });
  return first.record;
}
