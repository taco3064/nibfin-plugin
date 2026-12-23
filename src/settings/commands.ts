/* The commands the installation object answers. */
import type { Alert } from '../alerts/types.ts';
import type { PublicConnection } from '../sentry/connection.ts';
import type { Choice, DefaultFunction, Owner } from './defaults.ts';
import type { RaisedRelease } from './languages.ts';
import type { SentryAuth } from './sentry-auth.ts';
import type {
  AlertScope,
  FunctionName,
  Link,
  Mapping,
  MappingDrop,
  NotionAuth,
  NotionAuthKey,
  NotionSection,
  NotionTokens,
  ScanRepository,
  Scope,
  SettledAlert,
} from './store.ts';
import type { GateMissing, PausableFunction } from './updates.ts';

export type Command =
  | { command: 'get-repositories'; ids: number[] }
  | { command: 'put-section'; installationId: number; repositoryId: number; fullName: string; section: FunctionName; value: unknown }
  | { command: 'delete-section'; repositoryId: number; section: FunctionName }
  | { command: 'turn-off'; repositoryId: number; fullName: string; section: DefaultFunction; value: Choice }
  | { command: 'record-owner'; repositoryIds: number[] | null; owner: Owner }
  | { command: 'set-pause'; installationId: number; function: PausableFunction; repositoryId: number; ownerId: number | null; stamp?: string }
  | { command: 'put-mapping'; mapping: Mapping }
  | { command: 'delete-mapping'; function: FunctionName; sourceRepositoryId: number }
  | { command: 'put-link'; link: Link }
  | { command: 'drop'; links: string[]; mappings: MappingDrop[] }
  | { command: 'plan-removal'; installationId: number; scope: Scope }
  | { command: 'finish-removal'; scope: Scope; done: number[]; workspaces: string[]; sentry: string[] }
  | { command: 'language-raised'; repositoryId: number }
  | { command: 'record-language'; repositoryId: number; releases: RaisedRelease[]; request: number | null; kind?: 'request' | 'owner'; lines?: string[]; account?: Owner | null }
  | { command: 'upgrade-raised'; repositoryId: number }
  | { command: 'record-upgrade'; repositoryId: number; language: string; target: string; ends: string[]; request: number; account?: Owner | null }
  | { command: 'updates-filed'; repositoryId: number }
  | { command: 'record-updates'; repositoryId: number; request: number }
  | { command: 'updates-gate'; repositoryId: number; setAt: string; missing: GateMissing[] | null }
  | { command: 'put-sentry-auth'; sentryInstallation: string; auth: SentryAuth }
  | { command: 'list-sentry-auths' }
  | { command: 'sentry-token'; sentryInstallation: string; userId: number | null; rejected: string | null }
  | { command: 'save-sentry-project'; repositoryId: number; fullName: string; userId: number; section: PublicConnection }
  | { command: 'sentry-target'; sentryInstallation: string; projectId: string }
  | { command: 'remove-sentry-auth'; sentryInstallation: string; userId: number | null }
  | { command: 'put-notion-auth'; auth: NotionAuth }
  | { command: 'list-notion-auths' }
  | { command: 'get-notion-auth'; key: NotionAuthKey }
  | { command: 'put-notion-section'; repositoryId: number; fullName: string; section: NotionSection }
  | { command: 'delete-notion-section'; repositoryId: number }
  | { command: 'notion-target'; repositoryId: number; workspaceId: string; pageId: string }
  | { command: 'swap-notion-token'; key: NotionAuthKey; usedRefreshToken: string | null; next: NotionTokens }
  | { command: 'plan-notion-revoke'; key: NotionAuthKey }
  | { command: 'finish-notion-revoke'; key: NotionAuthKey }
  | ({ command: 'raise-alert'; alert: Alert; reopened: boolean } & AlertScope)
  | ({ command: 'dismiss-alert'; number: number } & AlertScope)
  | ({ command: 'waiting-alerts' } & AlertScope)
  | { command: 'due-alert-scans'; repositoryId: number; account?: Owner | null }
  | ({ command: 'claim-alert-scan'; stamp: string } & AlertScope)
  | ({ command: 'release-alert-scan'; stamp: string } & AlertScope)
  | ({ command: 'raise-read-alerts'; stamp: string; alerts: Alert[]; last: boolean } & AlertScope)
  | { command: 'start-alert-scans'; installationId: number; repositories: ScanRepository[] }
  | { command: 'permissions-accepted'; installationId: number; repositories: ScanRepository[] }
  | ({ command: 'settle-alerts'; alerts: SettledAlert[]; filed: boolean; request: number | null } & AlertScope);
