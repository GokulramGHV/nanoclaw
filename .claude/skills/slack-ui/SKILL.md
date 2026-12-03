---
name: slack-ui
description: Add interactive Slack cards and questions to NanoClaw agents. An agent posts a card from an OpenUI Lang template in its group's plugin folder (buttons, checkboxes, selects, text inputs, forms that open a modal), the template says who may press each control, a button press locks the card, and presses come back as card_event messages. The agent can also ask one to four multiple-choice questions on a card with the ask tool and wait for the answer. Use when an agent needs buttons, inputs, forms or questions in Slack with fixed layout and press rules. Requires /add-slack.
---

# Slack UI cards

This skill adds four tools for agents, `post_card`, `update_card`, `private_reply` and `ask`, and the host code behind them. Cards are drawn and tracked by the `slack-ui-kit` package.

**`post_card`**

- The agent calls `post_card({ template, data })`. The host loads `cards/<template>.json` and its OpenUI Lang source from one of the agent group's plugin folders, passes `data` in as the card's starting state, and posts the card into the current Slack chat or thread.
- Cards can hold buttons, checkboxes, selects, text inputs and forms. A form shows as a button; pressing it opens a modal within Slack's 3 second limit.
- In an `agent-shared` session the card goes to the session's routed chat.
- The person the agent is answering becomes the card's owner.
- The template decides who may press each control: the owner, anyone, a list of users, or members of one Slack user group. A control with no rule is owner-only. The agent cannot change the rules.
- A button press locks the card when an allowed person presses it. The card is redrawn without its controls and shows who submitted it and when.
- Presses come back to the agent as `card_event` messages.
- `post_card({ template, data, replaces })` posts an updated version of an earlier card of the same session. The new card keeps the old card's owner; once it has posted, the old card is closed with the note "Replaced by a newer version.". Pass the id of the most recent version. A `replaces` id that is unknown, from another session, an ask, another template, or an already locked card is ignored (warning logged) and the card posts normally with the usual owner. The old card is closed with its own instance's token, and a redelivered post finishes a close that was missed. A failure to close the old card is logged and never fails the post.

**`update_card`**

- The agent calls `update_card({ cardId, data })` to redraw a card its agent group posted earlier, in place (the same Slack message). The card keeps its template, owner and press rules. Use it for a card whose content changes over time, such as a status card, or a report a scheduled task refreshes.
- The agent sends the full `data` each time. The host looks the template up again (so a template edit is picked up) and validates `data` the same way as `post_card`. Fields the template declares in `data` are replaced by what was sent, and a missing optional field falls back to the source's default. State the source owns (such as a `$choice` variable a control sets) is kept.
- The card's press rules are replaced by the template's current ones; the owner stays. If a click is still being saved the update waits about a second, then fails with a "busy" notice.
- A locked or closed card stays locked and keeps its locked look and footer; no live control comes back.
- Any session of the same agent group can update the card, not only the one that posted it. A card of another group, or an `ask` card, cannot be updated.
- The update uses the card's own Slack instance token. A failure arrives as a system message `update_card failed (card <cardId>, template "<name>"): <reason>` (the parts that are known; the same two facts are `cardId` and `cardTemplate` fields on the message).

**`private_reply`**

- The agent calls `private_reply({ user, text })` to send a message that only one Slack user in the current chat sees (Slack `chat.postEphemeral`, "only visible to you"). `user` is a Slack user id; `text` is Slack mrkdwn, up to 3000 characters. In a thread the reply goes to the thread.
- The host does not keep its own member list. It lets Slack refuse a user who is not in the chat (`user_not_in_channel`); an ephemeral message is visible to its target alone, so a wrong id exposes nothing. Any failure arrives later as a system message `private_reply failed: <reason>` and nothing is posted publicly.
- It posts only into the session's own chat (for a scheduled task's run, the chat the task came from). In an `agent-shared` session that chat is the one the session is routed to, which may not be the chat the agent is answering, so the person may not be a member there and Slack will refuse.
- A `slack:U...` id is accepted and the `slack:` prefix is dropped. Slack does not keep ephemeral messages: they are gone when the person reloads, and they cannot be edited.

**`ask`**

- The agent calls `ask({ questions, who?, timeout? })`. One card carries up to 4 questions. Each question has 2 to 10 options, each with an optional short description, and can allow several choices (`multiSelect`) or a typed answer (`allowOther`).
- By default only the person the agent is answering may answer. `who.users` adds other users to that person. `who.group` replaces the person: only members of that Slack user group may answer, and the asker only if a member.
- One Send button locks the card. It is refused with a private note until every question has an answer.
- A Cancel button next to Send closes the card without an answer, even when nothing is picked. Anyone who may answer may cancel. The card shows "Cancelled by <name>." and the agent is told the question was cancelled.
- If someone sends the agent a message in the card's thread while the call waits, the call returns at once, the card closes with "Answered in the thread.", and the agent reads that message next. Messages in other threads, and messages not addressed to the agent, do not end the wait.
- The tool waits up to `timeout` seconds (30 to 300, default 300) and returns the answer as text. If nobody answers in time, the card stays open and a late answer arrives as a normal `ask_answer` message that wakes the agent.
- In a Slack chat `ask` replaces `ask_user_question`, which is hidden there. Other channels keep `ask_user_question` and do not see `ask`.

**`ncl slack-users lookup`** takes `--email <addr>` (the Slack user id of an active person) or `--id <U...>` (who a Slack user id is: `id`, `name`, `real_name`, `is_bot`, `is_app_user`, `deleted`; `is_bot` is true for bots and app users). Give exactly one. `--id` calls `users.info`, which needs the `users:read` scope.

The host stores each card in a `ui_kit_cards` table in the central database.

## Prerequisites

- Slack must be installed with `/add-slack` first. This skill uses its Slack client.
- NanoClaw's click and form-submit handler seams must be present in `src/channels/question-render-registry.ts`.
- The agent-runner needs the message-claim and tool-hiding seams (`container/agent-runner/src/message-claims.ts`, and `hideTool` in `container/agent-runner/src/mcp-tools/server.ts`). `ask` uses both.
- NanoClaw's CLI registry must export `allowAtGroupScope` (`src/cli/registry.ts`). The `ncl slack-users` command uses it.
- The Slack app needs the `chat:write` scope (it also covers `private_reply`), and `users:read` for `ncl slack-users lookup --id`, and `usergroups:read` for `ncl slack-users group`. It needs `usergroups:read` only if a template or an `ask` call uses a user-group rule.

Check the code prerequisites. Each line must succeed; if one fails, stop and install what it names:

```nc:run effect:check
test -f src/channels/slack-lib.ts || { echo "slack-ui needs Slack: run /add-slack first" >&2; exit 1; }
grep -q "export function registerQuestionActionHandler" src/channels/question-render-registry.ts || { echo "slack-ui needs registerQuestionActionHandler in src/channels/question-render-registry.ts" >&2; exit 1; }
grep -q "export function registerModalSubmitHandler" src/channels/question-render-registry.ts || { echo "slack-ui needs the form-submit seam (registerModalSubmitHandler) in src/channels/question-render-registry.ts" >&2; exit 1; }
test -f container/agent-runner/src/message-claims.ts || { echo "slack-ui needs the message-claim seam: container/agent-runner/src/message-claims.ts" >&2; exit 1; }
grep -q "export function hideTool" container/agent-runner/src/mcp-tools/server.ts || { echo "slack-ui needs hideTool in container/agent-runner/src/mcp-tools/server.ts" >&2; exit 1; }
grep -q "export function allowAtGroupScope" src/cli/registry.ts || { echo "slack-ui needs allowAtGroupScope in src/cli/registry.ts" >&2; exit 1; }
```

## Install

### Install the dependencies

The host module needs `slack-ui-kit` and `zod`. Pin `zod` to an exact version:

```nc:dep
zod@4.6.7
```

`slack-ui-kit` is not on npm. It installs from a GitHub release tag, pinned to that tag:

```nc:run effect:external
pnpm add github:GokulramGHV/slack-ui-kit#v0.1.10
```

The kit depends on `@openuidev/lang-core`, whose install script is telemetry. pnpm skips it, and it stays skipped: never add `@openuidev/lang-core` to `onlyBuiltDependencies` in `pnpm-workspace.yaml`. The module also sets `OPENUI_TELEMETRY_DISABLED=1` before the kit loads.

### Copy the files

Copy the host module, the container tools and their tests from this skill's `payload/` folder to the same paths in the project:

```nc:copy
payload/src/modules/slack-ui/ask.test.ts -> src/modules/slack-ui/ask.test.ts
payload/src/modules/slack-ui/ask.ts -> src/modules/slack-ui/ask.ts
payload/src/modules/slack-ui/clicks.test.ts -> src/modules/slack-ui/clicks.test.ts
payload/src/modules/slack-ui/clicks.ts -> src/modules/slack-ui/clicks.ts
payload/src/modules/slack-ui/db/kit-cards.test.ts -> src/modules/slack-ui/db/kit-cards.test.ts
payload/src/modules/slack-ui/db/kit-cards.ts -> src/modules/slack-ui/db/kit-cards.ts
payload/src/modules/slack-ui/db/migrations.ts -> src/modules/slack-ui/db/migrations.ts
payload/src/modules/slack-ui/event-ids.test.ts -> src/modules/slack-ui/event-ids.test.ts
payload/src/modules/slack-ui/events.test.ts -> src/modules/slack-ui/events.test.ts
payload/src/modules/slack-ui/events.ts -> src/modules/slack-ui/events.ts
payload/src/modules/slack-ui/forms.test.ts -> src/modules/slack-ui/forms.test.ts
payload/src/modules/slack-ui/forms.ts -> src/modules/slack-ui/forms.ts
payload/src/modules/slack-ui/index.ts -> src/modules/slack-ui/index.ts
payload/src/modules/slack-ui/kit.ts -> src/modules/slack-ui/kit.ts
payload/src/modules/slack-ui/notify.test.ts -> src/modules/slack-ui/notify.test.ts
payload/src/modules/slack-ui/notice.ts -> src/modules/slack-ui/notice.ts
payload/src/modules/slack-ui/notify.ts -> src/modules/slack-ui/notify.ts
payload/src/modules/slack-ui/post-card.test.ts -> src/modules/slack-ui/post-card.test.ts
payload/src/modules/slack-ui/private-reply.test.ts -> src/modules/slack-ui/private-reply.test.ts
payload/src/modules/slack-ui/private-reply.ts -> src/modules/slack-ui/private-reply.ts
payload/src/modules/slack-ui/post-card.ts -> src/modules/slack-ui/post-card.ts
payload/src/modules/slack-ui/update-card.test.ts -> src/modules/slack-ui/update-card.test.ts
payload/src/modules/slack-ui/update-card.ts -> src/modules/slack-ui/update-card.ts
payload/src/modules/slack-ui/registration.test.ts -> src/modules/slack-ui/registration.test.ts
payload/src/modules/slack-ui/slack-client.test.ts -> src/modules/slack-ui/slack-client.test.ts
payload/src/modules/slack-ui/slack-users.test.ts -> src/modules/slack-ui/slack-users.test.ts
payload/src/modules/slack-ui/slack-users.ts -> src/modules/slack-ui/slack-users.ts
payload/src/modules/slack-ui/slack-client.ts -> src/modules/slack-ui/slack-client.ts
payload/src/modules/slack-ui/telemetry.ts -> src/modules/slack-ui/telemetry.ts
payload/src/modules/slack-ui/template.test.ts -> src/modules/slack-ui/template.test.ts
payload/src/modules/slack-ui/template.ts -> src/modules/slack-ui/template.ts
payload/container/agent-runner/src/mcp-tools/ask-registration.test.ts -> container/agent-runner/src/mcp-tools/ask-registration.test.ts
payload/container/agent-runner/src/mcp-tools/ask.instructions.md -> container/agent-runner/src/mcp-tools/ask.instructions.md
payload/container/agent-runner/src/mcp-tools/ask.test.ts -> container/agent-runner/src/mcp-tools/ask.test.ts
payload/container/agent-runner/src/mcp-tools/ask.ts -> container/agent-runner/src/mcp-tools/ask.ts
payload/container/agent-runner/src/mcp-tools/post-card-registration.test.ts -> container/agent-runner/src/mcp-tools/post-card-registration.test.ts
payload/container/agent-runner/src/mcp-tools/post-card.instructions.md -> container/agent-runner/src/mcp-tools/post-card.instructions.md
payload/container/agent-runner/src/mcp-tools/post-card.test.ts -> container/agent-runner/src/mcp-tools/post-card.test.ts
payload/container/agent-runner/src/mcp-tools/post-card.ts -> container/agent-runner/src/mcp-tools/post-card.ts
payload/container/agent-runner/src/mcp-tools/private-reply-registration.test.ts -> container/agent-runner/src/mcp-tools/private-reply-registration.test.ts
payload/container/agent-runner/src/mcp-tools/private-reply.instructions.md -> container/agent-runner/src/mcp-tools/private-reply.instructions.md
payload/container/agent-runner/src/mcp-tools/private-reply.test.ts -> container/agent-runner/src/mcp-tools/private-reply.test.ts
payload/container/agent-runner/src/mcp-tools/private-reply.ts -> container/agent-runner/src/mcp-tools/private-reply.ts
payload/container/agent-runner/src/mcp-tools/update-card-registration.test.ts -> container/agent-runner/src/mcp-tools/update-card-registration.test.ts
payload/container/agent-runner/src/mcp-tools/update-card.instructions.md -> container/agent-runner/src/mcp-tools/update-card.instructions.md
payload/container/agent-runner/src/mcp-tools/update-card.test.ts -> container/agent-runner/src/mcp-tools/update-card.test.ts
payload/container/agent-runner/src/mcp-tools/update-card.ts -> container/agent-runner/src/mcp-tools/update-card.ts
```

### Register the host module

Add this line at the end of `src/modules/index.ts`. Importing the module creates the `ui_kit_cards` table, registers the click, form-submit and card-event handlers, and registers the `post_card`, `update_card`, `private_reply` and `ask` delivery actions:

```nc:append to:src/modules/index.ts
import './slack-ui/index.js';
```

### Register the agent tools

Add these lines at the end of `container/agent-runner/src/mcp-tools/index.ts`. Imports run before the file's own code, so all four tools are registered before the MCP server starts:

```nc:append to:container/agent-runner/src/mcp-tools/index.ts
import './post-card.js';
import './update-card.js';
import './private-reply.js';
import './ask.js';
```

### Remove the earlier step-1 files

An install made from the earlier step-1 version of this skill has files this version no longer ships. Left in place they are dead code and may fail the build or the tests. This deletes them if they are there; on a fresh install it does nothing:

```nc:run effect:refresh
rm -f src/modules/slack-ui/render.ts src/modules/slack-ui/rules.ts src/modules/slack-ui/db/ui-cards.ts src/modules/slack-ui/render.test.ts src/modules/slack-ui/rules.test.ts src/modules/slack-ui/db/ui-cards.test.ts
```

The container tool source is mounted into agent containers, so no image rebuild is needed. Restart the host so it loads the module: `bash setup/lib/restart.sh`.

## Validate

Build the host:

```nc:run effect:build
pnpm run build
```

Run the host tests and the container tests:

```nc:run effect:test
pnpm exec vitest run src/modules/slack-ui
cd container/agent-runner && bun test src/mcp-tools/post-card.test.ts src/mcp-tools/post-card-registration.test.ts src/mcp-tools/update-card.test.ts src/mcp-tools/update-card-registration.test.ts src/mcp-tools/private-reply.test.ts src/mcp-tools/private-reply-registration.test.ts src/mcp-tools/ask.test.ts src/mcp-tools/ask-registration.test.ts
```

`registration.test.ts` imports the real modules barrel and fails if the `post_card`, `update_card`, `private_reply` or `ask` action is not registered. `post-card-registration.test.ts`, `update-card-registration.test.ts`, `private-reply-registration.test.ts` and `ask-registration.test.ts` fail if the MCP tools barrel does not import the tool.

## Writing a card template

A template is two files in one of the agent group's plugin folders, at `groups/<folder>/plugins/<plugin>/cards/`:

- `<name>.json` describes the data, the press rules and which source to use.
- `<name>.oui` holds the card layout in OpenUI Lang. Its name is the JSON file's `openui` value: a plain file name ending in `.oui`, with no folders.

`<name>` uses lowercase letters, digits and dashes, starts with a letter or digit, and is at most 64 characters. The same name must not appear in two plugins of one group. A template file or source that is a symlink is refused.

`cards/demo-request.json`:

```json
{
  "version": 2,
  "data": {
    "title": { "type": "string", "required": true, "maxLength": 150 },
    "items": {
      "type": "array",
      "maxItems": 10,
      "items": {
        "name": { "type": "string", "required": true, "maxLength": 60 }
      }
    }
  },
  "access": { "byId": { "pick": "owner", "create": "owner" } },
  "openui": "demo-request.oui"
}
```

`cards/demo-request.oui`:

```
root = Root([intro, acts])
$title = ""
$items = []
$pick = []
$choice = ""
intro = Section("*" + $title + "*\nTick what you want, then press Create.")
acts = Actions([pick, create])
pick = Checkboxes("pick", $pick, @Each($items, "it", Option(it.name, it.name)))
create = Button("Create", Action([@Set($choice, "create")]), "primary")
```

Two ready-made examples, one with a user-group rule, are in this skill's `examples/cards/` folder.

### The JSON file

- `version` must be `2`.
- `data` declares every field the agent may send. Types are `string` (with `maxLength`, default 3000), `number`, `boolean` and `array` (with `maxItems`, default 50, and either `items`, an object schema of the same kind, or `"of": "string"` / `"of": "number"` for a plain list such as `["adhoc", "backlog"]`; with `of: "string"`, `maxLength` caps each item, default 3000). A plain string list becomes the state variable of the same name, so `$labels = []` prefills `MultiSelect("labels", $labels, ...)` as `initial_options`. Strings in lists are entity-escaped like all other data. Unknown fields are rejected.
- `access` holds the press rules, see below.
- `openui` names the `.oui` file beside the JSON file.

### The OpenUI Lang file

- Each line is a statement: `name = Component(...)`. `root = Root([...])` is the card. The kit's README (`node_modules/slack-ui-kit/README.md`) lists the components: Section, Actions, Button, Checkboxes, Radio, Select, TextBox, Form, Table, Card, Plan and more.
- A `$name = <default>` statement declares a state variable. Inputs bind to variables, and a button's `Action([@Set($choice, "create")])` changes them.
- **Data arrives as the starting state.** Each `data` field becomes the variable of the same name, with `$` in front (`title` becomes `$title`). Every string value has `&`, `<` and `>` entity-escaped, so data cannot add Slack markup, and data never becomes part of the source.
- **A default cannot depend on data.** Defaults are evaluated before the data is applied, so `$pick = @Each($items, ...)` yields an empty list, not one entry per item. Declare simple defaults (`""`, `[]`, `false`) and let the person fill them in.
- A control's id is the name of the statement that defines it (`create` for `create = Button(...)`, `pick` for `pick = Checkboxes(...)`). That id is what `access.byId` and the `card_event` `control` field use.

### Who may press

`access` keys, all optional:

- `default`, `buttons`, `inputs`, `feedback`, `forms`: a rule for that kind of control. `default` covers anything with no other rule, and is `"owner"` when missing. `feedback` defaults to `"anyone"`.
- `byId`: a rule for one control, keyed by its statement name, for example `{ "ack": { "group": "S0EXAMPLE" } }`. A key that matches no statement does nothing.
- `lock`: `"buttons"` (default), `"never"` or `{ "ids": ["create"] }`.

A rule is `"owner"`, `"anyone"`, `{ "group": "<Slack user group id>" }`, `{ "users": ["U0EXAMPLE", "U0EXAMPLE2"] }`, `{ "stateUser": "<data field>" }` or `{ "stateUsers": "<data field>" }`. `stateUser` lets only the Slack user whose id the agent put in that data field act, for a card meant for one person who is known only when it is posted. The field must be a `string` in `data`, and `post_card` and `update_card` refuse a value that is not a Slack user id. Never bind that field to an input on the card. A refused press gets a private note, no event and no lock. A refused input change also puts the control back on the clicker's screen. `stateUsers` is the same for a list of people: the field must be `{ "type": "array", "of": "string" }` in `data`, holding at most 100 Slack user ids, and anyone in it may act. An empty list lets nobody act.

A group rule looks members up with `usergroups.users.list` (cached for 60 seconds). If the lookup fails or takes more than 1.5 seconds, the press is denied.

### Locking

With the default `lock: "buttons"`, any action button locks the card for everyone when an allowed person presses it. A button that opens a form, a link button and feedback never lock. A form submit locks. Use `lock: "never"` for a card meant for repeated presses, or `lock: { "ids": [...] }` to lock only on the named controls. One press locks the whole card, including every row of a table or carousel.

### Forms

A `Form(...)` goes at the top level of `root`, not inside `Actions`. It renders as one button. Pressing it opens a modal with the form's fields; submitting sets each field's variable, runs the form's optional action, and locks the card.

```
root = Root([intro, report])
$note = ""
$level = ""
intro = Section("Something to report?")
report = Form("Report", "Send", [TextInput("Note", $note), Select("Level", $level, [Option("low", "Low"), Option("high", "High")])])
```

Only people the `forms` rule allows (default: the owner) can open and submit it. Field errors, such as an invalid email in an `EmailInput`, show in the modal and the form stays open. Nothing is saved or locked until the submit is accepted. The modal opens before anything else runs, so it opens within Slack's 3 seconds.

### Slack limits that still apply

Slack rejects a card when one of these is too long:

- option text: 75 characters
- option description: 75 characters (the kit clips it)
- option value: 150 characters
- button text: 75 characters
- header text: 150 characters
- section text: 3000 characters

Set `maxLength` on every `data` field that feeds one of these. Without it, a long value makes the post fail.

### What the agent receives

A press on a button, feedback, or a form submit sends a message like `<webhook source="slack-ui" event="card_event">` with this payload:

- `cardId`: the card's id.
- `template`: the template name.
- `control`: the control's id (its statement name).
- `value`: the pressed control's value. For a form submit it is an object of the submitted values, keyed by variable name without `$`.
- `labels`: present when the press carried chosen options. The shown text of the option(s) chosen in the pressed control or the submitted form fields, under the same names as `value` (a string for a select or radio, a list for checkboxes and multi-selects). Text, date and other fields have none.
- `stateLabels`: the shown text for choices held in `state` (radios, checkboxes and selects set earlier on the card), under the same names as `state`. Values that match no option are left out.
- `user`: `{ id, name }` of the person who pressed.
- `state`: the card's current state after the press, with keys without `$` (`pick`, `choice`). A submit event holds the final ticks and inputs.
- `locked`: `true` when this press locked the card.

When telling a person what they chose, use `labels` and `stateLabels` rather than the raw values.

Ticking a checkbox or typing in a box does not send an event on its own; the state arrives with the next button press.

An `ask` card sends no `card_event`. Its answer is an `ask_answer` message, with this payload:

- `questionId`: the id of the question.
- `user`: `{ id, name }` of the person who answered.
- `answers`: one entry per question, in order: `{ question, selected, other }`, where `selected` is a list of option labels and `other` is the typed text (when `allowOther` was set).
- `failed`: instead of the above, a short reason when the card could not be posted.
- `cancelled: true`: instead of `answers`, when `user` pressed Cancel.

While the agent's `ask` call waits, it receives the same answer as the tool result and no message is sent. After the call timed out, the answer arrives as the message. A `failed` message that arrives after a timeout means the card was never shown.

### Old templates

A template with `version: 1`, or no version, is the old JSON block format. `post_card` refuses it with "uses the old JSON block format; rewrite it in OpenUI Lang". To port one:

1. Set `"version": 2` and drop `text`, `blocks` and `controls`. Keep `data` as it is.
2. Write the layout in an `.oui` file and name it in `openui`. A `section` block becomes `Section(...)`, a `{{path}}` placeholder becomes a `$variable` that the data fills, a `$each` becomes `@Each(...)`, a checkboxes element becomes `Checkboxes(...)`, and a button becomes `Button(label, Action([@Set($var, value)]))`.
3. Move each control's `who` rule into `access.byId`, keyed by the control's statement name. Every action button locks the card by default and sends an event; there is no per-control `submit` or `notify` setting.

`examples/cards/` holds the two demo templates written this way.

## Looking up a Slack user by email or id

`ncl slack-users lookup --email <addr>` turns a work email into a Slack user id, so an agent can mention a person or name them on a card. The host makes the call with the bot token of the Slack app the agent's chat runs on; the agent never sees a token. It returns `{ id, name, real_name }` for an active person and nothing else (no email, profile, phone or title). A missing, deactivated, bot or app user answers "no active Slack user with that email". In an `agent-shared` session the app is the one of the chat the session was created for, which may not be the chat it is answering.

`ncl slack-users lookup --id <U...>` goes the other way: it says who a Slack user id is (for example the sender of a message, or whether an id is a bot). It calls `users.info` and returns `{ id, name, real_name, is_bot, is_app_user, deleted }` and nothing else. `is_bot` is true for bots and app users; `is_app_user` is true for app users only; `deleted` is true for a deactivated person. A bad id (not `U` or `W` followed by capitals and digits) is refused before any Slack call, and so is giving both or neither of `--email` and `--id`.

`ncl slack-users group --handle <handle>` resolves a Slack user group handle (without the `@`) to `{ id, handle, name, members }`, where `members` is a list of user ids. It finds the group with `usergroups.list` (disabled groups are skipped), then lists its members with `usergroups.users.list`. An unknown handle answers "no Slack user group with that handle"; a bad handle is refused before any Slack call. It needs the `usergroups:read` scope.

- The Slack app needs the `users:read` and `users:read.email` scopes. Without the one a lookup uses, the command says so. `group` needs `usergroups:read`.
- It is read only, needs no approval, and is allowed at `cli_scope=group`. It works only from a Slack chat. From the host, pass `--instance <name>` (for example `slack`).

## Troubleshooting

**Group presses are always refused.** The host looks up group members with `usergroups.users.list`. If the app lacks the `usergroups:read` scope, Slack answers `missing_scope`, the host logs `Slack user group lookup failed`, and every press on a group-restricted control is denied. Add the scope, reinstall the app to the workspace, and press again.

**A press answers "This card is no longer active."** The card is not in the `ui_kit_cards` table, or it was posted by another Slack app instance. Cards posted before the skill was installed, and cards from an older version of it, answer this way. Ask the agent to post a new card.

**A press answers "This was already submitted."** A button has locked the card. This is expected.

**A press answers "Please answer every question first."** An `ask` card needs an answer to every question before Send works.

**The card does not post.** The agent receives a system message `post_card failed (template "<name>"): <reason>` (`post_card failed: <reason>` when the template is unknown; `cardTemplate` is also a field on the message). Common reasons:

- The chat is not a Slack chat. Cards can only be posted into a messaging group whose channel type is Slack.
- The template is missing. The `.json` and `.oui` files must be at `groups/<folder>/plugins/<plugin>/cards/` for the agent group that posts it.
- The template uses the old JSON block format, or is invalid, or the data does not match its `data` schema. The message lists the problems.
- The layout could not be rendered. The message gives the first line of the error.
- Slack is not configured for the chat's app instance, or the app lacks `chat:write`.
- Slack refused the card. A filled value too long for Slack is the usual cause (see the limits above).

**An `ask` call returns an error at once.** The reason names the problem: no one to answer (the chat has no known sender, so pass `who`), not a Slack chat, Slack not configured, or Slack refused the card.

**Presses do nothing at all.** Only one process may hold a Slack app's Socket Mode connection. If another host or a test script uses the same app token, Slack sends the press to that process instead. Stop the other process, or give it its own app.

**An answer to `ask` seems to be missing after a `/clear` or `/compact`.** The agent-runner hides an answer from the agent while an `ask` call waits for it. That claim expires after 330 seconds, after which the answer arrives as a normal message.
