import { AttachmentStartRequest, SendMessageRequest, attachmentKind } from "@niltv/types";
import { describe, expect, it } from "vitest";
import {
  attachmentKey,
  checkAttachment,
  messageLine,
  newAttachment,
  plainText,
  readAttachments,
  readDisposition,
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

describe("readDisposition", () => {
  it("shows photos inline and makes every other file a download", () => {
    const photo = newAttachment("c1", "a", "u1", { name: "p.png", size: 1, type: "image/png" }, "t");
    const file = newAttachment("c1", "b", "u1", { name: "page.html", size: 1, type: "text/html" }, "t");
    expect(readDisposition(photo)).toEqual({ ResponseContentType: "image/png", ResponseContentDisposition: 'inline; filename="p.png"' });
    expect(readDisposition(file)).toEqual({
      ResponseContentType: "application/octet-stream",
      ResponseContentDisposition: 'attachment; filename="page.html"',
    });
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
