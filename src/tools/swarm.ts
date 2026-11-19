// provenance: original clean-room Sibyl-System implementation (plan task 8), no swarm
// code copied.
//
// sibyl_swarm — a THIN driver of the src/swarm/ pipeline: PLAN (architect emits
// a workflow schema) -> MINT (deterministic worker roster from the PERSONAS
// registry) -> DISPATCH (dependency-wave execution, full drafts into the run's
// spaceDir) -> AGGREGATE (buildReport) -> optional LLM judge (single
// runPersona at the options.swarm.judge slot, output gated by isSwarmVerdict;
// anything else keeps the fail-closed derived verdict). The driver adds no
// policy of its own and NEVER throws at the execute boundary: every stage
// failure lands as `status:"failed"` on the run record and a readable string.

import { join } from "node:path";
import { appendFile, readFile, writeFile } from "node:fs/promises";

import { z } from "zod";

import { defineTool } from "./define.ts";

import { deadFaceCount, deadWithoutRecord, parseTerminalRows } from "../terminal.ts";

import { COUNCILORS } from "../council/index.ts";
import { runPersona } from "../engine/index.ts";
import { assessIndependence, independenceLabel } from "../independence.ts";
import { instrumentFace, rulesLabel } from "../instrument.ts";
import { PERSONAS, SWARM_JUDGE_SYSTEM, SWARM_JUDGE_WORD_CONTRACT } from "../personas.ts";
import { buildReport } from "../swarm/aggregate.ts";
import { dispatchRoster } from "../swarm/dispatcher.ts";
import { mintRoster } from "../swarm/minter.ts";
import { planWorkflow } from "../swarm/planner.ts";
import type { SwarmReport, SwarmVerdict } from "../swarm/types.ts";
import type { RunRecord } from "../state/index.ts";
import { buildRepairDemand } from "./consult.ts";
import { reclaimRunSessions, trackingClient } from "./reclaim.ts";
import { errMessage } from "../util.ts";
import { internalError, readArtifact, slotForModel } from "./shared.ts";
import { DEFAULT_SYNC_WAIT_MS, doorResult, laneReceiptText, startLaneDoor } from "./doors.ts";
import type { ToolContextLike, ToolDeps } from "./shared.ts";

export const SWARM_TOOL_NAME = "sibyl_swarm";

/** Prompt the optional judge sees: the AGGREGATE report, verdict-requested. */
export function buildJudgeInput(report: SwarmReport): string {
  const lines = [
    "You are the SIBYL swarm judge. Review the pipeline report below and rule on the produced artifact set.",
    `DERIVED VERDICT: ${report.verdict}`,
    `ROUNDS: ${String(report.rounds)}`,
    ...report.tasks.map((t) => `TASK ${t.id}: ${t.status}${t.summary === undefined ? "" : ` — ${t.summary}`}`),
    ...report.artifacts.map((a) => `ARTIFACT: ${a}`),
    "",
    SWARM_JUDGE_WORD_CONTRACT,
  ];
  return lines.join("\n");
}

/** One-word verdict extraction; anything unrecognized is not a verdict. */
export function parseJudgeWord(text: string): SwarmVerdict | null {
  const word = text.trim().toUpperCase();
  if (word === "APPROVE" || word === "REJECT" || word === "EXHAUSTED") {
    return word satisfies SwarmVerdict;
  }
  return null;
}

export function buildSwarmTool(deps: ToolDeps) {
  return defineTool(deps, {
    name: SWARM_TOOL_NAME,
    description:
      "SIBYL swarm: decompose a goal+artifact (file path or inline multi-line text, max 256 KiB) with the ARCHITECT " +
      "persona into a dependency-wave workflow, run rotated councilor workers over it, and report the aggregated " +
      "verdict, per-task statuses, and draft artifact paths. Optional single judge pass when judge=true.",
    args: {
      artifact: z.string().min(1).describe("Path to the artifact, or its inline content (multi-line)."),
      goal: z.string().min(1).describe("What the swarm must produce or settle."),
      judge: z.boolean().optional().describe("Run the optional judge persona over the derived report (default: derived verdict only)."),
      async: z
        .boolean()
        .optional()
        .describe("Default true: return a launch receipt immediately (verdict Q4 dual gate). false = bounded sync facade."),
      sync_wait_ms: z
        .number()
        .int()
        .min(0)
        .max(600_000)
        .optional()
        .describe("With async=false: ms to wait for the sealed record (default 60000) before returning the receipt."),
    },
    core: async (args, context) => {
      try {
        return await swarmExecute(deps, args, context);
      } catch (err) {
        return internalError(SWARM_TOOL_NAME, err);
      }
    },
  });
}

type SwarmStageFailure = { stage: string; error: string };

/** Persists a terminal record; `failure` marks the run failed, else done. */
async function finishRun(
  deps: ToolDeps,
  record: RunRecord,
  patch: Partial<RunRecord> & { notes: string },
): Promise<void> {
  await deps.store.appendOrUpdate({
    ...record,
    ...patch,
    updatedAt: new Date().toISOString(),
  });
}

/** Testable core behind the tool wrapper (same signature the host drives). */
export async function swarmExecute(
  deps: ToolDeps,
  args: { artifact: string; goal: string; judge?: boolean | undefined; async?: boolean | undefined; sync_wait_ms?: number | undefined },
  context: ToolContextLike,
): Promise<string> {
  const { client, options, store } = deps;
  const directory = context.directory;

  const read = await readArtifact(args.artifact, directory);
  if (!read.ok) {
    return `SIBYL swarm: ${read.error}`;
  }
  // W1 convener-recusal: assessed before the pipeline runs; the finding rides
  // the terminal record whichever way the workers land.
  const independence = await assessIndependence(client, directory, context.sessionID, read);
  const { record } = await store.createRun({ kind: "swarm", artifact: read.source, goal: args.goal });

  // Async door (slice-3, verdict Q4 dual gate): the pipeline below IS the
  // lane; async (default) answers with a receipt, sync is the bounded facade.
  startLaneDoor(deps.store, record, async () => {
    try {

  // H1 anti-bloat registration (I2 REGISTERED-ONLY): every session created
  // inside this call (architect + repairs, workers, judge) is captured; the
  // convener row predates the call and can never enter this set.
  const created = new Set<string>();
  const runClient = trackingClient(client, created);

  // --- PLAN: architect session; repair starts a FRESH architect session
  // (planWorkflow's repair seam carries no sessionID of its own).
  const architectModel = slotForModel(options.modelPool, undefined, PERSONAS.ARCHITECT.modelSlot);
  const plan = await planWorkflow({
    client: runClient,
    directory,
    architectPersona: { system: PERSONAS.ARCHITECT.system },
    model: architectModel,
    goal: args.goal,
    artifact: read.text,
    timeoutMs: options.timeoutMs,
    rateRetries: options.lane.rateRetries,
    rateRetryBaseMs: options.lane.rateRetryBaseMs,
    parentID: context.sessionID,
    repair: async (_badText, why) => {
      const redo = await runPersona({
        client: runClient,
        directory,
        persona: { system: PERSONAS.ARCHITECT.system },
        model: architectModel,
        inputText:
          `${buildRepairDemand(why)} matching the workflow-schema contract: ` +
          '{"tasks":[{"id","title","instructions","dependsOn"}],"concurrency":<int >= 1>,"notes":<string>}',
        timeoutMs: options.timeoutMs,
        rateRetries: options.lane.rateRetries,
        rateRetryBaseMs: options.lane.rateRetryBaseMs,
        parentID: context.sessionID,
      });
      return redo.ok ? redo.text : "";
    },
  });
  if (!plan.ok) return failRun(deps, record, { stage: "plan", error: plan.error });

  // --- MINT: workers rotate over the PERSONAS councilor entries (no fixed
  // roster constants; models rotate the configured pool in task order).
  const mint = mintRoster(plan.schema, {
    personas: COUNCILORS.map((id) => ({ system: PERSONAS[id].system })),
    modelPool: options.modelPool,
    roundBudget: options.maxRounds,
    timeoutMs: options.timeoutMs,
  });
  if (!mint.ok) return failRun(deps, record, { stage: "mint", error: mint.error });

  // --- DISPATCH: schema-concurrency capped by options.concurrencyK; full
  // worker drafts land as <workerId>.draft.md inside the run's spaceDir.
  const dispatch = await dispatchRoster(mint.roster, {
    client: runClient,
    directory,
    parentID: context.sessionID,
    concurrencyK: Math.min(options.concurrencyK, plan.schema.concurrency),
    staggerMs: options.staggerMs,
    rateRetries: options.lane.rateRetries,
    rateRetryBaseMs: options.lane.rateRetryBaseMs,
    maxRounds: options.maxRounds,
    writeDraft: async ({ taskId, workerId, text }) => {
      const path = join(record.spaceDir, `${workerId}.draft.md`);
      await writeFile(path, `<!-- SIBYL swarm draft task=${taskId} worker=${workerId} -->\n${text}\n`, "utf8");
      return path;
    },
    writeTerminal: (line) => appendFile(join(record.spaceDir, "TERMINALS.txt"), `${line}\n`, "utf8"),
  });
  if (!dispatch.ok) return failRun(deps, record, { stage: "dispatch", error: dispatch.error });

  // --- AGGREGATE + optional judge. buildReport derives the fail-closed
  // verdict; the judge may only REPLACE it with another isSwarmVerdict value.
  let report = buildReport({
    rounds: dispatch.outcome.rounds,
    exhausted: dispatch.outcome.exhausted,
    tasks: dispatch.outcome.tasks,
    artifacts: dispatch.outcome.artifacts,
  });
  let judgeNote = "judge=off";
  if (args.judge === true) {
    const judged = await runPersona({
      client: runClient,
      directory,
      persona: { system: SWARM_JUDGE_SYSTEM },
      model: slotForModel(options.modelPool, options.swarm.judge, undefined),
      inputText: buildJudgeInput(report),
      timeoutMs: options.timeoutMs,
      rateRetries: options.lane.rateRetries,
      rateRetryBaseMs: options.lane.rateRetryBaseMs,
      parentID: context.sessionID,
    });
    const word = judged.ok ? parseJudgeWord(judged.text) : null;
    judgeNote =
      word === null
        ? `judge=inactive (${judged.ok ? "unrecognized verdict word" : `engine: ${judged.error ?? "?"}`}; derived kept)`
        : `judge=${word}${word === report.verdict ? "" : " (overrides derived " + report.verdict + ")"}`;
    if (word !== null) report = { ...report, verdict: word };
  }

  // H1 anti-bloat (council d820): delete the sessions this run created, AFTER
  // TERMINALS.txt + drafts are on disk (they are — dispatch/aggregate
  // completed above). Failed runs never reach here: their sessions are kept
  // for salvage and age into the ordinary reap tiers.
  const reclaim = await reclaimRunSessions({
    client,
    directory,
    spaceDir: record.spaceDir,
    retainSessions: options.retainSessions,
    entries: [...created].map((sessionId) => ({ sessionId, artifactPaths: [join(record.spaceDir, "TERMINALS.txt")] })),
    evidencePaths: [join(record.spaceDir, "TERMINALS.txt"), ...report.artifacts],
  });
  const counts = countTasks(report.tasks);
  // Ballot honesty (the 20260929 miscount class, swarm-side twin of the
  // consult.ts "absence is not a REJECT vote" rule): engine-failed tasks cast
  // NO vote. Zero completed tasks = no signal -> CANNOT_ANSWER, never a
  // verdict on the artifact. Fail-closed kept: APPROVE still requires all done.
  const noSignal = counts.done === 0;
  // W2 absence-as-disability gate (2026-10-04 campaign, 8 workers 7 dead):
  // every declared task must have left a terminal row in TERMINALS.txt.
  // A declared seat without its row is dead-without-record: it is named on
  // the receipt face and forces CANNOT_ANSWER — never folded into any vote.
  const terminalsText = await readFile(join(record.spaceDir, "TERMINALS.txt"), "utf8").catch(() => "");
  const dead = deadWithoutRecord(
    plan.schema.tasks.map((t) => t.id),
    parseTerminalRows(terminalsText),
  );
  const tag = dead.length > 0 || noSignal ? "CANNOT_ANSWER" : report.verdict === "APPROVE" ? "APPROVE" : "REJECT";
  await finishRun(deps, record, {
    status: "done",
    rounds: report.rounds,
    instrument: instrumentFace(),
    independence,
    reclaim: {
      ran: reclaim.ran,
      ...(reclaim.reason !== undefined ? { reason: reclaim.reason } : {}),
      retainSessions: reclaim.retainSessions,
      deleted: reclaim.deleted.length,
      skipped: reclaim.skipped.length,
      failed: reclaim.failed.length,
    },
    verdict: {
      verdict: tag,
      approvals: counts.done,
      rejects: noSignal || dead.length > 0 ? 0 : tag === "REJECT" ? 1 : 0,
      errors: counts.failed,
      missing: counts.suspended,
    },
    notes:
      `${judgeNote} · independence=${independence.status}${independence.status === "NOT-INDEPENDENT" ? " (self-convoked: report preserved, not in any effective path)" : ""} · ${deadFaceCount(dead)}${dead.length > 0 ? ` (${dead.join(",")} left no terminal row: instrument wounded, not a verdict on the artifact)` : ""}` +
      `${noSignal ? " · zero drafts produced: instrument failure, not a verdict on the artifact" : ""} · ${report.tasks.map((t) => `${t.id}=${t.status}`).join(",")}`,
  });

  const lines = [
    `SIBYL SWARM: ${tag} run ${record.runId} (${deadFaceCount(dead)} rounds=${String(report.rounds)} done=${String(counts.done)} failed=${String(counts.failed)} suspended=${String(counts.suspended)} ${judgeNote})`,
    `  ${independenceLabel(independence)}`,
    ...report.tasks.map((t) => `  task: ${t.id} ${t.status}${t.sessionId === undefined ? "" : ` session=${t.sessionId}`}`),
    ...report.artifacts.map((a) => `  artifact: ${a}`),
    `  ${rulesLabel(instrumentFace())} components=${String(Object.keys(instrumentFace().components).length)}`,
    `  space: ${record.spaceDir}`,
    `  reclaim: ${reclaim.retainSessions ? "retained (retainSessions=true)" : `deleted=${String(reclaim.deleted.length)} skipped=${String(reclaim.skipped.length)} failed=${String(reclaim.failed.length)}`}`,
    `  store: ${store.runsFile}`,
  ];
      return lines.join("\n");
    } catch (err) {
      await deps.store
        .appendOrUpdate({ ...record, status: "failed", updatedAt: new Date().toISOString(), notes: `LANE CRASHED: ${errMessage(err)}` })
        .catch(() => {});
      return `SIBYL swarm: run ${record.runId} FAILED: ${errMessage(err)}`;
    }
  });

  if (args.async ?? true) {
    return laneReceiptText("swarm", record.runId, record.spaceDir, store.runsFile, import.meta.url);
  }
  return doorResult("swarm", store, record.runId, record.spaceDir, import.meta.url, args.sync_wait_ms ?? DEFAULT_SYNC_WAIT_MS);
}

function countTasks(tasks: readonly { status: string }[]): { done: number; failed: number; suspended: number } {
  let done = 0;
  let failed = 0;
  let suspended = 0;
  for (const t of tasks) {
    if (t.status === "done") done += 1;
    else if (t.status === "failed") failed += 1;
    else suspended += 1;
  }
  return { done, failed, suspended };
}

function failRun(deps: ToolDeps, record: RunRecord, failure: SwarmStageFailure): Promise<string> {
  return deps.store
    .appendOrUpdate({
      ...record,
      status: "failed",
      updatedAt: new Date().toISOString(),
      notes: `${failure.stage}: ${failure.error}`,
    })
    .then(() => `SIBYL SWARM: ${failure.stage} failed — ${failure.error} (run ${record.runId} marked failed)`);
}
