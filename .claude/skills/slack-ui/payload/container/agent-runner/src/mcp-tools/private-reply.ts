/**
 * private_reply MCP tool: a message only one Slack user in the current chat sees.
 *
 * Fire-and-forget like post_card: the tool writes a system action row and
 * returns. The host posts it with Slack's chat.postEphemeral, in the thread when
 * the session is in one. If Slack refuses (for example the user is not in the
 * chat), a system message starting `private_reply failed` arrives later and
 * nothing was posted publicly.
 */
import { writeMessageOut } from '../db/messages-out.js';
import { getSessionRouting, resolveDestinationThread } from '../db/session-routing.js';
import { getCurrentInReplyTo, getCurrentReplyRoute } from '../db/session-state.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

/** Same pattern the host checks. */
const USER_ID_RE = /^[UW][A-Z0-9]{2,20}$/;
const MAX_TEXT_LENGTH = 3000;

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}

/** Same threading as post_card: the bound thread is the last resort. */
function routing() {
  const session = getSessionRouting();
  const thread =
    session.channel_type && session.platform_id
      ? resolveDestinationThread(session.channel_type, session.platform_id, getCurrentReplyRoute())
      : null;
  return { ...session, thread_id: thread?.threadId ?? session.thread_id };
}

export const privateReply: McpToolDefinition = {
  tool: {
    name: 'private_reply',
    description:
      'Send a message that only one Slack user in the current chat sees (Slack "only visible to you"), in the thread when you are in one. Use it for something meant for one person, such as a personal status or a note the rest of the chat does not need. The user must be a member of this chat. It cannot be edited, and Slack drops it when the person reloads, so never use it for anything that must be kept.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        user: { type: 'string', description: 'Slack user id of the one person who sees it, such as U012ABCDEF (a `slack:U012ABCDEF` id is accepted).' },
        text: {
          type: 'string',
          description: `The message, in Slack mrkdwn. Up to ${MAX_TEXT_LENGTH} characters.`,
        },
      },
      required: ['user', 'text'],
    },
  },
  async handler(args) {
    const rawUser = args.user;
    const user = typeof rawUser === 'string' ? rawUser.trim().replace(/^slack:/, '') : '';
    if (!USER_ID_RE.test(user)) return err('user must be a Slack user id such as U012ABCDEF');
    const text = args.text;
    if (typeof text !== 'string' || !text.trim()) return err('text must be a non-empty string');
    if (text.length > MAX_TEXT_LENGTH) return err(`text must be at most ${MAX_TEXT_LENGTH} characters`);

    await writeMessageOut({
      id: generateId(),
      kind: 'system',
      content: JSON.stringify({
        action: 'private_reply',
        user,
        text,
        threadId: routing().thread_id,
        inReplyTo: getCurrentInReplyTo(),
      }),
    });

    log(`private_reply: ${user}`);
    return ok(`Private reply to ${user} queued. If Slack cannot deliver it, a "private_reply failed" message arrives later.`);
  },
};

registerTools([privateReply]);
