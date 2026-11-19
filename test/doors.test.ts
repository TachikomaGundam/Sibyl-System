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
