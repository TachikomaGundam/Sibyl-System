// provenance: original clean-room Sibyl-System implementation (v1.1 general
// review entry) — ORD-2: Sibyl assists ANY review that is asked for, not one
// loop. One tool, one door: sibyl_review resolves nothing about the verdict —
// it launches the isolated chamber runner detached (zero sessions in the
// human's main list, L1) and hands back the run id + where to look. THE voice
// is the single renderVoice block the runner prints at terminal time into the
// run record; this launch receipt explicitly is NOT a conclusion.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, openSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { mkdirPrivate } from "../fsperm.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { defineTool } from "./define.ts";

import { assessIndependence, independenceLabel } from "../independence.ts";
import { instrumentFace, rulesLabel } from "../instrument.ts";
import { internalError, readArtifact } from "./shared.ts";
import type { ToolContextLike, ToolDeps } from "./shared.ts";
import { compactIso } from "../state/record.ts";

export const REVIEW_TOOL_NAME = "sibyl_review";

/** Node for spawning the runner: the opencode host's process.execPath is the
 * native CLI binary, NOT a JS runtime — prefer a real node, probe honestly. */
export function nodeBinary(): string {
  return existsSync("/usr/bin/node") ? "/usr/bin/node" : process.execPath;
}

/** Locate the CLI entry from either runtime position (src/tools dev, dist bundle).
 * Bundle position (npm install, or repo dist/) sits one dirname below its root;
 * the dev src/tools position sits two. Probe both roots for a real entry —
 * guessing one layout spawned a dead path and a silent chamber death (2026-10-23). */
export function cliCommand(thisUrl: string, node: string): { bin: string; args: string[] } {
  const moduleDir = dirname(fileURLToPath(thisUrl)); // .../dist (bundle) or .../src/tools (dev)
  const roots = [dirname(moduleDir), dirname(dirname(moduleDir))];
  for (const root of roots) {
    const distCli = join(root, "dist", "cli.js");
    if (existsSync(distCli)) return { bin: node, args: [distCli] };
    const srcCli = join(root, "src", "cli.ts");
    const hooks = join(root, "tools", "register-ts.mjs");
    if (existsSync(srcCli) && existsSync(hooks)) return { bin: node, args: ["--import", hooks, srcCli] };
  }
  const repoRoot = roots[1] ?? dirname(dirname(moduleDir));
  return { bin: node, args: ["--import", join(repoRoot, "tools", "register-ts.mjs"), join(repoRoot, "src", "cli.ts")] };
}

export type ReviewArgs = {
  target: string;
  goal: string;
  seed?: string | undefined;
  maxRounds?: number | undefined;
};

export type LaunchReceipt = { runId: string; runDir: string; statusCmd: string; waitCmd: string; spotcheck: string };

/** Build + detached-spawn the chamber run; NO verdict here — only the door. */
export async function reviewExecute(
  deps: ToolDeps,
  args: ReviewArgs,
  context: ToolContextLike,
): Promise<string> {
  try {
    if (args.goal.trim().length === 0) return "SIBYL review: goal is required (what question should the chamber answer?)";
    const opts = deps.options;
    const now = new Date();
    const runId = `sibyl-${compactIso(now)}-${randomBytes(2).toString("hex")}`;
    const runDir = join(opts.lane.runRoot, `sibyl-run-${runId}`);
    await mkdirPrivate(runDir);

    const artifact = await readArtifact(args.target, context.directory);
    if (!artifact.ok) return `SIBYL review: ${artifact.error}`;
    let targetArg: string;
    if (artifact.kind === "inline") {
      targetArg = join(runDir, "target-inline.md");
      await writeFile(targetArg, artifact.text, "utf8");
    } else {
      targetArg = artifact.source;
    }

    await writeFile(join(runDir, "run-config.json"), `${JSON.stringify(opts, null, 2)}\n`, "utf8");

    // W1 convener-recusal: the chain can only be resolved HERE (the chamber
    // runner is headless). The finding is staged inside the run dir and the
    // runner copies it into its own record — and --run-id pins the launch
    // receipt and the run record to ONE identity (misnaming pre-W1 class).
    const independence = await assessIndependence(deps.client, context.directory, context.sessionID, artifact);
    await writeFile(
      join(runDir, "launch-context.json"),
      `${JSON.stringify({ convenerSessionID: context.sessionID, independence }, null, 2)}\n`,
      "utf8",
    );

    const cmd = cliCommand(import.meta.url, nodeBinary());
    const spawnArgs = [
      ...cmd.args,
      "run",
      "--run-id",
      runId,
      "--target",
      targetArg,
      "--goal",
      args.goal,
      "--config",
      join(runDir, "run-config.json"),
      "--run-root",
      opts.lane.runRoot,
      "--seed",
      args.seed !== undefined && args.seed.length > 0 ? args.seed : randomBytes(8).toString("hex"),
      ...(args.maxRounds !== undefined ? ["--max-rounds", String(args.maxRounds)] : []),
    ];
    // W6 (wound sibyl-20261102T133505Z-4393, dead-without-record): a detached
    // runner on stdio:"ignore" could die at module load or config parse and
    // leave ZERO trace. The runner's stdout/stderr now land in startup.log
    // inside the run dir; if that file cannot be opened, fall back to ignore
    // rather than refusing to launch.
    let startupOut: number | undefined;
    let startupErr: number | undefined;
    try {
      const fd = openSync(join(runDir, "startup.log"), "a");
      startupOut = fd;
      startupErr = fd;
    } catch {
      // logging must never block the review itself
    }
    const child = spawn(cmd.bin, spawnArgs, {
      cwd: runDir,
      detached: true,
      stdio: ["ignore", startupOut ?? "ignore", startupErr ?? "ignore"],
    });
    child.on("error", (err) => {
      console.error(`[sibyl review] runner spawn failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    child.unref();

    const receipt: LaunchReceipt = {
      runId,
      runDir,
      statusCmd: `${cmd.bin} ${cmd.args.join(" ")} status --run-id ${runId}`,
      waitCmd: `${cmd.bin} ${cmd.args.join(" ")} wait ${runId}`,
      spotcheck: `cd ${runDir} && sha256sum -c CHECKSUMS.txt`,
    };
    return [
      `SIBYL chamber launched — this receipt is NOT a verdict (the single voice lands at terminal state).`,
      `  run:      ${receipt.runId}`,
      `  dir:      ${receipt.runDir}`,
      `  status:   ${receipt.statusCmd}`,
      `  wait:     ${receipt.waitCmd} (blocking; exit 0=spoken, 1=dead/fail-closed, 3=no face in window)`,
      `  voice at: ${join(runDir, "run-record.json")} + chamber-ledger.jsonl (append-only)`,
      `  verify:   ${receipt.spotcheck}`,
      `  ${rulesLabel(instrumentFace())} (the runner records its own full face into the run record)`,
      `  ${independenceLabel(independence)}`,
    ].join("\n");
  } catch (err) {
    return internalError(REVIEW_TOOL_NAME, err);
  }
}

export function buildReviewTool(deps: ToolDeps) {
  return defineTool(deps, {
    name: REVIEW_TOOL_NAME,
    description:
      "SIBYL general review (democratic-centralism chamber): broad evidence gathering, blind pro/con clash with cross-critique, " +
      "an independently-drawn judge, bounded rounds — then ONE conclusion in ONE voice. Serves any review need (documents, plans, " +
      "code, agent behavior packs). Launches an isolated headless chamber (zero sessions in your main list) and returns a receipt; " +
      "read the verdict voice from the run record / status when terminal.",
    args: {
      target: z.string().min(1).describe("File path (or multi-line inline content) of the artifact to review."),
      goal: z.string().min(1).describe("The question the chamber must answer, in one sentence."),
      seed: z.string().min(1).optional().describe("Judge-draw seed (E2); omit for a fresh random one."),
      maxRounds: z.number().int().min(1).max(8).optional().describe("Clash round cap (default from plugin options)."),
    },
    core: async (args, context) =>
      await reviewExecute(deps, args as ReviewArgs, context as unknown as ToolContextLike),
  });
}
