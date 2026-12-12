/**
 * Key Request Card — the card when the agent asks for an API key.
 * Drawn like the Focus / mention cards (MentionCard.css); docked on the composer while waiting
 * (ComposerDock). Saves the key into the requesting chat's scope: active org + the chat's
 * audience (Only me / Team / Organization).
 */

import { useEffect, useMemo, useState } from "react";
import { useCustomKeysStore } from "../../stores/customKeysStore";
import { useChatStore } from "../../stores/chatStore";
import { gateway } from "../../src/lib/gateway";
import { useProfileStore } from "../../stores/profileStore";
import { OrgMark } from "../Sidebar/OrgMark";
import { defaultOrgSite, orgLogoSrc, useOrgLogos } from "../Sidebar/orgLogoStore";
import { useOrgList } from "../Sidebar/useOrgList";
import { VAULT_AUDIENCE_LABELS } from "../../constants/integrationKeyVaultAudience";
import type { IntegrationKeyVaultAudience } from "../../types/settings";
import "../Sidebar/Sidebar.css";
import "../Sidebar/ProfileFooter.css";
import "./MentionCard.css";
import "./KeyRequestCard.css";

export interface KeyRequestData {
  type: "key_request";
  name: string;
  description: string;
  sourceUrl?: string;
  requiredScopes?: string[];
  suggestedPermission: "always" | "ask";
  status: "awaiting_user_input" | "submitted" | "cancelled";
  message: string;
}

export type KeyAudience = Extract<IntegrationKeyVaultAudience, "user" | "namespace" | "org">;

export interface KeySubmitScope {
  vaultAudience: KeyAudience;
  orgScope: "organization";
  organizationId?: string;
}

interface Props {
  data: KeyRequestData;
  chatId?: string;
  onSubmit: (keyName: string, keyValue: string, permission: "always" | "ask", scope: KeySubmitScope) => void | Promise<void>;
  onCancel: () => void;
  /** Thread copy after the chat moved on: never a live form, just whether the key exists now. */
  closed?: boolean;
}

const AUDIENCES: KeyAudience[] = ["user", "namespace", "org"];

/** JSON-looking values must parse; multi-line values (PEM, JSON) keep their newlines. */
export function checkKeyValue(raw: string): { value: string; error?: string; kind?: string } {
  const value = raw.trim();
  if (!value.startsWith("{") && !value.startsWith("[")) return { value };
  try {
    const parsed = JSON.parse(value);
    return { value, kind: parsed?.type === "service_account" ? `Service account · ${parsed.client_email ?? ""}` : "Valid JSON" };
  } catch (e) {
    return { value, error: `Not valid JSON: ${(e as Error).message}` };
  }
}

/** Save a key from the chat card into the requesting chat's org + audience. Throws so the card can show the error. */
export async function saveRequestedKey(
  name: string,
  value: string,
  permission: "always" | "ask",
  scope: KeySubmitScope,
): Promise<void> {
  await window.electronAPI.customKeys.add({
    name,
    value,
    permission,
    description: "",
    orgScope: scope.orgScope,
    organizationId: scope.organizationId,
    vaultAudience: scope.vaultAudience,
  });
}

/** "Not now" answers the request: clear its blue dot (the gateway raised it when Pen asked). */
function dismissKeyNotice(chatId: string | undefined, name: string): void {
  if (!chatId) return;
  void gateway.send("notifications:resolve", { key: `key.request:${chatId}:${name}` }).catch(() => {});
}

export function KeyRequestCard({ data, chatId, onSubmit, onCancel, closed = false }: Props) {
  const chatScope = useChatStore((s) => (chatId ? s.getChatMemoryScope(chatId) : "user"));
  const [audience, setAudience] = useState<KeyAudience>(chatScope);
  const [raw, setRaw] = useState("");
  const [permission, setPermission] = useState(data.suggestedPermission);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [status, setStatus] = useState(data.status);

  const { orgs, activeId } = useOrgList();
  const branding = useOrgLogos((s) => s.branding);
  const { organizationName, workspaceName, email } = useProfileStore();
  const org = orgs.find((o) => o.id === activeId);
  const orgName = org?.name || organizationName || workspaceName || "This org";
  const orgLogo = org ? orgLogoSrc(branding[org.id], branding[org.id]?.site ?? defaultOrgSite([org.name, org.organizationName], email))
    : orgLogoSrc(undefined, defaultOrgSite([organizationName, workspaceName], email));

  const check = useMemo(() => checkKeyValue(raw), [raw]);
  const multiline = raw.includes("\n") || check.kind !== undefined || check.error !== undefined;
  const canSave = !!check.value && !check.error && !busy;

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setFailed(null);
    try {
      // org.id is the workspace id; the key vault is keyed by the Parse organization id.
      // Undefined falls back to the active org vault — the one get_key / ${KEY} read from.
      await onSubmit(data.name, check.value, permission, { vaultAudience: audience, orgScope: "organization", organizationId: org?.organizationId });
      // Saved: answer every key request for <name> (any chat) so Needs you, the count and the dot clear now.
      void gateway.send("notifications:resolve", { group: `key:${data.name}` }).catch(() => {});
      setRaw("");
      setStatus("submitted");
      void useCustomKeysStore.getState().loadKeys({ force: true });
    } catch (e) {
      setFailed((e as Error)?.message || "Could not save the key");
    } finally {
      setBusy(false);
    }
  };

  const exists = useCustomKeysStore((s) => s.keys.some((k) => k.name === data.name));
  useEffect(() => {
    if (closed) void useCustomKeysStore.getState().loadKeys();
  }, [closed]);

  if (status !== "awaiting_user_input" || closed) {
    const ok = status === "submitted" || (status === "awaiting_user_input" && exists);
    return (
      <div className="rail-scope key-card key-card--done">
        <OrgMark name={orgName} src={orgLogo} className="key-card__mark" />
        <span><b>{data.name}</b> {ok ? (status === "submitted" ? `saved · ${orgName} · ${VAULT_AUDIENCE_LABELS[audience].label}` : "saved") : "not added. Add it later in Settings → API Keys"}</span>
      </div>
    );
  }

  return (
    <section className="rail-scope mention-card key-card" aria-label={`Pen needs ${data.name}`}>
      <header>
        <small>Pen needs a key</small>
        {permission === "ask" ? <em className="mention-chip">asks each use</em> : null}
      </header>
      <h3 className="key-card__name">{data.name}</h3>
      {data.description && <p className="mention-card__text">{data.description}</p>}
      {data.sourceUrl && (
        <a className="key-card__link" href={`https://${data.sourceUrl.replace(/^https?:\/\//, "")}`} target="_blank" rel="noopener noreferrer">
          Get it from {data.sourceUrl}
        </a>
      )}

      {multiline ? (
        <textarea className="key-card__input key-card__input--area" value={raw} spellCheck={false} autoFocus
          onChange={(e) => setRaw(e.target.value)} disabled={busy} aria-label={`${data.name} value`} />
      ) : (
        <input className="key-card__input" type="password" value={raw} placeholder="Paste key" spellCheck={false} autoFocus
          autoComplete="off" onChange={(e) => setRaw(e.target.value)} disabled={busy} aria-label={`${data.name} value`}
          onPaste={(e) => { const t = e.clipboardData.getData("text"); if (t.includes("\n")) { e.preventDefault(); setRaw(t); } }}
          onKeyDown={(e) => e.key === "Enter" && save()} />
      )}
      {(check.error || check.kind) && <small className={`key-card__hint${check.error ? " is-error" : ""}`}>{check.error ?? check.kind}</small>}

      <div className="key-card__group">
        <span className="key-card__label">Who can use it</span>
        <div className="key-card__seg" role="radiogroup" aria-label="Who can use it">
          {AUDIENCES.map((a) => (
            <button key={a} type="button" role="radio" aria-checked={a === audience}
              className={`key-card__segbtn${a === audience ? " is-active" : ""}`} onClick={() => setAudience(a)} disabled={busy}
              title={a === "org" ? `Everyone in ${orgName}` : a === "namespace" ? "Everyone on this team" : "Only you"}>
              {a === "org" ? <OrgMark name={orgName} src={orgLogo} /> : null}
              {a === "user" ? "Only me" : a === "namespace" ? "Team" : "Whole org"}
            </button>
          ))}
        </div>
      </div>

      <label className="key-card__ask">
        <input type="checkbox" checked={permission === "ask"} onChange={(e) => setPermission(e.target.checked ? "ask" : "always")} disabled={busy} />
        Ask before each use
      </label>

      {failed && <p className="mention-card__error" role="alert">{failed}</p>}
      <div className="mention-acts">
        <button type="button" className="mention-primary" onClick={save} disabled={!canSave}>{busy ? "Saving…" : "Save key"}</button>
        <button type="button" className="mention-ghost" onClick={() => { setStatus("cancelled"); dismissKeyNotice(chatId, data.name); onCancel(); }} disabled={busy}>Not now</button>
      </div>
    </section>
  );
}

/** Parse key request data from a request_key tool result. */
export function parseKeyRequestFromToolResult(toolName: string, result: string | unknown): KeyRequestData | null {
  if (toolName !== "request_key") return null;
  try {
    const parsed = typeof result === "string" ? JSON.parse(result) : result;
    const data = (parsed as { data?: Record<string, unknown> }).data || (parsed as Record<string, unknown>);
    if (data.type !== "key_request") return null;
    return {
      type: "key_request",
      name: String(data.name),
      description: String(data.description ?? ""),
      sourceUrl: data.sourceUrl as string | undefined,
      requiredScopes: data.requiredScopes as string[] | undefined,
      suggestedPermission: (data.suggestedPermission as "always" | "ask") || "ask",
      status: (data.status as KeyRequestData["status"]) || "awaiting_user_input",
      message: String(data.message || `Waiting for user to provide ${data.name}...`),
    };
  } catch {
    return null;
  }
}
