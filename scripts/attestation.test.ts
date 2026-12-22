// The check that decides which TrueForge source Cartographer reads: the pin
// must come from the same tarball `bun install` verified, or not at all.
import { describe, expect, test } from "bun:test";
import { PACKAGE } from "@forge-lab/lib/snapshot";
import { attestedBuild } from "./attestation";

const SHA = "a".repeat(40);
const DIGEST = "b".repeat(128);
const REPO = "https://github.com/truefoundry/trueforge";
const SUBJECT = `pkg:npm/%40${PACKAGE.slice(1)}@1.2.3`;

// The registry's answer around one statement; each test changes one part of it.
function answer({
  subject = SUBJECT,
  digest = DIGEST,
  sha = SHA,
  repo = REPO,
  type = "https://slsa.dev/provenance/v1",
}) {
  const statement = {
    subject: [{ name: subject, digest: { sha512: digest } }],
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { repository: repo } },
        resolvedDependencies: [{ digest: { gitCommit: sha } }],
      },
    },
  };
  const payload = Buffer.from(JSON.stringify(statement)).toString("base64");
  return { attestations: [{ predicateType: type, bundle: { dsseEnvelope: { payload } } }] };
}

describe("attestedBuild", () => {
  test("returns the commit when the attested tarball is the one in bun.lock", () => {
    expect(attestedBuild(answer({}), "1.2.3", DIGEST)).toEqual({ sha: SHA, repo: REPO, subjectDigest: DIGEST });
  });

  test("refuses when bun.lock holds another tarball", () => {
    expect(() => attestedBuild(answer({}), "1.2.3", "c".repeat(128))).toThrow("refusing to pin");
  });

  // Each row is [what's wrong, the changed part, the message].
  test.each([
    ["another version's subject", { subject: SUBJECT.replace("1.2.3", "1.2.4") }, "no sha512 subject"],
    ["a branch name instead of a commit", { sha: "main" }, "names no git commit"],
    ["an option in place of a repository", { repo: "--upload-pack=x" }, "not a GitHub https URL"],
    ["another host", { repo: "https://github.com.example.org/a/b" }, "not a GitHub https URL"],
    ["no provenance attestation", { type: "https://example.org/other" }, "has no https://slsa.dev"],
  ])("refuses %s", (_name, change, message) => {
    expect(() => attestedBuild(answer(change), "1.2.3", DIGEST)).toThrow(message);
  });

  test("refuses an answer that isn't the registry's shape", () => {
    expect(() => attestedBuild(null, "1.2.3", DIGEST)).toThrow("has no https://slsa.dev");
    expect(() => attestedBuild({}, "1.2.3", DIGEST)).toThrow("has no https://slsa.dev");
  });
});
