#!/usr/bin/env node
// DEPRECATED bridge (2026-11-20): the SOLE chamber read face is
// scripts/run-progress.mjs (verdict 152a single-surface lock — one viewer,
// no second). This shim exists only so the owner's muscle-memory command
// keeps answering; it execs the real face.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv[2] !== undefined ? ["--root", String(process.argv[2]), ...process.argv.slice(3)] : process.argv.slice(2);
const r = spawnSync(process.execPath, [join(here, "run-progress.mjs"), ...args], { stdio: "inherit" });
process.exit(r.status ?? 1);
