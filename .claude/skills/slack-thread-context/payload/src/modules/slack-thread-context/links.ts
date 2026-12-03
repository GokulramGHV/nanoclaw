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

/** Most linked threads read per wake. */
export const MAX_LINKED_THREADS = 3;

const SLACK_TS = /^\d+\.\d+$/;
const PERMALINK = /https:\/\/[A-Za-z0-9.-]+\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d{16})(\?[^\s<>|]*)?/g;

/** Slack permalinks in raw Slack text (`<url>`, `<url|label>` or bare), in order of appearance. */
export function findPermalinks(text: string): Permalink[] {
  const out: Permalink[] = [];
  for (const m of text.matchAll(PERMALINK)) {
    const ts = `${m[2].slice(0, 10)}.${m[2].slice(10)}`;
    const query = (m[3] ?? '').replace(/&amp;/g, '&').replace(/[.,;:)\]]+$/, '');
    let threadTs = ts;
    if (query.length > 1) {
      const t = new URLSearchParams(query.slice(1)).get('thread_ts');
      if (t && SLACK_TS.test(t)) threadTs = t;
    }
    const url = m[0].replace(/&amp;/g, '&').replace(/[.,;:)\]]+$/, '');
    out.push({ url, channel: m[1], ts, threadTs });
  }
  return out;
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
export function planLinks(texts: string[], current: { channel: string; ts: string }, own: string): LinkPlan {
  const seen = new Set<string>();
  const plan: LinkPlan = { read: [], direct: [], extra: 0, order: [] };
  for (const text of texts) {
    for (const link of findPermalinks(text)) {
      if (link.channel === current.channel && (link.threadTs === current.ts || link.ts === own)) continue;
      const key = `${link.channel}:${link.threadTs}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (link.channel.startsWith('D')) {
        plan.direct.push(link);
        plan.order.push({ link, direct: true });
      } else if (plan.read.length < MAX_LINKED_THREADS) {
        plan.read.push(link);
        plan.order.push({ link, direct: false });
      } else {
        plan.extra++;
      }
    }
  }
  return plan;
}
