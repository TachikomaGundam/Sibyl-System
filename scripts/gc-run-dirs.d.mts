export type SweepDir = { name: string; uidOk: boolean; sealed: boolean; terminal: boolean; empty?: boolean; ageMs: number };
export type SweepAction = { name: string; action: "move" | "archive-abandoned" | "delete-empty" | "keep"; reason: string };
export function planSweep(
  dirs: readonly SweepDir[],
  opts: { olderThanMs: number; abandonedAfterMs?: number; emptyAfterMs?: number },
): SweepAction[];
/** move with EXDEV fallback; collision gets a .dup-<ts> suffix; returns dest. */
export function moveDir(src: string, destRoot: string, nowMs?: number): Promise<string>;
/** probe one run dir: uidOk/sealed/terminal/empty (zero files)/ageMs. */
export function dirFacts(path: string, name: string, nowMs: number): Promise<SweepDir | null>;
export function main(stdout?: { log(...args: unknown[]): void }): Promise<{ moved: string[]; archived: string[]; deleted: string[] }>;
