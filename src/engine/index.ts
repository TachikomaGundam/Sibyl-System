// provenance: original clean-room implementation per spike/GO.md contract, no external code copied
//
// SIBYL engine primitive: the single function every higher layer (council,
// swarm, tools) calls. Drives one child LLM session to completion — create +
// prompt — through an EngineClient and ALWAYS returns a structured
// PersonaRunResult; this function never throws. (spike/GO.md error-handling
// notes: a throw out of a tool execute() would surface as a tool error to the
// lead, losing structured evidence; the SDK client itself never throws on
// HTTP errors, it resolves {data, error}).
//
// Contract implemented verbatim from spike/GO.md "FINAL working API shape" +
// "Recommended engine contract":
//   - session.create({ body: { title, parentID? }, query: { directory } }) —
//     parentID is threaded from the calling tool session (RunPersonaOptions):
//     parented children stay out of the TUI root list; omitted → top-level
//     (spike gotcha 3 proved prompting works either way)
//   - session.prompt({ path: { id }, body: { model, agent, system, tools,
//     parts }, query: { directory } }) — parts REQUIRED and non-empty
//   - tools = every disallowedTool name mapped to false (default
//     ["bash","edit","write"] — voters must not mutate)
//   - text = data.parts.filter(p => p.type === "text").map(p => p.text).join("")
//   - modelApplied = `${data.info.providerID}/${data.info.modelID}`
//   - child LLM failure surfaces as data.info.error — check BOTH prompted.error
//     and prompted.data.info.error
//   - per-stage Promise.race timeout guard (probe server.js:23-31 pattern,
//     clearTimeout in finally); the total budget is split: create gets the
//     full budget, prompt gets the remaining time (GO.md `remaining(...)`).
//
// Concurrency: no module-level mutable state — safe for the council's
// `Promise.all(personas.map(runPersona))` fan-out.

import { DEFAULT_TIMEOUT_MS } from "../options.ts";
import { errMessage, withTimeout } from "../util.ts";

export type PersonaRunResult = {
  text: string;
  ok: boolean;
  latencyMs: number;
  sessionID: string;
  modelApplied: string | null;
  /** Present only on failure — which stage produced the failure. */
  stage?: string;
  /** Present only on failure — human-readable description. */
  error?: string;
  /** Present only when the ballot was collected by SALVAGE after the client
   * prompt-race expired (engine session finished within the salvage grace). */
  salvaged?: boolean;
  /** Present only when salvaged — ms the engine ran past the client budget. */
  salvageExtraMs?: number;
  /** Internal to the retry wrapper: the failure was transport-class, so one
   * clean re-issue is lawful (no ballot ever formed; owner ruling 2026-10-12). */
  retryable?: boolean;
  /** True on a result produced by the one transport retry. */
  retried?: boolean;
};

/**
 * Minimal structural client interface — the single seam between the engine
 * and the opencode SDK.
 *
 * Deliberately typed as the option bags shown in spike/GO.md's FINAL working
 * API shape, NOT the generated SDK types (types.gen.d.ts names the prompt
 * path param `sessionID`; at runtime it is `{ id }` — learnings #1 — so the
 * SDK's own types would mislead a mock). BOTH the real `ctx.client` and any
 * test mock satisfy it structurally, with no `as any` anywhere:
 *   - parameters are the narrow contract bags: the real client accepts them
 *     (its params are wider optional bags, so ours are assignable), and a
 *     mock satisfies them trivially.
 *   - returns are `{ data?, error? }` shaped: the SDK resolves
 *     `{ data, error, response }` and never throws; `data` is typed to the
 *     few fields this module reads, `error` stays `unknown` (it is described
 *     via errMessage, never re-typed).
 */
export type EngineClient = {
  session: {
    create(args: {
      body: { title: string; parentID?: string | undefined };
      query: { directory: string };
    }): Promise<{ data?: { id?: string }; error?: unknown }>;
    delete?(args: { path: { id: string }; query: { directory: string } }): Promise<{ error?: unknown }>;
    /**
     * Read-only session header, W1 (convener-recusal): `parentID` is what lets
     * the instrument walk the calling chain against the engine's own store —
     * identity is resolved by the engine, never by self-report. OPTIONAL on
     * purpose: mocks without it get the honest UNVERIFIABLE independence
     * state (the read cannot be made, so the claim cannot be checked).
     */
    get?(args: { path: { id: string }; query: { directory: string } }): Promise<{
      data?: { id?: string; parentID?: string };
      error?: unknown;
    }>;
    prompt(args: {
      path: { id: string };
      body: {
        model: { providerID: string; modelID: string };
        agent?: string;
        system?: string;
        tools: Record<string, boolean>;
        parts: { type: "text"; text: string }[];
      };
      query: { directory: string };
    }): Promise<{
      data?: {
        info?: { providerID?: string; modelID?: string; error?: unknown };
        parts?: { type: string; text?: string }[];
      };
      error?: unknown;
    }>;
    /**
     * Read-only message list used by the SALVAGE path (see salvageAfterPromptTimeout):
     * when the blocking prompt call is still in flight past its race budget, the
     * child session keeps running in the engine and may finish a valid reply
     * moments later — salvage reads it from here instead of discarding it.
     * OPTIONAL on purpose: mocks without it keep the pre-salvage behavior
     * (timeout → fail), and the real adapter (src/index.ts toEngineClient) always
     * supplies it. Only the FIELDS the salvage reads are typed; `info.role`
     * discriminates whose message it is, `info.time.completed` is the
     * engine-side completion stamp the salvage waits for.
     */
    messages?(args: {
      path: { id: string };
      query: { directory: string };
    }): Promise<{
      data?: {
        info?: {
          role?: string;
          providerID?: string;
          modelID?: string;
          time?: { completed?: number; created?: number };
          error?: unknown;
        };
        /** W1: tool parts additionally carry the tool name and its input bag
         * (the drafting-evidence read needs write/edit targets; the salvage
         * loop keeps reading only type/text). */
        parts?: { type: string; text?: string; tool?: string; input?: Record<string, unknown> }[];
      }[];
      error?: unknown;
    }>;
  };
};

export type RunPersonaOptions = {
  client: EngineClient;
  directory: string;
  persona: { agent?: string; system?: string; disallowedTools?: string[] };
  model: { providerID: string; modelID: string };
  inputText: string;
  timeoutMs?: number;
  /** Extra budget AFTER the prompt race expires, during which the still-live
   * engine session is polled for the ballot it may finish (salvage). Default:
   * one more timeoutMs. 0 disables salvage → pre-salvage fail-on-timeout. */
  salvageMs?: number | undefined;
  /** Poll interval of the salvage loop; tests shrink it, production default 5s. */
  salvagePollMs?: number | undefined;
  /** slice-4 429 backoff: extra calls on SDK-channel rate deaths (429/rate
   * text) before the error stands. info.error stays untouched (ruling
   * 2026-10-12). Default 0 = behavior identical to pre-slice-4. */
  rateRetries?: number | undefined;
  rateRetryBaseMs?: number | undefined;
  /** Nest the child session under the CALLING session (L1 UI hygiene): the TUI
   * session picker lists only root sessions (`parentID: null` query), so a
   * parented voter/worker never clutters the human's top-level session list,
   * stays navigable from the parent, and its full transcript remains in the
   * DB as evidence. Omitted or empty → headless: top-level during the run,
   * then GC'd on success (1.1.2) — a failed vote keeps its row for salvage. */
  parentID?: string | undefined;
};

/** Single source of truth for the voter/worker tool-gate (audit F1): every
 * name mapped to false in a prompt body's `tools` — exported so the tools
 * layer's follow-up turns (runInSession) apply the identical gate. */
export const DEFAULT_DISALLOWED_TOOLS = ["bash", "edit", "write"];

const DEFAULT_SALVAGE_POLL_MS = 5_000;

/**
 * Prompt-call failures that leave the engine session ALIVE and still working:
 * our own race timeout ("session.prompt timeout after …ms") and transport-class
 * cuts (undici headersTimeout → "fetch failed", socket resets — observed cutting
 * at exactly 300s while server-side ballots ran to completion). Both are
 * salvage-eligible (SEATS-01 final layer, VideoGen 2026-09-30): the recovery
 * tally proved four ballots finished after "fetch failed" client deaths. Other
 * throws (programming errors) keep failing fast without polling.
 */
const SALVAGE_ELIGIBLE_PROMPT_FAILURE =
  /timeout|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|UND_ERR_/i;

type PromptResponse = Awaited<ReturnType<EngineClient["session"]["prompt"]>>;

type SalvageOutcome =
  | { kind: "ballot"; text: string; modelApplied: string | null }
  | { kind: "error"; error: string };

/**
 * SALVAGE: the prompt race expired but the engine session is NOT cancelled —
 * heavy ballots (multi-file audits under shared-GPU load) were measured
 * finishing 500-700s while the client budget died at 240/480s, and three
 * complete valid ballots were found already written to the DB after their
 * runs had reported CANNOT_ANSWER (VideoGen SEATS-01, 2026-09-30). Poll the
 * read-only message list until the last assistant message is terminal:
 *   - info.error set      → the LLM itself failed: surface it as a failure.
 *   - time.completed set  → real finished reply: return it as the ballot.
 *   - grace exhausted     → null: caller keeps the ORIGINAL timeout error,
 *     so quorum semantics are unchanged (salvage only stops discarding
 *     work that provably completed; it never fabricates a vote).
 */
async function salvageAfterPromptTimeout(
  client: EngineClient,
  directory: string,
  sessionID: string,
  graceMs: number,
  pollMs: number,
): Promise<SalvageOutcome | null> {
  const messages = client.session.messages;
  if (!messages || graceMs <= 0) return null;
  const t0 = Date.now();
  while (Date.now() - t0 < graceMs) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const res = await messages.call(client.session, {
      path: { id: sessionID },
      query: { directory },
    });
    if (res.error !== undefined) return { kind: "error", error: errMessage(res.error) };
    const lastAssistant = (res.data ?? []).filter((m) => m.info?.role === "assistant").at(-1);
    const info = lastAssistant?.info;
    if (!info) continue;
    if (info.error !== undefined) return { kind: "error", error: errMessage(info.error) };
    if (typeof info.time?.completed === "number") {
      const text = (lastAssistant?.parts ?? [])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("");
      const modelApplied =
        info.providerID && info.modelID ? `${info.providerID}/${info.modelID}` : null;
      return { kind: "ballot", text, modelApplied };
    }
  }
  return null;
}

/** Drive one child session; never throws, always returns a structured result. */
async function runPersonaAttempt(opts: RunPersonaOptions, attempt: number): Promise<PersonaRunResult> {
  const { client, directory, persona, model, inputText, parentID } = opts;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const t0 = Date.now();

  // Stage attribution for failures; local to this invocation (concurrency-safe).
  let stage: "create" | "prompt" | "exception" = "exception";

  const fail = (error: string): PersonaRunResult => ({
    text: "",
    ok: false,
    latencyMs: Date.now() - t0,
    sessionID: "",
    modelApplied: null,
    stage,
    error,
  });

  try {
    // Stage 1: session.create — never throws; check .error / missing .data.id.
    stage = "create";
    const created = await withTimeout(
      client.session.create({
        body: {
          title: `sibyl:${persona.agent ?? "persona"}${attempt === 1 ? "" : ` r${String(attempt)}`}`,
          ...(parentID !== undefined && parentID.length > 0 && { parentID }),
        },
        query: { directory },
      }),
      timeoutMs,
      "session.create",
    );
    if (created.error) return fail(errMessage(created.error));
    const sessionID = created.data?.id;
    if (!sessionID) return fail("session.create: response missing data.id");

    // Stage 2: session.prompt (blocking full reply) — budget is what remains.
    stage = "prompt";
    const remainingMs = timeoutMs - (Date.now() - t0);
    const tools = Object.fromEntries(
      (persona.disallowedTools ?? DEFAULT_DISALLOWED_TOOLS).map((name) => [name, false]),
    );
    const raceExpiredAt = Date.now();
    const callPrompt = (): Promise<PromptResponse> =>
      withTimeout(
        client.session.prompt({
          path: { id: sessionID },
          body: {
            model,
            ...(persona.agent !== undefined && { agent: persona.agent }),
            ...(persona.system !== undefined && { system: persona.system }),
            tools,
            parts: [{ type: "text", text: inputText }],
          },
          query: { directory },
        }),
        remainingMs,
        "session.prompt",
      );
    const salvageOrFail = async (promptFailure: string): Promise<PersonaRunResult> => {
      const graceMs = opts.salvageMs ?? timeoutMs;
      const outcome = await salvageAfterPromptTimeout(
        client,
        directory,
        sessionID,
        graceMs,
        opts.salvagePollMs ?? DEFAULT_SALVAGE_POLL_MS,
      );
      if (!outcome) return { ...fail(promptFailure), retryable: true };
      if (outcome.kind === "error") {
        return { ...fail(`${promptFailure}; salvage read failed: ${outcome.error}`), retryable: true };
      }
      return {
        text: outcome.text,
        ok: true,
        latencyMs: Date.now() - t0,
        sessionID,
        modelApplied: outcome.modelApplied,
        salvaged: true,
        salvageExtraMs: Date.now() - raceExpiredAt,
      };
    };
    let prompted: PromptResponse;
    try {
      prompted = await callPrompt();
    } catch (e) {
      const promptFailure = e instanceof Error ? e.message : errMessage(e);
      if (!SALVAGE_ELIGIBLE_PROMPT_FAILURE.test(promptFailure)) throw e;
      return await salvageOrFail(promptFailure);
    }
    // slice-4 429 backoff (GOVERNANCE LOCK): ONLY the SDK transport channel
    // (prompted.error) with rate-limit shape is re-called. The owner's pinned
    // transport ruling (2026-10-12: runPersona retries transport exactly once,
    // "Model-side errors (info.error), parse failures and substantive outcomes
    // never retry") stays letter-intact — info.error below is untouched by this
    // loop; a rate-shaped info.error stays a named gap (policy-change request
    // filed to the owner, not silently widened). Ladder: rateRetryBaseMs·3^k.
    let rateTry = 0;
    while (
      rateTry < (opts.rateRetries ?? 0) &&
      prompted.error != null &&
      (errMessage(prompted.error).includes("429") || /rate/i.test(errMessage(prompted.error)))
    ) {
      rateTry += 1;
      await new Promise((r) => setTimeout(r, Math.min(60_000, (opts.rateRetryBaseMs ?? 5_000) * 3 ** (rateTry - 1))));
      try {
        prompted = await callPrompt();
      } catch (e) {
        const promptFailure = e instanceof Error ? e.message : errMessage(e);
        if (!SALVAGE_ELIGIBLE_PROMPT_FAILURE.test(promptFailure)) throw e;
        return await salvageOrFail(promptFailure);
      }
    }
    if (prompted.error) {
      const channel = errMessage(prompted.error);
      return SALVAGE_ELIGIBLE_PROMPT_FAILURE.test(channel) ? { ...fail(channel), retryable: true } : fail(channel);
    }
    if (!prompted.data) return fail("session.prompt: response missing data payload");
    const info = prompted.data.info;
    // Child LLM failure surfaces as info.error — check both failure channels.
    if (info?.error) return fail(errMessage(info.error));
    const modelApplied =
      info?.providerID && info?.modelID ? `${info.providerID}/${info.modelID}` : null;
    const text = (prompted.data.parts ?? [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("");
    // Headless GC (owner order 2026-10-03: picker pollution from CLI/seat-less
    // voters): a run WITHOUT a calling session has no parent to hide under, so
    // its mirror row is reclaimed after the ballot is in hand — the reply file
    // in the run store is the durable record; the DB copy was never the trail.
    // With parentID set, the row stays nested (audit mirror, invisible to the
    // root picker). Failure paths never delete (evidence preserved for salvage).
    const headless = parentID === undefined || parentID.length === 0;
    if (headless && client.session.delete !== undefined) {
      try {
        await client.session.delete({ path: { id: sessionID }, query: { directory } });
      } catch {
        // GC is best-effort: a failed delete leaves a stray row, never a lost vote.
      }
    }
    return { text, ok: true, latencyMs: Date.now() - t0, sessionID, modelApplied };
  } catch (e) {
    // Any unexpected throw (timeout rejection, broken client) is captured here:
    // timeouts carry their stage ("create" | "prompt") via the stage tracker.
    const thrown = e instanceof Error ? e.message : errMessage(e);
    return SALVAGE_ELIGIBLE_PROMPT_FAILURE.test(thrown) ? { ...fail(thrown), retryable: true } : fail(thrown);
  }
}

/**
 * runPersona with the sanctioned transport retry (owner ruling 2026-10-12,
 * item 3 of "1,3"): a transport-class seat death with no salvageable ballot
 * gets EXACTLY ONE re-issue in a clean session. This is infra repair, not a
 * re-roll — no ballot ever formed to roll; the failed session rows stay in
 * the engine store as evidence (failure paths never delete). Model-side
 * errors (info.error), parse failures and substantive outcomes never retry.
 */
export async function runPersona(opts: RunPersonaOptions): Promise<PersonaRunResult> {
  const first = await runPersonaAttempt(opts, 1);
  if (first.ok || first.retryable !== true) return first;
  const second = await runPersonaAttempt(opts, 2);
  if (second.ok) return { ...second, retried: true };
  const { retryable: _dropped, ...settled } = second;
  return { ...settled, retried: true, error: `${second.error} (one transport retry spent; first death: ${first.error})` };
}