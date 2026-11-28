// Redacts the user's chat titles from record files already written, in place
// (#43). New records are redacted as they're written (lib/redact.ts); this is
// for files written before that, or by hand. Prints ids, never titles.
//
//   bun redact-chat-titles.ts <file>...
//
// Needs TrueForge running, to read the current titles.

import { chatTitles, redactTitles } from "@forge-lab/lib/redact";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: bun redact-chat-titles.ts <file>...");
  process.exit(1);
}

const titles = await chatTitles();
let failed = false;
for (const file of files) {
  const { text, replaced, left, suspect } = redactTitles(await Bun.file(file).text(), titles);
  await Bun.write(file, text);
  const flagged = [...left, ...suspect];
  console.log(
    `${file}: ${replaced} title(s) redacted${flagged.length ? `, CHECK by hand for ${flagged.join(", ")}` : ""}`,
  );
  if (flagged.length) failed = true;
}
process.exit(failed ? 1 : 0);
