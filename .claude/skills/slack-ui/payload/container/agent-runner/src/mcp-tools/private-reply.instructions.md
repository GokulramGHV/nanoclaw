## Private replies (`private_reply`)

`mcp__nanoclaw__private_reply({ user, text })` sends a message that only one person in the current Slack chat sees ("only visible to you"), in the thread when you are in one. Use it for something meant for one person: a personal status, a correction, a note the rest of the chat does not need.

- `user` is a Slack user id such as `U012ABCDEF` (a `slack:U012ABCDEF` id is accepted; the `slack:` prefix is dropped). Messages show only a display name, not an id. Ids come from `card_event` payloads (`user.id`), from `ncl slack-users lookup --email <addr>` for a person you know by email, or from earlier tool results. The person must be a member of this chat.
- `text` is Slack mrkdwn, up to 3000 characters.
- Only that person sees it. It is not saved in the channel history, cannot be edited, and disappears when they reload Slack, so do not use it for anything that must be kept: post that normally.
- The call returns at once. If Slack cannot deliver it (for example the person is not in this chat), nothing is posted publicly and a system message arrives later: `private_reply failed: <reason>`. Tell the person in the chat that you could not reach them privately, only if that is useful; do not repeat the private text publicly.
