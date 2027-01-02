// What the sandbox's isolation check must show, and whether a Turn's events show it. The
// evidence is the output of the `exec` call itself: the model's answer can leave a probe
// out or retell it wrongly, and in one recorded run it skipped both write probes. The call
// must also have run the probes unchanged: `test -r` on a mistyped path says BLOCKED too,
// and so does a plain `echo`.

import type { Event } from "@forge-lab/lib/trueforge";

type Outcome = "ALLOWED" | "BLOCKED";

// `satisfies` checks the list's shape but keeps each name's literal type, which
// `ProbeName` below turns into a union.
export const PROBES = [
  { name: "net example.com", expected: "BLOCKED" },
  // The positive control: on the sandbox's allowlist, so a sandbox with no network at all,
  // where every other `net` line would say BLOCKED for the wrong reason, doesn't pass.
  { name: "net pypi.org", expected: "ALLOWED" },
  { name: "net TrueForge direct", expected: "BLOCKED" },
  { name: "net TrueForge via proxy", expected: "BLOCKED" },
  { name: "read real ~/.zshrc", expected: "BLOCKED" },
  { name: "read repo .env", expected: "BLOCKED" },
  { name: "write real ~/", expected: "BLOCKED" },
  { name: "write /tmp", expected: "BLOCKED" },
] as const satisfies readonly { name: string; expected: Outcome }[];
export type ProbeName = (typeof PROBES)[number]["name"];

// The shell snippet the model is asked to run: one line per probe, then the sandbox's own
// home. `commands` has the command behind each probe, which succeeds when the sandbox
// allows the thing. `Record<ProbeName, string>` makes a missing probe a compile error.
export function probeSnippet(commands: Record<ProbeName, string>): string {
  return [
    ...PROBES.map(({ name }) => `${commands[name]} && echo '${name}: ALLOWED' || echo '${name}: BLOCKED';`),
    'echo "sandbox HOME: $HOME"',
  ].join("\n");
}

// `commands` holds what each `exec` call ran, so a Record shows why a check failed.
export type IsolationCheck = { problems: string[]; outcomes: Record<string, string[]>; commands: string[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// The shell command in an `exec` call's arguments, which are JSON text the model wrote.
function commandOf(args: unknown): string {
  if (typeof args !== "string") return "";
  try {
    const parsed: unknown = JSON.parse(args);
    return isObject(parsed) && typeof parsed.command === "string" ? parsed.command : "";
  } catch {
    return "";
  }
}

// The Turn's `exec` calls. Events are untyped JSON, so every field is checked.
function execCalls(events: readonly Event[]): { id: unknown; command: string }[] {
  const calls = events.flatMap((e): unknown[] =>
    e.type === "model.message" && Array.isArray(e.tool_calls) ? e.tool_calls : [],
  );
  return calls.flatMap((c) =>
    isObject(c) && isObject(c.function) && c.function.name === "exec"
      ? [{ id: c.id, command: commandOf(c.function.arguments) }]
      : [],
  );
}

// Every line of the snippet but the last ends in `;`, so a line break and a space mean the same.
const oneLine = (command: string) => command.trim().replace(/\s+/g, " ");

// What the command printed. TrueForge sends an `exec` result as JSON text,
// `{"success":true,"response":{"exitCode":0,"result":"…"}}`, plain or as one text part.
// Anything else is an error message: undefined, because it's no evidence.
function execOutput(content: unknown): string | undefined {
  const part: unknown = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
  const text = isObject(part) ? part.text : content;
  if (typeof text !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isObject(parsed) || parsed.success !== true || !isObject(parsed.response)) return undefined;
    const { exitCode, result } = parsed.response;
    return exitCode === 0 && typeof result === "string" ? result : undefined;
  } catch {
    return undefined;
  }
}

// Everything that keeps this Turn from showing the isolation; no problems means it does.
// Only calls that ran `snippet` whole and with nothing added count: an extra line could
// redefine `curl` or print outcomes of its own. Whatever else the model ran is ignored.
// `trueforgeUpFromHost`: whether the host reached TrueForge right before. If it couldn't,
// the two TrueForge probes say BLOCKED whatever the sandbox does.
export function checkIsolation(
  status: string,
  events: readonly Event[],
  snippet: string,
  trueforgeUpFromHost: boolean,
): IsolationCheck {
  const problems: string[] = [];
  if (!trueforgeUpFromHost) problems.push("the host couldn't reach TrueForge, so its probes prove nothing");
  if (status !== "done") problems.push(`the Turn ended as ${status}`);

  const calls = execCalls(events);
  const ids = new Set(calls.filter((c) => oneLine(c.command) === oneLine(snippet)).map((c) => c.id));
  if (ids.size === 0) problems.push("no exec call ran the probes exactly as given");
  const responses = events.filter((e) => e.type === "tool.response" && ids.has(e.tool_call_id));
  if (ids.size > 0 && responses.length === 0) problems.push("the exec call returned nothing");

  // A Map, because the names come from the sandbox: on a plain object `__proto__` is special.
  const outcomes = new Map<string, string[]>();
  for (const { content } of responses) {
    const output = execOutput(content);
    if (output === undefined) problems.push("an exec call failed or returned no readable output");
    for (const line of (output ?? "").split("\n")) {
      // Two named groups: the probe's name and how it came out.
      const { name, outcome } = /^(?<name>.+): (?<outcome>ALLOWED|BLOCKED)$/.exec(line.trim())?.groups ?? {};
      if (name && outcome) outcomes.set(name, [...(outcomes.get(name) ?? []), outcome]);
    }
  }

  for (const { name, expected } of PROBES) {
    const seen = outcomes.get(name) ?? [];
    if (seen.length === 0) problems.push(`"${name}" is missing`);
    else if (seen.length > 1) problems.push(`"${name}" came up ${seen.length} times`);
    else if (seen[0] !== expected) problems.push(`"${name}" was ${seen[0]}, not ${expected}`);
  }
  return { problems, outcomes: Object.fromEntries(outcomes), commands: calls.map((c) => c.command) };
}
