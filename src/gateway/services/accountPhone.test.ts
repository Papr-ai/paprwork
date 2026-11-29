import { describe, expect, it } from "vitest";
import { errorFromResponse } from "./accountPhone.js";

describe("accountPhone errorFromResponse", () => {
  it("keeps the server's message, code and masked owner", () => {
    const e = errorFromResponse(409, JSON.stringify({ detail: { code: "phone_in_use", message: "This number is on another Papr account (a•••@gmail.com).", maskedEmail: "a•••@gmail.com" } }));
    expect(e.message).toBe("This number is on another Papr account (a•••@gmail.com).");
    expect(e.code).toBe("phone_in_use");
    expect(e.maskedEmail).toBe("a•••@gmail.com");
    expect(e.textOnly).toBe(false);
    const t = errorFromResponse(409, JSON.stringify({ detail: { code: "phone_in_use", message: "text-only", textOnly: true } }));
    expect(t.textOnly).toBe(true);
  });

  it("says the feature isn't there yet when the route is missing", () => {
    expect(errorFromResponse(404, '{"detail":"Not Found"}').code).toBe("unavailable");
    expect(errorFromResponse(404, "<html>").message).toMatch(/isn't available/);
  });

  it("asks to sign in on auth errors and never leaks raw bodies", () => {
    expect(errorFromResponse(401, "").code).toBe("unauthorized");
    expect(errorFromResponse(500, "Traceback (most recent call last)").message).toBe("Couldn't update your phone number. Try again.");
  });
});
