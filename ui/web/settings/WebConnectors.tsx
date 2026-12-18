/**
 * apps.papr.ai Settings › Connectors. Sign in to a service in a popup; the server finishes it and
 * saves the sign-in to your vault, so Pen and Papr Work on every computer can use it. Sign-ins
 * made in Papr Work earlier show here too (they live in the same vault).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RowButton, ServiceLogo, ServiceRow } from "../../components/Settings/McpServiceRow";
import "../../components/Settings/McpConnectionsTab.css";

export interface WebConnector {
  id: string; name: string; url: string; description?: string; category?: string;
  state: "connected" | "needs_reauth" | "disconnected"; shared: boolean; needsSetup: boolean;
}

const POLL_MS = 1500;
const POPULAR = ["notion", "linear", "googledrive", "gmail", "atlassian", "asana", "airtable", "stripe"];

async function api<T>(path: string, method = "GET"): Promise<T> {
  const res = await fetch(`/settings-api/api/connectors${path}`, { method, credentials: "same-origin" });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

export function WebConnectors({ onCount }: { onCount?: (n: number) => void }) {
  const [servers, setServers] = useState<WebConnector[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const poll = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      setServers((await api<{ servers: WebConnector[] }>("")).servers);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
      setServers((s) => s ?? []);
    }
  }, []);
  useEffect(() => { void load(); return () => { if (poll.current) clearInterval(poll.current); }; }, [load]);

  const finish = useCallback((msg?: string) => {
    if (poll.current) clearInterval(poll.current);
    poll.current = null;
    setWaiting(null);
    if (msg) setError(msg);
    void load();
  }, [load]);

  const connect = async (s: WebConnector) => {
    setError(null);
    // Open the window inside the click so the browser doesn't block it, then point it at the sign-in.
    const win = window.open("about:blank", "papr-connect", "width=520,height=720");
    setBusy(s.id);
    try {
      const { sessionId, authorizeUrl } = await api<{ sessionId: string; authorizeUrl: string }>(`/${s.id}/connect`, "POST");
      if (win) win.location.href = authorizeUrl; else window.location.assign(authorizeUrl);
      setWaiting(s.id);
      poll.current = setInterval(() => {
        void api<{ status: string; error?: string }>(`/sessions/${sessionId}`).then((r) => {
          if (r.status === "completed") finish();
          else if (r.status === "failed") finish(r.error || `Couldn't connect ${s.name}.`);
          else if (r.status === "expired") finish("Sign-in took too long. Try again.");
        }).catch(() => {});
      }, POLL_MS);
    } catch (e) {
      win?.close();
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (s: WebConnector) => {
    if (!window.confirm(`Disconnect ${s.name}? Pen and Papr Work stop using your sign-in.`)) return;
    setBusy(s.id);
    try { await api(`/${s.id}/disconnect`, "POST"); } catch (e) { setError((e as Error).message); }
    setBusy(null);
    void load();
  };

  const { mine, add } = useMemo(() => {
    const all = servers ?? [];
    const q = query.trim().toLowerCase();
    const free = all.filter((s) => s.state === "disconnected" && s.category !== "Custom");
    const match = (s: WebConnector) => `${s.name} ${s.description ?? ""} ${s.category ?? ""}`.toLowerCase().includes(q);
    const rank = (s: WebConnector) => { const i = POPULAR.indexOf(s.id); return i < 0 ? 99 : i; };
    return {
      mine: all.filter((s) => s.state !== "disconnected").sort((a, b) => Number(a.state === "connected") - Number(b.state === "connected")),
      add: (q ? free.filter(match) : [...free].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))),
    };
  }, [servers, query]);
  useEffect(() => { if (servers) onCount?.(mine.length); }, [servers, mine.length, onCount]);

  if (!servers) {
    return <div className="svc-sec" aria-busy="true"><div className="svc-list svc-list--skeleton">{[0, 1, 2].map((i) => <div key={i} className="svc-row svc-row--skeleton" />)}</div></div>;
  }

  const row = (s: WebConnector) => {
    if (waiting === s.id) {
      return <ServiceRow key={s.id} server={s} tone="wait" status="Finish signing in in the window that opened"
        action={<RowButton onClick={() => finish()}>Cancel</RowButton>} />;
    }
    if (s.state === "connected") {
      return <ServiceRow key={s.id} server={s} tone="ok" status={s.shared ? "Shared with you by a teammate" : "Connected · works on all your devices"}
        action={s.shared ? undefined : <RowButton disabled={busy === s.id} onClick={() => void disconnect(s)}>Disconnect</RowButton>} />;
    }
    if (s.state === "needs_reauth") {
      return <ServiceRow key={s.id} server={s} tone="warn" status={`Sign-in expired · Pen can't use ${s.name}`}
        action={<RowButton primary disabled={busy === s.id} onClick={() => void connect(s)}>Reconnect</RowButton>} />;
    }
    return <ServiceRow key={s.id} server={s} status={s.description ?? s.category ?? ""} tag={s.needsSetup ? "Setup" : undefined}
      dim={s.needsSetup}
      action={s.needsSetup ? undefined : <RowButton disabled={busy === s.id || !!waiting} onClick={() => void connect(s)}>{busy === s.id ? "Opening…" : "Connect"}</RowButton>} />;
  };

  return (
    <div className="mcp-tab">
      {error && <div className="mcp-tab__error" role="alert">{error}</div>}
      {mine.length > 0 ? (
        <section className="svc-sec">
          <div className="svc-sec__h"><h3>Connected</h3><span>{mine.length}</span></div>
          <div className="svc-list">{mine.map(row)}</div>
        </section>
      ) : (
        <section className="svc-empty">
          <div className="svc-empty__marks">{add.slice(0, 4).map((s) => <ServiceLogo key={s.id} server={s} />)}</div>
          <h2>Connect the tools you already use</h2>
          <p>Pen can then search, report on and update them for you. You sign in with the service directly; there are no keys to copy.</p>
        </section>
      )}
      <section className="svc-sec">
        <div className="svc-sec__h"><h3>Add a service</h3></div>
        <label className="svc-search">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
            <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
          </svg>
          <input type="search" aria-label="Search services" placeholder={`Search ${add.length} services`} value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <div className="svc-list">{add.length ? add.map(row) : <p className="svc-hint">No match. Custom servers and website logins are added in Papr Work.</p>}</div>
        <p className="svc-hint svc-hint--below">Services marked Setup need an admin to register them once in Papr Work.</p>
      </section>
    </div>
  );
}
