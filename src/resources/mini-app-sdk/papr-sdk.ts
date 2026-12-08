/**
 * Unified Papr mini-app SDK — one import for app authors.
 *
 * Works in iframe embeds (Paprwork preview + Web toggle) and top-level tabs.
 * Dialog transport is always in-DOM; apps never branch on embed context.
 *
 *   import { papr } from '/__papr__/papr-sdk.ts';
 *   await papr.dialog.text('Name?');
 *   if (!await papr.dialog.confirm('Remove?')) return;
 *
 * Per-module imports (/__papr__/papr-dialog.ts, etc.) remain supported.
 */

import { askConfirm, askText, showAlert } from "./papr-dialog.ts";
import { papr as paprFilesModule } from "./papr-files.ts";
import { papr as paprConnectModule } from "./papr-connect.ts";
import { search as paprSearch } from "./papr-search.ts";
import { entities as paprEntities } from "./papr-entities.ts";
import { autosave, type AutosaveOptions, type Autosaver, type AutosaveStatus } from "./papr-autosave.ts";
import { onHandoff, type PaprHandoff } from "./papr-handoff.ts";
import { notify, onNotificationAction, people, type PaprNotificationAction, type PaprNotifyOptions, type PaprNotifyResult, type PaprPerson } from "./papr-notify.ts";
// Registers <papr-notifications> (the bell for published apps; hidden inside Papr Work).
import "./papr-notifications.ts";
import {
  subscribeJobEvents,
  type SubscribeJobEventsOptions,
} from "./papr-job-events.ts";
import {
  getPreviewLifecyclePhase,
  onPreviewLifecycle,
  registerPausablePreviewResource,
  type PreviewLifecyclePhase,
  type PausablePreviewResource,
} from "./papr-preview-lifecycle.ts";

export { askConfirm, askText, showAlert };
export { autosave };
export type { AutosaveOptions, Autosaver, AutosaveStatus };
export { subscribeJobEvents };
export { onHandoff };
export { notify, onNotificationAction, people };
export type {
  PaprHandoff,
  PaprNotifyOptions,
  PaprNotifyResult,
  PaprPerson,
  PaprNotificationAction,
  PreviewLifecyclePhase,
  PausablePreviewResource,
  SubscribeJobEventsOptions,
};

export const papr = {
  dialog: {
    text: askText,
    askText,
    confirm: askConfirm,
    askConfirm,
    alert: showAlert,
    showAlert,
  },
  jobs: {
    subscribe: subscribeJobEvents,
    subscribeJobEvents,
  },
  files: paprFilesModule.files,
  connect: paprConnectModule.connect,
  search: paprSearch,
  /** One identity for people, funds and meetings across apps (bind tables in entities.json). */
  entities: paprEntities,
  /** Local-first autosave for typed content: saves on idle/blur, one in flight, version check. */
  autosave,
  /** Claude's "Open in Papr" landed here while the app was open (or just opened it). */
  onHandoff,
  /** Send a notification of a kind declared in metadata.json (notifications.kinds). */
  notify,
  /** Teammates you can notify with papr.notify({ to }). */
  people,
  /** Button presses (and Done) on your action items in Focus. */
  onNotificationAction,
  preview: {
    onLifecycle: onPreviewLifecycle,
    onPreviewLifecycle,
    registerPausable: registerPausablePreviewResource,
    registerPausablePreviewResource,
    getPhase: getPreviewLifecyclePhase,
    getPreviewLifecyclePhase,
  },
} as const;

export default papr;
