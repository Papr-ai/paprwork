/**
 * "In your cloud": your apps and jobs that exist in the cloud but not on this
 * computer (made in Claude, on the web, by cloud Pen or on another computer).
 * Nothing installs until you press Install, and installed jobs stay paused here
 * until you turn them on: a job on this computer can use your files, keychain
 * and browser sessions, so you see what it runs first.
 */
import { useCallback, useEffect, useState } from "react";
import { getGatewayHttpBase } from "../../utils/gatewayHttpBase";
import { relativeWhen } from "../../utils/appsHome";
import { HomeIcon } from "./HomeIcon";
import "./CloudNotHereView.css";

interface JobSummary {
  id: string;
  name: string;
  type: string;
  madeIn: string;
  createdAt: string | null;
  schedule: { enabled: boolean; cron?: string; intervalMs?: number; atTime?: string; timezone?: string } | null;
  requiredKeys: string[];
  command: string;
  runsInCloud: boolean;
}
interface AppNotHere { appId: string; name: string; description: string; updatedAt: string | null; jobs: JobSummary[] }
interface View {
  apps: AppNotHere[];
  jobs: JobSummary[];
  pausedJobs: Array<{ id: string; name: string; appTitle: string | null }>;
  signedOut?: boolean;
}

const api = (p: string, init?: RequestInit) => fetch(`${getGatewayHttpBase()}/api/cloud-not-here${p}`, init);

export function scheduleText(s: JobSummary["schedule"]): string {
  if (!s?.enabled) return "Runs when started";
  if (s.cron) return `Schedule: ${s.cron}${s.timezone ? ` (${s.timezone})` : ""}`;
  if (s.intervalMs) return `Every ${Math.round(s.intervalMs / 60_000)} min`;
  if (s.atTime) return `Once at ${s.atTime}`;
  return "On a schedule";
}

function JobFacts({ job }: { job: JobSummary }) {
  return (
    <div className="cnh-job">
      <div className="cnh-job__head">
        <strong>{job.name}</strong>
        <span>{job.type} · made in {job.madeIn}{job.createdAt ? ` · ${relativeWhen(job.createdAt)}` : ""}</span>
      </div>
      <div className="cnh-job__facts">
        <span>{scheduleText(job.schedule)}</span>
        <span>{job.runsInCloud ? "Runs in the cloud" : "Would run on this computer"}</span>
        <span>{job.requiredKeys.length ? `Keys: ${job.requiredKeys.join(", ")}` : "No keys declared"}</span>
      </div>
      {job.command ? <code className="cnh-job__cmd">{job.command}</code> : null}
    </div>
  );
}

export function CloudNotHereView({ onBack, onChanged }: { onBack: () => void; onChanged: () => void }) {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api("");
      if (!res.ok) throw new Error(`Couldn't load (${res.status})`);
      setView((await res.json()) as View);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const act = async (key: string, path: string) => {
    setBusy(key);
    try {
      const res = await api(path, { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; reason?: string };
      if (!body.ok) setError(body.reason ?? "That didn't work");
      onChanged();
      await load();
    } finally {
      setBusy(null);
    }
  };

  const empty = view && !view.apps.length && !view.jobs.length && !view.pausedJobs.length;
  return (
    <div className="cnh">
      <button type="button" className="apps-view__back" onClick={onBack}>
        <HomeIcon name="back" size={14} />
        My apps
      </button>
      <h1 className="apps-view__page-title">In your cloud</h1>
      <p className="apps-view__page-subtitle">
        Your apps and jobs that aren't on this computer yet. Nothing is installed until you choose, and jobs stay
        paused here until you turn them on.
      </p>
      {error ? <p className="cnh__error">{error}</p> : null}
      {!view && !error ? <p className="apps-view__none">Checking your cloud…</p> : null}
      {view?.signedOut ? <p className="apps-view__none">Sign in to Papr to see your cloud.</p> : null}
      {empty && !view?.signedOut ? <p className="apps-view__none">Everything in your cloud is on this computer.</p> : null}

      {view?.pausedJobs.length ? (
        <section className="cnh__sec">
          <h2>Paused on this computer</h2>
          {view.pausedJobs.map((j) => (
            <div key={j.id} className="cnh-row">
              <div className="cnh-row__main">
                <strong>{j.name}</strong>
                <span>{j.appTitle ? `In ${j.appTitle}. ` : ""}Installed from the cloud. It won't run here until you turn it on.</span>
              </div>
              <button type="button" className="apps-view__secondary-btn" disabled={busy !== null}
                onClick={() => void act(`on:${j.id}`, `/jobs/${encodeURIComponent(j.id)}/turn-on`)}>
                {busy === `on:${j.id}` ? "Turning on…" : "Turn on"}
              </button>
            </div>
          ))}
        </section>
      ) : null}

      {view?.apps.length ? (
        <section className="cnh__sec">
          <h2>Apps</h2>
          {view.apps.map((a) => (
            <div key={a.appId} className="cnh-row cnh-row--app">
              <div className="cnh-row__main">
                <strong>{a.name}</strong>
                <span>{a.description || "No description"}{a.updatedAt ? ` · updated ${relativeWhen(a.updatedAt)}` : ""}</span>
                {a.jobs.map((j) => <JobFacts key={j.id} job={j} />)}
              </div>
              <button type="button" className="apps-view__create-btn" disabled={busy !== null}
                onClick={() => void act(`app:${a.appId}`, `/apps/${encodeURIComponent(a.appId)}/install`)}>
                {busy === `app:${a.appId}` ? "Installing…" : "Install"}
              </button>
            </div>
          ))}
        </section>
      ) : null}

      {view?.jobs.length ? (
        <section className="cnh__sec">
          <h2>New jobs for apps you have</h2>
          {view.jobs.map((j) => (
            <div key={j.id} className="cnh-row">
              <div className="cnh-row__main"><JobFacts job={j} /></div>
              <button type="button" className="apps-view__create-btn" disabled={busy !== null}
                onClick={() => void act(`job:${j.id}`, `/jobs/${encodeURIComponent(j.id)}/install`)}>
                {busy === `job:${j.id}` ? "Installing…" : "Install"}
              </button>
            </div>
          ))}
        </section>
      ) : null}

    </div>
  );
}
