import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeDocument } from "./test-dom.mjs";

export const capability = JSON.parse(readFileSync(new URL("../src-tauri/capabilities/links.json", import.meta.url), "utf8"));
// The capability uses only literals and single stars. As in glob::Pattern,
// matching is case sensitive and a star also matches path separators.
const patterns = capability.permissions.find(({ identifier }) => identifier === "opener:allow-open-url")
  .allow.map(({ url }) => {
    assert.doesNotMatch(url, /[?[]|\*\*/u);
    return new RegExp("^" + url.split("*").map(RegExp.escape).join(".*") + "$", "u");
  });
export const allowed = (url) => patterns.some((pattern) => pattern.test(url));

// backend.js takes its reference to the bridge when it loads.
const core = { invoke() { throw new Error("Missing test window"); } };
globalThis.window = { __TAURI__: { core }, setInterval, clearInterval, setTimeout };
export const settled = () => new Promise((resolve) => setImmediate(resolve));

export function desktop() {
  const doc = globalThis.document = fakeDocument();
  doc.documentElement = doc.createElement("html");
  const desk = { calls: [], opened: [], replies: {
    account_status: () => ({ signedIn: true }),
    pro_status: () => ({ state: "free" }),
    pro_service: () => ({ entitlement: null }),
  } };
  core.invoke = async (command, args) => {
    desk.calls.push([command, args]);
    if (command === "plugin:opener|open_url") {
      if (!capability.windows.includes("main") || !allowed(args.url)) throw new Error("Denied");
      await desk.open?.(args.url);
      desk.opened.push(args.url);
      return;
    }
    if (!desk.replies[command]) throw new Error("Unknown command " + command);
    return desk.replies[command](args);
  };

  // Materialise the controls created by innerHTML, replacing them on every redraw.
  function mount(id, attr) {
    const root = doc.createElement("div");
    root.id = id;
    if (attr) root.setAttribute(attr, "");
    doc.documentElement.append(root);
    let html = "";
    Object.defineProperty(root, "innerHTML", {
      get: () => html,
      set(value) {
        html = value;
        root.replaceChildren();
        for (const [, tag, attributes, text] of html.matchAll(/<(button|p|a|input|select)\b([^>]*)>([^<]*)/gu)) {
          const control = doc.createElement(tag);
          for (const [, name, value] of attributes.matchAll(/ ([\w-]+)(?:="([^"]*)")?/gu)) control.setAttribute(name, value ?? "");
          control.id = control.getAttribute("id");
          control.disabled = control.getAttribute("disabled") !== null;
          control.checked = control.getAttribute("checked") !== null;
          control.value = control.getAttribute("value") ?? "";
          control.textContent = text;
          root.append(control);
        }
      },
    });
    root.querySelector = (selector) => doc.querySelectorAll(selector).find((node) => root.contains(node)) ?? null;
    return root;
  }
  doc.getElementById = (id) => doc.documentElement.querySelector("#" + id);
  doc.querySelectorAll = (selector) => selector.startsWith("[")
    ? doc.documentElement.all((node) => node.getAttribute(selector.slice(1, -1)) !== null)
    : doc.documentElement.querySelectorAll(selector);

  // Tauri intercepts external anchors and passes the browser's absolute href.
  doc.documentElement.addEventListener("click", ({ target }) => {
    const link = target.closest("a");
    if (link?.getAttribute("target") === "_blank") {
      const url = new URL(link.getAttribute("href")).href;
      return core.invoke("plugin:opener|open_url", { url });
    }
  });
  const press = (node) => {
    assert.ok(node, "the control is present");
    return node.disabled ? Promise.resolve() : node.bubble("click");
  };
  return Object.assign(desk, { doc, mount, press, byId: doc.getElementById });
}
