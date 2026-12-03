import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../session-manager.js', () => ({ writeSessionMessage: vi.fn() }));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn() }));
vi.mock('../../db/sessions.js', () => ({ getSession: vi.fn() }));

import { getSession } from '../../db/sessions.js';
import { requestWake } from '../../request-wake.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { notifyCardFailure } from './notify.js';
import { failureText } from './notice.js';

const session = { id: 's-1', agent_group_id: 'ag-1' } as Session;
const write = vi.mocked(writeSessionMessage);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSession).mockResolvedValue({ id: 's-1' } as never);
});

describe('notifyCardFailure', () => {
  it('writes a system notice that records the message the card answered, then wakes the session', async () => {
    await notifyCardFailure(session, 'post_card failed: x', 'msg-7');
    expect(write).toHaveBeenCalledTimes(1);
    const [group, sess, msg] = write.mock.calls[0]!;
    expect(group).toBe('ag-1');
    expect(sess).toBe('s-1');
    expect(msg.id).toMatch(/^sys-/);
    expect(msg.kind).toBe('chat');
    expect(JSON.parse(msg.content)).toEqual({
      text: 'post_card failed: x',
      sender: 'system',
      senderId: 'system',
      cardInReplyTo: 'msg-7',
    });
    expect(requestWake).toHaveBeenCalledTimes(1);
  });

  it('omits cardInReplyTo when the card answered nothing', async () => {
    await notifyCardFailure(session, 'post_card failed: y', undefined);
    expect(JSON.parse(write.mock.calls[0]![2].content)).toEqual({
      text: 'post_card failed: y',
      sender: 'system',
      senderId: 'system',
    });
  });

  it('adds cardTemplate and cardId when known, and drops values that are not plain names', async () => {
    await notifyCardFailure(session, 'update_card failed (card c1, template "t"): x', undefined, { cardId: 'c1', cardTemplate: 't' });
    expect(JSON.parse(write.mock.calls[0]![2].content)).toMatchObject({ cardId: 'c1', cardTemplate: 't' });
    await notifyCardFailure(session, 'x', undefined, { cardId: 'bad id"', cardTemplate: 'ok' });
    const c = JSON.parse(write.mock.calls[1]![2].content);
    expect(c.cardId).toBeUndefined();
    expect(c.cardTemplate).toBe('ok');
  });
});

describe('failureText', () => {
  it('names what is known', () => {
    expect(failureText('post_card', 'r', { cardTemplate: 'demo' })).toBe('post_card failed (template "demo"): r');
    expect(failureText('update_card', 'r', { cardId: 'c1', cardTemplate: 'demo' })).toBe('update_card failed (card c1, template "demo"): r');
    expect(failureText('update_card', 'r', { cardId: 'c1' })).toBe('update_card failed (card c1): r');
    expect(failureText('post_card', 'r', {})).toBe('post_card failed: r');
    expect(failureText('post_card', 'r', { cardTemplate: 'a"b' })).toBe('post_card failed: r');
  });
});
