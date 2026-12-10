/*
 * The Notion calls Plus makes, all to `api.notion.com`. Each is one attempt with a time limit, so
 * that it is exactly one subrequest. An answer is reduced to the fields used and its status; an
 * error body is dropped unread, so that it can never reach a log.
 */
import { isKeyPart } from './ids.ts';

const API = 'https://api.notion.com/v1';
/** The API version the block reference documents. */
export const NOTION_VERSION = '2026-03-11';
const TIMEOUT_MS = 5000;

/** The public connection's OAuth client. */
export type NotionClient = { id: string; secret: string };

/** `status` is null when no usable answer arrived. */
export type NotionResult<T> = { ok: true; data: T } | { ok: false; status: number | null };

export type Grant = {
  accessToken: string;
  refreshToken: string | null;
  botId: string;
  workspaceId: string;
  workspaceName: string;
};

export type Block = {
  id: string;
  type: string;
  parent?: { type?: string; page_id?: string; block_id?: string };
  in_trash?: boolean;
  [type: string]: unknown;
};

export type Children = { results: Block[]; next_cursor?: string | null; has_more?: boolean };

async function request(
  path: string,
  method: 'GET' | 'POST',
  authorization: string,
  body?: unknown,
): Promise<NotionResult<unknown>> {
  try {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        'Authorization': authorization,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, status: response.status };
    }
    return { ok: true, data: await response.json() };
  } catch {
    return { ok: false, status: null };
  }
}

const basic = ({ id, secret }: NotionClient) => `Basic ${btoa(`${id}:${secret}`)}`;

export function authorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    owner: 'user',
    state,
  });
  return `${API}/oauth/authorize?${query}`;
}

export async function exchangeCode(client: NotionClient, code: string, redirectUri: string): Promise<NotionResult<Grant>> {
  const answer = await request('/oauth/token', 'POST', basic(client), {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });
  if (!answer.ok) return answer;
  const data = (answer.data ?? {}) as Record<string, unknown>;
  const { access_token: accessToken, bot_id: botId, workspace_id: workspaceId } = data;
  if (typeof accessToken !== 'string' || !isKeyPart(botId) || !isKeyPart(workspaceId)) return { ok: false, status: null };
  const refreshToken = typeof data.refresh_token === 'string' ? data.refresh_token : null;
  const workspaceName = typeof data.workspace_name === 'string' ? data.workspace_name : workspaceId;
  return { ok: true, data: { accessToken, refreshToken, botId, workspaceId, workspaceName } };
}

export async function refreshGrant(
  client: NotionClient,
  refreshToken: string,
): Promise<NotionResult<{ accessToken: string; refreshToken: string | null }>> {
  const answer = await request('/oauth/token', 'POST', basic(client), { grant_type: 'refresh_token', refresh_token: refreshToken });
  if (!answer.ok) return answer;
  const data = (answer.data ?? {}) as Record<string, unknown>;
  if (typeof data.access_token !== 'string') return { ok: false, status: null };
  const next = typeof data.refresh_token === 'string' ? data.refresh_token : null;
  return { ok: true, data: { accessToken: data.access_token, refreshToken: next } };
}

export const revokeToken = (client: NotionClient, token: string) =>
  request('/oauth/revoke', 'POST', basic(client), { token });

export const retrieveBlock = (token: string, id: string) =>
  request(`/blocks/${id}`, 'GET', `Bearer ${token}`) as Promise<NotionResult<Block>>;

/** One page of a block's (or a page's) first-level children. */
export const listChildren = (token: string, id: string, options: { cursor?: string; pageSize?: number } = {}) => {
  const query = new URLSearchParams({ page_size: String(options.pageSize ?? 100) });
  if (options.cursor) query.set('start_cursor', options.cursor);
  return request(`/blocks/${id}/children?${query}`, 'GET', `Bearer ${token}`) as Promise<NotionResult<Children>>;
};
