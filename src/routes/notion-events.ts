/*
 * The webhook of the public Notion connection, whose one subscription carries the events of every
 * workspace that authorized it. An accepted event is recorded in its workspace's object, which
 * starts the filing, and is answered only then, so that Notion sends it again otherwise.
 */
import type { Env } from '../index.ts';
import { isKeyPart, isObjectId, normalizeId } from '../notion/ids.ts';
import { dispatchEvent } from '../notion/workspace.ts';
import { eventTime } from '../proposal/index.ts';
import { Budget } from '../settings/budget.ts';
import { ACCEPTED, blockIds, EVENT_ID, log, reply, signedEvent } from './notion.ts';

export async function notionEvents(request: Request, env: Env): Promise<Response> {
  const payload = await signedEvent(request, env.NOTION_EVENTS_VERIFICATION_TOKEN);
  if (payload instanceof Response) return payload;
  const id = EVENT_ID.test(payload.id) ? payload.id : null;
  const { type, entity, workspace_id: workspaceId } = payload;
  if (!ACCEPTED.has(type) || entity.type !== 'page' || typeof entity.id !== 'string' || !isObjectId(entity.id)) {
    log('notion-ignored', id);
    return reply(200);
  }
  const timestamp = eventTime(payload.timestamp);
  if (!id || !timestamp || !isKeyPart(workspaceId)) {
    log('notion-body-invalid', id);
    return reply(400);
  }
  const pageId = normalizeId(entity.id);
  const event = { id, pageId, timestamp, type, blockIds: blockIds(payload, entity.id) };
  try {
    if (!env.NOTION_WORKSPACES) throw new Error('the NOTION_WORKSPACES binding is missing');
    await dispatchEvent({ objects: env.NOTION_WORKSPACES, budget: new Budget(0, 1) }, workspaceId, event);
  } catch {
    log('notion-dispatch-failed', id);
    return reply(500);
  }
  return reply(200);
}
