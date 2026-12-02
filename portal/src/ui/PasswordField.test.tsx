import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PasswordField } from "./PasswordField";

const noop = () => {};

describe("PasswordField", () => {
  it("renders a hidden password with a Show button and no meter on sign-in", () => {
    const out = renderToStaticMarkup(
      <PasswordField id="pw" label="Password" value="x" onChange={noop} autoComplete="current-password" />,
    );
    expect(out).toContain('type="password"');
    expect(out).toContain('type="button"');
    expect(out).toContain('aria-label="Show password"');
    expect(out).toContain('aria-pressed="false"');
    expect(out).toContain(">Show<");
    expect(out).not.toContain("Password strength");
  });

  it("shows the meter and all four rules before typing on a new password", () => {
    const out = renderToStaticMarkup(
      <PasswordField id="np" label="New password" value="" onChange={noop} autoComplete="new-password" strength />,
    );
    expect(out).toContain('aria-describedby="np-rules"');
    expect(out).toContain('aria-live="polite"');
    expect(out).toContain("Password strength: <strong");
    expect(out).toContain(">Poor<");
    expect(out).toContain('role="list"');
    expect(out.match(/role="listitem"/g)).toHaveLength(4);
    expect(out.match(/, not met/g)).toHaveLength(4);
  });

  it("marks met rules green and reaches Strong", () => {
    const out = renderToStaticMarkup(
      <PasswordField id="np" label="New password" value="Abcdefghij1!" onChange={noop} autoComplete="new-password" strength />,
    );
    expect(out).toContain(">Strong<");
    expect(out.match(/color:#30A46C/g)?.length).toBeGreaterThanOrEqual(5);
    expect(out).not.toContain(", not met");
  });
});
