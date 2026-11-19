// provenance: sibyl_audit primitive (owner "继续进化" 2026-10-09/10 on the closed
// accountability arc 526d REJECT -> corrections -> independent audit 13/13 -> 79d6
// APPROVE). That arc ran through a human-launched e2e script; the constitution
// (L-STATE-ATOMIC: completion state rides only blind-audit or key-holder receipts;
// L-BLIND-AUDIT: auditor identity must sit outside the producing chain) says the
// outside lane must be a PRODUCT organ. It is now: the convener of an audit is a
// FRESH ENGINE-PROVISIONED ROOT SESSION — structurally impossible to be kin to any
// drafting chain, because it did not exist until the audit began. The caller's own
// session id is recorded as DATA (requested-by) and plays no part in the ballot.

import { createHash } from "node:crypto";

import { z } from "zod";

import { defineTool } from "./define.ts";
import { errMessage } from "../util.ts";

import { consultExecute } from "./consult.ts";
import { internalError, readArtifact } from "./shared.ts";
import type { ToolContextLike, ToolDeps } from "./shared.ts";
import type { RunRecord } from "../state/index.ts";
import { DEFAULT_SYNC_WAIT_MS, doorResult, laneReceiptText, startLaneDoor } from "./doors.ts";

export const AUDIT_TOOL_NAME = "sibyl_audit";

const RUN_ID_RE = /run (sibyl-[0-9TZ-]+-[0-9a-f]+)/;

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** True when the artifact bytes changed while the ballot was in flight —
 * an audit receipt binds to bytes, and bytes that move bind to nothing. */
async function artifactHash(raw: string, dir: string): Promise<string | null> {
  const art = await readArtifact(raw, dir);
  return art.ok ? sha256(art.text) : null;
}

export function buildAuditTool(deps: ToolDeps) {
  return defineTool(deps, {
    name: AUDIT_TOOL_NAME,
    description:
      "SIBYL independent audit lane: convenes the three-councilor consult from a FRESH engine-provisioned " +
      "root session (structurally non-kin to any drafting chain), so the ballot enters the effective path " +
      "without the caller's identity touching it. Emits an audit receipt — auditor session id (retained >=90 " +
      "days, then reconcilable via the sealed reap manifests), artifact sha256 bound at start and end, verdict " +
      "face. REFUSES (no receipt) if the " +
      "fresh convener resolves to anything but INDEPENDENT, or the artifact drifts mid-ballot (VOID).",
    args: {
      artifact: z.string().min(1).describe("Path to the artifact, or inline content (multi-line)."),
      goal: z.string().min(1).describe("The question the audit must answer."),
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
        .describe("With async=false: ms to wait for the sealed audit (default 60000) before returning the receipt."),
    },
    core: async (args, context) => {
      try {
        return await auditExecute(deps, args, context);
      } catch (err) {
        return internalError(AUDIT_TOOL_NAME, err);
      }
    },
  });
}

/** Testable core behind the tool wrapper (same signature the host drives).
 *  Async door (slice-3): the audit's own record is the wait handle; async
 *  (default) answers with a receipt immediately, a sync call is the bounded
 *  facade — it never recomputes itself, it awaits the ballot lane's facade. */
export async function auditExecute(
  deps: ToolDeps,
  args: { artifact: string; goal: string; async?: boolean | undefined; sync_wait_ms?: number | undefined },
  ctx: ToolContextLike,
): Promise<string> {
  const start = await readArtifact(args.artifact, ctx.directory);
  if (!start.ok) {
    return `SIBYL AUDIT: refused — artifact unreadable: ${start.error}`;
  }
  const shaStart = sha256(start.text);

  const { record } = await deps.store.createRun({ kind: "audit", artifact: start.source, goal: args.goal });

  startLaneDoor(record.runId, record.spaceDir, async () => {
    try {
      const seal = (patch: { status: "done" | "failed"; notes: string; verdict?: NonNullable<RunRecord["verdict"]> }) =>
        deps.store.appendOrUpdate({ ...record, ...patch, updatedAt: new Date().toISOString() });

      const created = await deps.client.session.create({
        body: { title: `sibyl:audit ${new Date().toISOString()}` },
        query: { directory: ctx.directory },
      });
      const auditor = created.data?.id ?? "";
      if (auditor.length === 0) {
        const why = created.error === undefined ? "no id in response" : JSON.stringify(created.error).slice(0, 140);
        await seal({
          status: "failed",
          notes: `REFUSED: engine did not provision the fresh root convener (${why})`,
        });
        return `SIBYL AUDIT: refused — engine did not provision the fresh root convener (${why}); an audit without a resolvable auditor session is not an audit`;
      }
      const caller = ctx.sessionID.length > 0 ? ctx.sessionID : "headless";

      // The ballot rides its own async lane; this lane consumes the ballot
      // door's BOUNDED facade (sealed record only — Q4 lock: never recompute).
      const ballot = await consultExecute(
        deps,
        { artifact: args.artifact, goal: args.goal, async: false, sync_wait_ms: 3_600_000 },
        { ...ctx, sessionID: auditor },
      );
      const runId = RUN_ID_RE.exec(ballot)?.[1] ?? "";
      const runs = await deps.store.load();
      const rec = runs.find((r) => r.runId === runId);

      if (rec === undefined || rec.status === "running") {
        await seal({ status: "failed", notes: `ABORTED: ballot ${runId.length > 0 ? runId : "(unresolvable)"} silent in window` });
        return (
          `SIBYL AUDIT: ABORTED — ballot run ${runId.length > 0 ? runId : "(unresolvable)"} was still in flight at the end of ` +
          `the audit window; nothing is sealed twice and no receipt is issued. The ballot lane keeps speaking; wait on it directly:\n` +
          `  ${laneReceiptText("audit", runId.length > 0 ? runId : record.runId, record.spaceDir, deps.store.runsFile, import.meta.url)}`
        );
      }

      const ind = rec.independence;
      const independence = ind?.status ?? "MISSING-RECORD";
      if (independence !== "INDEPENDENT") {
        const ev = ind?.evidence ?? `run ${runId.length > 0 ? runId : "(unresolvable)"} not found in the store`;
        await seal({ status: "failed", notes: `REFUSED: independence=${independence}` });
        return (
          `SIBYL AUDIT: REFUSED — the fresh convener ${auditor} resolved to independence=${independence}: ${ev}\n` +
          `  the ballot ${runId.length > 0 ? runId : "(no run id)"} is archived as DATA and carries no audit receipt; ` +
          "requested-by=" + caller + " (DATA only)"
        );
      }

      const shaEnd = await artifactHash(args.artifact, ctx.directory);
      if (shaEnd !== shaStart) {
        await seal({ status: "failed", notes: `VOID: artifact drift mid-ballot (start ${shaStart.slice(0, 16)}, end ${shaEnd === null ? "unreadable" : shaEnd.slice(0, 16)})` });
        return (
          `SIBYL AUDIT: VOID — artifact bytes moved while the ballot was in flight ` +
          `(start sha256 ${shaStart.slice(0, 16)}…, end ${shaEnd === null ? "unreadable" : `${shaEnd.slice(0, 16)}…`}); ` +
          `run ${runId} archived as DATA; re-audit the current bytes`
        );
      }

      const v = rec.verdict;
      const counts = v === undefined ? "no verdict" : `${String(v.approvals)}A/${String(v.rejects)}R/${String(v.errors)}E/${String(v.missing)}M`;
      const rules = rec.instrument?.rulesHash.slice(0, 12) ?? "no-instrument-face";
      await seal({
        status: "done",
        notes: `ballot=${runId} auditor=${auditor}`,
        ...(v !== undefined ? { verdict: v } : {}),
      });
      return (
        [
          `SIBYL AUDIT RECEIPT run=${runId}`,
          `  audit-run=${record.runId} (this audit lane; wait on it: sibyl wait ${record.runId})`,
          `  verdict=${v?.verdict ?? "unknown"} (${counts}) rules=${rules}`,
          `  auditor-convener=${auditor} (fresh engine-provisioned root; session row retained >=90 days, after which sealed reap manifests carry the reconciliation face)`,
          `  requested-by=${caller} — recorded as ledger data only; it neither convenes nor votes`,
          `  artifact-sha256=${shaStart} (re-hashed after the ballot, identical — the receipt binds to these bytes)`,
          "",
          "--- ballot face ---",
          ballot,
        ].join("\n")
      );
    } catch (err) {
      await deps.store
        .appendOrUpdate({ ...record, status: "failed", updatedAt: new Date().toISOString(), notes: `LANE CRASHED: ${errMessage(err)}` })
        .catch(() => {});
      return `SIBYL AUDIT: run ${record.runId} FAILED: ${errMessage(err)}`;
    }
  });

  if (args.async ?? true) {
    return laneReceiptText("audit", record.runId, record.spaceDir, deps.store.runsFile, import.meta.url);
  }
  return doorResult("audit", deps.store, record.runId, record.spaceDir, import.meta.url, args.sync_wait_ms ?? DEFAULT_SYNC_WAIT_MS);
}
