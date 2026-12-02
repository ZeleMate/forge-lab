import { describe, expect, test } from "bun:test";
import { parseExpected } from "./expected";

const file = (approvals: string) => `# x: expected

## Expectations
- **E1** First thing.
  More prose about it.
- **E2** Second thing.

## Approvals
${approvals}
`;

describe("parseExpected", () => {
  test("reads expectation ids in order and the decision list", () => {
    const parsed = parseExpected(file("- `fork_turn`: allow\n- `cancel_session`: deny"));
    expect(parsed.expectationIds).toEqual(["E1", "E2"]);
    expect([...parsed.approvals]).toEqual([
      ["fork_turn", "allow"],
      ["cancel_session", "deny"],
    ]);
  });

  test("`user` hands an Approval to the person at TrueForge's UI", () => {
    expect([...parseExpected(file("- `fork_turn`: user")).approvals]).toEqual([["fork_turn", "user"]]);
  });

  test("an Approvals section with prose only means no decisions", () => {
    expect(parseExpected(file("None: no Turn should pause.")).approvals.size).toBe(0);
  });

  test("a malformed Approval item throws instead of being skipped", () => {
    expect(() => parseExpected(file("- fork_turn: allow"))).toThrow(/line 9/);
    expect(() => parseExpected(file("- `fork_turn`: maybe"))).toThrow(/"deny" or "user"/);
  });

  test("a tool with two decisions throws", () => {
    expect(() => parseExpected(file("- `fork_turn`: allow\n- `fork_turn`: deny"))).toThrow(/two decisions/);
  });

  test("no Answers section means no scripted replies", () => {
    expect(parseExpected(file("")).answers.size).toBe(0);
  });

  test("reads the scripted replies from the Answers section", () => {
    const parsed = parseExpected(
      `${file("")}\n## Answers\n\nProse first.\n- \`ask_user_question\`: Go ahead with your recommended option.\n`,
    );
    expect([...parsed.answers]).toEqual([["ask_user_question", "Go ahead with your recommended option."]]);
  });

  test("a reply keeps its inner spaces, loses trailing ones, and parses in linear time", () => {
    // 200k spaces before the last word: the old lazy-then-`\s*$` pattern took seconds here.
    const gap = " ".repeat(200_000);
    const parsed = parseExpected(`${file("")}## Answers\n- \`ask_user_question\`: yes${gap}please   \n`);
    expect(parsed.answers.get("ask_user_question")).toBe(`yes${gap}please`);
  }, 500); // bun:test's third argument is a per-test timeout in ms.

  test("a malformed or repeated Answers item throws", () => {
    expect(() => parseExpected(`${file("")}## Answers\n- ask_user_question: yes\n`)).toThrow(/Answers item/);
    expect(() => parseExpected(`${file("")}## Answers\n- \`ask_user_question\`:   \n`)).toThrow(/Answers item/);
    expect(() =>
      parseExpected(`${file("")}## Answers\n- \`ask_user_question\`: yes\n- \`ask_user_question\`: no\n`),
    ).toThrow(/two replies/);
  });

  test("a missing Approvals section or a repeated id throws", () => {
    expect(() => parseExpected("## Expectations\n- **E1** a\n")).toThrow(/Approvals/);
    expect(() => parseExpected("## Expectations\n- **E1** a\n- **E1** b\n## Approvals\n")).toThrow(/twice/);
  });
});
