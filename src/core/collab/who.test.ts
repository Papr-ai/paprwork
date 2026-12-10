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

describe("Waiting on: names that count as the same first name", () => {
  const org = [
    { userId: "me", displayName: "Amir Kabbara", email: "amir@papr.ai" },
    { userId: "p1", displayName: "amir+1", email: "amir+1@papr.ai" },
    { userId: "c1", displayName: "Corey", email: "c@x.io" },
  ];
  it("an email-style name (amir+1) collides with Amir, you included", () => {
    expect(toEmail({ toName: "amir+1", toUserId: "p1" }, org)).toBe("amir+1@papr.ai");
  });
  it("without you in the list there is no one to confuse them with", () => {
    expect(toEmail({ toName: "amir+1", toUserId: "p1" }, org.filter((m) => m.userId !== "me"))).toBeNull();
  });
});
