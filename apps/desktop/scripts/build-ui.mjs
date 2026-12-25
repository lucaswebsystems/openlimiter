/**
 * Assemble the desktop front end.
 *
 *   node apps/desktop/scripts/build-ui.mjs
 *
 * The window runs the engine that is already built. This script copies the
 * compiled JavaScript out of packages/core, packages/connectors and
 * packages/adapters into ui/dist/engine, rewrites the one bare import
 * specifier a bundler would normally resolve, and copies the files the
 * window itself is made of. There is no bundler, no transpiler, and no third
 * party dependency anywhere in the result.
 *
 * Two modules are deliberately left out of the copy:
 *
 *   core/cache.js reads a file from disk with node's file system module, which
 *   a webview does not have. The window gets the same bytes through a Tauri
 *   command instead, and the barrel below supplies a readSnapshotCache that
 *   reports the same missing cache the core reports for a file that is absent.
 *
 *   core/index.js is the package barrel, which re-exports cache.js. A barrel
 *   written here takes its place, exporting exactly the same surface minus
 *   that one module.
 *
 * The Claude adapter also omits its Node only hosted cache helper. Its pure
 * context and statusline renderers remain the code the command line tool runs.
 */
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkImportGraph } from "./import-graph.mjs";
import { rewriteJsonImports } from "./ui-modules.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, "..");
const REPOSITORY = path.resolve(DESKTOP, "..", "..");
const DIST = path.join(DESKTOP, "ui", "dist");
const ENGINE = path.join(DIST, "engine");

const { version } = JSON.parse(readFileSync(path.join(DESKTOP, "package.json"), "utf8"));
const whatsNew = JSON.parse(readFileSync(path.join(DESKTOP, "ui", "whats-new.en.json"), "utf8"));
if (!Object.hasOwn(whatsNew.releases, version)) {
  throw new Error(`Missing What's New for ${version}`);
}

/** Compiled modules to copy, per package. */
const COPY = {
  core: {
    from: path.join(REPOSITORY, "packages", "core", "dist"),
    files: [
      "types.js",
      "collection.js",
      "connection-state.js",
      "data-rules.js",
      "failures.js",
      "format.js",
      "forecast.js",
      "freshness.js",
      "merge.js",
      "normalizer.js",
      "policy.js",
      "provider-presentation.js",
      "schedule.js",
      "acquire/antigravity-meters.js",
    ],
  },
  connectors: {
    from: path.join(REPOSITORY, "packages", "connectors", "dist"),
    files: [
      "shared.js",
      "antigravity.js",
      "claude.js",
      "codex.js",
      "cursor.js",
      "contract-gate.js",
      "fixtures.js",
      "gemini-cli.js",
      "grok.js",
      "kimi.js",
      "manual.js",
      "opencode.js",
      "tool-logins.js",
      "openrouter.js",
      "index.js",
    ],
  },
  adapters: {
    from: path.join(REPOSITORY, "packages", "adapters", "dist"),
    files: ["claude-code.js"],
  },
  ui: {
    from: path.join(REPOSITORY, "packages", "ui", "dist"),
    files: ["provider-connect.js", "provider-row.js"],
  },
  /* The QR encoder the command line tool already ships. It has no imports and
     no node surface at all, so the phone pairing panel draws the same symbol
     `openlimiter serve` prints rather than carrying a second encoder. */
  cli: {
    from: path.join(REPOSITORY, "packages", "cli", "dist"),
    files: ["qr.js"],
  },
};

const CORE_BARREL = `/*
 * The core barrel, for a webview.
 *
 * Written by apps/desktop/scripts/build-ui.mjs. Same surface as the package
 * barrel with one substitution: the snapshot cache lives on a disk that this
 * process reaches through a Tauri command, not through node, so
 * readSnapshotCache reports the same missing cache the core reports for a file
 * that is not there. Nothing is invented and nothing fails open.
 */
${COPY.core.files.map((file) => `export * from "./${file}";`).join("\n")}

export async function readSnapshotCache() {
  return { ok: false, reason: "missing" };
}

/*
 * Mirrored from cache.js by hand, because cache.js itself cannot be copied.
 * The desktop's refresh pipeline writes the cache document through the Rust
 * lock handshake and must produce the exact document the CLI writes, version
 * field included. Bump this only when packages/core/src/cache.ts bumps.
 *
 * Version 2 added the suppressions array, which is an instruction to distrust
 * rows that are still in the document. A reader that ignores it shows a number
 * the writer was withdrawing, which is a misread rather than an omission, and
 * that is what the number is for.
 */
export const CACHE_DOCUMENT_VERSION = 2;
`;

function assertBuilt() {
  for (const [name, spec] of Object.entries(COPY)) {
    const probe = path.join(spec.from, spec.files[0]);
    try {
      readFileSync(probe);
    } catch {
      process.stderr.write(
        `The ${name} package has not been built, so there is nothing to copy.\n` +
          "Run pnpm build at the repository root first.\n",
      );
      process.exit(1);
    }
  }
}

function browserSafeAdapter(source) {
  if (!source.includes('from "node:path"')) return source;

  let browser = source
    .replace(/\breadJsonFileSafely,\s*/u, "")
    .replace(/\bresolveStateDirectory,\s*/u, "")
    .replace(/import path from "node:path";\s*/u, "");
  const hostedStart = browser.indexOf("const HOSTED_CONTEXT_FILE_NAME");
  const pureStart = browser.indexOf("function validInstant", hostedStart);
  if (hostedStart < 0 || pureStart < 0) {
    throw new Error("The Claude adapter cache boundary changed.");
  }
  browser = browser.slice(0, hostedStart) + browser.slice(pureStart);

  const cacheStart = browser.indexOf("export async function agentContextFromCache");
  if (cacheStart < 0) {
    throw new Error("The Claude adapter cache export changed.");
  }
  return browser.slice(0, cacheStart);
}

/* Resolve against the original module, before relocation into engine changes
   the meaning of its relative imports. JSON modules also require connect-src
   in Chromium, so ship ordinary scripts without changing the desktop CSP. */
function emitJsonModule(sourceFile) {
  const ui = path.join(DESKTOP, "ui");
  const root = sourceFile.startsWith(ui + path.sep) ? ui : REPOSITORY;
  const relative = path.relative(root, sourceFile);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`JSON module is outside the repository: ${sourceFile}`);
  }
  const output = path.join(DIST, relative + ".js");
  mkdirSync(path.dirname(output), { recursive: true });
  const value = JSON.parse(readFileSync(sourceFile, "utf8"));
  writeFileSync(output, `export default ${JSON.stringify(value)};\n`, "utf8");
  return output;
}

function browserJsonImports(source, sourceFile, outputFile) {
  return rewriteJsonImports(source, specifier => {
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
      throw new Error(`JSON module must be local: ${specifier}`);
    }
    const output = emitJsonModule(fileURLToPath(new URL(specifier, pathToFileURL(sourceFile))));
    const relative = path.relative(path.dirname(outputFile), output).split(path.sep).join("/");
    return relative.startsWith(".") ? relative : `./${relative}`;
  }, sourceFile);
}

assertBuilt();
/* WebView2 can keep the directory itself open after its last window closes.
   Windows still permits removing every child in that state. The fallback
   therefore preserves only the locked empty directory, never stale assets. */
try {
  rmSync(DIST, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
} catch (error) {
  if (process.platform !== "win32" || !["EBUSY", "EPERM"].includes(error?.code)) {
    throw error;
  }
  for (const entry of readdirSync(DIST)) {
    rmSync(path.join(DIST, entry), {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
  }
}
mkdirSync(DIST, { recursive: true });
writeFileSync(path.join(DIST, ".gitkeep"), "\n", "utf8");

for (const [name, spec] of Object.entries(COPY)) {
  const target = path.join(ENGINE, name);
  mkdirSync(target, { recursive: true });
  for (const file of spec.files) {
    const source = readFileSync(path.join(spec.from, file), "utf8");
    /* The only specifier a webview cannot resolve on its own. */
    const rewritten = source.replace(
      /from "@openlimiter\/core"/gu,
      'from "../core/index.js"',
    );
    const browserSource = name === "adapters" ? browserSafeAdapter(rewritten) : rewritten;
    const output = path.join(target, file);
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, browserJsonImports(browserSource, path.join(spec.from, file), output), "utf8");
  }
}

writeFileSync(path.join(ENGINE, "core", "index.js"), CORE_BARREL, "utf8");

/* CSS custom properties inherit through the shared row's shadow root. Copy the
   canonical product token sheet beside the shared component so the desktop
   and web surfaces consume the same values rather than matching by hand. */
copyFileSync(
  path.join(REPOSITORY, "packages", "ui", "src", "tokens.css"),
  path.join(ENGINE, "ui", "tokens.css"),
);

/* The window itself. theme.css holds every colour, radius and the embedded
   wordmark face; app.css draws the components and names no literal. That is
   the same token layer and component layer split the web side makes, and it is
   what lets the design lint exempt the one file that defines values.
   backend.js is the one module allowed to name a Tauri command, and
   connections.js is the Connections tab that talks through it. */
const WINDOW_FILES = [
  "edge-tab.html",
  "edge-tab.css",
  "edge-tab.js",
  "edge-panel.html",
  "edge-panel.css",
  "edge-panel.js",
  /* The one projection, names and drawing Home and the edge panel share,
     and the moving of their blocks. */
  "names.js",
  "readings.js",
  "reorder.js",
  "quiet.css",
  "index.html",
  /* Generated by scripts/validate-provider-specs.mjs. The window renders the
     honesty labels from this and from nowhere else, so a build that omitted it
     would draw cards with no labels at all rather than with softened ones. */
  "provider-specs.generated.js",
  "theme.css",
  "app.css",
  "app.js",
  "tabs.js",
  "agents.js",
  "agents.css",
  "agents.en.js",
  "whats-new.js",
  "whats-new.css",
  "home-state.js",
  "backend.js",
  "configured-providers.js",
  "connections.js",
  "first-run.js",
  /* The failure card, built out of nodes because every value on it came off a
     file this window did not write. */
  "failure-rows.js",
  /* The signature meter and the four screens built on the connection and
     entitlement contract. */
  "home-refresh.js",
  "header-popovers.js",
  "surfaces.css",
  "plan-cap.js",
  "settings.js",
  "pro.js",
  /* Phone pairing: the panel, the state vocabulary it draws from, and the
     symbol. pairing-states.js imports nothing, which is what lets the whole
     set of states be tested without a window anywhere near it. */
  "pairing.js",
  "pairing-states.js",
  /* The sign in's own vocabulary: every sentence the sheet and the first run
     card can say, in a module that imports nothing. */
  "sign-in-states.js",
  "email-code.js",
  "qr.js",
];

for (const file of WINDOW_FILES) {
  const source = path.join(DESKTOP, "ui", file);
  const output = path.join(DIST, file);
  if (file.endsWith(".js")) {
    const browserSource = readFileSync(source, "utf8").replace(
      /from "\.\.\/\.\.\/\.\.\/packages\/core\/dist\/provider-presentation\.js"/gu,
      'from "./engine/core/provider-presentation.js"',
    );
    writeFileSync(output, browserJsonImports(browserSource, source, output), "utf8");
  } else if (file.endsWith(".html")) {
    /* Keep the early theme script synchronous while satisfying script-src self
       even when the configured CSP is served verbatim by a static server. */
    let index = 0;
    const html = readFileSync(source, "utf8")
      .replaceAll("__OPENLIMITER_VERSION__", version)
      .replace(/<script>([\s\S]*?)<\/script>/gu, (_, script) => {
      const name = `${path.basename(file, ".html")}.inline-${++index}.js`;
      writeFileSync(path.join(DIST, name), browserJsonImports(script, source, path.join(DIST, name)), "utf8");
      return `<script src="./${name}"></script>`;
    });
    writeFileSync(output, html, "utf8");
  } else {
    copyFileSync(source, output);
  }
}
emitJsonModule(path.join(DESKTOP, "ui", "whats-new.en.json"));
writeFileSync(path.join(DIST, "whats-new-data.js"),
  `export { default as catalog } from "./whats-new.en.json.js";\nexport const version = ${JSON.stringify(version)};\n`, "utf8");

/* Each module names the next ones only once it has arrived, so the browser
   would fetch them one level after another. Naming all of them in the page
   lets it fetch them together. */
for (const file of WINDOW_FILES.filter((name) => name.endsWith(".html"))) {
  const page = path.join(DIST, file);
  const links = [...checkImportGraph(DIST, [file])]
    .map((module) => path.relative(DIST, module).split(path.sep).join("/"))
    .filter((module) => module !== file && !module.includes(".inline-"))
    .map((module) => `<link rel="modulepreload" href="./${module}" />\n`);
  writeFileSync(page, readFileSync(page, "utf8").replace("</head>", `${links.join("")}</head>`), "utf8");
}

/* The two provider marks the sign in draws. Google's G is served as the file
   Google publishes, in its own four colours; the GitHub mark is the file the
   inline drawing in index.html is checked against. Third party artwork lives
   apart from the product's own brand files, which a manifest freezes. */
const MARK_FILES = ["github-mark.svg", "google-g.svg"];
mkdirSync(path.join(DIST, "marks"), { recursive: true });
for (const file of MARK_FILES) {
  copyFileSync(
    path.join(DESKTOP, "ui", "marks", file),
    path.join(DIST, "marks", file),
  );
}

/* The two lockups are generated from the frozen canonical SVG. They stay as
   files so the static webview never carries a second inline drawing. */
const BRAND_FILES = [
  "openlimiter-lockup-light.svg",
  "openlimiter-lockup-dark.svg",
  "openlimiter-mark.svg",
];
mkdirSync(path.join(DIST, "brand"), { recursive: true });
for (const file of BRAND_FILES) {
  copyFileSync(
    path.join(DESKTOP, "ui", "brand", file),
    path.join(DIST, "brand", file),
  );
}

const copied = Object.values(COPY).reduce((total, spec) => total + spec.files.length, 0);
process.stdout.write(
  `Assembled ui/dist from ${String(copied)} compiled modules, one token sheet and ` +
    `${String(WINDOW_FILES.length)} window files, ${String(BRAND_FILES.length)} brand files and ` +
    `${String(MARK_FILES.length)} provider marks.\n`,
);
