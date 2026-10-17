# Agent notifications fixtures

There are 9 JSON fixtures in this directory, for GET and PUT /v1/agents/{id}/notifications.

| File                      | Schema                         | HTTP status                                        | Meaning                                                                     |
| ------------------------- | ------------------------------ | -------------------------------------------------- | --------------------------------------------------------------------------- |
| `get.200.json`            | `AgentNotifications`           | 200                                                | Stored settings at version 3.                                               |
| `get.200-defaults.json`   | `AgentNotifications`           | 200                                                | Nothing stored yet: defaults (UTC, 900 s batch, no quiet hours), version 0. |
| `put.request.json`        | `SetAgentNotificationsRequest` | request body for PUT /v1/agents/{id}/notifications | Save at expected version 2.                                                 |
| `put.200.json`            | `AgentNotifications`           | 200                                                | Settings saved; now at version 3.                                           |
| `put.400-half-quiet.json` | `InvalidNotificationsBody`     | 400                                                | Only one of quiet_start_min and quiet_end_min was set.                      |
| `put.400-timezone.json`   | `InvalidNotificationsBody`     | 400                                                | Timezone is not a valid IANA name.                                          |
| `put.404.json`            | `ErrorBody`                    | 404                                                | Agent not found (or not owned by the caller).                               |
| `put.409.json`            | `StaleNotificationsBody`       | 409                                                | Stale expected version; carries the current settings.                       |
| `put.503.json`            | `ErrorBody`                    | 503                                                | Registry is unavailable.                                                    |

The 400 bodies are `{code, message, fields}`; `fields` maps a request field to its error messages.
