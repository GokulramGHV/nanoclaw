/**
 * `private_reply` delivery action: a message only one Slack user in the session's chat sees
 * (Slack chat.postEphemeral), in the thread when the session is in one. The target is not checked
 * against a member list here: Slack refuses a user who is not in the channel (`user_not_in_channel`),
 * and an ephemeral message is visible to its target alone, so a wrong id can never expose anything.
 * Every failure becomes a `private_reply failed: ...` notice to the agent; nothing is posted publicly.
 */
import { botTokenKeyForInstance } from '../../channels/slack-lib.js';
import { registerDeliveryAction } from '../../delivery.js';
import { envValue } from '../../env.js';
import { unguarded } from '../../guard/types.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import { pauseTypingRefreshAfterDelivery } from '../typing/index.js';
import { notifyCardFailure } from './notify.js';
import { failureText } from './notice.js';
import { resolveSessionChat, shortMessage, stripSlack, threadTsFor } from './post-card.js';
import { slackClientForToken } from './slack-client.js';

export const PRIVATE_REPLY_MAX_LENGTH = 3000;
const USER_ID_RE = /^[UW][A-Z0-9]{2,20}$/;

class PrivateReplyError extends Error {}

/** Slack error code -> what the agent is told. Anything else is passed on as a plain code. */
const SLACK_REASONS: Record<string, string> = {
  user_not_in_channel: 'that user is not a member of this chat, so they cannot receive a private reply',
  user_not_found: 'no Slack user with that id',
  channel_not_found: 'the chat was not found',
  not_in_channel: 'the bot is not a member of this chat',
  is_archived: 'the chat is archived',
  missing_scope: 'the Slack app needs the chat:write scope',
  restricted_action: 'Slack does not allow the bot to send private replies in this chat',
  account_inactive: 'that user is deactivated',
};

function slackReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const at = msg.indexOf(' failed: ');
  const code = at === -1 ? '' : msg.slice(at + ' failed: '.length).trim();
  if (SLACK_REASONS[code]) return SLACK_REASONS[code]!;
  return `Slack refused the message (${/^[a-z0-9_]{1,64}$/.test(code) ? code : 'unknown_error'})`;
}

async function privateReply(content: Record<string, unknown>, session: Session): Promise<void> {
  const user = typeof content.user === 'string' ? content.user.trim().replace(/^slack:/, '') : '';
  if (!USER_ID_RE.test(user)) throw new PrivateReplyError('user must be a Slack user id such as U012ABCDEF');
  const text = typeof content.text === 'string' ? content.text : '';
  if (!text.trim()) throw new PrivateReplyError('text must be a non-empty string');
  if (text.length > PRIVATE_REPLY_MAX_LENGTH) {
    throw new PrivateReplyError(`text must be at most ${PRIVATE_REPLY_MAX_LENGTH} characters`);
  }

  const { mg, originThreadId } = await resolveSessionChat(session).catch((err: Error) => {
    throw new PrivateReplyError(err.message);
  });
  if (mg.channel_type !== 'slack') throw new PrivateReplyError('private replies only work in a Slack chat');
  const channel = stripSlack(mg.platform_id);
  const instance = mg.instance ?? mg.channel_type;
  const token = envValue(botTokenKeyForInstance(instance));
  if (!token) throw new PrivateReplyError('Slack is not configured for this chat');

  const threadTs =
    threadTsFor(originThreadId, channel) ??
    threadTsFor(content.threadId, channel) ??
    threadTsFor(session.thread_id, channel);

  try {
    await slackClientForToken(token).chat.postEphemeral({
      channel,
      user,
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    } as never);
  } catch (err) {
    throw new PrivateReplyError(slackReason(err));
  }
  pauseTypingRefreshAfterDelivery(session.id);
}

export async function handlePrivateReply(content: Record<string, unknown>, session: Session): Promise<void> {
  try {
    await privateReply(content, session);
  } catch (err) {
    const reason = err instanceof PrivateReplyError ? err.message : 'unexpected error (see host log)';
    log.warn('slack-ui: private_reply failed', { err: shortMessage(err) });
    try {
      const answered =
        typeof content.inReplyTo === 'string' && content.inReplyTo !== '' ? content.inReplyTo : undefined;
      await notifyCardFailure(session, failureText('private_reply', reason, undefined), answered);
    } catch (notifyErr) {
      log.error('slack-ui: could not notify agent', { err: String(notifyErr) });
    }
  }
}

registerDeliveryAction(
  'private_reply',
  handlePrivateReply,
  unguarded(
    "posts only into the session's own chat, visible to one user alone; Slack refuses a user who is not in the chat",
  ),
);
