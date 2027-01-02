// `apply()` against a small fake TrueForge client, so no server or global spy is needed.
// What matters: the repo's copy replaces the server's whole, dry runs write nothing,
// and unreachable/misconfigured servers fail loudly before partial writes.
import { expect, test } from "bun:test";
import { cartographer, mcpServers } from "@forge-lab/agents/cartographer";
import { createTrueForgeClient, type FetchFn } from "@forge-lab/lib/trueforge";
import { apply } from "./apply";

type Manifest = Record<string, unknown>;
type Agent = { id: string; name: string; description: string; manifest: Manifest };
type Provider = { name: string; manifest?: { models?: { name: string }[] } };

const [providerName = "", model = ""] = cartographer.manifest.model.name.split("/");

type FakeOptions = {
  healthz?: () => Response | Promise<Response>;
  providers?: Provider[];
  agentWrite?: () => Response;
  mcpServerGet?: (name: string, stored: Manifest | undefined) => Response;
};

// Builds an isolated fake TrueForge client + log collector for one test.
function createHarness(options: FakeOptions = {}) {
  const servers = new Map<string, Manifest>();
  let agents: Agent[] = [];
  const writes: string[] = [];
  const lines: string[] = [];
  const providers: Provider[] = options.providers ?? [{ name: providerName, manifest: { models: [{ name: model }] } }];

  // Answers the calls apply() makes. A PUT replaces the stored manifest, as TrueForge does.
  const fakeFetch: FetchFn = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    if (path === "/healthz") return options.healthz ? options.healthz() : Response.json({ version: "0.0.0" });
    if (method !== "GET") {
      writes.push(`${method} ${path}`);
      if (path === "/agents" && options.agentWrite) return options.agentWrite();
      const body = JSON.parse(String(init?.body)) as { name?: string; description: string; manifest: Manifest };
      if (path === "/settings/mcp-servers") servers.set(String(body.manifest.name), body.manifest);
      else if (method === "POST") agents.push({ id: "a1", name: String(body.name), ...body });
      else agents = agents.map((a) => ({ ...a, description: body.description, manifest: body.manifest }));
      return Response.json({ data: {} });
    }
    if (path === "/agents") return Response.json({ data: agents, pagination: {} });
    if (path === "/settings/model-providers") return Response.json({ data: providers, pagination: {} });
    const name = path.split("/").at(-1) ?? "";
    const manifest = servers.get(name);
    if (options.mcpServerGet) return options.mcpServerGet(name, manifest);
    return manifest ? Response.json({ data: { manifest } }) : Response.json({}, { status: 404 });
  };

  const client = createTrueForgeClient({ fetch: fakeFetch });
  const log = (line: string) => {
    lines.push(line);
  };
  return {
    client,
    log,
    servers,
    getAgents: () => agents,
    writes,
    lines,
  };
}

test("creates what's missing, then a second run finds nothing to change", async () => {
  const h = createHarness();
  await apply({ client: h.client, log: h.log });
  expect(h.getAgents()).toHaveLength(1);
  expect([...h.servers.keys()]).toEqual(mcpServers.map((s) => s.name));
  h.lines.length = 0;
  await apply({ client: h.client, log: h.log });
  expect(h.lines).toHaveLength(mcpServers.length + 1);
  for (const line of h.lines) expect(line).toEndWith("matches the repo");
});

test("removes a field that only the server has, and reports it", async () => {
  const h = createHarness();
  await apply({ client: h.client, log: h.log });
  const agent = h.getAgents()[0];
  const source = h.servers.get("source");
  if (!agent || !source) throw new Error("apply() created nothing");
  // Someone switched an approval off, or added a header, in TrueForge's UI.
  agent.manifest = { ...agent.manifest, temporary_note: "added in the UI" };
  h.servers.set("source", { ...source, headers: { "x-extra": "1" } });
  h.lines.length = 0;
  await apply({ client: h.client, log: h.log });
  expect(h.getAgents()[0]?.manifest).not.toHaveProperty("temporary_note");
  expect(h.servers.get("source")).not.toHaveProperty("headers");
  const report = h.lines.join("\n");
  expect(report).toContain("~ MCP server source: overwrote");
  expect(report).toContain("headers");
  expect(report).toContain("temporary_note");
});

test("a dry run reads only", async () => {
  const h = createHarness();
  await apply({ dryRun: true, client: h.client, log: h.log });
  expect(h.writes).toEqual([]);
  expect(h.lines.join("\n")).toContain("would create");
});

test("fails fast when TrueForge is unreachable", async () => {
  const h = createHarness({ healthz: () => Promise.reject(new TypeError("Unable to connect")) });
  await expect(apply({ client: h.client, log: h.log })).rejects.toThrow("TrueForge isn't answering on 127.0.0.1:8790");
  expect(h.writes).toEqual([]);
});

test("fails when the required model provider is missing", async () => {
  const h = createHarness({ providers: [] });
  await expect(apply({ client: h.client, log: h.log })).rejects.toThrow(`no "${providerName}" model provider`);
  expect(h.getAgents()).toHaveLength(0);
});

test("fails when the model provider does not declare the required model", async () => {
  const h = createHarness({
    providers: [{ name: providerName, manifest: { models: [{ name: "other-model" }] } }],
  });
  await expect(apply({ client: h.client, log: h.log })).rejects.toThrow(
    `provider "${providerName}" has no model "${model}"`,
  );
  expect(h.getAgents()).toHaveLength(0);
});

test("fails on a non-404 HTTP error reading an MCP server", async () => {
  const h = createHarness({
    mcpServerGet: (name) =>
      name === "source" ? new Response("server error", { status: 500 }) : Response.json({}, { status: 404 }),
  });
  await expect(apply({ client: h.client, log: h.log })).rejects.toThrow("GET mcp-server source: HTTP 500");
  expect(h.writes).toEqual([]);
});

test.each([400, 422])("apply reports Agent configuration details to startup callers on HTTP %i", async (status) => {
  const detail = "reasoning_effort is not supported by this model";
  const h = createHarness({ agentWrite: () => Response.json({ error: { message: detail } }, { status }) });
  await expect(apply({ client: h.client, log: h.log })).rejects.toThrow(`POST /agents -> HTTP ${status}: ${detail}`);
});
