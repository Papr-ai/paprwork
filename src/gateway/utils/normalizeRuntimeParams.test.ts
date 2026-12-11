import { describe, expect, it } from "vitest";
import { jobInputNames } from "./normalizeRuntimeParams.js";

describe("jobInputNames", () => {
  it("lists ${NAME} inputs once, skipping secrets and runner-provided vars", () => {
    expect(
      jobInputNames({
        command: "python run.py --q ${QUERY} ${OPENAI_API_KEY} ${APP_DB} ${PAPR_DB_CRM} ${QUERY} ${LIMIT}",
        requiredKeys: ["OPENAI_API_KEY"],
      }),
    ).toEqual(["QUERY", "LIMIT"]);
  });

  it("reads object-shaped requiredKeys and the prompt", () => {
    expect(jobInputNames({ prompt: "Research ${COMPANY} with ${EXA_KEY}", requiredKeys: [{ name: "EXA_KEY" }] })).toEqual(["COMPANY"]);
  });

  it("returns [] when the job takes no inputs", () => {
    expect(jobInputNames({ command: "python sync.py" })).toEqual([]);
  });
});
