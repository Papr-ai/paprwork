import { describe, expect, it } from "vitest";
import { PROVIDERS, providerState } from "./WebModels";

const [openai, , google] = PROVIDERS;

describe("AI Models on the web", () => {
  it("a ChatGPT sign-in is shown as a sign-in, never as a replaceable key", () => {
    expect(providerState(openai, [{ name: "OPENAI_API_KEY", source: "oauth" }]).state).toBe("signed-in");
    expect(providerState(openai, [{ name: "OPENAI_API_KEY", source: "manual" }]).state).toBe("key");
    expect(providerState(openai, []).state).toBe("none");
  });

  it("Google reads either name the cloud uses and saves the one cloud runs read", () => {
    expect(providerState(google, [{ name: "GOOGLE_API_KEY" }])).toEqual({ state: "key", name: "GOOGLE_API_KEY" });
    expect(google.save).toBe("GOOGLE_GENERATIVE_AI_API_KEY");
  });
});
