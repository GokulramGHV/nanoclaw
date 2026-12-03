/**
 * Switch Slack thread context on or off for one agent group.
 *
 * Usage:
 *   pnpm exec tsx .claude/skills/slack-thread-context/scripts/slack-thread-context.ts enable|disable|links-on|links-off|status <agent-group-id>
 *
 * The host creates the settings table at startup, so run the host once after
 * installing the module first. The host reads the switch on each engaged
 * message, so no restart is needed after this.
 */
import { CENTRAL_DB_PATH } from '../../../../src/config.js';
import { closeDb, initDb } from '../../../../src/db/connection.js';
import {
  followsLinks,
  isEnabled,
  setEnabled,
  setFollowLinks,
} from '../../../../src/modules/slack-thread-context/settings.js';

const [, , command, agentGroupId] = process.argv;

if (!['enable', 'disable', 'links-on', 'links-off', 'status'].includes(command ?? '') || !agentGroupId) {
  console.error('Usage: slack-thread-context.ts enable|disable|links-on|links-off|status <agent-group-id>');
  process.exit(2);
}

await initDb(CENTRAL_DB_PATH, { role: 'tool' });
let code = 0;
try {
  if (command === 'enable') await setEnabled(agentGroupId, true);
  else if (command === 'disable') await setEnabled(agentGroupId, false);
  else if (command === 'links-on') await setFollowLinks(agentGroupId, true);
  else if (command === 'links-off') await setFollowLinks(agentGroupId, false);
  console.log(
    `${agentGroupId}: slack-thread-context ${(await isEnabled(agentGroupId)) ? 'enabled' : 'disabled'}, linked threads ${(await followsLinks(agentGroupId)) ? 'on' : 'off'}`,
  );
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(
    /no such (table|column)/i.test(message)
      ? 'The settings table is missing or out of date: restart the host once (bash setup/lib/restart.sh) so its migrations run, then try again.'
      : message,
  );
  code = 1;
} finally {
  await closeDb();
}
process.exit(code);
