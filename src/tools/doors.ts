// Async doors (slice-3, 2026-11-20; verdict sibyl-20261119T070218Z-152a Q4 lock):
// the lane BODY stays in-process (it needs the live SDK client for salvage
// polling, session reclaim, and the audit convener), but the door no longer
// holds the caller's session hostage for a multi-minute fan-out. Primary face
// = receipt + wait door (the review-door shape); the sync facade is BOUNDED
// and reads only the sealed record — it never recomputes the vote.
// Registry is per-plugin-process: a serve restart strands running rows (the
// stale-running class is named for the admission slice, not hidden here).

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cliCommand, nodeBinary } from "./review.ts";
import type { RunRecord, RunStore } from "../state/index.ts";
import { errMessage } from "../util.ts";

/** Where a finished lane's full receipt text lands (the facade reads THIS,
 *  not a recomputation). Lives in the run's own spaceDir. */
export const LANE_RECEIPT_FILE = "LANE_RECEIPT.txt";

/** Default facade window (verdict Q4 "queue latency clause"): long enough for
 * healthy ballots, short enough that a saturated lane speaks in receipt
 * instead of holding the seat hostage for 12 minutes. */
export const DEFAULT_SYNC_WAIT_MS = 60_000;

/** slice-4 legacy-orphan age floor: a running row without an ownerPid stamp
 * is only reaped once it has been silent this long (guards the microsecond
 * window between createRun and the door's stamp). */
export const LEGACY_ORPHAN_MIN_MS = 60_000;

const inflight = new Map<string, Promise<void>>();

// ---- slice-4 admission gate (verdict Q6c: conservative static default; the
// raise is gated on an owner capacity receipt, options.lane.maxConcurrentLanes
// is the named lever). FIFO over one process; single-serve is the named
// assumption of the whole runs.json store (rename-serialized).
let gateMax = 2;
let gateRunning = 0;
const gateQueue: (() => void)[] = [];

/** Test/activate seam: sync the gate to parsed options once per process. */
export function configureLaneAdmission(maxConcurrentLanes: number): void {
  gateMax = Math.max(1, Math.floor(maxConcurrentLanes));
}

/** Admission observability (tests, dashboards): current gate occupancy. */
export function laneGateStats(): { running: number; queued: number; max: number } {
  return { running: gateRunning, queued: gateQueue.length, max: gateMax };
}

function acquireSlot(claimed: boolean): Promise<void> {
  // A synchronous claim (counted by the caller at door start) skips the
  // queue; a queued door waits for a release hand-off. Counting sync at door
  // start is what makes queuedNow deterministic for the very next door.
  if (claimed) return Promise.resolve();
  return new Promise<void>((res) => {
    gateQueue.push(res);
  });
}

function releaseSlot(): void {
  const next = gateQueue.shift();
  if (next === undefined) gateRunning -= 1;
  else next(); // slot handed over: count unchanged
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Launch the lane body and return now. body must seal its own record on
 * every path (doors wrap crash-sealing at the call site); this belt catches
 * anything else so nothing rejects into the void.
 * slice-4: stamps ownerPid (the orphan-law anchor) BEFORE the body starts —
 * the store queue preserves write order, so the stamp can never resurrect a
 * sealed row — and queues behind the admission gate, naming itself
 * QUEUED-ADMISSION in notes when it has to wait. */
export function startLaneDoor(store: RunStore, record: RunRecord, body: () => Promise<string>): void {
  if (inflight.has(record.runId)) return; // one identity, one lane
  const queuedNow = gateRunning >= gateMax;
  if (!queuedNow) gateRunning += 1; // synchronous claim (see acquireSlot)
  const stamped: RunRecord = {
    ...record,
    ownerPid: process.pid,
    ...(queuedNow
      ? { notes: `${record.notes !== undefined && record.notes.length > 0 ? `${record.notes} · ` : ""}QUEUED-ADMISSION (gate=${String(gateMax)})` }
      : {}),
    updatedAt: new Date().toISOString(),
  };
  const p = store
    .appendOrUpdate(stamped)
    .catch((err: unknown) => {
      console.error(`[sibyl door] ownerPid stamp failed for ${record.runId}: ${errMessage(err)}`);
    })
    .then(() => acquireSlot(!queuedNow))
    .then(() => body())
    .then(async (text) => {
      await writeFile(join(record.spaceDir, LANE_RECEIPT_FILE), text.endsWith("\n") ? text : `${text}\n`, "utf8").catch((err: unknown) => {
        console.error(`[sibyl door] receipt file write failed for ${record.runId}: ${errMessage(err)}`);
      });
    })
    .catch((err: unknown) => {
      console.error(`[sibyl door] lane ${record.runId} body threw past its own guard: ${errMessage(err)}`);
    })
    .finally(() => releaseSlot());
  inflight.set(record.runId, p);
  void p.finally(() => {
    inflight.delete(record.runId);
  });
}

/** Seal a running row whose lane-holder process is gone. The row is the
 * authority that a lane EXISTS; when its pid is dead the row is a ghost, and
 * ghosts get a named death certificate, never a resurrection. */
export async function orphanSeal(store: RunStore, rec: RunRecord, why: string): Promise<void> {
  await store
    .appendOrUpdate({
      ...rec,
      status: "failed",
      notes: `${rec.notes !== undefined && rec.notes.length > 0 ? `${rec.notes} · ` : ""}ORPHANED-BY-RESTART (${why})`,
      updatedAt: new Date().toISOString(),
    })
    .catch(() => {});
}

/** Reaper seam (plugin activate + tests): every running row either names a
 * live owner pid or dies named here. Legacy rows (no ownerPid, silent past
 * LEGACY_ORPHAN_MIN_MS) are the 17-row stale class from pre-slice-4 wheels. */
export async function reapOrphanLanes(store: RunStore): Promise<number> {
  let reaped = 0;
  const now = Date.now();
  const rows = await store.load();
  for (const rec of rows) {
    if (rec.status !== "running") continue;
    if (rec.ownerPid !== undefined) {
      if (!pidAlive(rec.ownerPid)) {
        await orphanSeal(store, rec, `pid ${String(rec.ownerPid)} dead`);
        reaped += 1;
      }
      continue;
    }
    const ageMs = now - Date.parse(rec.updatedAt);
    if (Number.isFinite(ageMs) && ageMs > LEGACY_ORPHAN_MIN_MS) {
      await orphanSeal(store, rec, "legacy row without ownerPid, silent past floor");
      reaped += 1;
    }
  }
  return reaped;
}

/** Wait-door self-heal predicate: a running row this door can prove dead. */
export function isOrphanRow(rec: RunRecord): boolean {
  return rec.status === "running" && rec.ownerPid !== undefined && !pidAlive(rec.ownerPid);
}

/** The receipt face: door semantics are the wait door's, not a verdict. */
export function laneReceiptText(doorName: string, runId: string, spaceDir: string, runsFile: string, thisUrl: string): string {
  const cmd = cliCommand(thisUrl, nodeBinary());
  return [
    `SIBYL ${doorName}: launched (async door — this is NOT a verdict) run ${runId}`,
    `  space:    ${spaceDir}`,
    `  wait:     ${cmd.bin} ${cmd.args.join(" ")} wait ${runId} (blocking; exit 0=spoken, 1=dead/fail-closed, 3=no face in window)`,
    `  receipt:  ${join(spaceDir, LANE_RECEIPT_FILE)} appears when the lane speaks`,
    `  status:   ${cmd.bin} ${cmd.args.join(" ")} status --run-id ${runId}`,
    `  store:    ${runsFile}`,
  ].join("\n");
}

/** Bounded wait over the SEALED record only. done/failed/suspended → record;
 * window exhausted → null (the caller returns the receipt, never a verdict). */
export async function waitForSealed(store: RunStore, runId: string, budgetMs: number, pollMs = 500): Promise<RunRecord | null> {
  const deadline = Date.now() + Math.max(0, budgetMs);
  for (;;) {
    const rec = await store.getRun(runId);
    if (rec !== undefined && rec.status !== "running") return rec;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Facade render from the sealed record + receipt file. No lane code runs. */
export async function sealedFacadeText(doorName: string, record: RunRecord): Promise<string> {
  const receiptFile = join(record.spaceDir, LANE_RECEIPT_FILE);
  let text = "";
  // The lane writes the receipt file AFTER the store seal (body-seals-then-
  // wrapper-writes ordering) — so a just-sealed record legitimately has no
  // receipt YET. Named structural race, fixed at the door: give the receipt
  // write its bounded moment to land before falling back to reconstruction
  // (the reconstruction path stays for crashed lanes that never write).
  const settleDeadline = Date.now() + 3000;
  for (;;) {
    try {
      text = await readFile(receiptFile, "utf8");
    } catch {
      text = "";
    }
    if (text.trim().length > 0 || Date.now() >= settleDeadline) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (text.trim().length > 0) return text.trimEnd();
  const verdict = record.verdict !== undefined ? record.verdict.verdict : "no verdict tag";
  return (
    `SIBYL ${doorName}: sealed record run ${record.runId} status=${record.status} verdict=${verdict} (receipt file absent)\n` +
    `  notes: ${record.notes ?? "(none)"}\n` +
    `  space: ${record.spaceDir}\n  the record itself is the truth; the facade never recomputes`
  );
}

/** Dual gate: wait inside the window → sealed face; else receipt + named
 * queue-latency note (exit semantics stay receipt, never a fabricated wait). */
export async function doorResult(
  doorName: string,
  store: RunStore,
  runId: string,
  spaceDir: string,
  thisUrl: string,
  syncWaitMs: number,
): Promise<string> {
  const receipt = laneReceiptText(doorName, runId, spaceDir, store.runsFile, thisUrl);
  if (syncWaitMs <= 0) return receipt;
  const rec = await waitForSealed(store, runId, syncWaitMs);
  if (rec !== null) return sealedFacadeText(doorName, rec);
  return `${receipt}\n  facade note: still running after ${String(syncWaitMs)} ms (queue latency) — the verdict will land at the receipt path above; the wait command above blocks until then`;
}
