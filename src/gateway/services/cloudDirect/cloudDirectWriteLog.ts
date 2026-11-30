/**
 * Cloud-direct writes made during one cloud agent run (#1188).
 *
 * They go straight to the Turso primary, so nothing on the desktop path (push
 * bookends, replica watcher) tells the owner's desktop that the team database
 * changed. The gateway drains this log when the run ends and hands it to memory,
 * which wakes the owner's desktop and bumps the sync index.
 *
 * Module state is fine: the gateway serves one request per instance.
 */
const written = new Map<string, string | undefined>();

export function recordCloudDirectWrite(tursoDatabase: string, dbId?: string): void {
  const name = tursoDatabase.trim();
  if (!name) return;
  const trimmedDbId = dbId?.trim() || undefined;
  if (!written.has(name) || (trimmedDbId && !written.get(name))) {
    written.set(name, trimmedDbId);
  }
}

export interface CloudDirectWrittenDb {
  tursoShortName: string;
  dbId?: string;
}

/** Return and clear everything written since the last drain. */
export function drainCloudDirectWrites(): CloudDirectWrittenDb[] {
  const out = [...written].map(([tursoShortName, dbId]) => ({
    tursoShortName,
    ...(dbId ? { dbId } : {}),
  }));
  written.clear();
  return out;
}
