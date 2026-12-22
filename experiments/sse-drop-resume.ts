// Experiment 10, sse-drop-resume (#12, #117): drop a Turn's SSE stream after
// its first model call, then pick it up again with `/subscribe` and
// `after_sequence_number`, and probe the edges of that buffer: the
// `Last-Event-ID` header, a cursor at the end, and how long a finished Turn
// stays resumable. The expectations, written before the first run, are in
// sse-drop-resume.expected.md. It takes about 5 minutes, most of it waiting
// out the buffer.
//
// It runs on TrueForge 0.184 only. Later versions number no events: the create
// stream sends no SSE id, and `/subscribe` answers 400 to `after_sequence_number`
// and takes `after_event_id` instead (`trueforge/src/apis/turns.ts:2396-2404@a1c61cd`).
// A version for those needs its own expectations, written before its first run.
//
//   bun run --filter @forge-lab/experiments sse-drop-resume -- --model glm-5-3-flash

import { readPin } from "@forge-lab/lib/snapshot";
import { allEvents, api, type Turn } from "@forge-lab/lib/trueforge";
import { runExperiment, type Verdict } from "./lib/experiment";
import { type SseEvent, type SseResponse, sseRequest, typeOf } from "./lib/stream";

const MESSAGE =
  "Make exactly three search_text calls, one after another, waiting for each result before the next: `class TurnHandle`, `class SessionHandle`, `class AgentThread`. Then answer with three lines, one per class, naming the file it's declared in.";
// How long R6 waits on a cursor at the end, and how long after `turn.done` R7 tries again.
const PARKED_MS = 10_000;
const EXPIRED_AFTER_MS = 245_000;

type Probe = Pick<SseResponse, "status" | "end" | "body"> & { events: SseEvent[] };
type Observed = {
  turnId: string;
  dropped: Probe; // POST /turns, read up to the first model.message
  k: number;
  atDrop: string; // the Turn's status right after the drop
  r1: Probe;
  r2: Probe;
  r3: Probe;
  r4: Probe;
  r5: Probe;
  r6: Probe;
  r7: Probe & { msAfterDone: number };
  final: Turn["state"];
  persistedTypes: string[];
};

await runExperiment<Observed>({
  name: "sse-drop-resume",
  dir: import.meta.dir,
  async drive(ctx) {
    const { version } = readPin();
    if (!version.startsWith("0.184."))
      throw new Error(`sse-drop-resume resumes by sequence number, which TrueForge ${version} doesn't have`);
    const id = await ctx.openSession();
    const subscribe = (turnId: string, query = "", headers?: Record<string, string>, timeoutMs?: number) =>
      sseRequest("GET", `/sessions/${id}/turns/${turnId}/subscribe${query}`, {
        ...(headers ? { headers } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
      });

    const dropped = await sseRequest("POST", `/sessions/${id}/turns`, {
      body: { input: [{ type: "user.message", content: MESSAGE }], stream: true },
      stopAfter: (e) => typeOf(e) === "model.message",
    });
    const created = dropped.events.find((e) => typeOf(e) === "turn.created")?.data;
    const turnId =
      typeof created === "object" && created !== null && "turn_id" in created ? String(created.turn_id) : "";
    if (!turnId) throw new Error(`no turn.created on the dropped stream (HTTP ${dropped.status})`);
    const getTurn = async () => (await api<Turn>("GET", `/sessions/${id}/turns/${turnId}`)).data;
    const atDrop = (await getTurn()).state.status;
    const k = dropped.events.at(-1)?.seq ?? 0;

    const r1 = await subscribe(turnId, `?after_sequence_number=${k}`);
    // R1 closes right after `turn.done`, so this is when the buffer's 300 s began.
    const doneAt = Date.now();
    const r2 = await subscribe(turnId);
    const r3 = await subscribe(turnId, "?after_sequence_number=1", { "last-event-id": String(k) });
    const r4 = await subscribe(turnId, "", { "last-event-id": "abc" });
    const r5 = await subscribe("turn_missing_sse_drop_resume");
    const n = r2.events.at(-1)?.seq ?? 0;
    const r6 = await subscribe(turnId, `?after_sequence_number=${n}`, undefined, PARKED_MS);

    const final = (await getTurn()).state;
    const wait = doneAt + EXPIRED_AFTER_MS - Date.now();
    console.log(`waiting ${Math.max(0, Math.round(wait / 1000))} s for the finished Turn's buffer to near its end`);
    if (wait > 0) await Bun.sleep(wait);
    const r7 = { ...(await subscribe(turnId, "", undefined, PARKED_MS)), msAfterDone: Date.now() - doneAt };

    const persistedTypes = (await allEvents(id, turnId)).map((e) => e.type);
    return { turnId, dropped, k, atDrop, r1, r2, r3, r4, r5, r6, r7, final, persistedTypes };
  },
  checks: {
    E1: ({ atDrop, final, dropped, persistedTypes }) => {
      const seen = dropped.events.filter((e) => typeOf(e) === "model.message").length;
      const persisted = persistedTypes.filter((t) => t === "model.message").length;
      return verdict(atDrop === "running" && final.status === "done" && persisted > seen, {
        atDrop,
        final: final.status,
        modelMessagesSeen: seen,
        modelMessagesPersisted: persisted,
      });
    },
    E2: ({ r1, k }) => {
      const seqs = r1.events.map((e) => e.seq);
      const last = r1.events.at(-1);
      const ok =
        seqs[0] === k + 1 && isDense(seqs) && last !== undefined && typeOf(last) === "turn.done" && r1.end === "closed";
      return verdict(ok, {
        k,
        first: seqs[0],
        last: seqs.at(-1),
        count: seqs.length,
        end: r1.end,
        dense: isDense(seqs),
      });
    },
    E3: ({ dropped, r1, r2 }) => {
      const joined = [...dropped.events, ...r1.events];
      const differing = r2.events.filter(
        (e, i) => joined[i]?.seq !== e.seq || JSON.stringify(joined[i]?.data) !== JSON.stringify(e.data),
      );
      return verdict(joined.length === r2.events.length && differing.length === 0, {
        joined: joined.length,
        replay: r2.events.length,
        differing: differing.map((e) => e.seq).slice(0, 10),
      });
    },
    E4: ({ r1, r2 }) => {
      const first = r2.events[0];
      const n = r2.events.at(-1)?.seq;
      const ok = first?.seq === 1 && typeOf(first) === "turn.created" && n === r1.events.at(-1)?.seq;
      return verdict(ok, { first: first && [first.seq, typeOf(first)], n, r1Last: r1.events.at(-1)?.seq });
    },
    E5: ({ r3, k }) => verdict(r3.events[0]?.seq === k + 1, { k, first: r3.events[0]?.seq, status: r3.status }),
    E6: ({ r4, r5 }) =>
      verdict(r4.status === 400 && r5.status === 404, {
        r4: { status: r4.status, body: r4.body },
        r5: { status: r5.status, body: r5.body },
      }),
    E7: ({ r2, persistedTypes }) => {
      const deltas = r2.events.filter((e) => typeOf(e) === "model.message.delta").length;
      const persistedDeltas = persistedTypes.filter((t) => t === "model.message.delta").length;
      return verdict(deltas > 0 && persistedDeltas === 0 && r2.events.length > persistedTypes.length, {
        streamed: r2.events.length,
        streamedDeltas: deltas,
        persisted: persistedTypes.length,
        persistedDeltas,
      });
    },
    E8: ({ r6 }) => verdict(r6.status === 200 && r6.end === "timeout" && r6.events.length === 0, r6),
    E9: ({ r7 }) => verdict(r7.status === 412, { status: r7.status, body: r7.body, msAfterDone: r7.msAfterDone }),
  },
});

// Each sequence number one more than the last.
function isDense(seqs: (number | null)[]): boolean {
  return seqs.every((s, i) => i === 0 || s === (seqs[i - 1] ?? 0) + 1);
}

function verdict(ok: boolean, observed: unknown): Verdict {
  return { verdict: ok ? "met" : "not met", observed };
}
