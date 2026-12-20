# Testing Discipline Skills

Three skills and a set of guardrails for agents that write and maintain tests. They are written without naming a framework, runner or syntax, so an agent working in any language maps them onto what the repository already uses. The `<!-- skill: name -->` markers let the script at the end write each one to `.claude/skills/<name>/SKILL.md`.

These skills reference others from the wider engineering set: `fakes`, `test-builders`, `producible-fixtures`, `adapters-for-unowned-classes`, `composition-root`, `strategy`, `state-machines`, `value-objects`, `api-compatibility`. They work without those present, but the cross-references resolve only when the full set is installed.

## The problem

Agents write too many tests, the wrong tests, and slow tests, and the problem compounds as features change.

- **Tests written from the code, not the requirement.** The agent reads the implementation and writes one test per branch. The result encodes whatever the code does today, bugs included, and breaks on any refactor.
- **No notion of what a test is for.** Without the question "what bug would this catch", tests are treated as coverage: the getter test, the constructor test, the test that a list is returned.
- **Mocks make everything testable, so everything is tested.** A test asserting that a mock was called with certain arguments checks wiring, not behaviour. It passes when the feature is broken and fails when the code is refactored.
- **Behaviour tested at several levels.** The same rule asserted in a unit test, an integration test and an end-to-end test. Three places to change, two of them slow.
- **Assertion laundering when features change.** A test fails after a change, so the expected value is updated to match the new output. The test is now a snapshot of the code and will never fail again. Nobody asked whether the old behaviour was supposed to survive.
- **Accretion.** New behaviour gets new tests. Old tests for removed behaviour are skipped, adapted, or left contradicting the new ones. Deletion feels like losing work, so it never happens.
- **Slowness from the wrong level.** A database or application boot in a test that needed a fake, sleeps instead of a fake clock, fixtures building the whole world for one assertion.

## The approach

Three rules, each a skill below, plus mechanical checks because prose alone drifts.

1. **Selection.** A test must be able to fail for a reason someone cares about. Name the bug it catches before writing it. One test per observable behaviour. Assert outcomes, never interactions.
2. **Levels.** Each behaviour has one home, at the lowest level that can observe it. Levels are defined by what is real and what is replaced, not by folder names. End-to-end tests prove that pieces connect, never that pieces are correct.
3. **Change.** A failing test after a change is a question, not a chore. Classify it before touching it: intentionally changed, should still hold, or coupled to implementation. Never skip. List deletions with the additions.

Part of the test-count problem is a design problem. Code with a conditional in five places needs tests in five places. Validation done once in a value object is tested once. A state machine's transition table is one table test instead of a dozen guard tests. The sixth similar test is a signal to change the design, not a test to write.

### Lines for CLAUDE.md

```
- A test must name the bug it catches. Each behaviour is tested once, at the lowest level that can observe it.
- When behaviour changes, classify each failing test before touching it. Delete tests of removed behaviour; never skip, never adapt an assertion to the new output.
```

---

# The skills

<!-- skill: test-selection -->
---
name: test-selection
description: Use when deciding which tests to write for a change - "add tests for this", "what should I test", "is this tested enough", a test per method or per branch, tests that assert a mock was called, tests that break on every refactor, or a test file growing faster than the code it covers
---

# Test Selection

## Overview

A test is a cost: it runs on every change, it breaks when code moves, and it must be read by whoever changes the behaviour next. A test earns its place only if it can fail for a reason someone cares about. Before writing one, name the bug it would catch in one sentence. If you cannot, do not write it.

```
requirement --> "if X were wrong, this test fails" --> one test, named for the behaviour
code       -x-> one test per branch
```

Write tests in the language and test framework the project already uses, and in the style of the existing tests.

## When

| Candidate test | Write it? |
|---|---|
| A business rule, at its boundaries (empty, one, many, the limit, just past the limit) | Yes, one per boundary that behaves differently |
| An error path with a contract (the caller is told, and told what) | Yes |
| A fixed bug | Yes, exactly one, named for the bug |
| An invariant (money allocation sums to the total; a state table is complete) | Yes |
| A getter, a constructor that assigns, trivial delegation | No |
| The framework, the language, the standard library | No |
| That a fake or mock returns what it was told to return | No |
| A private method | No. Test the behaviour through the public surface |
| The same behaviour already tested at a lower level | No. See `test-levels` |

## The shape

1. **Start from the requirement, not the code.** Write the test name as a sentence about observable behaviour: "a suspended project cannot accept new members". Not "test_add_member_suspended".
2. **Name the bug it catches** before writing the body. Put it in the test name; if the name cannot carry it, the test is doing too much.
3. **One behaviour per test.** One action, one assertion cluster about one outcome. Several outcomes of one action may share a test if they are one fact to the reader.
4. **Assert outcomes and recorded effects**, in domain terms: the returned value, the state afterwards, the message that was sent (see `fakes`). Never that a method was called, how many times, or with which arguments.
5. **Same behaviour across values is one parameterised test** with a table of inputs and expected outputs. Never a copy with one value changed.
6. **Arrange through builders** (see `test-builders`) so the test states only the fact that makes it different.
7. **No I/O unless I/O is the thing under test**, and then as a contract test (see `test-levels`). Time, randomness and ids are injected and faked.
8. **Stop when every row of the When table that applies has a test.** More tests after that point are cost without protection.

## Limits

- The sixth similar test is a design signal, not a test to write. Scattered conditionals need scattered tests; see `strategy`, `state-machines`, `value-objects` for the designs that collapse them into one.
- Characterisation tests (recording what legacy code does today) are a deliberate, labelled exception used before a refactor, and are deleted once behaviour tests exist.
- Coverage is a floor that finds untested code. It is never a target. A line covered by a test that cannot fail is not protected.

## Test

Mutation testing on the changed files is the test of the tests: a test that kills no mutant cannot fail and is removed. Where no mutation tool exists for the language, break the code by hand once (invert the condition, return the wrong value) and confirm the test fails.

## Common mistakes

| Mistake | Do instead |
|---|---|
| One test per method, per branch | One test per observable behaviour |
| Assert the mock was called with the expected arguments | Assert the outcome or the recorded effect |
| Three tests that differ in one input value | One parameterised test |
| Test reads the implementation and encodes its current output | Write the expected value from the requirement |
| Test of a private method | Test through the public surface, or extract a module if it is a real unit |
| Coverage number used to decide when to stop | The When table decides |
| A test that passes with the feature deleted | Delete the test, or fix it so it fails |

<!-- skill: test-levels -->
---
name: test-levels
description: Use when deciding at which level a test belongs - unit, integration, contract, component or end-to-end - "should this be an integration test", a behaviour tested at two levels, a slow suite, an end-to-end test checking a business rule, a unit test that mocks everything, or when structuring the test suite and its CI stages
---

# Test Levels

## Overview

Levels are defined by what is real and what is replaced, not by the folder name or the framework. Each behaviour has one home: the lowest level that can observe it. Higher levels prove that the pieces connect, not that the pieces are correct.

```
unit        : one module, fakes for its interfaces, no I/O          -> rules, boundaries, transitions
contract    : one adapter against the real thing it adapts          -> translation, queries, schema
component   : one module wired for real inside, fakes outside       -> wiring, use-case flow
end-to-end  : the deployed system through its public entry points   -> a handful of journeys
```

Write each level with the project's existing test framework and runner. The level is a decision about doubles and boundaries, not a tool.

## When

| What changed | Where the test goes |
|---|---|
| A business rule, a validation, a state transition, a calculation | Unit |
| How an adapter talks to a database, broker or vendor: a query, a mapping, a serialisation, a transaction | Contract test of that adapter |
| A use case that orchestrates several services inside one module | Component, through the module's public surface |
| How two processes talk: an endpoint shape, an event schema, authentication | Contract test on each side, and one end-to-end journey if it is new |
| Configuration, deployment wiring, a new user journey | One end-to-end test for the journey |
| Something already tested at a lower level | Nowhere. Do not repeat it |

## The shape

1. **Unit.** The module under test is real. Every collaborator reached through an interface is a `fakes` fake. No network, no file system, no database, no clock. Runs in milliseconds, in parallel. Most tests live here.
2. **Contract.** One test suite written against an interface you own, run twice: against the fake and against the real adapter with the real dependency (a database in a container, a broker, a vendor sandbox or emulator). It proves the fake and the real thing agree, and it is the only place the real dependency's behaviour is tested. See `adapters-for-unowned-classes`.
3. **Component.** One module built by its own factory from the `composition-root`, with real internals and fakes at the module's external interfaces. Tests go through the public surface and prove the use case flows end to end inside the module. Few per module.
4. **End-to-end.** The system deployed as it will run, exercised through its public entry points (an HTTP call, a command, a browser), with real dependencies or their production-like stand-ins. One test per user journey that must not break, countable on one hand per major area. It proves the wiring across processes, not the rules.
5. **Push down.** When a test could live at two levels, choose the lower. When an end-to-end test fails on a rule, write the unit test that should have caught it and delete the rule assertion from the end-to-end test.
6. **Data at each level.** Unit: fakes and builders in memory. Contract and component: builders that create fresh state per test through the product's own write path (see `test-builders`, `producible-fixtures`). End-to-end: seeded accounts created through the product's own path, never by direct writes to the store.
7. **Isolation.** No test depends on another's state. Fresh data per test, unique keys, no shared mutable fixtures, no ordering. A flaky test is quarantined with a linked issue and an expiry, then fixed or deleted.
8. **Pipeline stages match levels.** Lower levels are faster and run first; a failure there stops the higher levels from running. How often each level runs is the project's decision and is written down in the test README, not inferred by the agent.

## Limits

- The levels are a shape, not a ratio to hit. Many unit tests, fewer contract and component tests, a handful of end-to-end tests. Count the end-to-end tests; if they are counted in dozens per area, rules have crept up.
- A unit test in which every collaborator is faked and the module does nothing but delegate tests the fakes. Delete it and test the module that holds the behaviour.
- Projects with no interfaces at the boundaries cannot write unit tests without I/O. Introduce the interface first (see `adapters-for-unowned-classes`), and test through the real dependency in the meantime, labelled as a contract test.
- Some behaviour lives only in the integration (a database constraint, a vendor's rate limit). That is contract-level and stays there.

## Test

The suite's own health: wall-clock time per level reported on every run, the slowest ten tests listed, a budget per test at each level that fails the run when exceeded, and a count of end-to-end tests that a reviewer sees when it grows.

## Common mistakes

| Mistake | Do instead |
|---|---|
| A business rule asserted in an end-to-end test | Unit test for the rule; the journey test checks only that the path works |
| The same behaviour tested at unit and integration level | One home, the lower one |
| Unit test boots the application or hits a database | Fakes at the interfaces; the database belongs in a contract test |
| Integration tests of the whole system for one adapter's query | A contract test of that adapter alone |
| Test data inserted directly into the store | Created through the product's own write path |
| Flaky end-to-end test retried until green | Quarantine with issue and expiry; fix or delete |
| Levels defined by folder names and nothing else | Define them by what is real and what is faked; put the definition in the test README |

<!-- skill: tests-when-behaviour-changes -->
---
name: tests-when-behaviour-changes
description: Use when a feature change makes existing tests fail - "fix the failing tests", "update the tests", "the tests are out of date" - when behaviour is removed, renamed or reversed, when a test is about to be skipped, or when an expected value is about to be changed to whatever the code now produces
---

# Tests When Behaviour Changes

## Overview

A failing test after a change is a question, not a chore: was the old behaviour supposed to survive? Each failing test is classified before it is touched, and the answer decides whether the test is rewritten from the new requirement, deleted, or kept while the code is fixed. Updating an expected value to match the new output without answering the question turns the test into a snapshot of the code, and it will never fail again.

```
failing test --> which is true?
   old behaviour intentionally changed  --> rewrite name and assertion from the new requirement, or delete
   behaviour should still hold          --> the code change is wrong or incomplete; fix the code
   coupled to implementation detail     --> delete, or rewrite against behaviour
```

Write the resulting tests in the project's language and framework, following `test-selection` and `test-levels`.

## When

| Change | Tests affected |
|---|---|
| A rule changes | Unit tests of the rule: rewrite from the new rule |
| A behaviour is removed | Its tests are deleted, not skipped, not inverted |
| A behaviour is added | New tests, per `test-selection`; check no existing test asserts the opposite |
| A contract with another process changes | Contract tests on both sides; see `api-compatibility` |
| An internal refactor with no behaviour change | No test changes. A test that fails here was coupled to implementation; delete or rewrite it |
| A bug is fixed | One new regression test; existing tests that passed with the bug are suspect |

## The shape

1. **Write the new requirement down first**, in a sentence, before changing code or tests. Every test decision below refers to it.
2. **Run the suite and list the failing tests.** For each one, read its name and assertion and classify it against the requirement: intentionally changed, should still hold, or implementation-coupled.
3. **Intentionally changed**: rewrite the test's name and expected values from the requirement, not from the new output. If the behaviour no longer exists, delete the test. The new name must describe the new behaviour; an old name on a new assertion is wrong.
4. **Should still hold**: do not touch the test. The code change broke something. Fix the code or narrow the change.
5. **Implementation-coupled**: delete it, or rewrite it as a behaviour test if the behaviour it half-covered has no other test.
6. **Never skip.** A skipped test asserts nothing and hides a decision. If it must wait, it has a linked issue, an expiry date, and a reason in the skip itself.
7. **Check for contradiction.** After adding tests for new behaviour, search for tests asserting the old behaviour that happened to pass (because of a fake or an unrelated path). They go too.
8. **Read the file as a specification.** After the change, the test names in the file should describe the feature as it now is. If a reader of the names would misunderstand the current behaviour, the tests are not done.
9. **Account for deletions.** The change description lists tests deleted alongside tests added, each with the reason. Deleting a test of removed behaviour is normal, expected work, and saying so makes it happen.

## Limits

- A requirement that nobody can state is the real blocker. Do not guess it from the code and then update tests to match; ask, or write down the assumption in the change description.
- Regression tests for fixed bugs survive refactors. If one fails on a refactor, the refactor reintroduced the bug or the test was coupled; find out which before touching it.
- Test data and builders change with the domain. A builder step for a removed concept is deleted with the tests that used it.

## Test

Mutation testing on the changed files after the update: a rewritten test that kills no mutant was adapted to the output rather than written from the requirement. Where no tool exists, revert the code change locally and confirm the rewritten tests fail against the old behaviour.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Change the expected value to what the code now returns | Classify first; rewrite from the requirement, with a new name |
| Skip the failing test "for now" | Rewrite, delete, or fix the code. If it must wait: issue, expiry, reason |
| Keep the old test and add a new one that asserts the opposite | Delete the old one |
| Old test name on a new assertion | Rename so the name describes the new behaviour |
| Fix tests until green, then write the change description | Write the requirement first; tests follow it |
| Tests added listed, tests deleted hidden | List both with reasons |
| Treat a test failing on a refactor as the test's fault | Decide: coupled test, or a behaviour the refactor broke |

---

## Testing guardrails outside the skills

Prose keeps the agent right most of the time. These catch the rest and give it a concrete error to fix.

**CLAUDE.md** carries the two lines in the digest above: name the bug each test catches, and classify before touching a failing test.

**Continuous integration**

- Mutation testing on changed files. A tool exists for most languages (Stryker, mutmut, pitest, cargo-mutants, go-mutesting, infection). Report mutants that survive and tests that kill nothing. Run it on the diff so it stays within minutes.
- A time budget per test at each level, failing the run when exceeded, and the ten slowest tests posted on every pull request.
- Diff coverage on changed lines with a one-line reason required for uncovered lines. Never a percentage target, and never a total coverage number shown to the agent.
- A count of end-to-end tests and of skipped tests posted on the pull request, so growth is visible.

**Lint rules for test files**, in whatever linter the project has: no sleeping; no skip without an issue link and a date; no test without an assertion; no doubles for the project's own modules, only for boundary interfaces; a maximum number of doubles per test.

**A test-review subagent** that runs after the authoring pass with one job: for each test added or changed, name the bug it catches, and propose deletions. Reviewing for what to remove is a different pass from reviewing for what is missing, and the authoring pass only does the second.

**Pull request template** with two fields: behaviours changed, and tests deleted with reasons. An empty "tests deleted" on a change that removes behaviour is a review finding.

---

# Appendix: splitting this document into skill files

Run from the directory holding this file. It writes each skill to `.claude/skills/<name>/SKILL.md`, from its frontmatter to the line before the next `---` separator or part heading.

```bash
awk '
  /^<!-- skill: / {
    match($0, /skill: [a-z-]+/); name = substr($0, RSTART + 7, RLENGTH - 7)
    dir = ".claude/skills/" name; system("mkdir -p " dir); out = dir "/SKILL.md"
    state = 1; next                      # 1: expecting frontmatter open
  }
  state == 1 && /^---$/ { state = 2; print > out; next }   # frontmatter opened
  state == 2 && /^---$/ { state = 3; print > out; next }   # frontmatter closed
  state == 3 && (/^---$/ || /^# (Part|Appendix)/) { state = 0; next }  # end of skill
  state >= 2 { print > out }
' testing-skills.md
```
