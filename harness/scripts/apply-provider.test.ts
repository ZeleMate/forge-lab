// Where the OpenRouter key goes when it's registered. Each case runs the script's own code
// in a fresh Bun, with a made-up key and stand-ins for TrueForge and for a second listener
// that must never hear of it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { HOST } from "@forge-lab/lib/ports";

// Plain words, so the secret scanner has nothing to mistake for a real key.
const KEY = "made-up-key-for-this-test";

// What TrueForge answers, set by each test; what each listener was sent.
let answer: (body: string) => Response;
let received: string[] = [];
let leaked: string[] = [];
let trueforge: ReturnType<typeof Bun.serve>;
let second: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  trueforge = Bun.serve({
    port: 0,
    hostname: HOST,
    async fetch(req) {
      const body = await req.text();
      received.push(body);
      return answer(body);
    },
  });
  second = Bun.serve({
    port: 0,
    hostname: HOST,
    async fetch(req) {
      leaked.push(`${req.method} ${await req.text()}`);
      return Response.json({ data: {} });
    },
  });
});
beforeEach(() => {
  received = [];
  leaked = [];
  answer = () => Response.json({ data: { name: "openrouter", auth: { api_key: "sk-…def" } } });
});
afterAll(async () => {
  await trueforge.stop(true);
  await second.stop(true);
});

async function apply(env: Record<string, string> = {}) {
  const script = `import { applyProvider } from "./apply-provider.ts";
    process.exit(await applyProvider(process.env.KEY, process.env.ORIGIN));`;
  const proc = Bun.spawn([process.execPath, "-e", script], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", KEY, ORIGIN: trueforge.url.origin, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  // Both pipes are read while it runs, so a full one can't block it.
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, printed: out + err };
}

describe("apply-provider", () => {
  test("registers the key with TrueForge and doesn't print it", async () => {
    const { code, printed } = await apply();
    expect(code).toBe(0);
    expect(printed).toContain('Provider "openrouter" saved');
    expect(printed).not.toContain(KEY);
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0] ?? "")).toMatchObject({ manifest: { name: "openrouter", auth: { api_key: KEY } } });
  });

  test("fails without printing the key when the response repeats it", async () => {
    for (const status of [200, 400]) {
      answer = (body) => new Response(body, { status });
      const { code, printed } = await apply();
      expect(code).toBe(1);
      expect(printed).toContain("echoed the raw key");
      expect(printed).not.toContain(KEY);
    }
  });

  test("fails when TrueForge refuses the provider, or isn't there, or there's no key", async () => {
    answer = () => new Response("bad\u001b[31m manifest", { status: 422 });
    const refused = await apply();
    expect(refused.code).toBe(1);
    expect(refused.printed).toContain("HTTP 422");
    expect(refused.printed).not.toContain("\u001b");

    // Nothing listens on port 1.
    const gone = await apply({ ORIGIN: `http://${HOST}:1` });
    expect(gone.code).toBe(1);
    expect(gone.printed).not.toContain(KEY);

    expect((await apply({ KEY: "" })).code).toBe(1);
  });

  // 307 and 308 repeat the method and the body at the new address.
  test.each([301, 302, 303, 307, 308])("a %d redirect fails and its target hears nothing", async (status) => {
    answer = () => new Response(null, { status, headers: { location: `${second.url.origin}/elsewhere` } });
    const { code, printed } = await apply();
    expect(code).toBe(1);
    expect(printed).not.toContain(KEY);
    expect(received).toHaveLength(1);
    expect(leaked).toEqual([]);
  });

  test.each(["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "HTTPS_PROXY", "https_proxy"])(
    "%s is ignored, so a proxy hears nothing",
    async (name) => {
      const { code } = await apply({ [name]: second.url.origin });
      expect(code).toBe(0);
      expect(received).toHaveLength(1);
      expect(leaked).toEqual([]);
    },
  );
});
