/*
 * What a page event changed: for each changed block, the rule id it starts with, or else the section
 * it lies in, read with the mapping setter's connection within the invocation's Notion calls. A block
 * that cannot be read is listed by its id.
 */
import type { Changes } from '../proposal/index.ts';
import { listChildren, retrieveBlock, type Block } from './api.ts';
import type { NotionConnection } from './connection.ts';
import { isObjectId, normalizeId } from './ids.ts';
import type { PageEvent } from './workspace.ts';

const RULE = /^R\d+\.\d+/;
const MAX_HEADING = 200;
/** How many parents are followed up at most. */
const MAX_DEPTH = 10;

/** A block's plain text; empty when its type holds none. */
function textOf(block: Block): string {
  const parts = (block[block.type] as { rich_text?: unknown } | undefined)?.rich_text;
  return Array.isArray(parts) ? parts.map((part) => String((part as { plain_text?: unknown }).plain_text ?? '')).join('') : '';
}

/** A heading as one line of limited length that cannot open an HTML comment, so it forms no marker. */
const heading = (block: Block): string | null => (block.type.startsWith('heading_')
  ? textOf(block).replace(/\s+/g, ' ').replaceAll('<!--', '<! --').trim().slice(0, MAX_HEADING) || null
  : null);

/** Why a block was neither a rule nor placed in a section. */
type Missing = 'removed' | 'not read' | 'no heading';
type Section = { section: string } | { note: Missing };

/** Reads blocks and the page's first level at most once each. */
class Reader {
  private readonly blocks = new Map<string, Block | Missing>();
  private readonly top: Block[] = [];
  private cursor: string | null | undefined;
  private readonly connection: NotionConnection;
  private readonly pageId: string;

  constructor(connection: NotionConnection, pageId: string) {
    this.connection = connection;
    this.pageId = pageId;
  }

  async block(id: string): Promise<Block | Missing> {
    const key = normalizeId(id);
    let found = this.blocks.get(key);
    if (!found) {
      const answer = await this.connection.call((token) => retrieveBlock(token, key));
      if (answer.ok) found = answer.data.in_trash ? 'removed' : answer.data;
      else found = answer.status === 404 ? 'removed' : 'not read';
      this.blocks.set(key, found);
    }
    return found;
  }

  /** The heading before the first-level block `id` of the page. */
  private async headingBefore(id: string): Promise<Section> {
    const key = normalizeId(id);
    let at = this.top.findIndex((block) => normalizeId(block.id) === key);
    while (at < 0) {
      // A null cursor says that the last page was read.
      if (this.cursor === null) return { note: 'not read' };
      const cursor = this.cursor;
      const answer = await this.connection.call((token) => listChildren(token, this.pageId, { cursor }));
      if (!answer.ok) return { note: 'not read' };
      this.top.push(...answer.data.results);
      this.cursor = answer.data.has_more ? answer.data.next_cursor ?? null : null;
      at = this.top.findIndex((block) => normalizeId(block.id) === key);
    }
    for (let back = at - 1; back >= 0; back -= 1) {
      const section = heading(this.top[back] as Block);
      if (section) return { section };
    }
    return { note: 'no heading' };
  }

  /** The nearest heading of a block: of an enclosing block, or before it on the page's first level. */
  async section(block: Block): Promise<Section> {
    let current = block;
    for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
      const { type, block_id: parentId } = current.parent ?? {};
      if (type === 'page_id') return this.headingBefore(current.id);
      if (type !== 'block_id' || !parentId || !isObjectId(parentId)) break;
      const parent = await this.block(parentId);
      if (typeof parent === 'string') return { note: 'not read' };
      const section = heading(parent);
      if (section) return { section };
      current = parent;
    }
    return { note: 'no heading' };
  }
}

export async function describeChanges(connection: NotionConnection, event: PageEvent): Promise<Changes> {
  const rules = new Set<string>();
  const sections = new Set<string>();
  const blocks: Changes['blocks'] = [];
  const reader = new Reader(connection, event.pageId);
  for (const id of new Set(event.blockIds)) {
    // Only an id goes into a request path or, unfenced, into the listing.
    if (!isObjectId(id)) continue;
    const block = await reader.block(id);
    if (typeof block === 'string') {
      blocks.push({ id, note: block });
      continue;
    }
    const rule = RULE.exec(textOf(block).trimStart())?.[0];
    if (rule) {
      rules.add(rule);
      continue;
    }
    const own = heading(block);
    const found: Section = own ? { section: own } : await reader.section(block);
    if ('section' in found) sections.add(found.section);
    else blocks.push({ id, note: found.note });
  }
  return { rules: [...rules], sections: [...sections], blocks, properties: event.type === 'page.properties_updated' };
}
