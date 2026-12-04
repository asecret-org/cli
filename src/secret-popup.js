import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = fileURLToPath(new URL("./secret-popup.applescript", import.meta.url));

/**
 * Return the value over a private pipe, or null when the person cancels.
 * @param {string} name @param {string} origin
 * @param {{agent: string, purpose: string, signal?: AbortSignal}} [request]
 */
export async function promptSecret(name, origin, request) {
  let output;
  try {
    const args = [script, name, origin];
    if (request) args.push(request.agent, request.purpose);
    const result = await run("/usr/bin/osascript", args, { encoding: "utf8", signal: request?.signal });
    output = result.stdout;
  } catch {
    if (request?.signal?.aborted) return null;
    // A subprocess error can include captured output. Keep it out of the CLI's error reporter.
    throw new Error("Could not open the aSecret window on this Mac.");
  }
  if (output === "cancel\n") return null;
  if (!output.startsWith("save:") || !output.endsWith("\n")) throw new Error("The aSecret window returned an unreadable response.");
  return output.slice(5, -1);
}
