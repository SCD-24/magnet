# Model selection fixtures

There are 18 JSON fixtures in this directory. Task class enum names are `COORDINATOR` and `TRIAGE`.

| File                                     | Schema                    | HTTP status                                | Meaning                                                                                                     |
| ---------------------------------------- | ------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `list-models.ok.json`                    | `ListModelsResponse`      | 200                                        | Two models: one default for coordinator and triage (with context_length and pricing), one with no defaults. |
| `list-models.empty.json`                 | `ListModelsResponse`      | 200                                        | No models available.                                                                                        |
| `list-models.503.json`                   | `ErrorBody`               | 503                                        | Model gateway is unavailable.                                                                               |
| `set-model.request.json`                 | `SetAgentModelRequest`    | request body for PUT /v1/agents/{id}/model | Pin a model at expected version 3.                                                                          |
| `set-model.request-acknowledged.json`    | `SetAgentModelRequest`    | request body for PUT /v1/agents/{id}/model | Pin a model with `acknowledge: true` at expected version 3.                                                 |
| `unpin.request.json`                     | `SetAgentModelRequest`    | request body for PUT /v1/agents/{id}/model | Unpin with empty provider and model at version 4.                                                           |
| `unpin.200.json`                         | `Agent`                   | 200                                        | Unpin succeeded; model_provider and model_id are null; version bumped to 5.                                 |
| `set-model.200.json`                     | `Agent`                   | 200                                        | Model saved; agent at version 4.                                                                            |
| `set-model.200-noop.json`                | `Agent`                   | 200                                        | Model already selected; version stays 4.                                                                    |
| `set-model.400-half-set.json`            | `ErrorBody`               | 400                                        | Only one of provider and model was set.                                                                     |
| `set-model.400-unknown-provider.json`    | `ErrorBody`               | 400                                        | Provider is unknown.                                                                                        |
| `set-model.400-model-not-available.json` | `ErrorBody`               | 400                                        | Model is not available for the user's connected providers (code `model_not_available`).                     |
| `set-model.403.json`                     | `ErrorBody`               | 403                                        | Caller not allowed by the registry (code `forbidden`).                                                      |
| `set-model.404.json`                     | `ErrorBody`               | 404                                        | Agent not found.                                                                                            |
| `set-model.409.json`                     | `StaleModelSelectionBody` | 409                                        | Stale expected version; carries the current agent.                                                          |
| `set-model.422-eval-required.json`       | `SetModelEvalGateBody`    | 422                                        | Eval required before the save.                                                                              |
| `set-model.422-eval-failed.json`         | `SetModelEvalGateBody`    | 422                                        | Eval failed for the definition.                                                                             |
| `set-model.502-read-failed.json`         | `AgentReadFailedBody`     | 502                                        | Save committed but the agent could not be read back; refetch it with GET /v1/agents/{id}.                   |

The 422 bodies are `{code, message}` with an eval code, carry no agent body and the save is rolled back: nothing is persisted and the agent stays at its prior version.
