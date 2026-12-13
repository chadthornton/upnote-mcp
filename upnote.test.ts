import { test, expect, describe } from "bun:test";
import { buildUrl, openerCommand } from "./upnote";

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

describe("openerCommand", () => {
  const url = "upnote://x-callback-url/view?mode=all_notes&spaceId=1";

  test("macOS uses open", () => {
    expect(openerCommand(url, "darwin")).toEqual({ file: "open", args: [url] });
  });

  test("Linux uses xdg-open", () => {
    expect(openerCommand(url, "linux")).toEqual({ file: "xdg-open", args: [url] });
  });

  test("Windows uses rundll32 with the URL as one argument", () => {
    expect(openerCommand(url, "win32")).toEqual({
      file: "rundll32",
      args: ["url.dll,FileProtocolHandler", url],
    });
  });
});
