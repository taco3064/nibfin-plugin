import githubAppJwt from 'universal-github-app-jwt';

const API = 'https://api.github.com';
/** One first attempt and three retries. */
const ATTEMPTS = 4;
/**
 * Bounds each attempt. The twelve attempts of the three calls behind a retest
 * dispatch then still end within the 30 seconds that background work gets after
 * the Worker has answered; work that makes more calls has no such guarantee.
 */
const ATTEMPT_TIMEOUT_MS = 2000;

export type AppCredentials = {
  GITHUB_APP_ID: string;
  /** PEM in PKCS#8 form; the Workers build of the JWT library rejects PKCS#1. */
  GITHUB_APP_PRIVATE_KEY: string;
};

export type Step = 'installation' | 'token' | 'dispatch' | 'filing';

/** Why a call was given up. It carries no response body or library message, so it is safe to log. */
export type Failure = {
  ok: false;
  reason: 'app-key-invalid' | 'github-api-failed';
  step: Step | null;
  /** The last HTTP status, or null when no complete answer arrived. */
  status: number | null;
};

export type Result<T> = { ok: true; data: T; status: number } | Failure;

type Call = {
  step: Step;
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  bearer: string;
  body?: unknown;
  /**
   * For a write that creates something: reads GitHub before each resend and returns what the
   * earlier send created, or undefined when it had no effect. A throw gives the call up, since
   * resending without knowing could create a duplicate.
   */
  applied?: () => Promise<unknown>;
};

/** Mints the short-lived JWT that authenticates as the App itself. Throws on an unusable key. */
export async function appJwt(env: AppCredentials): Promise<string> {
  const { token } = await githubAppJwt({ id: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY });
  return token;
}

/** Sends one REST call, retrying on a network error, a timeout or a non-2xx answer. */
export async function githubRequest({ step, method, path, bearer, body, applied }: Call): Promise<Result<unknown>> {
  let status: number | null = null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    if (attempt > 0 && applied) {
      try {
        const done = await applied();
        if (done !== undefined) return { ok: true, data: done, status: status ?? 200 };
      } catch {
        break;
      }
    }
    try {
      const response = await fetch(`${API}${path}`, {
        method,
        headers: {
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'nibfin-plus',
          'Authorization': `Bearer ${bearer}`,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
      const text = await response.text();
      status = response.status;
      if (response.ok) return { ok: true, data: text ? JSON.parse(text) : null, status };
    } catch (error) {
      // A SyntaxError means an answer arrived but was not JSON, so its status still stands.
      if (!(error instanceof SyntaxError)) status = null;
    }
  }
  return { ok: false, reason: 'github-api-failed', step, status };
}

/** Gets an installation token that reaches only `repository` (`owner/repo`). */
export async function installationToken(env: AppCredentials, repository: string): Promise<Result<string>> {
  let jwt: string;
  try {
    jwt = await appJwt(env);
  } catch {
    return { ok: false, reason: 'app-key-invalid', step: null, status: null };
  }

  const installation = await githubRequest({
    step: 'installation',
    method: 'GET',
    path: `/repos/${repository}/installation`,
    bearer: jwt,
  });
  if (!installation.ok) return installation;
  const id = (installation.data as { id?: unknown } | null)?.id;
  if (typeof id !== 'number') {
    return { ok: false, reason: 'github-api-failed', step: 'installation', status: installation.status };
  }

  const access = await githubRequest({
    step: 'token',
    method: 'POST',
    path: `/app/installations/${id}/access_tokens`,
    bearer: jwt,
    body: { repositories: [repository.slice(repository.indexOf('/') + 1)] },
  });
  if (!access.ok) return access;
  const token = (access.data as { token?: unknown } | null)?.token;
  if (typeof token !== 'string') {
    return { ok: false, reason: 'github-api-failed', step: 'token', status: access.status };
  }
  return { ok: true, data: token, status: access.status };
}

/** Sends a `repository_dispatch` event to `repository` (`owner/repo`). */
export function repositoryDispatch(
  token: string,
  repository: string,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<Result<unknown>> {
  return githubRequest({
    step: 'dispatch',
    method: 'POST',
    path: `/repos/${repository}/dispatches`,
    bearer: token,
    body: { event_type: eventType, client_payload: payload },
  });
}
