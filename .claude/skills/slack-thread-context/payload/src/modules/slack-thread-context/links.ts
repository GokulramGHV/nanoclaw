/** Finding Slack permalinks in message text, and choosing which linked threads to read. Pure: no Slack calls. */

export interface Permalink {
  /** The link as written (entities decoded, markup and label removed). */
  url: string;
  channel: string;
  /** The message the link points at. */
  ts: string;
  /** The thread to read: `thread_ts` when the link has one, else the message itself. */
  threadTs: string;
}

/** Most linked threads read from the conversation itself (level 1). */
export const MAX_LINKED_THREADS = 3;
/** Most linked threads read per wake across both levels. */
export const MAX_LINKED_TOTAL = 5;

const SLACK_TS = /^\d+\.\d+$/;
const SLACK_HOST = String.raw`[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:slack|slack-gov)\.com`;
const PERMALINK = new RegExp(String.raw`https://${SLACK_HOST}/archives/([A-Z0-9]+)/p(\d{16})(\?[^\s<>|]*)?`, 'g');
/** The web client's thread links: app.slack.com/client/<team>/<channel>/thread/<channel>-<ts>. */
const CLIENT_LINK =
  /https:\/\/app\.slack(?:-gov)?\.com\/client\/[A-Z0-9]+\/([A-Z0-9]+)\/thread\/[A-Z0-9]+-(\d{10}\.\d{6})/g;

const cleanUrl = (u: string) => u.replace(/&amp;/g, '&').replace(/[.,;:)\]]+$/, '');

/** Slack permalinks in raw Slack text (`<url>`, `<url|label>` or bare), in order of appearance. */
export function findPermalinks(text: string): Permalink[] {
  const found: Array<{ at: number; link: Permalink }> = [];
  for (const m of text.matchAll(PERMALINK)) {
    const ts = `${m[2].slice(0, 10)}.${m[2].slice(10)}`;
    const query = (m[3] ?? '').replace(/&amp;/g, '&').replace(/[.,;:)\]]+$/, '');
    let threadTs = ts;
    if (query.length > 1) {
      const t = new URLSearchParams(query.slice(1)).get('thread_ts');
      if (t && SLACK_TS.test(t)) threadTs = t;
    }
    found.push({ at: m.index ?? 0, link: { url: cleanUrl(m[0]), channel: m[1], ts, threadTs } });
  }
  for (const m of text.matchAll(CLIENT_LINK)) {
    found.push({ at: m.index ?? 0, link: { url: cleanUrl(m[0]), channel: m[1], ts: m[2], threadTs: m[2] } });
  }
  return found.sort((x, y) => x.at - y.at).map((f) => f.link);
}

export interface LinkPlan {
  /** Links to read, at most MAX_LINKED_THREADS. */
  read: Permalink[];
  /** Links to direct messages: never read. */
  direct: Permalink[];
  /** Links beyond the cap. */
  extra: number;
  /** Read and direct links in the order found. */
  order: Array<{ link: Permalink; direct: boolean }>;
}

/** Dedupe by channel and thread, drop links to the current thread, skip DMs, cap the rest. `texts` come oldest first. */
export function planLinks(
  texts: string[],
  current: { channel: string; ts: string },
  own: string,
  opts: { exclude?: Set<string>; overflow?: Set<string>; max?: number } = {},
): LinkPlan {
  /** `<channel>:<thread ts>` keys already taken; filled as links are planned. */
  const seen = opts.exclude ?? new Set<string>();
  /** Keys of links over the cap, so each is counted once and none is mistaken for a planned link. */
  const overflow = opts.overflow ?? new Set<string>();
  const max = opts.max ?? MAX_LINKED_THREADS;
  const plan: LinkPlan = { read: [], direct: [], extra: 0, order: [] };
  for (const text of texts) {
    for (const link of findPermalinks(text)) {
      if (link.channel === current.channel && (link.threadTs === current.ts || link.ts === own)) continue;
      const key = `${link.channel}:${link.threadTs}`;
      if (seen.has(key) || overflow.has(key)) continue;
      if (link.channel.startsWith('D')) {
        seen.add(key);
        plan.direct.push(link);
        plan.order.push({ link, direct: true });
      } else if (plan.read.length < max) {
        seen.add(key);
        plan.read.push(link);
        plan.order.push({ link, direct: false });
      } else {
        overflow.add(key);
        plan.extra++;
      }
    }
  }
  return plan;
}
