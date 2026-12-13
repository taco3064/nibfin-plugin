/*
 * A saved time as `YYYY-MM-DD HH:mm UTC`. The pages run no script, so the viewer's time zone is not
 * known. `unknown` for a missing or unreadable value.
 */
export function formatTime(iso?: string): string {
  const time = new Date(iso ?? '');
  return Number.isNaN(time.getTime()) ? 'unknown' : `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
