/**
 * Settings › Brand — the one workspace brand every app follows.
 * Shared by the whole team (cloud record). Admins edit; everyone else sees it read-only.
 * API: GET/PUT /api/brand/workspace (gateway → memory server).
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  EMPTY_BRAND_FORM,
  FONT_CHOICES,
  PAPR_DEFAULTS,
  STYLE_CHOICES,
  applyImportedBrand,
  brandToForm,
  formIsDirty,
  formToBrand,
  previewVars,
  validateBrandForm,
  type BrandFormValue,
  type WorkspaceBrandResponse,
} from "./brandForm";
import { getGatewayHttpBase } from "../../utils/gatewayHttpBase";
import "./BrandTab.css";

// Dev desktops run the gateway on another port (18799); never hardcode 18789.
const GATEWAY = getGatewayHttpBase();

type Status = { kind: "idle" | "saving" | "saved" | "error"; message?: string };

export function BrandTab() {
  const [loaded, setLoaded] = useState<WorkspaceBrandResponse | null>(null);
  const [form, setForm] = useState<BrandFormValue>(EMPTY_BRAND_FORM);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [importUrl, setImportUrl] = useState("");
  const [importing, setImporting] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch(`${GATEWAY}/api/brand/workspace`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as WorkspaceBrandResponse;
      setLoaded(data);
      setForm(brandToForm(data.brand));
    } catch (err) {
      setLoadError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const saved = useMemo(() => brandToForm(loaded?.brand ?? null), [loaded]);
  const errors = validateBrandForm(form);
  const hasErrors = Object.keys(errors).length > 0;
  const dirty = formIsDirty(form, saved);
  const canEdit = loaded?.canEdit === true;
  const set = (key: keyof BrandFormValue) => (value: string) => {
    setForm((f) => ({ ...f, [key]: value }));
    setStatus({ kind: "idle" });
  };

  const save = async () => {
    setStatus({ kind: "saving" });
    try {
      const res = await fetch(`${GATEWAY}/api/brand/workspace`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ brand: formToBrand(form, loaded?.brand ?? null) }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; brand?: Record<string, unknown> };
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setLoaded((prev) => ({ ...(prev as WorkspaceBrandResponse), brand: body.brand ?? null, canEdit: true }));
      setForm(brandToForm(body.brand ?? null));
      setStatus({ kind: "saved", message: "Saved. Your team gets it within a few minutes." });
    } catch (err) {
      setStatus({ kind: "error", message: (err as Error).message });
    }
  };

  const importFromSite = async () => {
    setImporting(true);
    setStatus({ kind: "idle" });
    try {
      const res = await fetch(`${GATEWAY}/api/brand/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: importUrl }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; brand?: Record<string, unknown> };
      if (!res.ok || !body.brand) throw new Error(body.error || `HTTP ${res.status}`);
      setForm((f) => applyImportedBrand(f, body.brand as Record<string, unknown>));
      setStatus({ kind: "saved", message: "Filled from the website. Check it, then save." });
    } catch (err) {
      setStatus({ kind: "error", message: (err as Error).message });
    } finally {
      setImporting(false);
    }
  };

  if (loadError) {
    return (
      <div className="brand-tab">
        <h2 className="brand-tab__title">Brand</h2>
        <p className="brand-tab__error">Couldn't load the brand ({loadError}).</p>
        <button type="button" className="brand-tab__button" onClick={() => void load()}>Try again</button>
      </div>
    );
  }
  if (!loaded) return <div className="brand-tab"><p className="brand-tab__muted">Loading…</p></div>;

  const field = (key: keyof BrandFormValue, label: string, input: React.ReactNode) => (
    <label className="brand-tab__field">
      <span className="brand-tab__label">{label}</span>
      {input}
      {errors[key] ? <span className="brand-tab__field-error">{errors[key]}</span> : null}
    </label>
  );
  const color = (key: "primary" | "accent" | "highlight", label: string) =>
    field(key, label, (
      <span className="brand-tab__color">
        <input type="color" aria-label={`${label} picker`} disabled={!canEdit}
          value={/^#[0-9a-f]{6}$/i.test(form[key]) ? form[key] : PAPR_DEFAULTS[key]}
          onChange={(e) => set(key)(e.target.value)} />
        <input type="text" className="brand-tab__input" placeholder={PAPR_DEFAULTS[key]} disabled={!canEdit}
          value={form[key]} onChange={(e) => set(key)(e.target.value)} />
      </span>
    ));
  const font = (key: "heading" | "body", label: string) =>
    field(key, label, (
      <select className="brand-tab__input" disabled={!canEdit} value={form[key]} onChange={(e) => set(key)(e.target.value)}>
        {FONT_CHOICES.map((f) => <option key={f.label} value={f.value}>{f.label}</option>)}
        {form[key] && !FONT_CHOICES.some((f) => f.value === form[key]) ? <option value={form[key]}>{form[key]}</option> : null}
      </select>
    ));

  return (
    <div className="brand-tab">
      <header className="brand-tab__header">
        <h2 className="brand-tab__title">Brand</h2>
        <p className="brand-tab__muted">
          One brand for the whole workspace. New apps and published apps use it automatically.
          {loaded.brand ? "" : " Nothing is set yet, so everything uses the Papr look shown here. Change any field to make it yours."}
          {canEdit ? "" : " Only workspace admins can change it."}
          {loaded.source === "local" ? " Offline: showing the copy on this device." : ""}
        </p>
      </header>

      <div className="brand-tab__layout">
        <section className="brand-tab__form" aria-label="Brand settings">
          {canEdit ? (
            <div className="brand-tab__import">
              <input className="brand-tab__input" placeholder="Import from your website, e.g. acme.com"
                value={importUrl} onChange={(e) => setImportUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && importUrl.trim()) void importFromSite(); }} />
              <button type="button" className="brand-tab__button" disabled={!importUrl.trim() || importing}
                onClick={() => void importFromSite()}>{importing ? "Reading…" : "Import"}</button>
            </div>
          ) : null}
          {field("name", "Name", <input className="brand-tab__input" disabled={!canEdit} placeholder="Papr"
            value={form.name} onChange={(e) => set("name")(e.target.value)} />)}
          <div className="brand-tab__group">
            {color("primary", "Primary")}
            {color("accent", "Accent")}
            {color("highlight", "Highlight")}
          </div>
          <div className="brand-tab__group">
            {font("heading", "Headings")}
            {font("body", "Body text")}
          </div>
          <div className="brand-tab__field" role="radiogroup" aria-label="Style">
            <span className="brand-tab__label">Style</span>
            <div className="brand-tab__styles">
              {STYLE_CHOICES.map((c) => (
                <button key={c.label} type="button" role="radio" aria-checked={form.style === c.value} disabled={!canEdit}
                  className={`brand-tab__style${form.style === c.value ? " brand-tab__style--on" : ""}`}
                  onClick={() => set("style")(c.value)}>
                  <strong>{c.label}</strong><span>{c.hint}</span>
                </button>
              ))}
            </div>
          </div>
          {field("logoLight", "Logo (light background)", <input className="brand-tab__input" disabled={!canEdit}
            placeholder="https://… or brand/logo.svg" value={form.logoLight} onChange={(e) => set("logoLight")(e.target.value)} />)}
          {field("logoDark", "Logo (dark background)", <input className="brand-tab__input" disabled={!canEdit}
            placeholder="Optional" value={form.logoDark} onChange={(e) => set("logoDark")(e.target.value)} />)}
          {field("voice", "Voice", <textarea className="brand-tab__input brand-tab__textarea" disabled={!canEdit} rows={2}
            placeholder="One sentence, e.g. Plain, direct, a little warm." value={form.voice}
            onChange={(e) => set("voice")(e.target.value)} />)}

          {canEdit ? (
            <div className="brand-tab__actions">
              <button type="button" className="brand-tab__button brand-tab__button--primary"
                disabled={!dirty || hasErrors || status.kind === "saving"} onClick={() => void save()}>
                {status.kind === "saving" ? "Saving…" : "Save for workspace"}
              </button>
              {dirty ? <button type="button" className="brand-tab__button" onClick={() => setForm(saved)}>Discard</button> : null}
              {status.message ? (
                <span className={status.kind === "error" ? "brand-tab__error" : "brand-tab__muted"} role="status">{status.message}</span>
              ) : null}
            </div>
          ) : null}
        </section>

        <BrandPreview form={form} />
      </div>
      {canEdit ? <BrandSuggestions onApplied={() => void load()} /> : null}
    </div>
  );
}

interface Suggestion { id: string; reason: string; evidence: string[]; diff: Array<{ field: string; label: string; before: string; after: string }> }

/** Ideas from the nightly brand check. Nothing changes until an admin applies one. */
function BrandSuggestions({ onApplied }: { onApplied: () => void }) {
  const [items, setItems] = useState<Suggestion[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    fetch(`${GATEWAY}/api/brand/suggestions`).then((r) => (r.ok ? r.json() : { suggestions: [] }))
      .then((b: { suggestions?: Suggestion[] }) => setItems(b.suggestions ?? [])).catch(() => setItems([]));
  }, []);
  useEffect(refresh, [refresh]);
  if (!items.length) return null;
  const act = async (id: string, action: "apply" | "dismiss") => {
    setBusy(id); setError(null);
    try {
      const res = await fetch(`${GATEWAY}/api/brand/suggestions/${id}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setItems((xs) => xs.filter((x) => x.id !== id));
      if (action === "apply") onApplied();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="brand-suggestions" aria-label="Suggestions">
      <span className="brand-tab__label">Suggestions from Pen</span>
      {error ? <p className="brand-tab__error" role="alert">{error}</p> : null}
      {items.map((s) => (
        <article key={s.id} className="brand-suggestions__item">
          <p className="brand-suggestions__reason">{s.reason}</p>
          <ul className="brand-suggestions__diff">
            {s.diff.map((d) => <li key={d.field}><b>{d.label}</b> {d.before || "not set"} → {d.after || "not set"}</li>)}
          </ul>
          {s.evidence.length ? <p className="brand-tab__muted">Seen in: {s.evidence.join("; ")}</p> : null}
          <div className="brand-suggestions__acts">
            <button type="button" className="brand-tab__button brand-tab__button--primary" disabled={busy === s.id}
              onClick={() => void act(s.id, "apply")}>Apply for workspace</button>
            <button type="button" className="brand-tab__button" disabled={busy === s.id} onClick={() => void act(s.id, "dismiss")}>Dismiss</button>
          </div>
        </article>
      ))}
    </section>
  );
}

function BrandPreview({ form }: { form: BrandFormValue }) {
  const vars = previewVars(form) as React.CSSProperties;
  return (
    <aside className="brand-preview" style={vars} aria-label="Preview">
      <span className="brand-tab__label">Preview</span>
      {(["light", "dark"] as const).map((mode) => (
        <div key={mode} className={`brand-preview__card brand-preview__card--${mode}`}>
          {(mode === "light" ? form.logoLight : form.logoDark || form.logoLight) && /^https:|^data:image/.test(mode === "light" ? form.logoLight : form.logoDark || form.logoLight) ? (
            <img className="brand-preview__logo" alt="" src={mode === "light" ? form.logoLight : form.logoDark || form.logoLight} />
          ) : null}
          <h3 className="brand-preview__heading">{form.name.trim() || "Weekly report"}</h3>
          <p className="brand-preview__body">Revenue is up 12% on last week.</p>
          <div className="brand-preview__bars" aria-hidden="true">
            <span style={{ height: "40%" }} /><span style={{ height: "65%" }} /><span style={{ height: "52%" }} /><span style={{ height: "88%" }} />
          </div>
          <div className="brand-preview__row">
            <button type="button" tabIndex={-1} className="brand-preview__btn">Open</button>
            <span className="brand-preview__chip">New</span>
          </div>
        </div>
      ))}
    </aside>
  );
}
