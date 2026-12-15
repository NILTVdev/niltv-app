import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMock = vi.hoisted(() => vi.fn());

vi.mock("../../lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/db")>();
  return {
    ...actual,
    getDocClient: () => ({ send: sendMock }),
  };
});

import { handler } from "./post-confirmation";

function makeEvent(clientMetadata?: Record<string, string>) {
  return {
    userName: "user-123",
    request: {
      userAttributes: { sub: "user-123", email: "casey@example.com", name: "Casey", birthdate: "1990-01-01" },
      ...(clientMetadata ? { clientMetadata } : {}),
    },
    response: {},
  };
}

async function storedItem(event: ReturnType<typeof makeEvent>): Promise<Record<string, unknown>> {
  await handler(event as never, {} as never, () => undefined);
  return (sendMock.mock.calls[0]?.[0] as { input: { Item: Record<string, unknown> } }).input.Item;
}

describe("post-confirmation trigger", () => {
  beforeEach(() => {
    sendMock.mockReset();
    sendMock.mockResolvedValue({});
    process.env.TABLE_NAME = "niltv-test";
  });

  it("stores the sign-up opt-ins and the phone number sent with the confirm call", async () => {
    const item = await storedItem(
      makeEvent({
        consentVersion: "2026-12-15",
        consentSource: "web",
        consentEmail: "true",
        consentSms: "true",
        consentPartner: "false",
        phone: "919-555-0134",
      }),
    );
    expect(item["PK"]).toBe("USER#user-123");
    expect(item["phone"]).toBe("+19195550134");
    expect(item["consents"]).toMatchObject({ email: true, sms: true, partner: false, source: "web", version: "2026-12-15" });
  });

  it("stores no opt-ins when the confirm call carried none", async () => {
    const item = await storedItem(makeEvent());
    expect(item["consents"]).toBeUndefined();
    expect(item["phone"]).toBeUndefined();
    expect(item["email"]).toBe("casey@example.com");
  });
});
