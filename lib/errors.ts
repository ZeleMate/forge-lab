// The text of anything thrown. `catch` gives `unknown`, because JavaScript can throw
// any value, not only Error objects. `instanceof` narrows it, so `.message` type-checks.
// Biome refuses a copy of this elsewhere (biome-plugins/shared-error-text.grit).
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
