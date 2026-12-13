import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Build an Upnote x-callback-url.
 *
 * Values are encoded with encodeURIComponent so spaces become %20.
 * URLSearchParams would encode them as "+", which Upnote shows literally.
 */
export function buildUrl(base: string, params: Record<string, unknown>): string {
  const query = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join("&");
  return query ? `${base}?${query}` : base;
}

export type OpenerCommand = { file: string; args: string[] };

/**
 * The commands that can hand a URL to the OS's URL scheme handler, in order
 * of preference. Arguments are passed straight to the program, never through a shell.
 */
export function openerCommands(
  url: string,
  platform: NodeJS.Platform = process.platform
): OpenerCommand[] {
  switch (platform) {
    case "darwin":
      return [{ file: "open", args: [url] }];
    case "win32":
      // `cmd /c start` would split the URL at "&"; rundll32 takes it whole.
      return [{ file: "rundll32", args: ["url.dll,FileProtocolHandler", url] }];
    default:
      // Linux and other freedesktop systems. MCP clients often start servers
      // with a stripped environment (no XDG_CURRENT_DESKTOP); xdg-open then
      // can't detect the desktop and falls back to text browsers, while gio
      // still resolves x-scheme-handler/upnote. So try gio first.
      return [
        { file: "gio", args: ["open", url] },
        { file: "xdg-open", args: [url] },
      ];
  }
}

function isCommandMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Trigger an Upnote x-callback-url. This only confirms the OS accepted the URL;
 * x-callback-url gives no response back from Upnote.
 *
 * Moves on to the next opener only when a command isn't installed.
 */
export async function executeUpnoteUrl(
  url: string,
  run: (file: string, args: string[]) => Promise<unknown> = execFileAsync
): Promise<string> {
  const commands = openerCommands(url);
  for (const { file, args } of commands) {
    try {
      await run(file, args);
      return "Successfully sent command to Upnote";
    } catch (error) {
      if (isCommandMissing(error)) continue;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to execute Upnote command with ${file}: ${message}`);
    }
  }
  throw new Error(
    `Failed to execute Upnote command: none of ${commands.map((c) => c.file).join(", ")} is installed`
  );
}
