/** A Docker storage reading may be out of date after two hours. */
export const STORAGE_STALE_S = 2 * 3600;

export function isStorageStale(ts: number | null, nowS: number): boolean {
  return ts === null || nowS - ts > STORAGE_STALE_S;
}

export function storageAgeLabel(ts: number, nowS: number): string {
  const ageS = nowS - ts;
  if (ageS < 60) return 'just now';
  if (ageS < 3600) return `${Math.round(ageS / 60)} min ago`;
  if (ageS < 48 * 3600) return `${Math.round(ageS / 3600)} h ago`;
  return `${Math.round(ageS / 86_400)} d ago`;
}
