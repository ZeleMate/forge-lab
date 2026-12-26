# forge-lab

A personal learning project: build an agent on the TrueForge harness to learn, in depth, how TrueForge works inside and the TypeScript it's written in.

## Language

**Harness**:
The runtime around a model that turns it into a long-running agent: plans turns, routes tools, manages context, enforces approvals, persists sessions.
_Avoid_: framework, platform

**Cartographer**:
The Agent this repo builds. It explains how TrueForge works by mapping two territories: TrueForge's source code at the running version, and its own live Sessions.
_Avoid_: assistant, explainer bot

**Territory**:
One of the two bodies Cartographer answers from: the Source Snapshot, or TrueForge's own Sessions. Work with no anchor in a Territory is out of Cartographer's scope.
_Avoid_: domain, area

**Agent**:
A saved, named configuration on the harness: model, instructions, tools, skills and sandbox it may use.
_Avoid_: bot, assistant

**Session**:
One conversation with an Agent, made of Turns, that persists across reconnects.
_Avoid_: chat, thread

**Turn**:
One user message and everything the Agent does in response, up to its final reply. A Turn is **paused** while it waits on the user (an Approval, an answer or an MCP sign-in), and the answer resumes the same Turn. It is **finished** once it can't run again, however it ended: done, cancelled or failed. Before TrueForge 0.185 a Turn waiting on an Approval was finished, and the next Turn carried the decision.

**Approval**:
A human's allow or deny decision on a sensitive tool call. The Turn pauses while it waits, and the decision resumes it. A tool call is **gated** when an Approval was answered for it, whichever way; a write that ran, or was attempted, without one is **ungated**.
_Avoid_: confirmation, permission prompt

**Subagent**:
A child agent the Agent delegates a subtask to, so the subtask's detail stays out of the parent's context.

**Source Snapshot**:
The local copy of TrueForge's source, pinned to the exact commit of the server version that's running, so the code and the live system always describe the same thing.

**Experiment**:
A named, repeatable scenario that deliberately triggers one harness behaviour (e.g. forced compaction, hitting the subagent cap, an SSE drop and resume) and records expected against observed.
_Avoid_: test, demo

**Record**:
What a script committed of one run: an Experiment's expected-against-observed, or a live check's results, kept in a `*-results/` folder. The repo is public, so a Record never names the user's home folder or macOS username or holds the title of a Chat Session.
_Avoid_: results file, output, log

**Experiment Session**:
A Session tagged with `experiment` metadata, created for an Experiment. It's an inline Session carrying its own copy of Cartographer's spec, so an Experiment changes that copy and never the Cartographer Agent. It's the only kind of Session Cartographer's write tools (fork, re-run, cancel) may act on in place; the user's own chat Sessions are never tagged. Forking a chat Session replays its user messages into a new Experiment Session: the context is replayed, never copied. Its tags record its Experiment's name, its depth (how many forks it is from a root: a script's own Experiment Session and the user's chat are both depth 0), its origin (the Session and Turn it was forked from), and, while a fork replays a chat, whether the replay is running, done or failed.

**Chat Session**:
A Session the user holds with Cartographer, as opposed to an Experiment Session. It's never tagged. Its messages are the user's own, so Cartographer reads another one only with the user's Approval; the Session it's running in is already in its context.
_Avoid_: conversation

**Replay**:
An Experiment Session made by forking a Chat Session: it holds that chat's user messages, so it's read and judged as if it were the chat. Its `origin` tag names the chat and Turn it was forked from. A fork of a Replay is a Replay too, since it holds the same messages; a fork of any other Experiment Session is not.

**Harness Notes**:
The user's own deep-dive notes on how TrueForge works inside, written while building on it. Not a comparison with other harnesses.
