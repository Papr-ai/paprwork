import { describe, expect, it } from "vitest";
import { toEmail } from "./who";

const team = [
  { userId: "u1", displayName: "Amir Kabbara", email: "amir@papr.ai" },
  { userId: "t1", displayName: "Amir (test)", email: "amir+credits@papr.ai" },
  { userId: "c1", displayName: "Corey Badcock", email: "cbadcock@gmail.com" },
];

describe("Waiting on: who you asked", () => {
  it("shows the email when another teammate shares the first name", () => {
    expect(toEmail({ toName: "Amir", toUserId: "t1" }, team)).toBe("amir+credits@papr.ai");
    expect(toEmail({ toName: "Amir Kabbara", toUserId: "u1" }, team)).toBe("amir@papr.ai");
  });
  it("no email when the name is unique, or the person isn't known", () => {
    expect(toEmail({ toName: "Corey Badcock", toUserId: "c1" }, team)).toBeNull();
    expect(toEmail({ toName: "Someone" }, team)).toBeNull();
  });
});
