// Redacts Records already written, in place (#43): the user's chat titles and
// the home folder. New Records are redacted as they're written (lib/record.ts);
// this is for files written before that, by hand, or the copy the writer kept
// outside the repo when TrueForge was down. Prints ids, never titles.
//
//   bun redact-chat-titles.ts <file>...
//
// Needs TrueForge running, to read the current titles.

import { rewriteRecord } from "@forge-lab/lib/record";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: bun redact-chat-titles.ts <file>...");
  process.exit(1);
}

let failed = false;
for (const file of files) {
  const { replaced, left, suspect } = await rewriteRecord(file);
  const flagged = [...left, ...suspect];
  console.log(
    `${file}: ${replaced} title(s) redacted${flagged.length ? `, CHECK by hand for ${flagged.join(", ")}` : ""}`,
  );
  if (flagged.length) failed = true;
}
process.exit(failed ? 1 : 0);
