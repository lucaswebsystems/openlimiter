import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function hashes(directory) {
  const entries = readdirSync(directory, { withFileTypes: true });
  if (!entries.length) throw new Error("Empty release artifact");
  return Object.fromEntries(entries.map(entry => {
    if (!entry.isFile() || !/^[a-z0-9][a-z0-9_.+-]*$/iu.test(entry.name)) {
      throw new Error(`Unexpected release file: ${entry.name}`);
    }
    const bytes = readFileSync(join(directory, entry.name));
    return [entry.name, createHash("sha256").update(bytes).digest("hex")];
  }));
}

// The expected digests come from job outputs, never from the downloaded files.
export function verifyHashes(directory, outputs) {
  const expected = new Map();
  for (const output of outputs) {
    if (!Object.keys(output).length) throw new Error("Empty release hash output");
    for (const [name, hash] of Object.entries(output)) {
      if (expected.has(name)) throw new Error(`Duplicate release file: ${name}`);
      expected.set(name, hash);
    }
  }
  for (const [name, hash] of Object.entries(hashes(directory))) {
    if (!expected.has(name)) throw new Error(`Unexpected release file: ${name}`);
    if (expected.get(name) !== hash) throw new Error(`SHA256 mismatch for ${name}`);
    expected.delete(name);
  }
  if (expected.size) throw new Error(`Missing release files: ${[...expected.keys()].join(", ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , directory, ...outputs] = process.argv;
  if (outputs.length) verifyHashes(directory, outputs.map(value => JSON.parse(value)));
  else console.log(JSON.stringify(hashes(directory)));
}
