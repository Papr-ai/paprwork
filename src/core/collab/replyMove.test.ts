import { describe, expect, it } from "vitest";
import { asksBack } from "./replyMove";

describe("reply moves the ask", () => {
  it("a question back is their turn", () => {
    expect(asksBack("Which Stripe account, live or test?")).toBe(true);
    expect(asksBack("Happy to. Can you send me the file?")).toBe(true);
  });
  it("on it / a date / a question mid-way that ends with a plan stays yours", () => {
    expect(asksBack("On it, I'll have it Thursday.")).toBe(false);
    expect(asksBack("Is it urgent? I'll look this afternoon either way.")).toBe(false);
    expect(asksBack("")).toBe(false);
    expect(asksBack(undefined)).toBe(false);
  });
});
