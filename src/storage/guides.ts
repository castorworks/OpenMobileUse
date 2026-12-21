import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Platform } from '../devices/types.js';
import { parseGuide, type GuideDocument } from '../guides/index.js';
import { matchGuide } from '../guides/match.js';
import { ApiError, hasPermission, requirePermission, type Grant } from './api-data.js';

type GuideRef = { id: string; version: number };
type GuideSummary = GuideRef & Omit<GuideDocument, 'markdown'>;
type Row = GuideRef & { metadata: string };

export const guideTag = ({ id, version }: GuideRef) => '"' + id + '-' + version + '"';
const summary = ({ id, version, metadata }: Row): GuideSummary => ({ id, version, ...JSON.parse(metadata) });

// Guides are account data. Even a local administrator's automatic discovery
// must never put another account's instructions in a model request.
export class GuideLibrary {
  constructor(private readonly db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS api_guides (' +
      'id TEXT PRIMARY KEY, owner TEXT NOT NULL, version INTEGER NOT NULL, metadata TEXT NOT NULL, markdown TEXT NOT NULL);' +
      'CREATE INDEX IF NOT EXISTS api_guides_owner ON api_guides(owner, id)');
  }

  list(grant: Grant) {
    requirePermission(grant, 'guides:read');
    return (this.db.prepare('SELECT id, version, metadata FROM api_guides WHERE owner = ?')
      .all(grant.subject) as Row[]).map(summary);
  }

  get(grant: Grant, id: string) {
    requirePermission(grant, 'guides:read');
    const row = this.db.prepare('SELECT id, version, metadata, markdown FROM api_guides WHERE owner = ? AND id = ?')
      .get(grant.subject, id) as (Row & { markdown: string }) | undefined;
    if (!row) throw new ApiError(404, 'GUIDE_NOT_FOUND');
    return { ...summary(row), markdown: row.markdown };
  }

  private current(grant: Grant, id: string, tag: string) {
    const row = this.db.prepare('SELECT id, version FROM api_guides WHERE owner = ? AND id = ?')
      .get(grant.subject, id) as GuideRef | undefined;
    if (!row) throw new ApiError(404, 'GUIDE_NOT_FOUND');
    if (guideTag(row) !== tag) throw new ApiError(412, 'GUIDE_VERSION_MISMATCH');
    return row;
  }

  save(grant: Grant, content: string, prior?: { id: string; tag: string }) {
    requirePermission(grant, 'guides:write');
    const { markdown, ...metadata } = parseGuide(content);
    const id = prior?.id ?? randomUUID();
    const version = prior ? this.current(grant, id, prior.tag).version + 1 : 1;
    if (prior) {
      const result = this.db.prepare('UPDATE api_guides SET metadata = ?, markdown = ?, version = ? ' +
        'WHERE owner = ? AND id = ? AND version = ?')
        .run(JSON.stringify(metadata), markdown, version, grant.subject, id, version - 1);
      if (!result.changes) throw new ApiError(412, 'GUIDE_VERSION_MISMATCH');
    } else {
      this.db.prepare('INSERT INTO api_guides (owner, id, version, metadata, markdown) VALUES (?, ?, ?, ?, ?)')
        .run(grant.subject, id, version, JSON.stringify(metadata), markdown);
    }
    return { ...metadata, markdown, id, version };
  }

  remove(grant: Grant, id: string, tag: string) {
    requirePermission(grant, 'guides:write');
    const current = this.current(grant, id, tag);
    const result = this.db.prepare('DELETE FROM api_guides WHERE owner = ? AND id = ? AND version = ?')
      .run(grant.subject, id, current.version);
    if (!result.changes) throw new ApiError(412, 'GUIDE_VERSION_MISMATCH');
  }

  forChat(grant: Grant, platform: Platform, request: string, pinned?: GuideRef) {
    if (!pinned && !hasPermission(grant, 'guides:read')) return;
    const selection = pinned ?? matchGuide(this.list(grant).filter(item => item.platforms.includes(platform)), request);
    if (!selection) return;
    const { id, version, name, markdown, platforms } = this.get(grant, selection.id);
    if (version !== selection.version) throw new ApiError(412, 'GUIDE_VERSION_MISMATCH');
    if (!platforms.includes(platform)) throw new ApiError(422, 'GUIDE_PLATFORM_MISMATCH');
    return { id, version, name, markdown };
  }
}
