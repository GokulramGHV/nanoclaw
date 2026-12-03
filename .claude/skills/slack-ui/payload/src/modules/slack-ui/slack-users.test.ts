import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../env.js', async (orig) => ({ ...(await orig<typeof import('../../env.js')>()), envValue: vi.fn() }));

import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../../db/index.js';
import { ensureContainerConfig, updateContainerConfigScalars } from '../../db/container-configs.js';
import { dispatch } from '../../cli/dispatch.js';
import type { CallerContext } from '../../cli/frame.js';
import '../../cli/commands/index.js';
import './slack-users.js';
import { envValue } from '../../env.js';

const TOKEN = 'xoxb-SENTINEL-token-123';
const agent = (messagingGroupId: string): CallerContext => ({
  caller: 'agent',
  agentGroupId: 'ag-1',
  sessionId: 's-1',
  messagingGroupId,
});

let fetchSpy: ReturnType<typeof vi.spyOn>;

function slackReplies(body: unknown): void {
  fetchSpy.mockResolvedValue(new Response(JSON.stringify(body)));
}

function lookup(ctx: CallerContext, args: Record<string, unknown>) {
  return dispatch({ id: '1', command: 'slack-users-lookup', args }, ctx);
}

async function errText(ctx: CallerContext, args: Record<string, unknown>): Promise<string> {
  const res = await lookup(ctx, args);
  expect(res.ok).toBe(false);
  return res.ok ? '' : res.error.message;
}

beforeEach(async () => {
  const db = await initTestDb();
  await runMigrations(db);
  const now = new Date().toISOString();
  await createAgentGroup({ id: 'ag-1', name: 'ag-1', folder: 'ag-1', agent_provider: null, created_at: now });
  const mg = (id: string, channel_type: string, instance: string | null) =>
    createMessagingGroup({
      id,
      channel_type,
      platform_id: id,
      instance,
      name: id,
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now,
    } as never);
  await mg('mg-slack', 'slack', null);
  await mg('mg-named', 'slack', 'slack-alpha');
  await mg('mg-tg', 'telegram', null);
  vi.mocked(envValue).mockImplementation((key: string) =>
    key === 'SLACK_BOT_TOKEN' || key === 'SLACK_BOT_TOKEN_ALPHA' ? `${TOKEN}-${key}` : undefined,
  );
  fetchSpy = vi.spyOn(globalThis, 'fetch');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDb();
});

describe('ncl slack-users lookup', () => {
  it('returns id, name and real_name only, lower-casing the email', async () => {
    slackReplies({
      ok: true,
      user: {
        id: 'U1',
        real_name: 'Ada Lovelace',
        profile: { display_name: 'ada', email: 'ada@example.com', phone: '555', title: 'Eng' },
        tz: 'UTC',
      },
    });
    const res = await lookup(agent('mg-slack'), { email: ' Ada@Example.com ' });
    expect(res).toMatchObject({ ok: true, data: { id: 'U1', name: 'ada', real_name: 'Ada Lovelace' } });
    expect(Object.keys((res as { data: object }).data).sort()).toEqual(['id', 'name', 'real_name']);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://slack.com/api/users.lookupByEmail');
    expect(String((init as RequestInit).body)).toBe('email=ada%40example.com');
  });

  it('falls back to the real name when there is no display name', async () => {
    slackReplies({ ok: true, user: { id: 'U1', real_name: 'Ada Lovelace', profile: { display_name: '' } } });
    const res = await lookup(agent('mg-slack'), { email: 'ada@example.com' });
    expect(res).toMatchObject({ ok: true, data: { name: 'Ada Lovelace' } });
  });

  it("uses the token of the chat's own instance", async () => {
    slackReplies({ ok: true, user: { id: 'U1', real_name: 'A' } });
    await lookup(agent('mg-slack'), { email: 'a@b.co' });
    await lookup(agent('mg-named'), { email: 'a@b.co' });
    const auth = fetchSpy.mock.calls.map(
      (c: unknown[]) => ((c[1] as RequestInit).headers as Record<string, string>).Authorization,
    );
    expect(auth).toEqual([`Bearer ${TOKEN}-SLACK_BOT_TOKEN`, `Bearer ${TOKEN}-SLACK_BOT_TOKEN_ALPHA`]);
  });

  it('refuses a missing, deleted, bot or app user', async () => {
    slackReplies({ ok: false, error: 'users_not_found' });
    expect(await errText(agent('mg-slack'), { email: 'a@b.co' })).toContain('no active Slack user with that email');
    for (const flag of ['deleted', 'is_bot', 'is_app_user']) {
      slackReplies({ ok: true, user: { id: 'U9', real_name: 'X', [flag]: true } });
      expect(await errText(agent('mg-slack'), { email: 'a@b.co' })).toContain('no active Slack user with that email');
    }
  });

  it('names the missing scope', async () => {
    slackReplies({ ok: false, error: 'missing_scope' });
    expect(await errText(agent('mg-slack'), { email: 'a@b.co' })).toContain('users:read.email');
  });

  it('reports other Slack errors by code', async () => {
    slackReplies({ ok: false, error: 'ratelimited' });
    expect(await errText(agent('mg-slack'), { email: 'a@b.co' })).toContain('Slack lookup failed: ratelimited');
  });

  it('refuses a bad email before any call', async () => {
    for (const email of ['nobody', 'a@@b.co', 'a b@c.co', '@b.co', 'a@', `${'a'.repeat(250)}@b.co`]) {
      expect(await errText(agent('mg-slack'), { email })).toContain('--email must be a single email address');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a chat that is not Slack', async () => {
    expect(await errText(agent('mg-tg'), { email: 'a@b.co' })).toContain('only works from a Slack chat');
    expect(await errText(agent('mg-missing'), { email: 'a@b.co' })).toContain('only works from a Slack chat');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a host caller without --instance and accepts one with it', async () => {
    expect(await errText({ caller: 'host' }, { email: 'a@b.co' })).toContain('--instance');
    slackReplies({ ok: true, user: { id: 'U1', real_name: 'A' } });
    const res = await lookup({ caller: 'host' }, { email: 'a@b.co', instance: 'slack-alpha' });
    expect(res.ok).toBe(true);
    expect(((fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>).Authorization).toBe(
      `Bearer ${TOKEN}-SLACK_BOT_TOKEN_ALPHA`,
    );
  });

  it('an agent cannot pick another instance with --instance', async () => {
    slackReplies({ ok: true, user: { id: 'U1', real_name: 'A' } });
    await lookup(agent('mg-slack'), { email: 'a@b.co', instance: 'slack-alpha' });
    expect(((fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>).Authorization).toBe(
      `Bearer ${TOKEN}-SLACK_BOT_TOKEN`,
    );
  });

  it('never puts the token in an error', async () => {
    const texts: string[] = [];
    slackReplies({ ok: false, error: `bad ${TOKEN}-SLACK_BOT_TOKEN` });
    texts.push(await errText(agent('mg-slack'), { email: 'a@b.co' }));
    fetchSpy.mockRejectedValue(new Error(`connect failed for ${TOKEN}-SLACK_BOT_TOKEN`));
    texts.push(await errText(agent('mg-slack'), { email: 'a@b.co' }));
    fetchSpy.mockResolvedValue(new Response('not json'));
    texts.push(await errText(agent('mg-slack'), { email: 'a@b.co' }));
    slackReplies({ ok: false, error: 'missing_scope' });
    texts.push(await errText(agent('mg-slack'), { email: 'a@b.co' }));
    vi.mocked(envValue).mockReturnValue(undefined);
    texts.push(await errText(agent('mg-slack'), { email: 'a@b.co' }));
    for (const t of texts) expect(t).not.toContain('SENTINEL');
  });

  it('is allowed at group scope and listed in group-scope help', async () => {
    await ensureContainerConfig('ag-1');
    await updateContainerConfigScalars('ag-1', { cli_scope: 'group' } as never);
    slackReplies({ ok: true, user: { id: 'U1', real_name: 'A' } });
    expect((await lookup(agent('mg-slack'), { email: 'a@b.co' })).ok).toBe(true);
    const help = await dispatch({ id: '2', command: 'help', args: {} }, agent('mg-slack'));
    expect(help.ok && JSON.stringify(help.human ?? help.data)).toContain('slack-users');
  });
});

describe('ncl slack-users lookup --id', () => {
  const userBody = (user: Record<string, unknown>) => ({ ok: true, user });

  it('returns id, names and the bot flags only, through users.info', async () => {
    slackReplies(
      userBody({
        id: 'U0ADA1234',
        name: 'ada.l',
        real_name: 'Ada Lovelace',
        is_bot: false,
        profile: { display_name: 'ada', email: 'ada@example.com', phone: '555', title: 'Eng' },
        tz: 'UTC',
      }),
    );
    const res = await lookup(agent('mg-slack'), { id: ' U0ADA1234 ' });
    expect(res).toMatchObject({
      ok: true,
      data: { id: 'U0ADA1234', name: 'ada', real_name: 'Ada Lovelace', is_bot: false, is_app_user: false, deleted: false },
    });
    expect(Object.keys((res as { data: object }).data).sort()).toEqual([
      'deleted',
      'id',
      'is_app_user',
      'is_bot',
      'name',
      'real_name',
    ]);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://slack.com/api/users.info');
    expect(String((init as RequestInit).body)).toBe('user=U0ADA1234');
  });

  it('marks a bot and an app user as is_bot, and an app user as is_app_user', async () => {
    slackReplies(userBody({ id: 'U0BOT1234', name: 'robo', real_name: 'Robo', is_bot: true }));
    expect(await lookup(agent('mg-slack'), { id: 'U0BOT1234' })).toMatchObject({
      ok: true,
      data: { is_bot: true, is_app_user: false },
    });
    slackReplies(userBody({ id: 'U0APP1234', name: 'app', is_app_user: true }));
    expect(await lookup(agent('mg-slack'), { id: 'U0APP1234' })).toMatchObject({
      ok: true,
      data: { is_bot: true, is_app_user: true, name: 'app' },
    });
  });

  it('reports a deactivated user as deleted', async () => {
    slackReplies(userBody({ id: 'U0OLD1234', name: 'old', real_name: 'Old', deleted: true }));
    expect(await lookup(agent('mg-slack'), { id: 'U0OLD1234' })).toMatchObject({ ok: true, data: { deleted: true } });
  });

  it('prints one human line with the kind of account', async () => {
    slackReplies(userBody({ id: 'U0BOT1234', name: 'robo', real_name: 'Robo Co', is_bot: true }));
    const res = await dispatch({ id: '1', command: 'slack-users-lookup', args: { id: 'U0BOT1234' } }, agent('mg-slack'));
    expect(res.ok && res.human).toBe('U0BOT1234 Robo Co [bot]');
  });

  it('refuses a bad id before any Slack call', async () => {
    for (const id of ['nobody', 'u0ada1234', 'B0ADA1234', 'U1', 'U0 ADA1234', 'U0ADA1234\nx', `U${'A'.repeat(30)}`]) {
      expect(await errText(agent('mg-slack'), { id })).toContain('--id must be a Slack user id');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('needs exactly one of --email and --id, before any Slack call', async () => {
    expect(await errText(agent('mg-slack'), {})).toContain('exactly one of --email or --id');
    expect(await errText(agent('mg-slack'), { id: 'U0ADA1234', email: 'a@b.co' })).toContain('exactly one');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('says so when Slack has no such user, and names the scope when it is missing', async () => {
    slackReplies({ ok: false, error: 'user_not_found' });
    expect(await errText(agent('mg-slack'), { id: 'U0ADA1234' })).toContain('Slack lookup failed: user_not_found');
    slackReplies({ ok: false, error: 'users_not_found' });
    expect(await errText(agent('mg-slack'), { id: 'U0ADA1234' })).toContain('no Slack user with that id');
    slackReplies({ ok: false, error: 'missing_scope' });
    expect(await errText(agent('mg-slack'), { id: 'U0ADA1234' })).toContain('users:read scope');
  });

  it("uses the token of the chat's own instance and refuses a non-Slack chat", async () => {
    slackReplies(userBody({ id: 'U0ADA1234', name: 'a' }));
    await lookup(agent('mg-named'), { id: 'U0ADA1234' });
    expect(((fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<string, string>).Authorization).toBe(
      `Bearer ${TOKEN}-SLACK_BOT_TOKEN_ALPHA`,
    );
    expect(await errText(agent('mg-tg'), { id: 'U0ADA1234' })).toContain('only works from a Slack chat');
  });

  it('never puts the token in an error', async () => {
    const texts: string[] = [];
    slackReplies({ ok: false, error: `bad ${TOKEN}-SLACK_BOT_TOKEN` });
    texts.push(await errText(agent('mg-slack'), { id: 'U0ADA1234' }));
    fetchSpy.mockRejectedValue(new Error(`connect failed for ${TOKEN}-SLACK_BOT_TOKEN`));
    texts.push(await errText(agent('mg-slack'), { id: 'U0ADA1234' }));
    for (const t of texts) expect(t).not.toContain('SENTINEL');
  });

  it('works at group scope', async () => {
    await ensureContainerConfig('ag-1');
    await updateContainerConfigScalars('ag-1', { cli_scope: 'group' } as never);
    slackReplies(userBody({ id: 'U0ADA1234', name: 'a' }));
    expect((await lookup(agent('mg-slack'), { id: 'U0ADA1234' })).ok).toBe(true);
  });
});

describe('ncl slack-users group', () => {
  const group = (args: Record<string, unknown>, ctx = agent('mg-slack')) =>
    dispatch({ id: '1', command: 'slack-users-group', args }, ctx);
  const replies = (...bodies: unknown[]) => {
    for (const b of bodies) fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify(b)));
  };
  const list = { ok: true, usergroups: [{ id: 'S0OTHER', handle: 'other', name: 'Other' }, { id: 'S0CORE1', handle: 'team-core-engineering', name: 'Core Eng' }] };

  it('finds the group by handle and returns its members', async () => {
    replies(list, { ok: true, users: ['U0AAAAAAA', 'U0BBBBBBB'] });
    const res = await group({ handle: ' Team-Core-Engineering ' });
    expect(res).toMatchObject({
      ok: true,
      data: { id: 'S0CORE1', handle: 'team-core-engineering', name: 'Core Eng', members: ['U0AAAAAAA', 'U0BBBBBBB'] },
    });
    const [u1, i1] = fetchSpy.mock.calls[0]!;
    expect(u1).toBe('https://slack.com/api/usergroups.list');
    expect(String((i1 as RequestInit).body)).toBe('include_disabled=false&include_users=false');
    const [u2, i2] = fetchSpy.mock.calls[1]!;
    expect(u2).toBe('https://slack.com/api/usergroups.users.list');
    expect(String((i2 as RequestInit).body)).toBe('usergroup=S0CORE1');
  });

  it('says so for an unknown handle, without listing members', async () => {
    replies(list);
    const res = await group({ handle: 'nope' });
    expect(res.ok ? '' : res.error.message).toContain('no Slack user group with that handle');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('names the usergroups:read scope when it is missing', async () => {
    replies({ ok: false, error: 'missing_scope' });
    const res = await group({ handle: 'team-core' });
    expect(res.ok ? '' : res.error.message).toContain('usergroups:read');
    replies(list, { ok: false, error: 'missing_scope' });
    const res2 = await group({ handle: 'team-core-engineering' });
    expect(res2.ok ? '' : res2.error.message).toContain('usergroups:read');
  });

  it('refuses a bad handle before any call', async () => {
    for (const handle of ['', '@team', 'a b', 'Team!', 'x'.repeat(81)]) {
      const res = await group({ handle });
      expect(res.ok ? '' : res.error.message).toContain('--handle must be');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a non-Slack chat, never leaks the token, and works at group scope', async () => {
    const res = await group({ handle: 'team' }, agent('mg-tg'));
    expect(res.ok ? '' : res.error.message).toContain('only works from a Slack chat');
    replies({ ok: false, error: `bad ${TOKEN}-SLACK_BOT_TOKEN` });
    const r2 = await group({ handle: 'team' });
    expect(r2.ok ? '' : r2.error.message).not.toContain('SENTINEL');
    await ensureContainerConfig('ag-1');
    await updateContainerConfigScalars('ag-1', { cli_scope: 'group' } as never);
    replies(list, { ok: true, users: [] });
    expect((await group({ handle: 'other' })).ok).toBe(true);
  });
});
