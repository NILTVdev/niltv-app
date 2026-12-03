import { AttachmentStartRequest, SendMessageRequest, attachmentKind } from "@niltv/types";
import { describe, expect, it } from "vitest";
import {
  attachmentKey,
  checkAttachment,
  messageLine,
  newAttachment,
  plainText,
  downloadDisposition,
  previewDisposition,
  previewOf,
  readAttachments,
} from "./attachments";

const MB = 1024 ** 2;

describe("attachment limits", () => {
  it("shows JPG, PNG and WebP inline and treats everything else as a file", () => {
    expect(attachmentKind("image/jpeg")).toBe("image");
    expect(attachmentKind("IMAGE/PNG")).toBe("image");
    expect(attachmentKind("image/webp")).toBe("image");
    expect(attachmentKind("image/gif")).toBe("file");
    expect(attachmentKind("image/svg+xml")).toBe("file");
    expect(attachmentKind("application/pdf")).toBe("file");
    expect(attachmentKind("")).toBe("file");
  });

  it("allows photos up to 25 MB and other files up to 100 MB", () => {
    const ok = (type: string, size: number) => AttachmentStartRequest.safeParse({ name: "a", type, size }).success;
    expect(ok("image/jpeg", 25 * MB)).toBe(true);
    expect(ok("image/jpeg", 25 * MB + 1)).toBe(false);
    expect(ok("application/pdf", 100 * MB)).toBe(true);
    expect(ok("application/pdf", 100 * MB + 1)).toBe(false);
    expect(ok("application/pdf", 0)).toBe(false);
  });

  it("lets a message go with attachments and no text, but not with neither", () => {
    const parse = (body: string, attachmentIds: string[]) =>
      SendMessageRequest.safeParse({ clientMsgId: "client-1234", body, attachmentIds }).success;
    expect(parse("", ["att-1"])).toBe(true);
    expect(parse("  ", [])).toBe(false);
    expect(parse("hi", [])).toBe(true);
    expect(parse("", Array.from({ length: 11 }, (_, i) => `att-${i}`))).toBe(false);
  });
});

describe("newAttachment", () => {
  it("keeps a photo's type and stores other files as plain bytes", () => {
    const photo = newAttachment("c1", "att-1", "u1", { name: "Team Pic.JPG", size: 10, type: "image/jpeg" }, "t");
    expect(photo).toMatchObject({ kind: "image", type: "image/jpeg", key: "messages/c1/att-1/Team_Pic.JPG" });
    const page = newAttachment("c1", "att-2", "u1", { name: "x.html", size: 10, type: "text/html" }, "t");
    expect(page).toMatchObject({ kind: "file", type: "application/octet-stream" });
  });

  it("keeps the storage key clear of path tricks", () => {
    expect(attachmentKey("c1", "att-1", "../../etc/passwd")).toBe("messages/c1/att-1/etc_passwd");
  });
});

describe("checkAttachment", () => {
  const row = newAttachment("c1", "att-1", "u1", { name: "a.pdf", size: 500, type: "application/pdf" }, "t");

  it("passes the sender's own upload once it landed whole", () => {
    expect(checkAttachment(row, "u1", 500)).toBeUndefined();
  });

  it("refuses a missing row, someone else's upload, nothing landed, or a different size", () => {
    expect(checkAttachment(undefined, "u1", 500)).toBe("missing");
    expect(checkAttachment(row, "u2", 500)).toBe("not-yours");
    expect(checkAttachment(row, "u1", undefined)).toBe("not-uploaded");
    expect(checkAttachment(row, "u1", 499)).toBe("wrong-size");
  });
});

describe("download and preview links", () => {
  const file = (name: string, type = "application/octet-stream") => {
    const { authorSub: _a, at: _t, ...rest } = newAttachment("c1", "a", "u1", { name, size: 1, type }, "t");
    return rest;
  };

  it("always downloads as plain bytes", () => {
    expect(downloadDisposition(file("p.png", "image/png"))).toEqual({
      ResponseContentType: "application/octet-stream",
      ResponseContentDisposition: 'attachment; filename="p.png"',
    });
  });

  it("previews what a browser can show, as a fixed type", () => {
    expect(previewDisposition(file("p.png", "image/png"))).toEqual({
      ResponseContentType: "image/png",
      ResponseContentDisposition: 'inline; filename="p.png"',
    });
    expect(previewOf(file("Game Film.MOV"))).toEqual({ preview: "video", type: "video/mp4" });
    expect(previewOf(file("brief.pdf"))).toEqual({ preview: "pdf", type: "application/pdf" });
    expect(previewOf(file("notes.csv"))).toEqual({ preview: "text", type: "text/plain; charset=utf-8" });
    expect(previewOf(file("song.mp3"))).toEqual({ preview: "audio", type: "audio/mpeg" });
    expect(previewOf(file("loop.gif"))).toEqual({ preview: "image", type: "image/gif" });
  });

  it("never previews pages, scripts, vector images or office files", () => {
    for (const name of ["page.html", "page.htm", "a.svg", "run.js", "deck.pptx", "sheet.xlsx", "noext"]) {
      expect(previewDisposition(file(name))).toBeUndefined();
    }
  });
});

describe("readAttachments", () => {
  it("drops malformed entries", () => {
    const good = { id: "a", kind: "file", name: "n", size: 1, type: "t", key: "k" };
    expect(readAttachments([good, { id: "b" }, "x"])).toEqual([good]);
    expect(readAttachments(undefined)).toEqual([]);
  });
});

describe("messageLine", () => {
  it("strips Markdown marks", () => {
    expect(plainText("**Due** _Sunday_. See [the brief](https://x.y) and `code`\n- one\n- two")).toBe(
      "Due Sunday. See the brief and code one two",
    );
  });

  it("says what a message with no text carries", () => {
    expect(messageLine("", [{ kind: "image" }])).toBe("Sent a photo");
    expect(messageLine("", [{ kind: "image" }, { kind: "image" }])).toBe("Sent 2 photos");
    expect(messageLine("", [{ kind: "file" }])).toBe("Sent a file");
    expect(messageLine("", [{ kind: "file" }, { kind: "image" }])).toBe("Sent 2 attachments");
    expect(messageLine("Look", [{ kind: "image" }])).toBe("Look");
  });
});
