#!/usr/bin/env node
// `asecret-mcp` is this same file, so `npx @asecret/cli mcp` finds one command to run (npx needs a
// package's commands to share a file when none is named after it). Called by that name, it runs the
// MCP server, as `asecret mcp` does. bin/asecret-mcp.js stays for host entries that point at it.
import { basename } from "node:path";

if (/^asecret-mcp(\.js)?$/.test(basename(process.argv[1] ?? ""))) {
  const { serve } = await import("../src/mcp.js");
  await serve();
} else {
  const { main } = await import("../src/main.js");

  // Piping into `head` closes the pipe early. That is not an error.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error) => {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "EPIPE") process.exit(process.exitCode ?? 0);
      throw error;
    });
  }

  process.exitCode = await main(process.argv.slice(2));
}
