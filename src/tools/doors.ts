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

const inflight = new Map<string, Promise<void>>();

/** Launch the lane body and return now. body must seal its own record on
 * every path (doors wrap crash-sealing at the call site); this belt catches
 * anything else so nothing rejects into the void. */
export function startLaneDoor(runId: string, spaceDir: string, body: () => Promise<string>): void {
  if (inflight.has(runId)) return; // one identity, one lane
  const p = body()
    .then(async (text) => {
      await writeFile(join(spaceDir, LANE_RECEIPT_FILE), text.endsWith("\n") ? text : `${text}\n`, "utf8").catch((err: unknown) => {
        console.error(`[sibyl door] receipt file write failed for ${runId}: ${errMessage(err)}`);
      });
    })
    .catch((err: unknown) => {
      console.error(`[sibyl door] lane ${runId} body threw past its own guard: ${errMessage(err)}`);
    });
  inflight.set(runId, p);
  void p.finally(() => {
    inflight.delete(runId);
  });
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
  try {
    text = await readFile(receiptFile, "utf8");
  } catch {
    text = "";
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
