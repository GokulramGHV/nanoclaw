import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../channels/slack-lib.js', () => ({
  slackCall: vi.fn(),
  botTokenKeyForInstance: (i: string) => (i === 'slack' ? 'SLACK_BOT_TOKEN' : 'SLACK_BOT_TOKEN_X'),
}));
vi.mock('../../env.js', async (orig) => ({ ...(await orig<typeof import('../../env.js')>()), envValue: vi.fn() }));
vi.mock('./notify.js', () => ({ notifyCardFailure: vi.fn() }));
vi.mock('../../db/messaging-groups.js', () => ({
  getMessagingGroup: vi.fn(),
  getMessagingGroupsByAgentGroup: vi.fn(),
}));
vi.mock('../../session-manager.js', () => ({ sessionDir: vi.fn(), writeSessionMessage: vi.fn() }));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn() }));
vi.mock('../../db/sessions.js', () => ({ getSession: vi.fn() }));
vi.mock('../typing/index.js', () => ({ pauseTypingRefreshAfterDelivery: vi.fn() }));
vi.mock('../../log.js', () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const fake = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; args: any; token: string }>,
  ephemeralError: undefined as unknown,
}));
vi.mock('./slack-client.js', () => ({
  slackClientForToken: (token: string) => ({
    chat: {
      postMessage: async (args: unknown) => (fake.calls.push({ method: 'chat.postMessage', args, token }), { ok: true }),
      update: async (args: unknown) => (fake.calls.push({ method: 'chat.update', args, token }), { ok: true }),
      delete: async (args: unknown) => (fake.calls.push({ method: 'chat.delete', args, token }), { ok: true }),
      postEphemeral: async (args: unknown) => {
        fake.calls.push({ method: 'chat.postEphemeral', args, token });
        if (fake.ephemeralError) throw fake.ephemeralError;
        return { ok: true };
      },
    },
    views: { open: async () => ({ ok: true }) },
  }),
  slackClientForInstance: vi.fn(),
}));

import { getMessagingGroup } from '../../db/messaging-groups.js';
import { envValue } from '../../env.js';
import { getDeliveryAction } from '../../delivery.js';
import type { Session } from '../../types.js';
import { pauseTypingRefreshAfterDelivery } from '../typing/index.js';
import './index.js';
import { notifyCardFailure } from './notify.js';
import { handlePrivateReply, PRIVATE_REPLY_MAX_LENGTH } from './private-reply.js';

const notify = vi.mocked(notifyCardFailure);

const session: Session = {
  id: 'sess-1',
  agent_group_id: 'ag-1',
  messaging_group_id: 'mg-1',
  thread_id: null,
  agent_provider: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-01-01T00:00:00.000Z',
};

const reply = (over: Record<string, unknown> = {}, s: Session = session) =>
  handlePrivateReply({ action: 'private_reply', user: 'U0AAAAAAA', text: 'psst *you*', ...over }, s);

const ephemerals = () => fake.calls.filter((c) => c.method === 'chat.postEphemeral');

function slackError(code: string): Error {
  return Object.assign(new Error(`slack chat.postEphemeral failed: ${code}`), { name: 'SlackApiError' });
}

function failedWith(re: RegExp) {
  expect(notify).toHaveBeenCalledTimes(1);
  const text = notify.mock.calls[0]![1];
  expect(text).toMatch(/^private_reply failed: /);
  expect(text).toMatch(re);
  expect(text).not.toContain('xoxb-secret');
  // Nothing may go out publicly on a failure.
  expect(fake.calls.filter((c) => c.method !== 'chat.postEphemeral')).toHaveLength(0);
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.calls.length = 0;
  fake.ephemeralError = undefined;
  vi.mocked(getMessagingGroup).mockResolvedValue({
    id: 'mg-1',
    channel_type: 'slack',
    platform_id: 'slack:C123',
  } as never);
  vi.mocked(envValue).mockReturnValue('xoxb-secret');
});

describe('private_reply', () => {
  it('registers private_reply as a delivery action', () => {
    expect(getDeliveryAction('private_reply')).toBe(handlePrivateReply);
  });

  it('posts an ephemeral message to the user in the session channel, with no thread outside a thread', async () => {
    await reply();
    expect(ephemerals()).toHaveLength(1);
    expect(ephemerals()[0]!.args).toEqual({ channel: 'C123', user: 'U0AAAAAAA', text: 'psst *you*' });
    expect(ephemerals()[0]!.token).toBe('xoxb-secret');
    expect(notify).not.toHaveBeenCalled();
    expect(pauseTypingRefreshAfterDelivery).toHaveBeenCalledWith('sess-1');
  });

  it('replies in the thread of the session', async () => {
    await reply({}, { ...session, thread_id: 'slack:C123:1700000000.000100' });
    expect(ephemerals()[0]!.args.thread_ts).toBe('1700000000.000100');
  });

  it('prefers the thread the tool recorded, and ignores a thread of another channel', async () => {
    await reply({ threadId: 'slack:C123:1700000000.000200' }, { ...session, thread_id: 'slack:C123:1700000000.000100' });
    expect(ephemerals()[0]!.args.thread_ts).toBe('1700000000.000200');
    fake.calls.length = 0;
    await reply({ threadId: 'slack:C999:1700000000.000300' });
    expect(ephemerals()[0]!.args).not.toHaveProperty('thread_ts');
  });

  it("uses the token of the chat's own instance", async () => {
    vi.mocked(getMessagingGroup).mockResolvedValue({
      id: 'mg-1',
      channel_type: 'slack',
      platform_id: 'slack:C123',
      instance: 'slack-x',
    } as never);
    vi.mocked(envValue).mockImplementation((k: string) => (k === 'SLACK_BOT_TOKEN_X' ? 'xoxb-x' : undefined));
    await reply();
    expect(ephemerals()[0]!.token).toBe('xoxb-x');
  });

  it('tells the agent cleanly when the user is not in the chat, and posts nothing publicly', async () => {
    fake.ephemeralError = slackError('user_not_in_channel');
    await reply();
    failedWith(/not a member of this chat/);
    expect(notify.mock.calls[0]![3]).toBeUndefined();
  });

  it('maps other Slack errors, and passes an unknown plain code on', async () => {
    fake.ephemeralError = slackError('user_not_found');
    await reply();
    failedWith(/no Slack user with that id/);
    notify.mockClear();
    fake.calls.length = 0;
    fake.ephemeralError = slackError('some_new_code');
    await reply();
    failedWith(/Slack refused the message \(some_new_code\)/);
  });

  it('never echoes a token or free text from a Slack failure', async () => {
    fake.ephemeralError = Object.assign(new Error('slack chat.postEphemeral failed: bad xoxb-secret and more'), {
      name: 'SlackApiError',
    });
    await reply();
    failedWith(/unknown_error/);
  });

  it('drops a slack: prefix from the user id', async () => {
    await reply({ user: 'slack:U0AAAAAAA' });
    expect(ephemerals()[0]!.args.user).toBe('U0AAAAAAA');
  });

  it('refuses a bad user id, empty text or text over the cap before any Slack call', async () => {
    for (const over of [
      { user: 'u0aaaaaaa' },
      { user: 'B0AAAAAAA' },
      { user: '' },
      { user: 5 },
      { text: '' },
      { text: '   ' },
      { text: 5 },
      { text: 'x'.repeat(PRIVATE_REPLY_MAX_LENGTH + 1) },
    ]) {
      notify.mockClear();
      await reply(over);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0]![1]).toMatch(/^private_reply failed: /);
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a chat that is not Slack, one with no token, and a session with no chat', async () => {
    vi.mocked(getMessagingGroup).mockResolvedValue({ id: 'mg-1', channel_type: 'telegram', platform_id: '1' } as never);
    await reply();
    failedWith(/only work in a Slack chat/);
    notify.mockClear();
    vi.mocked(getMessagingGroup).mockResolvedValue({
      id: 'mg-1',
      channel_type: 'slack',
      platform_id: 'slack:C123',
    } as never);
    vi.mocked(envValue).mockReturnValue(undefined);
    await reply();
    failedWith(/Slack is not configured/);
    notify.mockClear();
    await reply({}, { ...session, messaging_group_id: null });
    failedWith(/no chat to post into/);
    expect(fake.calls).toHaveLength(0);
  });

  it('passes the inbound message id on so a re-post after the notice finds its person', async () => {
    fake.ephemeralError = slackError('channel_not_found');
    await reply({ inReplyTo: 'in-1' });
    expect(notify.mock.calls[0]![3]).toBeUndefined();
    expect(notify.mock.calls[0]![2]).toBe('in-1');
  });
});
