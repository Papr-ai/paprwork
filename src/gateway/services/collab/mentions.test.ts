import { describe, expect, it } from "vitest";
import { fullFromThread, isCollabEvent, mentionMessageText, parseSuggestion, type MentionCardData } from "./mentions";
import { matchTeammate, mentionSummary, openAsksFrom, sharesName } from "../../../core/tools/collab";

const team = [
  { userId: "u1", displayName: "Shawkat Kabbara", email: "shawkat@papr.ai" },
  { userId: "u2", displayName: "Amir Kabbara", email: "amir@papr.ai" },
  { userId: "u3", displayName: "Sam Lee", email: "sam@papr.ai" },
];

describe("parseSuggestion", () => {
  it("reads JSON, even wrapped in prose", () => {
    expect(parseSuggestion('Sure: {"reply":"On it.","nextStep":"Open the PR"}')).toEqual({ reply: "On it.", nextStep: "Open the PR" });
  });
  it("falls back to the raw text, and null when empty", () => {
    expect(parseSuggestion("Thanks, will do.")).toEqual({ reply: "Thanks, will do." });
    expect(parseSuggestion('{"reply":""}')).toBeNull();
    expect(parseSuggestion(null)).toBeNull();
  });
});

describe("matchTeammate", () => {
  it("matches first name, email and id", () => {
    expect(matchTeammate("@Shawkat", team)).toMatchObject({ userId: "u1" });
    expect(matchTeammate("sam@papr.ai", team)).toMatchObject({ userId: "u3" });
    expect(matchTeammate("u2", team)).toMatchObject({ userId: "u2" });
  });
  it("asks for an email when ambiguous, says so when unknown", () => {
    expect(matchTeammate("Kabbara", team)).toHaveProperty("error");
    expect((matchTeammate("Zed", team) as { error: string }).error).toMatch(/No one/);
  });
});

describe("matchTeammate with two people called Amir", () => {
  // The real case: a test account named just "Amir" next to "Amir Kabbara". Corey's asks went to the test account.
  const two = [...team, { userId: "t1", displayName: "Amir", email: "amir+credits@papr.ai" }];
  it("asks which one instead of taking the exact-name test account", () => {
    const r = matchTeammate("Amir", two) as { error: string; candidates: unknown[] };
    expect(r.error).toMatch(/could be/);
    expect(r.error).toContain("amir@papr.ai");
    expect(r.error).toContain("amir+credits@papr.ai");
    expect(r.candidates).toHaveLength(2);
  });
  it("@Amir is ambiguous too", () => {
    expect(matchTeammate("@amir", two)).toHaveProperty("error");
  });
  it("an email or user id picks exactly one", () => {
    expect(matchTeammate("amir@papr.ai", two)).toMatchObject({ userId: "u2" });
    expect(matchTeammate("amir+credits@papr.ai", two)).toMatchObject({ userId: "t1" });
    expect(matchTeammate("t1", two)).toMatchObject({ userId: "t1" });
  });
  it("a full name picks the one person who has it", () => {
    expect(matchTeammate("Amir Kabbara", two)).toMatchObject({ userId: "u2" });
  });
  it("flags shared first names so the card shows the email", () => {
    expect(sharesName(two[1], two)).toBe(true);
    expect(sharesName(two[0], two)).toBe(false);
  });
});

describe("mention card text", () => {
  it("carries the id Pen needs to answer", () => {
    const c: MentionCardData = { type: "mention_inbox", itemId: "m1", fromName: "Amir", text: "Approved. Ship it?", context: { chatTitle: "Q4" },
      action: { title: "Ship pricing", due: "2026-11-05" }, suggestedReply: "On it.", status: "open" };
    const t = mentionMessageText(c);
    expect(t).toContain("Amir mentioned you in “Q4”");
    expect(t).toContain("Ship pricing (due Thu, Nov 5)");
    expect(t).toContain("Mention id: m1");
    expect(isCollabEvent({ type: "mention.replied" })).toBe(true);
    expect(isCollabEvent({ type: "proposal.accepted" })).toBe(false);
  });
});

describe("openAsksFrom", () => {
  const inbox = [{ fromUserId: "u1", id: "a" }, { fromUserId: "u3", id: "b" }, { fromUserId: "u1", id: "c" }];
  it("keeps only open asks from the people being mentioned", () => {
    expect(openAsksFrom(inbox, [team[0]]).map((m) => m.id)).toEqual(["a", "c"]);
    expect(openAsksFrom(inbox, [team[1]])).toEqual([]);
    expect(openAsksFrom([], team)).toEqual([]);
  });
});

describe("mentionSummary", () => {
  const base = { id: "m1", fromUserId: "u2", fromName: "Amir", toUserId: "u1", toName: "Shawkat", text: "Review #447", context: {},
    action: null, status: "open" as const, reply: null, createdAt: "2026-11-06T19:16:00Z" };
  it("reads as asked with no reply, in_progress once they answered", () => {
    expect(mentionSummary(base).progress).toBe("asked");
    expect(mentionSummary({ ...base, reply: { text: "On it", at: "x" } }).progress).toBe("in_progress");
    expect(mentionSummary({ ...base, progress: "cant" }).progress).toBe("cant");
    expect(mentionSummary({ ...base, reply: { text: "Which one?", at: "x" }, progress: "needs_reply" }).progress).toBe("needs_reply");
  });
  it("carries the thread and the app the ask is about", () => {
    const s = mentionSummary({ ...base, context: { appId: "app1", appName: "Customer Contacts" },
      thread: [{ by: "from", text: "Please send it", at: "t1" }], promisedAt: "2026-11-07T17:00:00Z" });
    expect(s.about).toMatchObject({ appId: "app1", appName: "Customer Contacts" });
    expect(s.thread).toEqual([{ by: "from", text: "Please send it", at: "t1" }]);
    expect(s.promisedAt).toBe("2026-11-07T17:00:00Z");
  });
});

describe("parseInvestigation", () => {
  it("keeps findings and typed plan steps", async () => {
    const { parseInvestigation } = await import("./mentions");
    const r = parseInvestigation('ok {"findings":"audit db is empty","reply":"Checking now.","plan":[{"step":"Query db","kind":"check"},{"step":"Relink audit","kind":"change"},{"step":""}]}');
    expect(r).toEqual({ reply: "Checking now.", findings: "audit db is empty", plan: [{ step: "Query db", kind: "check" }, { step: "Relink audit", kind: "change" }] });
  });
  it("returns null without a reply", async () => {
    const { parseInvestigation } = await import("./mentions");
    expect(parseInvestigation(null)).toBeNull();
  });
});

describe("full reply text (never the clipped preview)", () => {
  const long = "This replaces my earlier message, so please ignore the 100k fallback. " + "Details. ".repeat(60) + "End.";
  const preview = long.slice(0, 279) + "…";
  it("reads the whole message back from the thread", () => {
    const thread = [{ by: "from" as const, text: "Earlier note", at: "t1" }, { by: "from" as const, text: long, at: "t2" }];
    expect(fullFromThread(preview, thread, "from")).toBe(long);
  });
  it("matches across newlines the preview collapsed", () => {
    const withLines = long.replace("fallback. ", "fallback.\n\n");
    expect(fullFromThread(preview, [{ by: "from", text: withLines, at: "t" }], "from")).toBe(withLines);
  });
  it("uses the reply for the recipient's side, and keeps the preview when nothing matches", () => {
    expect(fullFromThread(preview, [], "to", long)).toBe(long);
    expect(fullFromThread(preview, [{ by: "to", text: long, at: "t" }], "from")).toBe(preview);
  });
});

describe("mentionSummary keeps full text", () => {
  it("does not clip the ask or thread", () => {
    const text = "x".repeat(2000);
    const s = mentionSummary({ id: "m", fromUserId: "a", fromName: "A", toUserId: "b", toName: "B", text, context: {}, action: null,
      status: "open", reply: null, createdAt: "t", thread: [{ by: "from", text, at: "t" }] });
    expect(s.text).toHaveLength(2000);
    expect(s.thread[0].text).toHaveLength(2000);
  });
});

describe("inThisOrgMention (the event feed spans every org you're in)", () => {
  const notFound = async () => { throw new Error("Mention not found"); };
  it("keeps a reply to an ask in this org", async () => {
    const { inThisOrgMention } = await import("./mentions");
    expect(await inThisOrgMention("a1", async () => ({}) as never)).toBe(true);
  });
  it("drops a reply to an ask in another org (the org-scoped read says not found)", async () => {
    const { inThisOrgMention } = await import("./mentions");
    expect(await inThisOrgMention("a1", notFound)).toBe(false);
  });
  it("keeps it when the read fails for another reason (offline, 5xx)", async () => {
    const { inThisOrgMention } = await import("./mentions");
    expect(await inThisOrgMention("a1", async () => { throw new Error("fetch failed"); })).toBe(true);
    expect(await inThisOrgMention(null, notFound)).toBe(true);
  });
});
