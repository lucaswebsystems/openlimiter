import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

test("native commands match the calls in the window and edge pages", () => {
  const src = new URL("../src-tauri/src/", import.meta.url);
  const registered = new Set();
  const external = new Set();
  for (const file of readdirSync(src).filter(name => name.endsWith(".rs"))) {
    const source = readFileSync(new URL(file, src), "utf8").split(/#\[cfg\(test\)\]\s+mod tests/u)[0];
    for (const [, crate] of source.matchAll(/\.plugin\(tauri_plugin_(\w+)::/gu)) {
      external.add(crate.replaceAll("_", "-"));
    }
    const plugin = source.match(/tauri::plugin::Builder::new\("(\w+)"\)/u)?.[1];
    for (const [, body] of source.matchAll(/tauri::generate_handler!\[([^\]]+)\]/gu)) {
      for (const command of body.split(",").map(name => name.trim()).filter(Boolean)) {
        const name = command.split("::").at(-1);
        registered.add(plugin ? `plugin:${plugin}|${name}` : name);
      }
    }
  }
  const calls = new Set(["api_spend_set_budget"]);
  const ui = new URL("./", import.meta.url);
  for (const file of readdirSync(ui).filter(name => name.endsWith(".js"))) {
    const page = readFileSync(new URL(file, ui), "utf8");
    const prefix = page.match(/invoke\(`(plugin:\w+\|)\$\{command\}/u)?.[1] ?? "";
    for (const [, name] of page.matchAll(/\b(?:call(?:Once)?|invoke)\(\s*["']((?:plugin:[\w-]+\|)?\w+)["']/gu)) {
      const command = prefix + name;
      const plugin = command.match(/^plugin:([\w-]+)\|/u)?.[1];
      if (!external.has(plugin)) calls.add(command);
    }
  }
  assert.deepEqual(registered, calls);
});
