import { describe, expect, it } from "vitest";
import { nextStep, rankLocally } from "./findTools.js";
import { capabilitiesOf, type ClaudeApp } from "./catalog.js";

const app = (slug: string, extra: Partial<ClaudeApp> = {}): ClaudeApp => ({
  appId: slug, namespaceId: "n", slug, name: slug, cards: { version: 1, views: {} }, ...extra,
});
const title = (a: ClaudeApp) => a.name ?? a.slug;

describe("papr_find_tools", () => {
  it("finds actions and jobs across apps by words when memory is unavailable", () => {
    const apps = [
      app("crm", { actions: [{ name: "update_deal_stage", description: "Move a deal to another pipeline stage" }] }),
      app("digest", { jobs: [{ id: "job-1", name: "Send weekly digest email" }] }),
      app("plain", { description: "A notes app" }),
    ];
    expect(rankLocally("move deal stage", apps, title, 5)[0]).toMatchObject({ slug: "crm", kind: "action", name: "update_deal_stage" });
    expect(rankLocally("weekly digest", apps, title, 5)[0]).toMatchObject({ slug: "digest", kind: "job" });
    expect(rankLocally("notes", apps, title, 5)[0]).toMatchObject({ slug: "plain" });
    expect(rankLocally("zzz", apps, title, 5)).toEqual([]);
  });

  it("points a job hit at papr_run_job and an uncarded action at papr_open_app", () => {
    const hit = { namespaceId: "n", slug: "d", app: "d", title: "t", score: 1 };
    expect(nextStep({ ...hit, kind: "job", name: "job-1" }, [])).toEqual({ tool: "papr_run_job", args: { namespaceId: "n", slug: "d", jobId: "job-1" } });
    expect(nextStep({ ...hit, kind: "action", name: "x" }, [])).toEqual({ tool: "papr_open_app", args: { namespaceId: "n", slug: "d" } });
    // Search-first: a card hit opens through papr_open_app on that view.
    expect(nextStep({ ...hit, kind: "card", name: "inbox" }, [])).toEqual({ tool: "papr_open_app", args: { namespaceId: "n", slug: "d", view: "inbox" } });
  });

  it("reads memory's stored capabilities; null cards means published without cards", () => {
    expect(capabilitiesOf(undefined)).toEqual({});
    const none = capabilitiesOf({ version: 1, jobs: [{ id: "j", name: "Sync", needsDesktop: true }] });
    expect(none.cards).toBeNull();
    expect(none.jobs).toEqual([{ id: "j", name: "Sync", needsDesktop: true }]);
    const withCards = capabilitiesOf({ version: 1, cards: { version: 1, views: { status: { file: "status.html", title: "Status" } } } });
    expect(Object.keys(withCards.cards?.views ?? {})).toEqual(["status"]);
  });
});
