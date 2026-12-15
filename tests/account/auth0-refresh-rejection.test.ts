import { describe, expect, it } from "vitest";
import { isAuth0RefreshRejection } from "../../src/core/utils/auth0RefreshRejection.js";

describe("isAuth0RefreshRejection", () => {
  it("treats 401/403 as a refusal", () => {
    expect(isAuth0RefreshRejection(401, {})).toBe(true);
    expect(isAuth0RefreshRejection(403, null)).toBe(true);
  });

  it("treats invalid_grant as a refusal", () => {
    expect(isAuth0RefreshRejection(400, { error: "invalid_grant" })).toBe(true);
  });

  it("treats our action's session_ended denial as a refusal even though Auth0 sends 500", () => {
    expect(
      isAuth0RefreshRejection(500, { error: "access_denied", error_description: "session_ended" }),
    ).toBe(true);
  });

  it("keeps the action's other denials temporary (Parse down, session create failed)", () => {
    expect(
      isAuth0RefreshRejection(500, { error: "access_denied", error_description: "session_check_unavailable" }),
    ).toBe(false);
    expect(
      isAuth0RefreshRejection(500, { error: "access_denied", error_description: "error log in: Error: fetch failed" }),
    ).toBe(false);
    expect(isAuth0RefreshRejection(500, { error: "access_denied" })).toBe(false);
    expect(isAuth0RefreshRejection(500, { error_description: "session_ended" })).toBe(false);
  });

  it("keeps a real server error or empty body temporary", () => {
    expect(isAuth0RefreshRejection(500, { error: "server_error" })).toBe(false);
    expect(isAuth0RefreshRejection(502, {})).toBe(false);
    expect(isAuth0RefreshRejection(503, undefined)).toBe(false);
    expect(isAuth0RefreshRejection(429, { error: "too_many_requests" })).toBe(false);
  });
});
