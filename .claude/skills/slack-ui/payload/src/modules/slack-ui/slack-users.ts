/**
 * `ncl slack-users lookup --email <addr>` (a Slack user id from a work email) and
 * `ncl slack-users lookup --id <U...>` (who a Slack user id is, and whether it is a bot).
 *
 * The agent has no Slack token, so the host makes the call with the bot token
 * of the Slack instance the caller's chat runs on. Read only; only a real,
 * active person is returned by email; by id the user is returned with its bot flags,
 * and only id and names (never the email, profile, phone or title). The token never appears in output, errors or logs.
 */
import { botTokenKeyForInstance } from '../../channels/slack-lib.js';
import { allowAtGroupScope } from '../../cli/registry.js';
import { registerResource } from '../../cli/crud.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { envValue } from '../../env.js';
import { slackClientForToken } from './slack-client.js';

const LOOKUP_TIMEOUT_MS = 5_000;
const NOT_FOUND = 'no active Slack user with that email';

export interface SlackUserMatch {
  id: string;
  name: string;
  real_name: string;
}

/** What `--id` returns: the same names plus what kind of account it is. */
export interface SlackUserById extends SlackUserMatch {
  /** True for a bot and for an app user. */
  is_bot: boolean;
  is_app_user: boolean;
  deleted: boolean;
}

/** A Slack user id: `U` or `W` then uppercase letters and digits. Bot ids (`B...`) are not user ids. */
const USER_ID_RE = /^[UW][A-Z0-9]{2,20}$/;

export function normalizeUserId(raw: unknown): string {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!USER_ID_RE.test(id)) throw new Error('--id must be a Slack user id such as U012ABCDEF');
  return id;
}

/** One `@`, no whitespace, at most 254 chars; returned lower-cased. */
export function normalizeEmail(raw: unknown): string {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const at = email.indexOf('@');
  if (
    !email ||
    email.length > 254 ||
    /\s/.test(email) ||
    at < 1 ||
    at !== email.lastIndexOf('@') ||
    at === email.length - 1
  ) {
    throw new Error('--email must be a single email address');
  }
  return email;
}

async function resolveInstance(
  args: Record<string, unknown>,
  ctx: { caller: string; messagingGroupId?: string },
): Promise<string> {
  if (ctx.caller !== 'agent') {
    const instance = typeof args.instance === 'string' ? args.instance : '';
    if (!instance) throw new Error('--instance <name> is required when running from the host (for example "slack")');
    return instance;
  }
  const mg = ctx.messagingGroupId ? await getMessagingGroup(ctx.messagingGroupId) : undefined;
  if (!mg || mg.channel_type !== 'slack') throw new Error('slack-users lookup only works from a Slack chat');
  return mg.instance ?? mg.channel_type;
}

/** A Slack users.* method, form-encoded. Every failure text is token free. */
async function callUsersApi(
  token: string,
  method: 'users.lookupByEmail' | 'users.info' | 'usergroups.list',
  params: Record<string, string>,
  scopeHint: string,
  notFound: string,
): Promise<Record<string, any>> {
  let res: Response;
  try {
    res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
  } catch {
    throw new Error('Slack lookup failed: request error or timeout');
  }
  let body: Record<string, any>;
  try {
    body = (await res.json()) as Record<string, any>;
  } catch {
    throw new Error(`Slack lookup failed: HTTP ${res.status}, non-JSON body`);
  }
  if (body.ok === true) return body;
  const code = String(body.error ?? `HTTP ${res.status}`);
  if (code === 'users_not_found' || code === 'user_not_found') throw new Error(notFound);
  if (code === 'missing_scope') throw new Error(`Slack lookup failed: the Slack app needs the ${scopeHint} scope`);
  // Only a plain error code is echoed; anything else (which could carry arbitrary text) is not.
  throw new Error(`Slack lookup failed: ${/^[a-z0-9_]{1,64}$/.test(code) ? code : 'unknown_error'}`);
}

/** A user group handle as Slack writes it (no `@`): lowercase letters, digits, `-`, `_`, `.`. */
const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;

export interface SlackGroupMatch {
  id: string;
  handle: string;
  name: string;
  members: string[];
}

export async function lookupSlackGroup(
  args: Record<string, unknown>,
  ctx: { caller: string; messagingGroupId?: string },
): Promise<SlackGroupMatch> {
  const handle = typeof args.handle === 'string' ? args.handle.trim().toLowerCase() : '';
  if (!HANDLE_RE.test(handle)) throw new Error('--handle must be a Slack user group handle without the @, such as team-core');
  const instance = await resolveInstance(args, ctx);
  const token = envValue(botTokenKeyForInstance(instance));
  if (!token) throw new Error(`no Slack bot token is configured for instance "${instance}"`);
  const NOT_FOUND_GROUP = 'no Slack user group with that handle';
  const list = await callUsersApi(
    token,
    'usergroups.list',
    { include_disabled: 'false', include_users: 'false' },
    'usergroups:read',
    NOT_FOUND_GROUP,
  );
  const groups = Array.isArray(list.usergroups) ? (list.usergroups as Record<string, any>[]) : [];
  const group = groups.find(
    (g) => typeof g?.id === 'string' && typeof g.handle === 'string' && g.handle.toLowerCase() === handle,
  );
  if (!group) throw new Error(NOT_FOUND_GROUP);
  let users: string[] | undefined;
  try {
    users = (await slackClientForToken(token).usergroups!.users.list({ usergroup: group.id })).users;
  } catch (err) {
    const code = String((err as { data?: { error?: unknown } }).data?.error ?? '');
    if (code === 'missing_scope') throw new Error('Slack lookup failed: the Slack app needs the usergroups:read scope');
    throw new Error(`Slack lookup failed: ${/^[a-z0-9_]{1,64}$/.test(code) ? code : 'unknown_error'}`);
  }
  return { id: group.id, handle: group.handle, name: typeof group.name === 'string' ? group.name : '', members: users ?? [] };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function namesOf(user: Record<string, any>): SlackUserMatch {
  const realName = str(user.real_name) || str(user.profile?.real_name);
  const display = str(user.profile?.display_name);
  return { id: user.id, name: display || realName || str(user.name), real_name: realName };
}

export async function lookupSlackUser(
  args: Record<string, unknown>,
  ctx: { caller: string; messagingGroupId?: string },
): Promise<SlackUserMatch | SlackUserById> {
  const hasEmail = args.email !== undefined && args.email !== null && args.email !== '';
  const hasId = args.id !== undefined && args.id !== null && args.id !== '';
  if (hasEmail === hasId) throw new Error('give exactly one of --email or --id');
  // Validate before anything else, so a bad value never reaches Slack.
  const email = hasEmail ? normalizeEmail(args.email) : '';
  const userId = hasId ? normalizeUserId(args.id) : '';
  const instance = await resolveInstance(args, ctx);
  const token = envValue(botTokenKeyForInstance(instance));
  if (!token) throw new Error(`no Slack bot token is configured for instance "${instance}"`);

  if (hasId) {
    const found = (
      await callUsersApi(token, 'users.info', { user: userId }, 'users:read', 'no Slack user with that id')
    ).user as Record<string, any> | undefined;
    if (!found || typeof found.id !== 'string') throw new Error('no Slack user with that id');
    const isApp = found.is_app_user === true;
    return {
      ...namesOf(found),
      is_bot: found.is_bot === true || isApp,
      is_app_user: isApp,
      deleted: found.deleted === true,
    };
  }

  const user = (
    await callUsersApi(token, 'users.lookupByEmail', { email }, 'users:read.email', NOT_FOUND)
  ).user as Record<string, any> | undefined;
  if (
    !user ||
    typeof user.id !== 'string' ||
    user.deleted === true ||
    user.is_bot === true ||
    user.is_app_user === true
  ) {
    throw new Error(NOT_FOUND);
  }
  return namesOf(user);
}

registerResource({
  name: 'slack-user',
  plural: 'slack-users',
  // There is no slack-users table; with no generic operations nothing reads it.
  table: 'slack_users',
  description: 'Slack people, looked up by email or user id with the bot token of the current Slack chat.',
  idColumn: 'id',
  columns: [],
  operations: {},
  customOperations: {
    group: {
      access: 'open',
      description:
        'Resolve a Slack user group handle (without @) to its id, name and member user ids. Needs the Slack app scope usergroups:read.',
      args: [
        { name: 'handle', type: 'string', required: true, description: 'User group handle without the @.' },
        { name: 'instance', type: 'string', description: 'Slack instance (host only; an agent uses its own chat).' },
      ],
      examples: ['ncl slack-users group --handle team-core'],
      handler: (args, ctx) => lookupSlackGroup(args, ctx as { caller: string; messagingGroupId?: string }),
      formatHuman: (data) => {
        const g = data as SlackGroupMatch;
        return `${g.id} @${g.handle} ${g.name} (${g.members.length} members): ${g.members.join(' ')}`;
      },
    },
    lookup: {
      access: 'open',
      description:
        'Give exactly one of --email or --id. --email finds the Slack user id for a work email and returns id, name ' +
        'and real_name of an active person only. --id says who a Slack user id is: id, name, real_name, is_bot ' +
        '(true for bots and app users), is_app_user and deleted. Needs the Slack app scopes users:read and ' +
        'users:read.email.',
      args: [
        { name: 'email', type: 'string', description: 'Email address to look up.' },
        { name: 'id', type: 'string', description: 'Slack user id to look up, such as U012ABCDEF.' },
        { name: 'instance', type: 'string', description: 'Slack instance (host only; an agent uses its own chat).' },
      ],
      examples: ['ncl slack-users lookup --email ada@example.com', 'ncl slack-users lookup --id U012ABCDEF'],
      handler: (args, ctx) => lookupSlackUser(args, ctx as { caller: string; messagingGroupId?: string }),
      formatHuman: (data) => {
        const u = data as SlackUserMatch & Partial<SlackUserById>;
        const base = `${u.id} ${u.name}${u.real_name && u.real_name !== u.name ? ` (${u.real_name})` : ''}`;
        if (u.is_bot === undefined) return base;
        const kind = u.is_app_user ? 'app user' : u.is_bot ? 'bot' : 'person';
        return `${base} [${kind}${u.deleted ? ', deactivated' : ''}]`;
      },
    },
  },
});

allowAtGroupScope('slack-users');
