import { formatTime } from './time.ts';

/** Who saved a setting, and when. */
export function SetBy({ login, at }: { login: string | undefined; at: string | undefined }) {
  return <p className="text-sm text-muted-foreground">{`Set by ${login ?? 'unknown'} on ${formatTime(at)}`}</p>;
}
