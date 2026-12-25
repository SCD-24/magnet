# Architecture decision records

Each file records one decision. Files are numbered `NNNN-short-title.md`, starting at 0001, and are never renumbered. A record may only be replaced by a newer one that says "Supersedes NNNN".

| ADR | Title | Status |
|---|---|---|
| [0001](0001-model-selection.md) | Model selection: catalogue, per-agent resolution, keys, fallback and cost | Accepted |
| [0002](0002-per-service-vault-tokens.md) | Per-service Vault tokens and policies (#819) | Accepted |
| [0003](0003-work-items.md) | Work items: shared state, transition wakes and a per-item wake budget | Accepted |
| [0004](0004-decision-records-and-compaction.md) | Decision records and thread compaction: what compaction does today, its always-`web` taint, and a proposed taint union and decision-record design | Accepted |
