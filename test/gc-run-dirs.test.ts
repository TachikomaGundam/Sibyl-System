// provenance: owner question 2026-11-20 ("root-cure zombies? why not delete?").
// gc-run-dirs delete-empty class tests: the LOSSLESS-DELETE boundary —
// no face + zero files + past floor => delete; anything that ever held a byte
// (a file, or CHECKSUMS) is moved/archived, never deleted.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dirFacts, planSweep } from "../scripts/gc-run-dirs.mjs";

const HOUR = 3_600_000;

test("planSweep: empty + faceless + past floor => delete-empty", () => {
  const plan = planSweep(
    [{ name: "sibyl-run-x", uidOk: true, sealed: false, terminal: false, empty: true, ageMs: 2 * HOUR }],
    { olderThanMs: 24 * HOUR, abandonedAfterMs: 30 * 24 * HOUR, emptyAfterMs: HOUR },
  );
  assert.equal(plan[0]?.action, "delete-empty");
});

test("planSweep: young empty dir stays (launch may still be writing)", () => {
  const plan = planSweep(
    [{ name: "sibyl-run-y", uidOk: true, sealed: false, terminal: false, empty: true, ageMs: HOUR - 1 }],
    { olderThanMs: 24 * HOUR, abandonedAfterMs: 30 * 24 * HOUR, emptyAfterMs: HOUR },
  );
  assert.equal(plan[0]?.action, "keep");
});

test("planSweep: foreign-uid empty dir is never deleted", () => {
  const plan = planSweep(
    [{ name: "sibyl-run-z", uidOk: false, sealed: false, terminal: false, empty: true, ageMs: 99 * HOUR }],
    { olderThanMs: 24 * HOUR, abandonedAfterMs: 30 * 24 * HOUR, emptyAfterMs: HOUR },
  );
  assert.equal(plan[0]?.action, "keep");
});

test("planSweep: sealed+terminal+empty+old still MOVES (never deletes evidence-bearing)", () => {
  const plan = planSweep(
    [{ name: "sibyl-run-m", uidOk: true, sealed: true, terminal: true, empty: true, ageMs: 99 * HOUR }],
    { olderThanMs: 24 * HOUR, abandonedAfterMs: 30 * 24 * HOUR, emptyAfterMs: HOUR },
  );
  assert.equal(plan[0]?.action, "move");
});

test("planSweep: empty flag ignored once sealed (CHECKSUMS = evidence)", () => {
  const plan = planSweep(
    [{ name: "sibyl-run-s", uidOk: true, sealed: true, terminal: false, empty: true, ageMs: 31 * 24 * HOUR }],
    { olderThanMs: 24 * HOUR, abandonedAfterMs: 30 * 24 * HOUR, emptyAfterMs: HOUR },
  );
  assert.equal(plan[0]?.action, "archive-abandoned");
});

test("dirFacts: empty skeleton (dirs only) reads empty; one file anywhere ends it", async () => {
  const root = await mkdtemp(join(tmpdir(), "sibyl-gc-test-"));
  try {
    const empty = join(root, "sibyl-run-empty");
    await mkdir(join(empty, "target", "deep"), { recursive: true });
    const f1 = await dirFacts(empty, "sibyl-run-empty", Date.now());
    assert.equal(f1?.empty, true);
    assert.equal(f1?.sealed, false);

    await writeFile(join(empty, "target", "deep", "x.bin"), "byte", "utf8");
    const f2 = await dirFacts(empty, "sibyl-run-empty", Date.now());
    assert.equal(f2?.empty, false, "one nested file is enough: never empty again");

    await writeFile(join(empty, "CHECKSUMS.txt"), "h", "utf8");
    const f3 = await dirFacts(empty, "sibyl-run-empty", Date.now());
    assert.equal(f3?.sealed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
