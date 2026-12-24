import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { vi } from "vitest";

// The compiled test tree has no packaged runtime. The terminal suite exercises the real copy.
vi.mock("../../src/terminal-launcher.js", async (original) => {
  const actual = await original<typeof import("../../src/terminal-launcher.js")>();
  return {
    ...actual,
    installLauncher: async (directory: string) => {
      const paths = actual.launcherPaths(directory);
      await mkdir(path.dirname(paths.entry), { recursive: true });
      for (const file of [paths.node, paths.entry]) await writeFile(file, "fixture");
      return { ...paths, version: "1.0.0" };
    }
  };
});
