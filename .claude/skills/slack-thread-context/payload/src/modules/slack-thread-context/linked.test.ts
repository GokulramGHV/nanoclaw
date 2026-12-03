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
import { findPermalinks, planLinks } from './links.js';
import { followsLinks, isEnabled } from './settings.js';
import { clearPeopleCache } from './slack-api.js';
import { backgroundIdle, threadContext } from './wake.js';

const ENGAGED = '1700000500.000100';
const ROOT = '1700000000.000100';
const LINK_TS = '1796284684.023179';
const link = (channel: string, p = 'p1796291118793279', q = '') => `https://x.slack.com/archives/${channel}/${p}${q}`;
const wrap = (url: string) => `<${url}|label>`;

function input(text: string | undefined = undefined, over: { threadId?: string | null; noAsker?: boolean } = {}) {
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
  repliesGate?: Promise<void>;
  linkedGate?: Promise<void>;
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
  fake = { replies: [msg(0)], linked: {}, members: { C2: ['U9'], C3: ['U9'], C4: ['U9'], C5: ['U9'] }, calls: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
      const method = url.split('/api/')[1];
      const body = new URLSearchParams(init?.body ?? '');
      fake.calls.push({ method, body });
      if (method === 'conversations.replies') {
        const channel = body.get('channel')!;
        if (channel === 'C1') {
          await fake.repliesGate;
          return json({ ok: true, messages: fake.replies });
        }
        await fake.linkedGate;
        const r = fake.linked[`${channel}:${body.get('ts')}`] ?? [];
        return typeof r === 'string' ? json({ ok: false, error: r }) : json({ ok: true, messages: r });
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
        `Linked thread ${link('C2', 'p1796291118793279', `?thread_ts=${LINK_TS}&cid=C2`)} in C2:`,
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
    ).toHaveLength(2);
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

  it('does not follow links inside a linked thread', async () => {
    fake.linked['C2:1796291118.793279'] = [lmsg(0, { text: wrap(link('C3')) })];
    await threadContext(input(wrap(link('C2'))));
    expect(fake.calls.some((c) => c.body.get('channel') === 'C3')).toBe(false);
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
