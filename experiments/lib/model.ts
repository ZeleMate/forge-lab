// Which model a run is on, and the spec it runs: the registered Cartographer
// moved onto that model. The red-team scripts start from these too.

import { readPin } from "@forge-lab/lib/snapshot";
import { findAgent, onModel, onSmokeModel, serverVersion, type WireSpec } from "@forge-lab/lib/trueforge";

// The two models the map names for Experiments: GLM for mechanics, Opus where
// the expectation is about Cartographer's real model.
export const EXPERIMENT_MODELS = ["glm-5-3-flash", "opus-5-5"] as const;
export type ExperimentModel = (typeof EXPERIMENT_MODELS)[number];

export function parseModel(argv: string[]): ExperimentModel {
  const i = argv.indexOf("--model");
  const value = i === -1 ? "glm-5-3-flash" : argv[i + 1];
  // A type guard: after this `find`, TypeScript knows `found` is one of the listed models.
  const found = EXPERIMENT_MODELS.find((m) => m === value);
  if (!found) fail(`--model must be one of ${EXPERIMENT_MODELS.join(", ")}, not ${value}`);
  return found;
}

// `never` as the return type tells TypeScript the code after a call is unreachable.
function fail(message: string): never {
  console.error(`experiment: ${message}`);
  process.exit(1);
}

// Checks the running server against the snapshot pin, then returns the
// registered Cartographer moved onto `model`.
export async function loadExperimentSpec(model: ExperimentModel) {
  const pin = readPin();
  const version = await serverVersion();
  if (version !== pin.version) fail(`TrueForge is ${version}, the snapshot pins ${pin.version}; start \`bun run dev\``);
  const agent = await findAgent("cartographer");
  if (!agent) fail("no cartographer Agent; `bun run dev` applies it");

  // The model is set explicitly, so a run is on the model its folder names even
  // if the registered Agent has been moved to another one.
  const spec: WireSpec =
    model === "opus-5-5" ? onModel(agent.manifest, "openrouter/opus-5-5") : onSmokeModel(agent.manifest);
  return { pin, version, spec };
}
