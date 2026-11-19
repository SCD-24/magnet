# devflow

A command-line helper that answers questions about a git repository: what is in
it, where a name is used, which tests cover a file, whether a diff leaks secrets.
It reads the repo through git and never changes the working tree.

```
devflow <command> [--repo <path>] [--json] [--limit <n>] [--offset <n>] [args...]
```

The repo is `--repo`, or the nearest folder holding `.git` at or above the current
folder. `--json` prints one JSON object (`head`, `items`, `total`, `omitted`,
`fullOutput`, `data`). `--limit` and `--offset` page the list part of the output.
`--help` lists the commands.

## Commands

| Command       | What it does                                                                                                    | Example                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `doctor`      | Checks git identity, toolchains the repo needs, fetch hosts, memory and disk, and half-done git operations.     | `devflow doctor`                                                     |
| `map`         | Writes repo facts (languages, folders, manifests, CI) to `map.json` in the state folder and prints a summary.   | `devflow map`                                                        |
| `map --check` | Says whether `map.json` is still current and whether the paths in a file still exist.                           | `devflow map --check paths.txt`                                      |
| `find`        | Finds definitions and text uses of 1 to 12 names.                                                               | `devflow find helper_fn --scope src`                                 |
| `tests-for`   | Lists the tests that mention a file; `--orphans` lists tests tied to no file.                                   | `devflow tests-for src/util.py`                                      |
| `impact`      | Lists the files that use what a file defines.                                                                   | `devflow impact src/util.py`                                         |
| `outline`     | Lists the declarations in a file.                                                                               | `devflow outline src/util.py`                                        |
| `symbol`      | Shows where a symbol is declared.                                                                               | `devflow symbol widgetMake --scope src`                              |
| `git`         | Runs git after `--`; hardened (no hooks, no fsmonitor, no commit signing), no network subcommands.              | `devflow git -- status --short`                                      |
| `worktrees`   | Lists worktrees with branch, clean or dirty, merged or not; `--prune` removes the ones that are safe to remove. | `devflow worktrees --prune`                                          |
| `secrets`     | Scans the lines added in a git range; prints rule names and places, never the value.                            | `devflow secrets HEAD~1..HEAD`                                       |
| `standards`   | Checks files against limits given as JSON: `maxFileLines`, `maxFunctionLines`, `maxNesting`.                    | `devflow standards check src/app.py --rules '{"maxFileLines": 300}'` |
| `ci-lint`     | Flags CI workflow settings that cost time.                                                                      | `devflow ci-lint`                                                    |
| `test-dups`   | Finds setup blocks repeated across test files and duplicate test names.                                         | `devflow test-dups`                                                  |

`find`, `tests-for`, `impact`, `outline` and `symbol` use `rg` and `ctags` when
they are on `PATH`, and say so in the output when they fall back to plain text.

## Exit codes

| Code | Meaning                                                                                                         |
| ---- | --------------------------------------------------------------------------------------------------------------- |
| 0    | Done, nothing to report.                                                                                        |
| 1    | The command reported findings (stale map, failed git command, secrets found, limits exceeded, doctor problems). |
| 2    | Wrong usage: unknown command, bad arguments, not inside a git repository.                                       |
| 3    | A prerequisite is missing: `git` or `HOME` is not available, or a state file cannot be written.                 |

## Output budget

A command writes at most 10,000 characters to stdout. When the output is longer,
the first part is printed, followed by a line giving the number of items left out
and the path of the file holding the full output. With `--json` the same is in
`omitted` and `fullOutput`. Use `--limit` and `--offset` to page instead.

## Where files go

Everything devflow writes lives under `$HOME/.devflow/<repo-key>/`, where
`<repo-key>` is the repo folder name, a dash, and the first 8 hex characters of
the sha256 of the repo's absolute path.

- `map.json`: the stored map from `devflow map`.
- `logs/<command>.txt`: the full output of a command whose output was cut.

Nothing is written inside the repo.
