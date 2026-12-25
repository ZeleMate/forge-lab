// Who may talk to a server on this machine. Binding to 127.0.0.1 keeps the network
// out, but not the browser: any web page can send requests to a local port, and with
// DNS rebinding (its own host name pointed at 127.0.0.1) it can read the answers too.
// Both show in headers a page can't forge: `Host` is the name the browser was given,
// and `Origin` is the page that sends a write or a cross-origin read.
//
// TrueForge's guard (harness/scripts/trueforge-guard.ts) runs on Node, which doesn't
// guess file extensions, so the import below spells out `.ts`.

import { HOST } from "./ports.ts";

const NAMES = [HOST, "localhost"];

export type RequestSource = { host: string | null | undefined; origin: string | null | undefined };

// Why a request to the server on `port` is refused, or undefined when it's fine.
// `pagePorts`: the local ports whose pages may call it. Empty means no page may,
// for a server only scripts talk to: they send no `Origin`.
export function foreignRequest(
  from: RequestSource,
  port: number,
  pagePorts: readonly number[] = [],
): string | undefined {
  if (!NAMES.some((name) => from.host?.toLowerCase() === `${name}:${port}`)) return "Host is not this server";
  // No `Origin`: a script, or a page's plain same-origin read.
  if (from.origin === null || from.origin === undefined) return undefined;
  // An exact match, so "null" (a sandboxed frame) and `https:` are refused as well.
  const allowed = pagePorts.flatMap((p) => NAMES.map((name) => `http://${name}:${p}`));
  return allowed.includes(from.origin) ? undefined : "Origin is not allowed";
}
