import { isDirectoryProvider, say } from "./names.js";

export const CONFIGURED_PROVIDERS_STORAGE_KEY =
  "openlimiter-configured-providers-v1";
export const REMOVED_PROVIDERS_STORAGE_KEY = "openlimiter-removed-providers-v1";

/* Native switches persist even if the webview cannot update its copy. */
const session = new Map();
function readList(key) {
  if (session.has(key)) return [...session.get(key)];
  try {
    const values = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return Array.isArray(values) ? [...new Set(values.map(normalized).filter(Boolean))] : [];
  } catch { return []; }
}

export function readRemovedProviders() {
  return readList(REMOVED_PROVIDERS_STORAGE_KEY);
}

function saveList(key, values) {
  try {
    window.localStorage.setItem(key, JSON.stringify(values));
    session.delete(key);
  } catch {
    session.set(key, values);
  }
}

function publish(configured, removed) {
  if (removed) saveList(REMOVED_PROVIDERS_STORAGE_KEY, removed);
  saveList(CONFIGURED_PROVIDERS_STORAGE_KEY, configured);
  window.dispatchEvent(new CustomEvent("openlimiter:providers-changed", { detail: { detected: removed === undefined } }));
  return configured;
}

export function adoptDetectedProviders(detections) {
  const removed = readRemovedProviders();
  const configured = new Set(readConfiguredProviders(removed));
  const before = configured.size;
  for (const entry of detections?.providers ?? []) {
    const provider = normalized(entry.provider_id);
    if (entry.state === "present" && provider && !removed.includes(provider)) configured.add(provider);
  }
  return configured.size === before ? [...configured] : publish([...configured]);
}

export function homeSelectionControl(provider, onChange, doc = document, persist = async () => ({ ok: true }), name = String(provider).replaceAll("-", " ")) {
  const label = doc.createElement("label");
  label.className = "provider-switch";
  const input = doc.createElement("input");
  input.type = "checkbox";
  input.setAttribute("role", "switch");
  input.setAttribute("aria-label", name);
  input.dataset.providerSwitch = provider;
  const track = doc.createElement("span");
  track.className = "provider-switch-track";
  track.setAttribute("aria-hidden", "true");
  const note = doc.createElement("span");
  note.className = "provider-switch-note";
  note.setAttribute("role", "status");
  const paint = () => {
    /* A saved connection can be enabled without a browser configuration. */
    input.checked = !readRemovedProviders().includes(normalized(provider));
    input.setAttribute("aria-checked", String(input.checked));
  };
  let busy = false;
  paint();
  input.addEventListener("click", (event) => { if (busy) event.preventDefault(); });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!event.repeat && !busy) input.click();
    }
  });
  input.addEventListener("change", async () => {
    const enabled = input.checked;
    input.setAttribute("aria-checked", String(enabled));
    busy = true;
    input.setAttribute("aria-disabled", "true");
    note.textContent = "";
    try {
      const result = await persist(provider, enabled);
      if (!result?.ok) throw new Error("save_failed");
      if (enabled) configureProvider(provider);
      else unconfigureProvider(provider);
      if (session.size) note.textContent = say("switchCopyFailed");
      paint();
      onChange();
    } catch {
      note.textContent = "Provider settings could not be saved. Try again.";
    } finally {
      paint();
      busy = false;
      input.setAttribute("aria-disabled", "false");
    }
  });
  label.append(input, track, note);
  return label;
}

function normalized(provider) {
  const code = String(provider ?? "").toUpperCase().replaceAll("-", "_");
  return isDirectoryProvider(code) ? code : null;
}

export function readConfiguredProviders(removed = readRemovedProviders()) {
  return readList(CONFIGURED_PROVIDERS_STORAGE_KEY).filter((code) => !removed.includes(code));
}

export function isProviderConfigured(provider) {
  const code = normalized(provider);
  return code !== null && readConfiguredProviders().includes(code);
}

export function configureProvider(provider) {
  const code = normalized(provider);
  if (code === null) return readConfiguredProviders();
  const removed = readRemovedProviders();
  const next = [...new Set([...readConfiguredProviders(removed), code])];
  publish(next, removed.filter((entry) => entry !== code));
  if (removed.includes(code) && session.has(REMOVED_PROVIDERS_STORAGE_KEY)) {
    /* Do not migrate a stale removal back over a successful native enable. */
    try { window.localStorage.removeItem(REMOVED_PROVIDERS_STORAGE_KEY); } catch { /* Storage denied. */ }
  }
  return next;
}

export function unconfigureProvider(provider) {
  const code = normalized(provider);
  if (code === null) return readConfiguredProviders();
  const next = readConfiguredProviders().filter((entry) => entry !== code);
  return publish(next, [...new Set([...readRemovedProviders(), code])]);
}
