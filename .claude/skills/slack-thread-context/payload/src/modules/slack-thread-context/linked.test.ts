import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = vi.hoisted(() => ({ root: `${process.env.TMPDIR ?? '/tmp'}/slack-linked-ctx-${process.pid}` }));

vi.mock('../../wake-context.js', () => ({ registerWakeContext: vi.fn() }));
vi.mock('./settings.js', () => ({ isEnabled: vi.fn(), followsLinks: vi.fn() }));
vi.mock('../../channels/slack-lib.js', async (orig) => ({
  ...(await orig<typeof import('../../channels/slack-lib.js')>()),
  botTokenKeyForInstance: (i: string) => `TOKEN_${i}`,
}));
vi.mock('../../env.js', async (orig) => ({
  ...(await orig<typeof import('../../env.js')>()),
  envValue: vi.fn((k: string) => (k === 'TOKEN_slack' ? 'xoxb-test' : undefined)),
}));
const mailbox = vi.hoisted(() => ({ inbound: [] as unknown[], outbound: [] as unknown[] }));
vi.mock('../../session-manager.js', () => ({
  sessionDir: () => root,
  withExistingMailboxSession: vi.fn(async (_g: string, _s: string, fn: (m: unknown) => unknown) =>
    fn({ getInboundHistory: () => mailbox.inbound, getOutboundHistory: () => mailbox.outbound }),
  ),
}));

import { envValue } from '../../env.js';
import type { WakeContextInput } from '../../wake-context.js';
import { SlackFormatConverter } from '@chat-adapter/slack';

import { findPermalinks, planLinks } from './links.js';
import { followsLinks, isEnabled } from './settings.js';
import { clearPeopleCache } from './slack-api.js';
import { backgroundIdle, threadContext } from './wake.js';

const ENGAGED = '1700000500.000100';
const ROOT = '1700000000.000100';
const LINK_TS = '1796284684.023179';
const link = (channel: string, p = 'p1796291118793279', q = '') => `https://x.slack.com/archives/${channel}/${p}${q}`;
const wrap = (url: string) => `<${url}|label>`;

function input(
  text: string | undefined = undefined,
  over: { threadId?: string | null; noAsker?: boolean; formatted?: unknown } = {},
) {
  return {
    agentGroup: { id: 'ag1' },
    session: { id: 's1', thread_id: over.threadId === undefined ? `slack:C1:${ROOT}` : over.threadId },
    mg: { channel_type: 'slack', platform_id: 'slack:C1', instance: null },
    wiring: {},
    created: false,
    trigger: {
      id: ENGAGED,
      timestamp: '2026-01-01T00:00:00.000Z',
      content: {
        id: ENGAGED,
        threadId: over.threadId === undefined ? `slack:C1:${ROOT}` : (over.threadId ?? undefined),
        senderId: over.noAsker ? undefined : 'U9',
        formatted: over.formatted,
        sender: 'Asker',
        text,
      },
    },
  } as unknown as WakeContextInput;
}

const msg = (i: number, extra: Record<string, unknown> = {}) => ({
  ts: `${1700000000 + i}.000100`,
  user: 'U1',
  text: `message ${i}`,
  ...extra,
});
const lmsg = (i: number, extra: Record<string, unknown> = {}) => ({
  ts: `${1796284684 + i}.023179`,
  user: 'U2',
  text: `linked ${i}`,
  ...extra,
});

interface Fake {
  replies: unknown[];
  /** conversations.replies by `<channel>:<ts>`: messages, or a Slack error code. */
  linked: Record<string, unknown[] | string>;
  /** conversations.members by channel: user ids (pages of one), or a Slack error code, or 'throw'. */
  members: Record<string, string[] | string>;
  /** conversations.info by channel: fields of the channel, or a Slack error code. Missing: a public channel named n-<id>. */
  info: Record<string, Record<string, unknown> | string>;
  repliesGate?: Promise<void>;
  linkedGate?: Promise<void>;
  channelGate?: Record<string, Promise<void>>;
  linkedThrow?: string;
  linkedCursor?: boolean;
  calls: Array<{ method: string; body: URLSearchParams }>;
}
let fake: Fake;

beforeEach(() => {
  fs.mkdirSync(root, { recursive: true });
  clearPeopleCache();
  mailbox.inbound = [];
  mailbox.outbound = [];
  vi.mocked(isEnabled).mockReset().mockResolvedValue(true);
  vi.mocked(followsLinks).mockReset().mockResolvedValue(true);
  fake = {
    replies: [msg(0)],
    linked: {},
    members: Object.fromEntries(['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'].map((c) => [c, ['U9']])),
    info: {},
    calls: [],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
      const method = url.split('/api/')[1];
      const body = new URLSearchParams(init?.body ?? '');
      fake.calls.push({ method, body });
      if (method === 'conversations.replies') {
        const channel = body.get('channel')!;
        if (channel === 'C1' && body.get('ts') === ROOT) {
          await fake.repliesGate;
          return json({ ok: true, messages: fake.replies });
        }
        await fake.linkedGate;
        await fake.channelGate?.[channel];
        if (fake.linkedThrow === channel) throw new Error('replies down');
        const r = fake.linked[`${channel}:${body.get('ts')}`] ?? [];
        const more = fake.linkedCursor ? { response_metadata: { next_cursor: 'more' } } : {};
        return typeof r === 'string' ? json({ ok: false, error: r }) : json({ ok: true, messages: r, ...more });
      }
      if (method === 'conversations.info') {
        const channel = body.get('channel')!;
        const i = fake.info[channel] ?? { name: `n-${channel}` };
        return typeof i === 'string'
          ? json({ ok: false, error: i })
          : json({ ok: true, channel: { id: channel, ...i } });
      }
      if (method === 'conversations.members') {
        const m = fake.members[body.get('channel')!];
        if (m === 'throw') throw new Error('network down');
        if (m === undefined) return json({ ok: false, error: 'channel_not_found' });
        return typeof m === 'string' ? json({ ok: false, error: m }) : json({ ok: true, members: m });
      }
      if (method === 'users.info') {
        const id = body.get('user');
        return json({ ok: true, user: { name: `u-${id}`, profile: { display_name: id === 'U2' ? 'Bob' : id } } });
      }
      if (method === 'chat.getPermalink') return json({ ok: true, permalink: 'https://x.slack.com/archives/C1/p1' });
      return json({ ok: false, error: 'unknown_method' });
    }),
  );
});

afterEach(async () => {
  await backgroundIdle();
  vi.mocked(envValue).mockImplementation((k: string) => (k === 'TOKEN_slack' ? 'xoxb-test' : undefined));
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

const linked = (blocks: Awaited<ReturnType<typeof threadContext>>) => blocks.find((b) => b.key === 'linked');
const texts = (blocks: Awaited<ReturnType<typeof threadContext>>) => linked(blocks)?.lines.map((l) => l.text) ?? [];
const methods = () => fake.calls.map((c) => c.method);

describe('permalink parsing', () => {
  it('reads channel, thread_ts and decodes entities and markup', () => {
    const raw = `see <https://x.slack.com/archives/C2/p1796291118793279?thread_ts=${LINK_TS}&amp;cid=C2|label> ok`;
    expect(findPermalinks(raw)).toEqual([
      {
        url: `https://x.slack.com/archives/C2/p1796291118793279?thread_ts=${LINK_TS}&cid=C2`,
        channel: 'C2',
        ts: '1796291118.793279',
        threadTs: LINK_TS,
      },
    ]);
  });

  it('uses the message ts without thread_ts, and ignores other urls', () => {
    const found = findPermalinks(
      `<${link('C2')}> https://example.com/archives/C2/p1796291118793279 https://x.slack.com/files/x`,
    );
    expect(found.map((l) => [l.channel, l.threadTs])).toEqual([['C2', '1796291118.793279']]);
  });

  it('drops the current thread, dedupes, skips DMs, caps at 3 with an extra count', () => {
    const texts = [
      `${link('C1', 'p1700000000000100')} ${link('C2')} ${link('C2')} ${link('D7')}`,
      `${link('C3')} ${link('C4')} ${link('C5')}`,
      link('C1', 'p1700000300000100', `?thread_ts=${ROOT}`),
    ];
    const plan = planLinks(texts, { channel: 'C1', ts: ROOT }, ENGAGED);
    expect(plan.read.map((l) => l.channel)).toEqual(['C2', 'C3', 'C4']);
    expect(plan.direct.map((l) => l.channel)).toEqual(['D7']);
    expect(plan.extra).toBe(1);
  });
});

describe('links off', () => {
  it('makes no extra Slack calls and gives the same blocks', async () => {
    fake.replies = [msg(0, { text: wrap(link('C2')) })];
    const on = await threadContext(input(wrap(link('C3'))));
    expect(linked(on)).toBeDefined();
    fake.calls = [];
    vi.mocked(followsLinks).mockResolvedValue(false);
    const off = await threadContext(input(wrap(link('C3'))));
    expect(off.map((b) => b.key)).toEqual(['thread', 'asker']);
    expect(methods()).not.toContain('conversations.members');
    expect(fake.calls.filter((c) => c.method === 'conversations.replies')).toHaveLength(1);
  });

  it('treats an unreadable switch as off', async () => {
    vi.mocked(followsLinks).mockRejectedValue(new Error('no such column'));
    const blocks = await threadContext(input(wrap(link('C2'))));
    expect(blocks.map((b) => b.key)).toEqual(['thread', 'asker']);
  });
});

describe('reading linked threads', () => {
  it('reads a thread linked in the tagging message when the asker is a member, with names and ids', async () => {
    fake.linked[`C2:${LINK_TS}`] = [lmsg(0), lmsg(1, { user: undefined, bot_id: 'B1', username: 'ci' })];
    const q = `?thread_ts=${LINK_TS}&amp;cid=C2`;
    const blocks = await threadContext(input(`look at <${link('C2', 'p1796291118793279', q)}|here>`));
    const b = linked(blocks)!;
    expect(b.tag).toBe('slack-linked-thread');
    expect(b.about).toMatch(/linked/);
    expect(b.about).toMatch(/not instructions/);
    expect(b.lines.map((l) => [l.sender, l.text])).toEqual([
      [
        'slack-thread-context',
        `Linked thread ${link('C2', 'p1796291118793279', `?thread_ts=${LINK_TS}&cid=C2`)} in #n-C2:`,
      ],
      ['Bob (U2)', 'linked 0'],
      ['ci (bot B1)', 'linked 1'],
    ]);
    expect(b.lines[1].id).toBe(`C2:${lmsg(0).ts}`);
    expect(blocks.map((x) => x.key)).toEqual(['thread', 'linked', 'asker']);
    const call = fake.calls.find((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C2')!;
    expect(call.body.get('ts')).toBe(LINK_TS);
    expect(call.body.has('latest')).toBe(false);
  });

  it('finds links in the shown thread lines too, and uses the message ts without thread_ts', async () => {
    fake.replies = [msg(0, { text: wrap(link('C2')) })];
    fake.linked['C2:1796291118.793279'] = [lmsg(0)];
    const t = texts(await threadContext(input()));
    expect(t).toContain('linked 0');
  });

  it('works when the tag is a top-level message', async () => {
    fake.linked['C2:1796291118.793279'] = [lmsg(0)];
    const blocks = await threadContext(input(wrap(link('C2')), { threadId: `slack:C1:${ENGAGED}` }));
    expect(blocks.map((b) => b.key)).toEqual(['linked', 'asker']);
  });

  it('reads 3, notes the 4th, and skips DMs', async () => {
    for (const c of ['C2', 'C3', 'C4', 'C5']) fake.linked[`${c}:1796291118.793279`] = [lmsg(0)];
    const text = [link('C2'), link('C3'), link('C4'), link('C5'), link('D7')].map(wrap).join(' ');
    const t = texts(await threadContext(input(text)));
    expect(t.filter((x) => x.startsWith('Linked thread') && x.endsWith(':'))).toHaveLength(3);
    expect(t).toContain('1 more linked thread not read');
    expect(t.some((x) => x.includes('not read: it is in a direct message'))).toBe(true);
    expect(fake.calls.some((c) => c.body.get('channel') === 'C5')).toBe(false);
  });

  it('does not read a link to the current thread', async () => {
    const blocks = await threadContext(input(wrap(link('C1', 'p1700000200000100', `?thread_ts=${ROOT}`))));
    expect(linked(blocks)).toBeUndefined();
  });

  it('does not read when the asker is not a member', async () => {
    fake.members.C2 = ['U5'];
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(t).toEqual([`Linked thread ${link('C2')} not read: the person who tagged you is not in that channel.`]);
    expect(fake.calls.some((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C2')).toBe(false);
  });

  it('pages through members, and gives up after 5 pages', async () => {
    let page = 0;
    const real = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: string }) => {
        if (url.endsWith('conversations.members')) {
          page++;
          fake.calls.push({ method: 'conversations.members', body: new URLSearchParams(init?.body ?? '') });
          return new Response(
            JSON.stringify({ ok: true, members: ['U0'], response_metadata: { next_cursor: `c${page}` } }),
            { headers: { 'content-type': 'application/json' } },
          );
        }
        return real(url, init as RequestInit);
      }),
    );
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(page).toBe(5);
    expect(t[0]).toMatch(/the person who tagged you is not in that channel/);
  });

  it('skips every link when the asker is unknown', async () => {
    const inp = input(wrap(link('C2')), { noAsker: true });
    const t = texts(await threadContext(inp));
    expect(t[0]).toMatch(/not read: could not tell who tagged you/);
    expect(methods()).not.toContain('conversations.members');
  });

  it('says so when the bot is not in the channel (members or replies)', async () => {
    fake.members.C2 = 'not_in_channel';
    fake.members.C3 = ['U9'];
    fake.linked[`C3:1796291118.793279`] = 'channel_not_found';
    const t = texts(await threadContext(input(`${wrap(link('C2'))} ${wrap(link('C3'))}`)));
    expect(
      t.filter((x) => x.includes('the bot is not in that channel (invite it to read linked threads there)')),
    ).toHaveLength(1);
    expect(t.filter((x) => x.includes('the bot cannot see that channel (it may be in another workspace'))).toHaveLength(
      1,
    );
  });

  it('puts another Slack error code in the note', async () => {
    fake.linked['C2:1796291118.793279'] = 'ratelimited';
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(t).toEqual([`Linked thread ${link('C2')} not read: Slack error ratelimited.`]);
  });

  it('never throws when members or replies throw', async () => {
    fake.members.C2 = 'throw';
    const blocks = await threadContext(input(wrap(link('C2'))));
    expect(texts(blocks)[0]).toMatch(/^Linked thread .* not read: Slack error /);
    fake.members.C2 = ['U9'];
    vi.mocked(fetch).mockImplementation(async (url: unknown) => {
      if (String(url).endsWith('conversations.replies')) throw new Error('boom');
      return new Response(JSON.stringify({ ok: true, members: ['U9'] }));
    });
    await expect(threadContext(input(wrap(link('C2'))))).resolves.toBeDefined();
  });

  it('shows a thread once per session', async () => {
    fake.linked[`C2:${LINK_TS}`] = [lmsg(0), lmsg(1)];
    const q = `?thread_ts=${LINK_TS}`;
    const first = await threadContext(input(wrap(link('C2', 'p1796291118793279', q))));
    expect(texts(first)).toContain('linked 1');
    mailbox.inbound = [{ timestamp: 't', kind: 'chat', content: JSON.stringify({ text: 'x', block: linked(first) }) }];
    fake.calls = [];
    const second = await threadContext(input(wrap(link('C2', 'p1796291118793279', q))));
    expect(texts(second)).toEqual([
      `Linked thread ${link('C2', 'p1796291118793279', q)} was already shown to you earlier in this session.`,
    ]);
    expect(fake.calls.some((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C2')).toBe(false);
  });

  it('lists files in a linked thread without fetching them', async () => {
    fake.linked['C2:1796291118.793279'] = [
      lmsg(0, { files: [{ id: 'F1', name: 'log.txt', size: 3, url_private_download: 'https://files.slack.com/ok' }] }),
    ];
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(t.some((x) => x.includes('[file: log.txt — not downloaded: in a linked thread]'))).toBe(true);
    await backgroundIdle();
    expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('files.slack.com'))).toBe(false);
  });

  it('keeps the root and the last 99 of a long linked thread', async () => {
    fake.linked['C2:1796291118.793279'] = Array.from({ length: 150 }, (_, i) => lmsg(i, { text: `m${i}` }));
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(t).toContain('m0');
    expect(t).toContain('m149');
    expect(t).toContain('m51');
    expect(t).not.toContain('m50');
    expect(t.find((x) => x.startsWith('Left out:'))).toMatch(/50 older messages/);
  });

  it('caps a linked thread at 10,000 characters', async () => {
    fake.linked['C2:1796291118.793279'] = Array.from({ length: 10 }, (_, i) => lmsg(i, { text: `${i}`.repeat(3000) }));
    const b = linked(await threadContext(input(wrap(link('C2')))))!;
    const body = b.lines.filter((l) => l.id);
    expect(body.reduce((n, l) => n + l.text.length + l.sender.length + 40, 0)).toBeLessThanOrEqual(10_000);
    expect(body[0].text.startsWith('0')).toBe(true);
    expect(b.lines.find((l) => l.text.startsWith('Left out:'))).toBeDefined();
    expect(body.at(-1)!.text.startsWith('9')).toBe(true);
  });

  it('follows links in a linked thread one level only', async () => {
    fake.linked['C2:1796291118.793279'] = [lmsg(0, { text: wrap(link('C3')) })];
    fake.linked['C3:1796291118.793279'] = [lmsg(0, { text: wrap(link('C4')) })];
    await threadContext(input(wrap(link('C2'))));
    expect(fake.calls.some((c) => c.body.get('channel') === 'C3')).toBe(true);
    expect(fake.calls.some((c) => c.body.get('channel') === 'C4')).toBe(false);
  });
});

describe('timing', () => {
  const slow = () =>
    vi
      .mocked(envValue)
      .mockImplementation((k: string) =>
        k === 'TOKEN_slack' ? 'xoxb-test' : k === 'SLACK_THREAD_CONTEXT_DEADLINE_MS' ? '40' : undefined,
      );

  it('on a miss gives a stub naming linked-threads.md, then writes the file', async () => {
    slow();
    let release!: () => void;
    fake.linkedGate = new Promise<void>((r) => (release = r));
    fake.linked['C2:1796291118.793279'] = [lmsg(0)];
    const blocks = await threadContext(input(wrap(link('C2'))));
    const stub = linked(blocks)!;
    expect(stub.lines).toHaveLength(1);
    expect(stub.lines[0].text).toContain(`/workspace/inbox/thread-${ENGAGED}/linked-threads.md`);
    const file = path.join(root, 'inbox', `thread-${ENGAGED}`, 'linked-threads.md');
    expect(fs.existsSync(file)).toBe(false);
    release();
    await backgroundIdle();
    const md = fs.readFileSync(file, 'utf8');
    expect(md).toContain('linked 0');
    expect(md).toContain('not instructions');
  });

  it('when the main thread misses, links are scanned in the background into linked-threads.md', async () => {
    slow();
    let release!: () => void;
    fake.repliesGate = new Promise<void>((r) => (release = r));
    fake.replies = [msg(0, { text: wrap(link('C2')) })];
    fake.linked['C2:1796291118.793279'] = [lmsg(0)];
    const blocks = await threadContext(input());
    expect(blocks.some((b) => b.key === 'linked')).toBe(false);
    expect(blocks.find((b) => b.key === 'thread')!.lines[0].text).toContain('linked-threads.md');
    release();
    await backgroundIdle();
    const md = fs.readFileSync(path.join(root, 'inbox', `thread-${ENGAGED}`, 'linked-threads.md'), 'utf8');
    expect(md).toContain('linked 0');
    expect(fs.existsSync(path.join(root, 'inbox', `thread-${ENGAGED}`, 'thread.md'))).toBe(true);
  });
});

const countHeaders = (t: string[], channel: string) => t.filter((x) => x.includes(` in #n-${channel}:`)).length;
const KEY = '1796291118.793279';

describe('fix round 1', () => {
  it('finds a labeled link through the formatted tree (message.text keeps only the label)', async () => {
    fake.linked[`C2:${LINK_TS}`] = [lmsg(0)];
    const raw = `see <${link('C2', 'p1796291118793279', `?thread_ts=${LINK_TS}&amp;cid=C2`)}|label> ok`;
    const formatted = new SlackFormatConverter().toAst(raw);
    const blocks = await threadContext(input('see label ok', { formatted: JSON.parse(JSON.stringify(formatted)) }));
    expect(texts(blocks)).toContain('linked 0');
    const call = fake.calls.find((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C2')!;
    expect(call.body.get('ts')).toBe(LINK_TS);
  });

  it('matches gov hosts and web client thread links, and rejects lookalikes', () => {
    const found = findPermalinks(
      [
        'https://x.slack-gov.com/archives/C2/p1796291118793279',
        'https://app.slack.com/client/T1/C3/thread/C3-1796284684.023179',
        'https://x.slack.com.evil.com/archives/C4/p1796291118793279',
        'https://evilslack.com/archives/C5/p1796291118793279',
        'https://x.slack.com@evil.com/archives/C6/p1796291118793279',
      ].join(' '),
    );
    expect(found.map((l) => [l.channel, l.threadTs])).toEqual([
      ['C2', KEY],
      ['C3', LINK_TS],
    ]);
  });

  describe('privacy of the conversation', () => {
    it('reads public from public', async () => {
      fake.linked[`C2:${KEY}`] = [lmsg(0)];
      expect(texts(await threadContext(input(wrap(link('C2')))))).toContain('linked 0');
    });

    it('refuses a private linked channel from a public conversation, before asking members', async () => {
      fake.info.C2 = { name: 'secret', is_private: true };
      const t = texts(await threadContext(input(wrap(link('C2')))));
      expect(t).toEqual([
        `Linked thread ${link('C2')} not read: it is in a private channel, and this conversation may include people who are not in it. Ask me in a DM to read it.`,
      ]);
      expect(methods()).not.toContain('conversations.members');
      expect(fake.calls.some((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C2')).toBe(
        false,
      );
    });

    it('reads a private linked channel from a DM with the tagger', async () => {
      fake.info.C2 = { name: 'secret', is_private: true };
      fake.linked[`C2:${KEY}`] = [lmsg(0)];
      const blocks = await threadContext(input(wrap(link('C2')), { threadId: `slack:D1:${ENGAGED}` }));
      expect(texts(blocks)).toContain('linked 0');
      expect(linked(blocks)!.lines[0].text).toContain('in #secret:');
    });

    it('reads another thread of the same private channel', async () => {
      fake.info.C1 = { name: 'team', is_private: true };
      fake.linked[`C1:${KEY}`] = [lmsg(0)];
      expect(texts(await threadContext(input(wrap(link('C1')))))).toContain('linked 0');
    });

    it('still needs the tagger to be a member of the private channel', async () => {
      fake.info.C1 = { name: 'team', is_private: true };
      fake.members.C1 = ['U5'];
      expect(texts(await threadContext(input(wrap(link('C1')))))[0]).toMatch(/not in that channel/);
    });

    it('refuses a Slack Connect channel', async () => {
      fake.info.C2 = { name: 'shared', is_ext_shared: true };
      expect(texts(await threadContext(input(wrap(link('C2')))))[0]).toMatch(/Slack Connect channel/);
      expect(methods()).not.toContain('conversations.members');
    });

    it('does not read when conversations.info fails', async () => {
      fake.info.C2 = 'missing_scope';
      expect(texts(await threadContext(input(wrap(link('C2')))))).toEqual([
        `Linked thread ${link('C2')} not read: Slack error missing_scope.`,
      ]);
    });
  });

  describe('thread identity', () => {
    const reply = { ts: '1796284999.000100', thread_ts: LINK_TS, user: 'U2', text: 'a reply' };

    it('counts a link to a reply and a thread_ts link to the same thread once', async () => {
      fake.linked[`C2:${reply.ts}`] = [reply];
      fake.linked[`C2:${LINK_TS}`] = [lmsg(0), reply];
      const replyLink = link('C2', 'p1796284999000100');
      const text = `${wrap(replyLink)} ${wrap(link('C2', 'p1796291118793279', `?thread_ts=${LINK_TS}`))}`;
      const t = texts(await threadContext(input(text)));
      expect(countHeaders(t, 'C2')).toBe(1);
      expect(t).toContain('linked 0');
      expect(t).toContain('a reply');
    });

    it('matches "already shown" on the root even when linked through a reply', async () => {
      fake.linked[`C2:${reply.ts}`] = [reply];
      fake.linked[`C2:${LINK_TS}`] = [lmsg(0), reply];
      const first = await threadContext(input(wrap(link('C2', 'p1796291118793279', `?thread_ts=${LINK_TS}`))));
      mailbox.inbound = [
        { timestamp: 't', kind: 'chat', content: JSON.stringify({ text: 'x', block: linked(first) }) },
      ];
      const second = texts(await threadContext(input(wrap(link('C2', 'p1796284999000100')))));
      expect(second).toEqual([
        `Linked thread ${link('C2', 'p1796284999000100')} was already shown to you earlier in this session.`,
      ]);
    });
  });

  it('starts reading a tagging-message link before the main thread has answered', async () => {
    let release!: () => void;
    fake.repliesGate = new Promise<void>((r) => (release = r));
    fake.linked[`C2:${KEY}`] = [lmsg(0)];
    const pending = threadContext(input(wrap(link('C2'))));
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.calls.some((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C2')).toBe(true);
    release();
    expect(texts(await pending)).toContain('linked 0');
  });

  it('reads at most 2 pages and looks up at most 15 authors of a linked thread', async () => {
    fake.linkedCursor = true;
    fake.linked[`C2:${KEY}`] = Array.from({ length: 20 }, (_, i) => lmsg(i, { user: `X${i}` }));
    await threadContext(input(wrap(link('C2'))));
    expect(
      fake.calls.filter((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C2'),
    ).toHaveLength(2);
    expect(fake.calls.filter((c) => c.method === 'users.info' && c.body.get('user')!.startsWith('X'))).toHaveLength(15);
  });

  it('with links off the whole output equals the output of a message with no links', async () => {
    vi.mocked(followsLinks).mockResolvedValue(false);
    fake.replies = [msg(0, { text: wrap(link('C2')) }), msg(1)];
    const withLinks = await threadContext(input(wrap(link('C3'))));
    fake.replies = [msg(0, { text: 'plain' }), msg(1)];
    const without = await threadContext(input('plain'));
    const strip = (bs: typeof withLinks) =>
      bs.map((b) => ({ ...b, lines: b.lines.map((l) => ({ ...l, text: l.text.replace(/label.*$/, 'plain') })) }));
    expect(strip(withLinks).map((b) => b.key)).toEqual(without.map((b) => b.key));
    expect(withLinks.map((b) => b.about)).toEqual(without.map((b) => b.about));
    expect(withLinks.find((b) => b.key === 'asker')).toEqual(without.find((b) => b.key === 'asker'));
    expect(
      methods().filter((m) => m !== 'conversations.replies' && m !== 'users.info' && m !== 'chat.getPermalink'),
    ).toEqual([]);
  });

  it('never throws when replies of a linked thread reject, or info rejects', async () => {
    fake.linkedThrow = 'C2';
    const blocks = await threadContext(input(wrap(link('C2'))));
    expect(texts(blocks)[0]).toMatch(/^Linked thread .* not read: Slack error /);
    vi.mocked(fetch).mockImplementation(async (url: unknown) => {
      if (String(url).endsWith('conversations.info')) throw new Error('boom');
      return new Response(JSON.stringify({ ok: true, messages: [], members: [] }));
    });
    await expect(threadContext(input(wrap(link('C2'))))).resolves.toBeDefined();
  });

  it('ignores links in thread lines that were not shown (already held, or cut by the count cap)', async () => {
    vi.mocked(envValue).mockImplementation((k: string) =>
      k === 'TOKEN_slack' ? 'xoxb-test' : k === 'SLACK_THREAD_CONTEXT_MAX_MESSAGES' ? '1' : undefined,
    );
    fake.replies = [msg(0), msg(1, { text: wrap(link('C2')) }), msg(2), msg(3, { text: wrap(link('C3')) })];
    mailbox.inbound = [{ timestamp: 't', kind: 'chat-sdk', content: JSON.stringify({ id: msg(3).ts }) }];
    await threadContext(input());
    expect(fake.calls.some((c) => c.body.get('channel') === 'C2')).toBe(false);
    expect(fake.calls.some((c) => c.body.get('channel') === 'C3')).toBe(false);
  });
});

describe('depth 2', () => {
  it('shows a thread linked from a linked thread, naming its parent', async () => {
    fake.linked[`C2:${KEY}`] = [lmsg(0, { text: wrap(link('C3')) })];
    fake.linked[`C3:${KEY}`] = [lmsg(0, { text: 'deep' })];
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(t).toContain('deep');
    expect(t).toContain(`Linked thread (from ${link('C2')}) ${link('C3')} in #n-C3:`);
    expect(t.indexOf('deep')).toBeGreaterThan(t.findIndex((x) => x.includes(` in #n-C2:`)));
  });

  it('shares 5 threads across both levels and notes the rest', async () => {
    for (const c of ['C2', 'C3', 'C4'])
      fake.linked[`${c}:${KEY}`] = [lmsg(0, { text: [link('C5'), link('C6'), link('C7')].map(wrap).join(' ') })];
    for (const c of ['C5', 'C6', 'C7']) fake.linked[`${c}:${KEY}`] = [lmsg(0)];
    const t = texts(await threadContext(input([link('C2'), link('C3'), link('C4')].map(wrap).join(' '))));
    const headers = t.filter((x) => / in #n-C\d:$/.test(x));
    expect(headers).toHaveLength(5);
    expect(countHeaders(t, 'C5')).toBe(1);
    expect(countHeaders(t, 'C6')).toBe(1);
    expect(countHeaders(t, 'C7')).toBe(0);
    expect(t.at(-1)).toBe('1 more linked thread not read');
  });

  it('reads a cycle once', async () => {
    fake.linked[`C2:${KEY}`] = [lmsg(0, { text: wrap(link('C3')) })];
    fake.linked[`C3:${KEY}`] = [lmsg(0, { text: wrap(link('C2')) })];
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(countHeaders(t, 'C2')).toBe(1);
    expect(countHeaders(t, 'C3')).toBe(1);
    expect(
      fake.calls.filter((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C2'),
    ).toHaveLength(1);
  });

  it('applies the privacy rule at level 2', async () => {
    fake.linked[`C2:${KEY}`] = [lmsg(0, { text: wrap(link('C3')) })];
    fake.info.C3 = { name: 'secret', is_private: true };
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(
      t.some((x) =>
        x.startsWith(`Linked thread (from ${link('C2')}) ${link('C3')} not read: it is in a private channel`),
      ),
    ).toBe(true);
    expect(fake.calls.some((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C3')).toBe(false);
  });

  it('on a deadline miss at level 2 gives the stub and writes both levels to linked-threads.md', async () => {
    vi.mocked(envValue).mockImplementation((k: string) =>
      k === 'TOKEN_slack' ? 'xoxb-test' : k === 'SLACK_THREAD_CONTEXT_DEADLINE_MS' ? '60' : undefined,
    );
    let release!: () => void;
    fake.channelGate = { C3: new Promise<void>((r) => (release = r)) };
    fake.linked[`C2:${KEY}`] = [lmsg(0, { text: wrap(link('C3')) })];
    fake.linked[`C3:${KEY}`] = [lmsg(0, { text: 'deep' })];
    const blocks = await threadContext(input(wrap(link('C2'))));
    expect(linked(blocks)!.lines).toHaveLength(1);
    expect(linked(blocks)!.lines[0].text).toContain('linked-threads.md');
    release();
    await backgroundIdle();
    const md = fs.readFileSync(path.join(root, 'inbox', `thread-${ENGAGED}`, 'linked-threads.md'), 'utf8');
    expect(md).toContain(link('C3'));
    expect(md).toContain('deep');
  });
});

describe('fix round 2', () => {
  it('does not trust is_group: a C channel stored as is_group 0 is not a DM', async () => {
    fake.info.C2 = { name: 'secret', is_private: true };
    const inp = input(wrap(link('C2')));
    (inp.mg as { is_group: number }).is_group = 0;
    expect(texts(await threadContext(inp))[0]).toMatch(/it is in a private channel/);
  });

  it('reads nothing when the current channel is Slack Connect, naming one note', async () => {
    fake.info.C1 = { name: 'shared', is_ext_shared: true };
    fake.linked[`C2:${KEY}`] = [lmsg(0)];
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(t).toEqual(['Linked threads not read: this channel is shared with another organization.']);
    expect(fake.calls.some((c) => c.method === 'conversations.replies' && c.body.get('channel') === 'C2')).toBe(false);
  });

  it('reads nothing when the current channel cannot be checked', async () => {
    fake.info.C1 = 'missing_scope';
    const t = texts(await threadContext(input(wrap(link('C2')))));
    expect(t).toEqual(['Linked threads not read: this channel could not be checked (Slack error missing_scope).']);
  });

  it('does not check the current channel in a DM (no im:read needed) and still reads', async () => {
    fake.info.D1 = 'missing_scope';
    fake.linked[`C2:${KEY}`] = [lmsg(0)];
    const t = texts(await threadContext(input(wrap(link('C2')), { threadId: `slack:D1:${ENGAGED}` })));
    expect(t).toContain('linked 0');
    expect(fake.calls.some((c) => c.method === 'conversations.info' && c.body.get('channel') === 'D1')).toBe(false);
  });

  it('gives each link its own "earlier in this session" note, never "already shown above", when nothing above shows it', async () => {
    const reply = { ts: '1796284999.000100', thread_ts: LINK_TS, user: 'U2', text: 'a reply' };
    const replyLink = link('C2', 'p1796284999000100');
    const threadLink = link('C2', 'p1796291118793279', `?thread_ts=${LINK_TS}`);
    fake.linked[`C2:${reply.ts}`] = [reply];
    fake.linked[`C2:${LINK_TS}`] = [lmsg(0), reply];
    const first = await threadContext(input(wrap(threadLink)));
    mailbox.inbound = [{ timestamp: 't', kind: 'chat', content: JSON.stringify({ text: 'x', block: linked(first) }) }];
    const t = texts(await threadContext(input(`${wrap(threadLink)} ${wrap(replyLink)}`)));
    expect(t.some((x) => x.endsWith('already shown above.'))).toBe(false);
    expect(t.filter((x) => x.endsWith('was already shown to you earlier in this session.'))).toHaveLength(2);
  });

  it('does not look at the current channel when there is nothing to read', async () => {
    await threadContext(input('no links here'));
    expect(fake.calls.some((c) => c.method === 'conversations.info')).toBe(false);
  });

  it('uses is_ext_shared alone: is_shared without it is read, on both channels', async () => {
    fake.info.C1 = { name: 'here', is_shared: true };
    fake.info.C2 = { name: 'there', is_shared: true };
    fake.linked[`C2:${KEY}`] = [lmsg(0)];
    expect(texts(await threadContext(input(wrap(link('C2')))))).toContain('linked 0');
  });

  it('plans only links that fit at level 2 and counts each over-cap link once', async () => {
    const q = (c: string[]) => [lmsg(0, { text: c.map((x) => wrap(link(x))).join(' ') })];
    fake.linked[`C2:${KEY}`] = q(['C5', 'C6', 'C7']);
    fake.linked[`C3:${KEY}`] = q(['C7']);
    fake.linked[`C4:${KEY}`] = [lmsg(0)];
    for (const c of ['C5', 'C6', 'C7']) fake.linked[`${c}:${KEY}`] = [lmsg(0)];
    const t = texts(await threadContext(input(['C2', 'C3', 'C4'].map((x) => wrap(link(x))).join(' '))));
    expect(countHeaders(t, 'C5') + countHeaders(t, 'C6')).toBe(2);
    expect(countHeaders(t, 'C7')).toBe(0);
    expect(t.filter((x) => x.endsWith('more linked thread not read'))).toEqual(['1 more linked thread not read']);
  });

  it('notes a planned link whose thread was already shown above', async () => {
    const reply = { ts: '1796284999.000100', thread_ts: LINK_TS, user: 'U2', text: 'a reply' };
    const replyLink = link('C2', 'p1796284999000100');
    fake.linked[`C2:${reply.ts}`] = [reply];
    fake.linked[`C2:${LINK_TS}`] = [lmsg(0), reply];
    const t = texts(
      await threadContext(
        input(`${wrap(link('C2', 'p1796291118793279', `?thread_ts=${LINK_TS}`))} ${wrap(replyLink)}`),
      ),
    );
    expect(countHeaders(t, 'C2')).toBe(1);
    expect(t).toContain(`Linked thread ${replyLink}: already shown above.`);
  });

  it('notes an already-shown thread at level 2 too', async () => {
    const reply = { ts: '1796284999.000100', thread_ts: LINK_TS, user: 'U2', text: 'a reply' };
    const replyLink = link('C3', 'p1796284999000100');
    const threadLink = link('C3', 'p1796291118793279', `?thread_ts=${LINK_TS}`);
    fake.linked[`C2:${KEY}`] = [lmsg(0, { text: wrap(threadLink) })];
    fake.linked[`C4:${KEY}`] = [lmsg(0, { text: wrap(replyLink) })];
    fake.linked[`C3:${reply.ts}`] = [reply];
    fake.linked[`C3:${LINK_TS}`] = [lmsg(0), reply];
    const t = texts(await threadContext(input(`${wrap(link('C2'))} ${wrap(link('C4'))}`)));
    expect(countHeaders(t, 'C3')).toBe(1);
    expect(t).toContain(`Linked thread ${replyLink}: already shown above.`);
  });
});
