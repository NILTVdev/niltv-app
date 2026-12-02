import { describe, expect, it } from "vitest";
import { applyFormat, attachmentsReady, refuseFile } from "./attachments";

const MB = 1024 ** 2;

describe("refuseFile", () => {
  it("takes photos up to 25 MB and other files up to 100 MB", () => {
    expect(refuseFile({ name: "a.jpg", size: 25 * MB, type: "image/jpeg" }, 0)).toBeUndefined();
    expect(refuseFile({ name: "a.jpg", size: 25 * MB + 1, type: "image/jpeg" }, 0)).toBe(
      "a.jpg is 25 MB. Photos can be up to 25 MB.",
    );
    expect(refuseFile({ name: "deck.pdf", size: 100 * MB, type: "application/pdf" }, 0)).toBeUndefined();
    expect(refuseFile({ name: "cut.mov", size: 300 * MB, type: "video/quicktime" }, 0)).toBe(
      "cut.mov is 300 MB. Files can be up to 100 MB.",
    );
  });

  it("treats a GIF as a file, not a photo", () => {
    expect(refuseFile({ name: "a.gif", size: 40 * MB, type: "image/gif" }, 0)).toBeUndefined();
  });

  it("refuses empty files and an eleventh attachment", () => {
    expect(refuseFile({ name: "e.txt", size: 0, type: "text/plain" }, 0)).toBe("e.txt is empty.");
    expect(refuseFile({ name: "a.txt", size: 5, type: "text/plain" }, 10)).toBe("Up to 10 attachments per message.");
  });
});

describe("attachmentsReady", () => {
  const base = { key: "k", name: "n", size: 1, kind: "file" as const, progress: 1 };
  it("waits for every upload", () => {
    expect(attachmentsReady([])).toBe(true);
    expect(attachmentsReady([{ ...base, state: "ready", id: "att-1" }])).toBe(true);
    expect(attachmentsReady([{ ...base, state: "uploading" }])).toBe(false);
    expect(attachmentsReady([{ ...base, state: "failed" }])).toBe(false);
  });
});

describe("applyFormat", () => {
  it("wraps the selection", () => {
    expect(applyFormat("make this bold", 5, 9, "bold")).toEqual({ text: "make **this** bold", selStart: 7, selEnd: 11 });
    expect(applyFormat("a b", 2, 3, "italic").text).toBe("a _b_");
    expect(applyFormat("run npm", 4, 7, "code").text).toBe("run `npm`");
  });

  it("inserts a placeholder with nothing selected, selected for typing over", () => {
    const out = applyFormat("Hi ", 3, 3, "bold");
    expect(out.text).toBe("Hi **bold text**");
    expect(out.text.slice(out.selStart, out.selEnd)).toBe("bold text");
  });

  it("makes a link and selects the address", () => {
    const out = applyFormat("see the brief", 4, 13, "link");
    expect(out.text).toBe("see [the brief](https://)");
    expect(out.text.slice(out.selStart, out.selEnd)).toBe("https://");
  });

  it("turns the selected lines into a list", () => {
    expect(applyFormat("Bring:\nshoes\nwater", 7, 18, "list").text).toBe("Bring:\n- shoes\n- water");
    expect(applyFormat("- done", 0, 6, "list").text).toBe("- done");
  });

  it("fences a multi-line selection", () => {
    expect(applyFormat("a\nb", 0, 3, "code").text).toBe("```\na\nb\n```");
  });
});
