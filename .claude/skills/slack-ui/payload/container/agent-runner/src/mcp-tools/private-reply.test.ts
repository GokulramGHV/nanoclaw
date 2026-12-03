import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { privateReply } from './private-reply.js';

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

describe('private_reply', () => {
  it('writes one system row with the action content and acknowledges', async () => {
    const result = await privateReply.handler({ user: ' U012ABC ', text: 'only *you* see this' });

    expect(result.isError).not.toBe(true);
    const rows = getUndeliveredMessages();
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('system');
    const content = JSON.parse(rows[0].content);
    expect(content.action).toBe('private_reply');
    expect(content.user).toBe('U012ABC');
    expect(content.text).toBe('only *you* see this');
    expect('threadId' in content).toBe(true);
    expect('inReplyTo' in content).toBe(true);
    expect(result.content[0].text).toContain('Private reply to U012ABC queued');
  });

  it('drops a slack: prefix', async () => {
    await privateReply.handler({ user: 'slack:U012ABC', text: 'hi' });
    expect(JSON.parse(getUndeliveredMessages()[0].content).user).toBe('U012ABC');
  });

  it('requires user and text in the schema', () => {
    expect(privateReply.tool.name).toBe('private_reply');
    expect(privateReply.tool.inputSchema.required).toEqual(['user', 'text']);
  });

  it('rejects a bad user or text and writes nothing', async () => {
    for (const args of [
      { text: 'hi' },
      { user: '', text: 'hi' },
      { user: 'u012abc', text: 'hi' },
      { user: 'B012ABC', text: 'hi' },
      { user: 'U1', text: 'hi' },
      { user: 'U012 ABC', text: 'hi' },
      { user: 5, text: 'hi' },
      { user: 'U012ABC' },
      { user: 'U012ABC', text: '' },
      { user: 'U012ABC', text: '   ' },
      { user: 'U012ABC', text: 5 },
      { user: 'U012ABC', text: 'x'.repeat(3001) },
    ]) {
      const result = await privateReply.handler(args as Record<string, unknown>);
      expect(result.isError).toBe(true);
    }
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('accepts text of exactly the cap', async () => {
    const result = await privateReply.handler({ user: 'W012ABC', text: 'x'.repeat(3000) });
    expect(result.isError).not.toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(1);
  });
});
