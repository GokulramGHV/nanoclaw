import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgentGroup } from '../../db/agent-groups.js';
import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import './db/migrations.js';
import { followsLinks, isEnabled, setEnabled, setFollowLinks } from './settings.js';

beforeEach(async () => {
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-1',
    name: 'Demo',
    folder: 'demo-folder',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
});

afterEach(async () => {
  await closeDb();
});

describe('thread context settings', () => {
  it('is off by default', async () => {
    expect(await isEnabled('ag-1')).toBe(false);
    expect(await isEnabled('missing')).toBe(false);
  });

  it('switches on and off', async () => {
    await setEnabled('ag-1', true);
    expect(await isEnabled('ag-1')).toBe(true);
    await setEnabled('ag-1', false);
    expect(await isEnabled('ag-1')).toBe(false);
  });

  it('rejects an unknown agent group', async () => {
    await expect(setEnabled('missing', true)).rejects.toThrow(/Unknown agent group/);
  });
});

describe('follow links switch', () => {
  it('is off by default', async () => {
    expect(await followsLinks('ag-1')).toBe(false);
    expect(await followsLinks('missing')).toBe(false);
  });

  it('creates a row with thread context still off, then updates it', async () => {
    await setFollowLinks('ag-1', true);
    expect(await followsLinks('ag-1')).toBe(true);
    expect(await isEnabled('ag-1')).toBe(false);
    await setEnabled('ag-1', true);
    expect(await followsLinks('ag-1')).toBe(true);
    await setFollowLinks('ag-1', false);
    expect(await followsLinks('ag-1')).toBe(false);
    expect(await isEnabled('ag-1')).toBe(true);
  });

  it('rejects an unknown agent group', async () => {
    await expect(setFollowLinks('missing', true)).rejects.toThrow(/Unknown agent group/);
  });

  it('migration 2 applies on a database that has only migration 1', async () => {
    const db = getDb();
    await db.exec(`ALTER TABLE thread_context_settings DROP COLUMN follow_links`);
    await db.run('DELETE FROM schema_version WHERE name = ?', 'module:slack-thread-context:add-follow-links');
    await db.run("INSERT INTO thread_context_settings (agent_group_id, enabled, updated_at) VALUES ('old', 1, 't')");
    await runMigrations(db);
    expect(await followsLinks('old')).toBe(false);
    expect(await isEnabled('old')).toBe(true);
    await setFollowLinks('ag-1', true);
    expect(await followsLinks('ag-1')).toBe(true);
  });
});
