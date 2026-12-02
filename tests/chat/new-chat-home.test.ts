/**
 * New chat screen (paprwork#1179): greeting, Connect your tools pill, Discover picks, Get prompt.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  appUses,
  discoverPicks,
  extraFromGetPrompt,
  getPrompt,
  greeting,
  pillState,
  toolsWantedBy,
  type HomeServer,
} from "../../ui/utils/newChatHome.js";
import type { CommunityCatalogEntry } from "../../src/core/types/communityCatalog.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf-8");

const srv = (id: string, state = "disconnected", extra: Partial<HomeServer> = {}): HomeServer => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  url: `https://mcp.${id}.com/mcp`,
  state,
  ...extra,
});

const app = (name: string, extra: Partial<CommunityCatalogEntry> = {}): CommunityCatalogEntry => ({
  catalogId: name,
  source: "cloud",
  name,
  description: `${name} does things`,
  version: "1",
  author: "papr",
  tags: [],
  codeInstallable: true,
  liveViewable: true,
  ...extra,
});

describe("greeting", () => {
  it("asks new users what to build first, by first name", () => {
    expect(greeting("Amir Kabbara", true)).toBe("What should we build first, Amir?");
  });
  it("asks returning users what we're working on", () => {
    expect(greeting("Amir", false)).toBe("What are we working on, Amir?");
  });
  it("uses a clean first name when the profile name is an email or handle", () => {
    expect(greeting("amirkabbara+1100", false)).toBe("What are we working on, Amirkabbara?");
    expect(greeting("amir.kabbara@gmail.com", true)).toBe("What should we build first, Amir?");
  });
  it("leaves the name out when there isn't a usable one", () => {
    expect(greeting("", true)).toBe("What should we build first?");
    expect(greeting("a@b.com", false)).toBe("What are we working on?");
    expect(greeting("+14155550142", false)).toBe("What are we working on?");
  });
});

describe("Connect your tools pill", () => {
  const all = ["notion", "linear", "github", "slack", "hubspot"].map((id) => srv(id));

  it("with nothing connected suggests the popular tools, best first", () => {
    const p = pillState(all);
    expect(p.quiet).toBe(false);
    expect(p.suggested.slice(0, 3).map((s) => s.id)).toEqual(["notion", "linear", "github"]);
  });

  it("with 2 connected still asks, and never suggests what is connected", () => {
    const p = pillState([srv("notion", "connected"), srv("linear", "connected"), srv("github"), srv("slack")]);
    expect(p.quiet).toBe(false);
    expect(p.suggested.map((s) => s.id)).toEqual(["github", "slack"]);
  });

  it("with 3+ connected turns into quiet status", () => {
    const p = pillState([srv("notion", "connected"), srv("linear", "connected"), srv("github", "connected"), srv("slack")]);
    expect(p.quiet).toBe(true);
    expect(p.connected).toHaveLength(3);
  });

  it("puts tools the shown apps need first", () => {
    expect(pillState(all, ["hubspot"]).suggested[0].id).toBe("hubspot");
  });

  it("skips tools that need a client id (not one-click)", () => {
    const p = pillState([srv("slack", "disconnected", { requiresClientId: true }), srv("notion")]);
    expect(p.suggested.map((s) => s.id)).toEqual(["notion"]);
  });
});

describe("Discover picks", () => {
  it("shows installable public cloud apps, covers first, then most installed", () => {
    const picks = discoverPicks([
      app("Plain", { installCount: 50 }),
      app("Covered", { coverUrl: "https://x/c.png", installCount: 1 }),
      app("Popular", { installCount: 90 }),
      app("Mine", { isOwned: true, coverUrl: "https://x" }),
      app("Bundle", { source: "opensource" }),
      app("View only", { codeInstallable: false }),
      app("Unlisted", { communityCatalogListed: false }),
    ]);
    expect(picks.map((p) => p.name)).toEqual(["Covered", "Popular", "Plain"]);
  });

  it("is empty, not broken, when the catalog didn't load", () => {
    expect(discoverPicks(undefined)).toEqual([]);
  });
});

describe("what an app uses", () => {
  const e = app("CRM", {
    requirements: [
      "HUBSPOT_TOKEN",
      { name: "SLACK_TOKEN", service: "Slack", category: "messaging", description: "", required: true, credentialScope: "user", clientAccess: "server" },
      { name: "OPENAI_API_KEY", service: "OpenAI", category: "ai", description: "", required: true, credentialScope: "owner", clientAccess: "server" },
      { name: "NOTION", service: "Notion", category: "other", description: "", required: false, credentialScope: "user", clientAccess: "server" },
      { name: "LINKEDIN_LI_AT", service: "linkedin", category: "auth", description: "", required: false, credentialScope: "user", clientAccess: "server" },
      { name: "LINKEDIN_JSESSIONID", service: "linkedin", category: "auth", description: "", required: false, credentialScope: "user", clientAccess: "server" },
    ],
  });

  it("lists only what the installer connects (not the publisher's keys or optional ones; logins count)", () => {
    expect(appUses(e, 5)).toEqual(["HUBSPOT_TOKEN", "Slack", "Linkedin"]);
  });

  it("maps those to one-click tools for the pill", () => {
    expect(toolsWantedBy([e], [srv("slack"), srv("notion")])).toEqual(["slack"]);
  });
});

describe("Get prompt", () => {
  const e = app("Daily Brief");
  it("fills the input with an editable prompt", () => {
    expect(getPrompt(e)).toBe("Get Daily Brief and help me set it up.");
  });
  it("passes on only what the person added", () => {
    expect(extraFromGetPrompt(e, getPrompt(e))).toBe("");
    expect(extraFromGetPrompt(e, `${getPrompt(e)} Focus on AI news.`)).toBe("Focus on AI news.");
    expect(extraFromGetPrompt(e, "Set it up for my sales team")).toBe("Set it up for my sales team");
  });
});

describe("wiring", () => {
  const chat = read("ui/components/Chat/ChatContainer.tsx");
  const get = read("ui/utils/newChatGet.ts");

  it("keeps one InputBar for empty and filled chats, so drafts survive the first send", () => {
    expect(chat.match(/<InputBar\b/g)).toHaveLength(1);
    expect(chat).toContain("<NewChatHomeTop");
    expect(chat).toContain("<NewChatHomeBottom");
  });

  it("a failed history load still shows the failure, not the new chat screen", () => {
    expect(chat).toMatch(/resolveEmptyChatPaneReason\([^)]*\) === "new-chat"/);
  });

  it("Get installs into this chat instead of creating a new one", () => {
    expect(get).not.toMatch(/createChat\(/);
    expect(get).not.toContain("openCloudInstalledAppWithChat");
    expect(get).toContain("createArtifactFromChat(chatTabId, appTabId");
  });

  it("reuses the Apps page lists and the Connections screen instead of copies", () => {
    const home = read("ui/components/Chat/NewChatHome.tsx");
    expect(home).toContain("<CommunityAppsView");
    expect(home).toContain("onGetInChat={getInChat}");
    expect(home).toContain('tab: "connections"');
    expect(fs.existsSync(path.join(ROOT, "ui/components/Chat/ConnectToolsSheet.tsx"))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, "ui/components/Chat/DiscoverCard.tsx"))).toBe(false);
  });

  it("Community cards hand Get / Open to the chat when asked", () => {
    const view = read("ui/components/Apps/CommunityAppsView.tsx");
    expect(view).toMatch(/if \(onGetInChat && entry\.source === "cloud"\)/);
    expect(view).toMatch(/if \(onOpenInChat\)/);
  });

  it("Discover in chat has no featured banner; Team only shows when the team shares apps", () => {
    const home = read("ui/components/Chat/NewChatHome.tsx");
    expect(home).toMatch(/scope="global"\s+hideFeatured/);
    expect(home).toContain("teamCount > 0");
    expect(home).toMatch(/: "discover";/);
    expect(read("ui/components/Apps/CommunityAppsView.tsx")).toContain("!hideFeatured &&");
  });

  it("picking an app puts an App pill in the input, not prompt text", () => {
    const hook = read("ui/components/Chat/useNewChatGet.tsx");
    const bar = read("ui/components/Chat/InputBar.tsx");
    expect(hook).not.toContain("editText(getPrompt");
    expect(hook).toContain('className="context-pill context-pill--get"');
    expect(hook).toContain("addAppToContext(inputBarRef, localAppId)");
    expect(chat).toContain("contextLead={get.pill}");
    expect(chat).toContain("addAppToContext(inputBarRef, id)");
    expect(bar).toContain("lead={contextLead}");
  });

  it("+ (add context) sits in the footer left of Apps, not above the input", () => {
    const bar = read("ui/components/Chat/InputBar.tsx");
    expect(bar).toContain('data-testid="add-context"');
    expect(bar.indexOf('data-testid="add-context"')).toBeLessThan(bar.indexOf("{appsMenu}"));
    expect(read("ui/components/Chat/ContextPills.tsx")).not.toContain("Add context");
  });

  it("new chat: Apps sits right of + on every chat; tabs show cards only", () => {
    expect(chat).toContain("appsMenu={<ChatAppsMenu");
    const home = read("ui/components/Chat/NewChatHome.tsx");
    expect(home.match(/\n\s+bare\n/g)).toHaveLength(2);
    const view = read("ui/components/Apps/CommunityAppsView.tsx");
    expect(view).toContain("!bare && !loading && !error");
    expect(view).toContain("resultsHeading || bare ? null");
  });

  it("context pills: app icon, no 'App ·' label, click opens beside the chat; Apps pill shaped like model", () => {
    const pills = read("ui/components/Chat/ContextPills.tsx");
    expect(pills).toContain("<DropGlyph icon={artifact.icon}");
    expect(pills).not.toContain("context-pill__kind");
    expect(pills).toContain("openBesideChat(chatId");
    expect(read("ui/components/Chat/useNewChatGet.tsx")).not.toContain("context-pill__kind");
    expect(read("ui/components/Chat/InputBar.css")).toContain(".input-bar__wrapper .chat-apps__pill,");
  });

  it("the old 4-starter welcome is gone", () => {
    expect(fs.existsSync(path.join(ROOT, "ui/components/Chat/WelcomeMessage.tsx"))).toBe(false);
  });
});

describe("new chat lists and first paint", () => {
  it("opens on Discover and lists all your apps, a page at a time", () => {
    const home = read("ui/components/Chat/NewChatHome.tsx");
    expect(home).toContain("useRecentApps(Number.POSITIVE_INFINITY)");
    expect(home).toContain("useProgressiveList(apps, 12)");
    expect(read("ui/components/Apps/CommunityAppsView.tsx")).toMatch(/bare \?[\s\S]*<ProgressiveGrid/);
    const hook = read("ui/hooks/useProgressiveList.ts");
    expect(hook).toContain("IntersectionObserver");
    expect(hook).toContain("items.slice(0, count)");
  });

  it("a brand-new chat shows the new chat screen while its history check runs", () => {
    const chat = read("ui/components/Chat/ChatContainer.tsx");
    expect(chat).toContain('const knownEmpty = chatId.startsWith("temp-") || knownMessageCount === 0;');
    expect(chat).toContain("(!chatIsLoading || knownEmpty) &&");
  });
});
