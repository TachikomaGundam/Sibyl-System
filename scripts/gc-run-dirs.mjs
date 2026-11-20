#!/usr/bin/env node
// gc-run-dirs: archive Sibyl lane/chamber run directories out of the run root
// (H3, council sibyl-20261114T101952Z-d820 must_fix 6/7). /tmp accumulation
// was measured at 657 dirs on 2026-11-13.
//
// Deviation named to the council (design D1): MOVE to a durable archive, not
// delete. The run dir is the only copy of transcript + CHECKSUMS and /tmp is
// volatile; deleting on success would trade loss-on-reboot for loss-on-close.
//
// Law (mechanical, fail-closed):
//  - only dirs whose realpath sits directly under the run root;
//  - only dirs owned by the current uid (no foreign artifacts are touched);
//  - only SEALED + TERMINAL dirs: CHECKSUMS.txt present AND run-record.json
//    parses with a terminal face that is not "running" (ballot H: the sweep's
//    DISPUTED face is wired to the terminal-record predicate, no convention);
//  - a grace window (--older-than-hours, default 24) keeps in-flight dirs;
//  - ABANDONED CLASS (PCB-line order 2026-11-19, owner GO "修复" 2026-11-19): a dir
//    that is NOT (sealed AND terminal) past --abandoned-after-days (default 30)
//    is MOVED to <archive>/abandoned/ with a GC-ABANDONED.json marker. Rationale
//    (measured 2026-11-19): 774/808 /tmp run dirs are empty litter, 8 never grew a
//    face; "unsealed = kept forever" gave them no end-date — a /tmp wipe (reboot)
//    destroyed any history and buried the real evidence. Relocation, never
//    deletion: an abandoned dir may hold the only partial copy of something.
//    The sealed+terminal predicate above is UNCHANGED — this class only ADDS a
//    bounded exit for what that predicate (correctly) refuses to trust.
//  - DELETE-EMPTY CLASS (owner question 2026-11-20: "why not delete?"): a dir with
//    NO run-record face and ZERO FILES anywhere below it holds no evidence, so
//    deletion is lossless; past --empty-after-minutes (default 60) such skeletons
//    (SIGKILL-mid-launch residue — a killed process cannot self-clean) are REMOVED,
//    not archived. The invariant boundary: a dir that ever held a byte is moved,
//    never deleted; emptiness is RE-PROVED at apply time before any rm.
//  - dry-run by default; --apply performs moves/deletes; EXDEV falls back to
//    recursive copy + remove.
//
// Usage: node scripts/gc-run-dirs.mjs [--root=/tmp] [--older-than-hours=24]
//        [--abandoned-after-days=30] [--empty-after-minutes=60] [--archive=<path>] [--apply]
// Crontab for the owner (installing cron is the owner's key; command only):
//   17 4 * * * node /home/<user>/workspace/harness/Sibyl/scripts/gc-run-dirs.mjs --apply >>$HOME/.sibyl/gc-run-dirs.log 2>&1

import { cp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Pure planner (unit-tested). dir: {name, uidOk, sealed, terminal, empty, ageMs}. */
export function planSweep(dirs, opts) {
  const { olderThanMs } = opts;
  // Explicit fallback (??, not ||): --abandoned-after-days=0 must mean
  // "abandon immediately", not silently revert to the 30-day default.
  const abandonedAfterMs = opts.abandonedAfterMs ?? 30 * 86_400_000;
  // LOSSLESS-DELETE CLASS (owner order 2026-11-20, item: root-cure zombies):
  // a dir holding NO FILES and NO run-record face contains zero evidence, so
  // deleting it loses nothing. The age floor shields a launch caught mid-write.
  // The invariant boundary: nothing that has ever held a byte is deleted —
  // evidence-bearing dirs keep moving to the archive (reversible).
  const emptyAfterMs = opts.emptyAfterMs ?? 3_600_000;
  return dirs.map((d) => {
    const keep = (reason) => ({ name: d.name, action: "keep", reason });
    if (!d.uidOk) return keep("not-owned-by-current-uid");
    if (!d.sealed && d.empty && d.ageMs >= emptyAfterMs)
      return { name: d.name, action: "delete-empty", reason: `no face, no files, past ${String(emptyAfterMs)} ms — empty skeleton, deleting loses nothing` };
    if (!d.sealed) {
      if (d.ageMs >= abandonedAfterMs)
        return { name: d.name, action: "archive-abandoned", reason: `unsealed past abandonment threshold (${String(abandonedAfterMs)} ms) — relocating, not trusting` };
      return keep("unsealed: no CHECKSUMS.txt (run may be in flight)");
    }
    if (!d.terminal) {
      if (d.ageMs >= abandonedAfterMs)
        return { name: d.name, action: "archive-abandoned", reason: `sealed but non-terminal/unreadable record past abandonment threshold (${String(abandonedAfterMs)} ms) — dead mid-flight, preserving outside the run root` };
      return keep("non-terminal or unreadable run-record.json");
    }
    if (d.ageMs < olderThanMs) return keep(`younger than grace window (${olderThanMs} ms)`);
    return { name: d.name, action: "move", reason: "sealed + terminal + past grace" };
  });
}

export async function dirFacts(path, name, nowMs) {
  const st = await stat(path).catch(() => null);
  if (st === null) return null;
  const uidOk = typeof process.getuid === "function" ? st.uid === process.getuid() : true;
  const checksums = await stat(join(path, "CHECKSUMS.txt")).then(() => true, () => false);
  let terminal = false;
  try {
    const rec = JSON.parse(await readFile(join(path, "run-record.json"), "utf8"));
    terminal = typeof rec["terminal"] === "string" && rec["terminal"] !== "" && rec["terminal"] !== "running";
  } catch {
    terminal = false;
  }
  // empty = zero FILES below the dir (empty sub-dir skeletons count as empty).
  // Capped probe: a dir with many entries cannot be an empty skeleton.
  let empty = false;
  try {
    const entries = await readdir(path, { recursive: true });
    if (entries.length === 0) empty = true;
    else if (entries.length <= 64) {
      let files = 0;
      for (const e of entries) {
        const est = await stat(join(path, e)).catch(() => null);
        if (est !== null && est.isFile()) { files += 1; break; }
      }
      empty = files === 0;
    }
  } catch {
    empty = false;
  }
  return { name, uidOk, sealed: checksums, terminal, empty, ageMs: nowMs - st.mtimeMs };
}

/** move with cross-device fallback; dest collision gets a .dup-<ts> suffix. */
export async function moveDir(src, destRoot, nowMs = Date.now()) {
  await mkdir(destRoot, { recursive: true });
  const name = src.replace(/\/+$/, "").split("/").pop() ?? "run-dir";
  let dest = join(destRoot, name);
  try {
    await stat(dest);
    dest = join(destRoot, `${name}.dup-${String(nowMs)}`);
  } catch {
    /* free */
  }
  try {
    await rename(src, dest);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "EXDEV") {
      await cp(src, dest, { recursive: true });
      await rm(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
  return dest;
}

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  return m ? [m[1], m[2] ?? true] : [a, true];
}));

export async function main(stdout = console) {
  const root = resolve(String(args.root ?? "/tmp"));
  const archive = resolve(String(args.archive ?? join(homedir(), ".sibyl", "chamber-archive")));
  const olderThanMs = Number(args["older-than-hours"] ?? 24) * 3_600_000;
  const abandonedDays = args["abandoned-after-days"] === undefined ? 30 : Number(args["abandoned-after-days"]);
  if (!Number.isFinite(abandonedDays) || abandonedDays < 0) throw new Error(`--abandoned-after-days invalid: ${String(args["abandoned-after-days"])}`);
  const abandonedAfterMs = abandonedDays * 86_400_000;
  const emptyAfterMin = args["empty-after-minutes"] === undefined ? 60 : Number(args["empty-after-minutes"]);
  if (!Number.isFinite(emptyAfterMin) || emptyAfterMin < 0) throw new Error(`--empty-after-minutes invalid: ${String(args["empty-after-minutes"])}`);
  const emptyAfterMs = emptyAfterMin * 60_000;
  const nowMs = Date.now();
  const names = (await readdir(root)).filter((n) => n.startsWith("sibyl-run-"));
  const dirs = [];
  for (const name of names) {
    const path = join(root, name);
    const st = await stat(path).catch(() => null);
    if (st === null || !st.isDirectory()) continue;
    const real = await realpath(path).catch(() => path);
    if (!real.startsWith(root + "/")) continue; // symlink escape: not ours
    const facts = await dirFacts(path, name, nowMs);
    if (facts !== null) dirs.push({ ...facts, path });
  }
  const plan = planSweep(dirs, { olderThanMs, abandonedAfterMs, emptyAfterMs });
  const moves = plan.filter((p) => p.action === "move");
  const archives = plan.filter((p) => p.action === "archive-abandoned");
  const deletes = plan.filter((p) => p.action === "delete-empty");
  const abandonedRoot = join(archive, "abandoned");
  stdout.log(
    `sweep root=${root} candidates=${dirs.length} to-move=${moves.length} to-archive-abandoned=${archives.length} to-delete-empty=${deletes.length} ` +
      `keep=${String(dirs.length - moves.length - archives.length - deletes.length)} archive=${archive} abandoned-after-days=${String(abandonedDays)} empty-after-min=${String(emptyAfterMin)}`,
  );
  for (const p of plan)
    if (p.action === "keep" && moves.length === 0 && archives.length === 0 && deletes.length === 0) stdout.log(`  keep ${p.name}: ${p.reason}`);
  if (moves.length === 0 && archives.length === 0 && deletes.length === 0) return { moved: [], archived: [], deleted: [] };
  if (!args.apply) {
    for (const p of moves) stdout.log(`  DRY would move ${p.name}`);
    for (const p of archives) stdout.log(`  DRY would archive-abandoned ${p.name}: ${p.reason}`);
    for (const p of deletes) stdout.log(`  DRY would delete-empty ${p.name}: ${p.reason}`);
    stdout.log("DRY-RUN (no move). Add --apply to archive.");
    return { moved: [], archived: [], deleted: [] };
  }
  const deleted = [];
  for (const p of deletes) {
    const facts = dirs.find((d) => d.name === p.name);
    if (facts === undefined) continue;
    // Re-prove emptiness at apply time: the plan is a snapshot, the delete is
    // not; a dir that gained files between plan and apply is NOT ours to rm.
    const recheck = await dirFacts(facts.path, p.name, Date.now());
    if (recheck === null || !recheck.empty || recheck.sealed) {
      stdout.log(`  SKIP delete-empty ${p.name}: no longer empty at apply time`);
      continue;
    }
    await rm(facts.path, { recursive: true, force: true });
    deleted.push(facts.path);
    stdout.log(`  deleted-empty ${p.name}: ${p.reason}`);
  }
  const moved = [];
  for (const p of moves) {
    const facts = dirs.find((d) => d.name === p.name);
    if (facts === undefined) continue;
    const dest = await moveDir(facts.path, archive);
    moved.push(dest);
    stdout.log(`  moved ${p.name} -> ${dest}`);
  }
  const archived = [];
  for (const p of archives) {
    const facts = dirs.find((d) => d.name === p.name);
    if (facts === undefined) continue;
    const dest = await moveDir(facts.path, abandonedRoot);
    // provenance marker INSIDE the moved dir: what it was, from where, and why
    // the trusted class refused it — so an archived dir explains itself later.
    await writeFile(
      join(dest, "GC-ABANDONED.json"),
      `${JSON.stringify({ kind: "gc-abandoned", name: p.name, srcPath: facts.path, reason: p.reason, abandonedAt: new Date(nowMs).toISOString(), tool: "gc-run-dirs" }, null, 2)}\n`,
      "utf8",
    );
    archived.push(dest);
    stdout.log(`  archived-abandoned ${p.name} -> ${dest}`);
  }
  return { moved, archived, deleted };
}

if (process.argv[1] && process.argv[1].endsWith("gc-run-dirs.mjs")) {
  main().catch((e) => {
    console.error(`gc-run-dirs refused: ${e.message}`);
    process.exit(1);
  });
}
