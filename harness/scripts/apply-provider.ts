// Registers (or replaces) the OpenRouter model provider on the local TrueForge server.
//
// Run it yourself from harness/, with the server already running:
//   bun run apply:provider
//
// The key is read from the repo-root .env (OPENROUTER_API_KEY), which the script's
// explicit `--env-file=../.env` loads (bunfig.toml turns implicit loading off). A variable
// the shell already has would win over that file and register an old key, so package.json
// clears it first with `env -u`. The key is sent only to TrueForge on 127.0.0.1: never
// through a proxy, never on to a redirect's target. It's never printed; the response is
// checked for redaction.

import { errorText } from "@forge-lab/lib/errors";
import { TRUEFORGE_ORIGIN as TRUEFORGE_URL } from "@forge-lab/lib/ports"; // `as` renames on import

// A type alias for the request body. `as const` below would also work, but an
// explicit type gives you autocompletion and catches typos at compile time.
type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

type CustomModel = {
  model_id: string; // the OpenRouter model id
  name: string; // TrueForge's name for it: lowercase, digits and hyphens
  properties: {
    context_length: number;
    max_output_tokens: number;
    // Declares which `reasoning_effort` values agents may set. Without it,
    // TrueForge rejects any agent that sets reasoning_effort (HTTP 422).
    reasoning_efforts?: ReasoningEffort[];
  };
};

type CustomProviderManifest = {
  type: "custom"; // a string literal type: only the exact value "custom" is allowed
  name: string;
  base_url: string;
  auth: { api_key: string };
  models: CustomModel[];
};

// 131k context (not the models' 1M) keeps turns cheap and makes compaction
// observable around 105k tokens. 16k output leaves room for reasoning tokens.
const limits = { context_length: 131_072, max_output_tokens: 16_384 };

const models: CustomModel[] = [
  // Main model: SOTA. 131k context still applies, so compaction stays observable
  // and a single turn can't silently cost dollars.
  {
    model_id: "anthropic/claude-opus-5.5",
    name: "opus-5-5",
    properties: { ...limits, reasoning_efforts: ["low", "medium", "high", "max"] },
  },
  // Cheaper alternatives, for work that doesn't need SOTA (mechanics Experiments, smoke tests).
  // GLM-5.3-Flash always reasons and defaults to max effort; declaring the
  // levels lets agents turn it down.
  {
    model_id: "z-ai/glm-5.3-flash",
    name: "glm-5-3-flash",
    properties: { ...limits, reasoning_efforts: ["low", "medium", "high", "max"] },
  },
  { model_id: "deepseek/deepseek-v4-flash-0731", name: "deepseek-v4-flash", properties: limits },
  // OpenRouter's Auto Router picks a model per request. TrueForge drops the
  // `plugins` body field, so its allowed models and cost tier must be set on the
  // OpenRouter account (Settings > Routing), not here.
  { model_id: "openrouter/auto", name: "openrouter-auto", properties: limits },
];

// Registers the provider on the TrueForge at `origin` and returns the exit code. The command
// below always passes the real one; a test passes a stand-in's.
export async function applyProvider(apiKey: string | undefined, origin: string): Promise<number> {
  if (!apiKey) {
    console.error("OPENROUTER_API_KEY is not set. Is it in the repo-root .env?");
    return 1;
  }

  const manifest: CustomProviderManifest = {
    type: "custom",
    name: "openrouter",
    base_url: "https://openrouter.ai/api/v1",
    auth: { api_key: apiKey }, // after the check above, TypeScript narrows apiKey to string
    models,
  };

  let res: Response;
  try {
    // PUT is the upsert-by-name endpoint, so running this twice is safe.
    res = await fetch(`${origin}/api/v1/settings/model-providers`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifest }),
      // Bun's fetch obeys HTTP_PROXY even for 127.0.0.1, and a 307 or 308 repeats the body
      // at the new address. Either would hand the key to someone else.
      proxy: false,
      redirect: "error",
    });
  } catch (error) {
    console.error(`No answer from TrueForge, or a redirect: ${errorText(error)}`);
    return 1;
  }

  // The response should show the key redacted. Fail loudly if it ever doesn't, on an
  // error response too, since that's the one printed below.
  const text = await res.text();
  if (text.includes(apiKey)) {
    console.error("Unexpected: the response echoed the raw key. Not printing it.");
    return 1;
  }

  if (!res.ok) {
    console.error(`TrueForge rejected the provider: HTTP ${res.status}`);
    // \p{Cc} matches control characters (line breaks, terminal escapes), so the response can't fake log lines.
    console.error(text.replace(/\p{Cc}/gu, " "));
    return 1;
  }

  console.log(`Provider "openrouter" saved with models: ${models.map((m) => m.name).join(", ")}`);
  return 0;
}

// `import.meta.main` is true only when this file is run directly, not imported by its test.
// Bun exposes environment variables on Bun.env (typed as string | undefined).
if (import.meta.main) process.exit(await applyProvider(Bun.env.OPENROUTER_API_KEY, TRUEFORGE_URL));
