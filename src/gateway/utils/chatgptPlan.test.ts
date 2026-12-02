import { describe, expect, it } from "vitest";
import {
  describeChatGptModelUnsupported,
  isChatGptModelUnsupported,
  isRestrictedChatGptPlan,
  readChatGptPlanType,
  resolveChatGptPlanModel,
} from "./chatgptPlan.js";

function tokenWithPlan(plan?: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const auth = plan === undefined ? {} : { chatgpt_plan_type: plan };
  return `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": auth })}.sig`;
}

describe("readChatGptPlanType", () => {
  it("reads and lower-cases the plan claim", () => {
    expect(readChatGptPlanType(tokenWithPlan("Plus"))).toBe("plus");
    expect(readChatGptPlanType(tokenWithPlan("free"))).toBe("free");
  });

  it("finds the JWT inside a wrapped token", () => {
    expect(readChatGptPlanType(`Bearer ${tokenWithPlan("go")}`)).toBe("go");
  });

  it("returns null when unknown — never guesses free", () => {
    expect(readChatGptPlanType(tokenWithPlan())).toBeNull();
    expect(readChatGptPlanType("not-a-jwt")).toBeNull();
    expect(readChatGptPlanType(undefined)).toBeNull();
    expect(isRestrictedChatGptPlan(null)).toBe(false);
  });
});

describe("resolveChatGptPlanModel", () => {
  it("sends Free / Go to Luna", () => {
    expect(resolveChatGptPlanModel("gpt-5.6-sol", "free")).toEqual({
      model: "gpt-5.6-luna",
      downgraded: true,
    });
    expect(resolveChatGptPlanModel("gpt-6-astra", "go").model).toBe("gpt-5.6-luna");
  });

  it("leaves Luna, paid plans and unknown plans alone", () => {
    expect(resolveChatGptPlanModel("gpt-5.6-luna", "free").downgraded).toBe(false);
    expect(resolveChatGptPlanModel("gpt-5.6-sol", "plus").model).toBe("gpt-5.6-sol");
    expect(resolveChatGptPlanModel("gpt-5.6-sol", "enterprise").downgraded).toBe(false);
    expect(resolveChatGptPlanModel("gpt-5.6-sol", null).model).toBe("gpt-5.6-sol");
  });
});

describe("describeChatGptModelUnsupported", () => {
  it("turns the Codex refusal into actionable copy", () => {
    const msg = describeChatGptModelUnsupported(
      "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.",
    );
    expect(msg).toContain("doesn't include gpt-5.6-sol");
    expect(msg).toContain("GPT-5.6 Luna");
    expect(msg).toContain("stay signed in");
  });

  it("does not suggest Luna when Luna itself was refused", () => {
    const msg = describeChatGptModelUnsupported(
      "The 'gpt-5.6-luna' model is not supported when using Codex with a ChatGPT account.",
    );
    expect(msg).not.toContain("Try GPT-5.6 Luna");
    expect(msg).toContain("upgrade to ChatGPT Plus");
  });

  it("detects the refusal raw or already rewritten", () => {
    const raw = "The 'gpt-5.6-luna' model is not supported when using Codex with a ChatGPT account.";
    expect(isChatGptModelUnsupported(raw)).toBe(true);
    expect(isChatGptModelUnsupported(describeChatGptModelUnsupported(raw)!)).toBe(true);
    expect(isChatGptModelUnsupported("Invalid API key")).toBe(false);
  });

  it("ignores other errors", () => {
    expect(describeChatGptModelUnsupported("rate limit exceeded")).toBeNull();
    expect(describeChatGptModelUnsupported(undefined)).toBeNull();
  });
});
