import { describe, expect, it } from "vitest";
import { checkBackendCallRatePatterns } from "./miniAppBackendCallRateLint.js";

const WRAPPER = `async function api(action: string, params: object) {
  const r = await fetch('/api/app/backend/' + action, { method: 'POST', body: JSON.stringify({ params }) });
  return r.json();
}
`;

describe("backend-call-on-input lint", () => {
  it("flags a save on every keystroke via a wrapper", () => {
    const src = WRAPPER + `ta.oninput = () => { api('srp', { op: 'draft', text: ta.value }); };`;
    const issues = checkBackendCallRatePatterns("srp-plan.ts", src);
    expect(issues.map((i) => i.rule)).toEqual(["backend-call-on-input"]);
  });

  it("flags a direct fetch in addEventListener('input')", () => {
    const src = `el.addEventListener('input', () => fetch('/api/app/backend/save', { method: 'POST' }));`;
    expect(checkBackendCallRatePatterns("a.ts", src)).toHaveLength(1);
  });

  it("allows an idle-debounced save (>= 2s)", () => {
    const src =
      WRAPPER +
      `let t: any; ta.oninput = () => { clearTimeout(t); t = setTimeout(() => api('srp', { text: ta.value }), 3000); };`;
    expect(checkBackendCallRatePatterns("a.ts", src)).toHaveLength(0);
  });

  it("flags a short debounce (1.5s)", () => {
    const src =
      WRAPPER +
      `let t: any; ta.oninput = () => { clearTimeout(t); t = setTimeout(() => api('srp', { text: ta.value }), 1500); };`;
    expect(checkBackendCallRatePatterns("a.ts", src)).toHaveLength(1);
  });

  it("allows papr.autosave", () => {
    const src = WRAPPER + `ta.oninput = () => saver.autosave(); const saver = papr.autosave('plan', get, { save: (s) => api('srp', s) });`;
    expect(checkBackendCallRatePatterns("a.ts", src)).toHaveLength(0);
  });

  it("flags fast polling of a backend action", () => {
    const src = WRAPPER + `setInterval(() => api('rev', {}), 2000);`;
    expect(checkBackendCallRatePatterns("a.ts", src)).toHaveLength(1);
  });

  it("ignores input handlers that don't hit the backend", () => {
    const src = WRAPPER + `ta.oninput = () => { count.textContent = String(ta.value.length); };`;
    expect(checkBackendCallRatePatterns("a.ts", src)).toHaveLength(0);
  });
});
