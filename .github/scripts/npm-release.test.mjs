import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const workflow = readFileSync(new URL("../workflows/npm-release.yml", import.meta.url), "utf8");
const plan = workflow.split("Plan remaining package publications")[1].split("node <<'NODE'")[1].split(/\r?\n +NODE/u)[0];
const integrity = bytes => "sha512-" + createHash("sha512").update(bytes).digest("base64");

test("a release retry skips only archives with matching registry integrity", () => {
  const version = "2.1.14";
  const names = ["@openlimiter/core", "@openlimiter/connectors", "@openlimiter/adapters", "openlimiter"];
  const archive = name => name.replace("@openlimiter/", "openlimiter-") + "-" + version + ".tgz";
  const output = [];
  const registry = new Map(names.map(name => [name + "@" + version, integrity(archive(name))]));
  const modules = {
    "node:fs": {
      readFileSync: file => {
        const name = names.find(name => file === join("temp", "openlimiter-packages", archive(name)));
        assert.ok(name);
        return archive(name);
      },
      appendFileSync: (_, line) => output.push(line.trim()),
    },
    "node:path": { join },
    "node:crypto": { createHash },
    "node:child_process": { execFileSync: (_, [action, spec, field]) => {
      if (action === "--version") return "11.5.1";
      if (field === "versions") return JSON.stringify([version]);
      assert.equal(field, "dist.integrity");
      return JSON.stringify(registry.get(spec)) ?? "";
    } },
    [join("npm/node_modules/semver")]: { valid: Boolean, lt: () => false, gt: () => false },
  };
  const run = () => runInNewContext(plan, {
    process: { versions: process.versions, env: { NPM_GLOBAL_ROOT: "", EXPECTED_VERSION: version, RUNNER_TEMP: "temp" } },
    require: id => modules[id],
  });
  run();
  assert.deepEqual(output, ["core=false", "connectors=false", "adapters=false", "cli=false"]);
  for (const name of names) {
    const key = name + "@" + version;
    registry.set(key, integrity("other contents"));
    assert.throws(run, /integrity mismatch/iu);
    registry.delete(key);
    assert.throws(run, /integrity mismatch/iu);
    registry.set(key, integrity(archive(name)));
  }
});
