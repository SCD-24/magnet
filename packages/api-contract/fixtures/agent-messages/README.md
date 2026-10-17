# Agent message fixtures

There are 3 JSON fixtures in this directory, for `agent_message` items in GET /v1/threads/{id}/events and on /v1/stream.

| File                        | Schema                    | Meaning                                                                          |
| --------------------------- | ------------------------- | -------------------------------------------------------------------------------- |
| `history-item.json`         | `AgentMessageItem`        | One agent message as a history page returns it.                                  |
| `history-item-hostile.json` | `AgentMessageItem`        | Text full of markup and script; clients must render it literally as plain text.  |
| `stream-frame.json`         | `AgentMessageStreamFrame` | The `{ type: 'event', event }` frame the stream sends for the same kind of item. |

`id` is the agent.message event id, so it orders and pages with the other thread events. `text` is LLM-written and untrusted.
