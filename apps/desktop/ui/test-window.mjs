import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FakeElement, fakeDocument } from "./test-dom.mjs";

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

  const press = (node) => {
    assert.ok(node, "the control is present");
    return node.disabled ? Promise.resolve() : node.bubble("click");
  };
  return Object.assign(desk, { doc, mount, press, byId: doc.getElementById });
}

// Run the built window with the same bridge as the smaller control tests.
export async function startWindow(t, replies = {}) {
  const desk = desktop();
  const { doc, mount, byId } = desk;
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  globalThis.window = Object.assign(new EventTarget(), { __TAURI__: { core }, setTimeout, clearTimeout, setInterval, clearInterval });
  globalThis.dispatchEvent = window.dispatchEvent.bind(window);
  globalThis.Element = globalThis.HTMLElement = FakeElement;
  t.after(() => window.dispatchEvent(new Event("beforeunload")));
  doc.body = doc.documentElement;
  doc.createElementNS = (_, tag) => doc.createElement(tag);
  mount("window").innerHTML = readFileSync(new URL("./dist/index.html", import.meta.url), "utf8");
  for (const id of [
    "account-email-form", "account-code-form", "account-code-choices", "usage-rows", "tool-rows", "key-rows",
    "agents-section", "agents-mount", "spend-section", "spend-rows", "phone-popover", "phone-panel-body",
    "menu-account-email", "menu-backend-state", "menu-signin", "menu-signed-in", "devices-mount",
    "pro-mount", "plan-cap-mount", "settings-appearance", "settings-alerts",
  ]) mount(id);
  byId("phone-popover").hidden = true;
  byId("phone-popover").append(byId("phone-panel-body"));
  mount("trial", "data-desktop-trial");
  const syncLabel = doc.createElement("span");
  doc.querySelector = (selector) => selector.startsWith("#menu-signed-in ") ? syncLabel : null;
  const all = doc.querySelectorAll;
  doc.querySelectorAll = (selector) => selector === '[role="tab"]' ? [byId("tab-usage")] : all(selector);
  Object.assign(desk.replies, { list_connections: () => [], read_cache: () => null, ...replies });
  await import("./dist/app.js?" + encodeURIComponent(t.name));
  await settled();
  return desk;
}
