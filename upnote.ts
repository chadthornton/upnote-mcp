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

/**
 * The command that hands a URL to the OS's URL scheme handler.
 * Arguments are passed straight to the program, never through a shell.
 */
export function openerCommand(
  url: string,
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[] } {
  switch (platform) {
    case "darwin":
      return { file: "open", args: [url] };
    case "win32":
      // `cmd /c start` would split the URL at "&"; rundll32 takes it whole.
      return { file: "rundll32", args: ["url.dll,FileProtocolHandler", url] };
    default:
      // Linux and other freedesktop systems
      return { file: "xdg-open", args: [url] };
  }
}

/**
 * Trigger an Upnote x-callback-url. This only confirms the OS accepted the URL;
 * x-callback-url gives no response back from Upnote.
 */
export async function executeUpnoteUrl(url: string): Promise<string> {
  const { file, args } = openerCommand(url);
  try {
    await execFileAsync(file, args);
    return "Successfully sent command to Upnote";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to execute Upnote command with ${file}: ${message}`);
  }
}
