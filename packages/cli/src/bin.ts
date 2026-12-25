#!/usr/bin/env node
import { HOOK_INPUT_MAX_BYTES } from "@openlimiter/adapters";
import { runCli, runtimeDependencies } from "./cli.js";
import { readStandardInputBuffer, readStandardInputText } from "./ingest.js";

async function promptChoice(question: string, controller: AbortController | null): Promise<string | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.stdin.readableEnded || process.stdin.destroyed) return null;
  const { createInterface } = await import("node:readline");
  if (controller?.signal.aborted) return null;
  const interfaceHandle = createInterface({
    input: process.stdin,
    output: process.stdout
  });
  const close = (): void => interfaceHandle.close();
  try {
    // Only an answered question can return an empty string. EOF is not Enter.
    return await new Promise<string | null>(resolve => {
      interfaceHandle.once("close", () => resolve(null));
      interfaceHandle.once("error", close);
      interfaceHandle.once("SIGINT", () => controller?.abort());
      controller?.signal.addEventListener("abort", close, { once: true });
      interfaceHandle.question(question, resolve);
    });
  } finally {
    controller?.signal.removeEventListener("abort", close);
    close();
  }
}

/**
 * Everything that reaches the world, built once and used by BOTH entry paths.
 *
 * The wrapped status line is the configuration most people end up with, because
 * it is what the installer writes for anyone who already had a status line of
 * their own. It used to call the command line tool with only a standard input
 * reader, so it rendered bars from the cache and never started the refresh that
 * keeps them true: the one path that most needed acquisition was the one path
 * that had none.
 */
const runtime = runtimeDependencies();

let printed = false;
function print(bytes: Buffer): Promise<void> {
  printed = true;
  return new Promise((resolve) => process.stdout.write(bytes, () => resolve()));
}

const argumentsList = process.argv.slice(2);
// A host runs this on every redraw, with no limit of its own: a missing line beats a stuck process.
// Ending with an error lets the launcher draw the line a person had before.
if (argumentsList[0] === "statusline") setTimeout(() => process.exit(printed ? 0 : 1), 5_000).unref();
const wrapIndex = argumentsList.indexOf("--wrap");
const wrapper = argumentsList[0] === "statusline" && wrapIndex !== -1
  ? await import("./statusline-wrapper.js") : null;
const wrapped = wrapper?.decodeWrappedStatuslineCommand(argumentsList[wrapIndex + 1] ?? "");

if (wrapped === null) {
  /* A damaged wrapper command must fail invisibly, never fall through to the
     OpenLimiter renderer and replace the user's visible status line. */
  process.exitCode = 0;
} else if (wrapper && wrapped !== undefined) {
  const hostIndex = argumentsList.indexOf("--host");
  const hostArgs = hostIndex !== -1 && argumentsList[hostIndex + 1]
    ? ["--host", argumentsList[hostIndex + 1]!]
    : [];
  const payload = await readStandardInputBuffer();
  const result = await wrapper.runStatuslineWrapper(payload, wrapped, {
    host: hostArgs[1] ?? "claude",
    print,
    ingest: async (buffer) => {
      await runCli(["statusline", ...hostArgs], {
        ...runtime,
        emit: () => undefined,
        readStandardInput: async () => buffer.toString("utf8")
      });
    }
  });
  if (result.stderr.length > 0) process.stderr.write(result.stderr);
  // The person's own command ran, however it ended: an error here would make the launcher run it once more.
  process.exitCode = 0;
} else {
  /*
   * Ctrl C is wired to an abort signal only for the commands that poll for
   * somebody else's action: signing in, and the first run wizard's sign in
   * step. Every other command keeps Node's ordinary SIGINT behaviour, which
   * this listener would otherwise silently replace by existing at all.
   */
  const pollsForApproval = argumentsList[0] === "login" ||
    argumentsList[0] === "setup" ||
    argumentsList.length === 0;
  const controller = pollsForApproval ? new AbortController() : null;
  const onInterrupt = (): void => controller?.abort();
  if (controller !== null) process.on("SIGINT", onInterrupt);
  const result = await runCli(argumentsList, {
    ...runtime,
    ...(argumentsList[0] === "statusline" ? { emit: (line: string) => print(Buffer.from(line + "\n")) } : {}),
    promptChoice: question => promptChoice(question, controller),
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ...(controller === null ? {} : { interruptSignal: controller.signal }),
    readStandardInput: async (signal) => argumentsList[0] === "event"
      ? (await import("./activity/event.js")).readEventInput(signal)
      : argumentsList[0] === "hook"
        ? readStandardInputText(process.stdin, HOOK_INPUT_MAX_BYTES, undefined, signal)
        : readStandardInputText()
  });
  if (controller !== null) process.off("SIGINT", onInterrupt);
  if (result.stdout !== "") process.stdout.write(result.stdout + "\n");
  if (result.stderr !== "") process.stderr.write(result.stderr + "\n");
  process.exitCode = result.exitCode;
}
