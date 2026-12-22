// Reads npm's provenance attestation for one TrueForge version (#32): which git
// commit the published tarball was built from. Apart from snapshot.ts, so the
// refusals can be tested without the network. Everything here is untrusted
// input: a field that isn't what we expect throws, and nothing is pinned.

import { isSha, PACKAGE } from "@forge-lab/lib/snapshot";

const GITHUB_REPO = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/;
const SLSA_V1 = "https://slsa.dev/provenance/v1";

// The registry's answer, with only the parts we read.
type Attestations = { attestations?: { predicateType: string; bundle: { dsseEnvelope: { payload: string } } }[] };

// Only the parts of an in-toto statement (the decoded DSSE payload) we read.
type Statement = {
  subject?: { name: string; digest: { sha512?: string } }[];
  predicate?: {
    buildDefinition?: {
      externalParameters?: { workflow?: { repository?: string } };
      resolvedDependencies?: { uri?: string; digest?: { gitCommit?: string } }[];
    };
  };
};

export type AttestedBuild = { sha: string; repo: string; subjectDigest: string };

// `locked` is bun.lock's sha512 for the same version, in hex. The attestation's
// signature is not checked (#32: no Sigstore); that digest matching is what ties
// the commit to the tarball we run.
export function attestedBuild(body: unknown, version: string, locked: string): AttestedBuild {
  const slsa = (body as Attestations | null)?.attestations?.find((a) => a.predicateType === SLSA_V1);
  if (!slsa) throw new Error(`${PACKAGE}@${version} has no ${SLSA_V1} attestation`);
  // The payload is base64 JSON.
  const statement = JSON.parse(Buffer.from(slsa.bundle.dsseEnvelope.payload, "base64").toString("utf8")) as Statement;

  const subjectName = `pkg:npm/${encodeURIComponent("@")}${PACKAGE.slice(1)}@${version}`;
  const subjectDigest = statement.subject?.find((s) => s.name === subjectName)?.digest.sha512;
  if (!subjectDigest) throw new Error(`the attestation has no sha512 subject ${subjectName}`);
  if (subjectDigest !== locked) {
    const [attested, lock] = [subjectDigest.slice(0, 16), locked.slice(0, 16)];
    throw new Error(`attested sha512 ${attested}… != bun.lock's ${lock}…; refusing to pin`);
  }

  const build = statement.predicate?.buildDefinition;
  const sha = build?.resolvedDependencies?.[0]?.digest?.gitCommit ?? "";
  const repo = build?.externalParameters?.workflow?.repository ?? "";
  if (!isSha(sha)) throw new Error(`the attestation names no git commit (got "${sha}")`);
  if (!GITHUB_REPO.test(repo)) throw new Error(`the attestation's repository "${repo}" is not a GitHub https URL`);
  return { sha, repo, subjectDigest };
}
