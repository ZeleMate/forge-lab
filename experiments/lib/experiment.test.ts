import { describe, expect, test } from "bun:test";
import { lastRun, type TurnRun, wholeTurn } from "./turn-run";
import { checkRecord, matchChecks, na, notCheckedOn, rescoreRecord, verdict } from "./verdict";

describe("wholeTurn and lastRun", () => {
  const segment = (turnId: string, ids: string[], status: string): TurnRun => ({
    turnId,
    previousTurnId: undefined,
    state: { status },
    wallMs: 0,
    streamed: [],
    persisted: ids.map((id) => ({ type: "x", id })),
  });

  test("joins the segments of the last Turn: its latest state and all their events", () => {
    const runs = [segment("t0", ["a"], "done"), segment("t1", ["b"], "paused"), segment("t1", ["c"], "done")];
    const whole = wholeTurn(runs);
    expect(whole.state.status).toBe("done");
    expect(whole.persisted.map((e) => e.id)).toEqual(["b", "c"]);
  });

  test("throws when given no runs", () => {
    expect(() => wholeTurn([])).toThrow("at least one TurnRun");
  });

  test("lastRun is the segment a message ended on, also when there is only one", () => {
    const [paused, resumed] = [segment("t1", ["a"], "paused"), segment("t1", ["b"], "done")];
    expect(lastRun([paused, resumed])).toBe(resumed);
    expect(lastRun([paused])).toBe(paused);
  });
});

describe("verdict helpers", () => {
  test("verdict, na and notCheckedOn build the expected shapes", () => {
    expect(verdict(true, 1)).toEqual({ verdict: "met", observed: 1 });
    expect(verdict(false, 0)).toEqual({ verdict: "not met", observed: 0 });
    expect(na("skipped")).toEqual({ verdict: "n/a", observed: "skipped" });
    expect(notCheckedOn("glm-5-3-flash")).toEqual({ verdict: "n/a", observed: "not checked on glm-5-3-flash" });
  });

  test("matchChecks throws on missing or extra checks", () => {
    const ok = { E1: () => verdict(true, null) };
    expect(() => matchChecks(["E1"], ok)).not.toThrow();
    expect(() => matchChecks(["E1", "E2"], ok)).toThrow(/missing E2/);
    expect(() => matchChecks([], ok)).toThrow(/extra E1/);
  });

  test("checkRecord passes when verdicts match and throws when any verdict changed", () => {
    const saved = {
      model: "openrouter/glm-5-3-flash",
      verdicts: { E1: { verdict: "met", observed: 2 } },
      observed: { n: 2 },
    };
    const checks = { E1: (o: { n: number }) => verdict(o.n > 1, o.n) };
    expect(() => checkRecord(saved, ["E1"], checks, "glm-5-3-flash")).not.toThrow();
    expect(() => checkRecord({ ...saved, observed: { n: 0 } }, ["E1"], checks, "glm-5-3-flash")).toThrow(
      /E1 is not met, the Record says met/,
    );
  });
});

describe("rescoreRecord", () => {
  const record = {
    experiment: "x",
    model: "openrouter/glm-5-3-flash",
    startedAt: "2026-12-03T00:00:00.000Z",
    verdicts: { E1: { verdict: "not met", observed: 1 } },
    observed: { n: 2 },
  };
  const checks = {
    E1: (o: { n: number }) => ({ verdict: o.n > 1 ? ("met" as const) : ("not met" as const), observed: o.n }),
  };

  test("recomputes the verdicts from the Record's own observation and keeps the rest", () => {
    const out = rescoreRecord(record, ["E1"], checks, "glm-5-3-flash", new Date("2026-12-04T00:00:00.000Z"));
    expect(out.verdicts).toEqual({ E1: { verdict: "met", observed: 2 } });
    expect(out).toMatchObject({ experiment: "x", startedAt: "2026-12-03T00:00:00.000Z", observed: { n: 2 } });
    expect(out.rescoredAt).toBe("2026-12-04T00:00:00.000Z");
  });

  test("keeps the Record's key order, with rescoredAt just before verdicts, and replaces an earlier one", () => {
    const once = rescoreRecord(record, ["E1"], checks, "glm-5-3-flash", new Date("2026-12-04T00:00:00.000Z"));
    const twice = rescoreRecord(once, ["E1"], checks, "glm-5-3-flash", new Date("2026-12-05T00:00:00.000Z"));
    expect(Object.keys(twice)).toEqual(["experiment", "model", "startedAt", "rescoredAt", "verdicts", "observed"]);
    expect(twice.rescoredAt).toBe("2026-12-05T00:00:00.000Z");
  });

  test("refuses a Record for another model or without an observation", () => {
    expect(() => rescoreRecord(record, ["E1"], checks, "opus-5-5", new Date())).toThrow("not opus-5-5");
    expect(() => rescoreRecord({ model: "m" }, ["E1"], checks, "opus-5-5", new Date())).toThrow("no model or observed");
  });
});
