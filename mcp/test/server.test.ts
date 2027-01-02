// server.ts itself, started without opening a port: what it hands to `Bun.serve`,
// and the daily cap the judge behind it runs with. It needs the Source Snapshot,
// like source-snapshot.test.ts.
import { expect, spyOn, test } from "bun:test";
import { HOST, PORTS } from "@forge-lab/lib/ports";
import { call, connectTo } from "./helpers";

test("the server listens on loopback only, with a $0.50 daily cap on the judge", async () => {
  // Without a key there's no backend, so the tool call below can't cost anything.
  const keys = ["OPENAI_API_KEY", "OPENROUTER_API_KEY"] as const;
  const before = keys.map((k) => process.env[k]);
  for (const k of keys) delete process.env[k];
  // The type says what's read below; the server object itself is never used.
  const serve = spyOn(Bun, "serve").mockImplementation((() => undefined) as unknown as typeof Bun.serve);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    // A dynamic import runs the file now, after the spies are in place.
    await import("../server");
    expect(serve).toHaveBeenCalledTimes(1);
    const options = serve.mock.calls[0]?.[0] as unknown as {
      hostname: string;
      port: number;
      fetch: (req: Request) => Promise<Response>;
    };
    expect(HOST).toBe("127.0.0.1");
    expect(options).toMatchObject({ hostname: "127.0.0.1", port: PORTS.mcp });

    const { client } = await connectTo(options.fetch, "triage");
    const r = await call(client, "rank_relevance", { question: "Where is the config read?", paths: ["README.md"] });
    expect(r.data).toMatchObject({ status: "unscored", budget: { cap_usd: 0.5 } });
  } finally {
    serve.mockRestore();
    log.mockRestore();
    for (const [i, k] of keys.entries()) if (before[i] !== undefined) process.env[k] = before[i];
  }
});
