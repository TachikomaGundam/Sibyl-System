// provenance: original clean-room implementation per spike/GO.md contract, no external code copied
//
// Engine layer unit tests against a SCRIPTED MOCK CLIENT.
//
// MOCK SHAPE TRAP (learnings #1): at runtime session.prompt is called with
// `path: { id }` even though types.gen.d.ts names the param `sessionID` — the
// mock mirrors runtime, and the happy-path test asserts the engine really
// passes `path: { id }`.
//
// exactOptionalPropertyTypes is ON: scripted responses omit absent keys
// (writing `data: undefined` would be a type error — `{}` IS the malformed
// "neither data nor error" case, see the malformed-input test).
//
// No `as any`, no `@ts-ignore` anywhere.

import { test } from "node:test";
import assert from "node:assert/strict";

import { runPersona, type EngineClient, type PersonaRunResult } from "../src/engine/index.ts";

const MODEL = { providerID: "acme-provider", modelID: "acme-model-a" };
const DIRECTORY = "/repo-work";

type PromptArgs = {
  path: { id: string };
  body: {
    model: { providerID: string; modelID: string };
    agent?: string;
    system?: string;
    tools: Record<string, boolean>;
    parts: { type: "text"; text: string }[];
  };
  query: { directory: string };
};
type PromptResponse = {
  data?: {
    info?: { providerID?: string; modelID?: string; error?: unknown };
    parts?: { type: string; text?: string }[];
  };
  error?: unknown;
};
type CreateResponse = { data?: { id?: string }; error?: unknown };
type MessagesResponse = {
  data?: {
    info?: {
      role?: string;
      providerID?: string;
      modelID?: string;
      time?: { completed?: number };
      error?: unknown;
    };
    parts?: { type: string; text?: string }[];
  }[];
  error?: unknown;
};

type Script = {
  create?: () => CreateResponse | Promise<CreateResponse>;
  prompt?: (args: PromptArgs) => PromptResponse | Promise<PromptResponse>;
  messages?: () => MessagesResponse | Promise<MessagesResponse>;
  del?: () => { error?: unknown };
};

/** Build an EngineClient whose per-call behavior is scripted; records every call. */
function scriptedClient(script: Script) {
  const calls = { create: [] as { body: { title: string; parentID?: string | undefined }; query: { directory: string } }[], prompt: [] as PromptArgs[], messages: 0, deleted: [] as string[] };
  const client: EngineClient = {
    session: {
      async create(args) {
        calls.create.push(args);
        return (script.create ?? (() => ({ data: { id: "sess-test-1" } })))();
      },
      async prompt(args) {
        calls.prompt.push(args);
        return (
          script.prompt ??
          (() => ({
            data: { info: { providerID: "p", modelID: "m" }, parts: [{ type: "text", text: "hello" }] },
          }))
        )(args);
      },
      // Only wired when the script defines it: mocks WITHOUT messages must keep
      // the pre-salvage timeout behavior (SEATS-01 salvage is opt-in per client).
      ...(script.messages && {
        async messages() {
          calls.messages += 1;
          return script.messages!();
        },
      }),
      ...(script.del && {
        async delete(args: { path: { id: string } }) {
          calls.deleted.push(args.path.id);
          return script.del!();
        },
      }),
    },
  };
  return { client, calls };
}

const baseOpts = (client: EngineClient): Parameters<typeof runPersona>[0] => ({
  client,
  directory: DIRECTORY,
  persona: { agent: "skeptic" },
  model: MODEL,
  inputText: "audit this artifact",
});

test("happy path: creates session, prompts with path:{id}, joins text parts, ok:true", async () => {
  const { client, calls } = scriptedClient({
    create: () => ({ data: { id: "sess-happy-1" } }),
    prompt: () => ({
      data: {
        info: { providerID: "acme-provider", modelID: "acme-model-a" },
        parts: [
          { type: "text", text: "foo" },
          { type: "tool", text: "ignored" },
          { type: "text" }, // no text key — filtered by the typeof guard
          { type: "text", text: "bar" },
        ],
      },
    }),
  });
  const result = await runPersona({
    client,
    directory: DIRECTORY,
    persona: { agent: "skeptic", system: "Be adversarial." },
    model: MODEL,
    inputText: "audit this artifact",
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, "foobar"); // join("") over text parts only
  assert.equal(result.modelApplied, "acme-provider/acme-model-a");
  assert.equal(result.sessionID, "sess-happy-1");
  assert.ok(result.latencyMs >= 0);
  // exactOptionalPropertyTypes: success carries NO stage/error keys at all.
  assert.equal("stage" in result, false);
  assert.equal("error" in result, false);
  assert.deepEqual(calls.create[0], {
    body: { title: "sibyl:skeptic" },
    query: { directory: DIRECTORY },
  });
  assert.deepEqual(calls.prompt[0]!.path, { id: "sess-happy-1" }); // MOCK SHAPE TRAP
  assert.deepEqual(calls.prompt[0]!.body.model, MODEL);
  assert.equal(calls.prompt[0]!.body.agent, "skeptic");
  assert.equal(calls.prompt[0]!.body.system, "Be adversarial.");
  assert.deepEqual(calls.prompt[0]!.body.parts, [{ type: "text", text: "audit this artifact" }]);
});

test("no agent: title falls back to sibyl:persona and agent key is absent (not undefined)", async () => {
  const { client, calls } = scriptedClient({});
  const result = await runPersona({ ...baseOpts(client), persona: {} });
  assert.equal(result.ok, true);
  assert.equal(calls.create[0]!.body.title, "sibyl:persona");
  assert.equal("agent" in calls.prompt[0]!.body, false);
  assert.equal("system" in calls.prompt[0]!.body, false);
});

test("create error: structured ok:false stage=create, prompt never called", async () => {
  const { client, calls } = scriptedClient({ create: () => ({ error: { message: "create boom" } }) });
  const result = await runPersona(baseOpts(client));
  assert.equal(result.ok, false);
  assert.equal(result.stage, "create");
  assert.ok(result.error!.includes("create boom"));
  assert.equal(result.sessionID, "");
  assert.equal(result.text, "");
  assert.equal(result.modelApplied, null);
  assert.ok(result.latencyMs >= 0);
  assert.equal(calls.prompt.length, 0);
});

test("create returns no id: ok:false stage=create, prompt never called", async () => {
  const { client, calls } = scriptedClient({ create: () => ({ data: {} }) });
  const result = await runPersona(baseOpts(client));
  assert.equal(result.ok, false);
  assert.equal(result.stage, "create");
  assert.ok(result.error!.includes("data.id"));
  assert.equal(calls.prompt.length, 0);
});

test("prompt transport error (res.error): ok:false stage=prompt", async () => {
  const { client } = scriptedClient({ prompt: () => ({ error: "prompt exploded" }) });
  const result = await runPersona(baseOpts(client));
  assert.equal(result.ok, false);
  assert.equal(result.stage, "prompt");
  assert.ok(result.error!.includes("prompt exploded"));
});

test("child LLM failure (data.info.error): ok:false stage=prompt", async () => {
  const { client } = scriptedClient({
    prompt: () => ({ data: { info: { providerID: "p", modelID: "m", error: { message: "child failed" } } } }),
  });
  const result = await runPersona(baseOpts(client));
  assert.equal(result.ok, false);
  assert.equal(result.stage, "prompt");
  assert.ok(result.error!.includes("child failed"));
});

test("malformed prompt response (neither data nor error): ok:false, no crash", async () => {
  const { client } = scriptedClient({ prompt: () => ({}) }); // { data: undefined, error: undefined }
  const result = await runPersona(baseOpts(client));
  assert.equal(result.ok, false);
  assert.equal(result.stage, "prompt");
  assert.ok(result.error!.length > 0);
});

test("empty parts: ok:true text:'' (documented: a text projection, not an infrastructure failure)", async () => {
  const { client } = scriptedClient({ prompt: () => ({ data: { info: { providerID: "p", modelID: "m" }, parts: [] } }) });
  const result = await runPersona(baseOpts(client));
  assert.equal(result.ok, true);
  assert.equal(result.text, "");
  assert.equal(result.modelApplied, "p/m");
});

test("disallowedTools: default maps bash/edit/write to false; custom override wins", async () => {
  const { client, calls } = scriptedClient({});
  const defaults = await runPersona(baseOpts(client));
  assert.equal(defaults.ok, true);
  assert.deepEqual(calls.prompt[0]!.body.tools, { bash: false, edit: false, write: false });

  calls.prompt.length = 0;
  const custom = await runPersona({ ...baseOpts(client), persona: { disallowedTools: ["bash"] } });
  assert.equal(custom.ok, true);
  assert.deepEqual(calls.prompt[0]!.body.tools, { bash: false });
});

test("timeout: hanging prompt yields ok:false stage=prompt with 'timeout' error, finishes < 2s", { timeout: 2_000 }, async () => {
  const { client } = scriptedClient({ prompt: () => new Promise<PromptResponse>(() => {}) }); // never resolves
  const w0 = Date.now();
  const result = await runPersona({ ...baseOpts(client), timeoutMs: 200 });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "prompt");
  assert.ok(result.error!.includes("timeout"));
  assert.ok(Date.now() - w0 < 2_000, `took ${Date.now() - w0}ms`); // margins generous, never exact ms
});

test("timeout: hanging create yields ok:false stage=create with 'timeout' error", { timeout: 2_000 }, async () => {
  const { client, calls } = scriptedClient({ create: () => new Promise<CreateResponse>(() => {}) });
  const result = await runPersona({ ...baseOpts(client), timeoutMs: 200 });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "create");
  assert.ok(result.error!.includes("timeout"));
  assert.equal(calls.prompt.length, 0);
});

test("client throwing: runPersona never throws, surfaces as structured ok:false", async () => {
  const { client } = scriptedClient({ prompt: () => {
    throw new Error("kaboom");
  } });
  let result: PersonaRunResult | undefined;
  try {
    result = await runPersona(baseOpts(client)); // would fail this test loudly if thrown
  } catch (e) {
    assert.fail(`runPersona threw: ${String(e)}`);
  }
  assert.equal(result!.ok, false);
  assert.ok(result!.error!.includes("kaboom"));
});

// --- SEATS-01 salvage: prompt race expires, the LIVE engine session finishes a
// ballot inside the grace -> collect it instead of discarding (fail-closed kept:
// no completion inside grace = the ORIGINAL timeout error).

const SALVAGE_OPTS = { timeoutMs: 100, salvageMs: 2_000, salvagePollMs: 20 } as const;

test("salvage: timeout then completed assistant ballot -> ok:true salvaged, modelApplied, session kept", { timeout: 5_000 }, async () => {
  let polls = 0;
  const { client, calls } = scriptedClient({
    prompt: () => new Promise<PromptResponse>(() => {}),
    messages: () => {
      polls += 1;
      if (polls < 2) {
        return { data: [{ info: { role: "assistant" }, parts: [] }] }; // still streaming
      }
      return {
        data: [
          { info: { role: "user" }, parts: [] },
          {
            info: { role: "assistant", providerID: "acme-provider", modelID: "acme-model-a", time: { completed: 123 }, },
            parts: [{ type: "text", text: "BALLOT-JSON" }],
          },
        ],
      };
    },
  });
  const result = await runPersona({ ...baseOpts(client), ...SALVAGE_OPTS });
  assert.equal(result.ok, true);
  assert.equal(result.salvaged, true);
  assert.equal(result.text, "BALLOT-JSON");
  assert.equal(result.modelApplied, "acme-provider/acme-model-a");
  assert.equal(result.sessionID, "sess-test-1");
  assert.ok(typeof result.salvageExtraMs === "number");
  assert.ok(calls.messages >= 2);
});

test("salvage: no completion within grace -> fail with ORIGINAL timeout error, no salvaged flag", { timeout: 5_000 }, async () => {
  const { client } = scriptedClient({
    prompt: () => new Promise<PromptResponse>(() => {}),
    messages: () => ({ data: [{ info: { role: "assistant", time: {} }, parts: [] }] }),
  });
  const result = await runPersona({ ...baseOpts(client), timeoutMs: 100, salvageMs: 120, salvagePollMs: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "prompt");
  assert.ok(result.error!.includes("timeout"));
  assert.equal(result.salvaged, undefined);
});

test("salvage: assistant info.error surfaces as failure mentioning timeout and the engine error", { timeout: 5_000 }, async () => {
  const { client } = scriptedClient({
    prompt: () => new Promise<PromptResponse>(() => {}),
    messages: () => ({ data: [{ info: { role: "assistant", error: "provider exploded" }, parts: [] }] }),
  });
  const result = await runPersona({ ...baseOpts(client), ...SALVAGE_OPTS });
  assert.equal(result.ok, false);
  assert.ok(result.error!.includes("timeout"));
  assert.ok(result.error!.includes("provider exploded"));
});

test("salvage: salvageMs=0 disables the path — messages never called, timeout fails as before", { timeout: 5_000 }, async () => {
  const { client, calls } = scriptedClient({
    prompt: () => new Promise<PromptResponse>(() => {}),
    messages: () => ({ data: [] }),
  });
  const result = await runPersona({ ...baseOpts(client), timeoutMs: 100, salvageMs: 0 });
  assert.equal(result.ok, false);
  assert.ok(result.error!.includes("timeout"));
  assert.equal(calls.messages, 0);
});

test("salvage: timeout+messages read error -> fail combines both, still no fabricated ballot", { timeout: 5_000 }, async () => {
  const { client } = scriptedClient({
    prompt: () => new Promise<PromptResponse>(() => {}),
    messages: () => ({ error: { message: "engine db locked" } }),
  });
  const result = await runPersona({ ...baseOpts(client), timeoutMs: 100, salvageMs: 120, salvagePollMs: 20 });
  assert.equal(result.ok, false);
  assert.ok(result.error!.includes("timeout"));
  assert.ok(result.error!.includes("engine db locked"));
});

// SEATS-01 final layer: the 300s transport cut ("fetch failed" from undici's
// headersTimeout) also leaves the session alive — salvage must cover it.
test("salvage: transport cut 'fetch failed' then completed ballot -> ok:true salvaged", { timeout: 5_000 }, async () => {
  const { client } = scriptedClient({
    prompt: async () => {
      throw new Error("fetch failed");
    },
    messages: () => ({
      data: [
        {
          info: { role: "assistant", providerID: "acme", modelID: "m1", time: { completed: 123 } },
          parts: [{ type: "text", text: "SALVAGED-BALLOT" }],
        },
      ],
    }),
  });
  const result = await runPersona({ ...baseOpts(client), ...SALVAGE_OPTS });
  assert.equal(result.ok, true);
  assert.equal(result.salvaged, true);
  assert.equal(result.text, "SALVAGED-BALLOT");
  assert.equal(result.modelApplied, "acme/m1");
});

test("salvage: transport cut, no completed ballot -> original 'fetch failed' preserved, no salvaged flag", { timeout: 5_000 }, async () => {
  const { client } = scriptedClient({
    prompt: async () => {
      throw new Error("fetch failed");
    },
    messages: () => ({ data: [{ info: { role: "assistant", time: {} }, parts: [] }] }),
  });
  const result = await runPersona({ ...baseOpts(client), timeoutMs: 100, salvageMs: 120, salvagePollMs: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "prompt");
  assert.ok(result.error!.includes("fetch failed"));
  assert.equal(result.salvaged, undefined);
});

test("non-salvage prompt throw (programming error) fails fast: original message kept, messages never polled", { timeout: 5_000 }, async () => {
  const { client, calls } = scriptedClient({
    prompt: async () => {
      throw new TypeError("cannot read properties of undefined");
    },
    messages: () => ({ data: [] }),
  });
  const result = await runPersona({ ...baseOpts(client), ...SALVAGE_OPTS });
  assert.equal(result.ok, false);
  assert.ok(result.error!.includes("cannot read properties of undefined"));
  assert.equal(calls.messages, 0);
});

test("concurrent safety: 3 parallel runPersona calls stay isolated (council Promise.all contract)", async () => {
  let nextId = 0;
  const { client, calls } = scriptedClient({
    create: () => ({ data: { id: `sess-${++nextId}` } }),
    prompt: (args) => ({
      data: { info: { providerID: "p", modelID: "m" }, parts: [{ type: "text", text: args.body.parts[0]?.text ?? "" }] },
    }),
  });
  const inputs = ["A", "B", "C"].map((tag) => ({ inputText: `audit ${tag}`, agent: `agent-${tag}` }));
  const results = await Promise.all(
    inputs.map((i) => runPersona({ ...baseOpts(client), persona: { agent: i.agent }, inputText: i.inputText })),
  );
  assert.ok(results.every((r) => r.ok));
  assert.deepEqual(results.map((r) => r.text), ["audit A", "audit B", "audit C"]); // no cross-call bleed
  assert.equal(calls.create.length, 3);
  assert.equal(new Set(calls.prompt.map((p) => p.path.id)).size, 3); // distinct child sessions
});

test("EngineClient accepts a generic SDK-shaped client structurally (no as any)", async () => {
  // Widest plausible SDK shape: Record-typed params, extra `response` field,
  // optional bags everywhere. If this compiles, both real ctx.client and
  // mocks satisfy the EngineClient seam.
  const sdkShaped = {
    session: {
      create: async (): Promise<{ data: { id: string }; response: Record<string, unknown> }> => ({
        data: { id: "s" },
        response: {},
      }),
      prompt: async (): Promise<{ data: Record<string, unknown>; response: Record<string, unknown> }> => ({
        data: {},
        response: {},
      }),
    },
  };
  const client: EngineClient = sdkShaped;
  assert.equal(typeof client.session.create, "function");
  assert.equal(typeof client.session.prompt, "function");
});
test("headless GC: parentless run deletes its session row after a successful ballot", async () => {
  const { client, calls } = scriptedClient({ del: () => ({}) });
  const result = await runPersona(baseOpts(client));
  assert.equal(result.ok, true);
  assert.deepEqual(calls.deleted, ["sess-test-1"]);
});
test("headless GC: nested runs keep their row (audit mirror) — delete not called", async () => {
  const { client, calls } = scriptedClient({ del: () => ({}) });
  const result = await runPersona({ ...baseOpts(client), parentID: "ses_caller" });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.deleted, []);
});
test("headless GC: failed votes are never deleted (salvage evidence preserved)", async () => {
  const { client, calls } = scriptedClient({ prompt: () => ({ error: { name: "APIError" } }), del: () => ({}) });
  const result = await runPersona(baseOpts(client));
  assert.equal(result.ok, false);
  assert.deepEqual(calls.deleted, []);
});
test("parentID: non-empty parentID threads into the create body", async () => {
  const { client, calls } = scriptedClient({});
  const result = await runPersona({ ...baseOpts(client), parentID: "ses_caller" });
  assert.equal(result.ok, true);
  assert.equal(calls.create[0]!.body.parentID, "ses_caller");
});

test("parentID guard: omitted or empty parentID leaves NO parentID key (top-level fallback)", async () => {
  const { client, calls } = scriptedClient({});
  await runPersona({ ...baseOpts(client) });
  await runPersona({ ...baseOpts(client), parentID: "" });
  assert.equal(calls.create.length, 2);
  assert.equal("parentID" in calls.create[0]!.body, false);
  assert.equal("parentID" in calls.create[1]!.body, false);
});

// ---- owner ruling 2026-10-12 item 3: exactly one transport retry per seat ----

test("transport death + empty salvage => ONE re-issue; success carries retried:true", { timeout: 5_000 }, async () => {
  let attempts = 0;
  const { client, calls } = scriptedClient({
    prompt: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("fetch failed");
      return { data: { info: { providerID: "acme", modelID: "m1" }, parts: [{ type: "text", text: "RETRY-BALLOT" }] } };
    },
    messages: () => ({ data: [{ info: { role: "assistant", time: {} }, parts: [] }] }),
  });
  const result = await runPersona({ ...baseOpts(client), timeoutMs: 150, salvageMs: 120, salvagePollMs: 20 });
  assert.equal(result.ok, true);
  assert.equal(result.retried, true);
  assert.equal(result.text, "RETRY-BALLOT");
  assert.equal(calls.create.length, 2);
  assert.equal(attempts, 2);
  assert.match(calls.create[1]?.body.title ?? "", / r2$/);
});

test("transport death on BOTH attempts => fails once, error names the spent retry, never a third try", { timeout: 5_000 }, async () => {
  let attempts = 0;
  const { client, calls } = scriptedClient({
    prompt: async () => {
      attempts += 1;
      throw new Error("fetch failed");
    },
    messages: () => ({ data: [] }),
  });
  const result = await runPersona({ ...baseOpts(client), timeoutMs: 150, salvageMs: 120, salvagePollMs: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.retried, true);
  assert.equal(attempts, 2);
  assert.equal(calls.create.length, 2);
  assert.match(result.error ?? "", /one transport retry spent/);
});

test("model-side info.error is substantive: ZERO retries (transport-only law)", { timeout: 5_000 }, async () => {
  const { client, calls } = scriptedClient({
    prompt: () => ({ data: { info: { error: { name: "ProviderError", message: "model refused" } }, parts: [] } }),
  });
  const result = await runPersona({ ...baseOpts(client), ...SALVAGE_OPTS });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /model refused/);
  assert.equal(result.retried, undefined);
  assert.equal(calls.create.length, 1);
});

test("salvage success path never triggers the retry (one ballot, one session)", { timeout: 5_000 }, async () => {
  const { client, calls } = scriptedClient({
    prompt: async () => {
      throw new Error("fetch failed");
    },
    messages: () => ({
      data: [{ info: { role: "assistant", providerID: "acme", modelID: "m1", time: { completed: 9 } }, parts: [{ type: "text", text: "SALVAGED-NO-RETRY" }] }],
    }),
  });
  const result = await runPersona({ ...baseOpts(client), ...SALVAGE_OPTS });
  assert.equal(result.ok, true);
  assert.equal(result.salvaged, true);
  assert.equal(result.retried, undefined);
  assert.equal(calls.create.length, 1);
});

// ---- slice-4: 429 backoff on the SDK channel only --------------------------

const RATE_GOOD = {
  data: { info: { providerID: "acme-provider", modelID: "acme-model-a" }, parts: [{ type: "text" as const, text: "ballot text" }] },
};

test("429 backoff: a rate-shaped SDK death is re-called within rateRetries and the lane lives", async () => {
  let prompts = 0;
  const { client, calls } = scriptedClient({
    prompt: () => {
      prompts += 1;
      return prompts === 1 ? { error: { name: "APIError", message: "429 Too Many Requests" } } : RATE_GOOD;
    },
  });
  const r = await runPersona({ ...baseOpts(client), timeoutMs: 5_000, rateRetries: 1, rateRetryBaseMs: 100 });
  assert.equal(r.ok, true, r.ok ? "" : String(r.error));
  assert.equal(prompts, 2);
  assert.equal(calls.prompt.length, 2);
});

test("429 backoff: retries exhausted → error preserved verbatim, exactly 1+rateRetries calls", async () => {
  const { client, calls } = scriptedClient({
    prompt: () => ({ error: { name: "APIError", message: "upstream rate limit exceeded" } }),
  });
  const r = await runPersona({ ...baseOpts(client), timeoutMs: 5_000, rateRetries: 2, rateRetryBaseMs: 100 });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /rate/i);
  assert.equal(calls.prompt.length, 3); // first + 2 rate retries; wrapper adds none (not timeout-class)
});

test("429 backoff NEVER touches model-side info.error (transport ruling 2026-10-12 letter-intact)", async () => {
  const { client, calls } = scriptedClient({
    prompt: () => ({
      data: { info: { error: { name: "APIError", message: "429 upstream rate limit" } }, parts: [] },
    }),
  });
  const r = await runPersona({ ...baseOpts(client), timeoutMs: 5_000, rateRetries: 3, rateRetryBaseMs: 100 });
  assert.equal(r.ok, false);
  assert.equal(calls.prompt.length, 1); // model-side death: one call, full stop
});
