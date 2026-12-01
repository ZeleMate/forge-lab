import { expect, test } from "bun:test";
import { experimentRecord } from "./envelope";

const loaded = { pin: { sha: "235518c" }, version: "0.184.2", spec: { model: { name: "openrouter/glm-5-3-flash" } } };
const run = {
  experiment: "turn-anatomy",
  loaded,
  startedAt: new Date("2026-11-28T06:37:39.539Z"),
  durationMs: 4107,
  sessions: ["01s"],
  verdicts: { E1: { verdict: "met" as const, observed: 1 } },
  observed: { turns: [] },
};

test("builds the envelope the committed Records have, in their key order", () => {
  // Read back as written: a reorder would show as a diff in every committed Record.
  const record = JSON.parse(JSON.stringify(experimentRecord({ ...run, approvals: [] })));
  expect(Object.keys(record)).toEqual([
    "experiment",
    "model",
    "trueforge",
    "snapshot",
    "startedAt",
    "durationMs",
    "sessions",
    "approvals",
    "verdicts",
    "observed",
  ]);
  expect(record).toMatchObject({
    model: "openrouter/glm-5-3-flash",
    trueforge: "0.184.2",
    snapshot: "235518c",
    startedAt: "2026-11-28T06:37:39.539Z",
  });
});

test("an optional field left out isn't written, and promptfoo's version sits after the snapshot", () => {
  const json = JSON.parse(JSON.stringify(experimentRecord({ ...run, promptfoo: "0.126.0" })));
  expect(Object.keys(json)).toEqual([
    "experiment",
    "model",
    "trueforge",
    "snapshot",
    "promptfoo",
    "startedAt",
    "durationMs",
    "sessions",
    "verdicts",
    "observed",
  ]);
});

test("questions, when a run had any, sit right after the Approvals", () => {
  const json = JSON.parse(JSON.stringify(experimentRecord({ ...run, approvals: [], questions: [{ reply: null }] })));
  expect(Object.keys(json).slice(6, 9)).toEqual(["sessions", "approvals", "questions"]);
});
