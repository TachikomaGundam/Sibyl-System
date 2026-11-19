// provenance: slice-3 async-door tests (2026-11-20, verdict 152a Q4 dual gate).
// The door is the product surface now: these lock the receipt-not-verdict
// contract, the bounded facade (sealed record only), and the queue-latency
// note — with the RunStore fully tmp-isolated, same seam as tools-consult.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EngineClient } from "../src/engine/index.ts";
import { parseOptions } from "../src/options.ts";
import { RunStore } from "../src/state/index.ts";
import { consultExecute } from "../src/tools/consult.ts";
import { LANE_RECEIPT_FILE } from "../src/tools/doors.ts";
import type { ToolContextLike, ToolDeps } from "../src/tools/shared.ts";

const ARTIFACT = "the module under audit\n(second line makes it inline)";

function ctx(): ToolContextLike {
  return { directory: "/w", abort: new AbortController().signal, sessionID: "ses_caller" };
}

/** Voters all error after `delayMs` → no parseable verdict → CANNOT_ANSWER.
 * The delay lets tests deterministically overrun the facade window. */
function errorClient(delayMs: number): EngineClient {
  let n = 0;
  return {
    session: {
      async create() {
        n += 1;
        return { data: { id: `sess-${String(n)}` } };
      },
      async prompt() {
        await new Promise((r) => setTimeout(r, delayMs));
        return { data: { info: { providerID: "p", modelID: "m", error: { name: "APIError" } }, parts: [] } };
      },
    },
  };
}

async function fixture(delayMs: number): Promise<{ deps: ToolDeps; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "sibyl-doors-"));
  const p = parseOptions({ timeoutMs: 10_000 });
  assert.ok(p.ok);
  const deps: ToolDeps = {
    client: errorClient(delayMs),
    store: new RunStore({ runsFile: join(dir, "runs.json"), spaceRoot: join(dir, "spaces") }),
    options: p.options,
    resolveDirectory: async () => "/sibyl-test",
  };
  return { deps, dir };
}

async function sealed(deps: ToolDeps, runId: string): Promise<Awaited<ReturnType<RunStore["getRun"]>>> {
  for (let i = 0; i < 200; i++) {
    const rec = await deps.store.getRun(runId);
    if (rec !== undefined && rec.status !== "running") return rec;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`lane ${runId} never sealed within 5s`);
}

test("async default: immediate receipt (NOT a verdict), lane seals, receipt file lands", async () => {
  const { deps } = await fixture(0);
  const out = await consultExecute(deps, { artifact: ARTIFACT, goal: "g" }, ctx());
  assert.match(out, /NOT a verdict/);
  assert.match(out, / wait sibyl-/);
  const runId = /run (sibyl-[0-9TZ-]+-[0-9a-f]+)/.exec(out)?.[1];
  assert.ok(runId !== undefined, `no run id in receipt: ${out}`);
  const rec = await sealed(deps, runId);
  assert.ok(rec !== undefined && rec !== null);
  assert.equal(rec.status, "done");
  assert.equal(rec.verdict?.verdict, "CANNOT_ANSWER");
  let receiptFile = "";
  for (let i = 0; i < 200; i++) {
    try {
      receiptFile = await readFile(join(rec.spaceDir, LANE_RECEIPT_FILE), "utf8");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  assert.match(receiptFile, /SIBYL CONSULT:/);
});

test("sync_wait_ms=0 with async=false: pure receipt face, no waiting", async () => {
  const { deps } = await fixture(0);
  const out = await consultExecute(deps, { artifact: ARTIFACT, goal: "g", async: false, sync_wait_ms: 0 }, ctx());
  assert.match(out, /NOT a verdict/);
  assert.doesNotMatch(out, /facade note/);
});

test("bounded facade overrun: receipt + named queue-latency note, never a silent hang", async () => {
  const { deps } = await fixture(1_500); // lane seals ~1.5s; window 100ms + 500ms poll → overrun is deterministic
  const out = await consultExecute(deps, { artifact: ARTIFACT, goal: "g", async: false, sync_wait_ms: 100 }, ctx());
  assert.match(out, /NOT a verdict/);
  assert.match(out, /facade note: still running after 100 ms \(queue latency\)/);
});

test("async=false within window: sealed face from the lane (receipt file or sealed record face)", async () => {
  const { deps } = await fixture(0);
  const out = await consultExecute(deps, { artifact: ARTIFACT, goal: "g", async: false, sync_wait_ms: 5_000 }, ctx());
  // Either sealed face is legitimate: the lane's own receipt text, or — if the
  // receipt file write has not landed yet — the sealed-record face. Both are
  // read-from-record; neither recomputes the vote.
  assert.match(out, /SIBYL CONSULT: CANNOT_ANSWER|sealed record run sibyl-\S+ status=done verdict=CANNOT_ANSWER/);
  assert.doesNotMatch(out, /NOT a verdict/);
});

// ---- slice-4: admission gate + orphan reaper ------------------------------

import { configureLaneAdmission, laneGateStats, reapOrphanLanes } from "../src/tools/doors.ts";

async function drainGate(): Promise<void> {
  for (let i = 0; i < 200 && laneGateStats().running > 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("admission gate: a lane beyond the cap queues and names itself on the running row", async () => {
  await drainGate(); // prior tests' lanes may still hold the shared gate
  configureLaneAdmission(1);
  try {
    const { deps } = await fixture(150);
    const outA = await consultExecute(deps, { artifact: ARTIFACT, goal: "g-a" }, ctx());
    const outB = await consultExecute(deps, { artifact: ARTIFACT, goal: "g-b" }, ctx());
    const idA = /run (sibyl-[0-9TZ-]+-[0-9a-f]+)/.exec(outA)?.[1];
    const idB = /run (sibyl-[0-9TZ-]+-[0-9a-f]+)/.exec(outB)?.[1];
    assert.ok(idA !== undefined && idB !== undefined);
    // B's stamp lands while it is queued; the queue note is the RUNNING face
    // (the final seal's own notes describe the outcome — queueing is history;
    // the same holds for ownerPid: it anchors the orphan law on RUNNING rows,
    // a sealed row needs no owner process).
    let recB = await deps.store.getRun(idB);
    for (let i = 0; i < 100 && (recB?.notes === undefined || !recB.notes.includes("QUEUED")); i++) {
      await new Promise((r) => setTimeout(r, 10));
      recB = await deps.store.getRun(idB);
    }
    assert.equal(recB?.status, "running", "a queued lane must be visible as running while it waits");
    assert.match(recB?.notes ?? "", /QUEUED-ADMISSION \(gate=1\)/);
    const recA = await deps.store.getRun(idA);
    assert.doesNotMatch(recA?.notes ?? "", /QUEUED/, "the first lane must not claim a queue it never stood in");
    await sealed(deps, idA);
    await sealed(deps, idB); // release hand-off must fire or this hangs
  } finally {
    configureLaneAdmission(2);
    await drainGate();
  }
});

test("admission stamp carries ownerPid (the orphan-law anchor) onto the running row", async () => {
  await drainGate();
  const { deps } = await fixture(300); // slow ballots keep the running face observable
  const out = await consultExecute(deps, { artifact: ARTIFACT, goal: "g" }, ctx());
  const id = /run (sibyl-[0-9TZ-]+-[0-9a-f]+)/.exec(out)?.[1];
  assert.ok(id !== undefined);
  let rec = await deps.store.getRun(id);
  for (let i = 0; i < 100 && rec?.ownerPid === undefined; i++) {
    await new Promise((r) => setTimeout(r, 10));
    rec = await deps.store.getRun(id);
  }
  assert.equal(rec?.status, "running");
  assert.equal(rec?.ownerPid, process.pid);
  await sealed(deps, id);
});

test("orphan reaper: dead-pid and silent-legacy running rows die named; live rows stand", async () => {
  const { deps } = await fixture(0);
  const store = deps.store;
  const { record: dead } = await store.createRun({ kind: "consult", artifact: "a", goal: "g" });
  await store.appendOrUpdate({ ...dead, ownerPid: 999_999 });
  const { record: legacy } = await store.createRun({ kind: "consult", artifact: "a", goal: "g" });
  await store.appendOrUpdate({
    ...legacy,
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    updatedAt: new Date(Date.now() - 120_000).toISOString(),
  });
  const { record: live } = await store.createRun({ kind: "consult", artifact: "a", goal: "g" });
  await store.appendOrUpdate({ ...live, ownerPid: process.pid });
  const recentLegacy = await store.createRun({ kind: "swarm", artifact: "a", goal: "g" });
  const n = await reapOrphanLanes(store);
  assert.equal(n, 2);
  const d = await store.getRun(dead.runId);
  assert.equal(d?.status, "failed");
  assert.match(d?.notes ?? "", /ORPHANED-BY-RESTART \(pid 999999 dead\)/);
  const l = await store.getRun(legacy.runId);
  assert.equal(l?.status, "failed");
  assert.match(l?.notes ?? "", /ORPHANED-BY-RESTART \(legacy row without ownerPid, silent past floor\)/);
  assert.equal((await store.getRun(live.runId))?.status, "running");
  assert.equal((await store.getRun(recentLegacy.record.runId))?.status, "running", "a stamp-window row younger than the floor must not be reaped");
});
