// Which of the browser's answers to an Approval the guard turns away. TrueForge's UI
// offers "Approve this tool in this session" and "… for next 10 minutes" besides the
// one-time answer. Either one is a `user.tool_approval_policy` event with an
// `allow_session` policy (the 10 minutes are its `expire_at`). From then on TrueForge runs
// that tool without asking, and lets sandbox code call it if it only reads, so one click
// would open every chat to injected text. The `sessions` tools promise an Approval per
// call, so only the one-time answer (`user.tool_approval`) gets through for them.
//
// Checked against TrueForge 0.190.0: `POST /api/v1/sessions/{id}/turns/{turn_id}/events`
// is the only route that takes the event, and it matches `server_name` and `name` exactly.

// The name the sessions tools are attached under (agents/cartographer.ts).
const GATED_SERVER = "sessions";

// An approval or a tool's answer is small; TrueForge itself would take 30 MB.
export const MAX_EVENTS_BYTES = 1024 * 1024;

// Whether a POST to `target` (the request line's path) may be the events route. It decodes
// the path first, because TrueForge's router takes `/%65vents` for `/events`, and answers
// yes when it can't tell.
export function mayPostEvents(target: string): boolean {
  try {
    return decodeURIComponent(new URL(target, "http://guard").pathname).split("/").includes("events");
  } catch {
    return true; // a path that doesn't parse or decode
  }
}

// `value is Record<…>` is a type guard: where it returns true, TypeScript lets us read keys.
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// A policy for another server's tool is the user's choice. Everything on `sessions` is
// refused, not just the tools gated today: an ungated one never asks, so nobody misses it.
// So is a policy that names no server or a wildcard, in case TrueForge ever widens one.
function opensSessions(policy: unknown): boolean {
  if (!isObject(policy) || typeof policy.server_name !== "string") return true;
  return policy.server_name === GATED_SERVER || policy.server_name.includes("*");
}

export type Refusal = { status: 400 | 403; reason: string };

// Why a body for the events route is refused, or undefined when it's TrueForge's to judge.
// The route takes JSON only, so a body that isn't JSON is no loss, and passing on one we
// can't read could let a policy through.
export function refusedEvents(body: Uint8Array): Refusal | undefined {
  let parsed: unknown;
  try {
    // TextDecoder drops a byte order mark, as the parser behind TrueForge's route does.
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return { status: 400, reason: "the body is not JSON" };
  }
  const events: unknown[] = isObject(parsed) && Array.isArray(parsed.events) ? parsed.events : [];
  for (const event of events) {
    if (!isObject(event) || event.type !== "user.tool_approval_policy") continue;
    const { policies } = event;
    if (!Array.isArray(policies) || policies.some(opensSessions)) {
      return { status: 403, reason: "sessions tools need an Approval for every call; approve this one call instead" };
    }
  }
  return undefined;
}
