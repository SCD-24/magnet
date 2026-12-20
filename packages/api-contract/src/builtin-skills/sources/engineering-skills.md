# Engineering Pattern Skills

A set of skills for Claude Code and similar agents covering object composition, testing, data patterns and architecture. Four existing skills are revised here, fifteen are new. Each skill is a self-contained `SKILL.md`. The `<!-- skill: name -->` marker before each one lets the split script at the end of this document write them into `.claude/skills/<name>/SKILL.md`.

## How these fit into an agentic development context

**Keep them as skills.** A skill is loaded only when its description matches the task, so it costs nothing on the turns that do not need it. Everything here is a procedure with a "when" and a "shape", which is exactly what skills are for. The description is the routing table: the agent sees every skill's name and description on every turn, and loads the body only on a match. Spend effort on the descriptions. Trigger phrases in the user's words ("cache this", "rename a column") route far better than category names.

**Do not put the bodies in CLAUDE.md.** CLAUDE.md is loaded on every turn. It should hold a ten-line digest of the house rules that apply to every change, and point at the skills for the rest:

```
## Design rules
- Services depend on interfaces they own. Vendor classes are wrapped (adapters-for-unowned-classes).
- Objects are built in one composition root. Nothing constructs its own collaborators.
- Cross-cutting concerns are decorators, one per concern.
- Tests use fakes of our interfaces, not mocks of vendor types. Contract tests keep fakes honest.
- Every outbound call has a timeout. Retries only on idempotent operations.
- Schema changes follow expand and contract. No rename in place.
- Status fields are state machines with an explicit transition table.
```

**Use path-scoped rules for location-specific reminders.** A rule file scoped to `tests/**` can remind the agent that builders live in `tests/support` and name the entry points. A rule scoped to `migrations/**` can state the expand-contract steps in two lines. These are cheaper than a skill when the trigger is "you are editing a file here".

**Enforce structure with tooling, not prose.** Module dependency direction belongs in an import linter (import-linter, dependency-cruiser, ArchUnit, Go internal packages) run in CI and, if you want, in a pre-commit hook. The agent follows prose most of the time. A failing check catches the rest and gives the agent a concrete error to fix. The same goes for "no float for money" (a lint rule), "every outbound call has a timeout" (a wrapper the HTTP client enforces) and "no vendor type in an interface" (a dependency rule on the domain package).

**Add a design-review subagent.** A reviewer agent whose instructions name these skills, run after a change, catches what the authoring pass missed: a cache lookup written inside the class, a retry around a non-idempotent write, a repository returning rows. Review is where the "Common mistakes" tables earn their keep. Give the reviewer the diff and the skills, not your conclusion.

**Distribution.** Per repository in `.claude/skills/`, or user-wide in `~/.claude/skills/`, or as a plugin if several repositories and people share them. A plugin is the right answer once a second repository wants them, because it keeps one copy to revise.

**Keep each body short and move long material to references.** A skill is read in full when it fires. The ones here are 300 to 500 words. Worked examples in a specific language belong in a `references/` folder beside the `SKILL.md`, loaded only when the agent needs them.

**Resolve overlaps in the descriptions.** Three skills here pick an implementation. The table below should be reflected in their descriptions so the agent loads the right one.

### Choosing an implementation

| You need | Skill |
|---|---|
| Old and new behaviour both exist, switch between them for rollout | `decorators` (feature flag) |
| Behaviour differs by a fact of the domain: tier, country, type | `strategy` |
| Several implementations answer one question, first that can wins | `composite-services` |
| Call every implementation, none wins | `composite-services` (broadcast note) |
| Use a class you do not own behind your own interface | `adapters-for-unowned-classes` |
| Add a cross-cutting concern around existing behaviour | `decorators` |

### House template

Every skill below follows the same sections so the agent knows where to look: frontmatter with `name` and `description`; **Overview** with a one-line diagram; **When** as a table; **The shape** as numbered steps; **Limits** for when not to apply it; **Test**; **Common mistakes** as a table. Cross-references use the other skill's name in backticks.

### Referenced but not included

`producible-fixtures` is referenced by `test-builders` and was not supplied. It should exist and say: fixtures are created through the product's own write path and id generation, never by inserting rows directly.

---

# Part 1: Existing skills, revised

<!-- skill: test-builders -->
---
name: test-builders
description: Use when writing or editing tests whose setup is long, repeated, or hard to read - several related records or constructed collaborators, copy-pasted arrange blocks, a shared setup helper collecting option flags - or when asked for a test builder, object mother, scenario builder, or reusable test fixtures
---

# Test Builders

## Overview

A test builder hides how a test world is assembled behind a fluent API, so each test says only what makes it different.

A test then reads as one sentence: *a project scenario, suspended, built*, followed by the action and the assertion.

Write it in the language and test framework the project already uses, with that language's idiom for fluent construction.

## When

| Setup in front of you | Write |
|---|---|
| 2+ related records or constructed collaborators, needed by 2+ tests | A builder |
| One object with a few fields | A plain factory function with optional overrides |
| Used by one test, short | Inline it |

A shared setup helper with a growing list of option flags belongs in the first row. Each new case adds a flag, flags combine in ways nobody reads, and it cannot say "a second organisation". Make it a builder.

**Search the test code for an existing builder or factory first.** Extend that one and follow its naming.

## The shape

1. **Entry point** named after the world ("a project scenario"). It gives a new builder every time.
2. **Defaults that form the valid, succeeding case.** Building with no other calls works and passes the product's own validation.
3. **Chainable steps in domain words**, each changing one fact: "suspended", "as member with role", "with N existing projects". An absence gets its own step: "without membership".
4. **A final build step.** In an integration test it is the only place that does I/O: it creates fresh state and inserts in dependency order. In a unit test it constructs objects and fakes in memory and does no I/O.
5. **A result made of what tests act on and assert on**: the actions they perform, the effects that were recorded, and the ids or records.

Put it in the test support location the project already uses, so other test files can use it.

```
entry point --> step --> step --> build --> { actions, recorded effects, records }
 (defaults)     (one fact each)    (I/O or in-memory)
```

State the fact a test depends on in the test, even when it matches a default, if the assertion makes no sense without it: a plan-limit failure should show "on the free plan, with 3 projects".

## Rules that keep builders honest

- **Write what the product writes.** Create ids with the product's own function and use its real insert path. See `producible-fixtures`.
- **Assertions stay in the tests.** The builder arranges.
- **Add a step when a test needs it.**
- **Two of something:** give the step a parameter or a nested builder, and return each one by name.
- **One test guards the defaults.** Build with no steps and assert the result is valid, so drift in the defaults fails one named test instead of many unrelated ones.

## Limits

- A test whose point is the exact shape of the setup shows that setup inline. Hiding it in a builder hides the test.
- A builder that needs a flag to skip validation is building an invalid world. Write that test against the validator directly.
- Collaborators the builder constructs should be fakes of the project's own interfaces. See `fakes`.

## Common mistakes

| Mistake | Fix |
|---|---|
| Steps mirror columns ("with status", "with role none") | Say what happened: "suspended", "without membership" |
| One builder instance shared between tests | Start from the entry point in each test |
| Build returns only raw records, tests rewire the service | Return the action the tests perform |
| A builder step computes the expected result | Write the expected value literally in the test |
| Defaults changed to make one new test pass | Add a step for the new fact; defaults stay the common case |

<!-- skill: adapters-for-unowned-classes -->
---
name: adapters-for-unowned-classes
description: Use when injecting a class you do not own that has no interface - a third-party SDK client, vendor library or framework class - into your own class, or when a test mocks or fakes a vendor type directly, or narrows a vendor type to the few members it needs
---

# Adapters for Unowned Classes

## Overview

When you need to inject a class that you don't own, and that class has no interface: **define your own interface, inject that, and adapt the vendor class to it.**

```
YourService  -->  YourInterface  <--  VendorAdapter  -->  VendorClass
```

Write it in the language of the project, using that language's way of declaring a contract (interface, protocol, trait or equivalent).

## When

| The dependency | Do |
|---|---|
| Not yours, no interface | Interface + adapter |
| Not yours, ships an interface that covers your use | Inject that interface |
| Yours | Change it directly, or give it an interface |

**Look for an existing adapter or interface first** and extend it.

## The shape

1. **Interface**, owned by your code, named for the job your class needs done: a report store, a payment refunder, a text sender. It lists only the operations your class calls.
2. **Signatures in your terms.** Parameters, return values and errors are yours or the language's. No vendor type appears in the interface.
3. **Adapter** implements the interface and holds the vendor object. It translates: your arguments to the vendor call, vendor results and expected errors back to your values. Business decisions stay in the service.
4. **Unexpected vendor errors** are wrapped in one error type of yours that carries the original as its cause. No vendor exception type crosses the interface.
5. **The service receives the interface** when it is constructed. It references nothing from the vendor.
6. **Wiring** at the `composition-root` builds the vendor object and wraps it in the adapter.

## Where the logic goes

For "save a report unless it already exists":

| Part | Holds |
|---|---|
| Interface | "does this key exist", "save these bytes under this key" |
| Service | The decision to skip when it exists |
| Adapter | The vendor calls, and turning the vendor's "not found" error into "does not exist" |

## Limits

- **Pervasive framework types** (ORM entities, HTTP request objects) cannot be adapted everywhere. Adapt at the boundary where your service meets them, and keep them out of the domain layer. Do not wrap every helper.
- **A vendor type used as a plain value** with no behaviour (a UUID class) may pass through if the project already treats it as part of the language.
- **Resilience concerns** (timeouts, retries) are decorators on your interface, not code in the adapter. See `resilience` and `decorators`.

## Test

Tests of the service use a small fake of your interface (see `fakes`). The adapter gets its own test against the real thing, or the vendor's sandbox or emulator. Where none exists, say the adapter is untested rather than mocking the vendor inside its own test.

## Common mistakes

| Mistake | Why it is not an adapter | Do instead |
|---|---|---|
| Inject the vendor class and mock it | Tests encode the vendor's API; every upgrade breaks them | Inject your interface |
| A narrowed view or alias of the vendor type | Still the vendor's shape and types | Declare your own operations |
| Interface mirrors the whole SDK, or takes vendor request objects | The vendor leaks through | Only what you call, in your terms |
| Returns a vendor type or throws a vendor exception | Callers now depend on the vendor | Return and raise your own types |
| Retry limits or "skip if exists" inside the adapter | The rule can no longer be tested with a fake | Keep it in the service or a decorator |

<!-- skill: composite-services -->
---
name: composite-services
description: Use when a caller that depends on one service must now accept several implementations and the first that can answer should win - multiple auth methods such as bearer tokens, API keys or session cookies, "either one may authorize", several resolvers tried in order - or when a service is growing conditional branches or one constructor parameter per method. Not for availability fallbacks (see resilience) or for picking by a domain fact (see strategy)
---

# Composite Services

## Overview

When several implementations of one interface each answer "mine or not mine", create a **composite** that implements the same interface, holds the members in a list, and asks them **in registration order** until one succeeds.

```
Caller --> Service <-- CompositeService --> [Member A, Member B, ...]
```

Authentication is the common case: a composite auth service asks the bearer-token service, then the API-key service, then the session service, and the first that recognises its credential answers. The same shape fits any contract where several implementations answer one question. Write it in the language of the project.

## When

| Situation | Do |
|---|---|
| Several implementations, first that can answer wins | This composite |
| Every member must agree (AND) | A different composite, named for that rule |
| Every member is called, none wins (notify all) | A broadcast composite, named for that rule |
| Primary fails, try secondary for availability | `resilience` fallback, with different error rules |
| Pick one implementation by a domain fact | `strategy` |
| Only one implementation exists | Inject it directly |

## The shape

1. **One interface** for every member, the one callers already use. Create it if there is only a concrete class.
2. **"Not mine" is expressible in the interface.** The negative result (no user, not found, not handled) must be a distinct value or type, not an exception and not a null that also means failure. If the interface cannot say it today, that is the first change.
3. **One class per member** implementing it. Each reads only its own input and returns the negative result when the input is absent or not accepted.
4. **The composite implements the same interface** and takes a list of that interface. It knows no member by name and reads no request data.
5. **First success wins; order is registration order.** When the list is exhausted, or empty, return the negative result.
6. **Errors propagate.** A member that cannot decide (its store is down) fails the request. Catching that and trying the next member hides outages. Where the language expresses "not mine" as a specific error value, the composite moves on for exactly that value and propagates every other error.
7. **Register at the `composition-root`.** Say in the wiring why the order is what it is. Callers receive "a service" and stay unchanged.

Adding a member is then one new class and one new line of wiring.

Before wiring an existing service in, check what it does with input that lacks its credential. If it signals an error, make it give the negative result for that case.

## Limits

- Order is a behaviour. Two members that could both accept the same input make the result depend on registration order; document it or make the inputs disjoint.
- A composite over many members on a hot path asks each in turn. If that cost matters, route by a cheap discriminator first (see `strategy`).

## Test

Test the composite with fake members: the second is reached when the first says no; the first success stops the search; all no means no; an empty list means no; a member's error reaches the caller. Test each real member on its own.

## Common mistakes

| Mistake | Do instead |
|---|---|
| One service that branches on which credential is present | One class per member behind the composite |
| Composite constructor names each member | It takes a list of the interface |
| Asking members in parallel | Ask in order, stop at the first success |
| Catching a member's error, then continuing | Let the error propagate |
| Using this for primary-then-backup availability | That is `resilience`, where falling through on error is the point |
| Every check must pass (AND), or every member is called | A differently named composite; do not reuse this one |

<!-- skill: decorators -->
---
name: decorators
description: Use when adding feature flags, caching, logging, metrics, retries, auditing, rate limiting or authorization rules to behaviour an existing class already provides - "add logging to", "cache this", "put it behind a flag", "only admins may" - or when infrastructure code is piling up inside a business class. For choosing between implementations by a domain fact see strategy; for first-match over several implementations see composite-services
---

# Decorators

## Overview

A decorator changes how a class behaves **without changing a single line of its behaviour**. It implements the same interface, wraps an instance, and adds one behaviour around the calls.

```
Caller --> Interface <-- Decorator --wraps--> Interface <-- OriginalClass
```

Good fits: feature flags, caching, logging, metrics, retries, auditing, rate limiting, authorization, and more. The decorator is the mechanism. What each concern should do is in its own skill: `caching-strategy`, `resilience`, `observability`.

Write it in the language of the project.

## The shape

1. **Use the interface callers already depend on.** If they depend on the concrete class, extract an interface with the operations they call and point them at it. That declaration is the only change the existing code needs.
2. **One class per concern**, named for what it adds: caching product repository, logging payment gateway, admin-only projects, flagged search.
3. **The decorator receives the interface** to wrap, plus what the concern needs (cache, logger, flags). Accepting the interface lets decorators stack.
4. **Implement every operation.** The ones the concern does not touch pass straight through.
5. **Keep the contract.** Same arguments, results and errors, except the change that is the point (a refusal, a cached value).
6. **Wire at the `composition-root`.** The original class and its callers stay as they are. If the project has no root and builds objects at call sites, introduce one small factory at the entry point rather than wiring the decorator in every caller.

A **feature flag** is a decorator that holds two implementations of the interface and picks one. Evaluate the flag once per request or unit of work and hold the choice, so one request does not mix old and new behaviour. The new behaviour is its own class.

## What goes around the inner call

| Concern | Before | After |
|---|---|---|
| Authorization | Refuse, or continue | nothing |
| Caching | Return a hit | Store the result |
| Logging, metrics | Start timing | Record outcome; pass errors on unchanged |
| Feature flag | Pick the implementation | nothing |
| Writes on a cached object | nothing | Evict |
| Retry | nothing | On a retryable error, call again within limits |

## Order matters

The outermost decorator runs first. Say in the wiring why the order is what it is. **Authorization goes outside caching**, so a cached value is never returned to a caller who may not see it. **Logging goes outside retry** if you want one event per request, inside it if you want one per attempt.

## Built-in decorator or annotation syntax

Some languages can attach behaviour with a marker written on the class or method. That edits the class, and the behaviour cannot be left out or swapped at wiring. Use a wrapping class. Use the built-in form where the project already applies that concern that way.

## Limits

- **Calls the object makes to itself are not intercepted.** If one operation calls another internally, wrapping the second does not affect that call.
- **A rule that needs the class's private state** belongs in the class.
- **A bug fix** belongs in the class. Wrapping it leaves the bug for the next caller.
- **Caching needs an invalidation answer**: put eviction on the write operations of the same decorator, or state the staleness the expiry time allows. See `caching-strategy`.
- **Retries need idempotency.** A retry decorator may only wrap operations that are safe to repeat. See `resilience` and `idempotency-and-outbox`.
- **Wide interfaces** make every decorator mostly pass-through. Twenty methods per concern is a signal to split the interface by caller, or to use the language's proxy facility if the project already does.
- **Identity checks break.** Code that tests the object's concrete type or compares instances stops working once it is wrapped. Fix the check, not the decorator.
- **Resource ownership.** The decorator owns the inner object it was given and disposes it when disposed, unless the wiring says otherwise.

## Test

Test each decorator with a fake inner implementation (see `fakes`): what it adds, what it passes through, and that inner errors still reach the caller. Existing tests of the original class stay unchanged.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Flag checks or cache lookups added inside the class | A wrapping class |
| Decorator accepts the concrete class | Accept the interface |
| Subclassing the original and overriding | Implement the interface and hold an instance |
| One "enhanced" class doing caching, logging and authorization | One decorator per concern |
| Catching an error and returning a default | Keep the contract; pass the error on |
| Flag evaluated on every call | Evaluate once per request and hold the choice |
| Retry wrapped around a write without an idempotency key | Make the write idempotent first |

---

# Part 2: Foundations

<!-- skill: composition-root -->
---
name: composition-root
description: Use when deciding where objects are constructed and dependencies wired - "where do I create this", "too many constructor arguments", a class that builds its own collaborators, a singleton or global, a service locator - or when wiring decorators, adapters and composites together
---

# Composition Root

## Overview

A composition root is the one place in an application where concrete objects are created and connected. Everything else receives its collaborators and builds nothing itself.

```
main / bootstrap --> root builds graph --> entry points receive finished services
```

Write it in the language of the project. If the project uses a dependency injection container, the root is that container's configuration. If not, a hand-written factory function is enough and often clearer.

## When

| Situation | Do |
|---|---|
| A class constructs a collaborator with `new` or a factory call | Accept it in the constructor; build it in the root |
| A module-level singleton or global holds a service | Build once in the root; pass it down |
| Code asks a locator or container for a service at runtime | Accept the service in the constructor |
| Decorators, adapters or composites need wiring | Here, with a comment on order |

## The shape

1. **One root per process entry point**: the main function, the server bootstrap, the worker start, the CLI. Tests have their own small root that reuses the same factories with fakes substituted.
2. **Build the graph top down.** Create configuration, then infrastructure (connections, clients), then adapters, then domain services, then decorators around them, then the entry-point handlers.
3. **Three lifetimes, chosen deliberately.** Process-wide for stateless, thread-safe objects (clients, pools, stateless services). Per request or unit of work for anything carrying request state (current user, transaction, unit of work). Transient for cheap objects created per use. Say which applies when it is not obvious.
4. **Configuration is read once, here**, and passed in as values. No service reads environment variables or config files.
5. **No logic.** The root contains construction, not conditionals, except selection driven by configuration ("use the in-memory queue in development").
6. **Order of decorators is stated** with a comment that says why. See `decorators`.
7. **Business code never imports the root** or the container. The dependency points one way: root to everything.

## Limits

- A root past a few hundred lines splits by module. Each module exposes one function that builds its public services from what it is given. See `module-boundaries`.
- Expensive resources that may never be used can be built lazily, but the laziness lives in the root, not in the consumer.
- Frameworks that construct handlers themselves (web frameworks, serverless runtimes) need a bridge: the framework calls a thin entry point that asks the root for the handler.

## Test

The root is tested by starting the application. One smoke test resolves every entry-point service and fails on a missing dependency. Service tests do not use the root; they construct the service with fakes (see `fakes`, `test-builders`).

## Common mistakes

| Mistake | Do instead |
|---|---|
| `new Dependency()` inside a service | Constructor parameter, built in the root |
| Service locator or container lookup in business code | Constructor injection |
| Static singleton with lazy init | One instance built in the root, passed down |
| Config read deep in the graph | Read once in the root, pass values |
| Separate production and test wiring that drift | Tests reuse the production factories and substitute fakes |
| Business rules in the root ("if premium, wrap with…") | A `strategy` or `decorators` selected by configuration, not by domain facts |

<!-- skill: fakes -->
---
name: fakes
description: Use when a test needs a dependency the service reaches through an interface - "mock this", "stub the payment gateway", "test without the database" - when mocks verify call order or argument shapes, when tests break on refactors that change no behaviour, or when a test double and the real implementation disagree
---

# Fakes

## Overview

A fake is a small, working, in-memory implementation of an interface you own. Tests use it in place of the real adapter. Unlike a mock, it has behaviour: it stores what it is given and returns it, and it honours the contract's errors.

```
Service --> YourInterface <-- InMemoryFake  (tests)
                           <-- RealAdapter   (production, contract-tested against the fake)
```

Write it in the language and test framework of the project.

## When

| Need | Use |
|---|---|
| The service's dependency, in a service test | A fake of your interface |
| Confirm an outbound effect happened (a message was sent) | The fake's recorded effects, in domain terms |
| The dependency is a vendor class with no interface of yours | First `adapters-for-unowned-classes`, then fake your interface |
| Verify the exact sequence of calls | Almost never; if the sequence is the behaviour, test it through recorded effects |

## The shape

1. **One fake per interface**, in the test support location, shared by all tests. Named for what it is: in-memory report store, recording text sender.
2. **It works.** Save then find returns what was saved. Find of an unknown key returns the contract's negative result. Remove then find returns nothing.
3. **It honours the contract's errors.** A method to make the next call fail with a given error, so tests can cover failure paths.
4. **It records effects in domain terms**: "messages sent", not "send was called 2 times with args". Tests read the recording.
5. **Fresh instance per test.** The builder's entry point creates it (see `test-builders`).
6. **A contract test keeps it honest.** One test suite written against the interface runs twice: against the fake and against the real adapter (real database, vendor sandbox or emulator). The fake is trusted only while that suite passes on both.

## Limits

- Do not fake the class under test or anything you can cheaply use for real (pure functions, in-memory data structures).
- A fake that re-implements the real system's logic is a second system to maintain. Keep it to what the contract says, nothing more.
- Time, randomness and ids are dependencies too. Fake the clock and the id generator; do not sleep or compare against now.
- Where the real adapter has no sandbox and cannot be run in tests, the contract suite runs only against the fake, and the skill says so in the test file.

## Test

The contract suite is the test of the fake. It covers each operation, the negative results, and each error the interface declares.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Mock returns a canned value for one call | A fake with state that answers any call consistently |
| Assert the mock was called with exact arguments | Assert the recorded effect in domain terms |
| Mock a vendor type | Adapt it, fake your interface |
| Fake grows a `simulateLatency`, `simulateRaceCondition` | Those are tests of the real adapter, not the service |
| Fake and real adapter disagree on a negative result | Fix whichever is wrong; the contract test says which |
| Each test builds its own one-off stub of the interface | One shared fake, extended as tests need |

<!-- skill: strategy -->
---
name: strategy
description: Use when behaviour differs by a fact of the domain - customer tier, country, file type, pricing model, payment method - and the code is a growing switch or if-chain on that fact, "add another case", "different rules per", or the same conditional appears in several places. For rollout flags see decorators; for first-match over several implementations see composite-services
---

# Strategy

## Overview

A strategy puts each variant of a behaviour in its own class behind one interface, and selects the variant once, by the domain fact, instead of branching on that fact wherever the behaviour is used.

```
Caller --> Interface <-- VariantA | VariantB | VariantC
                 ^
           Selector(fact) picks one
```

Write it in the language of the project.

## When

| Code in front of you | Do |
|---|---|
| A switch on a domain fact with branches that do real work, in one place | Strategy if a new case is expected; otherwise leave it |
| The same switch on the same fact in two or more places | Strategy, selected once |
| Two branches of one line each | A conditional. Leave it |
| A switch on "is the new code on" | `decorators` feature flag |
| A chain where each branch may decline | `composite-services` |

## The shape

1. **Interface named for the job**: price calculator, tax rule, export formatter. It has the operations the caller performs, in the caller's terms.
2. **One class per variant**, named for the fact: enterprise pricing, EU VAT rule, CSV exporter. Each holds only its own logic and its own configuration.
3. **A selector** maps the fact to a variant: a map from enum to instance, or a registry the variants join. It is the only place that knows the fact. An unknown value is an error, not a silent default, unless the domain has a defined default.
4. **Select once, at the edge** where the fact is known (the request, the aggregate), then pass the chosen variant down. Downstream code never re-checks the fact.
5. **Wire variants and the selector at the `composition-root`.**

## Limits

- A fact that changes during the operation is not a strategy input. Model it as a `state-machines` transition.
- Two independent facts (tier and country) are two strategies, or a lookup table. Not one class per combination.
- Shared logic between variants goes in a helper the variants call, not in a base class with overrides, so a variant can be read alone.
- If every variant needs most of the data of every other, the split is wrong. Look for the real axis of variation.

## Test

Each variant alone, with its own cases. The selector: every known value maps to the expected variant; an unknown value fails. The caller: one test with a fake variant, proving the caller uses what it was given and does not branch on the fact itself.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Base class with the switch, subclasses override one method | Interface, one class per variant, selector outside |
| Selector called in several places | Select once at the edge, pass the variant down |
| Default variant chosen silently for unknown values | Fail on unknown unless the domain defines a default |
| Variants know about each other ("if not me, call basic") | A variant stands alone; composition is the selector's job |
| One class per combination of two facts | Two strategies or a table |

<!-- skill: resilience -->
---
name: resilience
description: Use when calling anything over a network or out of process - "retry this", "add a timeout", "the downstream is flaky", "circuit breaker", "it hung", "fall back to the cache if the service is down" - or when a retry caused duplicate effects
---

# Resilience

## Overview

Every call that leaves the process can hang, fail, or succeed slowly. Resilience is a small set of rules applied at that boundary: bound the wait, retry only what is safe, stop calling what is down, and limit how much one dependency can consume.

```
Caller --> [bulkhead] --> [circuit breaker] --> [retry] --> [timeout per attempt] --> adapter --> network
```

Each bracket is a `decorators` on your own interface (see `adapters-for-unowned-classes`), one per concern, wired at the `composition-root`. Write it in the language of the project, using a resilience library if the project already has one.

## When

| Situation | Rule |
|---|---|
| Any outbound call | A timeout, always |
| Transient failure on an idempotent operation | Bounded retry with backoff and jitter |
| Failure on a non-idempotent write | No retry until the write has an idempotency key. See `idempotency-and-outbox` |
| A dependency failing repeatedly | Circuit breaker: fail fast, probe to recover |
| One slow dependency starving the rest | Bulkhead: bounded concurrency per dependency |
| A degraded answer is acceptable | Fallback, labelled as degraded in the result |

## The shape

1. **Timeout on every attempt**, chosen from the caller's budget, not the dependency's typical latency. Propagate the remaining deadline downstream when the protocol allows.
2. **Retry** only on retryable errors: timeouts, connection resets, 503 and 429 with respect for retry-after. Never on 4xx, validation, or business errors. Bounded attempts (usually 2 or 3), exponential backoff with jitter. An overall deadline outside the retry loop.
3. **Circuit breaker per dependency.** Opens after a failure threshold, fails fast while open, lets one probe through after a cool-down, closes on success. Its state is observable (see `observability`).
4. **Bulkhead**: a bounded pool or semaphore per dependency, so a hung dependency exhausts its own slots and not the process.
5. **Fallback** returns a result that says it is degraded (stale cache, default value, empty list) so the caller and the user can tell. It is a separate decorator, outermost, and only where product has agreed the degraded answer is acceptable.
6. **Order from outside in**: fallback, bulkhead, breaker, retry, per-attempt timeout. Say why in the wiring.

## Limits

- Retries multiply load on a dependency that is already struggling. Keep attempts low and use a retry budget (at most N percent of requests may be retries) on high-traffic paths.
- Do not retry while holding a database transaction or lock. Release first, then retry the whole unit.
- A retry inside the adapter and another in the caller multiplies attempts. One retry layer per call path.
- A circuit breaker shared across unrelated operations of one dependency opens for all when one endpoint fails. Scope it per operation when endpoints fail independently.

## Test

With a fake inner implementation: fails twice then succeeds and the retry returns the success; a non-retryable error is returned on the first attempt; the timeout fires on a hung fake; the breaker opens after the threshold, fails fast, and closes after a successful probe; the fallback result is marked degraded. Use a fake clock.

## Common mistakes

| Mistake | Do instead |
|---|---|
| No timeout, or the library default | Explicit per-attempt timeout from the caller's budget |
| Retry on every exception | Retry only the retryable set |
| Retry a payment or an insert without an idempotency key | Make it idempotent first |
| Fixed backoff, no jitter | Exponential with jitter |
| Catch the error and return an empty list silently | Fallback result marked degraded, or let it fail |
| Resilience logic inside the adapter or the service | One decorator per concern on the interface |

<!-- skill: repository-and-unit-of-work -->
---
name: repository-and-unit-of-work
description: Use when deciding where database access lives - "where does this query go", a service calling the ORM or SQL directly, a transaction that must span two tables or repositories, "save both or neither" - or when a repository has grown a query method for every screen
---

# Repository and Unit of Work

## Overview

A repository gives the domain an interface, in domain terms, for loading and saving one aggregate. A unit of work owns the transaction the use case runs in. Repositories enlist in the current unit of work; they never begin or commit on their own.

```
UseCase --> UnitOfWork.begin
        --> OrderRepository (interface) <-- SqlOrderRepository --> database
        --> UnitOfWork.commit
```

Write it in the language of the project. If the ORM already provides a session that is a unit of work, use it as the implementation; the point is that the domain depends on your interface.

## When

| Situation | Do |
|---|---|
| Service builds SQL or calls the ORM | Move it behind a repository interface |
| A use case writes two aggregates and both must land | One unit of work spanning the use case |
| A screen needs a join across aggregates for display | A query service, not an aggregate repository |
| Only reads, reporting, exports | A query service reading rows directly is fine |

## The shape

1. **One repository per aggregate**: the cluster of objects saved and loaded together (an order with its lines). Not one per table.
2. **Interface in domain terms**: find by id, save, remove, and the few named queries the domain itself asks (open orders for customer). Returns domain objects, never rows or ORM entities, so it is an `adapters-for-unowned-classes` over the data access layer.
3. **Unit of work owns the transaction.** The use case (or a decorator around it) begins it, every repository call in that use case runs inside it, commit at the end, rollback on any error. Nothing commits in the middle.
4. **Repositories receive the current unit of work** (or the connection it holds) rather than a pool. Per-request lifetime at the `composition-root`.
5. **Query services for reads that cross aggregates.** They return read models shaped for the screen, bypass domain objects, and are allowed joins and projections.
6. **Cross-aggregate consistency that cannot share a transaction** (another service, another database) goes through `idempotency-and-outbox`, not a distributed transaction.

## Limits

- A generic repository with every CRUD method on every type is a leak of the ORM through a thin veneer. Each repository has the operations its aggregate needs.
- The repository is not the place for caching, retries or authorization. Those are `decorators` on its interface.
- Loading a whole aggregate for a one-field update is sometimes too slow. An explicit, named update operation on the repository is acceptable; raw SQL in the service is not.
- Business rules do not live in the repository. "Cannot delete a shipped order" is the aggregate's or the use case's rule.

## Test

Service tests use an in-memory repository, the canonical `fakes`, and a fake unit of work that records commit and rollback. Repository implementations get contract tests against the real database. One test proves a failing second write rolls back the first.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Repository returns ORM entities or rows | Return domain objects |
| Repository method per screen ("find for dashboard v2") | Query service for reads; repository stays about the aggregate |
| Each repository call commits | The unit of work commits once at the end |
| Transaction opened in the repository | Opened by the use case or a decorator around it |
| Two databases, one "transaction" | Outbox and idempotent consumers |
| Save called on every object in a loop | The aggregate root is saved; the repository handles its children |

---

# Part 3: Data patterns

<!-- skill: idempotency-and-outbox -->
---
name: idempotency-and-outbox
description: Use when an operation may run more than once - retries, duplicate webhooks, at-least-once queues, a double-clicked submit, "handle duplicates", "exactly once" - or when code saves to the database and then publishes an event or calls another service, "send an event after saving", "it saved but the message never went out"
---

# Idempotency and the Outbox

## Overview

Two problems share one root: a message may be delivered more than once, and a write to the database plus a message to somewhere else cannot be made atomic. The answers are an idempotency key stored with the effect, and an outbox table written in the same transaction as the effect.

```
request(key) --> seen key? return stored result
             --> else: in one transaction { apply effect; store key+result; write outbox row }
relay --> reads outbox --> publishes --> marks sent      consumer(event id) --> seen? skip : handle
```

Write it in the language and database of the project.

## When

| Situation | Do |
|---|---|
| A write can be retried or re-delivered | Idempotency key stored with the result |
| Save then publish, save then call another service | Outbox in the same transaction, relay publishes |
| Consuming from a queue that delivers at least once | Inbox of processed ids, or a naturally idempotent handler |
| A read, or a write that is already a pure upsert by natural key | Nothing more needed |

## The shape

1. **The key comes from the caller**: a client-generated request id, the event id, a webhook delivery id, or a natural key (order number plus action). Never generated server-side per attempt.
2. **Store the key with the outcome in the same transaction as the effect.** A table of key, scope, result, created at. The unique constraint on key and scope is the lock.
3. **On a repeated key return the stored result**, with the same status, without re-applying. A repeat with different parameters is an error, not a second effect.
4. **Scope and retention**: keys are scoped per tenant or per operation so they cannot collide, and expire after a stated window (hours to days) that exceeds any retry horizon.
5. **Outbox**: the event row (id, aggregate id, type, payload, created at, sent at) is inserted in the same transaction as the state change. No publish inside the transaction.
6. **Relay**: a background process reads unsent rows in order, publishes, marks sent. It may deliver twice, so consumers are idempotent. Partition by aggregate id when ordering per aggregate matters.
7. **Consumers keep an inbox** of handled event ids, checked and written in the consumer's own transaction, or are written so that handling twice has no second effect.

## Limits

- Exactly once is an end-to-end property built from at-least-once delivery plus idempotent handling. No transport provides it alone.
- A result that is not deterministic (a generated id, a timestamp) must be stored with the key, not recomputed on the repeat.
- The outbox adds latency equal to the relay's polling interval, and the relay is a component that must run and be monitored. See `observability`.
- Outbox rows grow. Archive or delete sent rows on a schedule.

## Test

Same key twice gives one effect and the same response. Same key with different parameters is rejected. A crash simulated between the transaction and the relay leaves an unsent outbox row that the relay then delivers. A consumer receiving the same event twice handles it once. The relay's own retry on publish failure does not duplicate the row.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Key generated by the server on each attempt | The caller supplies it |
| Check key, then write effect, then store key, in separate transactions | One transaction; the unique constraint does the work |
| Publish inside the transaction, or right after commit | Outbox row inside, relay publishes after |
| Consumer deduplicates in memory | Inbox table in the consumer's transaction |
| Two-phase commit across the database and the broker | Outbox |
| Keys never expire | A stated retention window |

<!-- skill: expand-contract-migrations -->
---
name: expand-contract-migrations
description: Use when changing a schema that is live - "rename a column", "change the type", "make it not null", "split a table", "zero-downtime migration", "backfill" - or when a deploy would need the database and the code to change at the same instant
---

# Expand and Contract Migrations

## Overview

A live schema is changed in steps, each deployable on its own and each compatible with both the code before it and the code after it. Add the new shape, move the data and the reads across, then remove the old shape later.

```
expand (add new) --> dual write --> backfill --> switch reads --> stop writing old --> contract (drop old)
   release 1          release 1     background     release 2        release 3          release 4+
```

Write migrations in the tool the project already uses. The steps are the same in every database; the locking details differ and must be checked for yours.

## When

| Change | Steps |
|---|---|
| Rename or retype a column | All six |
| Add a nullable column or a new table | Expand only |
| Add a NOT NULL or a foreign key | Expand with default or nullable, backfill, then add the constraint as not-validated, then validate |
| Drop something | Confirm no reader or writer in any deployed version, then contract |
| Tiny table, single instance, downtime acceptable | A plain alter is fine; say so in the migration |

## The shape

1. **Expand.** Add the new column or table, nullable or with a default the database can apply without rewriting the table. Add indexes concurrently where the database supports it. No code change yet depends on it.
2. **Dual write.** Deploy code that writes both old and new, and still reads old. Writes to new go through the same path as old so they cannot diverge.
3. **Backfill** the existing rows in batches: bounded size, sleep between batches, resumable from a checkpoint, idempotent so a rerun changes nothing. Run it as a job, not inside a migration.
4. **Switch reads** to the new shape, behind a `decorators` feature flag if the risk warrants, and compare old and new on a sample before trusting it.
5. **Stop writing old.** Deploy code that touches only the new shape.
6. **Contract.** After a bake period long enough that a rollback to the dual-write release is no longer plausible, drop the old column or table. This is the only irreversible step; take a backup first.

Each step is a separate release where the previous and next release both work against the schema as it stands.

## Limits

- Data transformations that need domain logic run through the application in the backfill job, not in SQL in a migration.
- Migration files are forward only and small. One concern per file. Schema changes and data changes do not share a file.
- A migration that takes a long lock (type change, adding a column with a volatile default, non-concurrent index) blocks writes. Check the database's rules before assuming a step is safe.
- Rollback of code must be possible at every step. If a step cannot be rolled back, split it.

## Test

Apply the migration to a copy with representative data and time it. Run the previous and the current code version against the expanded schema. Run the backfill twice and assert the second run changes zero rows. Assert the switch step reads identical values from old and new on a sample.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Rename the column and deploy the code together | Six steps across releases |
| Backfill inside the migration transaction | A batched, resumable background job |
| Add NOT NULL in one step on a populated table | Nullable, backfill, not-validated constraint, validate |
| Drop old in the same release that stops writing it | Bake, then drop in a later release |
| Dual write in two code paths that can disagree | One write path that writes both |
| Trust the switch without comparing | Sample and compare before removing the flag |

<!-- skill: optimistic-concurrency -->
---
name: optimistic-concurrency
description: Use when two actors can change the same record - "lost update", "last write wins", "two users edited the same thing", "the balance went negative", a read-modify-write in a service - or when deciding between locks and version checks
---

# Optimistic Concurrency

## Overview

Read a record with its version, make the change, and write it back only if the version is unchanged. A changed version means someone else wrote first; the caller decides whether to retry or report a conflict. Locks are the exception, taken only for short, contended critical sections.

```
read (id, version v) --> compute --> UPDATE ... WHERE id = ? AND version = v --> 1 row: ok | 0 rows: conflict
```

Write it in the language and database of the project.

## When

| Situation | Do |
|---|---|
| Read, decide, write on one record | Version check on the write |
| The change is a pure arithmetic or set operation | One atomic UPDATE with a guard, no read first |
| "Create if not exists" | A unique constraint, catch the violation |
| Short critical section, high contention, retry unacceptable | Pessimistic lock, inside one short transaction |
| Edit by a user over minutes in a form | Version carried to the client and back |

## The shape

1. **A version column** on the aggregate root, incremented on every write. An integer, not a timestamp; clocks and precision make timestamps unreliable for this.
2. **Read returns the version** with the record and the repository keeps it with the aggregate (see `repository-and-unit-of-work`).
3. **Write is conditional**: update where id and version match, set version to version plus one. Zero rows affected is a conflict.
4. **Conflict is an error type of yours.** The use case decides: retry the whole operation from the read (bounded attempts, see `resilience`), or return the conflict to the caller with the current state so a user can choose.
5. **Carry the version to clients** for human edits: an ETag or version field in the response, required back on the update, so a stale form cannot overwrite a newer save.
6. **Prefer an atomic statement** where the change is expressible in one: decrement balance where balance is at least the amount; the database serialises it and no version is needed.
7. **Pessimistic lock** (select for update) only where a conflict retry is unacceptable and the section is short. Always in one transaction, with a consistent lock order across the codebase to avoid deadlocks.

## Limits

- Versions protect one aggregate. Two aggregates changed together need one transaction, or an accepted eventual consistency via `idempotency-and-outbox`.
- Across two databases or services there is no shared version. Design the operation to be idempotent and commutative, or make one side the owner.
- A retry loop on conflict must be bounded and must re-run the business decision, not just the write.
- Pessimistic locks held across a network call or user think time are outages waiting to happen.

## Test

Two interleaved updates from the same read: the first succeeds, the second gets a conflict. A retry after conflict re-reads and succeeds. Under concurrent decrements the atomic guard never lets the balance go negative. A stale client version is rejected. For pessimistic locks, a test that two sections run serially.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Read, modify, write with no version | Version check or atomic statement |
| Timestamp as the version | Integer counter |
| Conflict swallowed, last write wins | Conflict error, caller decides |
| Retry the write alone, not the whole operation | Retry from the read |
| Lock taken, then call an external service | Release the lock first; redesign the section |
| Check existence then insert | Unique constraint, handle the violation |

<!-- skill: caching-strategy -->
---
name: caching-strategy
description: Use when deciding whether and how to cache - "this query is slow", "cache this", "add Redis", a cache returning stale data, "cache invalidation", "everyone hits the database at once" - before writing a caching decorator
---

# Caching Strategy

## Overview

A cache trades freshness for speed. Before adding one, say what staleness is acceptable, what the key must contain, and how entries leave. The caching code itself is a `decorators` on the interface; this skill decides what that decorator does.

```
caller --> [authorization] --> [cache: key -> value, TTL, eviction] --> source
```

Write it in the language of the project, using the cache store the project already runs.

## When

| Observation | First do |
|---|---|
| A query is slow | Check for a missing index or an N+1 before caching |
| Read-heavy, same answer for many callers, staleness tolerable | Cache |
| Answer differs per user or tenant | Cache with those in the key, or do not cache |
| Data changes often and must be current | Do not cache, or cache for seconds with explicit eviction |
| Many identical requests arrive together on a miss | Stampede protection |

## The shape

1. **State the allowed staleness** in the docs or the wiring's constant name: "product names may be up to five minutes old". If no staleness is acceptable, there is no cache, only eviction-on-write with its own risks.
2. **Choose placement.** In-process for small, hot, per-instance data where inconsistency across instances is acceptable. A shared store for anything that must agree across instances. HTTP caching headers for responses a client or CDN can hold.
3. **Pattern.** Cache-aside by default: look up, on miss read the source and store. Read-through where a library provides it. Write-through only when writes are rare and reads must see them immediately.
4. **The key contains everything that changes the answer**: tenant, user when the answer is per user, locale, version of the shape. A missing dimension is a data leak between callers.
5. **Invalidation**: a TTL that matches the stated staleness, plus eviction on the write operations of the same decorator when the writes go through the same interface. Where writes come from elsewhere, publish an event and evict on it, or accept the TTL alone.
6. **Stampede protection** for expensive misses: one caller fetches while others wait (single flight), or refresh shortly before expiry.
7. **Bounds**: a maximum size and an eviction policy for in-process caches; a TTL on every entry in shared stores. Negative results cached briefly, if at all.
8. **Authorization sits outside the cache** so a cached value is never returned to a caller who may not see it.

## Limits

- Caching hides a slow query rather than fixing it. Fix the query first when you can.
- An in-process cache does not survive a restart and differs per instance. Do not use it for anything that must be consistent.
- Cached mutable data without an eviction answer is a bug with a delay.
- Serialisation cost and network round trips can make a shared cache slower than the database for small, fast queries. Measure.

## Test

With a fake source and a fake clock: a hit does not call the source; a miss calls it once and stores; a write evicts; an entry expires at the TTL; two different tenants get different entries; concurrent misses fetch once under single flight. Existing tests of the source stay unchanged.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Cache first, index never | Fix the query, then decide |
| Key without tenant or user | Every dimension that changes the answer |
| No TTL | A TTL on every entry, from the stated staleness |
| Cache lookup inside the service | A decorator on the interface |
| Authorization inside or after the cache | Authorization decorator outside |
| Cache the result of a failed call | Let the error pass; cache successes |

---

# Part 4: Domain and architecture

<!-- skill: state-machines -->
---
name: state-machines
description: Use when a record has a status or lifecycle - "status column", "can only cancel if pending", "what states can it move to", status checks scattered across services, an invalid transition reaching the database - or when an enum of states is compared in many places
---

# State Machines

## Overview

A lifecycle is a finite set of states and the events that move between them. Put the full transition table in one place, make that place the only way the state changes, and let side effects hang off transitions rather than off states.

```
(state, event) --> transition table --> new state, or illegal-transition error
pending --submit--> submitted --approve--> approved --ship--> shipped
                               --reject--> rejected
```

Write it in the language of the project. A library is not required; a map from (state, event) to state and a single apply function is enough.

## When

| Code in front of you | Do |
|---|---|
| A status field changed by assignment in several places | One transition function on the aggregate |
| `if status == X` guards before actions, repeated | Guards become the transition table |
| A status that is really computed (overdue, expired) | Derive it; do not store it |
| Two independent lifecycles on one record (payment and fulfilment) | Two fields, two machines |

## The shape

1. **Enumerate the states**, including terminal ones, as a closed type.
2. **Enumerate the events** in domain words: submit, approve, cancel, ship. Not "set status".
3. **The transition table** maps (from state, event) to the resulting state, exhaustively. Anything not in the table is illegal. Guards (conditions on the record) are named and listed with the row they protect.
4. **One place applies transitions**: a method on the aggregate, or a transition function the aggregate calls. It checks the table, applies guards, sets the state, and records the transition (who, when, from, to) if the domain needs history.
5. **Illegal transitions are an error type of yours** the caller handles. They never reach the database as a silent overwrite.
6. **Side effects happen on transitions**, triggered by the use case after a successful transition, often via `idempotency-and-outbox`. Nothing polls states to decide what to do.
7. **Persist with a version** so two concurrent transitions cannot both succeed. See `optimistic-concurrency`.

Draw the table in the docs or in a test that lists every transition. A reader should see every path without reading the code.

## Limits

- A record with dozens of states is two or three machines sharing a record, or a hierarchy. Split before adding the thirtieth row.
- A status that is a projection of other facts (overdue when the due date has passed) is a query, not a state. Storing it creates a second source of truth.
- Timers (expire after 24 hours) are events raised by a scheduler that then go through the same table.

## Test

Every allowed transition from every state. Every disallowed one raises the error. Guards: the row succeeds when the guard holds and fails when it does not. A table completeness test: every state has at least one row or is declared terminal. Concurrent transitions: the second gets a conflict.

## Common mistakes

| Mistake | Do instead |
|---|---|
| `record.status = "approved"` in a service | `record.approve(by)` through the transition function |
| Transition rules spread across services | One table on the aggregate |
| Boolean flags that together encode a state (is_paid, is_shipped, is_cancelled) | One state field with the explicit set |
| Derived status stored and updated by a job | Compute on read |
| Side effects inside the transition function | Use case triggers them after a successful transition |
| Illegal transition logged and ignored | Error to the caller |

<!-- skill: value-objects -->
---
name: value-objects
description: Use when a primitive carries a rule - email, money, quantity, percentage, identifier, date range, phone number - "validate this everywhere", "money as a float", two ids of different kinds mixed up, "primitive obsession", or the same parsing or formatting repeated across the codebase
---

# Value Objects

## Overview

A value object is a small immutable type named for a domain concept, validated once when constructed, compared by value. After construction, every holder knows it is valid, and the rule lives in one place.

```
raw input --> parse at the boundary --> Email / Money / UserId --> used everywhere valid --> format at the other boundary
```

Write it in the language of the project, using its idiom for immutable value types (record, data class, struct, frozen dataclass, newtype).

## When

| Observation | Do |
|---|---|
| The same validation in two or more places | A value object constructed where the input enters |
| Money or quantities as floats | A money type: integer minor units plus currency |
| Ids of different entities as the same primitive type, swapped by mistake | Typed ids, one per entity |
| Two values that only make sense together (start and end, amount and currency) | One value object |
| A string with no rule and no behaviour | Leave it a string |

## The shape

1. **Name it for the concept**: Email, Money, Percentage, DateRange, OrderId.
2. **Construct or fail.** The constructor, or a single factory, validates and returns a valid value or raises an error of yours. There is no way to hold an invalid instance.
3. **Immutable.** Operations return new values: money plus money, range shifted by days.
4. **Equality by value**, and a stable hash, so values can be keys and compared in tests.
5. **Operations in domain terms**: `contains`, `overlaps`, `allocate`, `with currency`. Not getters that callers do arithmetic on.
6. **Parse at the boundary** (request, message, row) into the value object, and format at the other boundary (response, row). The core never sees the raw primitive.
7. **Money**: integer minor units and a currency; arithmetic only between same currencies; rounding rules explicit and named; allocation that distributes remainders.
8. **Time**: distinguish an instant, a calendar date, a local date-time with zone, and a duration. They are different types with different rules.

## Limits

- Not everything is a value object. A free-text description with no rule stays a string.
- In persistence, a value object maps to one or more columns of the owning row, not to its own table.
- A hot loop that boxes millions of values may need a primitive. Measure, then unbox locally and keep the type at the edges.
- Framework serialisers need to be told how to handle the type once; do that in one place, not per field.

## Test

Construction rejects each invalid input with the expected error and accepts boundary-valid ones. Equality and hashing by value. Each operation. Round trip through serialisation. For money: same-currency arithmetic, cross-currency rejected, allocation sums to the total.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Validate the email in the handler, the service and the repository | Construct Email once at the boundary |
| Float for money | Integer minor units plus currency |
| `string userId, string orderId` | `UserId`, `OrderId` |
| Setters or mutable fields | Operations that return new values |
| Value object with an `isValid()` method | Invalid instances cannot exist |
| Business rules about several values in a value object | Those belong to the aggregate; the value object knows only itself |

<!-- skill: module-boundaries -->
---
name: module-boundaries
description: Use when deciding how code is grouped and what may depend on what - "circular import", "everything imports everything", "where does this file go", a shared utils module growing without end, "should this be a separate service" - or when a change in one area keeps breaking another
---

# Module Boundaries

## Overview

A module is a group of code with a public surface and private internals, and a declared set of modules it may depend on. Dependencies point one way, toward the more stable module. The rule is enforced by a tool, not by review.

```
http edge --> orders --> shared kernel
          --> billing --> shared kernel
orders -x-> billing internals   (only through billing's public surface)
```

Write the structure in the project's language and build system. Enforce with the dependency checker that fits it (import-linter, dependency-cruiser, ArchUnit, Go internal packages, eslint boundaries, or a Rust crate graph).

## When

| Observation | Do |
|---|---|
| Circular import | Find the shared concept both need, move it to a module both may depend on |
| Code grouped by technical layer (controllers, models, services) | Regroup by capability (orders, billing, accounts) |
| `utils` or `common` growing | Move each thing to the module that owns the concept; keep the shared kernel small and named |
| "Should this be a service" | Make it a module first; extract only for an independent deployment, scaling or ownership reason, and only along an existing boundary |

## The shape

1. **Group by capability**, not by layer. A module holds its handlers, use cases, domain and repositories for one capability.
2. **A public surface per module**: one entry file or package that exports the use cases and types other modules may use. Everything else is internal.
3. **Declared dependencies.** Each module lists which modules it may import. The graph has no cycles. Edges point from less stable (edge, features) to more stable (domain, shared kernel).
4. **A small shared kernel**: value objects and interfaces that several modules genuinely share, named for what it is, reviewed when it grows.
5. **Cross-module calls go through the public surface**, never into another module's tables, repositories or internals. If two modules write the same table, they are one module or the table has one owner.
6. **Composition happens at the `composition-root`**, which may depend on every module. Modules never depend on it.
7. **Enforce in CI** with a dependency rule file checked into the repository. A violation fails the build with the offending import named.

## Limits

- Thin technical edges (http, cli, db drivers) are fine as their own modules at the outer ring.
- Too many tiny modules cost more than they save. A module should own a concept a product person would recognise.
- Extracting a service adds a network boundary, versioning (`api-compatibility`), resilience (`resilience`) and eventual consistency (`idempotency-and-outbox`). Do not pay that for a code-organisation problem.

## Test

The dependency rule check in CI is the test. Add one assertion per boundary that matters: the domain depends on no framework; no module imports another's internals; no cycles.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Fix a cycle by moving one import inside a function | Find the shared concept and move it down |
| `common` module that everything imports and that imports everything | Small named shared kernel with a declared dependency set |
| Reach into another module's repository | Call its public use case |
| Enforce boundaries in code review | A dependency checker in CI |
| Extract a microservice to fix a tangled module | Draw the module boundary first |

<!-- skill: api-compatibility -->
---
name: api-compatibility
description: Use when changing anything a client already depends on - a public API response, an event schema, a library signature, a CLI flag - "rename a field", "remove a field", "version the API", "is this a breaking change" - or when producers and consumers are not deployed together
---

# API Compatibility

## Overview

A published contract is changed by adding, never by renaming or removing in place. Old consumers must keep working against the new producer, and new consumers against the old producer, until a stated deprecation window ends.

```
v1 field kept --> new field added --> consumers migrate --> window ends --> old field removed
```

Applies to HTTP APIs, events, library interfaces and command-line interfaces alike. Write the schema in the format the project already uses (OpenAPI, protobuf, JSON schema, typed interfaces).

## When

| Change | Compatible? | Do |
|---|---|---|
| Add an optional field or a new endpoint | Yes | Just add it |
| Add a required request field | No | Make it optional with a default |
| Rename or remove a field | No | Add the new, deprecate the old, remove after the window |
| Change a field's type or meaning | No | New field with a new name |
| Add an enum value | Only if consumers tolerate unknown values | Check; otherwise a new field |
| Change an error code or status | No | Treat as a contract change |

## The shape

1. **Additive changes in place.** New optional fields, new endpoints, new event types.
2. **Never rename, retype or change meaning.** Add a new field with the new name. Populate both. Mark the old deprecated in the schema and the docs with a removal date.
3. **Tolerant reader on the consumer side.** Ignore unknown fields. Treat unknown enum values as a defined "other". Do not fail because something new appeared.
4. **Deprecation window**: stated, visible (a header, a changelog entry, a schema annotation), and long enough for every consumer's release cadence. Measure usage of the deprecated field before removing it.
5. **Versioning as a last resort**, when a change cannot be made additive. Version by path or header, keep the old version running for the window, and announce a sunset date.
6. **Events follow the same rules**, with longer windows, because consumers lag and may replay old events. A schema registry or checked-in schemas with a compatibility check in CI.
7. **Internal services follow the same rules** whenever they are not deployed atomically together. Only code deployed as one unit may break freely.

## Limits

- Pre-release or single-consumer contracts deployed together can change freely. Say so where the contract is defined.
- A version that lives forever is a second product. Every version has a sunset.
- Compatibility costs: duplicated fields, translation layers. Budget for the removal step or the debt stays.

## Test

Contract tests: the recorded expectations of each consumer run against the new producer. An old client fixture parses the new response. The schema compatibility check in CI fails on removals and type changes. For events, old serialised payloads still deserialise.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Rename a field and bump a version number | Add the new field; deprecate the old |
| Consumer fails on an unknown field or enum value | Tolerant reader |
| Deprecation with no date and no usage measurement | Date, header, metric |
| Internal API broken because "we deploy together" when you do not | Same rules as public |
| Required field added "because every client sends it" | Optional with a default |
| Breaking change to an event because old consumers are "done" | Replays make old consumers permanent |

<!-- skill: observability -->
---
name: observability
description: Use when adding logging, metrics or tracing - "add logging", "we can't tell what happened", "trace this request", "add a metric", "the logs are noise" - or when deciding what to record at a boundary and at what level
---

# Observability

## Overview

Record one structured event per unit of work with its outcome and duration, carry one correlation id through everything that work touches, and measure rate, errors and duration for every endpoint and every dependency. The recording code is a `decorators` on the interface; this skill says what it records.

```
edge: correlation id created --> handler event --> outbound call event (same id) --> job event (same id)
metrics: requests, errors, duration  per endpoint and per dependency
```

Write it with the logging and metrics libraries the project already uses.

## When

| Place | Record |
|---|---|
| Inbound request or message | One event: operation, outcome, duration, correlation id, caller identity |
| Outbound call to a dependency | One event: dependency, operation, outcome, duration, correlation id |
| Background job | One event per run: job, outcome, duration, items processed |
| Business event (order placed, payment failed) | One event at info with the domain ids |
| Steps inside a function | Nothing, unless debugging a specific problem, and then at debug |

## The shape

1. **Structured events**: key-value fields, not formatted sentences. A fixed event name plus fields a query can filter on.
2. **One event per unit of work**, emitted at its end with outcome and duration. Not a narrative of "starting", "fetched", "done".
3. **Correlation id** created at the edge if absent, carried in context, sent on every outbound call in the header the protocol uses, and written on every event and error. Trace spans carry it when tracing is in place.
4. **Levels mean something.** Error: a human must look. Warn: degraded but handled (a retry succeeded, a fallback was used). Info: a business or boundary event. Debug: off in production.
5. **Never log secrets or personal data.** Redact by allowlist of fields, not by blocklist of patterns.
6. **Metrics**: requests, errors and duration (as a histogram) per endpoint and per dependency. Labels from a small fixed set. Never an id, email or free text in a label.
7. **Alert on symptoms** the user feels (error rate, latency percentiles, queue age), not on causes (CPU, a specific log line).
8. **Implement at boundaries** as decorators on your interfaces, one for logging, one for metrics, wired at the `composition-root`, outside `resilience` retries if you want one event per request.

## Limits

- Logging everything is cost and noise, and hides the events that matter. Each event earns its place.
- Unbounded label cardinality degrades or breaks the metrics store. Check every label's possible values.
- Errors already recorded by the boundary decorator are not logged again in every layer they pass through. Attach context and re-raise.

## Test

The logging decorator emits the event with the expected fields and outcome, for success and for an inner error, which still reaches the caller. Redaction removes the fields it should. The correlation id set at the edge appears on the fake outbound call. The metrics decorator records one observation per call with the expected labels.

## Common mistakes

| Mistake | Do instead |
|---|---|
| `log.info("Processing order " + id)` at each step | One structured event per unit of work |
| Same error logged at every layer | Record once at the boundary; add context and re-raise |
| User id or request path as a metric label | Fixed low-cardinality labels; ids go in events |
| No correlation id, or one not propagated | Create at the edge, carry in context, send downstream |
| Secrets redacted by regex | Allowlist of fields |
| Alert on a log line | Alert on error rate and latency |

<!-- skill: architecture-decision-records -->
---
name: architecture-decision-records
description: Use when a design choice has alternatives and consequences others will live with - "why did we choose", "should we use X or Y", "document this decision", the same debate recurring in reviews - or when a past decision is being revisited or reversed
---

# Architecture Decision Records

## Overview

An architecture decision record is a short, numbered file that captures one decision: the situation, the options, what was chosen and what it costs. It is written when the decision is made and never edited after acceptance; a later decision supersedes it.

```
docs/adr/0007-outbox-for-order-events.md
Status --> Context --> Decision --> Alternatives --> Consequences
```

Write it in Markdown in the repository, in the location the project already uses for docs.

## When

| Situation | Write one? |
|---|---|
| Choice between approaches with lasting consequences (database, messaging, module split, a pattern adopted repo-wide) | Yes |
| The same question comes up in a second review | Yes, to end it |
| A past decision is being reversed | Yes, superseding the old one |
| A local, reversible choice inside one module | No |
| A full design document is needed | That is a design doc; the ADR records the decision it produced |

## The shape

1. **One file per decision**, sequentially numbered, title as a short noun phrase of the decision: "0007 outbox for order events".
2. **Status**: proposed, accepted, superseded by NNNN, or deprecated. Accepted records are not edited.
3. **Context**: the forces at play, in a few sentences. What problem, what constraints, what we knew then.
4. **Decision**: what was chosen, stated plainly, in one or two sentences.
5. **Alternatives considered**: each with the reason it was not chosen. This section is what stops the debate recurring.
6. **Consequences**: what becomes easier, what becomes harder, what work it creates, what must be revisited and when.
7. **Links**: the pull request that implements it, the records it supersedes or relates to, and a reference from the code or README where the decision is visible.

Keep it to one page. If it needs more, the design doc is the place and the record links to it.

## Limits

- Not a changelog, not a design doc, not a task list.
- An unrecorded decision is still a decision; writing it down later is allowed and should say so in the context.
- A record nobody can find does nothing. Keep them in one folder with an index, and link from the code they affect.

## Test

There is no automated test. The review checklist asks: does the change implement a decision that should be recorded, and does the pull request link the record.

## Common mistakes

| Mistake | Do instead |
|---|---|
| Editing an accepted record when the decision changes | A new record that supersedes it |
| Only the decision, no alternatives | Alternatives with reasons; that is the valuable part |
| A record for every small choice | Only choices with lasting consequences |
| Records in a wiki nobody opens | In the repository, linked from the code |
| Consequences section lists only benefits | Say what gets harder |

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
' engineering-skills.md
```
