/**
 * Publish never lands on top of web changes this computer hasn't pulled.
 *
 * Dec 17 (GTM Gap Audit — Report): the owner's copy was 120 files behind after
 * an Admin published six merges from their copy. The UI pulls first, but an
 * agent / MCP publish (push_cloud_sync) or a stale chip went straight to
 * upload. The per-file parentHash check only covers files this copy changed;
 * rebuilt files (dist/) and anything it never pulled could still replace the
 * merged version. Owner or not: Get updates first, then publish.
 */

export class WebAheadOfLocalError extends Error {
  readonly code = "web_ahead_of_local";
  constructor(
    readonly appId: string,
    readonly remoteCommitSha: string | null,
  ) {
    super(
      "The web has newer changes than this computer (someone else published). " +
        "Get updates first, then publish — publishing now would replace their work.",
    );
    this.name = "WebAheadOfLocalError";
  }
}

export interface WebAheadDeps {
  lineageMode: (appId: string) => Promise<string | null | undefined>;
  remoteStatus: (appId: string) => Promise<{
    upToDate: boolean;
    checkFailed?: boolean;
    remoteCommitSha: string | null;
  }>;
}

async function defaultDeps(): Promise<WebAheadDeps> {
  const { readCloudAppLineageMode } = await import("../CloudAppLineageService.js");
  const { checkAppRemoteCodeStatus } = await import("../syncV3/checkAppRemoteCodeStatus.js");
  return {
    lineageMode: async (id) => (await readCloudAppLineageMode(id)) as string | null,
    remoteStatus: checkAppRemoteCodeStatus,
  };
}

export async function assertWebNotAheadOfLocal(appId: string, deps?: WebAheadDeps): Promise<void> {
  const d = deps ?? (await defaultDeps());
  // An installed copy's own repo is never "the web" for the team: its
  // updates come from the publisher (proposePullFirst handles that path).
  if ((await d.lineageMode(appId)) === "track") return;
  const status = await d.remoteStatus(appId);
  // Can't tell (offline, no repo yet): fall back to the per-file guard.
  if (status.checkFailed || status.upToDate) return;
  throw new WebAheadOfLocalError(appId, status.remoteCommitSha);
}
