import { test, expect, describe } from "bun:test";
import { buildUrl, executeUpnoteUrl, openerCommands } from "./upnote";

describe("buildUrl", () => {
  test("encodes spaces as %20, not +", () => {
    const url = buildUrl("upnote://x-callback-url/note/new", { title: "My Note Title" });
    expect(url).toBe("upnote://x-callback-url/note/new?title=My%20Note%20Title");
  });

  test("encodes reserved characters, newlines and CJK text", () => {
    const url = buildUrl("upnote://x-callback-url/note/new", { text: 'a&b=c "d" #e\n中文' });
    expect(url).toBe(
      "upnote://x-callback-url/note/new?text=a%26b%3Dc%20%22d%22%20%23e%0A%E4%B8%AD%E6%96%87"
    );
  });

  test("skips empty values and stringifies booleans", () => {
    const url = buildUrl("upnote://x-callback-url/note/new", {
      title: "",
      notebook: undefined,
      text: null,
      markdown: true,
      new_window: false,
    });
    expect(url).toBe("upnote://x-callback-url/note/new?markdown=true&new_window=false");
  });

  test("returns the base unchanged with no params", () => {
    expect(buildUrl("upnote://x-callback-url/view", {})).toBe("upnote://x-callback-url/view");
  });
});

describe("openerCommands", () => {
  const url = "upnote://x-callback-url/view?mode=all_notes&spaceId=1";

  test("macOS uses open", () => {
    expect(openerCommands(url, "darwin")).toEqual([{ file: "open", args: [url] }]);
  });

  test("Linux tries gio open, then xdg-open", () => {
    expect(openerCommands(url, "linux")).toEqual([
      { file: "gio", args: ["open", url] },
      { file: "xdg-open", args: [url] },
    ]);
  });

  test("Windows uses rundll32 with the URL as one argument", () => {
    expect(openerCommands(url, "win32")).toEqual([
      { file: "rundll32", args: ["url.dll,FileProtocolHandler", url] },
    ]);
  });
});

describe.if(process.platform === "linux")("executeUpnoteUrl on Linux", () => {
  const url = "upnote://x-callback-url/view?mode=all_notes";
  const missing = () => Promise.reject(Object.assign(new Error("not found"), { code: "ENOENT" }));

  test("stops at the first opener that works", async () => {
    const calls: string[] = [];
    await executeUpnoteUrl(url, async (file) => void calls.push(file));
    expect(calls).toEqual(["gio"]);
  });

  test("falls back to xdg-open when gio is not installed", async () => {
    const calls: string[] = [];
    await executeUpnoteUrl(url, async (file) => {
      calls.push(file);
      if (file === "gio") return missing();
    });
    expect(calls).toEqual(["gio", "xdg-open"]);
  });

  test("reports a real failure without trying the next opener", async () => {
    const calls: string[] = [];
    const run = async (file: string) => {
      calls.push(file);
      throw new Error("exit code 4");
    };
    await expect(executeUpnoteUrl(url, run)).rejects.toThrow("with gio: exit code 4");
    expect(calls).toEqual(["gio"]);
  });

  test("says so when no opener is installed", async () => {
    await expect(executeUpnoteUrl(url, missing)).rejects.toThrow("none of gio, xdg-open is installed");
  });
});
