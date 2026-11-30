/** One Community app on the new chat screen: cover, name, what it does, tools it uses, Get. */

import { useState } from "react";
import { ServiceLogo } from "../Settings/McpServiceRow";
import { appUses, type HomeServer } from "../../utils/newChatHome";
import { catalogCoverUrl } from "../../utils/catalogPreviewUrl";
import { useColorScheme } from "../../utils/catalogScheme";
import type { CommunityCatalogEntry } from "../../../src/core/types/communityCatalog";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function imageIcon(icon: string | undefined): string | null {
  const t = (icon ?? "").trim();
  return /^(data:image\/|https?:\/\/)/.test(t) ? t : null;
}

function hue(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

export function DiscoverCard({
  entry,
  servers,
  installed,
  onGet,
}: {
  entry: CommunityCatalogEntry;
  servers: HomeServer[];
  installed: boolean;
  onGet: () => void;
}) {
  const [coverOk, setCoverOk] = useState(true);
  // Same cover as Community: dark/light set, fetched through the gateway as the signed-in user.
  const cover = catalogCoverUrl(entry, useColorScheme());
  const uses = appUses(entry);
  const logos = uses
    .map((u) => servers.find((s) => norm(s.id) === norm(u) || norm(s.name) === norm(u)))
    .filter((s): s is HomeServer => Boolean(s));
  const icon = imageIcon(entry.icon);
  const line = entry.headline?.trim() || entry.description;

  return (
    <button
      type="button"
      className="nch-card"
      onClick={onGet}
      aria-label={`${installed ? "Open" : "Get"} ${entry.name}`}
      data-testid="discover-card"
    >
      <span className="nch-card__cov" style={{ ["--h" as string]: hue(entry.name) }}>
        {cover && coverOk ? (
          <img src={cover} alt="" loading="lazy" onError={() => setCoverOk(false)} />
        ) : icon ? (
          <img className="nch-card__icon" src={icon} alt="" />
        ) : (
          <span className="nch-card__ini">{entry.name.slice(0, 1).toUpperCase()}</span>
        )}
      </span>
      <span className="nch-card__b">
        <span className="nch-card__t">
          <span className="nch-card__n">{entry.name}</span>
          <span className={installed ? "nch-tag" : "nch-get"}>{installed ? "Open" : "Get"}</span>
        </span>
        {entry.author ? <span className="nch-card__by">by {entry.author}</span> : null}
        <span className="nch-card__l">{line}</span>
        <span className="nch-card__f">
          {uses.length ? (
            <>
              <span>Uses</span>
              {logos.length ? (
                <span className="nch-logos">
                  {logos.map((s) => (
                    <ServiceLogo key={s.id} server={s} size="sm" />
                  ))}
                </span>
              ) : (
                <span>{uses.join(", ")}</span>
              )}
            </>
          ) : (
            <span>No setup needed</span>
          )}
        </span>
      </span>
    </button>
  );
}
