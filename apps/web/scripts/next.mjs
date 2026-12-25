process.env.NEXT_TELEMETRY_DISABLED = "1";

if (process.argv[2] === "build") await import("./pull-changelog.mjs");

await import("next/dist/bin/next");
