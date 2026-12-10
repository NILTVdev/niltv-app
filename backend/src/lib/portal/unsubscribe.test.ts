import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ secret: vi.fn(), ses: vi.fn() }));

vi.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: class {
    send = m.secret;
  },
  GetSecretValueCommand: class {
    constructor(readonly input: unknown) {}
  },
}));
vi.mock("@aws-sdk/client-sesv2", () => ({
  SESv2Client: class {
    send = m.ses;
  },
  SendEmailCommand: class {
    constructor(readonly input: unknown) {}
  },
}));

import { renderEmail, sendEmail } from "./emails";
import { resetUnsubscribeKey, unsubscribeLinks, unsubscribeToken, validUnsubscribeToken } from "./unsubscribe";

interface SentInput {
  ReplyToAddresses?: string[];
  Content: {
    Simple: {
      Headers?: { Name: string; Value: string }[];
      Body: { Html: { Data: string }; Text: { Data: string } };
    };
  };
}
const sent = (): SentInput => (m.ses.mock.calls[0]![0] as { input: SentInput }).input;

const KEY = "k".repeat(48);
const email = { subject: "Your summary", heading: "While you were away", lead: "Two new messages." };

beforeEach(() => {
  m.secret.mockReset().mockResolvedValue({ SecretString: KEY });
  m.ses.mockReset().mockResolvedValue({});
  resetUnsubscribeKey();
  process.env.UNSUBSCRIBE_SECRET_ARN = "arn:aws:secretsmanager:us-east-1:1:secret:unsub";
  process.env.UNSUBSCRIBE_API_URL = "https://abc.execute-api.us-east-1.amazonaws.com/";
  process.env.PORTAL_URL = "https://portal.niltv.com";
});

afterEach(() => {
  delete process.env.UNSUBSCRIBE_SECRET_ARN;
  delete process.env.UNSUBSCRIBE_API_URL;
  delete process.env.EMAIL_POSTAL_ADDRESS;
});

describe("unsubscribe tokens", () => {
  it("accepts the token for its own sub only", () => {
    const t = unsubscribeToken("key", "sub-a");
    expect(validUnsubscribeToken("key", "sub-a", t)).toBe(true);
    expect(validUnsubscribeToken("key", "sub-b", t)).toBe(false);
    expect(validUnsubscribeToken("other", "sub-a", t)).toBe(false);
    expect(validUnsubscribeToken("key", "sub-a", t.slice(1))).toBe(false);
    expect(validUnsubscribeToken("key", "sub-a", "")).toBe(false);
  });

  it("builds the API one-click link and the portal page link", async () => {
    const t = unsubscribeToken(KEY, "sub-a");
    expect(await unsubscribeLinks("sub-a")).toEqual({
      oneClick: `https://abc.execute-api.us-east-1.amazonaws.com/v1/unsubscribe?u=sub-a&t=${t}`,
      page: `https://portal.niltv.com/unsubscribe?u=sub-a&t=${t}`,
    });
  });

  it("makes no link when the key is not configured or unreadable", async () => {
    delete process.env.UNSUBSCRIBE_SECRET_ARN;
    expect(await unsubscribeLinks("sub-a")).toBeUndefined();
    process.env.UNSUBSCRIBE_SECRET_ARN = "arn";
    m.secret.mockRejectedValue(new Error("denied"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await unsubscribeLinks("sub-a")).toBeUndefined();
  });
});

describe("activity email", () => {
  it("carries one-click List-Unsubscribe headers and a footer link", async () => {
    const links = (await unsubscribeLinks("sub-a"))!;
    expect(await sendEmail("a@niltv.com", email, { unsubscribe: links })).toBe(true);
    const input = sent();
    expect(input.Content.Simple.Headers).toEqual([
      { Name: "List-Unsubscribe", Value: `<${links.oneClick}>` },
      { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
    ]);
    expect(input.Content.Simple.Body.Html.Data).toContain(">Unsubscribe</a>");
    expect(input.Content.Simple.Body.Html.Data).toContain(links.page.replace(/&/g, "&amp;"));
    expect(input.Content.Simple.Body.Text.Data).toContain(`Unsubscribe: ${links.page}`);
  });

  it("adds no headers or footer link to required email", async () => {
    expect(await sendEmail("support@niltv.com", email, { replyTo: "a@niltv.com" })).toBe(true);
    const input = sent();
    expect(input.Content.Simple.Headers).toBeUndefined();
    expect(input.ReplyToAddresses).toEqual(["a@niltv.com"]);
    expect(input.Content.Simple.Body.Html.Data).not.toContain("Unsubscribe");
  });

  it("prints the postal address only when one is set", () => {
    expect(renderEmail(email).html).not.toContain("Suite 1");
    process.env.EMAIL_POSTAL_ADDRESS = "NIL TV, 1 Main St, Suite 1, Town, ST 00000";
    const { html, text } = renderEmail(email);
    expect(html).toContain("NIL TV, 1 Main St, Suite 1, Town, ST 00000");
    expect(text).toContain("NIL TV, 1 Main St, Suite 1, Town, ST 00000");
  });
});
