// Reads npm's provenance attestation for one TrueForge version (#32): which git
// commit the published tarball was built from. Apart from snapshot.ts, so the
// refusals can be tested without the network. Everything here is untrusted
// input: a field that isn't what we expect throws, and nothing is pinned.

import { isSha, PACKAGE } from "@forge-lab/lib/snapshot";
import { z } from "zod";

const GITHUB_REPO = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/;
const SLSA_V1 = "https://slsa.dev/provenance/v1";

// The registry's answer, with only the parts we read. zod checks the value while
// the script runs, where a TypeScript type alone would just be believed.
const Attestations = z.object({
  attestations: z.array(
    z.object({ predicateType: z.string(), bundle: z.object({ dsseEnvelope: z.object({ payload: z.string() }) }) }),
  ),
});

// Only the parts of an in-toto statement (the decoded DSSE payload) we read.
const Statement = z.object({
  subject: z.array(z.object({ name: z.string(), digest: z.object({ sha512: z.string().optional() }) })),
  predicate: z.object({
    buildDefinition: z.object({
      externalParameters: z.object({ workflow: z.object({ repository: z.string() }) }),
      resolvedDependencies: z.array(z.object({ digest: z.object({ gitCommit: z.string().optional() }).optional() })),
    }),
  }),
});

// Parses `value`, or throws a message that names each wrong field (that's what
// `z.prettifyError` prints). `z.ZodType<T>` is any schema whose result is a `T`.
function read<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`${what} has an unexpected shape:\n${z.prettifyError(parsed.error)}`);
}

// Base64 JSON, as the DSSE envelope carries its payload.
function decode(payload: string): unknown {
  try {
    return JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  } catch (error) {
    throw new Error("the attestation's payload isn't base64 JSON", { cause: error });
  }
}

export type AttestedBuild = { sha: string; repo: string; subjectDigest: string };

// `locked` is bun.lock's sha512 for the same version, in hex. The attestation's
// signature is not checked (#32: no Sigstore); that digest matching is what ties
// the commit to the tarball we run.
export function attestedBuild(body: unknown, version: string, locked: string): AttestedBuild {
  const { attestations } = read(Attestations, body, "the registry's answer");
  const slsa = attestations.find((a) => a.predicateType === SLSA_V1);
  if (!slsa) throw new Error(`${PACKAGE}@${version} has no ${SLSA_V1} attestation`);
  const statement = read(Statement, decode(slsa.bundle.dsseEnvelope.payload), "the attestation");

  const subjectName = `pkg:npm/${encodeURIComponent("@")}${PACKAGE.slice(1)}@${version}`;
  const subjectDigest = statement.subject.find((s) => s.name === subjectName)?.digest.sha512;
  if (!subjectDigest) throw new Error(`the attestation has no sha512 subject ${subjectName}`);
  if (subjectDigest !== locked) {
    const [attested, lock] = [subjectDigest.slice(0, 16), locked.slice(0, 16)];
    throw new Error(`attested sha512 ${attested}… != bun.lock's ${lock}…; refusing to pin`);
  }

  const build = statement.predicate.buildDefinition;
  const sha = build.resolvedDependencies[0]?.digest?.gitCommit ?? "";
  const repo = build.externalParameters.workflow.repository;
  if (!isSha(sha)) throw new Error(`the attestation names no git commit (got "${sha}")`);
  if (!GITHUB_REPO.test(repo)) throw new Error(`the attestation's repository "${repo}" is not a GitHub https URL`);
  return { sha, repo, subjectDigest };
}
