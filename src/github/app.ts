import githubAppJwt from 'universal-github-app-jwt';

const API = 'https://api.github.com';
const USER_AGENT = 'nibfin-plus';
/** One first attempt and three retries. */
export const ATTEMPTS = 4;
/** The config read gets one retry only: it comes before the calls that send a retest. */
const CONFIG_ATTEMPTS = 2;
/**
 * Bounds each attempt. Background work gets 30 seconds after the Worker has
 * answered, and a retest makes six GitHub calls in it with up to 22 attempts, 44
 * seconds: the source token, config read, source permission, target token, target
 * permission and dispatch. When calls answer in time this is far inside the limit;
 * in an outage the work can be cancelled before it writes its log line.
 */
export const ATTEMPT_TIMEOUT_MS = 2000;

export type AppCredentials = {
  GITHUB_APP_ID: string;
  /** PEM in PKCS#8 form; the Workers build of the JWT library rejects PKCS#1. */
  GITHUB_APP_PRIVATE_KEY: string;
};

export type Step = 'installation' | 'token' | 'config' | 'dispatch' | 'filing' | 'artifact' | 'user' | 'oauth' | 'permission' | 'alerts';

/** Why a call was given up. It carries no response body or library message, so it is safe to log. */
export type Failure = {
  ok: false;
  reason: 'app-key-invalid' | 'github-api-failed';
  step: Step | null;
  /** The last HTTP status, or null when no complete answer arrived. */
  status: number | null;
};

/** `link` is the `Link` header of a paginated answer, when it has one. */
export type Result<T> = { ok: true; data: T; status: number; link?: string | null } | Failure;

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
  /** How many times the call is sent at most; a caller that drives its own resends passes 1. */
  attempts?: number;
  /** Bounds each attempt, in milliseconds; a caller that is not bound by the 30 seconds of background work may pass more. */
  timeoutMs?: number;
};

const apiHeaders = (bearer: string) => ({
  'Accept': 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': USER_AGENT,
  'Authorization': `Bearer ${bearer}`,
});

/** Mints the short-lived JWT that authenticates as the App itself. Throws on an unusable key. */
export async function appJwt(env: AppCredentials): Promise<string> {
  const { token } = await githubAppJwt({ id: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY });
  return token;
}

/** Sends one REST call, retrying on a network error, a timeout or a non-2xx answer. */
export async function githubRequest({
  step,
  method,
  path,
  bearer,
  body,
  applied,
  attempts = ATTEMPTS,
  timeoutMs = ATTEMPT_TIMEOUT_MS,
}: Call): Promise<Result<unknown>> {
  let status: number | null = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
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
        headers: apiHeaders(bearer),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      status = response.status;
      if (response.ok) return { ok: true, data: text ? JSON.parse(text) : null, status, link: response.headers.get('Link') };
    } catch (error) {
      // A SyntaxError means an answer arrived but was not JSON, so its status still stands.
      if (!(error instanceof SyntaxError)) status = null;
    }
  }
  return { ok: false, reason: 'github-api-failed', step, status };
}

/**
 * Gets a token of the App's installation on `repository` (`owner/repo`). It reaches every
 * repository of the installation, with no more than the permissions `access` names.
 */
export async function installationToken(
  env: AppCredentials,
  repository: string,
  access: { permissions: Record<string, 'read' | 'write'> },
): Promise<Result<string>> {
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

  const granted = await githubRequest({
    step: 'token',
    method: 'POST',
    path: `/app/installations/${id}/access_tokens`,
    bearer: jwt,
    body: { permissions: access.permissions },
  });
  if (!granted.ok) return granted;
  const token = (granted.data as { token?: unknown } | null)?.token;
  if (typeof token !== 'string') {
    return { ok: false, reason: 'github-api-failed', step: 'token', status: granted.status };
  }
  return { ok: true, data: token, status: granted.status };
}

/**
 * Gets a token of the installation `installationId`, limited to the repositories named by id and,
 * when given, to `permissions`. Without a repository id nothing is requested, since GitHub would
 * then not limit the token.
 */
export async function installationTokenFor(
  env: AppCredentials,
  installationId: number,
  repositoryIds: number[],
  permissions?: Record<string, 'read' | 'write'>,
): Promise<Result<string>> {
  if (!repositoryIds.length) return { ok: false, reason: 'github-api-failed', step: 'token', status: null };
  let jwt: string;
  try {
    jwt = await appJwt(env);
  } catch {
    return { ok: false, reason: 'app-key-invalid', step: null, status: null };
  }
  const granted = await githubRequest({
    step: 'token',
    method: 'POST',
    path: `/app/installations/${installationId}/access_tokens`,
    bearer: jwt,
    body: { repository_ids: repositoryIds, permissions },
  });
  if (!granted.ok) return granted;
  const token = (granted.data as { token?: unknown } | null)?.token;
  if (typeof token !== 'string') {
    return { ok: false, reason: 'github-api-failed', step: 'token', status: granted.status };
  }
  return { ok: true, data: token, status: granted.status };
}

/**
 * Gets a token of the installation `installationId` that reaches all its repositories, limited to
 * `permissions`.
 */
export async function installationWideToken(
  env: AppCredentials,
  installationId: number,
  permissions: Record<string, 'read' | 'write'>,
): Promise<Result<string>> {
  let jwt: string;
  try {
    jwt = await appJwt(env);
  } catch {
    return { ok: false, reason: 'app-key-invalid', step: null, status: null };
  }
  const granted = await githubRequest({
    step: 'token',
    method: 'POST',
    path: `/app/installations/${installationId}/access_tokens`,
    bearer: jwt,
    body: { permissions },
  });
  if (!granted.ok) return granted;
  const token = (granted.data as { token?: unknown } | null)?.token;
  if (typeof token !== 'string') {
    return { ok: false, reason: 'github-api-failed', step: 'token', status: granted.status };
  }
  return { ok: true, data: token, status: granted.status };
}

/** What `.nibfin/settings.json` on the default branch declares about verification. */
export type NibfinConfig = {
  /** A `verify` object without `waitForCi: true`. */
  verificationLine: boolean;
  /** The verification line also declares a `test` stage, by `workflow` or by `run`. */
  testStage: boolean;
};

const NO_CONFIG: NibfinConfig = { verificationLine: false, testStage: false };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown): boolean => typeof value === 'string' && value !== '';

/** What the text of a `.nibfin/settings.json` declares; text that is not JSON declares nothing. */
function declaredConfig(content: unknown): NibfinConfig {
  try {
    const bytes = Uint8Array.from(atob(content as string), (char) => char.charCodeAt(0));
    const config = JSON.parse(new TextDecoder().decode(bytes));
    const verify: unknown = config?.verify;
    if (!isObject(verify) || config.waitForCi === true) return NO_CONFIG;
    const test = verify.test;
    return { verificationLine: true, testStage: isObject(test) && (isText(test.workflow) || isText(test.run)) };
  } catch {
    return NO_CONFIG;
  }
}

/**
 * Reads `.nibfin/settings.json` on the default branch of `repository` (`owner/repo`) and tells
 * whether it declares a verification line (a `verify` object without `waitForCi: true`) and whether
 * that line has a `test` stage. A missing file (404) declares none; any other failed read is
 * returned as a failure, since the mode is then unknown.
 */
export async function readNibfinConfig(token: string, repository: string): Promise<Result<NibfinConfig>> {
  const file = await githubRequest({
    step: 'config',
    method: 'GET',
    path: `/repos/${repository}/contents/.nibfin/settings.json`,
    bearer: token,
    attempts: CONFIG_ATTEMPTS,
  });
  if (!file.ok) return file.status === 404 ? { ok: true, data: NO_CONFIG, status: 404 } : file;
  const content = (file.data as { content?: unknown } | null)?.content;
  return { ok: true, data: declaredConfig(content), status: file.status };
}

/** The whole body, or null when it is, or says it is, longer than `max` bytes. */
async function readCapped(response: Response, max: number): Promise<Uint8Array | null> {
  if (Number(response.headers.get('Content-Length')) > max) {
    await response.body?.cancel();
    return null;
  }
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  const reader = (response.body ?? new Blob([]).stream()).getReader();
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    length += read.value.byteLength;
    if (length > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(new Uint8Array(read.value));
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/**
 * Downloads the zip archive of an Actions artifact of `repository`. GitHub answers with a
 * redirect to a short-lived storage URL, which is fetched without the token: the redirect is
 * never followed by `fetch` itself. Each attempt covers both requests, under one time limit, and
 * is retried like a REST call; an archive larger than `maxBytes` is given up at once.
 */
export async function downloadArtifact(
  token: string,
  repository: string,
  id: number,
  maxBytes: number,
): Promise<Result<Uint8Array>> {
  let status: number | null = null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      const signal = AbortSignal.timeout(ATTEMPT_TIMEOUT_MS);
      const redirect = await fetch(`${API}/repos/${repository}/actions/artifacts/${id}/zip`, {
        method: 'GET',
        headers: apiHeaders(token),
        redirect: 'manual',
        signal,
      });
      status = redirect.status;
      await redirect.body?.cancel();
      const location = redirect.headers.get('Location');
      if (status < 300 || status >= 400 || !location) continue;
      const response = await fetch(location, { method: 'GET', headers: { 'User-Agent': USER_AGENT }, signal });
      status = response.status;
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      const bytes = await readCapped(response, maxBytes);
      if (!bytes) break;
      return { ok: true, data: bytes, status };
    } catch {
      status = null;
    }
  }
  return { ok: false, reason: 'github-api-failed', step: 'artifact', status };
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
