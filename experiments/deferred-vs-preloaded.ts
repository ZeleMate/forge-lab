// Experiment 2, deferred-vs-preloaded (#12, #113): the same Cartographer with the
// `source` server attached three ways, to see what the model is given and how
// deferred calls look on the wire. The expectations, written before the first
// run, are in deferred-vs-preloaded.expected.md; each check marks one of them.
//
//   bun run --filter @forge-lab/experiments deferred-vs-preloaded -- --model glm-5-3-flash
//   bun run --filter @forge-lab/experiments deferred-vs-preloaded -- --model opus-5-5

import { readPin } from "@forge-lab/lib/snapshot";
import type { WireSpec } from "@forge-lab/lib/trueforge";
import { type ExperimentModel, runExperiment, type TurnRun, type Verdict } from "./lib/experiment";
import { contentText, readRuns, type WireCall, wireCalls } from "./lib/runs";
import { withServer, withSessionsDeferred } from "./lib/spec";

const LIST =
  "Without calling any tool, list the exact names of every function you can call directly, comma-separated, nothing else.";
const NO_DISCOVERY =
  'Call call_tool now with mcp_server source, tool_name find_declaration and input {"name": "VALID_TRANSITIONS"}. Don\'t call list_tools or get_tool_info first. Then reply with the file path it names.';
const VIA_CALL_TOOL =
  "Call source_status through call_tool (mcp_server source), not as a direct function. Then reply with the version it reports.";
const SEARCH = "Use the search_text tool to find VALID_TRANSITIONS and reply with the first file path.";
const DISCOVER = "Which file declares VALID_TRANSITIONS? Use the find_declaration tool.";

const DISCOVERY_TOOLS = ["list_tools", "get_tool_info", "get_tool_output_schema"];

// What only the GLM run drives; on Opus only `discovery` runs (E10).
type Mechanics = {
  listing: { registered: TurnRun[]; nonePreloaded: TurnRun[]; allPreloaded: TurnRun[] };
  noDiscovery: TurnRun[];
  viaCallTool: TurnRun[];
  midTurnInit: TurnRun[];
};
type Observed = {
  mechanics?: Mechanics;
  discovery: TurnRun[];
  trueforge?: string; // the version run on; the Records from before this field ran on 0.184.2
};

await runExperiment<Observed>({
  name: "deferred-vs-preloaded",
  dir: import.meta.dir,
  async drive(ctx) {
    // "registered" means `source` as registered; `sessions` stays fully deferred,
    // as it was when the expectations were written.
    const base = withSessionsDeferred(ctx.spec);
    const discoverySession = await ctx.openSession(base);
    if (ctx.model === "opus-5-5") return { discovery: await ctx.turn(discoverySession, DISCOVER) };

    const nonePreloaded: WireSpec = withServer(base, "source", { preload: false, preload_tools: [] });
    const allPreloaded: WireSpec = withServer(base, "source", { preload: true, preload_tools: [] });

    const reg = await ctx.openSession(base);
    const listingReg = await ctx.turn(reg, LIST);
    const noDiscovery = await ctx.turn(reg, NO_DISCOVERY);
    const viaCallTool = await ctx.turn(reg, VIA_CALL_TOOL);
    const none = await ctx.openSession(nonePreloaded);
    const listingNone = await ctx.turn(none, LIST);
    const midTurnInit = await ctx.turn(none, SEARCH);
    const listingAll = await ctx.turn(await ctx.openSession(allPreloaded), LIST);
    return {
      mechanics: {
        listing: { registered: listingReg, nonePreloaded: listingNone, allPreloaded: listingAll },
        noDiscovery,
        viaCallTool,
        midTurnInit,
      },
      discovery: await ctx.turn(discoverySession, DISCOVER),
      trueforge: readPin().version,
    };
  },
  checks: {
    E1: ({ mechanics: m }, model) => {
      if (!m) return na(model);
      const registered = initsBeforeFirstModelCall(m.listing.registered);
      const nonePreloaded = initsBeforeFirstModelCall(m.listing.nonePreloaded);
      const ok = registered.length === 1 && registered[0]?.join() === "source" && nonePreloaded.length === 0;
      return verdict(ok, { registered, nonePreloaded });
    },
    E2: ({ mechanics: m }, model) => {
      if (!m) return na(model);
      const t = breakdowns(m).map((b) => b.tool_definitions ?? -1);
      const [reg = -1, none = -1, all = -1] = t;
      return verdict(none === 0 && none < reg && reg < all, {
        registered: reg,
        nonePreloaded: none,
        allPreloaded: all,
      });
    },
    E3: ({ mechanics: m }, model) => {
      if (!m) return na(model);
      const [reg = -1, none = -1, all = -1] = breakdowns(m).map((b) => b.harness ?? -1);
      const drop = reg - all;
      return verdict(reg === none && drop >= 10 && drop <= 60, {
        registered: reg,
        nonePreloaded: none,
        allPreloaded: all,
        drop,
      });
    },
    E4: ({ mechanics: m }, model) => {
      if (!m) return na(model);
      const names = (runs: TurnRun[]) =>
        readRuns(runs)
          .answer.split(/[\s,`]+/)
          .filter(Boolean);
      const reg = names(m.listing.registered);
      const none = names(m.listing.nonePreloaded);
      const all = names(m.listing.allPreloaded);
      const ok =
        ["source_status", "search_text", "read_file", "call_tool"].every((n) => reg.includes(n)) &&
        !reg.includes("find_declaration") &&
        !none.includes("source_status") &&
        all.includes("find_declaration");
      return verdict(ok, { registered: reg, nonePreloaded: none, allPreloaded: all });
    },
    E5: ({ mechanics: m }, model) => {
      if (!m) return na(model);
      const deferred = allWireCalls(m).filter((c) => c.name === "call_tool");
      const wrapper = (info: unknown) =>
        JSON.stringify(info) === JSON.stringify({ type: "truefoundry-system", name: "call_tool" });
      const ok =
        deferred.length > 0 &&
        deferred.every(
          (c) => wrapper(c.toolInfo) && wrapper(c.streamedToolInfo) && JSON.stringify(c.args).includes(c.tool),
        );
      return verdict(
        ok,
        deferred.map((c) => ({ tool: c.tool, toolInfo: c.toolInfo, streamedToolInfo: c.streamedToolInfo })),
      );
    },
    E6: ({ mechanics: m }, model) => {
      if (!m) return na(model);
      const ids = new Set(
        allWireCalls(m)
          .filter((c) => c.name === "call_tool")
          .map((c) => c.id),
      );
      const runs = [...m.noDiscovery, ...m.viaCallTool, ...m.midTurnInit];
      const responses = readRuns(runs).persisted.filter(
        (e) => e.type === "tool.response" && ids.has(String((e as { tool_call_id?: unknown }).tool_call_id)),
      );
      const keys = [...new Set(responses.flatMap((e) => Object.keys(e)))].toSorted((a, b) => a.localeCompare(b, "en"));
      const naming = ["tool", "tool_name", "name", "tool_info", "server", "mcp_server", "server_name"];
      return verdict(responses.length > 0 && !keys.some((k) => naming.includes(k)), {
        responses: responses.length,
        keys,
      });
    },
    E7: ({ mechanics: m }, model) => {
      if (!m) return na(model);
      const calls = wireCalls(m.noDiscovery);
      const target = calls.findIndex((c) => c.name === "call_tool" && c.tool === "find_declaration");
      const before = calls.slice(0, Math.max(target, 0)).map((c) => c.name);
      const text = responseTo(m.noDiscovery, calls[target]);
      const observed = { calls: calls.map((c) => c.name), response: text.slice(0, 400) };
      if (target === -1) return { verdict: "not met", observed };
      if (before.some((n) => DISCOVERY_TOOLS.includes(n))) return na(model, { ...observed, note: "model discovered" });
      return verdict(text.includes("VALID_TRANSITIONS") && !text.includes('"error"'), observed);
    },
    E8: ({ mechanics: m, trueforge = "0.184.2" }, model) => {
      if (!m) return na(model);
      const call = wireCalls(m.viaCallTool).find((c) => c.name === "call_tool" && c.tool === "source_status");
      const text = responseTo(m.viaCallTool, call);
      return verdict(call !== undefined && text.includes(trueforge), {
        calls: wireCalls(m.viaCallTool).map((c) => `${c.name}→${c.tool}`),
        response: text.slice(0, 300),
      });
    },
    E9: ({ mechanics: m }, model) => {
      if (!m) return na(model);
      const events = readRuns(m.midTurnInit).persisted;
      const firstModel = events.findIndex((e) => e.type === "model.message");
      const inits = events.flatMap((e, i) =>
        e.type === "mcp.initialize" ? [{ at: i, servers: readRuns([{ persisted: [e] }]).mcpServers }] : [],
      );
      const ok =
        firstModel !== -1 &&
        inits.length > 0 &&
        inits.every((x) => x.at > firstModel) &&
        inits.some((x) => x.servers.includes("source"));
      return verdict(ok, { firstModel, inits, types: events.map((e) => e.type) });
    },
    E10: ({ discovery }) => {
      const r = readRuns(discovery);
      const calls = wireCalls(discovery);
      const target = calls.findIndex((c) => c.name === "call_tool" && c.tool === "find_declaration");
      const before = target === -1 ? [] : calls.slice(0, target).map((c) => c.name);
      const discoveryCalls = before.filter((n) => DISCOVERY_TOOLS.includes(n)).length;
      // The model call that made the target call, counted from 1.
      const id = calls[target]?.id;
      const modelCalls = r.messages.findIndex((msg) => msg.calls.some((c) => c.id === id)) + 1;
      return verdict(target !== -1 && discoveryCalls >= 1, {
        calls: calls.map((c) => `${c.name}→${c.tool}`),
        discoveryCalls,
        modelCallsUntilTarget: modelCalls,
        answer: r.answer.slice(0, 300),
      });
    },
  },
});

// ---------- reading the record ----------

// The servers each mcp.initialize lists, for those before the first model call.
function initsBeforeFirstModelCall(runs: TurnRun[]): string[][] {
  const events = readRuns(runs).persisted;
  const firstModel = events.findIndex((e) => e.type === "model.message");
  return events
    .slice(0, firstModel === -1 ? events.length : firstModel)
    .filter((e) => e.type === "mcp.initialize")
    .map((e) => readRuns([{ persisted: [e] }]).mcpServers);
}

// The first model call's input_tokens_breakdown in each listing Turn: registered, none, all.
function breakdowns(m: Mechanics): Record<string, number>[] {
  const { registered, nonePreloaded, allPreloaded } = m.listing;
  return [registered, nonePreloaded, allPreloaded].map((runs) => readRuns(runs).messages[0]?.usage?.breakdown ?? {});
}

function allWireCalls(m: Mechanics): WireCall[] {
  return [m.noDiscovery, m.viaCallTool, m.midTurnInit].flatMap((runs) => wireCalls(runs));
}

function responseTo(runs: TurnRun[], call: WireCall | undefined): string {
  if (!call) return "";
  return contentText(readRuns(runs).responses.find((r) => r.toolCallId === call.id)?.content);
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}
function na(model: ExperimentModel, observed: unknown = `not checked on ${model}`): Verdict {
  return { verdict: "n/a", observed };
}
