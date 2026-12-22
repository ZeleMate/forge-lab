# sse-drop-resume: expected

Experiment 10 of the catalogue ([What should the TrueForge deep-dive notes cover?](https://github.com/ZeleMate/forge-lab/issues/12)). Topic 3, the streaming event protocol: when a client drops a Turn's SSE stream mid-Turn, does the Turn go on, and can the client pick the stream up again from where it left off? [Scaffold experiments/ and run the first Experiment](https://github.com/ZeleMate/forge-lab/issues/82) showed the stream carries the deltas plus an empty `model.message` shell, so a resumed stream should carry the same.

*(2026-12-22: this holds for TrueForge 0.184 only, and the script refuses to start on a later one. On 0.188 the create stream sends no SSE `id`, `/subscribe` answers 400 to `after_sequence_number`, and a resume names an event instead, with `after_event_id` or `from_event_id` (`trueforge/src/apis/turns.ts:2396-2404@a1c61cd`).)*

Written on 2026-12-04, before the first run. Citations are `path:line@sha7` in the Source Snapshot (TrueForge 0.184.2, `235518c`). The `packages/` prefix is left out.

## What the source says

- Every event of a Turn is written to a per-Turn buffer **before** it goes to the client (`trueforge/src/apis/turns.ts:440-458@235518c`, "Dual-write before any client sink"). The buffer numbers events densely from 1, and the SSE `id` is that number (`trueforge/src/runtime/event-subscription/inMemory.ts:38-52@235518c`, `turns.ts:387-392@235518c`).
- A client that drops the `POST /turns` stream only stops the writing: the server logs "continuing drain without writing" and the Turn runs on (`turns.ts:941-955@235518c`).
- `GET /sessions/{id}/turns/{turn_id}/subscribe` replays the buffer from after `after_sequence_number` (exclusive; omitted or 0 means from the start) and closes after `turn.done` (`turns.ts:992-1060@235518c`, `inMemory.ts:132-171@235518c`). A `Last-Event-ID` header wins over the query value, and a malformed one is a 400 (`turns.ts:638-651@235518c`).
- Locally the buffer lives in memory. `turn.created` gives it a TTL of the execution timeout + 300 s, and `turn.done` cuts that to 300 s (`turns.ts:394-406@235518c`, `trueforge/src/config.ts:1202-1211@235518c`). A subscribe is refused with 412 if the buffer is gone **or expires within 60 s** (`trueforge/src/runtime/event-subscription/index.ts:61@235518c`, `inMemory.ts:120-130@235518c`), so a finished Turn can be resumed for about 240 s, not 300.
- A cursor at or past the last event parks the poll until the buffer changes or expires (`inMemory.ts:148-158@235518c`). After `turn.done` nothing more is appended, so such a subscribe should hang with no events.

## Setup

One inline Experiment Session on a copy of the registered Cartographer, on `glm-5-3-flash`. Its Turn is asked for three `search_text` calls one after another, so it lasts several model calls.

1. **Drop**: `POST /turns` with `stream: true`. The script reads events until the first `model.message` (the first call's end), notes its SSE id **k**, and aborts the request. Right after, it reads the Turn's status (**atDrop**).
2. **R1**: `subscribe?after_sequence_number=k`, read until the server closes it.
3. **R2**: `subscribe` with no cursor, once the Turn has ended: the full replay, **N** events.
4. **R3**: `subscribe?after_sequence_number=1` with `Last-Event-ID: k`.
5. **R4**: `subscribe` with `Last-Event-ID: abc`. **R5**: `subscribe` on a Turn id that doesn't exist.
6. **R6**: `subscribe?after_sequence_number=N`, given 10 s.
7. **R7**: `subscribe` again 245 s after the Turn's `turn.done`.

## Expectations

- **E1** Dropping the stream doesn't stop the Turn: it is still `running` at **atDrop**, ends `done`, and its persisted events hold more model messages than the dropped stream had seen.
- **E2** **R1** carries exactly the events after **k**: its first id is k + 1, each id is one more than the last, and its last event is `turn.done`, after which the server closes the stream.
- **E3** The dropped stream's events (1 to k) plus **R1** equal **R2**, event for event: the same ids and the same JSON.
- **E4** **R2** starts at id 1 with `turn.created`, and its last id is **N**.
- **E5** `Last-Event-ID` wins over the query: **R3**'s first id is k + 1, not 2.
- **E6** **R4** is a 400 and **R5** is a 404.
- **E7** The buffer holds what the persisted list doesn't: **R2** has `model.message.delta` events, the Turn's persisted events have none, and N is larger than the persisted count.
- **E8** **R6** is answered 200 and stays open with no event for the 10 s.
- **E9** **R7** is a 412: the buffer can't be resumed 245 s after `turn.done`.

If E1 to E5 are met, `docs/research/agent-loop.md` §10 ("Resume") stands as written. If E8 or E9 is met, §10 and `session-api.md`'s endpoint table need a dated note: a finished Turn is resumable for about 240 s, and a cursor at the end hangs instead of closing.

## Approvals

No Turn should pause: `search_text` needs no Approval.
