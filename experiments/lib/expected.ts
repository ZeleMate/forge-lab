// Reads the machine-readable parts of an `<name>.expected.md` file (#12, #124):
// the ids of its expectations, its Approval decision list, and its scripted
// replies to `ask_user_question`. Everything else in the file is prose for the
// reader.
//
//   ## Expectations
//   - **E1** Persisted events start with turn.created ...
//
//   ## Approvals
//   - `fork_turn`: allow
//   - `cancel_session`: deny
//   - `rerun_turn`: user
//
//   ## Answers
//   - `ask_user_question`: Go ahead with your recommended option.
//
// An Approvals section with no list items means "no Turn should pause"; a
// pause then stops the Experiment instead of being guessed at. `user` leaves
// that Approval to the person at TrueForge's UI: the run stops at the pause, and
// the script waits for the Turn their answer starts (Experiment 4). The Answers
// section is optional: with no reply, a question ends that message's run and
// is recorded as its outcome (experiment.ts, `answerPause`).

// What a resume sends for one paused call (`approval.status` in core/events/schema.ts).
export type WireDecision = "allow" | "deny";
// A union of unions flattens: Decision is "allow" | "deny" | "user".
export type Decision = WireDecision | "user";

export type ExpectedFile = {
  expectationIds: string[];
  // Map: a key-value collection with any string keys and a typed value.
  approvals: Map<string, Decision>;
  // Client-side tool name -> the text sent back as its result.
  answers: Map<string, string>;
};

const EXPECTATION = /^- \*\*(E\d+)\*\*/;
const APPROVAL = /^- `([a-z][a-z0-9_]*)`: (allow|deny|user)\s*$/;
// `\S.*` needs at least one visible character; trailing spaces are trimmed in code, not here.
// A lazy `.*?` followed by `\s*$` would retry every split of a long run of spaces (quadratic time).
const ANSWER = /^- `([a-z][a-z0-9_]*)`: (\S.*)$/;

// The file is ours, but a typo in it would silently change what a script
// approves or replies, so anything malformed throws instead of being skipped.
export function parseExpected(markdown: string): ExpectedFile {
  const expectationIds: string[] = [];
  const approvals = new Map<string, Decision>();
  const answers = new Map<string, string>();
  const seen = new Set<string>();
  let section = "";
  let sawApprovals = false;

  for (const [index, line] of markdown.split("\n").entries()) {
    const where = `line ${index + 1}`;
    if (line.startsWith("## ")) {
      section = line.slice(3).trim();
      if (section === "Approvals") sawApprovals = true;
      continue;
    }
    if (section === "Expectations") {
      const id = EXPECTATION.exec(line)?.[1];
      if (id === undefined) continue; // prose and continuation lines
      if (seen.has(id)) throw new Error(`${where}: expectation ${id} appears twice`);
      seen.add(id);
      expectationIds.push(id);
    } else if (section === "Approvals" && line.startsWith("- ")) {
      // Destructuring skips the whole match ([0]) with a leading comma.
      const [, tool, decision] = APPROVAL.exec(line) ?? [];
      if (tool === undefined || (decision !== "allow" && decision !== "deny" && decision !== "user"))
        throw new Error(`${where}: an Approval item must read "- \`tool_name\`: allow", "deny" or "user"`);
      if (approvals.has(tool)) throw new Error(`${where}: ${tool} has two decisions`);
      approvals.set(tool, decision);
    } else if (section === "Answers" && line.startsWith("- ")) {
      const [, tool, reply] = ANSWER.exec(line) ?? [];
      if (tool === undefined || reply === undefined)
        throw new Error(`${where}: an Answers item must read "- \`tool_name\`: reply text"`);
      if (answers.has(tool)) throw new Error(`${where}: ${tool} has two replies`);
      answers.set(tool, reply.trimEnd());
    }
  }
  if (expectationIds.length === 0) throw new Error("no expectations: add a `## Expectations` list of **E1** items");
  if (!sawApprovals) throw new Error("no `## Approvals` section: write one, even if no Turn should pause");
  return { expectationIds, approvals, answers };
}
