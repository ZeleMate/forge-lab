import { describe, expect, test } from "bun:test";
import { execOutput, threeLengths } from "./code-mode-chain";

describe("execOutput", () => {
  test("unwraps the command's output from TrueForge's exec JSON", () => {
    const content = JSON.stringify({ success: true, response: { exitCode: 0, result: "17998\n17970\n18017\n" } });
    expect(execOutput(content)).toBe("17998\n17970\n18017\n");
  });

  test("returns other text as it came", () => {
    expect(execOutput("Content too big (30001 characters; ...")).toBe("Content too big (30001 characters; ...");
    expect(execOutput(JSON.stringify({ success: false, error: "boom" }))).toBe('{"success":false,"error":"boom"}');
  });
});

describe("threeLengths", () => {
  test("reads three lines that end in numbers, labelled or not", () => {
    expect(threeLengths("17998\n17970\n18017\n")).toEqual([17998, 17970, 18017]);
    expect(threeLengths("AgentThread.ts: 16033  \r\nOrchestrator: 16019\t\nTurnHandle.ts: 16038")).toEqual([
      16033, 16019, 16038,
    ]);
  });

  test("rejects any other shape, so stray numbers elsewhere don't count", () => {
    expect(threeLengths("17998\n17970")).toBeUndefined();
    expect(threeLengths("max_chars: 18000\nlimit: 18000\nok\n")).toBeUndefined();
    expect(threeLengths("1\n2\n3\n4")).toBeUndefined();
  });
});
