/* What a section's status badge says: who saved the setting, or where else it comes from. */
import type { BadgeVariant } from './components/badge.tsx';

export type Status = { text: string; variant: BadgeVariant };

export const setBy = (login: string | undefined): Status => ({ text: `Set by ${login ?? 'unknown'}`, variant: 'success' });
export const FROM_VARIABLES: Status = { text: 'From Worker variables', variant: 'info' };
export const NOT_SET: Status = { text: 'Not set', variant: 'outline' };
