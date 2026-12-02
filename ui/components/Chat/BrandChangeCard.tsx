/**
 * Pen's "Change the workspace brand?" card (update_brand, scope workspace).
 * Shows before → after per field. Apply saves it for the whole team; Undo puts back what Apply replaced.
 * Non-admins see who can make the change instead.
 */
import { useEffect, useState } from "react";
import { getGatewayHttpBase } from "../../utils/gatewayHttpBase";
import "./MentionCard.css";
import "./BrandChangeCard.css";

interface Diff { field: string; label: string; before: string; after: string }
export interface BrandChangeData {
  type: "brand_change" | "brand_needs_admin" | "brand_app_change";
  changeId?: string; reason?: string; diff: Diff[];
  admins?: Array<{ name: string; email: string }>; appId?: string;
}

const TOOL = "update_brand";
export function parseBrandChange(toolName: string, args: unknown, result: unknown): BrandChangeData | null {
  const name = toolName === "run_deferred_tool" ? (args as { tool_name?: string } | undefined)?.tool_name : toolName;
  if (name !== TOOL || !result) return null;
  try {
    const r = (typeof result === "string" ? JSON.parse(result) : result) as { data?: BrandChangeData };
    const d = r?.data;
    return d && /^brand_/.test(d.type) && Array.isArray(d.diff) && d.diff.length ? d : null;
  } catch {
    return null;
  }
}

type State = "pending" | "applied" | "undone" | "dismissed";
const GATEWAY = getGatewayHttpBase();
const isColor = (field: string) => field.startsWith("colors.");

function Value({ field, value }: { field: string; value: string }) {
  if (!value) return <span className="brand-change__empty">not set</span>;
  return (
    <span className="brand-change__value">
      {isColor(field) && /^#[0-9a-f]{3,8}$/i.test(value) ? <i style={{ background: value }} aria-hidden="true" /> : null}
      <span style={field.startsWith("fonts.") ? { fontFamily: value } : undefined}>{value}</span>
    </span>
  );
}

export function BrandChangeCard({ data }: { data: BrandChangeData }) {
  const [state, setState] = useState<State>("pending");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (data.type !== "brand_change" || !data.changeId) return;
    fetch(`${GATEWAY}/api/brand/changes/${data.changeId}`).then((r) => (r.ok ? r.json() : null))
      .then((c: { status?: State } | null) => { if (c?.status) setState(c.status); }).catch(() => undefined);
  }, [data]);

  const act = async (action: "apply" | "undo") => {
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${GATEWAY}/api/brand/changes/${data.changeId}/${action}`, { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setState(action === "apply" ? "applied" : "undone");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const title = data.type === "brand_app_change" ? "Changed this app's brand"
    : data.type === "brand_needs_admin" ? "An admin has to make this change" : "Change the workspace brand?";
  return (
    <section className="mention-card brand-change" aria-label={title}>
      <header><small>{data.type === "brand_app_change" ? "This app" : "Workspace brand"}</small></header>
      <h3>{title}</h3>
      {data.reason ? <p className="mention-card__text">{data.reason}</p> : null}
      <ul className="brand-change__rows">
        {data.diff.map((d) => (
          <li key={d.field}>
            <span className="brand-change__label">{d.label}</span>
            <Value field={d.field} value={d.before} /><span aria-hidden="true">→</span><Value field={d.field} value={d.after} />
          </li>
        ))}
      </ul>
      {data.type === "brand_needs_admin" ? (
        <p className="mention-card__next">
          {data.admins?.length ? `Admins: ${data.admins.map((a) => a.name).join(", ")}.` : "Ask a workspace admin."}
        </p>
      ) : null}
      {data.type === "brand_change" ? (
        <>
          {error ? <p className="mention-card__error" role="alert">{error}</p> : null}
          {state === "applied" ? <p className="mention-card__next" role="status">Applied. Your team gets it within a few minutes.</p> : null}
          {state === "undone" ? <p className="mention-card__next" role="status">Undone. The brand is back to how it was.</p> : null}
          {state === "dismissed" ? <p className="mention-card__next">Not applied.</p> : null}
          <div className="mention-acts">
            {state === "pending" ? (
              <>
                <button type="button" className="mention-primary" disabled={busy} onClick={() => void act("apply")}>
                  {busy ? "Applying…" : "Apply for workspace"}
                </button>
                <button type="button" className="mention-ghost" disabled={busy} onClick={() => setState("dismissed")}>Not now</button>
              </>
            ) : state === "applied" ? (
              <button type="button" className="mention-ghost" disabled={busy} onClick={() => void act("undo")}>{busy ? "Undoing…" : "Undo"}</button>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
