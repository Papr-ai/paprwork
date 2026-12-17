/**
 * MiniAppPublishBar — publish, share, preview mode controls.
 */

import { getGatewayHttpBase } from "../../utils/gatewayHttpBase";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { useCloudPublish } from "../../hooks/useCloudPublish";
import { useAppCloudSyncStatus } from "../../hooks/useAppCloudSyncStatus";
import { gateway } from "../../src/lib/gateway";
import {
  formatWebSyncStatusTooltip,
  resolvePublishBarStatus,
  resolvePublishBarChipAction,
  resolvePublishBarChipForForkUpstream,
  resolvePublishBarChipLabel,
  resolvePublishBarPrimaryAction,
  webSyncVisualState,
} from "../../utils/appCloudSyncStatus";
import {
  discardTrackLocalEdits,
  detachFromOriginal,
  duplicateAsOwnApp,
  describeDuplicateError,
  fetchTrackLocalEdits,
  formatTrackSyncSummary,
  pullTrackUpstream,
} from "../../utils/cloudTrackSyncApi";
import {
  fetchSourceAppRole,
  listSentProposals,
  type SourceAppRole,
} from "../../utils/cloudContributeApi";
import { ShareAccessPanel } from "./ShareAccessPanel";
import { ShareAccessSheet } from "./ShareSheetV9";
import { onOpenAppTable } from "../../utils/openAppTable";
import { fetchWebIsAhead } from "../../utils/cloudFreshCheck";
import { fetchLastMerge, pullAfterAccept, type LastMerge } from "../../utils/v9CloudApi";
import { formatMergeByline } from "../../utils/mergeByline";
import {
  copyAxesFromLineage,
  deriveCopyState,
  resolveCopyBar,
  usesSharedData,
  type CopyChipAction,
} from "../../utils/copyState";
import {
  collaboratorProposalStatusFromSent,
  type CollaboratorLatestProposalStatus,
} from "../../utils/appCloudSyncStatus";
import {
  resolveEffectiveAutoUpload,
} from "../../utils/appUploadMode";
import { audienceModelNeedsInitialCodeUpload } from "../../utils/cloudPublishRouting";
import {
  SharePeoplePicker,
  type SharePeopleMember,
} from "./SharePeoplePicker";
import {
  isPermissionAvailable,
  publishPrefsToAudienceModel,
  shareAudienceHasPeopleRestriction,
  type ShareAudience,
  type ShareAudienceModel,
  type SharePermission,
} from "../../utils/shareAudienceModel";
import type { Artifact, ArtifactCloudLineage } from "../../stores/artifactsStore";
import { CopyAppModal } from "./CopyAppModal";
import { PublishBarTitle } from "./PublishBarTitle";
import { useAppFailingJob } from "../../stores/jobsStore";
import { DuplicateAppNameModal } from "./DuplicateAppNameModal";
import { usePaprNamespace } from "../../hooks/usePaprNamespace";
import {
  buildUpstreamCloudPreviewUrl,
  buildUpstreamPublishedWebUrl,
} from "../../utils/cloudDesktopPreview";
import { useIncomingCloudChangeRequests } from "../../hooks/useIncomingCloudChangeRequests";
import {
  contributionAudienceKind,
  contributionPanelCopy,
} from "../../utils/contributionPanelCopy";
import { CloudChangeRequestsPanel } from "./CloudChangeRequestsPanel";
import { CloudContributeBackPanel } from "./CloudContributeBackPanel";
import { ShareSheetBody } from "./ShareSheetBody";
import { openKeySettings, useMissingAppKeys } from "../../hooks/useMissingAppKeys";
import {
  resolveSharingPatch,
  missingKeysLabel,
  missingKeysTone,
  type ShareStepId,
  type SharingDraft,
  type SharingPatch,
} from "../../utils/shareSheetModel";
import { PublishBarOverflowMenu } from "./PublishBarOverflowMenu";
import { updatesPausedMessage } from "../../../src/core/utils/updatesPausedMessage";
import { AppWorkspacePanelMenu } from "./AppWorkspacePanelMenu";
import {
  WebSyncStatusDot,
  ShareAudienceIcon,
  buildGenericSyncAgentPrompt,
} from "./WebSyncPopover";
import {
  buildContributorProposalUpdateAgentPrompt,
  openCloudSyncAgentChat,
} from "../../utils/openCloudSyncAgentChat";
import type { AppWorkspaceMode, AppWorkspacePanel } from "../../hooks/useAppWorkspace";
import {
  CloudCompatibilityBadge,
  CloudCompatibilityPanel,
  cloudCompatibilityShareHint,
} from "./CloudCompatibilityPanel";
import { PaprCloudRequirementsPanel } from "../common/PaprCloudRequirementsPanel";
import { requestPaprCloudFeature } from "../../stores/paprCloudFeatureStore";
import {
  CloudPublishBlockedError,
  fetchCloudCompatibility,
  fetchCloudPublishReadiness,
} from "../../utils/cloudPublishApi";
import type { CloudCompatibilityReport } from "../../../src/core/types/cloudAppCompatibility";
import type { CloudPublishReadinessReport } from "../../../src/core/types/cloudAppDependencies";
import { linkedDepItems } from "./ShareLinkedDeps";
import { PublishInfoSheet } from "./PublishInfoSheet";
import { APP_INFO_REQUEST_EVENT, takeAppInfoRequest } from "../../utils/appInfoRequest";
import { pendingCommunity } from "../../utils/galleryGate";
import { galleryProgress, useDemoStatus } from "../../utils/appDemo";
import { APP_COVER_CHANGED_EVENT } from "../../utils/appCover";
import { SyncStatusPanel, type ConflictChoice } from "./SyncStatusPanel";
import { ViewPill } from "./ViewPill";
import { PreviewStrip } from "./PreviewStrip";
import { ChatBesideAppButton } from "./ChatBesideAppButton";
import { APP_SETTINGS_ACTION_EVENT, type SettingsAction } from "./AppSettingsPage";
import {
  defaultView,
  resolveViewPill,
  shareBarV2Enabled,
  type PillStatus,
  type PillView,
} from "../../utils/viewPill";
import { buildSyncPanel, type PanelAction, type PanelTone, type UpdatePreview } from "../../utils/syncPanelModel";
import {
  confirmWebDeletes,
  fetchLocalCodeChanges,
  previewOwnUpdate,
  type CodeChangeSet,
} from "../../utils/cloudTrackSyncApi";
import {
  buildMergeAfterUpdateAgentPrompt,
  buildMergeAllAgentPrompt,
  buildUploadFailureAgentPrompt,
} from "../../utils/openCloudSyncAgentChat";
import "./MiniAppPublishBar.css";
import "./AppWorkspaceMenu.css";
import "./AppWorkspacePanelMenu.css";

export type AppPreviewMode = "local" | "published";

export type CloudPublishControls = ReturnType<typeof useCloudPublish>;

interface MiniAppPublishBarProps {
  appId: string;
  appTitle: string;
  cloud: CloudPublishControls;
  cloudLineage?: ArtifactCloudLineage | null;
  viewMode: AppPreviewMode;
  onViewModeChange: (mode: AppPreviewMode) => void;
  workspaceMode: AppWorkspaceMode;
  onWorkspaceModeChange: (mode: AppWorkspaceMode) => void;
  workspacePanel: AppWorkspacePanel;
  /** Data & code side panel is open beside the app (the bar itself stays in preview layout). */
  dataPanelOpen?: boolean;
  onWorkspacePanelChange: (panel: AppWorkspacePanel) => void;
  linkedJobCount?: number;
  onTrackPullComplete?: () => void;
  /** After an inline rename from the title. */
  onTitleChange?: (title: string) => void;
  onRefreshPreview?: () => void;
  /** False when preview tab is backgrounded (LRU keep-alive). Pauses sync polling. */
  previewTabVisible?: boolean;
  /** True after the local preview iframe shell has loaded — sync checks wait for this. */
  previewShellLoaded?: boolean;
  onOpenDependencyApp?: (appId: string, title?: string) => void;
  /** "Job failing" chip: open that job in the Data & code panel. */
  onOpenFailingJob?: (jobId: string) => void;
  /** Share bar v2: open the Settings panel (code, data, jobs) at a section. */
  onOpenSettings?: (target: "jobs" | "code" | "data" | "settings") => void;
  /** Share bar v2: the view the pill is on, so the iframe can show it. */
  /** view = what the iframe shows; chosen = what the user clicked (Pen follows this: Live data vs Preview data). */
  onActiveViewChange?: (view: PillView, chosen: PillView) => void;
  /** 8d: the proposal being tried in Preview (null = your own changes). */
  onProposalPreviewChange?: (requestId: string | null, title?: string) => void;
}

function sharePrefsOptions(cloud: CloudPublishControls): {
  requireSignIn?: boolean;
  perUserIsolation?: boolean;
  allowedUserIds?: string[];
  allowedEmails?: string[];
  allowedEmailDomains?: string[];
} {
  return {
    requireSignIn: cloud.sharePrefs?.requireSignIn,
    perUserIsolation: cloud.sharePrefs?.perUserIsolation,
    // Presence of this list is what makes loginAccess "team" read back as
    // audience "people" rather than "anyone in my workspace".
    allowedUserIds: cloud.sharePrefs?.allowedUserIds,
    allowedEmails: cloud.sharePrefs?.allowedEmails,
    allowedEmailDomains: cloud.sharePrefs?.allowedEmailDomains,
  };
}

function requireSignInFromModel(model: ShareAudienceModel): boolean {
  if (model.audience === "public") {
    return model.requireSignIn === true;
  }
  if (model.audience === "link") {
    return model.requireSignIn !== false;
  }
  return true;
}

interface ShareSheetProps {
  title: string;
  /** Sits beside the title — the link is what most visits to this sheet want. */
  headerAside?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  /** Wider layout for contribution review cards. */
  wide?: boolean;
}

function ShareSheet({
  title,
  headerAside,
  onClose,
  children,
  wide = false,
}: ShareSheetProps) {
  return createPortal(
    <div className="share-sheet__backdrop" role="presentation" onClick={onClose}>
      <div
        className={`share-sheet${wide ? " share-sheet--wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-sheet-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="share-sheet__header">
          <h3 id="share-sheet-title" className="share-sheet__title">
            {title}
          </h3>
          {headerAside}
          <button
            type="button"
            className="share-sheet__close"
            aria-label="Close"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function publishErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return `Publish failed: ${message}`.slice(0, 400);
}

export function MiniAppPublishBar({
  appId,
  appTitle,
  cloud,
  cloudLineage = null,
  viewMode,
  onViewModeChange,
  workspaceMode,
  onWorkspaceModeChange,
  workspacePanel,
  onWorkspacePanelChange,
  dataPanelOpen = false,
  linkedJobCount = 0,
  onTrackPullComplete,
  onRefreshPreview,
  previewTabVisible = true,
  previewShellLoaded = true,
  onOpenDependencyApp,
  onOpenFailingJob,
  onOpenSettings,
  onTitleChange,
  onActiveViewChange,
  onProposalPreviewChange,
}: MiniAppPublishBarProps) {
  const [shareOpen, setShareOpen] = useState(false);
  /** Lets the missing-key chip open Share straight on the keys step. */
  const [shareInitialStep, setShareInitialStep] = useState<ShareStepId | null>(null);
  /** Open Share at the Community listing's Gallery step (from the status chip). */
  const [shareGallery, setShareGallery] = useState(false);
  const [keysCheckToken, setKeysCheckToken] = useState(0);
  /** Propose has its own sheet. It used to open Share and scroll to the
   *  contribute form, but Share opens on "1. Who can access your copy" with a
   *  "Publish your copy" banner — so asking to send edits upstream landed you
   *  in the flow for putting your fork on the web, a different action. */
  const [proposeOpen, setProposeOpen] = useState(false);
  /** The ▾ half of the Publish split button on a shared fork. */
  const [proposeMenuOpen, setProposeMenuOpen] = useState(false);
  const proposeMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!proposeMenuOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (!proposeMenuRef.current?.contains(ev.target as Node)) {
        setProposeMenuOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setProposeMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [proposeMenuOpen]);
  const [contributionsOpen, setContributionsOpen] = useState(false);
  /** Team-data copies: read-only (or Admin) "Who has access" for the source app. */
  const [accessOpen, setAccessOpen] = useState(false);
  const [audience, setAudience] = useState<ShareAudience>("private");
  const [permission, setPermission] = useState<SharePermission>("write");
  // Audience "people": the picked allowlist plus the roster it is picked from.
  const [allowedUserIds, setAllowedUserIds] = useState<string[]>([]);
  const [allowedEmails, setAllowedEmails] = useState<string[]>([]);
  const [allowedEmailDomains, setAllowedEmailDomains] = useState<string[]>([]);
  const [workspacePeople, setWorkspacePeople] = useState<SharePeopleMember[]>([]);
  const [workspacePeopleLoading, setWorkspacePeopleLoading] = useState(false);
  const [workspaceSelfId, setWorkspaceSelfId] = useState<string | null>(null);
  const workspacePeopleLoadedRef = useRef(false);

  /**
   * Fetch the roster lazily — only when "Specific people" is actually chosen.
   * Loading every workspace member just to render four radio buttons would tax
   * every share sheet for a mode most apps never use.
   */
  const ensureWorkspacePeople = async () => {
    if (workspacePeopleLoadedRef.current || workspacePeopleLoading) return;
    workspacePeopleLoadedRef.current = true;
    setWorkspacePeopleLoading(true);
    try {
      const result = await window.electronAPI.papr.listWorkspaceMembers();
      if (result.success) {
        setWorkspaceSelfId(result.currentUserId ?? null);
        setWorkspacePeople(
          (result.members ?? []).map((member) => ({
            userId: member.user.objectId,
            displayName: member.user.displayName,
            email: member.user.email,
            imageUrl: member.user.profileImageUrl,
          })),
        );
      } else {
        // Allow a retry — a failed load must not permanently empty the picker.
        workspacePeopleLoadedRef.current = false;
      }
    } catch {
      workspacePeopleLoadedRef.current = false;
    } finally {
      setWorkspacePeopleLoading(false);
    }
  };
  const [requireSignIn, setRequireSignIn] = useState(true);
  const [perUserIsolation, setPerUserIsolation] = useState(false);
  const [webSyncPopoverOpen, setWebSyncPopoverOpen] = useState(false);
  const webSyncAnchorRef = useRef<HTMLDivElement>(null);
  const [publishReviewOpen, setPublishReviewOpen] = useState(false);
  /** First publish: confirm name, description and cover before going live. */
  const [publishInfoOpen, setPublishInfoOpen] = useState(false);
  /** More → App info: edit name, description and cover any time. */
  const [appInfoOpen, setAppInfoOpen] = useState<false | "details" | "gallery">(false);
  // Discover → "Edit page" on an app you own lands here, on App info.
  useEffect(() => {
    if (takeAppInfoRequest(appId)) setAppInfoOpen("details");
    const on = (e: Event) => {
      if ((e as CustomEvent<{ appId?: string }>).detail?.appId === appId && takeAppInfoRequest(appId)) setAppInfoOpen("details");
    };
    window.addEventListener(APP_INFO_REQUEST_EVENT, on);
    return () => window.removeEventListener(APP_INFO_REQUEST_EVENT, on);
  }, [appId]);
  // Gallery progress rides on the status chip (no toast): "Gallery 2 of 4", then "Review gallery".
  const galleryTail = galleryProgress(useDemoStatus(appId));
  const publishInfoConfirmedRef = useRef(false);
  const webSyncPopoverRef = useRef<HTMLDivElement>(null);
  const [webSyncPopoverPos, setWebSyncPopoverPos] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const [shareSyncNotice, setShareSyncNotice] = useState<string | null>(null);
  const applyingSharingRef = useRef(false);
  const [compatReport, setCompatReport] = useState<CloudCompatibilityReport | null>(
    cloud.compatibility,
  );
  const [readiness, setReadiness] = useState<CloudPublishReadinessReport | null>(
    null,
  );
  const [compatLoading, setCompatLoading] = useState(false);
  const [, setReadinessLoading] = useState(false);
  const [needsDesktopAck, setNeedsDesktopAck] = useState(false);
  useEffect(() => {
    if (!publishReviewOpen) return;
    setCompatLoading(true);
    void fetchCloudCompatibility(appId)
      .then(setCompatReport)
      .catch(() => {
        if (cloud.compatibility) setCompatReport(cloud.compatibility);
      })
      .finally(() => setCompatLoading(false));
  }, [publishReviewOpen, appId, cloud.compatibility]);
  /** Post-publish nudge on the Propose ▾ only — no strip under the bar. */
  const [proposeNudgeMessage, setProposeNudgeMessage] = useState<string | null>(
    null,
  );
  const prevMergeRequiredRef = useRef(false);
  const [upstreamPulling, setUpstreamPulling] = useState(false);
  /** Result of the last Update — what the pull changed, or why it failed.
   *  CloudUpstreamBar used to own this feedback; folding it in means the bar
   *  has to report it, or Update becomes a button with no visible outcome. */
  const [upstreamNotice, setUpstreamNotice] = useState<{
    tone: "ok" | "warn" | "bad";
    message: string;
  } | null>(null);

  const {
    status: webSyncStatus,
    loading: webSyncLoading,
    refreshing: webSyncRefreshing,
    pushing: webSyncPushing,
    pulling: webSyncPulling,
    applyingUpdates: webSyncApplyingUpdates,
    error: webSyncError,
    globalAutoUploadEnabled,
    pushNow: webSyncPushNow,
    pullUpdates: webSyncPullUpdates,
    checkStatus: webSyncCheckStatus,
    lastCheckedAt: webSyncLastCheckedAt,
    publisherUpdatesAvailable: webSyncPublisherUpdatesAvailableRaw,
    publisherHeldFiles: webSyncPublisherHeldFiles,
    updatesPaused: webSyncUpdatesPausedRaw,
    refresh: webSyncRefresh,
  } = useAppCloudSyncStatus(appId, {
    enabled: workspaceMode === "preview",
    previewTabVisible,
    previewShellLoaded,
  });

  const guardedWebSyncPushNow = useCallback(async () => {
    if (!requestPaprCloudFeature("publish_share")) {
      return;
    }
    // Pull first (like a git pull before push): if the web copy has changes this
    // desktop doesn't, bring them in before uploading. Overlapping files stop
    // the publish and open the Sync panel for Keep mine / Take theirs.
    // Ask the web right now, not the last 5-minute check: another Admin or a
    // Maintainer's merge may have landed since (roles plan §4 rule 1).
    const webAhead =
      webSyncStatus?.gitUpdatesAvailable === true ||
      (await fetchWebIsAhead(appId, cloudLineage?.mode === "track"));
    if (webAhead) {
      const clean = await webSyncPullUpdates();
      if (!clean) {
        setWebSyncPopoverOpen(true);
        return;
      }
    }
    await webSyncPushNow();
  }, [webSyncPushNow, webSyncPullUpdates, webSyncStatus?.gitUpdatesAvailable, appId, cloudLineage?.mode]);

  // Kept for the overflow menu's upload-mode row; the v7 panel doesn't explain it.
  void resolveEffectiveAutoUpload(cloud.uploadMode, globalAutoUploadEnabled);

  // Review + failed live on the status chip and Sync panel — not a second strip.
  useEffect(() => {
    const mergeRequired = webSyncStatus?.gitRemoteRequiresReview === true;
    if (mergeRequired && !prevMergeRequiredRef.current) {
      setWebSyncPopoverOpen(true);
    }
    prevMergeRequiredRef.current = mergeRequired;
  }, [webSyncStatus?.gitRemoteRequiresReview]);

  // Post-publish propose offer (shared forks). Right after publishing your copy
  // is when proposing upstream is most likely wanted, and the ▾ is easy to
  // miss — so it is offered once, on a clean finish only. A failed or blocked
  // push disarms it rather than inviting you to propose work that never landed.
  const proposeOfferArmedRef = useRef(false);
  const prevPushingRef = useRef(false);
  useEffect(() => {
    const finished = prevPushingRef.current && !webSyncPushing;
    prevPushingRef.current = webSyncPushing;
    if (!proposeOfferArmedRef.current) return;
    if (webSyncError) {
      proposeOfferArmedRef.current = false;
      return;
    }
    if (!finished) return;
    proposeOfferArmedRef.current = false;
    if (!cloudLineage || !isTrackCollaborator) return;
    setProposeNudgeMessage(
      `Published to your copy. Propose these changes to ${cloudLineage.sourceSlug}?`,
    );
  }, [webSyncPushing, webSyncError]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setCompatReport(cloud.compatibility);
  }, [cloud.compatibility]);

  // MiniAppView is reused across app tabs — reset transient UI when switching apps
  // so one app's publish/upload does not lock another app's share sheet.
  useEffect(() => {
    setShareOpen(false);
    setShareSyncNotice(null);
    applyingSharingRef.current = false;
    setNeedsDesktopAck(false);
    setPublishReviewOpen(false);
    setWebSyncPopoverOpen(false);
    setProposeNudgeMessage(null);
    setContributionsOpen(false);
    prevMergeRequiredRef.current = false;
    const model = publishPrefsToAudienceModel(
      cloud.loginAccess,
      cloud.externalLink,
      cloud.codeAccess,
      sharePrefsOptions(cloud),
    );
    setAudience(model.audience);
    setPermission(model.permission);
    setRequireSignIn(requireSignInFromModel(model));
    setPerUserIsolation(model.perUserIsolation === true);
    setAllowedUserIds(model.allowedUserIds ?? []);
    setAllowedEmails(model.allowedEmails ?? []);
    setAllowedEmailDomains(model.allowedEmailDomains ?? []);
    if (model.audience === "people") {
      // Names have to resolve before the saved allowlist can be rendered as
      // chips rather than raw ids.
      void ensureWorkspacePeople();
    }
  }, [appId]); // eslint-disable-line react-hooks/exhaustive-deps -- cloud.* read only on app switch

  useEffect(() => {
    // v9 rows show names for the owner and every person, so load the roster
    // whenever the sheet opens (the older sheet only needed it for "Specific people").
    if (shareOpen) void ensureWorkspacePeople();
    if (!shareOpen) {
      setShareSyncNotice(null);
      setReadiness(null);
      return;
    }
    setCompatLoading(true);
    setReadinessLoading(true);
    void fetchCloudCompatibility(appId)
      .then(setCompatReport)
      .catch(() => {
        if (cloud.compatibility) setCompatReport(cloud.compatibility);
      })
      .finally(() => setCompatLoading(false));
    void fetchCloudPublishReadiness(appId)
      .then(setReadiness)
      .catch(() => setReadiness(null))
      .finally(() => setReadinessLoading(false));
  }, [shareOpen, appId, cloud.compatibility]);

  // Keep share toggles aligned with loaded publish prefs (including after async
  // fetch), not only while the sheet is open.
  useEffect(() => {
    if (applyingSharingRef.current) return;
    const model = publishPrefsToAudienceModel(
      cloud.loginAccess,
      cloud.externalLink,
      cloud.codeAccess,
      sharePrefsOptions(cloud),
    );
    setAudience(model.audience);
    setPermission(model.permission);
    setRequireSignIn(requireSignInFromModel(model));
    setPerUserIsolation(model.perUserIsolation === true);
    setAllowedUserIds(model.allowedUserIds ?? []);
    setAllowedEmails(model.allowedEmails ?? []);
    setAllowedEmailDomains(model.allowedEmailDomains ?? []);
    if (model.audience === "people") {
      // Names have to resolve before the saved allowlist can be rendered as
      // chips rather than raw ids.
      void ensureWorkspacePeople();
    }
  }, [
    appId,
    cloud.loginAccess,
    cloud.externalLink,
    cloud.codeAccess,
    cloud.sharePrefs?.requireSignIn,
    cloud.sharePrefs?.perUserIsolation,
    cloud.sharePrefs?.allowedUserIds,
    cloud.sharePrefs?.allowedEmails,
    cloud.sharePrefs?.allowedEmailDomains,
  ]);

  useEffect(() => (shareOpen ? onOpenAppTable(appId, () => setShareOpen(false)) : undefined), [shareOpen, appId]);

  useEffect(() => {
    if (!shareOpen) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShareOpen(false);
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [shareOpen]);

  const updateWebSyncPopoverPos = useCallback(() => {
    const anchor = webSyncAnchorRef.current;
    if (!anchor) {
      setWebSyncPopoverPos(null);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    setWebSyncPopoverPos({ top: rect.bottom + 8, left: rect.left });
  }, []);

  useEffect(() => {
    if (!webSyncPopoverOpen) {
      setWebSyncPopoverPos(null);
      return;
    }
    updateWebSyncPopoverPos();
    window.addEventListener("resize", updateWebSyncPopoverPos);
    window.addEventListener("scroll", updateWebSyncPopoverPos, true);
    return () => {
      window.removeEventListener("resize", updateWebSyncPopoverPos);
      window.removeEventListener("scroll", updateWebSyncPopoverPos, true);
    };
  }, [webSyncPopoverOpen, updateWebSyncPopoverPos]);

  useEffect(() => {
    if (!webSyncPopoverOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        webSyncAnchorRef.current?.contains(target) ||
        webSyncPopoverRef.current?.contains(target)
      ) {
        return;
      }
      setWebSyncPopoverOpen(false);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setWebSyncPopoverOpen(false);
    };
    const timer = window.setTimeout(() => {
      window.addEventListener("mousedown", onPointerDown);
    }, 0);
    window.addEventListener("keydown", onEscape);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onEscape);
    };
  }, [webSyncPopoverOpen]);

  useEffect(() => {
    if (workspaceMode !== "preview") {
      setWebSyncPopoverOpen(false);
    }
  }, [workspaceMode]);

  const buildShareModel = (
    nextAudience: ShareAudience,
    nextPermission: SharePermission,
    nextRequireSignIn: boolean,
    nextPerUserIsolation: boolean,
    nextAllowedUserIds: string[] = allowedUserIds,
    nextAllowedEmails: string[] = allowedEmails,
    nextAllowedEmailDomains: string[] = allowedEmailDomains,
  ): ShareAudienceModel => {
    const signInApplies = nextAudience === "link" || nextAudience === "public";
    const isolationApplies =
      nextAudience === "team" ||
      nextAudience === "people" ||
      (signInApplies && nextRequireSignIn);
    return {
      audience: nextAudience,
      permission: nextPermission,
      ...(signInApplies ? { requireSignIn: nextRequireSignIn } : {}),
      ...(isolationApplies ? { perUserIsolation: nextPerUserIsolation } : {}),
      // Sent only for "people" so switching away clears the allowlist instead
      // of leaving a stale one to be silently re-applied later.
      ...(nextAudience === "people"
        ? {
            allowedUserIds: nextAllowedUserIds,
            allowedEmails: nextAllowedEmails,
            allowedEmailDomains: nextAllowedEmailDomains,
          }
        : {}),
    };
  };

  const applySharing = async (
    nextAudience: ShareAudience,
    nextPermission: SharePermission,
    nextRequireSignIn = requireSignIn,
    nextPerUserIsolation = perUserIsolation,
    nextAllowedUserIds = allowedUserIds,
    nextAllowedEmails = allowedEmails,
    nextAllowedEmailDomains = allowedEmailDomains,
    publishOptions?: { acknowledgeDesktopOnly?: boolean },
  ): Promise<{ published: boolean }> => {
    setAudience(nextAudience);
    setPermission(nextPermission);
    if (nextAudience === "link" || nextAudience === "public") {
      setRequireSignIn(nextRequireSignIn);
    }
    if (
      nextAudience === "team" ||
      nextAudience === "people" ||
      ((nextAudience === "link" || nextAudience === "public") && nextRequireSignIn)
    ) {
      setPerUserIsolation(nextPerUserIsolation);
    }
    const model =
      nextAudience === "private"
        ? buildShareModel(
            "private",
            "read",
            nextRequireSignIn,
            nextPerUserIsolation,
            nextAllowedUserIds,
            nextAllowedEmails,
            nextAllowedEmailDomains,
          )
        : buildShareModel(
            nextAudience,
            nextPermission,
            nextRequireSignIn,
            nextPerUserIsolation,
            nextAllowedUserIds,
            nextAllowedEmails,
            nextAllowedEmailDomains,
          );
    if (
      model.audience !== "private" &&
      !isPermissionAvailable(model.audience, model.permission)
    ) {
      return { published: false };
    }

    applyingSharingRef.current = true;
    setShareSyncNotice("Saving sharing settings…");
    try {
      await cloud.updateSharing(model, publishOptions);
      const needsCodeUpload = audienceModelNeedsInitialCodeUpload(model, cloud.live);
      if (needsCodeUpload) {
        setShareSyncNotice("Publishing app code and databases to the web…");
        await guardedWebSyncPushNow();
      }
      return { published: needsCodeUpload };
    } catch (err) {
      if (err instanceof CloudPublishBlockedError) {
        cloud.clearError();
        setCompatReport(err.compatibility);
        setNeedsDesktopAck(true);
        setPublishReviewOpen(true);
        return { published: false };
      }
      throw err;
    } finally {
      applyingSharingRef.current = false;
      setShareSyncNotice(null);
    }
  };

  const appliedModel = publishPrefsToAudienceModel(
    cloud.loginAccess,
    cloud.externalLink,
    cloud.codeAccess,
    sharePrefsOptions(cloud),
  );
  const appliedRequireSignIn = requireSignInFromModel(appliedModel);
  const appliedPerUserIsolation = appliedModel.perUserIsolation === true;
  const appliedAllowedUserIds = appliedModel.allowedUserIds ?? [];
  const appliedAllowedEmails = appliedModel.allowedEmails ?? [];
  const appliedAllowedEmailDomains = appliedModel.allowedEmailDomains ?? [];

  const stringListsEqual = (a: string[], b: string[]) =>
    a.length === b.length && a.every((value) => b.includes(value));

  const hasSharingDraftChanges =
    audience !== appliedModel.audience ||
    permission !== appliedModel.permission ||
    ((audience === "link" || audience === "public") &&
      requireSignIn !== appliedRequireSignIn) ||
    // Order is meaningful to the reader but not to access, so compare as a set.
    (audience === "people" &&
      (!stringListsEqual(allowedUserIds, appliedAllowedUserIds) ||
        !stringListsEqual(allowedEmails, appliedAllowedEmails) ||
        !stringListsEqual(
          allowedEmailDomains,
          appliedAllowedEmailDomains,
        ))) ||
    perUserIsolation !== appliedPerUserIsolation;

  // "Specific people" with no allowlist collapses to plain "team" in the
  // share model — i.e. the entire workspace, the exact opposite of the intent.
  const peopleAllowlistEmpty =
    audience === "people" &&
    !shareAudienceHasPeopleRestriction({
      allowedUserIds,
      allowedEmails,
      allowedEmailDomains,
    });

  const isTrackCollaborator = cloudLineage?.mode === "track";
  const cloudPublishFailedEarly = Boolean(cloud.errorDetail) && !needsDesktopAck;
  // v5: the data decides the button. Only a linked team copy on the team's
  // live data proposes; every other copy is the user's own and publishes to
  // its own link (proposing is one step away, on the split caret).
  const copyAxes = cloudLineage ? copyAxesFromLineage(cloudLineage) : null;
  const onTeamData = copyAxes?.link === "linked" && copyAxes.dataMode === "team";
  /** "Mine" keys missing from the owner's keychain — a status, not a setting.
   *  Only the owner of a live app pays for "Mine", so only they see it. */
  const missingKeys = useMissingAppKeys(
    appId,
    cloud.live && !onTeamData,
    keysCheckToken,
  );
  const missingTone = missingKeysTone(missingKeys);
  // A plain fork (mode "fork") is fully the user's own app: no Propose, no
  // "In sync with publisher", no "Update from publisher". Only collaborators
  // (track) stay linked to the publisher. The fork mark by the title still
  // says where it came from.
  const webSyncPublisherUpdatesAvailable =
    isTrackCollaborator && webSyncPublisherUpdatesAvailableRaw === true;
  // Whether a collaborator has anything to propose: local files vs the last
  // upstream sync snapshot. null = unknown (older installs), which never
  // blocks Propose. Re-checked when the file watcher reports a change, after
  // an upstream pull, and when the Propose sheet closes.
  const [collabLocalEdits, setCollabLocalEdits] = useState<boolean | null>(null);
  // Local edits that differ from what the last proposal sent.
  const [collabUnproposed, setCollabUnproposed] = useState<boolean | null>(null);
  // Copy to workspace: same dialog as the Apps page card menu.
  const papr = usePaprNamespace();
  const [copyToWorkspaceOpen, setCopyToWorkspaceOpen] = useState(false);
  const [duplicateNameOpen, setDuplicateNameOpen] = useState(false);
  const [duplicateError, setDuplicateError] = useState<string | null>(null);
  const [currentOrganizationId, setCurrentOrganizationId] = useState<string | null>(null);
  useEffect(() => {
    if (!copyToWorkspaceOpen) return;
    let cancelled = false;
    void window.electronAPI.papr.getActiveWorkspace().then((ws) => {
      if (!cancelled) {
        setCurrentOrganizationId(ws.success ? (ws.pointer?.organizationId ?? null) : null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [copyToWorkspaceOpen]);
  const [collabEditsTick, setCollabEditsTick] = useState(0);
  // A proposal sent from anywhere (agent tool, another tab) re-reads the chip.
  useEffect(() => {
    const onBroadcast = (event: Event) => {
      const d = (event as CustomEvent).detail as
        | { type?: string; data?: { appId?: string } }
        | undefined;
      if (d?.type !== "cloud-sync:items-stale") return;
      if (d.data?.appId && d.data.appId !== appId) return;
      setCollabEditsTick((n) => n + 1);
    };
    window.addEventListener("gateway-broadcast", onBroadcast);
    return () => window.removeEventListener("gateway-broadcast", onBroadcast);
  }, [appId]);
  useEffect(() => {
    if (!isTrackCollaborator) return;
    let cancelled = false;
    void fetchTrackLocalEdits(appId).then((r) => {
      if (cancelled) return;
      setCollabLocalEdits(r.known ? r.files.length > 0 : null);
      setCollabUnproposed(
        r.known ? (r.unproposed ?? r.files).length > 0 : null,
      );
    });
    return () => {
      cancelled = true;
    };
  }, [appId, isTrackCollaborator, collabEditsTick, webSyncStatus?.hasLocalChanges, proposeOpen]);
  const [latestProposalStatus, setLatestProposalStatus] =
    useState<CollaboratorLatestProposalStatus | null>(null);
  useEffect(() => {
    if (!isTrackCollaborator) {
      setLatestProposalStatus(null);
      return;
    }
    let cancelled = false;
    void listSentProposals(appId).then((rows) => {
      if (cancelled) return;
      // Superseded rows are history; the newest live proposal drives the chip.
      const newest = rows.find((r) => r.status !== "superseded");
      setLatestProposalStatus(collaboratorProposalStatusFromSent(newest));
    });
    return () => {
      cancelled = true;
    };
  }, [appId, isTrackCollaborator, proposeOpen, collabEditsTick]);
  const upstreamWebUrl =
    isTrackCollaborator && cloudLineage
      ? buildUpstreamPublishedWebUrl({
          sourceNamespaceId: cloudLineage.sourceNamespaceId,
          sourceSlug: cloudLineage.sourceSlug,
        })
      : null;
  const upstreamPreviewUrl =
    isTrackCollaborator && cloudLineage
      ? buildUpstreamCloudPreviewUrl({
          sourceNamespaceId: cloudLineage.sourceNamespaceId,
          sourceSlug: cloudLineage.sourceSlug,
        })
      : null;

  const webDisplayUrl = onTeamData
    ? upstreamWebUrl
    : cloud.publishedWebUrl ?? cloud.shareUrl;
  const copyUrl = onTeamData
    ? upstreamWebUrl
    : cloud.externalLinkUrl ?? cloud.loginUrl ?? webDisplayUrl;
  // "Linked to a publisher" — collaborators only. Plain forks behave as owned apps.
  const isFork = isTrackCollaborator;

  // Inbox follows published prefs (`cloud.codeAccess`), not draft `permission`
  // state — that defaults to "write" and only synced while Share was open.
  // Roles plan §6: Maintainers and Admins review proposals from their copy too.
  const [sourceRole, setSourceRole] = useState<SourceAppRole | null>(null);
  useEffect(() => {
    if (!isFork) {
      setSourceRole(null);
      return;
    }
    let cancelled = false;
    void fetchSourceAppRole(appId).then((r) => !cancelled && setSourceRole(r));
    return () => {
      cancelled = true;
    };
  }, [appId, isFork]);
  // v9: "Published by Shawkat · Fix chart labels" in the status dialog,
  // replacing the old "Changes published to your app" notification.
  const [lastMerge, setLastMerge] = useState<LastMerge | null>(null);
  useEffect(() => {
    if (!webSyncPopoverOpen) return;
    let cancelled = false;
    void fetchLastMerge(appId).then((m) => !cancelled && setLastMerge(m));
    if (!workspacePeopleLoadedRef.current) void ensureWorkspacePeople();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appId, webSyncPopoverOpen]);
  const lastMergeByline = lastMerge
    ? formatMergeByline(lastMerge, workspacePeople)
    : null;
  const reviewsAsCopy =
    isFork && (sourceRole === "maintainer" || sourceRole === "admin");
  const showOwnerChangeRequests =
    (cloud.live && cloud.codeAccess === "install" && !isFork) || reviewsAsCopy;

  const incomingChanges = useIncomingCloudChangeRequests(
    !showOwnerChangeRequests
      ? null
      : reviewsAsCopy
        ? (cloudLineage?.sourceAppId ?? null)
        : appId,
  );

  const contributionKind = contributionAudienceKind(audience, cloud.live);
  const contributionCopy = contributionPanelCopy(contributionKind);

  // Always show the inbox for published owners with code sharing — not only when
  // the fetch returns pending rows (errors, preparing uploads, or a cleared list
  // would otherwise remove the only entry point after we dropped auto-open).
  const showContributionsInbox = showOwnerChangeRequests;
  // Reviewing from a copy: this copy's own proposals aren't "waiting for review"
  // by you (Preview already shows them as Your changes), so they're not in the
  // badge, the review list, or the Preview switcher.
  const othersProposals = incomingChanges.open.filter((r) => r.installedAppId !== appId);
  const contributionsBadgeCount = othersProposals.length;

  const takeOffWeb = () => {
    void cloud.unpublish();
    setShareOpen(false);
  };

  const canOpenWebPreview = onTeamData
    ? !!upstreamPreviewUrl
    : cloud.live && !!cloud.publishedPreviewUrl;
  // Chip stays calm until a user-initiated or in-flight refresh — not hook
  // `loading` on tab open before the first /api/sync/items round-trip.
  const webSyncTooltip = formatWebSyncStatusTooltip(webSyncStatus, {
    error: webSyncError,
    refreshing: webSyncRefreshing,
  });
  const webSyncState = webSyncVisualState(webSyncStatus, {
    error: webSyncError,
    pushing: webSyncPushing,
    pulling: webSyncPulling,
    refreshing: webSyncRefreshing,
  });
  // v5: one resolver for every installed copy. Chip, primary kind and badge
  // all come from resolveCopyBar(deriveCopyState(...)); nothing else in the
  // bar decides them for a copy.
  const copyBar = cloudLineage
    ? resolveCopyBar(
        deriveCopyState(cloudLineage, {
          live: cloud.live,
          hasLocalEdits: collabLocalEdits,
          hasUnproposedEdits: collabUnproposed,
          hasUnpublishedEdits: webSyncStatus?.hasLocalChanges === true,
          publisherAhead: webSyncPublisherUpdatesAvailable,
          heldFiles: isTrackCollaborator ? webSyncPublisherHeldFiles.length : 0,
          updatesPaused: isTrackCollaborator ? webSyncUpdatesPausedRaw : null,
          pullState: upstreamPulling
            ? "pulling"
            : webSyncState === "action_required"
              ? "conflict"
              : "idle",
          lastPublishFailed: cloudPublishFailedEarly,
          proposal: latestProposalStatus ?? "none",
          busy: cloud.busy,
        }),
      )
    : null;
  const webSyncSpinning =
    webSyncPushing ||
    webSyncPulling ||
    webSyncApplyingUpdates ||
    webSyncRefreshing ||
    webSyncState === "syncing";
  const cloudPublishFailed =
    Boolean(cloud.errorDetail) && !needsDesktopAck;

  const publishBarStatus = resolvePublishBarStatus({
    live: cloud.live,
    loading: cloud.loading,
    refreshing: cloud.refreshing,
    syncEnabled: workspaceMode === "preview",
    webSyncState,
    webSyncSpinning,
    webSyncTooltip,
    cloudPublishFailed,
    cloudPublishErrorDetail: cloud.errorDetail,
  });

  // Re-render on a slow tick so the chip's age ("web checked 4 min ago") keeps
  // counting up while the tab sits open instead of freezing at its first value.
  const [, setChipAgeTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setChipAgeTick((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
  // Role, not view. Gating on viewMode split one lane across two surfaces: the
  // "Publisher has updates" chip and Update only existed in Web view, while
  // Propose only existed in Local view, so a fork never saw its full set on one
  // screen. A fork is a fork in both views — matches proposedBarV2.
  const forkWebPreview = workspaceMode === "preview" && isFork;
  // `cloud.live` means "your copy is published". A fresh fork has no share URL
  // of its own, so it read as an owner's Draft — wrong chip, Share hidden, and
  // a Publish button that duplicates Share my copy. For an unpublished fork the
  // meaningful relationship is with the publisher, not the web.
  const forkUnpublished = isFork && !cloud.live;
  // Local edits on an unpublished fork have exactly one destination — the
  // publisher — so they are "unpublished" until proposed. The file watcher
  // already knows this without a round trip; hard-coding "In sync with
  // publisher" here lied whenever you had edited anything.
  // v5: an unpublished copy on its own data is a draft like any owned app
  // (chip "Draft", primary Publish), not "Edits not proposed".
  const forkUnproposedEdits = false;
  // Where local edits go: a collaborator (track) or an unpublished fork sends
  // them upstream for review; publishing your own copy lives under Share.
  const proposeIsPrimary = copyBar?.primary.kind === "propose";
  // A shared fork has two destinations: its own web copy (the common case,
  // reversible — so the default click) and the publisher (occasional, lands
  // in someone else's queue — so one deliberate step away on the ▾). The two
  // halves have independent enabled states: right after you publish, Publish
  // has nothing left to send, which is exactly when Propose is most wanted.
  const showProposeSplit = isFork && !onTeamData && Boolean(cloudLineage);
  const openPropose = () => {
    setShareOpen(false);
    setProposeOpen(true);
  };
  const forkUpstreamChip = resolvePublishBarChipForForkUpstream({
    forkWebPreview,
    publisherUpdatesAvailable: webSyncPublisherUpdatesAvailable,
  });
  const publishBarChipBase = resolvePublishBarChipLabel({
    state: publishBarStatus.state,
    live: cloud.live,
    syncEnabled: workspaceMode === "preview",
    lastCheckedAt: webSyncLastCheckedAt,
    // "Just published" is a fresh-confirmation window: for ~2 minutes after a
    // publish the chip confirms that write, then falls back to the check age.
    lastPublishedAt: webSyncStatus?.lastUploadedAt ?? null,
    cloudPublishFailed,
    pulling: webSyncPulling,
  });
  const forkChipOverrides =
    forkUpstreamChip != null &&
    publishBarStatus.state !== "action_required" &&
    publishBarStatus.state !== "error";
  // Own-data copies keep the web-sync chip (Draft / Newer version on web /
  // Checking…) unless the copy resolver has something about the original to
  // say. Team-data copies always show the copy chip.
  const copyChipWins =
    copyBar != null &&
    (onTeamData ||
      (copyBar.chip.action != null &&
        copyBar.chip.action !== "publish" &&
        copyBar.chip.action !== "retry_publish") ||
      copyBar.chip.tone === "busy");
  const copyChipState = (tone: string): typeof publishBarStatus.state =>
    tone === "bad"
      ? "error"
      : tone === "warn"
        ? "warn"
        : tone === "info"
          ? "updates_available"
          : tone === "busy"
            ? "syncing"
            : "synced";
  const publishBarChip = copyChipWins && copyBar
    ? { label: copyBar.chip.label, showRefresh: false, tone: copyBar.chip.tone }
    : !copyBar && forkChipOverrides
    ? {
        label: forkUpstreamChip.label,
        showRefresh: false,
        tone: forkUpstreamChip.tone,
      }
    : forkUnproposedEdits
      ? { label: "Edits not proposed", showRefresh: false, tone: "warn" as const }
      : publishBarChipBase;
  const publishBarChipState = copyChipWins && copyBar
    ? copyChipState(copyBar.chip.tone)
    : !copyBar && forkChipOverrides
    ? forkUpstreamChip.state
    : forkUnproposedEdits
      ? ("warn" as const)
      : publishBarStatus.state;
  // Preview mode uses the chip for all web-sync states; draft publish failures
  // show the chip even in Files mode so "Failed to publish" is one click away.
  const chipSpeaks = workspaceMode === "preview" || cloudPublishFailed;
  // One phrasing for both modes. "Tracking" vs "Fork" asked the reader to know
  // the difference before the sentence told them anything; this says "Fork of
  // {slug}" either way and lets the actions differ.
  //
  // Rendered as a glyph beside the title rather than inline text: it spent the
  // widest run in the bar on a fact that never changes — you already know what
  // you installed. The mark carries the part that matters at a glance (this is
  // not your app) and the slug moves into the tooltip.
  // Applied audience, not the Share sheet draft: the mark states what is live.
  // Which mark an installed copy gets. Fork = your own app (branch glyph).
  // Collaborator on a team app = people; on a Community app = globe, same
  // marks the owner sees on their side of the same app.
  // sourceAudience is recorded at install; older installs fall back to the
  // database policy (shared = team, own data = Community).
  // Badge comes from the copy resolver: linked → origin (person = team,
  // globe = Community); detached → fork mark only.
  const copyBadge = copyBar?.badge ?? null;
  const lineageKind: "fork" | "team" | "people" | "community" | null = !cloudLineage || !copyBadge
    ? null
    : copyBadge.kind === "fork_mark"
      ? "fork"
      : copyBadge.icon === "globe"
        ? "community"
        : cloudLineage.sourceAudience === "people"
          ? "people"
          : "team";
  const ownDataTail = "Your own data. Publish puts your copy at its own link; you can still get updates and propose edits.";
  const lineageTitle = !cloudLineage
    ? null
    : lineageKind === "team"
      ? onTeamData
        ? `Team app from ${cloudLineage.sourceSlug}. You're on the team's data; your code edits go to the owner as proposals.`
        : `Your copy of ${cloudLineage.sourceSlug}'s team app. ${ownDataTail}`
      : lineageKind === "people"
      ? onTeamData
        ? `Shared with you by the owner of ${cloudLineage.sourceSlug}. You're on their data; code edits go as proposals.`
        : `Your copy of ${cloudLineage.sourceSlug}. ${ownDataTail}`
      : lineageKind === "community"
        ? `Your copy of ${cloudLineage.sourceSlug} from Community. ${ownDataTail}`
        : `Forked from ${cloudLineage.sourceSlug}. Your own app: your own data and code, not linked to the publisher's edits.`;
  const metaStatusText = (() => {
    if (chipSpeaks) return null;
    if (cloud.loading && !cloud.live) return "Checking…";
    return `${cloud.live ? "Live" : "Draft"} · ${cloud.statusLabel}${
      cloud.refreshing && cloud.live ? " · updating" : ""
    }`;
  })();
  const publishBarChipAction = resolvePublishBarChipAction({
    state: publishBarStatus.state,
    // An unpublished fork can still pull from its publisher — gating on
    // `live` alone hid "Update from publisher" on exactly those forks.
    live: cloud.live || isFork,
    syncEnabled: workspaceMode === "preview",
    pushing: webSyncPushing || Boolean(shareSyncNotice),
    pulling: webSyncPulling,
    pullingUpstream: upstreamPulling,
    publisherUpdatesAvailable: webSyncPublisherUpdatesAvailable,
    forkWebPreview,
  });
  const publishBarAction = resolvePublishBarPrimaryAction({
    state: publishBarStatus.state,
    hasLocalChanges: webSyncStatus?.hasLocalChanges === true,
    // Owner's data change waiting in Preview: the files are clean, but Publish
    // is how it reaches Live and the web, so the button must not be greyed.
    pendingDataChange: !copyBar && webSyncStatus?.pendingDataChange === true,
    live: cloud.live,
    syncEnabled: workspaceMode === "preview",
    pushing: webSyncPushing || Boolean(shareSyncNotice),
    pulling: webSyncPulling,
    pullingUpstream: upstreamPulling,
    publisherUpdatesAvailable: webSyncPublisherUpdatesAvailable,
    forkWebPreview,
  });
  const shareSheetBusy =
    cloud.busy || webSyncPushing || Boolean(shareSyncNotice);
  const publishBlockedByIntegrity = readiness?.ok === false;
  const shareLinkReady =
    cloud.live &&
    webSyncStatus?.overall === "synced" &&
    webSyncStatus?.publishStatus !== "not_web_ready" &&
    webSyncStatus?.publishStatus !== "drift" &&
    webSyncStatus?.publishStatus !== "error" &&
    !webSyncPushing &&
    !shareSyncNotice;

  const shareSyncBanner = (() => {
    // Update result outranks idle chatter: the user just changed local files
    // and the outcome is the only thing they are waiting to read.
    if (upstreamNotice) {
      return {
        tone: upstreamNotice.tone === "ok" ? ("success" as const) : ("warn" as const),
        message: upstreamNotice.message,
      };
    }
    if (isTrackCollaborator && webSyncUpdatesPausedRaw) {
      // Final answer from the publisher's side: say why and who can fix it.
      return {
        tone: "warn" as const,
        message: updatesPausedMessage(
          webSyncUpdatesPausedRaw.reason,
          cloudLineage?.sourceSlug ? `The publisher of ${cloudLineage.sourceSlug}` : "The publisher",
        ),
      };
    }
    if (cloud.errorDetail && !needsDesktopAck) {
      return {
        tone: "error" as const,
        message: "Failed to publish",
        detail: cloud.errorDetail,
      };
    }
    if (shareSyncNotice) {
      return { tone: "info" as const, message: shareSyncNotice };
    }
    if (cloud.busy) {
      return { tone: "info" as const, message: "Saving sharing settings…" };
    }
    if (webSyncPushing) {
      return {
        tone: "info" as const,
        message: "Publishing app code and databases to the web…",
      };
    }
    // Upload progress and sync problems live in the status dot by the
    // Publish button, not here — the Share sheet is about who has access.
    // No success banner. The link sitting in the header already proves the app
    // is live, and a banner saying so pushes the actual controls down to
    // announce the absence of a problem. Banners are for exceptions.
    return null;
  })();

  const handleWebPreviewClick = () => {
    setWebSyncPopoverOpen(false);
    if (canOpenWebPreview) {
      onViewModeChange("published");
    }
  };

  const handleWebSyncDotClick = () => {
    setWebSyncPopoverOpen((open) => !open);
  };

  // v7 status panel: what differs, loaded when the panel opens.
  const [panelCodeChanges, setPanelCodeChanges] = useState<CodeChangeSet | null>(null);
  const [panelChangesTick, setPanelChangesTick] = useState(0);
  const [panelUpdatePreview, setPanelUpdatePreview] = useState<UpdatePreview | null>(null);
  const ownUpdateAvailable = !isTrackCollaborator && webSyncStatus?.gitUpdatesAvailable === true;
  const updateAvailable = webSyncPublisherUpdatesAvailable || ownUpdateAvailable ||
    (webSyncStatus?.updateConflictFiles?.length ?? 0) > 0;
  useEffect(() => {
    if (!webSyncPopoverOpen) return;
    let cancelled = false;
    void fetchLocalCodeChanges(appId).then((c) => !cancelled && setPanelCodeChanges(c));
    void panelChangesTick;
    if (updateAvailable) {
      const load = isTrackCollaborator
        ? pullTrackUpstream(appId, { dryRun: true }).then((r) => ({
            incoming: r.incoming ?? [],
            conflictFiles: r.conflictFiles,
          }))
        : previewOwnUpdate(appId);
      void load.then((p) => !cancelled && setPanelUpdatePreview(p)).catch(() => {});
    } else {
      setPanelUpdatePreview(null);
    }
    return () => {
      cancelled = true;
    };
  }, [appId, webSyncPopoverOpen, updateAvailable, isTrackCollaborator, webSyncLastCheckedAt, collabEditsTick, panelChangesTick]);

  const failingJob = useAppFailingJob(appId);

  const handlePublishStatusChipClick = () => {
    // A failed publish opens the same status card as every other sync problem:
    // the reason, Publish again and Ask agent — not a separate dialog.
    if (cloudPublishFailed) {
      setWebSyncPopoverOpen(true);
      return;
    }
    if (
      copyBar?.chip.action === "view_proposal" ||
      copyBar?.chip.action === "see_decline" ||
      (onTeamData && copyBar?.chip.action === "propose")
    ) {
      setWebSyncPopoverOpen(false);
      openPropose();
      return;
    }
    handleWebSyncDotClick();
  };

  const handlePublishClick = async (): Promise<boolean> => {
    if (!cloud.live && !publishInfoConfirmedRef.current) {
      setPublishInfoOpen(true);
      return false;
    }
    if (needsDesktopAck) {
      setPublishReviewOpen(true);
      return false;
    }
    if (publishBlockedByIntegrity) {
      cloud.reportError(
        `Can't publish yet: ${(readiness?.errors ?? []).join("; ") || "the app's manifest points to missing files."}`,
      );
      return false;
    }
    if (!requestPaprCloudFeature("publish_share")) {
      return false;
    }
    setShareSyncNotice("Publishing to the web…");
    try {
      let published = cloud.live;
      if (hasSharingDraftChanges || !cloud.live) {
        const result = await applySharing(
          audience,
          permission,
          requireSignIn,
          perUserIsolation,
        );
        published = published || result.published;
      }
      if (!published) {
        await cloud.publish();
        setNeedsDesktopAck(false);
        setShareSyncNotice("Publishing app code and databases to the web…");
        await guardedWebSyncPushNow();
      }
      return true;
    } catch (err) {
      if (err instanceof CloudPublishBlockedError) {
        cloud.clearError();
        setCompatReport(err.compatibility);
        setNeedsDesktopAck(true);
        setPublishReviewOpen(true);
      } else {
        // Previously swallowed: the button looked like it did nothing.
        cloud.reportError(publishErrorMessage(err));
      }
      return false;
    } finally {
      setShareSyncNotice(null);
    }
  };

  /** Share on a draft publishes first, then opens the sheet. The first
   *  publish detours through App info (name/cover); its confirm handler
   *  already opens Share afterwards, so nothing more to do on that path. */
  const handleShareClick = async () => {
    if (cloud.live) {
      setShareOpen(true);
      return;
    }
    const ok = await handlePublishClick();
    if (ok) setShareOpen(true);
  };

  /** v6 Share: answers are walked through (who → what → keys) and saved once
   *  at the end — see shareEditFlow. Share is live-only; the bar's Publish is
   *  how an app gets on the web. */
  const sharingDraft: SharingDraft = {
    audience,
    permission,
    requireSignIn,
    perUserIsolation,
  };
  const showSharing = (next: SharingDraft) => {
    setAudience(next.audience);
    setPermission(next.permission);
    setRequireSignIn(next.requireSignIn);
    setPerUserIsolation(next.perUserIsolation);
  };
  const changeSharing = (patch: SharingPatch) => {
    if (shareSheetBusy) return;
    const next = resolveSharingPatch(sharingDraft, patch);
    showSharing(next);
    if (next.audience === "people") void ensureWorkspacePeople();
  };
  const changePeople = (ids: string[], emails: string[], domains: string[]) => {
    setAllowedUserIds(ids);
    setAllowedEmails(emails);
    setAllowedEmailDomains(domains);
  };
  const discardSharing = () => {
    showSharing({
      audience: appliedModel.audience,
      permission: appliedModel.permission,
      requireSignIn: appliedRequireSignIn,
      perUserIsolation: appliedPerUserIsolation,
    });
    changePeople(
      appliedAllowedUserIds,
      appliedAllowedEmails,
      appliedAllowedEmailDomains,
    );
  };
  const saveSharing = async (): Promise<boolean> => {
    // An empty "Specific people" list would save as the whole workspace.
    if (!cloud.live || !hasSharingDraftChanges || peopleAllowlistEmpty) {
      return false;
    }
    try {
      await applySharing(
        audience,
        permission,
        requireSignIn,
        perUserIsolation,
        allowedUserIds,
        allowedEmails,
        allowedEmailDomains,
      );
      return true;
    } catch (err) {
      cloud.reportError(publishErrorMessage(err));
      return false;
    }
  };
  const shareLinkHint =
    cloud.live && (copyUrl || webDisplayUrl) && !shareLinkReady
      ? cloud.externalLink !== "off" && !(copyUrl ?? "").includes("?t=")
        ? "Invite token appears once the upload finishes."
        : "May show \"not found\" until the upload finishes."
      : null;

  const handleConfirmDesktopPublish = () => {
    setShareSyncNotice("Publishing to the web…");
    // Re-apply the audience from the sheet (incl. the "specific people"
    // allowlist). cloud.publish() re-used the saved sharing, so confirming a
    // first publish silently dropped the people you had just added.
    void applySharing(
      audience,
      permission,
      requireSignIn,
      perUserIsolation,
      allowedUserIds,
      allowedEmails,
      allowedEmailDomains,
      { acknowledgeDesktopOnly: true },
    )
      .then(async (result) => {
        if (!result.published && !cloud.live) {
          await cloud.publish({ acknowledgeDesktopOnly: true });
          setShareSyncNotice("Publishing app code and databases to the web…");
          await guardedWebSyncPushNow();
        }
        setNeedsDesktopAck(false);
        setPublishReviewOpen(false);
      })
      .catch((err: unknown) => {
        if (err instanceof CloudPublishBlockedError) {
          cloud.clearError();
          setCompatReport(err.compatibility);
          setNeedsDesktopAck(true);
          setPublishReviewOpen(true);
        } else {
          cloud.reportError(publishErrorMessage(err));
        }
      })
      .finally(() => {
        setShareSyncNotice(null);
      });
  };

  const handleWebSyncPushOrPublish = async (pullFirst = false) => {
    // A new attempt replaces the last failure. Without this a live app kept
    // saying "Last publish failed" after a push that went through, because
    // the push path never touched the publish hook's error.
    if (cloud.live) cloud.clearError();
    // Team-data copies never publish (their code goes by proposal); push
    // keeps their shared rows flowing. Every other copy publishes itself.
    if (!cloud.live && onTeamData) {
      await guardedWebSyncPushNow();
      return;
    }
    if (!cloud.live) {
      await handlePublishClick();
      return;
    }
    // Web ahead + local edits: Updating… then Publishing…. A pull that hits
    // conflicts or fails stops here; the chip then shows what needs review.
    if (pullFirst) {
      const settled = await webSyncPullUpdates();
      if (!settled) return;
    }
    await guardedWebSyncPushNow();
  };

  /**
   * Pull from the publisher. Extracted from the old primary button so the chip
   * action can call it — a pull that silently rewrites local files needs to say
   * what it did, especially on conflicts where the user's edits were kept and
   * something still needs a decision.
   */
  const handleUpstreamPull = async (): Promise<boolean> => {
    setUpstreamPulling(true);
    setUpstreamNotice(null);
    let clean = false;
    try {
      const result = await pullTrackUpstream(appId);
      clean = result.conflictFiles.length === 0;
      setUpstreamNotice({
        tone: result.conflictFiles.length > 0 ? "warn" : "ok",
        message: formatTrackSyncSummary(result),
      });
      onTrackPullComplete?.();
      await webSyncRefresh(true);
    } catch (err) {
      setUpstreamNotice({
        tone: "bad",
        message: (err as Error).message.slice(0, 120),
      });
    } finally {
      setUpstreamPulling(false);
      setCollabEditsTick((n) => n + 1);
    }
    return clean;
  };

  const handleDiscardEdits = async () => {
    const who = cloudLineage?.sourceSlug ?? "the publisher";
    if (!confirm(`Discard your code edits and go back to ${who}'s latest code? Your data is not touched.`)) return;
    setUpstreamPulling(true);
    try {
      const result = await discardTrackLocalEdits(appId);
      setUpstreamNotice({ tone: "ok", message: `Back on ${who}'s code. ${formatTrackSyncSummary(result)}` });
      onTrackPullComplete?.();
      await webSyncRefresh(true);
    } catch (err) {
      setUpstreamNotice({ tone: "bad", message: (err as Error).message.slice(0, 120) });
    } finally {
      setUpstreamPulling(false);
      setCollabEditsTick((n) => n + 1);
    }
  };

  const handleDetach = async () => {
    const who = cloudLineage?.sourceSlug ?? "the original";
    if (!confirm(`Detach from ${who}? You keep your copy and data, but won't get ${who}'s updates or be able to propose changes. This can't be undone.`)) return;
    try {
      await detachFromOriginal(appId);
      setUpstreamNotice({ tone: "ok", message: `Detached from ${who}. This copy is fully yours now.` });
      onTrackPullComplete?.();
      await webSyncRefresh(true);
    } catch (err) {
      setUpstreamNotice({ tone: "bad", message: (err as Error).message.slice(0, 120) });
    }
  };

  const handleDuplicateAsOwn = async (title: string) => {
    if (!cloudLineage) return;
    setUpstreamPulling(true);
    setDuplicateError(null);
    try {
      const copy = await duplicateAsOwnApp({
        namespaceId: cloudLineage.sourceNamespaceId,
        slug: cloudLineage.sourceSlug,
        title,
      });
      setDuplicateNameOpen(false);
      setUpstreamNotice({
        tone: "ok",
        message: `Created "${copy.title ?? "your copy"}" in Apps. It's yours to edit, publish and share.`,
      });
      onOpenDependencyApp?.(copy.appId, copy.title);
    } catch (err) {
      // Keep the dialog open and say why: the bar's notice only renders inside
      // the Share sheet, so failures here used to look like nothing happened.
      setDuplicateError(describeDuplicateError((err as Error).message));
    } finally {
      setUpstreamPulling(false);
    }
  };

  const handleShowInFinder = () => {
    void gateway
      .send("memory:open-folder", { folderPath: `~/Papr/apps/${appId}` })
      .catch(() => undefined);
  };

  /** Collaborator Propose: Updating… first when the publisher is ahead, then
   *  the Propose sheet. Conflicts stop before anything is sent. */
  const handleCollaboratorPropose = async () => {
    // Publisher ahead: get their changes first so the proposal sits on top.
    if (onTeamData && webSyncPublisherUpdatesAvailable) {
      const clean = await handleUpstreamPull();
      if (!clean) return;
    }
    openPropose();
  };

  /** Stale proposal: get the publisher's latest, then propose again (the new
   *  proposal replaces the old one). Overlapping files go to the agent. */
  const handleUpdateAndRepropose = async () => {
    setUpstreamPulling(true);
    setUpstreamNotice(null);
    try {
      const result = await pullTrackUpstream(appId);
      onTrackPullComplete?.();
      await webSyncRefresh(true);
      if (result.conflictFiles.length > 0) {
        setUpstreamNotice({
          tone: "warn",
          message: `Your edits overlap theirs in ${result.conflictFiles.join(", ")} — opened the agent to combine them.`,
        });
        openCloudSyncAgentChat(
          buildContributorProposalUpdateAgentPrompt({
            appId,
            sourceSlug: cloudLineage?.sourceSlug ?? "the publisher",
            conflictFiles: result.conflictFiles,
          }),
        );
        return;
      }
      setUpstreamNotice({
        tone: "ok",
        message: "Up to date with the publisher — send your proposal again.",
      });
      openPropose();
    } catch (err) {
      setUpstreamNotice({ tone: "bad", message: (err as Error).message.slice(0, 120) });
    } finally {
      setUpstreamPulling(false);
      setCollabEditsTick((n) => n + 1);
    }
  };

  const runCopyChipAction = (action: CopyChipAction | null) => {
    switch (action) {
      case "get_updates":
        void handleUpstreamPull();
        return;
      case "recheck_access":
        // Re-asks the server once. If access is back, this pulls and clears the
        // pause; if not, the notice says why (from the gateway's 403 message).
        void handleUpstreamPull().finally(() => void webSyncRefresh(true));
        return;
      case "update_and_repropose":
        void handleUpdateAndRepropose();
        return;
      case "review_conflicts":
        handleWebSyncDotClick();
        return;
      case "publish":
      case "retry_publish":
        void handleWebSyncPushOrPublish();
        return;
      case "propose":
      case "see_decline":
      case "view_proposal":
        openPropose();
        return;
      default:
        return;
    }
  };

  const toPanelTone = (tone: string): PanelTone =>
    (["ok", "warn", "bad", "info", "idle", "busy"].includes(tone) ? tone : "idle") as PanelTone;
  const syncPanel = buildSyncPanel({
    status: webSyncStatus,
    chip: { label: publishBarChip.label, tone: toPanelTone(String(publishBarChip.tone ?? "idle")) },
    codeDestination: onTeamData ? "propose" : "publish",
    codeChanges: panelCodeChanges
      ? panelCodeChanges.changes.filter((c) => !c.needsConfirm)
      : null,
    heldDeletes: panelCodeChanges?.changes.filter((c) => c.needsConfirm).map((c) => c.path),
    webOnly: panelCodeChanges?.webOnly,
    update: updateAvailable
      ? {
          source: isTrackCollaborator ? cloudLineage?.sourceSlug ?? "the original" : "the web",
          fromPublisher: isTrackCollaborator,
          preview: panelUpdatePreview,
        }
      : null,
    pushing: webSyncPushing || Boolean(shareSyncNotice),
    pulling: webSyncPulling || upstreamPulling,
    // A failed Publish (the request itself threw) shows here too, so there is
    // one card for every failure.
    error: webSyncError ?? (cloudPublishFailed ? cloud.errorDetail : null),
    live: cloud.live || onTeamData,
  });

  /** Two separate confirmations before anything leaves the web in bulk. */
  const confirmRemoval = (paths: string[], what: string): boolean => {
    const sample = paths.slice(0, 8).join("\n") + (paths.length > 8 ? `\n…and ${paths.length - 8} more` : "");
    if (!confirm(`${what}\n\n${sample}`)) return false;
    return confirm(`Are you sure? ${paths.length} file(s) will be removed. This can't be undone from Paprwork.`);
  };

  const approveWebRemoval = async (paths: string[], what: string) => {
    if (paths.length === 0 || !confirmRemoval(paths, what)) return;
    try {
      await confirmWebDeletes(appId, paths);
      setPanelChangesTick((n) => n + 1);
      await guardedWebSyncPushNow();
    } catch (err) {
      cloud.reportError((err as Error).message);
    }
  };

  /** Get updates; an update that removes more than 10 files asks twice first. */
  const getOwnUpdates = async (): Promise<boolean> => {
    const removing = (panelUpdatePreview?.incoming ?? []).filter((i) => i.change === "removed" && !i.conflict);
    if (removing.length > 10) {
      if (!confirmRemoval(removing.map((i) => i.path), `This update removes ${removing.length} files from this computer (deleted on the web).`)) {
        return false;
      }
      return webSyncPullUpdates(undefined, undefined, true);
    }
    return webSyncPullUpdates();
  };

  const runPanelAction = (action: PanelAction) => {
    switch (action) {
      case "confirm_deletes":
        void approveWebRemoval(
          panelCodeChanges?.changes.filter((c) => c.needsConfirm).map((c) => c.path) ?? [],
          "You deleted these files on this computer. Remove them from the web too?",
        );
        return;
      case "remove_web_only":
        void approveWebRemoval(
          panelCodeChanges?.webOnly ?? [],
          "These files are on the web but not on this computer. Remove them from the web?",
        );
        return;
      case "publish":
        void handleWebSyncPushOrPublish();
        return;
      case "retry_data":
        void guardedWebSyncPushNow();
        return;
      case "propose":
        setWebSyncPopoverOpen(false);
        openPropose();
        return;
      case "get_updates":
        void (isTrackCollaborator ? handleUpstreamPull() : getOwnUpdates());
        return;
      case "apply_update":
        void applyPanelUpdate({});
        return;
      case "ask_agent":
        if (cloudPublishFailed && cloud.errorDetail) {
          openCloudSyncAgentChat(buildUploadFailureAgentPrompt({ appId, error: cloud.errorDetail }));
        } else if (webSyncStatus) {
          openCloudSyncAgentChat(buildGenericSyncAgentPrompt({ appId, status: webSyncStatus }));
        }
        return;
    }
  };

  /** Apply the held update: Mine / Theirs per file; "agent" files are kept
   *  as mine, then handed to the agent to combine with the incoming version. */
  const applyPanelUpdate = async (choices: Record<string, ConflictChoice>) => {
    const fileResolutions: Record<string, "mine" | "theirs"> = {};
    const forAgent: string[] = [];
    for (const [file, choice] of Object.entries(choices)) {
      fileResolutions[file] = choice === "theirs" ? "theirs" : "mine";
      if (choice === "agent") forAgent.push(file);
    }
    let ok = false;
    if (isTrackCollaborator) {
      setUpstreamPulling(true);
      try {
        const result = await pullTrackUpstream(appId, { fileResolutions });
        ok = result.failedFiles == null || result.failedFiles.length === 0;
        setUpstreamNotice({ tone: ok ? "ok" : "warn", message: formatTrackSyncSummary(result) });
        onTrackPullComplete?.();
        await webSyncRefresh(true);
      } catch (err) {
        setUpstreamNotice({ tone: "bad", message: (err as Error).message.slice(0, 120) });
      } finally {
        setUpstreamPulling(false);
        setCollabEditsTick((n) => n + 1);
      }
    } else {
      ok = await webSyncPullUpdates(undefined, fileResolutions);
    }
    setPanelUpdatePreview(null);
    if (ok && forAgent.length > 0) {
      openCloudSyncAgentChat(
        buildMergeAfterUpdateAgentPrompt({
          appId,
          files: forAgent,
          publisherSlug: isTrackCollaborator ? cloudLineage?.sourceSlug : undefined,
        }),
      );
    }
  };

  const handleChipAction = () => {
    if (!publishBarChipAction) return;
    if (publishBarChipAction.kind === "updates") {
      void webSyncPullUpdates();
    } else if (publishBarChipAction.kind === "upstream") {
      void handleUpstreamPull();
    } else {
      handleWebSyncDotClick();
    }
  };

  // ── Share bar v2 (plan step 7, on by default; off with papr.shareBarV2=0) ───────────────────
  const barV2 = shareBarV2Enabled();
  // Background Accept you clicked: Live shows Publishing… until the server says
  // live (then "<title> is live" for a few seconds) or failed (with why).
  const [clickedPublish, setPublishingReq] = useState<{ id: string; title: string } | null>(null);
  // Reopened the app mid-publish: the server's list still says it's running.
  const runningRow = incomingChanges.requests.find((r) => r.publishState === "running" && r.status === "pending");
  const publishingReq = clickedPublish ?? (runningRow ? { id: runningRow.id, title: runningRow.title } : null);
  const publishingRow = publishingReq ? incomingChanges.requests.find((r) => r.id === publishingReq.id) : undefined;
  const publishing = publishingReq && publishingRow?.status !== "rejected"
    ? publishingRow?.status === "approved" || publishingRow?.publishState === "live"
      ? { title: publishingReq.title, state: "live" as const }
      : publishingRow?.publishState === "failed"
        ? { title: publishingReq.title, state: "failed" as const, error: publishingRow.publishError ?? null }
        : { title: publishingReq.title, state: "running" as const }
    : null;
  const publishingState = publishing?.state;
  useEffect(() => {
    if (publishingState !== "live") return;
    if (reviewsAsCopy) void pullAfterAccept(appId).then(() => webSyncCheckStatus());
    const t = setTimeout(() => setPublishingReq(null), 6000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publishingState]);
  const pill = resolveViewPill({
    copyBar,
    ownerChip: publishBarChip,
    ownerHasUnpublished: !copyBar && (webSyncStatus?.hasLocalChanges === true || webSyncStatus?.pendingDataChange === true),
    ownerLive: cloud.live,
    publisherSlug: cloudLineage?.sourceSlug,
    failingJobName: failingJob?.name ?? null,
    publishing,
  });
  // 8d: try one proposal at a time in Preview (Live + only its files, test data).
  const [trying, setTrying] = useState<{ id: string; title: string } | null>(null);
  const [tryError, setTryError] = useState<string | null>(null);
  const previewChoices = barV2 && othersProposals.length > 0
    ? [
        { id: null, label: "Your changes", sub: pill.preview.empty ? "Same as Live" : pill.preview.label },
        ...othersProposals.map((r) => ({ id: r.id, label: r.title || "Proposal", sub: "Proposal · test copy of data" })),
      ]
    : [];
  if (trying) {
    pill.preview = {
      label: trying.title,
      tone: "ok",
      hint: "This proposal on a test copy of the team's data. Nothing you do here is saved.",
    };
  } else if (tryError) {
    pill.preview = { ...pill.preview, label: "Couldn't load", hint: tryError, tone: "warn", empty: false };
  }
  const pickPreview = async (id: string | null) => {
    setTryError(null);
    const prev = trying?.id;
    if (!id) {
      setTrying(null);
      onProposalPreviewChange?.(null);
    } else {
      const title = othersProposals.find((r) => r.id === id)?.title || "Proposal";
      const res = await fetch(`${getGatewayHttpBase()}/api/apps/${appId}/proposal-preview/${id}`, { method: "POST" }).catch(() => null);
      const body = (await res?.json().catch(() => ({}))) as { error?: string };
      if (!res?.ok) {
        setTryError(body.error ?? "Couldn't load this proposal");
        return;
      }
      setTrying({ id, title });
      onProposalPreviewChange?.(id, title);
      setPillView("preview");
    }
    // Leaving a proposal throws its preview away.
    if (prev && prev !== id) void fetch(`${getGatewayHttpBase()}/api/apps/${appId}/proposal-preview/${prev}`, { method: "DELETE" }).catch(() => undefined);
  };
  const [pillView, setPillView] = useState<PillView | null>(null);
  const activePillView = pillView ?? defaultView(pill);
  // A new change while you're on Live: go back to following the default
  // (Preview), so you see what just changed. A later click sticks again.
  const previewEmpty = pill.preview.empty === true;
  const prevPreviewEmpty = useRef(previewEmpty);
  useEffect(() => {
    if (prevPreviewEmpty.current && !previewEmpty) setPillView(null);
    prevPreviewEmpty.current = previewEmpty;
  }, [previewEmpty]);
  // Nothing changed: Live and Preview are the same files, so the iframe keeps
  // the folder (a lagging Live copy can't show stale code).
  const iframeView: PillView = previewEmpty ? "preview" : activePillView;
  useEffect(() => {
    onActiveViewChange?.(iframeView, activePillView);
  }, [iframeView, activePillView, onActiveViewChange]);
  const runPillVerb = (_view: PillView, st: PillStatus) => {
    // Live "Without edits · Propose": open Preview and run its button there.
    if (st.action === "go_preview") {
      setPillView("preview");
      return runPillVerb("preview", pill.preview);
    }
    if (st.action === "owner_chip") return handlePublishStatusChipClick();
    // Owner's own app: pull the web's newer version (same as the panel's Get updates).
    if (st.action === "get_updates" && !copyBar) return void getOwnUpdates();
    if (st.action === "see_publish") return setContributionsOpen(true);
    if (st.action === "propose") return void handleCollaboratorPropose();
    if (st.action === "publish" && !copyBar) return handlePublishStatusChipClick();
    runCopyChipAction(st.action ?? null);
  };
  // Settings page (v2) actions that need this bar's sheets and handlers.
  const settingsActionRef = useRef<(a: SettingsAction) => void>(() => undefined);
  settingsActionRef.current = (a: SettingsAction) => {
    const link = copyUrl ?? webDisplayUrl;
    switch (a) {
      case "app-info": return setAppInfoOpen("details");
      case "access": return setAccessOpen(true);
      case "share": return setShareOpen(true);
      case "contributions": return setContributionsOpen(true);
      case "copy-link": return void cloud.copyLink(link);
      case "open-link": return void cloud.openInBrowser(link);
      case "unpublish":
        if (confirm("Unpublish? This removes the web link and the Community listing.")) takeOffWeb();
        return;
      case "reload": return onRefreshPreview?.();
      case "duplicate": return setDuplicateNameOpen(true);
      case "copy-to-workspace": return setCopyToWorkspaceOpen(true);
      case "show-in-finder": return handleShowInFinder();
      case "discard-edits": return void handleDiscardEdits();
      case "detach": return void handleDetach();
    }
  };
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ appId?: string; action?: SettingsAction }>).detail;
      if (d?.appId === appId && d.action) settingsActionRef.current(d.action);
    };
    window.addEventListener(APP_SETTINGS_ACTION_EVENT, on);
    return () => window.removeEventListener(APP_SETTINGS_ACTION_EVENT, on);
  }, [appId]);
  const openSettings = (target: "jobs" | "code" | "data" | "settings" | null) => {
    if (!target) return onWorkspaceModeChange("preview");
    if (target === "jobs" && failingJob && onOpenFailingJob) return onOpenFailingJob(failingJob.id);
    if (onOpenSettings) return onOpenSettings(target);
    onWorkspaceModeChange("files");
  };

  return (
    <>
      <DuplicateAppNameModal
        open={duplicateNameOpen}
        sourceTitle={appTitle}
        busy={upstreamPulling}
        error={duplicateError}
        onCancel={() => {
          setDuplicateNameOpen(false);
          setDuplicateError(null);
        }}
        onConfirm={(title) => void handleDuplicateAsOwn(title)}
      />
      <CopyAppModal
        app={
          copyToWorkspaceOpen
            ? ({ id: appId, title: appTitle } as Artifact)
            : null
        }
        currentOrganizationId={currentOrganizationId}
        currentNamespaceId={papr.namespaceId}
        onClose={() => setCopyToWorkspaceOpen(false)}
        onCopied={() => undefined}
      />
      <div className="mini-app-publish-bar">
        <div className="mini-app-publish-bar__left">
          <div className="mini-app-publish-bar__meta">
            <PublishBarTitle
              appId={appId}
              title={appTitle}
              onRenamed={onTitleChange}
            />
            {/* Compatibility levels (Hybrid / Desktop only) no longer badge the
                bar — see CloudCompatibilityBadge. This stays mounted because it
                is also the only surface for "Papr Cloud paused". */}
            <CloudCompatibilityBadge
              report={compatReport ?? cloud.compatibility}
              loading={false}
            />
            {/* Lineage as a mark. Unlike the old text it survives the compact
                bar, where "whose app is this" is still worth answering. */}
            {lineageTitle ? (
              <span
                className="mini-app-publish-bar__lineage-mark"
                title={lineageTitle}
                aria-label={lineageTitle}
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden
                >
                  {/* Two parents converging into one copy — reads as lineage at
                      13px, where a duplicated-page glyph reads as "copy" and a
                      branch arrow reads as "merge". */}
                  <circle cx="6" cy="5" r="2" />
                  <circle cx="18" cy="5" r="2" />
                  <circle cx="12" cy="19" r="2" />
                  <path d="M6 7v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7M12 11v6" />
                </svg>
                {/* Collaborator copies: fork + who they collaborate with
                    (people = team, globe = Community). A plain fork has no
                    second glyph: it is fully your own app. */}
                {lineageKind && lineageKind !== "fork" ? (
                  <ShareAudienceIcon
                    audience={lineageKind === "community" ? "public" : lineageKind}
                    loginAccess={lineageKind === "team" ? "team" : "public"}
                  />
                ) : null}
              </span>
            ) : null}
            {/* When the chip speaks it owns Live/Draft and the busy state, and
                audience moved to the Share icon — so this line has nothing left
                to say and is dropped entirely rather than rendered empty. */}
            {metaStatusText ? (
              <span className="mini-app-publish-bar__status">
                {metaStatusText}
              </span>
            ) : null}
            {/* Status belongs to the app, so it sits with the app's name —
                not inside the Local/Web toggle, which is about which preview
                you are looking at. */}
            {failingJob && onOpenFailingJob && !barV2 ? (
              <button
                type="button"
                className="mini-app-publish-bar__job-failing"
                title={`${failingJob.name} failed — open it`}
                onClick={() => onOpenFailingJob(failingJob.id)}
              >
                <span className="mini-app-publish-bar__job-failing-dot" aria-hidden />
                Job failing
              </button>
            ) : null}
            {chipSpeaks && !barV2 ? (
              <span
                ref={webSyncAnchorRef}
                className="mini-app-publish-bar__chip-anchor"
              >
                <WebSyncStatusDot
                  state={publishBarChipState}
                  spinning={publishBarStatus.spinning}
                  tooltip={publishBarStatus.tooltip}
                  popoverOpen={webSyncPopoverOpen}
                  interactive={publishBarStatus.interactive}
                  onClick={handlePublishStatusChipClick}
                  label={publishBarChip.label}
                  tone={publishBarChip.tone}
                  tail={
                    galleryTail && cloud.live && !isTrackCollaborator && !copyChipWins
                      ? {
                          ...galleryTail,
                          // A Community listing waiting on its gallery reopens Share at that step.
                          onRun: () => (pendingCommunity(appId) ? (setShareGallery(true), setShareOpen(true)) : setAppInfoOpen("gallery")),
                        }
                      : undefined
                  }
                  onRefresh={
                    publishBarChip.showRefresh
                      ? () => void webSyncCheckStatus()
                      : undefined
                  }
                  action={
                    copyChipWins && copyBar
                      ? copyBar.chip.action && copyBar.chip.verb
                        ? {
                            glyph:
                              copyBar.chip.action === "get_updates" ||
                              copyBar.chip.action === "recheck_access" ||
                              copyBar.chip.action === "update_and_repropose"
                                ? ("down" as const)
                                : copyBar.chip.action === "propose"
                                  ? ("up" as const)
                                  : ("open" as const),
                            verb: copyBar.chip.verb,
                            onRun: () => runCopyChipAction(copyBar.chip.action),
                          }
                        : undefined
                      : publishBarChipAction
                      ? {
                          glyph: publishBarChipAction.glyph,
                          verb: publishBarChipAction.verb,
                          onRun: handleChipAction,
                        }
                      : // Pull-from-publisher wins when both apply: take
                        // their changes first, then propose on top of them.
                        forkUnproposedEdits
                        ? {
                            glyph: "up" as const,
                            verb: "Propose",
                            onRun: openPropose,
                          }
                        : undefined
                  }
                />
              </span>
            ) : null}
          </div>

        </div>

        {barV2 ? (
          <div ref={webSyncAnchorRef} className="mini-app-publish-bar__chip-anchor">
            <ViewPill
              model={pill}
              active={activePillView}
              settingsOpen={dataPanelOpen}
              onView={setPillView}
              onVerb={runPillVerb}
              onSettings={openSettings}
              previews={previewChoices}
              activePreview={trying?.id ?? null}
              onPickPreview={(id) => void pickPreview(id)}
            />
          </div>
        ) : workspaceMode === "preview" ? (
          <div
            className="mini-app-publish-bar__segment mini-app-publish-bar__segment--with-sync"
            role="group"
            aria-label="Preview mode"
          >
            <button
              type="button"
              className={
                viewMode === "local"
                  ? "mini-app-publish-bar__segment-btn mini-app-publish-bar__segment-btn--active"
                  : "mini-app-publish-bar__segment-btn"
              }
              onClick={() => {
                setWebSyncPopoverOpen(false);
                onViewModeChange("local");
              }}
            >
              Local
            </button>
            <div
              className={
                viewMode === "published"
                  ? "mini-app-publish-bar__web-option mini-app-publish-bar__web-option--active"
                  : "mini-app-publish-bar__web-option"
              }
            >
              <button
                type="button"
                className="mini-app-publish-bar__segment-btn"
                disabled={!canOpenWebPreview}
                title={
                  canOpenWebPreview
                    ? isTrackCollaborator
                      ? "Preview the team's live web version (publisher)"
                      : "Preview the live web version"
                    : "Publish to the web first"
                }
                onClick={handleWebPreviewClick}
              >
                Web
              </button>
            </div>
          </div>
        ) : (
          <AppWorkspacePanelMenu
            panel={workspacePanel}
            onPanelChange={onWorkspacePanelChange}
            jobCount={linkedJobCount}
          />
        )}

        {/* Status card: opens from the chip in Preview and, after a failed
            publish, in Files mode too. */}
        {webSyncPopoverOpen && webSyncPopoverPos
          ? createPortal(
              <SyncStatusPanel
                popoverRef={webSyncPopoverRef}
                className="sync7--portal"
                style={{
                  position: "fixed",
                  top: webSyncPopoverPos.top,
                  left: webSyncPopoverPos.left,
                  zIndex: 10000,
                }}
                panel={syncPanel}
                byline={lastMergeByline}
                checking={webSyncRefreshing || (webSyncLoading && !webSyncStatus)}
                lastCheckedAt={webSyncLastCheckedAt}
                onCheckStatus={() => void webSyncCheckStatus()}
                onAction={runPanelAction}
                onApplyUpdate={(choices) => void applyPanelUpdate(choices)}
                onAskAgentMergeAll={(files) =>
                  openCloudSyncAgentChat(
                    buildMergeAllAgentPrompt({
                      appId,
                      files,
                      publisherSlug: isTrackCollaborator ? cloudLineage?.sourceSlug : undefined,
                    }),
                  )
                }
              />,
              document.body,
            )
          : null}

        {/* No URL row: the link lives in Share (copy / open), and Refresh
            preview moved to the overflow. One less strip competing with the
            title and status chip for width. */}

        <div className="mini-app-publish-bar__actions">
          {cloud.toast ? (
            <span className="mini-app-publish-bar__toast">{cloud.toast}</span>
          ) : null}

          {/* Files/Preview moved into the overflow: it is a mode switch, not an
              action, and it was spending a full-width button in a row that runs
              out of space before the primary action does. */}
          {/* v2: Settings holds everything the ⋯ menu did; this spot shows/hides
              the chat beside the app instead, so asking Pen is one click. */}
          {barV2 ? (
            <ChatBesideAppButton appId={appId} appTitle={appTitle} />
          ) : (
          <PublishBarOverflowMenu
            mode={dataPanelOpen ? "files" : workspaceMode}
            onModeChange={onWorkspaceModeChange}
            live={cloud.live}
            isFork={isFork}
            busy={cloud.busy}
            onUnpublish={takeOffWeb}
            upstreamSlug={cloudLineage?.sourceSlug}
            // Propose never lives here now: it is the primary button for
            // collaborators and unshared forks, and the ▾ on Publish for
            // shared forks — the primary slot is the one place edits leave.
            onPropose={undefined}
            onDuplicateAsOwn={
              isTrackCollaborator ? () => setDuplicateNameOpen(true) : undefined
            }
            onDiscardEdits={
              isTrackCollaborator && collabLocalEdits
                ? () => void handleDiscardEdits()
                : undefined
            }
            // Detach is only offered off team data; a team-data copy must
            // switch to its own data first (the gateway refuses otherwise).
            onDetach={
              isTrackCollaborator && !usesSharedData(cloudLineage) ? () => void handleDetach() : undefined
            }
            onShowInFinder={handleShowInFinder}
            onRefreshPreview={
              workspaceMode === "preview" && onRefreshPreview
                ? onRefreshPreview
                : undefined
            }
            refreshPreviewLabel={
              viewMode === "published" ? "Refresh web preview" : "Refresh preview"
            }
            // Owners only: a team-data collaborator's copy reaches the team by proposal.
            onAppInfo={isTrackCollaborator ? undefined : () => setAppInfoOpen("details")}
            onCopyToWorkspace={
              papr.isLoggedIn ? () => setCopyToWorkspaceOpen(true) : undefined
            }
          />
          )}

          {showContributionsInbox ? (
            <button
              type="button"
              className="mini-app-publish-bar__button mini-app-publish-bar__button--icon"
              disabled={cloud.busy}
              aria-expanded={contributionsOpen}
              aria-label={`Contributions${
                contributionsBadgeCount > 0
                  ? `, ${contributionsBadgeCount} waiting for review`
                  : ""
              }`}
              title={
                contributionsBadgeCount > 0
                  ? `${contributionsBadgeCount} contribution${
                      contributionsBadgeCount === 1 ? "" : "s"
                    } waiting for review`
                  : incomingChanges.error
                    ? "Contributions — could not refresh list"
                    : "Contributions — review incoming proposals"
              }
              onClick={() => {
                void incomingChanges.reload();
                setContributionsOpen(true);
              }}
            >
              {/* Inbox glyph plus a count, not the word: the number is the only
                  part that changes and the only part worth reading at a glance,
                  and "Contributions" cost more width than the bar can spare. */}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
                <path
                  d="M4 13h4l1.5 3h5L16 13h4M4 13 6.5 5h11L20 13v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              {contributionsBadgeCount > 0 ? (
                <span className="mini-app-publish-bar__contributions-badge">
                  {contributionsBadgeCount}
                </span>
              ) : incomingChanges.error ? (
                <span
                  className="mini-app-publish-bar__contributions-badge mini-app-publish-bar__contributions-badge--warn"
                  aria-hidden
                >
                  !
                </span>
              ) : null}
            </button>
          ) : null}

          {/* An owner's draft has nothing to share yet, so Share waits until
              the app is live. A fork is fully your own app, so it gets the same
              plain Share (the sheet is where you publish it in the first place).
              The fork mark next to the title already says where it came from. */}
          {/* Team-data copies get Share too (v9): it opens Who has access for
              the publisher's app — editable for Admins, read-only otherwise.
              To share your own version, Duplicate as my own app. */}
          {missingTone ? (
            <button
              type="button"
              className={`mini-app-publish-bar__keys-chip mini-app-publish-bar__keys-chip--${missingTone}`}
              title={`${missingKeys.map((k) => k.name).join(", ")} ${
                missingKeys.length === 1 ? "is" : "are"
              } set to Mine but not on your account${
                missingTone === "bad"
                  ? ". People can't use the app until it's added."
                  : ". Optional features won't work for people."
              }`}
              onClick={() => {
                setShareInitialStep("keys");
                setShareOpen(true);
              }}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden focusable="false">
                <path
                  d="M10 2.5a3.5 3.5 0 1 1-2.9 5.5L2.5 12.6v1.9h2v-1.5h1.5V11.5h1.5l.9-.9A3.5 3.5 0 0 1 10 2.5Zm1 2.6h.01"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              {missingKeysLabel(missingKeys)}
            </button>
          ) : null}

          {onTeamData ? (
            <button
              type="button"
              className="mini-app-publish-bar__button"
              disabled={cloud.busy}
              title={`Who has access to ${cloudLineage?.sourceSlug ?? "this app"}`}
              onClick={() => {
                void ensureWorkspacePeople();
                setAccessOpen(true);
              }}
            >
              <ShareAudienceIcon
                audience="team"
                loginAccess={cloud.loginAccess}
                codeAccess={cloud.codeAccess}
              />
              Share
            </button>
          ) : null}

          {/* Share is always there, live or not. On a draft it publishes
              first (same path as Publish, incl. the first-publish App info
              step) and then opens the sheet — so "I want to share this" is one
              click instead of Publish → find Share. */}
          {!onTeamData ? (
            <button
              type="button"
              className={`mini-app-publish-bar__button${
                publishBarAction || proposeIsPrimary
                  ? ""
                  : " mini-app-publish-bar__button--primary"
              }`}
              disabled={cloud.busy}
              title={
                !cloud.live
                  ? forkUnpublished
                    ? "Publish your own copy to the web, then choose who gets it"
                    : "Publish to the web, then choose who gets it"
                  : `Shared: ${cloud.statusLabel}`
              }
              onClick={() => void handleShareClick()}
            >
              <ShareAudienceIcon
                audience={appliedModel.audience}
                loginAccess={cloud.loginAccess}
                codeAccess={cloud.codeAccess}
              />
              Share
            </button>
          ) : null}

          {/* Persistent, not a dismissible banner: unpublished work is a
              standing fact, and the action for it should not disappear. */}
          {copyBar?.primary.kind === "propose" ? (
            <button
              type="button"
              className="mini-app-publish-bar__button mini-app-publish-bar__button--primary"
              disabled={copyBar.primary.disabled}
              title={copyBar.primary.title}
              onClick={() => void handleCollaboratorPropose()}
            >
              {copyBar.primary.label}
            </button>
          ) : publishBarAction ? (
            <div
              ref={proposeMenuRef}
              className={`mini-app-publish-bar__split${
                showProposeSplit ? " mini-app-publish-bar__split--on" : ""
              }`}
            >
            <button
              type="button"
              className={`mini-app-publish-bar__button mini-app-publish-bar__button--primary mini-app-publish-bar__split-main${
                publishBarAction.kind === "retry"
                  ? " mini-app-publish-bar__button--tone-bad"
                  : ""
              }`}
              // Disabled in place rather than unmounted: a button that vanishes
              // when there is nothing to publish reads the same as one hidden
              // by a mode switch, and absence cannot explain itself. The title
              // carries the reason.
              disabled={
                Boolean(publishBarAction.disabled) ||
                webSyncPushing ||
                webSyncPulling ||
                upstreamPulling ||
                cloud.busy
              }
              title={publishBarAction.title}
              onClick={() => {
                // Armed here, fired by the effect once the push actually
                // finishes clean — pushNow swallows its own errors, so
                // awaiting it cannot tell success from failure.
                proposeOfferArmedRef.current = showProposeSplit;
                void handleWebSyncPushOrPublish(publishBarAction.pullFirst === true);
              }}
            >
              {publishBarAction.label}
            </button>
            {showProposeSplit && cloudLineage ? (
              <>
                {/* Not tied to publishBarAction.disabled. Whether your copy
                    differs from the publisher is a separate question from
                    whether you have unpublished edits, and the app cannot
                    answer it yet — so the ▾ stays live. TODO: grey it (with a
                    reason) once a fork-vs-upstream diff signal exists; the
                    Propose sheet does not yet say "nothing to send" either. */}
                <button
                  type="button"
                  className={`mini-app-publish-bar__button mini-app-publish-bar__button--primary mini-app-publish-bar__split-caret${
                    // Right after a clean publish, Publish has nothing left to
                    // send and Propose is the likely next step: point at it.
                    proposeNudgeMessage
                      ? " mini-app-publish-bar__split-caret--nudge"
                      : ""
                  }`}
                  aria-haspopup="menu"
                  aria-expanded={proposeMenuOpen}
                  aria-label={`More ways to send changes, including propose to ${cloudLineage.sourceSlug}`}
                  title={
                    proposeNudgeMessage ??
                    `Propose to ${cloudLineage.sourceSlug}`
                  }
                  disabled={cloud.busy || upstreamPulling}
                  onClick={() => {
                    setProposeNudgeMessage(null);
                    setProposeMenuOpen((v) => !v);
                  }}
                >
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
                {proposeMenuOpen ? (
                  <div
                    className="pb-overflow__menu mini-app-publish-bar__split-menu"
                    role="menu"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="pb-overflow__item"
                      onClick={() => {
                        setProposeMenuOpen(false);
                        openPropose();
                      }}
                    >
                      Propose to {cloudLineage.sourceSlug}…
                      <span className="pb-overflow__hint">
                        Send your edits to the publisher for review
                      </span>
                    </button>
                  </div>
                ) : null}
              </>
            ) : null}
            </div>
          ) : null}
        </div>
      </div>
      {barV2 ? (
        <PreviewStrip
          view={activePillView}
          previewEmpty={previewEmpty}
          previewAction={pill.preview.action}
          tryingTitle={trying?.title ?? null}
          onGo={setPillView}
        />
      ) : null}

      {appInfoOpen ? (
        <ShareSheet title="App info" onClose={() => setAppInfoOpen(false)}>
          <PublishInfoSheet
            mode="edit"
            initialStep={appInfoOpen === "gallery" ? 2 : 1}
            appId={appId}
            initialTitle={appTitle}
            onCancel={() => setAppInfoOpen(false)}
            onConfirmed={() => {
              setAppInfoOpen(false);
              window.dispatchEvent(new CustomEvent(APP_COVER_CHANGED_EVENT, { detail: { appId } }));
              // Live apps: send the new name/description/cover pointer to the web now.
              if (cloud.live) void guardedWebSyncPushNow();
            }}
          />
        </ShareSheet>
      ) : null}

      {publishInfoOpen ? (
        <ShareSheet title="Publish to web" onClose={() => setPublishInfoOpen(false)}>
          <PublishInfoSheet
            appId={appId}
            initialTitle={appTitle}
            onCancel={() => setPublishInfoOpen(false)}
            onConfirmed={() => {
              publishInfoConfirmedRef.current = true;
              setPublishInfoOpen(false);
              // First publish lands in Share (starts at Only you): who gets it is the next decision.
              void handlePublishClick().then((ok) => {
                if (ok) setShareOpen(true);
              });
            }}
          />
        </ShareSheet>
      ) : null}

      {publishReviewOpen ? (
        <ShareSheet
          title="Publish to web"
          onClose={() => setPublishReviewOpen(false)}
        >
          <div className="share-sheet__panel share-sheet__panel--publish-review">
            <CloudCompatibilityPanel
              report={compatReport ?? cloud.compatibility}
              loading={compatLoading}
              showConfirm={needsDesktopAck}
              confirmBusy={cloud.busy}
              variant="modal"
              onCancel={() => setPublishReviewOpen(false)}
              onConfirmPublish={handleConfirmDesktopPublish}
            />
          </div>
        </ShareSheet>
      ) : null}

      {showContributionsInbox && contributionsOpen ? (
        <ShareSheet
          wide
          title={contributionCopy.title}
          onClose={() => setContributionsOpen(false)}
        >
          <div className="share-sheet__panel share-sheet__panel--contributions">
            <p className="share-sheet__section-desc share-sheet__section-desc--lead">
              {contributionCopy.description}
            </p>
            <CloudChangeRequestsPanel
              busy={cloud.busy}
              variant="modal"
              shareAudience={audience}
              appPublished={cloud.live}
              showHeader={false}
              requests={incomingChanges.requests}
              pending={othersProposals}
              loading={incomingChanges.loading}
              error={incomingChanges.error}
              onReload={incomingChanges.reload}
              checksAppId={barV2 ? appId : undefined}
              onOpenChat={() => setContributionsOpen(false)}
              onTry={barV2 ? (id) => { setContributionsOpen(false); void pickPreview(id); } : undefined}
              onPublishing={barV2 ? (r) => { setPublishingReq({ id: r.id, title: r.title }); setContributionsOpen(false); setPillView("live"); } : undefined}
              onAccepted={
                reviewsAsCopy
                  ? () => void pullAfterAccept(appId).then(() => webSyncCheckStatus())
                  : undefined
              }
            />
          </div>
        </ShareSheet>
      ) : null}

      {proposeOpen && cloudLineage ? (
        <ShareSheet
          title={`Propose to ${cloudLineage.sourceSlug}`}
          onClose={() => setProposeOpen(false)}
        >
          <div className="share-sheet__panel">
            <CloudContributeBackPanel
              appTitle={appTitle}
              lineage={{
                mode: cloudLineage.mode,
                sourceAppId: cloudLineage.sourceAppId,
                sourceSlug: cloudLineage.sourceSlug,
                sourceNamespaceId: cloudLineage.sourceNamespaceId,
                installedAppId: appId,
              }}
              busy={cloud.busy}
            />
          </div>
        </ShareSheet>
      ) : null}

      {accessOpen ? (
        <ShareSheet title="Who has access" onClose={() => setAccessOpen(false)}>
          <div className="share-sheet__panel">
            <ShareAccessSheet
              appId={appId}
              appTitle={appTitle}
              linkUrl={copyUrl ?? webDisplayUrl ?? null}
              onCopyLink={() => void cloud.copyLink(copyUrl ?? webDisplayUrl)}
              onOpenLink={() => void cloud.openInBrowser(copyUrl ?? webDisplayUrl)}
              members={workspacePeople}
              membersLoading={workspacePeopleLoading}
              onClose={() => setAccessOpen(false)}
              fallback={
                <ShareAccessPanel
                  appId={appId}
                  members={workspacePeople}
                  membersLoading={workspacePeopleLoading}
                  onClose={() => setAccessOpen(false)}
                />
              }
            />
          </div>
        </ShareSheet>
      ) : null}

      {shareOpen ? (
        <ShareSheet
          title="Share"
          onClose={() => {
            discardSharing();
            setShareOpen(false);
            setShareInitialStep(null);
            setShareGallery(false);
          }}
        >
          <ShareSheetBody
            appId={appId}
            appTitle={appTitle}
            draft={sharingDraft}
            onChange={changeSharing}
            peoplePicker={
              <SharePeoplePicker
                members={workspacePeople}
                value={allowedUserIds}
                onChange={(ids) => changePeople(ids, allowedEmails, allowedEmailDomains)}
                allowedEmails={allowedEmails}
                allowedEmailDomains={allowedEmailDomains}
                onEmailsChange={(emails) =>
                  changePeople(allowedUserIds, emails, allowedEmailDomains)
                }
                onDomainsChange={(domains) =>
                  changePeople(allowedUserIds, allowedEmails, domains)
                }
                loading={workspacePeopleLoading}
                disabled={shareSheetBusy}
                currentUserId={workspaceSelfId}
              />
            }
            linkUrl={cloud.live ? (copyUrl ?? webDisplayUrl ?? null) : null}
            linkHint={shareLinkHint}
            onCopyLink={() => void cloud.copyLink(copyUrl ?? webDisplayUrl)}
            onOpenLink={() => void cloud.openInBrowser(copyUrl ?? webDisplayUrl)}
            busy={shareSheetBusy}
            peopleAllowlistEmpty={peopleAllowlistEmpty}
            dirty={hasSharingDraftChanges}
            onSave={saveSharing}
            onDiscard={discardSharing}
            missingKeys={missingKeys}
            onAddMissingKeys={openKeySettings}
            onKeysSaved={() => setKeysCheckToken((n) => n + 1)}
            initialEdit={shareInitialStep}
            initialGallery={shareGallery}
            access={{
              members: workspacePeople,
              membersLoading: workspacePeopleLoading,
              workspaceName: papr.workspaceName ?? papr.namespaceName ?? undefined,
              onSaved: () => void cloud.refresh(),
            }}
            linkedDeps={linkedDepItems(readiness)}
            onOpenDependencyApp={onOpenDependencyApp}
            notices={
              <>
                <PaprCloudRequirementsPanel featureId="publish_share" />
                {shareSyncBanner ? (
                  <div
                    className={`share-sheet__sync-banner share-sheet__sync-banner--${shareSyncBanner.tone}`}
                    role="status"
                  >
                    <p>{shareSyncBanner.message}</p>
                    {"detail" in shareSyncBanner &&
                    shareSyncBanner.detail &&
                    shareSyncBanner.detail !== shareSyncBanner.message ? (
                      <details className="share-sheet__error-details">
                        <summary>View full error</summary>
                        <p>{shareSyncBanner.detail}</p>
                      </details>
                    ) : null}
                  </div>
                ) : null}
                {isFork ? (
                  <div className="share-sheet__notice share-sheet__notice--info">
                    <p>
                      <strong>Your copy</strong> — sharing here puts <em>your</em> fork
                      on the web. It does not change the team&apos;s shared app.
                    </p>
                  </div>
                ) : null}
              </>
            }
            webCompatibilityHint={
              cloud.live && !needsDesktopAck
                ? cloudCompatibilityShareHint(compatReport ?? cloud.compatibility)
                : null
            }
          />
        </ShareSheet>
      ) : null}
    </>
  );
}
