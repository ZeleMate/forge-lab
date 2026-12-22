// `apply()` against a small fake TrueForge, so no server is needed. What matters:
// the repo's copy replaces the server's whole, and a dry run writes nothing.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { cartographer, mcpServers } from "@forge-lab/agents/cartographer";
import { apply } from "./apply";

type Manifest = Record<string, unknown>;
type Agent = { id: string; name: string; description: string; manifest: Manifest };

let servers = new Map<string, Manifest>();
let agents: Agent[] = [];
let writes: string[] = [];
let lines: string[] = [];

const [providerName, model] = cartographer.manifest.model.name.split("/");

// Answers the calls apply() makes. A PUT replaces the stored manifest, as TrueForge does.
async function fake(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const path = new URL(String(input)).pathname.replace("/api/v1", "");
  const method = init?.method ?? "GET";
  if (path === "/healthz") return Response.json({ version: "0.0.0" });
  if (method !== "GET") {
    writes.push(`${method} ${path}`);
    const body = JSON.parse(String(init?.body)) as { name?: string; description: string; manifest: Manifest };
    if (path === "/settings/mcp-servers") servers.set(String(body.manifest.name), body.manifest);
    else if (method === "POST") agents.push({ id: "a1", name: String(body.name), ...body });
    else agents = agents.map((a) => ({ ...a, description: body.description, manifest: body.manifest }));
    return Response.json({ data: {} });
  }
  if (path === "/agents") return Response.json({ data: agents, pagination: {} });
  if (path === "/settings/model-providers")
    return Response.json({ data: [{ name: providerName, manifest: { models: [{ name: model }] } }], pagination: {} });
  const manifest = servers.get(path.split("/").at(-1) ?? "");
  return manifest ? Response.json({ data: { manifest } }) : Response.json({}, { status: 404 });
}

const fetchSpy = spyOn(globalThis, "fetch");
const logSpy = spyOn(console, "log");
beforeEach(() => {
  [servers, agents, writes, lines] = [new Map(), [], [], []];
  // `Object.assign` adds the `preconnect` method Bun's `fetch` type asks for.
  fetchSpy.mockImplementation(Object.assign(fake, { preconnect: () => {} }));
  logSpy.mockImplementation((line: string) => void lines.push(line));
});
afterEach(() => {
  fetchSpy.mockReset();
  logSpy.mockReset();
});
afterAll(() => {
  fetchSpy.mockRestore();
  logSpy.mockRestore();
});

test("creates what's missing, then a second run finds nothing to change", async () => {
  await apply();
  expect(agents).toHaveLength(1);
  expect([...servers.keys()]).toEqual(mcpServers.map((s) => s.name));
  lines = [];
  await apply();
  expect(lines).toHaveLength(mcpServers.length + 1);
  for (const line of lines) expect(line).toEndWith("matches the repo");
});

test("removes a field that only the server has, and reports it", async () => {
  await apply();
  const agent = agents[0];
  const source = servers.get("source");
  if (!agent || !source) throw new Error("apply() created nothing");
  // Someone switched an approval off, or added a header, in TrueForge's UI.
  agent.manifest = { ...agent.manifest, temporary_note: "added in the UI" };
  servers.set("source", { ...source, headers: { "x-extra": "1" } });
  lines = [];
  await apply();
  expect(agents[0]?.manifest).not.toHaveProperty("temporary_note");
  expect(servers.get("source")).not.toHaveProperty("headers");
  const report = lines.join("\n");
  expect(report).toContain("~ MCP server source: overwrote");
  expect(report).toContain("headers");
  expect(report).toContain("temporary_note");
});

test("a dry run reads only", async () => {
  await apply({ dryRun: true });
  expect(writes).toEqual([]);
  expect(lines.join("\n")).toContain("would create");
});
