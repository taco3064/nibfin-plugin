/* What the tests of the Sentry public integration share: its configuration and a connected organization. */
import { putSentryAuth } from '../../src/settings/store.ts';
import type { Env } from '../../src/index.ts';
import type { MemoryIndex, MemoryObjects } from './fake.ts';

export const APP = {
  SENTRY_INTEGRATION_CLIENT_ID: 'sentry-client-id',
  SENTRY_INTEGRATION_CLIENT_SECRET: 'sentry-client-secret',
  SENTRY_INTEGRATION_SLUG: 'nibfin-plus',
} satisfies Partial<Env>;

export const UUID = '7a485448-a9e2-4c85-8a3c-4f44175783c9';
export const OTHER_UUID = '00000000-1111-2222-3333-444444444444';

export const later = (ms: number) => new Date(Date.now() + ms).toISOString();

export const grant = (token: string, expiresAt = later(8 * 3600_000)) =>
  () => Response.json({ token, refreshToken: 'refresh', expiresAt }, { status: 201 });

/** Stores `sentryInstallation` as `acme`, connected by the user 5 to `installation`. */
export async function connect(
  objects: MemoryObjects,
  index: MemoryIndex,
  { installation = 1, sentryInstallation = UUID, token = 'sentry-token', expiresAt = later(8 * 3600_000), userId = 5 } = {},
): Promise<void> {
  index.storage(sentryInstallation).data.set('installation', installation);
  await putSentryAuth(installation, objects.store(), sentryInstallation, {
    organization: 'acme',
    token,
    expiresAt,
    connectedBy: { id: userId, login: userId === 5 ? 'alice' : 'bob' },
    connectedAt: '2026-12-10T00:00:00.000Z',
  });
}
