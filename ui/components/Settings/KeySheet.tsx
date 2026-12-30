/**
 * API key detail panel (Connections → API keys). Same modal and the same
 * "Who can use it" rows as a service; a key only adds Browser access.
 * New key: name + value + access. Teammate's shared key: read-only, value
 * can be revealed, and it can be removed from this device.
 */

import { useEffect, useState } from "react";
import { useCustomKeys } from "../../hooks/useCustomKeys";
import type { CustomKey, CustomKeyInput } from "../../types/settings";
import {
  VAULT_AUDIENCE_LABELS,
  type IntegrationKeyVaultAudience,
} from "../../constants/integrationKeyVaultAudience";
import { syncVaultKeyChange } from "../../utils/vaultPullShared";
import { askOwnerToShare, checkVaultName, nameNotice, suggestFreeName, type VaultNameCheck } from "../../utils/vaultNameCheck";
import { IntegrationKeyMemberPicker, type WorkspaceMemberOption } from "./IntegrationKeyMemberPicker";
import {
  orgScopeValueFromKey,
  toOrgScopeInput,
  type IntegrationKeyOrgScopeValue,
  type OrgScopeOption,
} from "./IntegrationKeyOrgScopeSelector";
import { AccessCard, AccessRow, AccessSelect, Btn, Fine, KeyMark, Pills, Sheet } from "./ConnectionsUi";

export interface KeySheetContext {
  organizations: OrgScopeOption[];
  activeOrgId?: string | null;
  activeOrgLabel?: string | null;
  members: WorkspaceMemberOption[];
  ownerName: (key: CustomKey) => string | null;
  /** Display name for a user id (teammates in this org), or null. */
  nameOf?: (userId?: string) => string | null;
  /** Open another key's sheet (e.g. the teammate's shared key you can already use). */
  openKey?: (keyId: string) => void;
}

/** Wait this long after the last keystroke before checking the name. */
const NAME_CHECK_MS = 300;

const AUDIENCES: IntegrationKeyVaultAudience[] = ["user", "device", "members", "namespace", "org"];
const USE = [
  { value: "ask" as const, label: "Ask each time", hint: "You approve every use" },
  { value: "always" as const, label: "Always allow", hint: "Jobs and automations use it without asking" },
];
const EXPOSE = [
  { value: "server" as const, label: "Server only", hint: "Used in jobs, bash and app backends. Never sent to app code in the browser" },
  { value: "client" as const, label: "Browser-safe", hint: "Publishable keys only. Can be bundled into mini-app code" },
];

/** How long Save waits for the cloud vault before closing anyway. */
const SYNC_WAIT_MS = 2500;

const hintOf = <T extends string>(opts: Array<{ value: T; hint: string }>, v: T) => opts.find((o) => o.value === v)?.hint;

async function syncWithAlerts(input: Parameters<typeof syncVaultKeyChange>[0], owner: (id?: string) => string) {
  const res = await syncVaultKeyChange(input);
  if (!res.success) return `Saved on this Mac. Sync failed: ${res.error ?? "unknown error"}`;
  const clash = res.conflicts?.find((c) => c.name.toUpperCase() === input.name.toUpperCase());
  if (clash?.reason === "name_taken" || (clash && !clash.reason)) {
    return `${owner(clash.ownerUserId)} already shares a key named ${input.name} in this org. Give yours a different name to share it. It still works for you on this Mac.`;
  }
  if (clash) return `Not shared: your org doesn't allow sharing this key that widely. It still works for you on this Mac.`;
  return null;
}

export function KeySheet({ keyItem, ctx, onClose }: { keyItem: CustomKey | null; ctx: KeySheetContext; onClose: () => void }) {
  const { keys, addKey, updateKey, deleteKey, getKeyValue, loadKeys } = useCustomKeys();
  const isNew = !keyItem;
  const shared = keyItem?.vaultOrigin === "shared";
  // apps.papr.ai: keys live only in the cloud vault, so there's no local copy of a teammate's key to remove.
  const cloudOnly = !!(window.electronAPI?.customKeys as { cloudOnly?: boolean } | undefined)?.cloudOnly;
  const owner = keyItem && shared ? ctx.ownerName(keyItem) : null;

  const [name, setName] = useState(keyItem?.name ?? "");
  const [desc, setDesc] = useState(keyItem?.description ?? "");
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const [audience, setAudience] = useState<IntegrationKeyVaultAudience>(keyItem?.vaultAudience ?? "user");
  const [memberIds, setMemberIds] = useState<string[]>(keyItem?.vaultAudienceMemberIds ?? []);
  const [scope, setScope] = useState<IntegrationKeyOrgScopeValue>(() =>
    keyItem
      ? orgScopeValueFromKey({ orgScope: keyItem.orgScope, organizationId: keyItem.organizationId, activeOrganizationId: ctx.activeOrgId })
      : { mode: "current", organizationId: ctx.activeOrgId ?? undefined },
  );
  const [use, setUse] = useState<"always" | "ask">(keyItem?.permission ?? "ask");
  const [expose, setExpose] = useState<"server" | "client">((keyItem?.clientAccess ?? "server") as "server" | "client");
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<VaultNameCheck | null>(null);
  const [asked, setAsked] = useState(false);
  // Set once "Add" has written the key. The sheet stays open a moment for the cloud push, and the
  // refreshed key list then contains the new key: it must not flag itself as "You already have".
  const [added, setAdded] = useState(false);
  const targetOrgId = toOrgScopeInput(scope).organizationId ?? ctx.activeOrgId ?? undefined;

  // New key: check the name with the org's vault 300 ms after typing stops.
  useEffect(() => {
    setCheck(null);
    setAsked(false);
    if (!isNew || name.length < 2) return;
    const ctl = new AbortController();
    const t = setTimeout(() => void checkVaultName(name, targetOrgId, ctl.signal).then((r) => !ctl.signal.aborted && setCheck(r)), NAME_CHECK_MS);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [isNew, name, targetOrgId]);

  // A shared key shows its value read-only; reveal loads it on demand.
  useEffect(() => {
    if (!shared || !show || value || !keyItem) return;
    void getKeyValue(keyItem.id).then((v) => setValue(v ?? ""));
  }, [shared, show, value, keyItem, getKeyValue]);

  const ownerOf = (id?: string) => {
    const k = keys.find((x) => x.sharedOwnerUserId?.toLowerCase() === id?.toLowerCase());
    return (k && ctx.ownerName(k)) || ctx.nameOf?.(id) || "a teammate";
  };

  const notice = nameNotice({
    check,
    ownerName: ownerOf,
    sharedWithMeKeyId: keys.find((k) => k.vaultOrigin === "shared" && k.name.toUpperCase() === name.toUpperCase())?.id,
    myKeyNames: keys.map((k) => k.name),
    myKeyIdWithName: isNew && !added && name ? keys.find((k) => k.vaultOrigin !== "shared" && k.name.toUpperCase() === name.toUpperCase())?.id : undefined,
  });
  // Adding a key under a name you already use would silently replace its value: never allow that from "Add".
  const duplicateOwn = notice.kind === "yours";
  // A shared key needs a name nobody else shares in this org; a private one doesn't.
  const sharingBlocked = (notice.kind === "use-theirs" || notice.kind === "ask-or-rename") && audience !== "user";

  // An existing key the cloud refused to share (someone else shares that name in this org).
  const blockedBy = !isNew && !shared && keyItem.vaultShareBlocked ? keyItem.vaultShareBlockedOwnerUserId : undefined;
  const blockedRename = blockedBy !== undefined && keyItem ? suggestFreeName(keyItem.name, keys.map((k) => k.name)) : "";

  /** Move this key to a free name: same value and settings, then drop the refused one from this Mac. */
  const renameBlocked = async () => {
    if (!keyItem) return;
    setBusy(true);
    try {
      const v = (await getKeyValue(keyItem.id)) ?? "";
      if (!v) return setStatus("Couldn't read the value. Try again.");
      const scopeInput = toOrgScopeInput(scope);
      const ok = await addKey({
        name: blockedRename, value: v, description: keyItem.description, permission: use, clientAccess: expose,
        vaultAudience: audience, vaultAudienceMemberIds: audience === "members" ? memberIds : [], ...scopeInput,
      } as CustomKeyInput);
      if (!ok) return setStatus("Couldn't rename. Try again.");
      await deleteKey(keyItem.id);
      void syncVaultKeyChange({ name: blockedRename, nextAudience: audience, targetOrgId: scopeInput.organizationId, mode: "update" });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const ask = async () => {
    const ownerUserId = notice.kind === "ask-or-rename" ? notice.ownerUserId : blockedBy;
    if (!ownerUserId) return;
    setBusy(true);
    const ok = await askOwnerToShare({ ownerUserId, keyName: keyItem?.name ?? name });
    setBusy(false);
    setAsked(ok);
    if (!ok) setStatus("Couldn't send the ask. Try again.");
  };

  const save = async () => {
    if (isNew && (!name || !value)) return setStatus("Add a name and the key.");
    if (audience === "members" && memberIds.length === 0) return setStatus("Pick at least one person.");
    if (isNew && keys.some((k) => k.name.toUpperCase() === name.toUpperCase() && k.vaultOrigin === "shared")) {
      return setStatus(`${name} is already shared with you by a teammate.`);
    }
    if (sharingBlocked) return setStatus(`Pick another name to share it, or keep it to yourself.`);
    setBusy(true);
    setStatus(null);
    try {
      const scopeInput = toOrgScopeInput(scope);
      const fields: Partial<CustomKeyInput> = {
        name,
        description: desc,
        permission: use,
        clientAccess: expose,
        vaultAudience: audience,
        vaultAudienceMemberIds: audience === "members" ? memberIds : [],
        ...scopeInput,
      };
      if (isNew) {
        if (!(await addKey({ ...fields, name, value } as CustomKeyInput))) return setStatus("Couldn't save. Try again.");
        setAdded(true);
      } else {
        const moved =
          keyItem.orgScope !== scopeInput.orgScope ||
          keyItem.organizationId !== scopeInput.organizationId ||
          (keyItem.vaultAudience ?? "user") !== audience;
        // Moving a key between vaults re-writes it, so the value has to travel along.
        const v = value.trim() || (moved ? ((await getKeyValue(keyItem.id)) ?? "") : "");
        if (!(await updateKey(keyItem.id, v ? { ...fields, value: v } : fields))) return setStatus("Couldn't save. Try again.");
      }
      // The key is saved locally at this point. The cloud push can queue behind other vault
      // work for a long time, so don't hold the sheet open on it: wait briefly for a
      // conflict answer, then close and let the push finish in the background.
      // "This device only": take the cloud copy down (a new device-only key never had one).
      const prev = keyItem?.vaultAudience ?? "user";
      const toDevice = audience === "device";
      if (toDevice && (isNew || prev === "device")) {
        void loadKeys(true);
        return onClose();
      }
      const sync = syncWithAlerts(
        { name, previousAudience: prev, nextAudience: audience, targetOrgId: scopeInput.organizationId, mode: toDevice ? "delete" : "update" },
        ownerOf,
      ).catch(() => null);
      const warn = await Promise.race([sync, new Promise<null>((r) => setTimeout(() => r(null), SYNC_WAIT_MS))]);
      void loadKeys(true);
      // Only a sharing conflict needs the user's attention; a slow or failed push retries on its own.
      if (warn && !warn.startsWith("Saved on this Mac")) return setStatus(warn);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!keyItem) return;
    const msg = shared
      ? `Remove ${keyItem.name} from this Mac? The shared key stays in your team's vault.`
      : `Delete ${keyItem.name}? This also removes it from the cloud vault for anyone it's shared with.`;
    if (!window.confirm(msg)) return;
    setBusy(true);
    try {
      if (!shared && keyItem.vaultAudience !== "device") {
        const warn = await syncWithAlerts(
          { name: keyItem.name, previousAudience: keyItem.vaultAudience ?? "user", mode: "delete", targetOrgId: keyItem.organizationId },
          ownerOf,
        );
        if (warn?.startsWith("Saved on this Mac")) return setStatus(warn.replace("Saved on this Mac. ", ""));
      }
      await deleteKey(keyItem.id);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const lock = shared;
  const orgLabel = ctx.activeOrgLabel?.trim() || "This organization";
  const otherOrgs = ctx.organizations.filter((o) => o.organizationId !== ctx.activeOrgId);
  const audOpts = AUDIENCES.map((a) => ({ value: a, label: VAULT_AUDIENCE_LABELS[a].label }));
  const scopeOpts = [
    { value: "current" as const, label: `${orgLabel} only`, disabled: !ctx.activeOrgId },
    { value: "all" as const, label: "All my orgs" },
    ...otherOrgs.map((o) => ({ value: `org:${o.organizationId}` as const, label: `${o.label} only` })),
  ];
  const scopeVal = scope.mode === "specific" ? `org:${scope.organizationId}` : scope.mode;
  const scopeHint =
    scope.mode === "all" ? "Every organization you belong to" : scope.mode === "current" ? `Only in ${orgLabel}` : "One other organization";

  return (
    <Sheet
      label={keyItem?.name ?? "Add API key"}
      mark={<KeyMark size="lg" />}
      title={
        isNew ? (
          <input
            className={`cx-in${duplicateOwn || notice.kind === "use-theirs" ? " cx-in--bad" : ""}`}
            aria-label="Key name"
            aria-invalid={duplicateOwn || notice.kind === "use-theirs"}
            aria-describedby={notice.kind !== "none" ? "key-name-note" : undefined}
            placeholder="KEY_NAME"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ""))}
          />
        ) : (
          <span>{keyItem.name}</span>
        )
      }
      subtitle={!isNew && keyItem.description ? keyItem.description : undefined}
      onClose={onClose}
      footer={
        lock ? (
          <>
            <span className="cx-grow">Managed by {owner ?? "a teammate"}</span>
            {cloudOnly ? <Btn onClick={onClose}>Close</Btn> : <Btn disabled={busy} onClick={() => void remove()}>Remove from this Mac</Btn>}
          </>
        ) : (
          <>
            {!isNew && <Btn kind="danger" disabled={busy} onClick={() => void remove()}>Delete</Btn>}
            {status && <span className="cx-grow" role="status">{status}</span>}
            <div className="cx-fbtns">
              <Btn onClick={onClose}>Cancel</Btn>
              <Btn kind="primary" disabled={busy || duplicateOwn || sharingBlocked || (isNew && (!name || !value))} onClick={() => void save()}>
                {busy ? "Saving…" : "Save"}
              </Btn>
            </div>
          </>
        )
      }
    >
      {isNew && notice.kind === "yours" && (
        <div className="cx-note cx-note--bad" role="status" id="key-name-note">
          <b>You already have {name}.</b> Saving here would replace its value. Open it to change the value or who can use
          it, or pick another name.
          <div className="cx-note__btns">
            {ctx.openKey && <Btn kind="primary" onClick={() => ctx.openKey!(notice.keyId)}>Open {name}</Btn>}
            <Btn onClick={() => setName(suggestFreeName(name, keys.map((k) => k.name)))}>Rename to {suggestFreeName(name, keys.map((k) => k.name))}</Btn>
          </div>
        </div>
      )}
      {isNew && notice.kind === "use-theirs" && (
        <div className="cx-note" role="status" id="key-name-note">
          <b>{name} is already in your team's vault.</b> {notice.owner} shares it with you, so you can use it now.
          <div className="cx-note__btns">
            {notice.keyId && ctx.openKey && (
              <Btn kind="primary" onClick={() => ctx.openKey!(notice.keyId!)}>Use {notice.owner}'s key</Btn>
            )}
            <Btn onClick={() => setName("")}>Use a different name</Btn>
          </div>
        </div>
      )}
      {isNew && notice.kind === "ask-or-rename" && (
        <div className="cx-note cx-note--warn" role="status" id="key-name-note">
          <b>{notice.owner} owns {name} in this org.</b>{" "}
          {asked ? `Asked ${notice.owner} to share it. You'll see it here once they do.` : `Ask them to share it, or give yours a different name.`}
          {audience === "user" && !asked && <> You can still keep yours private.</>}
          <div className="cx-note__btns">
            {!asked && <Btn kind="primary" disabled={busy} onClick={() => void ask()}>Ask {notice.owner} to share</Btn>}
            <Btn onClick={() => setName(notice.suggestion)}>Rename to {notice.suggestion}</Btn>
          </div>
        </div>
      )}
      {blockedBy !== undefined && keyItem && (
        <div className="cx-note cx-note--warn" role="status">
          <b>{ownerOf(blockedBy)} owns {keyItem.name} in this org,</b> so yours isn't shared.{" "}
          {asked ? `Asked ${ownerOf(blockedBy)} to share theirs.` : `Ask them to share theirs, or rename yours to share it.`} Yours still works for
          you on this Mac.
          <div className="cx-note__btns">
            {!asked && blockedBy && <Btn kind="primary" disabled={busy} onClick={() => void ask()}>Ask {ownerOf(blockedBy)} to share</Btn>}
            <Btn disabled={busy} onClick={() => void renameBlocked()}>Rename to {blockedRename}</Btn>
          </div>
        </div>
      )}
      <Pills items={[["plain", "API key"], shared && ["team", `Shared by ${owner ?? "a teammate"}`]]} />
      <p className="cx-p" style={{ marginTop: 10 }}>
        Pen hands this value to jobs and app backends. It can't see what a script does with it, so only "who can use it"
        applies here.
      </p>

      {isNew && (
        <>
          <h4>Description</h4>
          <input className="cx-in" aria-label="Description" placeholder="Optional. What is it for?" value={desc} onChange={(e) => setDesc(e.target.value)} />
        </>
      )}

      <h4>Value</h4>
      <div className="cx-row2">
        <input
          className="cx-in cx-mono"
          aria-label="Value"
          type={show ? "text" : "password"}
          readOnly={lock}
          placeholder={lock ? "••••••••••••" : isNew ? "Paste the key" : "Enter a new value (leave empty to keep the current one)"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <Btn onClick={() => setShow((s) => !s)}>{show ? "Hide" : "Show"}</Btn>
      </div>

      <h4>Who can use it</h4>
      <AccessCard>
        <AccessRow
          label="Shared with"
          hint={sharingBlocked ? `${notice.kind !== "none" ? notice.owner : "A teammate"} already shares a key by this name. Rename yours to share it.` : VAULT_AUDIENCE_LABELS[audience].hint}
        >
          <AccessSelect label="Shared with" value={audience} options={audOpts} onChange={setAudience} disabled={lock} />
        </AccessRow>
        {audience === "members" && !lock && (
          <IntegrationKeyMemberPicker idPrefix={`key-${keyItem?.id ?? "new"}-members`} members={ctx.members} selectedUserIds={memberIds} onChange={setMemberIds} />
        )}
        <AccessRow label="Available in" hint={scopeHint}>
          <AccessSelect
            label="Available in"
            value={scopeVal}
            options={scopeOpts}
            disabled={lock}
            onChange={(v) =>
              setScope(
                v === "all" ? { mode: "all" } : v === "current" ? { mode: "current", organizationId: ctx.activeOrgId ?? undefined } : { mode: "specific", organizationId: v.slice(4) },
              )
            }
          />
        </AccessRow>
        <AccessRow label="Jobs and automations" hint={hintOf(USE, use)}>
          <AccessSelect label="Jobs and automations" value={use} options={USE} onChange={setUse} disabled={lock} />
        </AccessRow>
        <AccessRow label="Browser access" hint={hintOf(EXPOSE, expose)}>
          <AccessSelect label="Browser access" value={expose} options={EXPOSE} onChange={setExpose} disabled={lock} />
        </AccessRow>
      </AccessCard>
      {lock && <p className="cx-p" style={{ marginTop: 10 }}>Only {owner ?? "the teammate who shared it"} can change its value or who can use it.</p>}

      <Fine>Stored in {shared ? "your team's cloud vault" : audience === "device" ? "this Mac's keychain only" : "your Mac's keychain and your cloud vault"}.</Fine>
    </Sheet>
  );
}
