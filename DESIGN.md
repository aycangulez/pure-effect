# Design

Where this file and `CLAUDE.md` disagree, `CLAUDE.md` is right; fix this file.

This file explains why Pure Effect works the way it does. `CLAUDE.md` holds the rules for changing the repository; this file holds the reasons behind them: how each part works, what broke before it worked that way, and the full case for every settled decision. Read the section for a part before changing how it works, and add the reason for a new rule or decision here.

Each section starts with what holds, then how it works, then why. The why is often a bug or an experiment that went wrong, told in a sentence.

## Contents

- [Overview](#overview)
- [Primitives](#primitives)
- [Composition and the flow's input](#composition-and-the-flows-input)
- [The interpreter](#the-interpreter)
- [Hooks and `configureEffect`](#hooks-and-configureeffect)
- [Recording and replay](#recording-and-replay)
- [TypeScript](#typescript)
- [Reference integrations](#reference-integrations)
- [Settled decisions](#settled-decisions)
- [Tests](#tests)
- [Tooling and house rules](#tooling-and-house-rules)

## Overview

Pure Effect is a zero-dependency effect system for JavaScript implementing the "Functional Core, Imperative Shell" pattern. Business logic returns plain data instead of executing side effects, so it can be tested without mocks.

A flow is inert data until the interpreter walks it. That is what lets a recorded run be fed back through the interpreter with no I/O at all.

Control structures stay in pipeline functions, and have since the first version: in a pipeline, an `if` or a loop never wraps a Command. Each decision sits in a function that receives one value, and control that spans I/O is a node, a `Parallel` or a `Retry`. Languages that let control span an effect, as Haskell's do-notation does, rely on a compiler that keeps the code between steps pure; JavaScript cannot, so each decision is kept where that boundary is visible, and every decision is a place a test can start. `effectGen` is the one exception, made deliberately for developers coming from `async`/`await`: its body may wrap `yield*` in an `if` or a loop. Three things keep that safe: the body can yield only Effects, a body that asks for different steps when it runs again is refused, and a step that stops the flow runs the body's `catch` and `finally` while refusing any recovery. [Generator flows, judged by least surprise](#generator-flows-judged-by-least-surprise) gives the case.

Everything is in `index.js`, and `index.d.ts` declares it.

## Primitives

| Export | Shape | Purpose |
| --- | --- | --- |
| `Success(value)` | `{ type: 'Success', value }` | Wraps a successful result |
| `Failure(error)` | `{ type: 'Failure', error }` | Stops the pipeline |
| `Command(cmdFn, nextFn, meta)` | `{ type: 'Command', cmd, next, meta }` | Defers a side effect for the interpreter; `meta.name` sets the Command's identity |
| `Ask(nextFn)` | `{ type: 'Ask', next }` | Reads the `context` passed to `runEffect` |
| `Retry(effect, options)` | `{ type: 'Retry', effect, options, next }` | Runs a tree again after an I/O fault; a per-use `onExhausted` runs a fallback when every attempt has failed |
| `Undo(effect, undo)` | `{ type: 'Undo', effect, undo, next }` | Runs a step and keeps the step that undoes it, which runs when the part of the run it is in ends in a `Failure` |
| `Parallel(effects, next?, options?)` | `{ type: 'Parallel', effects, next, options }` | Runs trees at the same time; the first branch to fail cancels the others unless `settled`; `limit` caps how many run at once |
| `effectPipe(...fns)` | n/a | Composes steps into a pipeline through `chain` |
| `runEffect(effect, context, callConfig?)` | async | Runs a flow; a per-call `callConfig` merges over the installed hooks, or replaces them under `inherit: false` |
| `configureEffect(...configs)` | n/a | Adds a layer of process-wide hooks (`onStep`, `onRun`, `onBeforeCommand`, `onUndoFailed`, `onUndoStart`) and returns a function that removes it |
| `observer(listeners)` | n/a | Builds a configuration of hooks that only watch, whose throws go to `onError` and never to the run |
| `commandName(command)` | `string` | Returns a Command's identity, so a test walking a flow checks a step by the rule a trace uses |

### Defaults and argument shapes

- `Command`'s `next` defaults to `(result) => Success(result)`, since most Commands pass their result straight through. `Parallel`'s defaults to `(values) => Success(values)`.
- `Parallel`'s second argument is `next` or the options, whichever it looks like, so `Parallel(effects, { limit: 5 })` needs no placeholder. `replayEffect` tells a `Resolver` from a trace by `typeof` in the same way.
- `undefined` or `null` in that position is a skipped `next`, so options passed third still count. They were once dropped, which ran a settled batch with no limit and let one failure cancel it.
- A third argument after the options throws, since nothing reads it. In the billing experiment, `Parallel(effects, { limit: 1 }, next)` ran without its `next`, and only TypeScript refused it.
- A fourth argument throws for the same reason. Until October 2026 only the third was checked, so `Parallel(effects, next, options, extra)` was accepted (found by a DX experiment).
- `Retry` counts its `retries`, the tries after the first, so `retries: 2` makes at most three calls. The option was `attempts` until 0.20.0, which counted the same thing under a name that read as the total, so `attempts: 2` looked like two calls and the exhaustion's `attempts` needed a note saying the steps ran one more time than it. The check that refuses a name an option does not have refuses `attempts` and names `retries`, so old code fails as the flow is built rather than retrying a different number of times.

### Composing without combinators

The `Composing Larger Flows` section of `guides/writing-flows.md` shows the patterns the primitives already support: branching into sub-pipelines, joining `Parallel` results, and small local joins, written as named steps, that carry a minimal value shaped for their purpose. That is why no combinators were added for them.

Its advice against a growing accumulator object is bug avoidance, not taste. An accumulator hides which step depends on what, lets stale fields outlive the steps that produced them, and widens what carries PII. Keep the examples threading minimal values.

### Command identity

A Command's identity is `commandName(eff)`: a non-empty string `meta.name`, else `cmd.name`, else `'anonymous'`. Trace entries are keyed on it, replay matching compares it, and telemetry spans are titled with it. That is why it is one function.

- It is exported for tests. Before, tests read `cmd.name`, which is empty for an inline arrow named through `meta.name`, so such a step could be checked only by copying the rule into the test.
- It throws an `EffectTypeError` for anything but a Command. A walk that reached a `Failure` otherwise reported a `TypeError` about reading `name` off `undefined`.
- `meta.name` exists because `cmd.name` alone made recording depend on syntax. An inline arrow recorded as `'anonymous'`, and a minifier that mangles names renamed every step, both silently. `cmd.name` stays supported, and it is what the examples use.
- The examples name a Command by its function, as in `const cmdFindUser = () => db.findUser(email)`, because a named function is a first-class value and a string is not. The maintainer's reason: a misspelt reference fails where it is written, an editor finds and renames it, and the `cmd` prefix keeps the call apart from the step that decides on its answer, as `cmdFindUser` is from `ensureEmailAvailable`. `meta.name` is for where a function name cannot be kept, an inline arrow or a minified build. The name is still a string at runtime, in traces and in `answers` tables, so renaming a Command changes the flow a recorded trace replays against; and the function is local to its step, so a test names it as a string.
- A replay refuses a Command with no name of its own, neither `meta.name` nor a function name (`ownName`), with a `ReplayError` that names its path. A replay tells steps apart by name, so two unnamed Commands that traded places replayed as a `Success`, each handed the other's recorded result. `timeTravel` and the recording example only warned, and all four TypeScript readers in the sixth October 2026 DX round still named it; the README's own first rule showed an inline arrow. A refusal when the Command is built was weighed and dropped: it breaks live runs, refuses a shape the primitives otherwise accept, and misses a minifier, whose mangled names are not `'anonymous'`. Replay is the one place anonymity does harm, so it is refused there, which is also where a resolver-driven test runs, and a live run is unaffected. An explicit `meta.name: 'anonymous'` counts as a name, so a trace recorded while the Command was unnamed still replays. `replayEffect` hands the check to the interpreter as `unnamed`, as it hands `noContext`, and `runCommand` raises it before `onBeforeCommand`.
- `meta` is not checked. It belongs to the user, whose hooks read whatever keys they put on it, so a `meta.name` that is not a non-empty string is ignored, and the Command falls back to `cmd.name`, rather than refused. An October 2026 DX experiment flagged the silent fallback; the maintainer kept it, and the README states it.
- `meta` can come second when a Command has no `next`: `Command(cmd, { name })`. `next` is a function, so an object in its place can only be `meta`. It went third only, after an `undefined`, and from September 2026 an object second was refused with a message naming that form, since a Command then ran and its run rejected with `effect.next is not a function`. Seven agents across three October 2026 DX rounds called `Command(cmd, undefined, { name })` awkward, mostly for `Parallel` branches built by one function. Accepting it changes no working code, since the form threw. The types take `CommandMeta` in `next`'s place rather than adding a third overload, so a mistake in `next` still reports two overloads. A Command given `meta` both second and third throws.

The docs show two shorter forms where they first teach a Command and the context: naming a Command where it is built, and reading the context once in a generator flow with `yield* step(Ask())`. Both already worked. In the November 2026 rounds every agent wrote the two-statement wrapper instead, 20 to 40 times each, and one wrote twelve `Ask` wrappers, since those were the forms the README's examples used. In December 2026 the guides' long examples moved to the first form wherever a Command's plumbing is not the point, and each test moved to a block of its own after the code it tests, so no block in them runs past 25 lines. A `commands(service)` helper that builds a named Command per method was weighed in the same month and left for a separate decision: it removes the wrapper in a generator flow, and in a pipeline only if `Command` also takes a built Command and a `next`.

## Composition and the flow's input

### `chain`

`chain` (internal) connects a node to the next pipeline step.

- `Success` passes its value on, and `Failure` stops.
- `Command`, `Ask`, `Retry` and `Parallel` get one `next` that continues into the step. A `Command` is rebuilt through its constructor, which checks the function of one built by hand, as the flow is built; the others are copied with the new `next`, carrying `Retry`'s `effect` and `Parallel`'s `effects` over untouched. Each type once had a case of its own that built the same `next`, and `Ask` went through its constructor and `Retry` and `Parallel` through a spread, by the order they were added rather than by design.
- It checks what each step returns. That is the only place the step's name (`fn.name`) is known, so it is where the useful error message comes from.
- It checks `effect == null` before reading `.type`, so a missing return is named rather than thrown as a bare `TypeError`.
- A loop that recurses through `effectPipe`, as `poll = (n) => effectPipe(fetch, (s) => (s.done ? Success(s) : poll(n - 1)))(n)` does, takes time in proportion to its length, as one through a Command's `next` does: 200,000 levels took about 100 ms, twice the loop through `next`. It was quadratic, and overflowed the stack at 20,000 levels, while `effectPipe` ended in the identity pass that stamped the flow's input, since that pass wrapped each level's tree once more. That was left alone as rare, until removing the pass ([A `Failure` carries only its error](#a-failure-carries-only-its-error)) fixed it. A test in `Core` runs 50,000 levels with a `Retry` around each fetch, the shape a paged loop needs, since a `Retry` around a Command whose `next` continues the loop would repeat every later page.
- It carries the stop listeners `effectGen` registers. `chain` takes an optional fourth argument, `onStop`; each node it copies keeps the original's listeners plus its own, innermost first, in the private `stopListeners` map. When a `Failure` passes a continuation that has a listener, `chain` calls it, and when a copied node itself stops the flow (a Command that throws, a `Retry` or `Parallel` that ends in a `Failure`, a cancelled branch), `execute`'s `stopAt` calls its listeners. The two ends are exclusive for a given node, so each waiting generator hears of a stop once. A node a cancellation skipped also tells the flows built inside it, through `stopSkipped`, since a `Retry` or `Parallel` that never ran holds bodies already open at their first step. Under a scope a branch's throw cancelled, `stopAt` tells no one, since the run is about to reject: a sibling's `catch` once swallowed its stop and replaced the real error with its own. `copyRoot` keeps the listeners when `effectPipe` or `effectGen` copies a root for `flowInputs`; a copy made any other way loses them, and the generator waiting on it is then left without its `catch` and `finally`, though the outcome is unchanged.

### The flow's input reaches `onRun`, not the outcome

A `Failure` holds only its error, untrimmed, since a test and a developer both need all of it. No node and no outcome carries the input a flow was called with. `effectPipe` and `effectGen` record it in a private `WeakMap`, `flowInputs`, keyed on the root they return. `interpret` hands it to `onRun` as `run.initialInput`, which is where a hook-based recorder reads it, and `recordEffect` reads it there for its trace.

- The key is a copy of the root. The last step can return an object other flows share, such as a `Failure` kept in a constant, and keying on that would hand one run's input to another run's recorder.
- A nested pipeline's root is a new object, built by the outer `effectPipe`, so `onRun` gets the input of the flow that was called rather than a sub-pipeline's.
- Only `effectPipe` and `effectGen` record an input. A flow whose root is a bare `Command`, `Ask`, `Retry` or `Parallel` has none, so neither a hook-based recorder nor `recordEffect` records one. Nor has one built by `effectGen` and then wrapped in a `Final`, `Retry` or `Parallel`, and the flight recorder's warning says so, since agents who saw it had used `effectGen` already. `REFERENCE.md` says to wrap such a flow in a one-step pipeline, since nothing can recover an input that only a closure holds.
- Anything that wraps `onRun` passes `initialInput` and `context` on, as `chainHooks` does, or a recorder inside it stores neither.
- A flow takes one input. `effectGen` refuses a generator function that declares more than one parameter, since only the first value is recorded and every run after the first builds the flow again from it, so a second parameter could only be `undefined`. In the second DX round, a webhook worker written as `function* (batch, { limit })` silently ran with the default `limit`, and took bisecting to diagnose. The check is on the definition, not the call: `list.map(flow)` passes an index and the list as well, and the loop recipe maps a list onto a flow, so refusing extra arguments at the call would break it. `effectPipe`'s steps are not checked the same way, since a step is often a helper shared with callers that pass an optional second argument; `REFERENCE.md` states the one-input rule instead. TypeScript already refuses a body with two parameters.

Every `Failure` used to carry the input; [A `Failure` carries only its error](#a-failure-carries-only-its-error) gives the case for moving it.

### PII

PII control is split. `redact` is the single mechanism for a trace, and the shell owns what reaches logs. A `Failure` holds no input, so what a log of one can leak is whatever its error quotes, such as the key a duplicate-key error names.

## The interpreter

`runEffect` is a thin public wrapper over the private `interpret`, which `replayEffect` also calls.

`interpret` resolves the hooks for the run and builds its `Runtime`: the context `Ask` reads, `fastRetry`, the two hooks a step calls, `onStep` and `onBeforeCommand`, `onUndoFailed`, which `rollback` calls, and `onUndoStart`, which `decideStart` calls, with `undoDecision` in a replay. `execute` walks a subtree in a `while` loop. It resolves `Ask` and `Undo` itself and hands every other node to `runRetry`, `runParallel` or `runCommand`. Each returns a `Success` carrying the value for the node's `next`, or the `Failure` or I/O fault that stops the subtree. `onRun` wraps the whole run once, `Retry` attempts included.

Each of those functions stands on its own and takes the `Runtime` as its first argument. Until October 2026 they were nested inside `interpret`, which made it a 370-line closure whose six functions could be read only together, and in which three different things were named `run`. What they shared from the closure was only those four values, so passing them in costs one argument and shows each function's whole input.

The loop's condition, `isPending`, reads the type as `value?.type`. So a continuation that returned `undefined` reaches the `EffectTypeError` at the end of `execute` instead of throwing from the condition.

### Three kinds of failure

This distinction answers a family of bugs, and most of what follows depends on it.

| Kind | What it is | What happens |
| --- | --- | --- |
| **Abort** | A `Failure` a step returned | The flow has decided, and the shell acts on it |
| **I/O fault** | A throw from a Command's function | `Retry` exists for this |
| **Harness error** | An `EffectTypeError`, a replay fault, or a throw from a continuation or a pure step | Not an outcome: `runEffect` rejects with it, or the call that builds the flow throws it, for a step before the first Command |

Without the distinction, `Retry` re-ran a lookup whose answer could not change, wrapped a domain error in an exhaustion it had nothing to do with, and let `onExhausted` answer a deliberate abort.

How it holds:

- An I/O fault is an internal state, `{ type: 'IoFault', error }`, which only `execute` and its per-node functions return. It becomes a plain `Failure` wherever it would reach user code: at the `runEffect` boundary, and in the outcomes a settled `Parallel` hands `next`.
- So every `Failure` user code holds is plain data, and whatever a step returns is an abort.
- A continuation cannot forge a fault, since the loop accepts only the six public types.
- **Keep provenance out of anything user code can hold.** It was once a hidden symbol on the `Failure`, and composition kept or dropped it depending on the pipeline's shape.

The rule underneath is the README's: a domain outcome is returned, never thrown. A `cmd` function that throws a business error has told the interpreter it was an I/O fault, and the interpreter acts on that.

### Where a throw comes from

`runCommand` has two regions, and `next` runs outside both, because a throw means something different in each. The `Where a throw comes from` suite pins each region.

- A throw from `onBeforeCommand` is an abort. A veto stops the flow; the I/O did not fail.
- A throw from the step runner is an I/O fault, unless the Command's function had already succeeded, which `op` records. A throw after that is a bug in an `onStep` hook and rejects the run, since retrying would repeat work already done. A telemetry exporter failing after a charge went through once charged the card on every attempt.
- A hook that throws without calling `op` is still a fault. That is how replay reports a recorded error, and how a circuit breaker written as a hook refuses a call. So in a `hooks: true` replay, a hook that throws after a replayed step counts as a fault, which is harmless, since nothing executes.
- A throw from `next` rejects the run. `next`, with every pure step it reaches up to the next Command, runs in `execute` after `runCommand` has returned, like any other continuation.

A hook can also lose the Command's result:

- A hook that calls `op` and returns `undefined`, when the function returned a value, rejects the run with a `TypeError`. A metrics hook that forgot its `return` turned a found user into `undefined` and saved a duplicate account. A recorder inside it held the real answer, so the trace contradicted production.
- Only `undefined` is refused, so a hook that returns a copy still works. A hook that never called `op` is not checked, since that is how replay answers.
- A hook that returned `undefined` while the Command was still running is waited for, and the step is judged as though the hook had awaited `op`. The check once ran the moment the hook returned, so a hook missing its `await` as well as its `return` passed every slow Command off as `undefined`. In a DX experiment that saved a duplicate account with nothing reported.
- Only `undefined` waits, so a hook that returns its own value without waiting, such as a timeout with a fallback, is not held up.

Two details hold the regions apart:

- A harness error carries the `harnessError` symbol, always on an `Error` the library created and never on flow data, so both catches rethrow it.
- `op` is async, so a hook always gets a promise, even for a synchronous function, as the `StepRunner` type and the README's "must `await op()`" promise.

`trackCalls` builds `op` and keeps what its calls did: the latest call, whether it is still running and whether it succeeded, and the last value a call returned. The check for a lost result runs inside the step runner's region, where the function has already succeeded, so the `TypeError` rejects the run as any hook bug there does. Until October 2026 `runCommand` kept that record in six mutable variables of its own, with the check after both regions, and its three regions could not be read apart from the bookkeeping.

### Malformed flows

A malformed flow is a bug and throws. A Command that rejects is a domain outcome.

- Messages name the source and the likely mistake. `asEffect` and `effectTypeError` reject anything that is not an Effect, and `describeValue` names the likely mistake: a missing return, `null`, an `async` step (named as a Promise and pointed at a Command), a flow passed without its input, or an unrecognised `type`.
- A bad return names the node whose `next` returned it. `nextOf` names a Command by `commandName` and any other node by its type, which `chain` and `execute` both know. The message used to say only "A continuation" or "The flow", which left both DX rounds searching every `next`.
- The constructors check their own arguments as the flow is built, with `describeArgument`, so a mistake is reported before the I/O it would have run. `describeArgument` calls a missing argument `undefined` rather than a missing return, and names an Effect in the wrong place by its type. Before, `Command(db.findUser(email))` ran the query while the flow was built and was then retried as an I/O fault, and `Command(fn, { name })` charged the card before rejecting with `effect.next is not a function`.
- A `null` next counts as omitted in `Command`, as in `Parallel`.
- A Command node whose `cmd` is not a function, which only a node built by hand can be, is refused by `runCommand` before its interceptor runs. Calling it threw a `TypeError` inside the step runner, which counted as an I/O fault, so a `Retry` around a hand-built `{ type: 'Command', cmd: 5 }` retried a malformed flow and reported an exhausted outage; a DX experiment found it in October 2026.
- An `options` argument refuses anything but an object, a name its function does not read, and a value it cannot use (`checkOptions`), and a constructor refuses all three as the flow is built. `null` counts as no options, as it always did for `Retry` and `Parallel`. Until October 2026 only the options inside were checked, so `recorder(42)` ran with every default, and a `null` threw a bare `TypeError` reading the first option. An unread name used to run with the default, and nothing said so. In the DX experiments, `{ concurrency: 4 }` (p-limit's name) ran with no limit, and `{ settle: true }` ran fail-fast. Agents borrow a name from a neighbouring API more often than they misspell one, so a check on values alone missed the commoner mistake.
- Values were checked only for `Retry`, only when it ran, and as a plain `TypeError`, and most other values not at all: `settled: 'false'` ran a batch settled, `maxEntries: null` compared as 0 and recorded nothing, `stack: 'no'` recorded stacks, and `replayEffect`'s `hooks: 'false'` was refused as `callConfig.inherit`, a name the caller never wrote. Each function now lists a rule for every option it reads, a test and the words for what passes, or `null` for one that takes anything. A new option gets a rule there, or the function refuses it. A constructor's refusal is an `EffectTypeError`, and the others' a `TypeError`.
- `malformed` builds every `EffectTypeError`. It attaches a handler to a native `Promise` it reports, so a throwing async step does not crash the process after the caller has caught the error. Only a native `Promise`, because calling `then` on a Knex or Mongoose query builder runs the query.

### Retry

Options:

- Per-use, merged over `retries: 3`, `delay: 100` and `backoff: 1`. An option set to `undefined` keeps its default, since that is how an absent config key arrives.
- Checked as the `Retry` is built, with the names: `retries` must be a positive integer, `delay` and `backoff` finite numbers of 0 or more, and `onExhausted` a function. An undefined `backoff` once made every wait after the first `NaN` milliseconds, which is no wait at all, and an `onExhausted` given the fallback Effect rather than a function returning it meant no fallback.
- `delay` is a number, or a function of what the last attempt threw and the number of the attempt about to run that returns the wait (`retryWait`). See [A `delay` function](#a-delay-function).
- A wait is capped at 2^31 - 1 ms, the longest `setTimeout` holds (`delayFor`). A longer one overflowed and fired after 1 ms, so a DX experiment's `delay: 1000, backoff: 10` retried at once by its eighth attempt. The cap is applied to each wait rather than refused as the `Retry` is built, since `backoff` grows the wait past any `delay` that passes.
- A wait of 0 ms takes `setImmediate` where the runtime has one, and a timer where it has none, as in a browser (`callAfter`). Node holds a timer of 0 ms for a millisecond, and a replay waits 0 ms before each attempt (`fastRetry`), so every replayed attempt cost a millisecond: in a November 2026 measurement on one machine, replaying a `Retry` with two retries took 2.4 ms where replaying a Command that throws took 0.03 ms, and takes 0.08 ms now. The wait is kept rather than skipped, and is not a microtask, because both `setImmediate` and a timer let everything already under way run first, which is what lets the other branches of a `Parallel` replayed by timing run on while a `Retry` waits. With a microtask a sibling reached different steps before a `Retry` gave up in three of five probes, and with no wait one replay ended in the exhaustion where it had ended in the sibling's failure; a test in `test/retry.js` now pins that, which none did. A live `delay: 0` takes `setImmediate` too, so it no longer runs in turn with the caller's own timers of 0 ms, which is a breaking change nothing reports. Limiting the change to replays was weighed first and would have kept that order, but it leaves `test/fuzz.js` hopping on timers, a millisecond each; see [Tests](#tests).
- They were checked only when the `Retry` ran, a leftover of global retry options, which merged in at run time. A bad value was then reported after the Commands ahead of it, as a `TypeError`, where a misspelt name was an `EffectTypeError` as the flow was built. A `Retry` built inside a `next` is still checked only when that `next` runs, as its names are, since that is when it exists.
- The `Retry` keeps a frozen copy of the options it checked, so they cannot change before it runs: a changed `retries: 0` would make `onExhausted` a free catch. `Parallel` keeps its `limit` and `settled` the same way. Until October 2026 a node kept the caller's own object, and the options were checked again on every run, since the caller could change that object after building the node. A node built by hand, without its constructor, is not checked, as no other part of one is.

Outcomes:

- An abort passes through at once, unretried and unwrapped, and `onExhausted` never sees it.
- An I/O fault is retried. When attempts run out, the result is `{ retryExhausted, lastError, retries }`, itself an I/O fault, so an enclosing `Retry` retries this one.
- `onExhausted` runs a fallback Effect under the retry's `f` path prefix. Its success feeds `next`, its failure propagates unwrapped, and it never starts in a cancelled branch.

**Each attempt runs the entire wrapped tree again**, including Commands that already succeeded. A Command's `next` is part of that tree, so `Retry(Command(cmd, next))`, where `next` continues the flow, wraps everything downstream. A booking saga with two such nested retries charged a card nine times. The rule is that a retried Command keeps its default `next`, and the branching happens in a later pipeline step, as the README, the JSDoc and the second `Documented sharp edges` test say.

Catching and retrying are alternatives. A miss caught inside the `cmd` function and returned as a value is an abort, so a `Retry` around it makes one call and never tries again. `guides/failures.md` says to catch when the flow should handle the outcome as data, and to let it throw when `Retry` should act on it, which since November 2026 includes deciding with `retryIf` not to try it again.

### A `delay` function

The maintainer's choice, made in November 2026 after a DX round. Until then `delay` was a number only, and a function given as one threw with the advice to return the server's answer as data and wait in a Command. An agent building webhook delivery followed that advice and wrote the whole delivery as a `for` loop with a sleep Command, about 35 lines, and used `Retry` for nothing but its plain fetches. A second agent asked for the same thing. The pattern in the README was one paragraph with no code, and it moved the retry out of the one node built for it.

- The function gets `(error, attempt)`: what the last attempt threw, which for a `Retry` around another is the inner one's exhaustion, and the number of the attempt about to run, numbered as in its path, so `1` is the first retry.
- It replaces `backoff` and is refused beside one as the `Retry` is built. A `backoff` that silently did nothing would read as a wait that grows.
- It is the caller's code and no I/O, as `onExhausted` is. A throw from it rejects the run, and so does an answer that is not a finite number of 0 or more, as an `EffectTypeError` from `malformed`. Counting either as an I/O fault would let an enclosing `Retry` retry a bug, and treating a bad answer as no wait would call a rate-limited server back at once, which is what a `NaN` wait once did.
- A replay does not call it, since `fastRetry` replaces waiting and the function is part of the wait. Calling it would hand it the error as a trace holds it, a copy with no `Response` or headers, so a function that reads those would reject a replay of a run that went well. Under `fastRetry: false` a replay waits, and so calls it with that copy.
- A cancelled branch does not call it either, since that branch waits for nothing and makes no further attempt.
- The Command's function still decides what is retried, by throwing or returning. A predicate (`retryIf`) was raised in the same round and left for a separate decision, since it changes what an unretried throw becomes.

### `retryIf`

The maintainer's choice, made in November 2026, knowing it moves the ceiling [No catch](#no-catch) set. Until then the only way to retry some errors and handle others was to catch inside the Command's function, return the ones the flow handles, and rethrow the rest. Four DX rounds that month showed what that cost:

- The classification sat in the one place a walk or a replay never runs. One agent declined to write it for that reason and left a 404 retried four times.
- A hook saw a declined card or a refused request as a call that worked, since the function returned it. Three agents wrote hooks that read fields off results to tell.
- The flight recorder's default `keep` missed such a run, for the same reason.
- A retry predicate was asked for six times, three times as a must-have, and all four agents who wrote the same tasks in plain `async`/`await` put one in their own retry helper unasked.

How it works:

- `retryIf(error, attempt)` takes what `delay` takes: what the last attempt threw, and the number of the attempt about to run. `true` tries again and `false` gives up.
- Giving up takes the path exhaustion takes: `onExhausted` runs if there is one, and otherwise the result is the exhaustion, an I/O fault an enclosing `Retry` decides on in turn. A second option for "the errors the flow handles" was not added, since `onExhausted` already receives `lastError` and returns any Effect.
- `retries` in the exhaustion is the retries made, which is the option's value when the attempts ran out, so nothing that read it before changes. It is how a fallback tells giving up from running out.
- An answer that is neither `true` nor `false` rejects the run, as a throw from it does. A forgotten `return` would otherwise read as giving up on every error, with nothing to show for it.
- It is not asked after the last attempt, which is exhaustion whatever it would say, nor for an abort, which is never retried, nor in a cancelled branch, which makes no further attempt.
- A replay calls it, unlike a `delay` function, since it decides how many attempts the flow asks for. It gets the error as the trace holds it, a plain `Error` with its fields, so one that decides by `instanceof` gives up in a replay where the run tried again. That is documented and pinned in `Documented sharp edges`, not guarded, since the data cannot show which a predicate does.

`retries: 0` still throws, and catching inside the function still works for an outcome no `Retry` is involved in.

### Parallel

Order:

- Branches run through `runBounded`: `Promise.all` without a `limit`, and a pull-by-index worker pool with one, so results and paths follow array order either way.
- Under `limit: 1` the pool is a sequential loop that stops at the first failure, unless `settled`. That is how `Writing Loops`, in `guides/writing-flows.md`, writes a `for` loop in a pipeline: a step that gets the list, then a `Parallel` that maps over it. A test therefore pins the order branches start in, as well as the order results return.

Failure:

- By default, the first branch to fail, or to throw, cancels the others, and `next` is skipped. A failing branch's `Failure` is the result; a throw rejects the run once every branch has settled.
- Under `settled`, a failing branch cancels nothing, and `next` receives every branch's outcome as a plain `Success` or `Failure`, in array order. A throw still cancels the others and rejects the run: `settled` catches outcomes that were always possible, not mistakes.
- A failure `stopIf` stops on cancels the others, and `next` still gets every outcome, a cancelled branch's as the `ParallelCancelled` Failure. The undos follow the `settled` rule: a branch that did not succeed is undone before `next`, and the rest hand theirs on. The recorded decision is `{ cancelled: true, branch, branches, settled: true, failed }` with no `threw`, which no other settled run produces, so a replay reads a stop from it with no new field. See [`stopIf` stops a settled batch](#stopif-stops-a-settled-batch).
- `limit` and `settled` are per-use, since they describe the resource and the batch rather than the process. A limit never reaches a trace, since paths come from array index.

The step and its decision:

- The whole `Parallel` is one `onStep` step of type `'Parallel'`. Its `op` runs the branches and returns the decision, which branch if any cancelled the others, so the decision is recorded and a replay can hand it back. A hook must call that `op`, and the interpreter rejects with a `TypeError` when a hook returned without letting it run.
- A branch's throw is held until every branch has settled, and rethrown after the step returns, so the decision is recorded and no branch is left running unobserved.
- `runBranches` picks the rule for whether a settled branch cancels the others: when live, a throw, or a failure unless `settled`; when reproducing a recorded cancellation, nothing. It hands the rule to `settleBranches`, then either checks the recorded decision or builds one from timing.
- The branch that cancelled the others is tracked apart from the branches that failed because they were cancelled, so a cancellation never displaces the real error.

Undoing work: wrap a branch's step in `Undo` (see [Undo](#undo)). What follows is the fallback for an undo that cannot be made safe to run when there is nothing to undo, which `Undo` requires. A fail-fast `Parallel` drops the values of the branches that succeeded. So undoing one of them, such as refunding a charge when the stock ran out, is a settled `Parallel` whose `next` returns the undo steps and then fails. The README's `Running Effects in Parallel` section teaches it, since the checkout experiment left a charge nobody could refund. The undo steps run in a settled `Parallel` of their own too, the README's `undoAll`, because the earlier advice, `Parallel(undos, () => Failure(error))`, lost them: in an October 2026 DX experiment, the first undo to fail cancelled the rest and replaced the original error, and an undo that answered `{ ok: false }` was ignored, leaving a seat held. For the same reason, a Command under `Retry` whose failure needs an undo has its `onExhausted` return the failure as data, so the undo is written once, in the step after the `Retry`, rather than in both `next` and `onExhausted`. Since `Undo`, the guide's branch section wraps each branch in `Undo` and no longer teaches `undoAll`; see [No `undoAll` helper](#no-undoall-helper).

### Cancellation is a request

- Cancellation nests. Each `Parallel` has an `AbortController` linked to the enclosing one by `linkedScope`. Every runtime the library supports has `AbortController`, so nothing checks for it; a check that fell back to running every branch to completion could never fire, and mutation testing reported its optional chaining as equivalent mutants on every run.
- A cancelled branch starts no further Commands, checked in three places: at the top of `execute`'s loop; again once `onBeforeCommand` returns, since an interceptor such as a rate limiter can wait while a sibling fails (a charge once started 40ms after its branch was cancelled); and again before a `Retry` fallback.
- A retry backoff ends at once when its branch is cancelled, including one that starts on a signal that has already fired. That is the usual case, since a Command that honours the signal rejects the moment a sibling fails. `delayFor` checks `aborted` first, because a listener added to an aborted signal never runs.
- Stopping the Command already in flight needs its function to pass on the `AbortSignal` it is handed. That is why `cmd` receives the signal inside a `Parallel`, and no argument anywhere else.
- The signal goes only to a function that declares a parameter, `cmd.length > 0`. A parameter with a default value does not count toward `length`, so a function passed by name such as `nanoid(size = 21)` keeps its default inside a `Parallel`. Until October 2026 every function got the signal, so `Command(nanoid)` returned an empty ID inside a `Parallel` and a full one outside, a silent difference that depended on where the Command was composed. A plain first parameter the function treats as optional still takes the signal: that is the sharp edge that remains, documented, and TypeScript refuses it.
- A function that ignores the signal runs to completion, so a branch's first Command can still write after a sibling has failed, and a pinning test covers that. `Parallel` still awaits every branch before returning.
- The trigger is the first failure to finish, which is completion order. A synchronous throw beats a promise that rejects a microtask later, whatever their positions, and branches that fail without I/O finish in array order, which is pinned.

### Undo

`Undo(effect, undo)` pairs a step with the step that undoes it, as plain data. One rule covers it: **if the part of the run it is in ends in a `Failure`, its undos run, latest first, and the `Failure` goes on unchanged.** If that part succeeds, its undos are handed to the part around it, and the run, the outermost, drops them. It is not a catch: nothing recovers, and a flow ends as it would have without it. [`Undo` reverses "No undo node"](#undo-reverses-no-undo-node) gives the case for the node.

Boundaries. A boundary is a part of the flow that is undone as a whole when it ends in a `Failure`: the run, a `Retry` attempt, a `Parallel` branch, an `Undo`'s step, and, during a rollback, each undo.

- An `Undo` registers its undo with the boundary it is in before its step runs, so the undo also runs when that step fails.
- A boundary that ends in a `Failure` runs its undos latest first, one at a time, each to its end whatever the others do. A thrown call counts, since it is a `Failure` by the time it leaves a boundary.
- A boundary that succeeds hands its undos to the one around it.
- An `Undo`'s step that succeeds drops the undos inside it and hands on its own undo in their place, so a unit is undone as a unit and flows that use `Undo` compose. One that fails runs the undos inside it and then its own, which was registered first. That last undo is redundant when the inner ones cover the same work, and safe, since every undo must be.
- An undo is a boundary of its own. The undos it registered run if it fails and are dropped if it succeeds, never handed on, since handing them on would undo the undo.
- A `Retry` attempt that fails runs its undos before the `Retry` decides, and the `Retry` decides on the error the attempt failed with, whatever its undos did. An attempt that ends in an abort is undone the same way before its `Failure` leaves the `Retry`, since the rule is the same for every boundary; the first build handed those undos on, and a review caught it.
- In a `Parallel`, a branch that failed under `settled`, or that `stopIf` cancelled, is undone before `next`, branch by branch in array order, since the flow goes on. Every other branch hands its undos on in array order, finished or cancelled, so the order is the same in a live run and a replay.
- A cancelled branch starts no undo, and neither does a branch whose scope a throw has marked (`thrownScopes`), since the run is about to reject. An undo already running finishes, as a Command in flight does. One not yet started is handed on to the boundary around the `Parallel`, with its `failure` left unset.
- A generator flow's `finally` runs as the body stops, before the boundary around the flow runs its undos.
- What is inside an `Undo` is the tree it wraps, `next` included. That is the boundary a `Retry` attempt draws, with the same sharp edge (see [Sharp edges are documented, not guarded](#sharp-edges-are-documented-not-guarded)).

How it works:

- `execute` takes the list of the boundary its subtree runs in, `undos`, as `UndoEntry` records of `{ path, undo, value, failure }`. Its `Undo` case runs the step under `<n>d/` with a list of its own. On success it pushes the `Undo`'s entry onto the outer list; on failure it rolls the entry back below the step's own list, which is where an undo registered before its step sits. `runRetry` gives each attempt a list, `runParallel` each branch, and `interpret` holds the run's. No list lives on a node, so one flow value run twice at once undoes only each run's own work, which `test/undo.js` pins.
- `rollback(runtime, list, signal, handOn, boundary, failure)` pops each entry and asks `decideStart` whether to start it. A started entry runs its undo under `<n>u/` at once, with a list of its own for the undos the undo registers. A refused entry goes to `handOn` unrun, spliced in after whatever `handOn` already held, so it runs before those, and the boundary that runs it there keeps the order it would have run in here. `boundary` is the path prefix of the boundary that runs it, whose depth each decision's path carries.
- The `Undo` case hands `rollback` its failed step's list with its own entry first, `[entry, ...own]`, and the step's `Failure`, which the entry gets only if the first undo starts, so a unit handed on unstarted goes with its `failure` unset.
- `mayStartUndo(signal)` is the live decision: start, unless the boundary's scope is aborted or marked by a throw (`thrownScopes`). `decideStart` asks it, lets a replay's `undoDecision` replace it, and tells `onUndoStart`; see the decision record below.
- `interpret` is the run's boundary. A run that ends in a `Failure` runs what is left on its list, and a throw passes straight out with the list unrun.
- A throw from an undo function, an answer that is not an Effect (`asEffect` names `Undo`'s undo), and a replay fault during a rollback reject the run at once, leaving the undos not yet run.
- `undoSteps` maps the path of each undo running to the last Command it ran forward and the Commands that failed in it, which `noteUndoStep` updates: a Command that threw, was vetoed or had its answer refused by `next` counts as failed until an attempt at it succeeds, matched by its path with the attempt numbers taken out. `onUndoFailed` gets the latest that failed, else the last it ran, else `'undo'`. It named the last Command run until a DX round's alert, from an undo that removed a database and an account side by side, blamed the account when the database had failed. A Command updates only the undos whose path it starts with, since undos in two branches run at once, and never one whose own rollback it belongs to.

Why an undo registers before its step. A call can take effect and then time out, or lose its answer: the flow sees a throw, and the work is done. An undo registered only after its step succeeded would miss exactly that call. In the DX rounds with the node, three agents said the rule covered such a call, which their hand-written undo code would have missed. The cost is that every undo must be safe when there is nothing to undo, as one by ID is, and that `value` is `undefined` when the step failed. So the docs undo by an ID the flow had before the step, never by `value`'s fields: `Undo(holdSeat(b), (held) => releaseSeat(held.id))` throws a `TypeError` inside the undo when `holdSeat` failed, and the run rejects.

Why a rejected run is not undone. A bug in a step, a malformed flow, a hook bug or a replay fault rejects the run with its undos unrun, as a crash leaves them. The version before undid a rejected run too, and a critique found that it then undid too much: since an undo is set off by any later failure, a bug after the point of no return, such as one formatting a confirmation, refunded a saved booking. Fixing that needed a second name, `Atomic`, to mark a commit point, special handling of a bug inside a rollback, and an `AggregateError` when both failed. The maintainer chose the simpler rule. A rejected run goes to the application's recovery job, which undoes it with the same undo steps, deciding from the item's own state, as it must for a crashed run anyway. The guide gives that job as a tested example, since all four round-seven agents knew a rejected run is not undone and none wrote one. A bug in an undo rejects at once for the same reason (see [`Undo` reverses "No undo node"](#undo-reverses-no-undo-node)).

The decision record. A live run decides whether to start each undo from the state of its scope, which depends on timing: which branch failed first, and when each cancellation landed. A replay has no timing. So the run records each decision, and a replay follows the record: **a replay starts an undo exactly where the recorded run started it.**

- `decideStart(runtime, signal, entry, boundary)` decides synchronously, and `rollback` starts a started undo with no `await` between the two, so no cancellation lands between the decision and the start, for any hook or timing. It tells `onUndoStart({ path, started }, context)` after deciding and before a started undo begins. User `onStep` hooks never see a decision, live or in a replay.
- A decision's path is the undo's step path with `s` and the depth of the deciding boundary, the number of segments in its path: `0p1/0s2` is decided at `0p1/0d/`. A refused undo is decided again by each boundary around it, each shallower, so the pair is unique. Keying on the boundary's depth rather than a counter means a replay that reaches a different set of boundaries still gets the run's answer at each boundary it shares. `nodesAlong` reads an `s` segment as an `Undo`, so a reshaped flow still stops at a `TimeParadox`.
- The recorder's `onUndoStart` writes `{ command: 'Undo', path, result: 'started' | 'refused' }`. It holds no user data, so it does not pass through `redact`, as a `Parallel`'s decision does not, and it counts against `maxEntries`. A decision is recorded wherever a boundary rolls back, so a run that rolls back nothing records none, and a run that ends in a `Success` records one for each `Retry` attempt or settled branch that rolled back. `recordEffect` installs it beside `onStep` and `onUndoFailed`, and the flight recorder forwards its layer's to the run's recorder, as it forwards `onUndoFailed`.
- In a replay, `interpret` gets `undoDecision`, a private parameter as `fastRetry` is, which asks the `Resolver` synchronously with `{ index, name: 'Undo', type: 'UndoStart', path, branches, live }`, where `live` is what a live run would decide there. `index` counts Commands only, and `onResolved` is not called, as for a `Parallel`'s decision. Recorded `'started'` starts the undo, and `'refused'` hands it on.
- A decision in a branch the recorded `Parallel` decision cancelled is a cut, and a cut is a refusal. A decision the trace lacks where the live decision refuses stands as a refusal, since refusing starts nothing and the next boundary decides again; that covers a replay's own throw or abort in a changed flow. One the trace lacks where the live decision would start is a missing step: a `ReplayError` by default, or the live decision under `onMissing: 'execute'`.
- An undo step is never a cut: `stoppedInProduction` exempts a path under `<n>u/`. A replay starts an undo only where the record says the run did, and the run runs a started undo to its end with no signal, so a step of it the trace lacks is a changed flow.
- A trace with no paths answers `'started'` for a decision outside every `Parallel` (`resolveInOrder`), since nothing is cancelled there, and refuses a step inside one, as it refuses every step inside a `Parallel`.
- `fromTrace` refuses a trace with paths that holds a step under an undo's `<n>u/` and no decision for that undo (`throwIfUndoUndecided`), with a `ReplayError` naming the undo's path and `onUndoStart`, before the replay starts. A recorded run starts no undo without deciding to, so such a trace was recorded by a recorder wired by hand without its `onUndoStart`. Without the check, a replay whose live decision refuses would silently refuse an undo the run started. It rejects rather than returning a `Failure`, as every other refusal of a malformed trace does.
- `answers` answers a decision with `step.live` unless its table names `'Undo'`, so a table decides as a live run would, inside a `Parallel` too. It answered `'started'` outside every `Parallel` and had no default inside one, since `'started'` everywhere would start, in a cancelled branch, an undo the run refused. The maintainer replaced that in December 2026. In that month's DX round all three agents who tested a rollback inside a `Parallel` lost time to it: a table that named no `'Undo'` ended the replay in a `Failure` holding a `ReplayError`, a test that expected the flow to fail passed, and no undo ran. The live decision refuses in a cancelled branch, so it never starts an undo the run refused, which was the reason for having no default. A replay from a trace still follows the record; `live` matters only to a Resolver that reads it.
- `assertStep(result, 'Failure')` throws for a `Failure` holding a `ReplayError` or a `TimeParadox`, added with that change. A gap in a table ends a replay in a `Failure` too, and a test that asked only for a `Failure` took it for the flow's own. It tells them apart by the two names, as `assertReproduced` does.

Why a listener and not an `onStep` step. A decision reads the cancellation signal; it is not I/O. `onStep` is where I/O runs, and a `Parallel`'s decision goes through it only because its `op` runs the branches. A decision that passes through `onStep` waits for every hook around it, so a slow hook can delay a start past a cancellation, and an undo then starts in a branch after the branch was cancelled, which the `Undo` design lists as an anti-goal. The listener is never awaited and its return value is ignored, so it cannot delay or change a start. One that returns a thenable rejects the run with a `TypeError`, since an async listener's error would otherwise surface later as an unhandled rejection.

How it got here. All figures are from 30 November 2026, on one machine, from the spike's report (`SPIKE-REPORT.md` on branch `spike/undo-starts`) unless marked.

- Until then a replay inferred the decisions from the shape of the trace, through four constructs: `deferred` on a cancelled `Parallel`'s decision, which listed the undos its branches were refused; a `Deferral` record per scope, which a replay read in place of the signal; `cutErrors` with `cutBranch`, which marked a step a replay cut short so it registered nothing; and `cancelledHere`, which marked a cancellation the replay made itself. The final review of `feat/undo` and its re-reviews found five replay gaps in that inference, one caused by a fix. Two shapes stayed documented: a cancellation at a point inside an `Undo`'s step that is not a Command, and a hand-written trace that answered an outer decision and not an inner one.
- The fuzz suite's undo mode kept every leaf inside a `Parallel` a Command, to stay clear of the first shape. With that rule lifted, and a check added that a replay asks for the same undo steps the run did, the inference at 2ee3e5e failed 145 of 14,400 undo-mode seeds at `FUZZ_SCALE=20`, every one silent: the outcome matched and nothing was unreached. The first, seed 70097, started an undo in a `Retry` attempt the run never made. The count was taken again when the lifted fuzz suite landed, as 86, 24 and 35 across its three undo suites, the 24 from a copy of the harness suite without its `onUndoStart` key, which the old code refused. At `FUZZ_SCALE=100` the inference failed 657 of 72,000, 653 of them silent.
- Option A (spike commit 79ffa2f) recorded each decision as an `onStep` step, as a `Parallel`'s decision is. It removed the four constructs and failed 0 seeds at 20 times and 4 at 100 times, all four reported as unreached steps. Its atomicity test failed: a watching `onStep` hook that let a sibling fail while it waited saw `cancelled, ub started`, an undo started after its branch was cancelled.
- Option B (spike commit 18d63ec) decides and starts the undo in one synchronous moment, reports the decision to a listener the recorder implements, and has a replay ask its `Resolver` directly. It had A's fuzz counts, the same four seeds at 100 times, removed the same constructs, and passed the atomicity test five runs of five. It fixed the hand-written trace shape too, since nothing is inferred.
- Option B is what was built. At the head of the change, `npm run test:fuzz` fails no seed, and `FUZZ_ALL=1 FUZZ_SCALE=100 npx mocha test/fuzz.js` fails 4 of 72,000 (seeds 86802, 92548, 95084 and 97471), each with recorded steps unreached (counted on the branch).

B over A: both make the same replays right, and only B keeps "a cancelled branch starts no undo after its cancellation" true for every hook. Its costs are a fifth hook slot and one more hook to install where a recorder is wired by hand, which the missing-decision refusal makes loud rather than silent. So `recorder()` also returned the three as `hooks`, which `recordEffect` installs, and since December 2026 returns them only that way; the refusal stays for wiring that picks them out of `hooks` one by one. The decision path's format is stated here and not in `REFERENCE.md`, which calls it a path that names the decision: no user needs to build or parse one.

The edge that remains. When a cancellation lands at a point inside an `Undo`'s step that is not a Command, such as a step with no Command, or an `Ask` or a pure step after the step's Command, a replay can finish that step, since it finds a cut only where a recorded Command is missing. The unit then succeeds where the run's was cancelled, and the decisions the run made at the unit's own boundary, with the steps of any undo inside the unit the run started later, are left unreached, so the replay reports them. Those are the 4 seeds above, none silent. Closing it would mean recording each `Undo` step's outcome as well, one more entry per `Undo` in every trace, so a replay could fail the step where the run's failed. The maintainer chose to leave it reported, and `REFERENCE.md` states it.

A failed undo's own undos, in a cancelled or thrown branch, are handed on rather than run under no scope. That keeps "a cancelled branch starts no undo it had not started" true for each entry, and keeps the fuzz suite's fourth law. The cost is that the report to `onUndoFailed` can then come before those undos run, so the docs promise no order between the two.

Why the recorder owns `undoFailed`. The core keeps a run's failed undos nowhere: not on the result and not in a map keyed on it. It reports each to `onUndoFailed` and forgets it, and nothing in `index.js` logs; the hook has no default. The recorder keeps them through its own `onUndoFailed`, beside its `onStep`, and `toTrace` writes them as the trace's `undoFailed`, through `redact`. `recordEffect` installs both, with the recorder's `onUndoStart`, and the flight recorder forwards its layer's to the run's recorder. A hook hears of every failed undo, one that ended in a returned `Failure` or a veto as well as a throw, and in a run that succeeded, which the trace's entries alone could not show. A reader on the result was weighed and dropped (see [`Undo` reverses "No undo node"](#undo-reverses-no-undo-node)), and the flight recorder, its own entry point, is what reports a failed undo to `console.error` by default.

## Hooks and `configureEffect`

### The five hooks

- `onStep(op, step)` wraps each Command's execution and each `Parallel`'s branches. `step` is what the hook is told about the step, its name, type and path included; see [`onStep` gets the step's attempts, branches, `meta` and context](#onstep-gets-the-steps-attempts-branches-meta-and-context). It decides whether the Command runs at all, which is how replay suppresses I/O. So a hook that only watches must `await op()` and return its result; one that returns `undefined` after `op` returned a value makes the run reject.
- `onRun(op, run)` wraps a whole run, once. `run` is `{ flowName, initialInput, context }`: the run's `callConfig.flowName`, or `''`, what the flow was called with when `effectPipe` or `effectGen` built it, and what `Ask` reads, `{}` for a run given none. A hook that calls another passes `run` on. What it returns must be a `Success` or `Failure`, or the run rejects with a `TypeError`: `runEffect` once resolved with whatever the hook returned, so in a DX experiment a hook that dropped `op`'s result handed the caller `5`, silently. A hook may still return an outcome of its own without calling `op`, as a maintenance switch does. One that returned while the run was still going is waited for first, as `onStep`'s is, so the run does not go on after `runEffect` has rejected.
- `onBeforeCommand(command, step)` runs before each Command, and throwing from it vetoes the Command as an abort. `step` is what `onStep` is told about the same Command; see [Hooks see undo steps](#hooks-see-undo-steps).
- `onUndoFailed(failure, context)` is called once for each undo that ends in a `Failure`, as it happens, with `{ name, path, error }`: the Command that failed in the undo, else the last it ran, or `'undo'` for one that ran none, the undo's path, which tells two failures of one Command apart, and what it ended with. It has no default, since the core stays silent, and a throw from it rejects the run, as one from any hook does. A failed undo in a `Retry` attempt a later attempt recovered from is reported too, since something was left in place all the same. A replay runs no hooks by default, so a replayed failed undo reports nothing unless the caller passes `hooks: true`.
- `onUndoStart(start, context)` is called once for each decision to start or refuse an undo, with `{ path, started }`, after the decision and before a started undo begins. It is a listener, not a wrapper: it is never awaited and what it returns is ignored, so it cannot delay or change a start. A returned thenable rejects the run with a `TypeError`, and a throw rejects the run with the undo unstarted, inside a `Parallel` as the branch's throw. The recorder implements it to keep each decision; see the decision record under [Undo](#undo), which says why it is not an `onStep` step.

### The wrapping hooks take two arguments

The maintainer's choice, made in December 2026, before 1.0. `onStep` was `(name, type, op, path, step)`, `onRun` was `(op, flowName, initialInput, context)`, and `onBeforeCommand` was `(command, context, step)`. Each shape had grown one argument at a time, and two of those additions broke user code: 0.24.0 made every `onStep` wrapper pass `path` and `step` on, and 0.25.0 did the same for `onBeforeCommand`. Once `step.context` arrived, `onBeforeCommand` was handed the context twice. A review of the API surface before 1.0 named this its main design issue, since after 1.0 the shapes could change only in 2.0.

- `onStep(op, step)`: `step` gained `name`, `type` and `path`, so it describes the step whole. `onBeforeCommand(command, step)`: the context is `step.context`, as `onStep`'s is. `onRun(op, run)`: `run` is `{ flowName, initialInput, context }`.
- What a hook needs next is a field on `step` or `run`, which breaks no wrapper, since a wrapper passes the object on whole.
- `onUndoFailed(failure, context)` and `onUndoStart(start, context)` keep their shape: they are listeners, already an object and the context, and nothing wraps them, so a field on the first breaks nothing either. `UndoFailure` also lands in the trace's `undoFailed` and the flight recorder's report, which should not carry the context.
- A wrapping hook that declares more than two parameters is refused by `checkConfiguration` (`twoArgumentHooks`), with the shape to use. Its third parameter would always be `undefined`, so the check refuses only mistakes, and a hook written for the old shapes fails when it is installed rather than on every Command: an old `onStep` would have called `step` as `op`, a throw that counts as an I/O fault, so `Retry` would have retried every Command and reported an outage. A hook that declares two or fewer, such as `(op, flowName)` for `onRun`, still slips through, and TypeScript catches it.
- `recorder()` returns only `{ hooks, entries, toTrace }`. It also returned its three hooks one by one, from before `hooks` existed, which invited wiring some and not others, and a recorder wired without `onUndoStart` writes a trace a replay refuses.

### `observer` builds hooks that only watch

The maintainer's choice, made in December 2026, before 1.0. `onStep` does two jobs. It can replace a step, which replay and a circuit breaker need, so what it throws has to count; and it is where people log. In that month's fourth DX round an agent's `onStep` logger threw after a charge, the run rejected with nothing undone, and the customer stayed charged with the order pending, while its 38 tests passed. Its `onUndoFailed`, which wrote to a database, could reject a run the same way, as could the README's own example, which awaited a pager.

- It returns an ordinary configuration, so the interpreter knows nothing of it, and layers merge as they do for any other hook.
- It is the kind of helper that ships: without it each user copies the rule for a watcher, to await `op`, return its result, rethrow its error and never throw or reject.
- Ignoring a throw from `onStep` once `op` has succeeded was weighed and refused: a broken logger cannot be told from a hook that meant to stop the step or lost its result, so a bug would be hidden. Undoing a rejected run was not reopened: here the charge had succeeded and nothing was wrong with the order.
- `onError` is required, since the core logs nothing, and a listener that fails unheard is a log that stopped with nobody told. It gets the listener's name and the context, for the reason in [A report says which run it is about](#a-report-says-which-run-it-is-about). What it throws is dropped, as it is for the flight recorder's `onSinkError`.
- `onUndoFailed` is awaited, as the hook is, so a process that ends once its run returns has sent the alert. The other two are not, so a slow log cannot hold up a flow.
- `onStepStart` came two DX rounds later: a logger with only `onStepEnd` said nothing of a step that hung or was running when its process was killed, and one agent rebuilt it from the journal. There is no `onRunStart`, since a run's first step says it began.
- `threw` tells the two endings apart, as in a trace, since a Command can throw `undefined`.
- It returns no `onBeforeCommand` or `onUndoStart`: the first exists to veto, and the second is for a recorder.
- `observe`, exported once and removed, wrapped any `onStep` in catches. It had no consumer (see [What is internal stays internal](#what-is-internal-stays-internal)); this one takes listeners instead, so there is no `op` to forget.

### `onRun` gets the context, and not the flow

The maintainer's choice, made in October 2026, for 0.22.0. `onRun` was `onRun(effect, op, flowName, initialInput)`. It had no context, so the recording example copied the context in `onBeforeCommand`, the first hook that had it. A run that stopped before its first Command, such as one a permission check refused, was recorded with no context, and its replay stopped asking for one. The README advises checking permissions with `Ask` before any write, so following that advice produced exactly those runs. In two DX rounds, agents who had read the caveat still met it only when a replay failed.

`effect`, the flow's root, had no remaining use. The recording example once read the input off the root, as `effect.initialInput`, and nothing else did; once the input became its own argument, neither example nor the README read `effect`. So the context took its place rather than becoming a fifth argument. A single `run` object holding the name, input and context was weighed and dropped, since it bought little over four named positions; [The wrapping hooks take two arguments](#the-wrapping-hooks-take-two-arguments) reversed that in December 2026.

It breaks every `onRun` hook, since each later argument moves left. `onRun` hooks are few, mostly integrations like the two examples, and 0.22.0 already moved `flowName` out of the context, so the change lands in the release that already asks users to touch them.

### `onStep` gets the step's attempts, branches, `meta` and context

The maintainer's choice, made in November 2026. `onStep` had `(name, type, op, path)`. In that month's DX round, three of four agents wrote a regex over `path` to find the attempt number for a log line or a retry count, and two invented a name prefix such as `cmdHttp` so a hook could tell an external call from a database read, since `meta` reached only `onBeforeCommand` and the two hooks cannot be matched up under a `Parallel`. Each copied the path's format, which the library owns, the bar `branches` on a Resolver's step had already met (see [A helper ships only when users would otherwise copy a library rule](#a-helper-ships-only-when-users-would-otherwise-copy-a-library-rule)).

- `step` is `{ name, type, path, attempts, branches, meta, context, flowName }`, built by `stepInfo` from the path, the Command and the run. The first three were arguments of their own until December 2026.
- `attempts` is a list, the attempt at each `Retry` on the path, outermost first, as `branches` is for each `Parallel`, since a `Retry` can wrap another. It counts as the path does, so `0` is a first try. A fallback's `rf` segment is not an attempt and adds nothing.
- `meta` is the Command's own object, the one `onBeforeCommand` reads off the Command, and `undefined` for a `Parallel`.
- `flowName` joined it later in December 2026: in three DX rounds agents copied the name into the context so a step's log line could say which flow it was in.
- `undo` is `true` for a step run as part of an undo, read from a `<n>u` segment on the path (`insideUndo`), and absent otherwise, so the object every other step gets is unchanged.
- It is one object rather than three more positions, so the next thing a hook needs to know does not move an argument again, as `onRun`'s change did.
- `context` is the run's context, the object `Ask` reads, not a copy. It was left out at first, for a hook to find its request through `AsyncLocalStorage` as the README then showed. The maintainer reversed that in December 2026: in that month's DX round all four agents wrote the same `AsyncLocalStorage` code only to put a request ID on each step's log line, most after missing the guide that showed it, and `onStep` was the one hook without the context, which `onRun`, `onBeforeCommand`, `onUndoFailed` and `onUndoStart` all get. A field on `step` breaks no hook, since a wrapper already passes `step` on, and it works where `AsyncLocalStorage` does not, which the core supports. The cost is that a value reaches hooks that write telemetry, so a span carrying no values rests on each integration; the OpenTelemetry example puts none on its spans. It is typed `any`, as the other hooks' context is, since hooks are installed for every flow. It was optional in the declaration until the step gained `name`, `type` and `path`, which a step a test builds must hold anyway.
- The declared `StepRunner` requires `step`, so a wrapper that drops it does not compile. In JavaScript a hook inside such a wrapper gets `undefined`.

### Hooks see undo steps

`onStep`'s `step` has `undo: true` for a step run as part of an undo, and `onBeforeCommand` gets the same `step`. The critique of the first `Undo` design found that without it a circuit breaker or kill switch that vetoed a forward step, and so failed the run, also vetoed every refund that run's undos asked for. With it, such a hook lets an undo through by checking `step.undo`. A veto of an undo step still counts as a failed undo, reported like any other.

- `step` is an argument of its own rather than a field on the Command, since the Command is the flow's own data and one Command can run both forward and in an undo.
- In TypeScript `CommandInterceptor` requires `step`. Hooks a user writes stay assignable, since a function that declares fewer parameters fits, and every wrapper receives it from the library, so only code that calls a hook itself must pass it. With `step` optional, a wrapper that dropped it compiled and then vetoed every undo, and a kill switch reading `step.undo` did not compile without a check the runtime never needs.

### Layers

- `configureEffect` is additive. Each call adds one layer and returns a function that removes that layer wherever it sits, idempotently.
- Several configurations passed to one call form one layer, which is the same as installing them separately.
- A call with no arguments at all removes every layer, which is how the suites reset. A call whose arguments are all `undefined`, such as `configureEffect(flag ? hooks : undefined)`, is a conditional install that adds and removes nothing.
- `chainHooks` merges the layers into `globalConfig`, earliest outermost. `onStep` and `onRun` are wrappers that nest, so a thrown Command unwinds from the innermost hook back out, and `onBeforeCommand` interceptors run in order. `onUndoFailed` listeners are merged as interceptors are: every layer's is called, earliest first, and each is awaited before the next. `onUndoStart` listeners are called the same way, earliest first, and none is awaited, since a decision and the start it allows happen in one synchronous moment. Keep those semantics if the hook shapes change.
- A slot no layer defines is absent, and `interpret` picks the library default where it reads the slot.
- A `retry` key throws from `configureEffect` and from `callConfig` as any key no hook has, before any layer is installed. It had a check of its own, whose message pointed to `Retry(effect, options)`, as migration scaffolding meant to come out at 1.0; it came out in October 2026, since the check on unknown keys already refused it.
- `checkConfiguration` refuses a key no hook is named, a hook that is not a function, a wrapping hook that declares more than two parameters (see [The wrapping hooks take two arguments](#the-wrapping-hooks-take-two-arguments)), and a configuration that is not an object, from `configureEffect` before any layer is installed and from `callConfig` before the run. A misspelt `onstep` was ignored, so telemetry or recording switched off with nothing to say so, and `onStep: 42` made every Command an I/O fault, so `Retry` retried a configuration mistake and reported an exhausted outage for a Command that never ran. Only `undefined` leaves a configuration or a hook out, as in `configureEffect(flag ? hooks : undefined)`. `null` and the other falsy values were skipped too, which the types never allowed, so a kill switch wired as `killSwitch ?? null` switched itself off with nothing to say so.

### Per-call configuration

- A context that is not an object or `null` is refused, by `runEffect` before the run and by the `context` option of `recordEffect`, `replayEffect` and `timeTravel` (`isContext`). `runEffect(flow, 5)` ran, and an `Ask` read every field as `undefined` (found by an October 2026 DX experiment). `null` stays, since a recorded run may have run with it.
- A per-call `callConfig` is merged over the installed wiring by the same merge, innermost, or over nothing under `inherit: false`. A non-boolean `inherit` throws rather than being coerced.
- That is why `recordEffect` inside an instrumented application keeps its spans, and why `replayEffect` passes `inherit: hooks`: under `hooks: true` its resolver sits innermost, and the configured hooks observe a replay that still executes nothing.
- Merging is only trustworthy while every nested hook is a watcher, since a global `onStep` that never calls `op` would starve an inner one.

### Wrapping `onStep`

- **Anything that wraps `onBeforeCommand` passes `step` on**, as `chainHooks` does, or a hook inside it cannot tell an undo step from a forward one, and a veto meant only for forward steps stops refunds again.
- **Anything that wraps `onStep` passes `step` on.** A wrapper that drops it leaves the hook inside it with no path, so a recorder there writes a trace that cannot replay, and reading `attempts` off `undefined`. In TypeScript it does not compile, since `StepRunner` declares `step` as present. `chainHooks` passes it through every layer, so only a hook that calls another by hand can drop it.
- Only the innermost hook can pass `op` an argument, the recorded decision, since `chainHooks` hands outer hooks a closure that takes none. Replay's hook is per-call, and so innermost.

### The recorder only watches

The recorder's `onStep` runs `op`, returns its result and lets its error propagate. Recording never changes that, because the recorder catches exactly the two parts of recording a value that run the caller's code or read the caller's value: `redact`, and the copy, which runs the value's getters and refuses what JSON cannot encode. `recordPart` wraps each and names the one that threw, and the value is marked `unrecorded` with that cause.

- There is no catch-all. The raw hooks once let a throwing `redact` turn a successful run into a `Failure`, and `observeSteps`, a wrapper that dropped anything the observer threw, was the answer. Once `redact` and the copy were caught where they run, nothing else in the recorder could throw, so `observeSteps`' catches could not be reached from its only caller, and it was folded into the recorder.
- A catch-all would hide a bug in the recorder as a value it could not record, blamed on the caller's `redact` or data. Without one, nothing else in the recorder may throw, and that has to hold by construction: a throw that escaped while a Command's error was being recorded would take that error's place, and `Retry` would retry it as an I/O fault. That happened once, after the catch-all went: `recordError` read the copy of a thrown value outside `recordPart`, and the copy keeps a getter that throws as it is, so a thrown object with one lost both its attempts from the trace and had its error replaced. So every read of the caller's value, and of what `redact` returns, happens inside `recordPart`, and a new part that runs the caller's code goes through it too. A copy is plain JSON data now, so reading it is safe.
- The `durationMs` on each trace entry is measured around `op` with `performance.now()`, which every supported runtime has, and rounded to microseconds. A fallback to `Date.now()` could never run, and was dropped with the `AbortController` check. `timeTravel` prints it to a tenth of a millisecond, and `<0.1ms` below that: timer jitter on a Command doing I/O is larger than a microsecond, so printing three decimals claimed precision the number does not have, while the trace keeps all of it for anything that analyses timings.

## Recording and replay

| Export | Purpose |
| --- | --- |
| `recorder(options?)` | Returns `{ hooks, entries, toTrace }`; `hooks.onStep` records every Command's result or error, and each `Parallel`'s decision, `hooks.onUndoFailed` each failed undo, and `hooks.onUndoStart` each decision to start or refuse an undo. Options: `redact`, `maxEntries`, `stack` |
| `recordEffect(effect, opts?)` | Runs a flow for real while recording; returns `{ result, trace }`. Convenience for tests and scripts |
| `replayEffect(effect, traceOrResolver, opts?)` | Replays a flow, feeding recorded outcomes to Commands instead of running them. Takes a trace or a `Resolver`; returns `{ result, unreached }` for a trace and `{ result }` for a `Resolver`. Options: `context`, `fastRetry`, `hooks`, `onMissing`, `onResolved` |
| `timeTravel(flowFn, traceLog, options?)` | Narrated replay: rebuilds the flow from the recorded input, logs each step, warns on a version mismatch, and names unreached steps; returns `{ result, unreached }`, as `replayEffect` does for a trace |

### How the four fit together

The four are a 2x2. `recorder` and `replayEffect` are the capabilities, at the hook and flow level. `recordEffect` and `timeTravel` are the convenience pair, and they also own the trace metadata.

That metadata is why the conveniences exist: `initialInput` rebuilds the flow, `context` lets `Ask` resolve on replay, and `version` flags a stale trace.

- Every function that runs a flow takes it built, as `runEffect` does: `recordEffect`, `replayEffect` and `runEffect` itself. `timeTravel` alone takes the flow function, since it builds the flow from the trace's input. Until 0.20.0 `recordEffect` took the flow function and its input, so the names paired it with `replayEffect` while the arguments paired it with `timeTravel`, and every replay of its trace was written `replayEffect(flow(trace.initialInput), trace)`. It now reads the input from `flowInputs`, as a hook-based recorder does, so a flow it records holds the same input in its trace as one recorded in production. A call written the old way passes a function where the flow goes, and is refused as a flow passed without its input, before its input is read as options.
- `replayEffect` defaults its `context` to the trace's, since an `Ask` gate replayed with another context takes another branch and nothing flags it. An explicit `context` wins, and a `Resolver` has none to offer. A replay with no context, from a `Resolver` or a trace that recorded none, stops with a `ReplayError` at the first `Ask` it reaches, and a flow that reads no context replays as before. Both once handed `Ask` an empty object, so a DX experiment's flow that copied `ctx.requestId` silently replayed as a `Success` without it. The check waits for an `Ask` rather than refusing up front, since a trace from a hook-based recorder holds no context unless `toTrace` was given one, and most flows read none. A recorded `null` is a context like any other and replays as `null`; it once became `{}`, so `Ask` got a context production never had.
- `fromTrace` (internal) turns a reference-format trace into a `Resolver`, and reports each entry it hands out, which is how `replayEffect` computes `unreached`. It picks one of two resolvers: `resolveByPath`, for a trace whose entries all carry a path, and `resolveInOrder`, for one without.
- `checkTrace` is the one check of a trace's shape, for `replayEffect` and `timeTravel`: a `trace` array, or a bare array of entries where `replayEffect` takes one, whose entries are objects with a string `command`. `checkFlowFn` checks the flow function `timeTravel` calls. Each function once checked what it read itself, or nothing: `timeTravel` read the trace before `replayEffect` checked it, a `null` entry threw a bare `TypeError` and `42` replayed as a `TimeParadox` saying the trace recorded `undefined`, and a flow function that was a number failed with "flowFn is not a function".
- `TraceLog` is the reference format, not a contract, since a `Resolver` supports any storage shape.

Each of `recorder`, `fromTrace`, `replayEffect` and `timeTravel` is short and hands its parts to functions of their own, each of which can be read alone, as the interpreter's are:

- `recorder` keeps only its entries and its count of dropped ones. `traceEntry`, `copyAndRedact`, `recordError` and `packTrace` take the `RecorderSettings` they need, `redact` and `stack`.
- `resolveByPath` takes a `PathIndex` of the trace (its entries by path, the kind of node at each position, and the recorded cancellations), and so do `throwIfReshaped` and `stoppedInProduction`. A step named 'Parallel' asks for the decision recorded under that name, so one comparison serves a Command and a decision.
- `replayHook` builds the `onStep` a replay runs under, with the first failure of a `Resolver` or `onResolved`, which `replayEffect` rejects with. `replayContext` and `droppedEntriesOf` read the trace's own fields.
- `timeTravel` reads as its narration, with `traceWarnings`, `stepTimings`, `narrationTree`, `unreachedWarning` and `formatForLog` saying what it logs.

Until October 2026 these parts were closures nested in the four functions, which ran from 77 to 118 lines, and `fromTrace` held both resolvers, its path resolver testing for a `Parallel` step in a branch of its own that repeated the rest.

### One recorder per run

Recording is an `onStep` hook, so it needs no change at call sites. Give each run its own recorder, as the reference wiring does, or pass one per call.

A single `recorder()` installed for the process holds every run's steps, so its trace has duplicate paths and a replay refuses it. The README and JSDoc once advised exactly that.

### The seven invariants

Seven invariants hold replay together. Breaking one breaks replay in ways tests may not catch.

#### 1. Replay drives the real interpreter and never touches the flow

`replayEffect` runs the flow through `interpret`, so `Ask`, `Retry` and `Parallel` replay exactly as they run. It replaces only the interpreter's two ways of reaching outside the flow:

- I/O, through an `onStep` that answers from the trace instead of calling `op`.
- Waiting, through `fastRetry`, which waits no time between retry attempts. It is still a wait, so branches replayed by timing interleave as they would with a delay.

A replay with no context also passes `interpret` `noContext`, which builds the replay fault `execute` raises at the first `Ask`. The comment at each end names the other.

The interpreter's only execution point is `await runtime.onStep(calls.op, step)` in `runCommand`, and replay's `onStep` never calls `op` unless `onMissing: 'execute'`. So **no side effect can occur by default**. A Command executed anywhere else would be invisible to recording and replay alike.

`hooks` defaults to `false`, so a replay cannot reach a telemetry backend or a guardrail that performs I/O. Under `hooks: true`, the hooks see the flow's own nodes.

#### 2. Steps match by path

A step's `path` is its position in the tree, numbered within a subtree, with each `Parallel` branch and `Retry` attempt opening its own prefix. `0p1/0r2/0` is branch 1, attempt 2, first Command, and a fallback opens `0rf/`. An `Undo` takes a step number and opens two prefixes, `<n>d/` for its step and `<n>u/` for its undo: an `Undo` at step 2 records its step's Command at `2d/0` and its undo's at `2u/0`, nested ones read `0d/1d/0`, and an undo's own `Undo` puts its step at `0u/0d/0`. A path depends only on the tree's shape, so it is independent of finishing order and still detects a changed flow.

- An undo runs at its `Undo`'s path wherever it runs, in its branch or in the run's rollback after a cancellation handed it on, so a replay answers it from the trace either way.
- `nodesAlong` reads `d`, `u` and a decision's `s` as an `Undo`, so a flow that gained or lost one stops at a `TimeParadox` where it changed, as one that gained a `Retry` does. Wrapping a step in `Undo` changes the paths after it, which the guide says where it teaches `Undo`. `attempts` and `branches` read the path as before, and `insideUndo` reads `u` for `step.undo`.

- The grammar of a segment is written once, in `segmentFormat`, and `segmentsOf` reads a path into segments that say what each opened: a branch, a `Parallel`'s decision, an attempt, a fallback, an `Undo`'s step, its undo or an undo's start decision. Every reader of a path in `index.js` goes through it: `stepInfo`, `branchesOf`, `nodesAlong`, the replay checks and `timeTravel`'s tree. Until December 2026 sixteen places read paths with about ten regexes of their own, so when `Undo` added `d`, `u` and `s` each had to be checked by hand, and one that missed a marker would misread it without failing. A path not in the format gives no segments, so a hand-built trace is never judged by its shape, the rule `nodesAlong` alone kept before. `segmentsOf` stays internal: hooks and Resolvers get the parsed `attempts`, `branches` and `undo`, and exporting it would make every segment, the undo decision's included, part of the API.
- `fromTrace` matches by path whenever every entry has one, and refuses duplicate paths.
- A step the trace lacks is a `TimeParadox`, not a missing step, when the trace recorded another kind of node at a position on its path (`nodesAlong`). A Command added in front of a recorded `Retry` asks for path `1` while the trace holds `1r0/0`, so it was reported as missing and ran live under `onMissing: 'execute'`, and the README's promise that a changed flow stops at a `TimeParadox` held only where the next step was a plain Command. A step past the end of the recording, where nothing was recorded, is still missing.
- A `Parallel`'s decision records how many branches it had, and a replay refuses a different count as a `TimeParadox` at the `Parallel`, before any branch runs. A branch added to a `Parallel` asks for paths the trace never had, with nothing recorded along them to conflict, so `nodesAlong` cannot see it: a DX experiment that moved a stock reservation into a `Parallel` got a missing step, and under `onMissing: 'execute'` ran the reservation live. A branch removed from the end replayed as a `Success` with its steps unreached. The count is checked at the `Parallel` rather than at each step, because a branch that runs no Commands asks for no step. A decision recorded without a count, as every trace from before 0.18.0 holds and a `Resolver` may answer, is not judged by one.
- An attempt past the last one a recorded `Retry` made before a fallback Command is a `TimeParadox` (`throwIfRetriedPast`), since `retries` was raised. It was reported as a step the trace lacks, with a message about vetoes and the end of the recording, and under `'execute'` a DX experiment's new attempts ran live before the fallback was answered from the old trace. Only a fallback that left an entry proves the Retry gave up. A fallback that returns no Command, or no fallback at all, leaves a trace that ends at the last attempt, as one where a hook vetoed the next attempt does, so `throwIfAttemptUnrecorded` refuses such an attempt as a `ReplayError` naming both causes, under any `onMissing`: either way it must not run live. The next DX round found that the first version caught only the fallback Command. Recording that a Retry gave up, as a decision entry, would tell the causes apart, but it would make a Retry a step every `onStep` hook sees and change the trace format, so it was weighed and left. Fewer attempts reach the recorded fallback and leave the rest unreached, as before.
- The decision also records whether the `Parallel` was `settled`, and a replay refuses a change as a `TimeParadox` before any branch runs. `settled` decides what a failing branch does, so a DX experiment that replayed a settled `Parallel` without the option silently got a `Failure` where production had a `Success`. A decision recorded without `settled`, as every trace before it does, is not judged by it.
- A trace without paths, recorded before they existed or written by hand, is matched in order, each entry checked against the Command the flow asks for. That is exact for sequential flows. A step inside a `Parallel` is refused, since an answer by position there is right only when the replay happens to finish in production's order.

#### 3. A cancelled `Parallel` replays its recorded decision

Timing decides which branch cancels a `Parallel`, so the decision is recorded as the `Parallel`'s own entry at its path (`0p`): `{ cancelled: false }`, `{ cancelled: true, branch: i }`, or `branch: null` when an enclosing `Parallel` cancelled it, each with `branches`, the number of branches, and `settled` (see invariant 2). A settled one whose `next` gets a `Failure` adds `failed`, which a replay does not check (see [A settled batch that collected a `Failure` counts as failed](#a-settled-batch-that-collected-a-failure-counts-as-failed)).

A replay reproduces a cancellation rather than recomputing it:

- Nothing cancels, and each branch runs its recorded steps.
- A step missing from a branch the decision cancelled is where production stopped it. `fromTrace` throws the `replayCut` marker, and the interpreter stops that branch as cancelled.
- The result is the recorded branch's failure. A `TimeParadox` fires if that branch no longer fails, or if the decision names a branch past the end.
- The decision of a batch `stopIf` stopped also holds `cut`, the path of each step the stop kept from starting, at any depth. A replay stops at those paths (`isCut`), and a step it reaches past them is a missing step rather than a cut. A missing entry was enough while a cancelled branch's outcome was dropped, but `next` now gets it. A branch that would have run no Command, such as one that only reads an `Ask`, leaves no entry to miss, so it replayed as a `Success` where production had `ParallelCancelled`; the fuzz test found it at once. A branch a hook vetoed leaves none either, and replayed as cancelled where `next` had been given the veto's error. A decision without `cut`, as in a trace from 0.26.0, replays by missing entries alone.
- Nothing in a replay waits for a cancellation, so a diverged flow cannot hang.
- A `Parallel` a cut branch reaches is skipped, as production's cancellation skipped it, and `stopSkipped` tells the generator flows built in its branches, so their `finally` runs in the replay as it did in production.
- Whether a boundary in a cancelled branch started an undo is timing too, so each decision is an entry of its own, which a replay follows; a decision in a branch the recorded decision cancelled is a cut, and a cut is a refusal. See the decision record under [Undo](#undo).
- When a branch threw, the decision says so with `threw: true`, whichever branch cancelled the others first, and the replay marks the `Parallel`'s scope as production's throw did, before any branch runs, so a cut branch stops no generator flow. Recording only a throw that cancelled the others missed a throw that came after a failure had: production's throw still marked the scope before a sibling reached its next step, and the replay, not knowing, let that sibling swallow its stop. Without it, a sibling's `catch` ran in the replay and not in production, and one that swallowed its stop replaced the real error. A decision recorded before the field is replayed as before.

Edge cases:

- A branch whose own code threw is a trigger like a failing one. In a replay it throws again on its own, since its code runs again on the recorded results. Once the throw is fixed, the crash trace replays as a `TimeParadox`.
- A negative branch, a trace without decisions, and a `Resolver` answering a `'Parallel'` step with `undefined` or an outcome that holds no decision all replay by timing.
- A `'Parallel'` step neither advances `index` nor reaches `onResolved`, and `redact` never sees a decision.
- A hook marks a cancelled `Parallel` from its decision, since `op` returns even when a branch threw.

#### 4. A replay fault is a harness error

`replayError` marks its errors with `harnessError`, so nothing that handles a domain failure (a Command's `next`, `onExhausted`, a settled `Parallel`'s outcomes) can absorb one. A truncated trace once replayed as a `Success` whose branches each carried the `ReplayError` as though production had returned it.

- `replayEffect` catches the fault at its own boundary and returns it as a `Failure`.
- A second mark, `replayFault`, tells it apart from an `EffectTypeError`, which keeps propagating, since a malformed flow is a bug in the flow rather than a problem with the trace.
- A new harness error gets the mark rather than a name to match on, since `TimeParadox` overrides the name `replayError` sets.

#### 5. The outcome wrapper is load-bearing

A `Resolver` returns `{ result }`, `{ error }`, or `undefined` for "not recorded". So a Command that returned `undefined` is distinct from a step with no recording, which is what makes `onMissing` trustworthy.

- Any other answer, `null` included, or a throw from a `Resolver`, rejects the replay with a `TypeError` or with what it threw, as a throw from `onResolved` does. It counted as the Command failing: `null` made the interpreter throw reading it, so a `Retry` asked again for attempts production never made, ran its fallback, and the replay reported a `Success` production never had, and `{}` replayed as a Command that returned `undefined`. A `fromTrace` replay fault, which carries the mark, passes as it is.
- A step a trace does not hold resolves to `undefined`, just as it would from a `Resolver`, so `onMissing` applies to both. Two things win over `'execute'`: a step recorded under another name, or on a path where the trace recorded another kind of node, which is a `TimeParadox`, and a step a recorded cancellation explains, which production never ran.
- A trace whose `dropped` is above 0 refuses `'execute'` outright, before the replay starts, since the steps a cap drops are steps production ran. The README and the missing-step message once advised `'execute'` for exactly such a trace, and replaying a capped billing batch that way charged and invoiced it again. A bare entries array and a `Resolver` carry no `dropped`, so only the docs cover them.
- The message for a missing step names the case it may be, a step the cap dropped or one production never ran, because the fix differs.
- The message also says that `'execute'` runs every later step the trace also lacks. It used to advise `'execute'` where the Commands only read. A DX experiment that met a newly added lookup ran it that way, and the receipt and the write after it ran live. That lookup now stops at a `TimeParadox`, since the trace recorded a `Retry` where it stands; one added past the end of the recording still runs live, with every step after it.
- A trace entry marks a throw with `threw: true`, because JSON drops an `error` key whose value is `undefined`, as it is after a bare `reject()` or when `redact` removed the error. That once turned a failed step into one that returned `undefined`. An `error` key without `threw`, as older and hand-written traces have, still reads as a throw.
- `threw` is declared `boolean`, although the recorder writes only `true`. A trace imported as a JSON module widens `true`, and declared `true` it refused every such fixture with a failed step, which is how a regression test replays an incident.

#### 6. Errors survive JSON

What `serializeError` carries:

- `message`, and `stack` when asked for.
- `cause`, recursively.
- An `AggregateError`'s non-enumerable `errors`, under `__errors`, since that is where its detail lives. An enumerable `errors`, such as a validation error's, is data, and is copied as it is.

What `reviveError` restores:

- `name`, `message`, `cause` and `errors`, defined as the original had them, so the README's check `assert.deepEqual(replayed, result)` holds for a `Failure` as well as a `Success`. They are non-enumerable, as on a native `Error`, unless `serializeError` listed them under `__enumerable`, which it does when one was assigned (`e.name = 'TimeoutError'`, or `e.cause = inner` from before the `cause` option).
- Such a key is not copied again with the other own keys. There, a raw cause once replaced the serialized one and reached JSON as `{}`.
- A subclass revives as a plain `Error`, since the trace carries a name rather than a prototype, so that check holds for plain errors.
- A thrown value that is not an `Error` passes through unchanged.
- A `name` the serialized form lacks, as an object `redact` rebuilt with only a message does, is left to `Error`'s own. Restored anyway, it became an own `undefined` that hid `Error.prototype.name`, so a DX experiment's flow branching on `error.name` read `undefined` in the replay.

An Error anywhere else in a recorded value is carried the same way: one a Command returns inside its result, one held in a thrown error's own property, and the `lastError` of a `Retry` that gave up, which a run's outcome holds. JSON alone stored each as `{}`. In the December 2026 DX experiment, two of four apps found an error's message missing from their traces' outcomes, one of them the `lastError` of an exhausted `Retry`. A replay also handed a Command's returned error to `next` as `{}`, so a `next` that branched on it took the other branch.

- `snapshot` searches a value JSON has just encoded for an Error (`needsReplacer`), and only then encodes it again with `stringifyForTrace`, whose replacer carries each one. The search follows the keys `JSON.stringify` reads and stops at an object with its own `toJSON`, whose fields JSON never reads and may loop. On a 1.5 MB result with no Error, the search measured about 0.5 ms against about 4.6 ms for the copy itself.
- A nested Error carries no stack, even under `stack: true`, which applies to the thrown error.
- `revived` restores them on the way out, in `entryToOutcome`, for a result as well as an error. So a result object with `__error: true` of its own comes back as an Error too.
- A trace recorded before this held `{}` there. Its replay hands the flow `{}` as before, and one whose outcome held such an error reports `changed`, so it is recorded again.

Loops: a `cause` or `errors` chain that loops back is cut where it returns, carrying that error's name and message only. Following it overflowed the stack, and the recorder's catch-all dropped the step with its other failures, so the trace silently lacked it. A failure like that now marks the step `unrecorded: 'copy'` rather than losing it. Only an error's ancestors cut the chain, so one that appears twice without a loop is carried in full both times.

#### 7. Recorded values are copies, both ways

Without a copy, a later step that mutates a returned object rewrites what the trace says an earlier step returned.

- `snapshot` copies through JSON, the form a trace is stored in, so a replay from memory hands the flow what a replay from storage does. [A trace has one form, JSON](#a-trace-has-one-form-json) gives the case against the `structuredClone` copy it replaced.
- The copy tries `JSON.stringify` with no replacer first and turns to the one that cuts loops only when that throws, or when the value holds an Error. A value with no loop and no Error gives the same text either way, and the replacer made the copy of a 1.4 MB result take about three times as long, all of it on the thread every other request waits on.
- A reference back to an object the value is inside of is cut, as `serializeError` cuts an error chain, and an object shared without a loop is kept in full each time. A plain JSON copy refused the loop between an HTTP client's request and response before `redact` could trim them, so that step was left out of the trace whatever `redact` did.
- A value JSON cannot encode, such as a `BigInt` or a property whose getter throws, makes the copy throw, and the value is marked `unrecorded: 'copy'`. The copy comes before `redact`, so a `redact` cannot rescue a context holding a lazy client: the whole context is left out. Reading such a getter once made `toTrace` throw, so `recordEffect` rejected before the run and the reference wiring vetoed the run's first Command; `recordPart` keeps that fixed.
- A Command's result holding `NaN` or an `Infinity` is marked the same way, since JSON writes `null` for either. A DX agent's flow that answered `'big'` for `Infinity` answered `'small'` in its replay, with nothing to say why. Only results are checked. An HTTP client's error often carries `maxBodyLength: Infinity` in its settings, and losing the whole error, the context or the input over that would cost more than the `null`; an outcome is compared with a replay's copied the same way. The check rides on the walk that already looks for an Error, so a result full of `null`s stays on the quick path.
- An instance of a class with an arrow-function field, which `structuredClone` refused, was once kept as it was, so the trace held the object the run held, and `redact` was handed it: one that deleted a password in place changed what the run's `next` received, the incident below. A JSON copy rebuilds every instance as plain data.
- `redact` is handed the copy, so a redact that deletes a field in place never reaches the run, and what it returns is copied into the same form, so a `Date` or an `undefined` field it leaves reads the same from memory as from storage. With no `redact` there is nothing to copy again, since the first copy is in that form already, so `redactCopy` returns it as it is; the default is known by identity (`noRedact`), and a caller's `redact` that returns its argument is still copied, since it may have changed the value in place. One written as `delete value.password` once saved users without a password, but only while recording was installed.
- Replay copies on the way out, in `entryToOutcome`, so a replayed step or a caller that mutates a value cannot change the next replay. A trace built by hand can hold a value JSON cannot encode, which no recorded trace does, and the replay stops there with a `ReplayError` naming the entry rather than a bare `TypeError`.
- The trace's own `initialInput` and `context` are copied when the run starts. `toTrace` copies what it is given at the moment it is called, so `recordEffect` calls it before the run, and so does the reference wiring. Otherwise an ORM save that assigns an id to the object it is handed rewrote what the trace said production received.
- A `recordEffect` call given no context records the `{}` the run gets without handing it to `redact`, since it holds nothing to redact. A DX experiment's `redact` threw on every value, so the context was marked unrecorded and the replay was refused for want of a context the flow never read. A context the caller passed goes through `redact` as before.

### `redact` sees everything a trace holds

`redact` sees results, serialized errors, each Command's `meta`, the trace's own `initialInput` and `context`, how the run ended, and the run's failed undos, told apart by its `kind` argument and, for the outcome, its `name`. **Keep that coverage complete if the trace format grows a field**, since a field `redact` cannot see is a field that leaks.

- A Command's `meta` has a kind of its own, `'meta'`, and is left out unmarked when it cannot be recorded; see [An entry says when it started and what its Command said of itself](#an-entry-says-when-it-started-and-what-its-command-said-of-itself).
- `undoFailed`, which `Undo` added, goes through `recordError` as an `'error'` named after the Command that failed in the undo, else the last Command it ran, else `'undo'`, so a `redact` that masks errors by kind covers it unchanged and the error stays an `Error` through it. One `redact` throws on, or whose copy throws, keeps its `name` and `path` and is marked `unrecorded` in place of `error`. The list is data for whoever reads the trace, and a replay ignores it. It is not counted against `maxEntries`, since it holds one item per failed undo, and the steps of an undo that ran a Command are entries under its `u/` path as well.

- An absent `initialInput` or `context` stays `undefined`, so a redact that spreads its argument cannot invent an empty object.
- A thrown `Error` stays one through `redact` (`recordError`). The recorder puts the `__error` mark back on an object `redact` returns for it without one, since a redact that built a fresh `{ name, message }` once dropped it, and the replay handed the flow a plain object where production had thrown an `Error`, with nothing to say so. A value that is not an object, such as `'[redacted]'`, is stored as it is. A field such an object leaves `undefined`, as `{ status: value.status }` does for an error without one, is dropped by the copy of what `redact` returns; it once left the error replayed from memory with a field production's never had.
- A value the recorder cannot record gets no stand-in: one `redact` throws on, or one whose copy throws, as a thrown error's `cause` getter can. The step's entry holds nothing and says why, as `unrecorded: 'redact'` or `unrecorded: 'copy'`, and an `initialInput` or `context` is left out and given its cause in the trace's own `unrecorded`, as in `{ context: 'copy' }`. A replay stops at such a step with a `ReplayError`, even under `onMissing: 'execute'`, since production ran it; `timeTravel` refuses a trace without its input, and `replayEffect` one without its context unless `options.context` is passed. The recorder stored `'[redaction failed]'` for a `redact` throw, so the run stayed safe and the replay did not: a `redact` that read a field of a lookup that found nothing replayed it as one that found a user. A throw from copying reached `observeSteps`, which dropped it with the entry: a trace lacked two attempts that charged a card, `dropped` stayed 0, and a replay under `'execute'` charged it twice more. One marker covers both, since a replay does the same for either, and it carries the cause, so the replay's error names it and its fix rather than guessing between them. A cause the recorder does not write, as a hand-built trace may hold, is reported as not recorded, without a guess.

A result, input or context `redact` returns `undefined` for, when it was not `undefined` itself, is marked `unrecorded: 'redact'` too (`droppedByRedact`). That is what a branch missing its return gives, and the entry was stored with no result and no mark, so a DX experiment's replay handed the flow `undefined` where production had a value, and a later step threw. A Command that returned `undefined` is still recorded as one. An error is the exception: an entry that threw keeps `threw: true` without its error, and replays as a throw with nothing to show, the verdict production had. The new fields hold no user data, so `redact` needs no new `kind` for them.

- So `toTrace` never throws.
- A stand-in for a field a step checks must get the same verdict, since a replay rebuilds the flow from the redacted input. The README's recording example replaced any password with `'[redacted]'`, which passes the Quick Start's length rule, so the failed signups its `keep` stores replayed as valid ones.

### What replay proves

A replay checks that the flow still asks for the same Commands in the same order, and still handles the same answers. It cannot check two things:

- What the flow computes, since every result comes from the recording. Fix the arithmetic in a pure step, replay the run that got it wrong, and the replay reports the old outcome as the fixed flow's answer, with nothing to flag. Test a value change against the pure step that computes it. `changed` flags it when the flow returns the value; see [A trace can record how the run ended](#a-trace-can-record-how-the-run-ended).
- A fix inside a Command's function, which never runs in a replay, so the old trace hands back the throw the fix now catches.

And since a trace matches a Command by name, a Command whose result changes shape is renamed, or old traces hand the new code a result in the old shape with no `TimeParadox`. The signup experiment hit both, which is why the README says them.

`unreached` exists because a flow that stops issuing Commands early mismatches nothing, and the recorded steps it never asked for are the only evidence.

- It proves a step went away only when that step was the last one reached, since removing one from the middle shifts every later path and stops the replay at a `TimeParadox`.
- It rides beside the result rather than on it, so the outcome stays what production returned.
- It is a return value rather than an observer option, since a value handed to a callback once, after completion, is a return value in disguise.
- It is absent rather than empty for a `Resolver`, which cannot know what it lacks.
- A regression test for a fix that skips a step asserts which step; every other recording asserts the list is empty.

### A trace can record how the run ended

A trace holds the run's outcome unless it was recorded with `recordOutcome: false`, and a replay of it returns `changed`: `null` when the replay ended the same way, else the first path where the two differ, with the value on each side. `assertReproduced` in `pure-effect/testing` checks it with the fault and `unreached`.

- **Why.** A replay proved the steps and nothing the flow computed, so a refactor that chose different delivery slots with the same Commands passed. A November 2026 evaluation of two codebases built cold from one spec found exactly that, and its hand-written async rival caught it, by comparing the decisions its replay made with the ones it stored. Both Pure Effect builds had run into the gap: one kept each run's outcome itself, in a `WeakMap` filled in `keep`, and compared it in its replay script; the other had no check. The outcome is a result, not a Command argument, so it stays inside the settled rule that a trace records results.
- **On by default.** The first spike recorded it always, and the test that keeps a card number out of a trace failed: its `redact` masked by Command name, and the outcome arrives under another. So the build made it opt-in, and the next round showed what that costs. A trace recorded without its outcome can never be checked, so last month's incident replays with nothing to compare; the flight recorder's default traces failed the library's own `assertReproduced`; a retrofit's opt-in wrapper passed every old fixture unchecked; and both agents that built from scratch turned it on unprompted. Recording it by default makes the defaults agree, at the cost of one marked upgrade step, the changelog's `Breaking:` entry, for a `redact` that masks results by name. Checking `redact` in one DX retrofit found two leaks that were already there, error messages quoting customers and an imported CSV held whole in a result.
- **A result or an error, named `'outcome'`.** With the default on, the README's own `redact` leaked through a kind of its own: it masks errors by kind and results by Command name, and three of the library's redaction tests failed. Handing a Success's value to `redact` as a `'result'` and a Failure's error as an `'error'`, both named `'outcome'`, keeps every `redact` that masks by kind covering it unchanged, and leaves one condition to add for one that masks results by name. It also keeps `kind`'s type as it was, so no TypeScript project breaks. A separate `'outcome'` kind, which the spike after the first tried, was clearer to read and safe only for a `redact` written after it.
- **No stack.** An outcome that ended in a thrown `Error` recorded its stack under `stack: true`, and every replay reported `changed` at `$.error.stack`, since a replay records none. The stack also carried the recording machine's paths. The step's entry keeps its stack; the outcome never does.
- **The values at the path, not the whole outcomes.** The spike returned both outcomes in full, hundreds of characters for a summary with a list of decisions, so a reader hunted for the difference the path already named.
- **Compared as JSON, through the same `redact`.** The replay's outcome is recorded as the trace's was (`outcomeChange`), so a value `redact` masked compares as masked. A replay computes from recorded results that are already redacted, so it usually needs no `redact`; one retrofit needed it for a field a pure step built from a name, and the option exists for that. A throw from it rejects the replay, as one from `onResolved` does. An outcome the replay cannot copy differs at the root rather than rejecting.
- **Absent, not `null`, with nothing to compare.** A trace without an outcome, its bare entries and a `Resolver` get no `changed`, so "nothing to check" stays apart from "the same". A retrofit's first wrapper wrote `changed ?? null` and passed every old fixture unchecked, which is why `assertReproduced` fails a trace with no outcome.
- **What it still cannot see.** What a flow writes, unless it returns it; a value the flow takes from a Command's result, which the replay hands back as recorded; and a flow whose return shape changed, whose old outcomes all differ. The README says to return the decisions worth checking and to record fixtures again after changing what a flow returns. In the retrofits it caught nothing the unit tests missed, since both tested their decisions directly, and no replay of unchanged code reported a change in over a hundred runs.

### Observing a replay

`onResolved` is the seam for observing a replay (logging, counting, step assertions), and a `Resolver` is the seam for supplying outcomes. Narration that reaches for a `Resolver` is using the wrong one.

A throw from `onResolved` stops the replay, and `replayEffect` rejects with the observer's own error, carried through a harness-marked stand-in so nothing in the flow absorbs it. A `Resolver`'s throw goes the same way, for the same reason. It is not absorbed the way the recorder absorbs a throw from `redact`, because step assertions are one of the things the seam is for, and a swallowed assertion is a test that cannot fail.

`timeTravel` narrates through `onResolved` and returns what `replayEffect` returns for a trace, `{ result, unreached }`. It draws the steps as a tree once the replay has ended (`narrationTree`), each under the `Parallel` branch or `Retry` attempt its path names, and labels each `Parallel` from its recorded decision. It logged each step as it resolved until October 2026, numbered in completion order and with no path, so a `Parallel`'s branches and a `Retry`'s attempts interleaved, and the header's count left out the decisions; DX experiments raised both in three rounds. Drawn after the replay, it orders steps by where they ran, and a `finally` draws the steps a rejected replay reached. Each line is written as its step is answered, before the flow is handed the answer, since a step that changes a result in place would otherwise be narrated as changed; the first version kept the answers themselves, and a DX experiment caught it. It returned the bare outcome until 0.20.0, so a test that wanted the unreached steps it had just narrated called `replayEffect` again.

- It looks each step's timing up by path, or by position for a trace without paths.
- It falls back to `String(v)` for a value `JSON.stringify` cannot print, such as a `BigInt` or a cycle.
- It skips its unreached warning after a `TimeParadox` or `ReplayError`, since the error already names where the flow diverged.
- It names the unreached steps rather than counting them, since the step a fix stopped issuing is usually the one under suspicion.
- It warns that a trace holds no initial input only when the flow it rebuilds from `undefined` is not one `effectPipe` or `effectGen` built. A trace cannot tell an input of `undefined` from none, since JSON drops both, so it warned for every flow that takes no input, including the README's nightly job (a false alarm two October 2026 DX rounds found). A root either builds is in `flowInputs`, whatever its input, so its recorder would have kept an input other than `undefined`, and one it could not copy is refused as unrecorded before the warning. `timeTravel` builds the flow before giving its warnings, to see who built it, and holds a throw from building until after them.
- It warns when recorded steps are named `'anonymous'`, since a replay cannot tell two of them apart.
- It warns when a trace holds no `initialInput`, since it rebuilds the flow from it, and a hook-based recorder is handed one only for a flow `effectPipe` built.

## TypeScript

### How the declarations are checked

`index.d.ts` is written by hand, apart from `effectPipe`'s overloads. Three checks keep it matched to `index.js`:

- The `Declaration parity` test pins the two export lists to each other.
- `tsd` checks `test/types.test-d.ts`.
- `tsc -p jsconfig.json` runs strict `checkJs` over `index.js`, `test/*.js`, `test/types.test-d.ts`, `examples/*.js` and `scripts/*.js`.

The test files import `../index.js`, which TypeScript resolves to `index.d.ts`, so the tests are checked as a strict consumer of the public types.

The config is named `jsconfig.json` and is strict so that VS Code and the gate read one configuration: VS Code reads only `jsconfig.json` or `tsconfig.json`, and checks JavaScript strictly by default. Add any checked JavaScript in this repository to its `include` list.

### The minimum is TypeScript 5.1

The declarations support TypeScript 5.1 and later, and `npm run test:ts-minimum` compiles them and `test/types.test-d.ts` with 5.1. Plain `tsc` checks there that every `@ts-expect-error` still fires and that every `expectType` argument is assignable, but not that types are exact, which stays `tsd`'s job on the current TypeScript.

- Why 5.1: it is the first version that treats a mapped type over the branches as an array, which `ParallelState` requires. The declarations once compiled on 4.7 by accident, and a change to `Parallel` broke them there with nothing to notice.
- What 5.4 would add: `const` type parameters that infer a tuple through an intersection, so `Parallel` works around their absence. `NoInfer`, the other feature the declarations would otherwise use, is not needed, since callbacks are typed from their whole return (see below).
- Raising the minimum breaks users on the older compiler, so it goes in the changelog as a breaking change.

### Doc comments

Every doc comment in `index.d.ts` is what an editor shows on hover, so it is a sentence or two about what a user needs, at most a few lines. The reasons for a declaration live in this file, not in its doc comment. A non-obvious type trick keeps a one-line `//` note above its doc comment, where no hover shows it.

### Deliberate type errors

Deliberate type errors in `test/types.test-d.ts` are `// @ts-expect-error` directives, never `tsd`'s `expectError(...)`.

- `expectError` leaves a real diagnostic that `tsd` swallows and every other tool reports, so the file could not be part of the `tsc` gate, and it showed red in an editor.
- A directive is as strong. It reports `Unused '@ts-expect-error' directive` if the error stops occurring, and `tsd` fails on that.
- A directive is satisfied by any error on its one line. So keep each suppressed expression on one line, small enough that only the intended mistake can fail it, and give each a reason.

### Context and error types

`Effect<T, E, Ctx>` carries the value, the error union and the context.

- Each `effectPipe` step has its own context type, and the pipeline's is their intersection. One shared `Ctx` was inferred as `unknown` whenever a step declared none, which switched context checking off for the whole pipeline. `unknown & AppCtx` is `AppCtx`, so a step that reads no context costs nothing.
- `runEffect` and `recordEffect` require the context when the flow's context type is not `unknown`, since the runtime would hand `Ask` an empty object. So does `replayEffect` given a `Resolver`, which holds no context; a trace carries its own.
- The context's type comes from the flow alone; see [A run's context is never inferred from](#a-runs-context-is-never-inferred-from).
- An error union survives without return annotations. Every function a flow is built from is typed from its whole return, so its `Failure`s join into a union, and a step that cannot return one contributes `never` (see below). `Failure` takes a `const` type parameter, so a string passed to it keeps its literal type with no `as const`.
- A step's declared union leaves out what a Command's function throws, which `runEffect` returns as a `Failure` all the same, so a result adds `Error` to it and the code handling the result checks for that first, as [A result's error includes `Error`](#a-results-error-includes-error) says.

### `effectPipe`'s overloads

`effectPipe` is 20 overloads, one per pipeline length, all in one shape: the input `T0`, then `R1` to `Rn`, each step's whole return. They are two thirds of `index.d.ts`.

- `scripts/effect-pipe-overloads.js` writes them between two marker comments, formatted with the repository's Prettier configuration so `npm run format` leaves them alone. A `Declaration parity` test fails when the file and the script's output differ.
- **Change them in the script and run `npm run generate`, never by hand.** A pattern meant for their type parameters once also rewrote ten return types.
- Their doc comment lives in the script too, since a marker between it and the first overload would detach it.
- Raising the ceiling is `MAX_STEPS`. Past 20, a pipeline is a compile error, and nesting is the workaround.

### Declarations that exist for a reason

Each of these is pinned in the tsd file, unless it says otherwise. The tsd file also covers the recording and replay types and `CallConfiguration`'s boolean `inherit`; extend it when touching those types.

#### `Retry`'s error and `RetryState`'s `R`

- `Retry`'s error is `E | RetryExhaustedError`. An abort escapes as its own `E`.
- `lastError` is `unknown`, since only a thrown value reaches it, and nothing declares what a function throws. The type parameter defaults to `unknown` for a caller who knows what their function throws, as the tests in `test/core.js` and `test/replay.js` do with `RetryExhaustedError<Error>`.
- With `onExhausted`, the error is `E` and the fallback's, and that overload comes first.
- `RetryState`'s fourth parameter, `R`, is what the retried tree succeeds with. `next` receives it, and it types `effect` and the fallback. It defaults to `T`, which is right for a `Retry` as built.
- `Effect`'s `Retry` member takes `any` for `R`, as its `Command` member does, since once a pipeline continues past a `Retry`, its `next` receives the retried Command's value rather than the pipeline's. It was typed with `T`, so a test walking a flow through a `Retry` that starts a pipeline needed a cast, which the checkout experiment found.
- `effect` is typed `Effect<R, any, Ctx>`, since the node declares its own error.

#### `UndoState`'s `U`

- `UndoState<T, E, Ctx, U>`'s fourth parameter, `U`, is what the undo function returns, so a test walking a flow calls `node.undo(undefined, undefined)` and gets that Effect's own type, ready for `assertCommand`, with no cast. `Effect`'s `Undo` member takes `any` for it, as its `Retry` member takes `any` for `R`, so an `Undo` built with any undo is still an `Effect`, and `AnyEffect` lists `'Undo'` among its types.
- `undo`'s `failure` is `FailureState<E | Error> | undefined`, with `E` the step's declared error, since a thrown call reaches it too, as a result's error adds `Error` (see [A result's error includes `Error`](#a-results-error-includes-error)). `value` is `T | undefined`, since a step that failed has none.
- `EffectValue` and `EffectError` read an `Undo` as the step it wraps, so wrapping a step changes no pipeline's value type and the error union is unchanged: an undo's own failure never reaches the result.
- `EffectContext` reads an `Undo` as the step's context and the undo's, as `Retry` adds `onExhausted`'s, so `runEffect` requires the context an undo reads. Without it, the undo's Command would fail at runtime on the missing service, reported only where `onUndoFailed` is wired.
- `onBeforeCommand`'s `step` is required, so a call that leaves it out does not compile; see [Hooks see undo steps](#hooks-see-undo-steps).

#### Every `next` is a method signature

Every state's `next` is a method signature rather than a function-typed property. Under `strictFunctionTypes` a property's parameter is checked contravariantly, so a Command whose function only throws, a `CommandState<never, ...>`, was not assignable to `Effect`. Method parameters are bivariant.

#### `Parallel`'s non-settled overloads accept only `settled?: false`

A `settled` known only as a `boolean` matched the overload that types `next` as values, while the runtime handed it outcomes. An options variable used only for its `limit` is typed `{ limit: number }`. They take `settled: undefined` too, which the runtime reads as not settled, and a `settled` typed `boolean | undefined` still matches neither kind of overload. The error says `Type 'boolean' is not assignable to type 'false'`, since `N` has a default that any `next` fits (see Defaults below), and the last overload takes either a `next` or the options.

#### `Parallel`'s last overload takes either a `next` or the options

When a call matches no overload, TypeScript 7 reports only the last one, and TypeScript 5 does the same once more than three take the call's number of arguments. The last overload took a `next`, so in the October 2026 DX experiments `Parallel(branches, { settled: flag })`, with `flag` a `boolean`, was reported as `'settled' does not exist in type '(values: [number]) => Effect<...>'`. The fix in 0.22.0 for a three-argument call did not reach it. The last overload's second parameter is now a type parameter constrained to either a `next` that takes the values or the non-settled options, so the error names what is wrong with the argument actually passed. It takes no third argument: it took the options there too until a later DX round, and a three-argument call under `settled: true` whose `next` returned a plain value was then reported against its `next`, typed for the values, as `Types of parameters 'outs' and 'values' are incompatible` rather than `Type 'number' is not assignable to type 'AnyEffect'`. A three-argument call is reported against the overloads above it, as it was before, and passing the options twice is still refused. It accepts only calls the overloads above it accept, so no call is typed by it, and its return type is loose for that reason. A test in `test/parallel.js` pins the messages, since `tsd` sees only whether a call fails.

#### `Command` without a `next`

`Command`'s exact overload defaults `T` to `R`, so a `Command(fn)` with no `next`, whose `N` takes its default, passes its function's result through as its value, can fail with nothing, and reads no context. Typed any other way, a `Command(fn)` inside an annotated step inferred its value as `unknown`, and `Retry(Command(fn))` failed to compile in the shape the README recommends.

The case had its own first overload until the October 2026 DX experiments. That overload declared `next?: undefined`, so every mistake in a `next` was reported against it as well, as `not assignable to parameter of type 'undefined'`, a third report above the one that named the mistake.

#### `Command`'s last overload

`Command` ends with an overload that keeps the defaults of 0.15: `R` for the value and `unknown` for the error.

- Given some type arguments, TypeScript infers none of the rest, so they take their defaults. The exact overload's error defaults to `never`, which refused `Command<User | null>(fetchJson, (u) => (u ? Success(u) : Failure('not_found')))`, the usual way to type a JSON response, which had compiled. A `next` that keeps the value and cannot fail fits the exact overload's defaults, so it contributes `never` to the union rather than `unknown`.
- A call with no type arguments matches an exact overload first and keeps its exact types, which is why the fallback comes last.
- `Ask` and `Retry` have no such overload, deliberately. Partial type arguments are rare there, and the extra overload turned the two-line error for their commonest mistake, a callback returning a plain value, into a report on every overload. So there, a step that can fail needs every type argument or none.
- Nor does `Ask` have one that catches `Ask<AppContext>((ctx) => ...)`, which reads the context type as the value and leaves `ctx` typed `unknown` (an October 2026 DX experiment lost time to it). A last overload whose function must return a hint was tried: the commonest mistake then carried the hint too, on TypeScript 7 and 5.9, and `'ctx' is of type 'unknown'` stayed, since the first overload types the function's parameter. The hover and the README's typed-context section say what the first type argument is instead.
- `Parallel` has none either, since its type parameter is now the branches, and `effectPipe` never accepted partial type arguments.
- The README recommends writing the Command function's result type instead, which keeps every other type inferred.

#### `Failure`'s type parameter is `const`

A string error keeps its literal type, so an inferred union needs no `as const`, which the experiments otherwise wrote on every error string.

- An object error becomes readonly with literal properties, still assignable to a mutable type, and an array error a readonly tuple, which a mutable array does not accept.
- `Success` has no `const`, since a literal or readonly value would narrow what later steps receive. So a string inside a `Success` object widens, and a later step that tells values apart by it refuses the value far from where it was built; the October 2026 DX experiments hit it twice. The README and `Success`'s hover say to give the type where the value is built.

#### Functions are typed from their whole return

Every function a flow is built from that returns an Effect is typed from its whole return: an `effectPipe` step, `Command`'s, `Ask`'s and `Parallel`'s `next`, and `onExhausted`. That return is `R1` to `Rn` in a pipeline and `N` elsewhere, and the value, error and context are read out of it with `EffectValue`, `EffectError` and `EffectContext`, which distribute over a union.

A step that returns one of several Effects, as a step that branches does, needs every context any of them reads, so `EffectContext` intersects the contexts of a union's members, as `effectGen` does, where `EffectValue` and `EffectError` join them. It took the union until October 2026: a branch that returned a plain Command beside an `Ask` contributed `unknown`, which erased the requirement, so `runEffect` compiled with no context and the flow read `undefined`, and two `Ask`s reading different contexts needed only one of them. A DX experiment found it. One gap is TypeScript's own: of two branches whose contexts differ only by fields one adds, as `{ a }` and `{ a, b }` do, TypeScript keeps one member of the union before any type sees it, since each `next` is a method signature and the two are subtypes of each other, so the wider context can be lost. `effectGen`'s `Step` carries its context as a function parameter for this reason; a node cannot without making every annotation such as `Effect<User>` refuse a flow that reads a context.

Why:

- One type parameter per error didn't join errors. Inferred from `Effect<T, E, Ctx>`, it took one candidate per `Failure` and picked one of several object errors rather than joining them, so a string error and an object error in one function did not compile.
- Once `const` kept literals, neither did two objects told apart by a literal `code`, the usual way to write typed errors, which had compiled on 0.15 with the code widened to `string`. The DX experiments found it in a checkout.
- Values join the same way.

The constraint:

- The constraint is `AnyEffect`, which has no type parameters. So a call written inline in the function, which takes the constraint as its contextual type, has nothing to infer from it, and a mistake is reported as not assignable to `AnyEffect`, a name with a doc comment.
- Alternatives leaked `any`. `Effect<any, any, any>` leaked no `any` there in the shapes tried, but `readonly Effect<any, any, any>[]` did as `Parallel`'s constraint (see below). So did the alternative tried first, a naked `F extends FailureState<any>` added to the returned union, which joined the errors as well.

Defaults:

- `N` comes last and defaults to `Effect<T, E, Ctx>`, so explicit type arguments, such as the README's `Ask<Product, 'not_found', AppContext>`, type a call exactly as before, and no overload was added.
- `effectPipe`'s `R1` to `Rn` default to `never`, which reads as no value, no error and an `unknown` context. A step cast to `any` leaves nothing to infer, and the constraint alone made its context `never`, so `runEffect` demanded one.
- `Parallel`'s `N` defaults to `Effect<any, never, unknown>`, which keeps the error `never` and the context `unknown` for the same reason. It defaulted to `never` until the October 2026 DX experiments. When no overload matches, TypeScript reports each candidate with `N` at its default, since it infers nothing from a `next` whose parameter it has not yet typed, so every candidate reported `next`'s result as not assignable to `never`, and a `settled` typed `boolean`, the real mistake, went unmentioned. With a default any `next` fits, the error names the option.

What it buys, and what it costs:

- A step that cannot return a `Failure` adds `never` to the union, such as a Command with the default `next` or a pure step that only succeeds, and a `next` that can only fail adds `never` to the value. So the Quick Start written in TypeScript reports its exact errors, and a step that either succeeds or compensates and then fails, `ok ? Success(order) : Command(refund, () => Failure('declined'))`, compiles in a pipeline.
- An expected type cannot feed the inference, because a result's types are read through conditional types. A pin that expected `unknown` for a `next` that only succeeds had passed only because `expectType`'s own parameter fed it.
- The type aliases keep `unknown`, since an annotation such as `Effect<User>` that leaves the error out means any error.

#### `commandName` takes a `CommandState`

It takes a `CommandState`, not an `Effect`, since the runtime throws for anything else. So a TypeScript walk narrows each step first, as the README's `assertCommand` does.

#### A run's context is never inferred from

`runEffect`, `recordEffect`, `replayEffect` and `timeTravel` read the context's type from the flow, and wrap the parameter that takes the context in `CheckedContext`, so TypeScript infers nothing from it.

- Inferred from both, a variable typed with fewer fields than the flow reads widened the context to its own type, and the flow still matched, since every `next` is a method signature and so takes a wider context bivariantly. A DX experiment passed a shell's typed context that lacked a field the flow read: it compiled, and the run returned `'start+undefined'` where the type said `string`. A fresh literal was already refused, by the excess property check, which is why it went unnoticed.
- `CheckedContext<T>` is `[T][T extends any ? 0 : never]`, an indexed access TypeScript defers, the usual stand-in for `NoInfer`, which arrived in 5.4, after the 5.1 minimum.
- It wraps the bare `Ctx`, as in `ReplayOptions<CheckedContext<Ctx>>`, never a whole options type. `T extends any` resolves at once when `T` is an object type such as `ReplayOptions<Ctx>`, so wrapping the options let the context be inferred through them as before.
- A `Resolver` passed with no context, for a flow that reads one, reports that a `Resolver` is not a trace, since the trace overload is the only one whose argument count fits. The overloads cannot steer that message, so `replayEffect`'s doc comment says a `Resolver` needs the context passed.

#### A run's name is not part of its context

`flowName` names a run for `onRun`, and so in traces and spans. It is `runEffect`'s `callConfig.flowName` and `recordEffect`'s `flowName` option, and `replayEffect` hands `onRun` the trace's own `flowName`, so a replay under `hooks: true` names its run as production did. `configureEffect` refuses it, since a name belongs to one run.

It was `context.flowName` from the telemetry release until 0.22.0. So `Ask` and `onBeforeCommand` saw it, every trace stored it twice, a flow that read no context needed one to be named, and a user's own `flowName` field named the run. Its type needed `RunContext<Ctx>`, which added `flowName` to a typed context so a literal carrying it passed the excess property check, kept `unknown` for a flow that reads none, and added nothing to `undefined`. In three October 2026 DX rounds a newcomer passed it as `recordEffect`'s option first. Supporting both places was weighed and dropped: it kept every cost above, added a precedence rule, and would have broken a second time when the context form went. A `flowName` left in a context is ordinary data now, which a typed context refuses as an unknown key and an untyped one carries silently, so the changelog marks the move as breaking.

#### Hook and recording types

- `CommandInterceptor` is a union of an async and a plain function type, since in JavaScript a JSDoc `@type` on an async function must declare a `Promise` return.
- `StepRunner`'s `step` and `RunWrapper`'s `run` are declared present, as are `StepInfo`'s `name`, `type`, `path` and `context` and every field of `RunInfo`, since the runtime always passes them. So a wrapper that calls another hook without passing the object on does not compile, and a test that builds a step itself gives it the fields a hook reads.
- `redact`'s value is `any`, since every redact spreads or reads it.
- A step's `type` is what the runtime passes, so a hook can switch on it: `'Command' | 'Parallel'` in `StepRunner`, and `ReplayStep` adds `'UndoStart'`, since a replay asks a `Resolver` about each undo's start, which no `onStep` hook sees. A hook that declares it `string` still fits. `TraceEntry`'s `unrecorded` stays `string`, though the recorder writes only `'redact'` or `'copy'`, since a trace imported from a JSON file widens it to `string` and has to stay a `TraceLog`, and a replay reports a cause it does not know as not recorded.
- Every optional option and hook field, `flowName` included, is declared `T | undefined`, since the runtime treats `undefined` as left out (`checkOptions`, and the rule that only `undefined` leaves a hook out). Under `exactOptionalPropertyTypes` a field declared `T` refuses a value typed `T | undefined`, which is how a value read from configuration is typed, so `Retry(cmd, { retries: config.retries })` did not compile, and neither did a project that copied the recording example, which passes `redact` and `stack` on as it gets them. Only `version` took `undefined`, and it was checked by hand. `tsd` now runs with the flag (`package.json`), so each field is pinned, while `test:ts-minimum` and `tsc -p jsconfig.json` compile the same type tests without it. A test compiles each example under the flag as well, since users copy the examples into their own projects; the telemetry example set a span status `message` to `undefined`, which OpenTelemetry's `SpanStatus` refuses there.
- `Retry`'s `onExhausted` broke that rule until October 2026. One overload required it to be a function and the other did not declare it, so `onExhausted: undefined`, or a fallback chosen at runtime, matched neither, though the runtime treats it as left out. A DX agent split one `Retry` into two to get past it. The overload without a fallback now takes `onExhausted?: ((error) => N) | undefined` and keeps `RetryExhaustedError` among its errors, since the fallback may be absent, rather than a third overload that would lengthen the error for a mistaken option. `N` comes after `Ctx` there, so type arguments given as `<T, E, Ctx>` keep their meaning.
- Left as they were: `onExhausted`, whose presence changes the error type, as `settled`'s changes what `next` receives; and the trace's data types and `CommandMeta`, which are data rather than options.
- `recordEffect`'s trace types its input `unknown`, since a flow's type holds no input, as a trace read back from storage does. It was typed from the input argument until 0.20.0, which was wrong whenever `redact` changed the input's shape or the trace marked it `unrecorded`. A test replaying from memory rebuilds the flow from the input it already holds.

#### `Parallel` reads its types from the branches

`Parallel` reads each branch's value, error and context from the branch itself, through `ParallelValues`, `EffectError` and `ParallelContext`, which combines branch contexts the way `effectPipe` combines its steps'.

The branches were once typed with one shared error and context that nothing inferred, so both were `unknown`. Every `Parallel` read as needing no context, so a branch reading `AppCtx` let `runEffect` run with none and `Ask` got `{}`. And every pipeline holding a `Parallel`, including every loop the README teaches, lost its error union.

Three details of the declaration each close an `any` leak or keep TypeScript 5.1 working:

1. The branches are checked by `ParallelBranches`, a conditional, rather than by a constraint. A constraint such as `readonly Effect<any, any, any>[]` is also the contextual type of each branch, and an `Ask` or `Retry` written inside the array took `any` from it.
2. `B extends readonly unknown[] | []` infers an array literal as a tuple, since a `const` type parameter does so through `ParallelBranches`' intersection only from TypeScript 5.4. Before that, the branches collapsed into one array type and the `any` leaks came back.
3. `next` is typed from its whole return, whose error comes through `EffectError`, a conditional that offers nothing to infer from, so the expected return type cannot feed it. A bare `E` in a union with the branches' error was inferred from it as well, and inside `effectPipe`'s arguments that came out as `any`; the non-settled return type once avoided that by writing the error as `[E][E extends any ? 0 : never]`. A defaulted type parameter for the branches' error leaked the same way, and let a too-narrow annotation compile.

Under `settled`:

- The node's error is `next`'s alone, since a branch's failure reaches `next` as an outcome.
- `ParallelState`'s sixth parameter, `BranchError`, types `effects` with the branches' errors, and `Effect`'s `Parallel` member takes `any` there, so a settled node stays assignable.
- `ParallelOutcomes` takes the branches, so each outcome carries its own branch's error.

`EffectValue`, `EffectError` and `EffectContext` are named for general use, because every type in a `.d.ts` module is public whether or not it says `export`.

#### A node's options are `readonly`

`RetryState`'s and `ParallelState`'s `options` are `Readonly`, since the constructors keep a frozen copy of what they checked. Declared changeable, they let TypeScript accept `node.options.retries = 0`, an assignment that throws when it runs, in strict mode. Two `@ts-expect-error` lines pin it.

- `Step<X>` carries `X` under a `unique symbol` declared only in `index.d.ts`, and `index.d.ts` ends with `export {}`, so only declarations marked `export` are public. Without that line a declaration file exports every top-level declaration: the symbol showed up as a value the runtime lacks, which the `Declaration parity` test caught, and the `Gen*` helpers and `CheckedContext` were importable, which made them API by accident. An optional `__effect` property stood in for the symbol until then, and showed in editor completion. Its iterator is typed as yielding the `Step` itself, which never happens at runtime either; together they are how `effectGen` reads each step's Effect type out of the body's yield type. The generator's `next` type is `unknown`, since each `yield*` takes its result type from its own `Step`, which one `next` type could not express. `effectGen` checks what a body yields with a conditional type, `Y extends Step<any, any> ? Y : YieldStarStep`, rather than a constraint on `Y`. A bare `yield effect` broke the constraint with a seven-line error about `IteratorResult` and `exactOptionalPropertyTypes` that never mentioned `step`; it still runs to seven lines, but its last says the yielded value lacks a property named `write yield* step(effect)`, which TypeScript 5.1 shortens to naming `YieldStarStep`. Both TypeScript readers in the October 2026 DX experiments hit it. Unlike the check on a body's return described above, it keeps generic helpers compiling, since a step of a type parameter is still a `Step`, so TypeScript resolves the conditional at once. `effectGen`'s error union is written out in its return type rather than named by an alias, since TypeScript showed an alias unexpanded, as `GenError<Step<...>>`, in hovers and errors for some flows, and the October 2026 DX experiments could not read the union from it. `GenContext` drops a step whose context is `unknown` before intersecting, since `unknown` in a union would make the whole context `unknown` and erase every requirement, which is what the spike's first version did. `yield step(x)` without the star compiles, since a `Step` satisfies the yield type; the runtime refuses it. A returned step or Promise compiles. A check that refused them, by intersecting the body with a conditional type on its return, also refused every generic helper, such as `<T>(effect: Effect<T>) => effectGen(function* () { return yield* step(effect) })`, since TypeScript cannot resolve a conditional on a type parameter; the runtime refuses both with an `EffectTypeError`. TypeScript drops a member of a union that is a subtype of another, and a generator's yield type is such a union, so of two steps whose types differ only in the context they read, one disappeared, and with it, often, the wider requirement: a flow compiled without context it needed. `Step` therefore also carries its context as a function parameter, which TypeScript compares the opposite way, so it can drop only the step that reads less. `ContextNeeds` boxes each step's context as `{ context: C }` before intersecting, since intersecting the members of a union context one by one turned `A | B` into `A & B`, which can be `never`. An `any` return counts as a plain value (`IsAny`), since it would otherwise match both branches of every conditional and turn the error union into `any`; a `Failure` returned beside it is still absorbed, since `any` absorbs the union of returns.

## Reference integrations

`examples/opentelemetry-example.js` is reference code, not part of the library, `flight-recorder.js` is the second entry point, `pure-effect/flight-recorder` (see [Recording ships as its own entry point](#recording-ships-as-its-own-entry-point)), and `testing.js` is the third, `pure-effect/testing` (see [The testing helpers](#the-testing-helpers)). The rule for the first two is that observing a run never decides it.

- The example ships in the package under `examples/`, through the `files` list, so an application can copy it from `node_modules`. `exports` offers only `index.js`, `flight-recorder.js` and `testing.js`, so the example cannot be imported as part of the library.
- All three have suites, so edit them only with `npm test`.
- `examples/recovery-job.js` is the recovery job the failures guide teaches, whole and typed, to copy. It was in the guide until December 2026, as a block of 82 lines followed by a test of 95, which buried the idea. The guide now shows the parts a reader has to understand, with the lease, the check for a saved booking and the page to a person kept in, since a copy without one of those refunds a finished booking, undoes a running one, or tells nobody. The long test is the example's suite. The guide and the file say the same thing twice, so change them together.
- Each ships a declaration file beside it, the testing helpers too, which `scripts/js-declarations.js` writes from its JSDoc, and a test fails when one differs from what it writes. They shipped as JavaScript alone until 0.22.0, so a TypeScript project that copied one needed `allowJs`, which also type-checked the copy under its own settings: the telemetry example's SDK imports then failed a project without the SDK installed. A TypeScript reader raised it in every October 2026 DX round. Generating the declarations keeps them in step with the code. `startTelemetrySdk`'s JSDoc declares its result as what a caller uses, `{ shutdown() }`, since the SDK's own type would put the SDK back in every declaration that imports it, and each optional field is declared `T | undefined`, as `index.d.ts`'s are.
- Each exports a function that returns a configuration (`telemetryHooks`, `recordingHooks`), which is the form that composes, and one that installs it (`enableTelemetry`, `enableRecording`). Nothing happens on import.
- The example imports the library as `'pure-effect'`, which resolves to this repository through `package.json`'s `exports`, so a copy runs as it is in a project that installs the library. The examples imported `'../index.js'`, so every evaluator's copy failed with `Cannot find module`. A test imports the example from such a project.
- The flight recorder imports `'./index.js'`. Nobody copies it, and in an installed package both that path and `'pure-effect'` resolve to the same file, so it shares the `configureEffect` state of the application that imports the core. A test imports it as `pure-effect/flight-recorder` from a project that installs the library, through `import` and through `require`, and checks a run it records went through that shared state.

### Telemetry

It opens a span per run in `onRun`, a child span per Command in `onStep`, and one per `Parallel` around its branches' spans.

- Spans carry names, timings and status, never values. Values belong in a trace, where `redact` strips them and a replay can use them. A span attribute can be redacted neither afterwards nor before a password in an input reaches the backend.
- A step span carries its `path` as `effect.path`. A path is a position built from the flow's shape, not a value, so it fits the rule above. Without it, every `Retry` attempt and every branch built by one function was an identical span, which made a retry-heavy trace unreadable in an October 2026 DX experiment. The span name stays the Command's name, so names do not multiply.
- `onStep` must `await op()` and return its result.
- Nothing ahead of the run may throw, since serializing a cyclic input there once left flows unexecuted.
- It marks the run's span when an undo fails, through its own `onUndoFailed`, since a failed undo leaves something in place that the run's result does not show. It finds that span under a context key of its own, set in `onRun` with `context.with`, not through `trace.getActiveSpan()`: a rollback inside a `Parallel` branch runs inside the `Parallel`'s step span, so the active span there is the wrong one.

### The flight recorder

- It keeps one recorder per run in an `AsyncLocalStorage` scope. `onRun` packages the input and the context it is handed before the run, and `onStep` passes `path` on.
- An error from `keep` or the sink goes to `onSinkError`, by default `console.error`, rather than replacing the run's outcome. The wiring copies the input and the context in `onRun` ahead of the run, where a throw would stop the run before it started, so it relies on `toTrace` never throwing. A field it cannot copy is marked `unrecorded` on the trace and warned about, rather than left out and reported to `onSinkError` with nothing on the trace to say so.
- `keep` is handed the run's outcome and its trace's entries, and by default keeps a run that ended in a `Failure` or in which a Command threw. It kept only Failures until October 2026, and DX experiments kept losing the run they most wanted to replay, one that ended in a `Success` after trouble: a dead-lettered delivery, a charge that went through on a retry, a batch whose items failed. A thrown step is already marked `threw: true`, so the wider default costs one pass over the entries and catches the first two. A settled batch's failures are returned, not thrown, so until December 2026 only a `keep` that reads the result could see them; see [A settled batch that collected a `Failure` counts as failed](#a-settled-batch-that-collected-a-failure-counts-as-failed). Keeping every run was weighed and left, since it puts every production run in storage.
- `sample` stores a share of each kind of run in place of `keep`, for an application whose routine failures fill its storage: the default keeps every returned `Failure`, and a rejected email is one. There are three kinds rather than two, since a `Failure` a step returned is often routine while a throw is the run most worth replaying, and a run in which a Command threw is `threw` whatever it ended in, as the default `keep` treats it; so is one whose own code threw. A share is counted for each flow and kind rather than picked at random, so the first failure of a kind is always stored, the share is exact, and a test needs no stand-in for `Math.random`. The cap comes after the shares and counts every kind together, since the flood it exists for is a fault that makes every run throw. Giving `sample` and `keep` together throws, since two things deciding the same run would need an order nobody could guess; `keep` gets the `flowName` so one written by hand can vary by flow as `sample` does, and the run's `kind` so it need not copy how `sample` counts one. The choice is made after the run, which saves storage and none of the copying: choosing before the run was weighed, and a failure is not known by then.
- The default also keeps a baseline of successful runs, `sample.baseline`: the first of each flow in each process at once, then one every 60 minutes. The maintainer's choice, made in December 2026. In that month's DX experiment, four apps were each given a planted bug, and a fresh agent found each from its production traces. Three of the four bugs returned wrong data and failed nothing, so every run ended in a `Success`, and each was found by reading a successful run's trace: what a Command returned next to what the flow stored. All four apps had set `keep: () => true`; under the default, none of those three would have had a trace.
    - A count over time, not a share of runs. A share such as `succeeded: 0.01` grows with traffic, and a default cap would have to be the shared `perMinute`, where successes could crowd out failures. The baseline's storage is fixed: flows times processes, once an hour, plus the first. The first one comes at once, since a deploy that brings in a bug starts new processes, and their first successful run shows it.
    - Privacy was weighed. The default already stores customer data in the input and context of every failed run, so a baseline adds volume, not a new kind of data, and `redact` covers it the same way.
    - Its own key, rather than a second form of `succeeded` such as `{ share, every }`, which would give one key two types. Not `succeededPerHour`: beside `perMinute`, a cap, it would read as a cap on successes rather than a promise to keep some.
    - A successful run kept by any rule resets the flow's clock, so a `succeeded` share and the baseline never double up. A baseline counts toward `perMinute`, like any stored trace, and one the cap refuses stays due, so the next successful run is kept. A `keep` written by hand decides alone and keeps no baseline: two rules deciding one run would need an order, as `sample` and `keep` together would.
    - A bug only some inputs set off can miss it. For that, the recording guide points to a `succeeded` share, or a `keep` that reads a feature flag while an incident is open.
- `sink` gets a second argument, `{ kind, baseline }`, saying why the trace was kept, added with the baseline. The flight recorder already works out each run's kind; a sink could only work it out again by repeating that rule, which fails without a recorded outcome, and could not tell a baseline from a run a share kept at all. With it, storage can file or expire baselines apart from failures. A sink written for one argument is unaffected.
- A run with a failed undo is in the default `keep`, beside one that failed or threw, and `keep` gets the run's failed undos, as `run.undoFailed` since December 2026. `sample` has a fourth kind, `undoFailed`, which takes precedence over `threw`, `failed` and `succeeded`, with a default share of 1, since a run that succeeded after one attempt's undo failed would otherwise count as `succeeded`, whose default share is 0. The flight recorder learns of failed undos through its own `onUndoFailed` in its layer, which forwards each to the run's recorder for the trace, so it sees one that ended in a returned `Failure` or a veto as well as a throw, and in a run that succeeded. It reports each run's to its own `onUndoFailed(failures, flowName)` option, kept or not, which defaults to `console.error` as `onSinkError` does: the core stays silent, and this entry point is the application's wiring. The default prints the errors as the trace keeps them, after `redact`, rather than the live ones: a user who keeps a payment gateway's payload out of stored traces with `redact` would not expect it on stderr, which is often shipped to a third-party log service. A throw from that report goes to `onSinkError`.
- A run that rejects because its own code threw is offered to `keep` as a `Failure`, and sent to the sink before the rejection is rethrown, since those are the runs most worth replaying. `recordEffect` rejects without its trace, since in a test or a script the error is already in front of the caller.

Kept traces of these kinds produce a warning through `onWarning`, by default `console.warn`, once per flow:

- A trace of a flow that carries no input, since it cannot rebuild its flow, and the time to find out is before an incident.
- A trace with steps named `'anonymous'`, since a replay tells steps apart by name. In the experiments, a refactor that swapped two inline arrow Commands replayed as a `Success`, with each handed the other's recorded result.
- A trace that `maxEntries` cut short, since it replays only up to the first step it lacks, and the default cap of 500 cuts a long batch run short without anyone having chosen to.
- A trace holding values the recorder could not record, since it replays only up to the first of them, and nothing else says so until someone replays an incident.

### `keep` takes the outcome and the run

The maintainer's choice, made in December 2026, before 1.0, with [The wrapping hooks take two arguments](#the-wrapping-hooks-take-two-arguments). `keep` was `(result, entries, flowName, undoFailed)`: it gained `flowName` as a third argument in 0.24.0 and `undoFailed` as a fourth in 0.25.0, the same growth one argument at a time that the hooks had. It is `keep(result, run)`, with `run` as `{ flowName, kind, entries, undoFailed }`, so the next thing it needs is a field.

- `kind` is the run's kind as `sample` counts it, which `sink` already got. The rule now reads a settled `Parallel`'s decisions, so a `keep` without it would copy a library rule.
- `recordingHooks` refuses a `keep` declaring more than two parameters, as `checkConfiguration` refuses such a wrapping hook: one written for the older shape would read `run` as its entries and throw on every run, each throw reported to `onSinkError`.

### The flight recorder refuses an option it does not read

`recordingHooks` took its options apart and ignored the rest, so `{ redcat }` recorded every value unmasked and said nothing, though `REFERENCE.md` said every options argument refuses a name it does not read. An agent in a December 2026 DX round found it by probing. A `redact` that was not a function was worse placed still: the recorder inside refused it as each run started, which rejected the run. Both are now refused as the hooks are built, by `checkRecordingOptions`, a small copy of the core's `checkOptions`, which `index.js` does not export. A new option gets a rule in `optionRules`, or the hooks refuse it.

### A report says which run it is about

The maintainer's choice, made in December 2026, before 1.0. `onUndoFailed` was `(failures, flowName)` and `onSinkError` `(error, flowName)`, and in that month's third DX round two agents of four had a failed-refund alert they could not trace to a request. Both take the run second, as `keep` does: `{ flowName, context }`, so the next thing they need is a field.

- `context` is the live object, as a hook's `step.context` is, not the trace's redacted copy: a report runs in the application, which has it already. `flowName` is `''` for a run with none, as `keep`'s is.
- `onWarning` keeps `(message, flowName)`: it warns once per flow, not about a run.
- Nothing refuses a handler written for the older shape, since both shapes take two arguments: in JavaScript one prints `[object Object]`, and TypeScript refuses one that types `flowName` as a string.

### A settled batch that collected a `Failure` counts as failed

The maintainer's choice, made in December 2026. A settled `Parallel` hands its failures to `next`, so a batch whose items failed ends in a `Success` with nothing thrown, and the flight recorder counted it `succeeded`: kept only as a baseline, if at all. A round 4 DX agent named it what it hated most, since the README recommended a `keep` that read the result, and `keep` cannot be given with `sample`, so keeping those runs meant giving up the default shares and the baseline.

- A settled `Parallel` whose `next` gets a `Failure`, a batch `stopIf` stopped included, returned or from a Command that threw, records `failed`, those branches' indices in array order, in its decision. It is absent when none failed, so a decision that holds no news is unchanged, as `threw` is absent unless a branch threw. A `Parallel` that is not settled, and one an enclosing `Parallel` cancelled, has none, since its `next` gets no outcomes.
- The flight recorder's `onStep` reads `failed` off the decision `op` returns, and counts the run `failed` unless it is `undoFailed` or `threw`, which take precedence as before. It reads the decision as a hook rather than scanning the trace's entries, so it needs no path and still sees a decision `maxEntries` dropped.
- Indices, not errors, so `redact` has nothing new to see and the decision stays free of user data.
- A replay does not check `failed`. Which branches failed is what the flow computed from the answers the trace holds, and a replay proves the Commands, not what the flow computes (see [Recording and replay](#recording-and-replay)). A replay that ends differently says so through `changed`.
- A new kind, `partial`, was weighed and left: it would give `sample` a fifth key and every `keep` and `sink` a fifth case, for runs that need the same treatment as `failed`. An application whose batches fail items routinely lowers `sample.failed`, as one whose routine failures fill its storage already does.

A run with no `flowName` gets a warning too, once, kept or not, since the name decides how runs are counted as well as where their traces go: every unnamed run shares `''`, so `sample`'s shares, the baseline and `perMinute` pool across flows. In the third December 2026 DX round an agent found that only from its trace filenames. Defaulting the name to the flow's function name was weighed and dropped. A run is handed a built flow, and `effectPipe`'s result does not carry the name of the `const` it was assigned to, so only a named generator function would have one, and a bundler that renames functions, or a refactor, would move a flow's runs into another bucket without a word. A Command's name falls back to its function's, but replay refuses an unnamed one and the flight recorder warns about it, for the same reason.

### The journal writes steps down as they happen

The maintainer's choice, made in December 2026. The recorder keeps a run's entries in memory until the run ends, so a killed process left no trace of the runs it was in the middle of. In that month's isolated DX round, three of four agents killed their own process as a rehearsal, found nothing stored, and wrote a step log by hand.

- `journal` is a callback, not a file writer: where a crash record can live depends on the deployment, and the flight recorder already leaves storage to `sink`. It costs `index.js` nothing, since the recorder builds each entry, through `redact`, as its step ends.
- It is synchronous. A step's start has to be on disk before its I/O, and an awaited write would delay every step and could still be pending at the kill. One that returns a Promise is warned about rather than refused, since the run has already begun.
- `unfinishedRuns` ships because working out which steps were in flight copies library rules: which entry closes which start, that branches share one list of entries, and that a step past `maxEntries` ended though it has no entry, which is what the `'dropped'` event says.
- `'start'` carries the Command's `meta`, since a killed charge is only worth finding if someone can say whose it was. It is written before the entry exists, so `redact` gets a journaled Command's `meta` twice, once for each. The flight recorder packs it through a `recorder` of its own, as an input (`recordedMeta`), because the copying and the rules for a `redact` that throws are private to `index.js`, and an export for one caller would be public.
- The trace `unfinishedRuns` rebuilds holds `inFlight` itself, as well as the run beside it, since a trace is often stored and replayed alone. A replay of one stopped at the step in flight with the message for any step a trace lacks, which blamed a veto or a changed flow and suggested `onMissing: 'execute'`, the one thing not to do with a charge that may have gone through. In December 2026's DX rounds four agents read it as a fault in the replay. Such a stop is still a `ReplayError`, marked `recordingEnded`, so `timeTravel` says where the recording stops rather than that the replay failed. A flow that asks for another Command where one was in flight is a `TimeParadox`, under `'execute'` too, as for a recorded step. Entries dropped under `maxEntries` are still blamed first for a step that was not in flight, since the run may have passed it.
- The guide's example names each file after its process, reports only files whose process is gone, and moves each one it reported. Its first version read every file in the folder and left all of that to a list of warnings below it, and in two DX rounds in a row agents wrote a journal that would report another process's live runs as crashed. A file with the reader's own process ID counts as a dead run's, since a container's process often gets the same ID at every start. It stays an example rather than a shipped file writer, for the reason above.
- `'end'` is written after the sink, so a process killed while storing a trace leaves the run in the journal.
- A failing journal is reported once per run, not per step, since a full disk fails every write. Later events are still tried: a missing entry only makes its step look in flight, which the docs say may or may not have happened.
- A run whose first line is missing is listed rather than skipped, since leaving out a crashed run is the failure the journal exists to prevent. Its trace names its input and context as `unrecorded`, so `timeTravel` refuses it instead of rebuilding the flow from `undefined`.
- It is for diagnosis, never for resuming. In the spike, replaying a journal's trace with `onMissing: 'execute'` did finish a simple run, but it charged again, charged a card number `redact` had masked as `***`, and refused a run killed inside a `Retry`, whose further attempts never run live. Durable execution also needs shared storage, an owner per run and something to restart the work, which is another product.

### The testing helpers

`pure-effect/testing` holds `assertStep`, `assertCommand`, `answers`, `everyRun` and `assertReproduced`, for tests only. It imports `'./index.js'`, as the flight recorder does, and its declarations are generated from its JSDoc.

Why it exists. In the November 2026 DX experiments, four agents each built a project with the library from the package alone. All four wrote their own Resolvers, answering by Command name and handing out lists with `shift()`. Both TypeScript agents copied the README's `assertStep` and `assertCommand` into a helpers file. Three told `Parallel` branches apart with a regex over `step.path` or a label built into `meta.name`. Each copied a rule or a format the library owns, which is the bar for a helper (see [A helper ships only when users would otherwise copy a library rule](#a-helper-ships-only-when-users-would-otherwise-copy-a-library-rule)). With the helpers shipped, a second round of four agents wrote no Resolver from scratch, copied no helper and parsed no path.

- **Any test runner.** The assertions throw an `Error` shaped like `node:assert`'s, with `name: 'AssertionError'`, `actual`, `expected` and `operator`, built without importing `node:assert`, so they run where the core runs. Mocha, Vitest and Jest each showed it as a diff and node:test printed both fields, checked in November 2026. They return the step they checked, typed as that kind of step, since Jest's and Vitest's `expect` does not narrow a type and a walk in TypeScript needs that narrowing at every step. A runner-specific matcher would lose it.
- **The message says why a walk stopped.** A `Failure` where a step was expected is named with its error, as in `got Failure("Email already in use.")`, since the reason the flow stopped is usually the answer to the failing test.
- **`answers` keeps the outcome wrappers.** An entry is `{ result }` or `{ error }`, a list of them, or a function, never a plain value. That is the Resolver contract, and a domain value with an `error` field cannot be read as a throw. A plain value is refused as the table is built, with the fix in the message.
- **The table is copied,** because the README's hand-written Resolver used up the caller's lists with `shift()` and had to warn every reader to build a fresh table per test.
- **Three kinds of entry, and nothing for per-item answers.** A `keys` option that answered a Command per item was built and dropped as too much to learn. `byBranch(list)`, which three agents asked for, was weighed and dropped: it answers by position, so it is wrong when the flow reorders its list and useless for a generator flow's `for` loop, which has no `Parallel`. A function entry over `step.branches` covers what `byBranch` would, in plain code. A key the flow attaches to a Command, so a test answers by item, is the open alternative.
- **`unused()` is opt-in.** It reports an entry the replay never asked for and a list it did not use up, the table's counterpart of a trace's `unreached`. It was dropped from the first spike to keep `answers` small, and three of four agents in the next round asked for it unprompted. In the round after, four agents asserted it in about 30 tests, by their own count, and it caught nothing, since a table drifts from its flow when the flow changes later, and each agent wrote both in one sitting; every message they provoked on purpose named the mistake. A test that spreads a shared table into its own sees the shared entries its scenario never reached, so the README says to check it where a test owns its whole table.

- **`asked()` lists every Command a replay asked about,** as `{ name, path }`, undo steps included, since six of six agents in the sixth `Undo` DX round used such a list, mostly to check that a refund was or was not asked for. A `Parallel`'s own step is left out, since it is no Command. Inside a `Parallel` the order is the order steps finished in, so the docs say to check membership or paths there. Each call returns a copy.

- **`assertReproduced` checks the four things a replay of a trace can get wrong at once:** a `TimeParadox` or `ReplayError` in its result, an `unreached` step, an outcome that changed, and no outcome to compare. Every incident test the outcome experiments wrote repeated those checks by hand, and forgetting one passes silently, as `changed ?? null` did (see [A trace can record how the run ended](#a-trace-can-record-how-the-run-ended)). It tells a fault by `name`, as the README tells a test to, since the marks are internal.

`branches` is on every step a Resolver gets, not only in `answers`, since the path's format belongs to the core. `branchesOf` reads it, beside `stepInfo`, which hands the same list to `onStep`, and `runParallel`, which writes the `p` segments, names it and `nodesAlong`.

#### `everyRun` checks a rule over every run

It came from asking what this library should have in place of runtime contracts (see [No contract API](#no-contract-api)). The rule worth checking is about a whole run, such as "a failed run refunds what it charged", which no single step can assert, and a flow that runs with no I/O can be run every way it can go. A December 2026 prototype over the failures guide's booking flow caught four planted bugs, and found that `chargeWithRetry` skips the refund when a charge that timed out is declined on the retry, so the guide now states the gateway rule that example relies on.

- **It ships because users would otherwise copy library rules:** how to answer an undo's start, which the prototype got wrong at first, how to tell a stopped replay from the flow's own failure, and how to find every run without missing one.
- **`outcomes`, not a table as `answers` takes.** A list there means in turn, and here it means any of these, so it sits under a key of its own.
- **Fewest departures first.** Each run branches from an earlier one by changing one outcome, and the queue is first in, first out, so the first run to break the rule is one of the simplest that do.
- **Nothing passes unchecked.** More runs than `maxRuns` fails rather than checking a part. The count is checked as each Command is asked for, since a loop whose first outcome never ends it would otherwise never end the run. A name no run asked for fails, since a misspelt one would leave its outcomes untried. A `check` that returns a boolean is refused, since `({ result }) => result.type === 'Success'` would pass every flow.
- **A flow must do the same thing again.** A run is found by the outcomes that lead to it, so one that asks for a different Command after the same answers would leave runs untried, and it is refused.
- **`check` gets a copy of `asked`,** since later runs are compared with the original.
- **One finishing order for a `Parallel`.** Refusing a `Parallel` would lose useful checks, and trying every order multiplies the runs again, so the limit is documented instead. Random inputs are left to a property-testing library, which can call `everyRun`, and no rule ships ready-made.
- **The cap of 10,000** came from measuring: a flow of eight steps with two retries each has 9,841 runs, which took 1.6 seconds on a laptop.

## Settled decisions

Each of these was weighed and decided. Do not propose them again as improvements or rank them as weaknesses; the reasons are here.

### Generator flows, judged by least surprise

`effectGen(function* (input) { ... })` writes a flow with `yield* step(effect)` where `async` code writes `await`. It was added in October 2026 for developers coming from `async`/`await`, reversing an earlier decision against generator syntax, and judged throughout by the principle of least surprise: an `async` habit either works as it does there or fails loudly at the line that used it.

The earlier decision rested mostly on surprises. A decision written inline is reachable only by walking the flow from the top; code before a step runs again when a test or a `Retry` re-enters it; the rule that a decision comes out the same on every run sits in code that reads as running once; and a `try`/`catch` around a step reads as handling a failure and never ran. A spike in October 2026 had already shown the mechanism works over the existing nodes: flows stayed reusable, recorded, replayed from JSON, retried, ran a `Parallel` with cancellation, read the context, fell back through `onExhausted`, and typed values and the error union through `yield*` on TypeScript 5.1. The design below answers each surprise.

- **`step` wraps an Effect for `yield*`; nodes stay plain data.** Iterable nodes read closest to `await`, but every node would carry a hidden iterator, a node copied with object spread lost it, and code that never used `effectGen` paid for it. A plain `yield effect` cannot be typed, since TypeScript gives a plain `yield` one result type. The name is `step` because `use` clashes with React's and `run` suggests it runs at once. The builder is `effectGen`, after `effectPipe`, since both return a flow function; it was `gen` until just before 0.19.0 shipped, which read as an abbreviation and as Effect-TS's `Effect.gen`, which returns an Effect rather than a function of the input.
- **A proxy guards the wrapper, and nothing else.** Any use of a step but `yield*` throws an `EffectTypeError`, a harness error, so one inside a Command's function rejects the run rather than being retried. The proxy cannot tell `yield*` from a spread, since both read `Symbol.iterator`, so `effectGen` claims the marker a step's iterator yields, and the iterator's `finally` throws when nothing claimed it. Proxying nodes was rejected: Jest's and Vitest's `toEqual` read `Symbol.iterator` to probe iterability, so every test comparing nodes would throw, and `structuredClone` refuses a proxy. Node's `inspect` reads a proxy's target without running its traps, so the logging hint sits on the target.
- **A step the body never ran with `yield*` is refused.** A proxy cannot trap a step that is never touched, as a bare `step(x);` statement is, or a truth test, as `if (step(x))` is, so `resumeBody` keeps the steps made in each stretch of a body (`madeSteps`) and refuses one whose iterator was never taken by the time the body yields or returns. An October 2026 DX experiment wrote `step(Failure('card declined'))` as a statement, and the flow succeeded. A step yielded or returned without the star is left to the messages that say so. A step made in one stretch and run in a later one is refused too, which only `yield*` straight away avoids.
- **A step that stops the flow runs the body's `catch` and `finally`.** `effectGen` throws a `FlowStopped` error into the waiting generator. Only that error coming back out is accepted; a `catch` that returns or carries on, a different error, and a `yield*` inside `finally` while stopping reject the run. Abandoning the generator instead left a `try`/`catch` around a step silently doing nothing, the worst surprise of the set. The stop carries neither the original error nor whether it was an abort or an I/O fault, which keeps provenance out of user code, and the outcome stays the original `Failure`.
- **A step in a body's `finally` is unsupported, not refused.** No finalizer inside a flow already puts cleanup around `runEffect`, and JavaScript gives no way to tell a step yielded from a `finally`, so it runs when the body ends normally and is refused only while a stop is passing through. The fuzz suite found what that leaves open: when an error, such as a nested flow's refusal as it was built, is passing through a body whose `finally` yields a step, and a cancellation reaches the body before that step starts, the stop thrown into the paused `finally` replaces the pending error, which JavaScript discards, so the run ends in an ordinary `Failure` rather than rejecting. Returning a node that rejects when reached, instead of throwing a refusal as the flow is built, would close it, at the cost of the rule that a malformed flow throws as it is built; it was weighed and not done, since it takes a step in a `finally`, which is unsupported, to reach it.
- **A harness error stops no generator.** Running user code while the run is already broken could hide the real error behind a `catch`. The cost, `finally` not running on a rejected run, is a documented sharp edge. The throw marks only its own `Parallel`'s scope and those under it, and it waits there for that `Parallel`'s other branches, so a branch in an enclosing `Parallel` that stops meanwhile for its own reason still runs its `catch` and `finally`; marking every enclosing scope at once would make the replay disagree instead, since which happens first is timing.
- **A replay can stop a cancelled branch's generator at a different step.** A trace marks where a cancelled branch stopped only by its Commands, so a branch cancelled during a `Retry`'s wait, just before an `Ask`, which consults no trace, or at a `Retry` or `Parallel` with no Command in it, replays as stopped at its next Command, and its `catch` and `finally` run there. Recording each wait and `Ask` would grow the trace for a difference only a generator body's own code can see.
- **A body runs again only when it has to, and is checked when it does.** A run advances one generator live, so a run, a replay and a straight walk run the body once. Running a flow again, as a `Retry` attempt, a second run of one flow value, or a second `Parallel` branch holding it does, builds it again from its input, as calling an `async` function again does. The first execution takes over the run the body made as the flow was built, unless a test walked it on, and `execute`'s `ownRun` builds the root again for every other, through the `restarts` map `effectGen` fills and `chain` and `copyRoot` keep on their copies. A cancellation that skips a flow another execution took over stops nothing, since that body is not its to stop. Until October 2026 a `Retry` repeated the first Command as the first attempt built it and fed the body the earlier answers for the rest, so a value made in the body, such as an ID, was one value in the first Command and another in the next, matching neither a pipeline, whose continuations keep the first values, nor a retried `async` function. Starting the body only when the flow runs was weighed and dropped, since it took a seventh node type and left no first node for a test to read; building again on every execution but the first keeps both. Answering an earlier step again, as a test walking a second branch does, starts a fresh generator fed the earlier answers, kept as a linked list rather than copied; this is what made `flow(fn)` slow. A fresh run that asks for a different step is refused, naming both. An opt-in mode that ran every part twice, after React's StrictMode, was dropped: the check fires in exactly the tests that walk branches.
- **A run an execution owns keeps no earlier answers.** Running a body again feeds it the answers before the step it runs again from, so each continuation kept the shared list of them, and a loop over 2,000 pages of 10,000 items held about 160 MB at its last page, where the same loop through a Command's `next` held under 1 MB. Since every execution after the first builds the flow again, only a test walking a second branch runs a body again, and a walk comes before a run, so a run an execution took over only ever moves forward. `takeBuiltRun` marks such a run `owned`, and its continuations keep `droppedAnswers` in place of the list, so the same loop now holds under 1 MB too. A body a test walks before running it keeps its answers, as a second branch needs them. `rerun` refuses a trail that reaches `droppedAnswers`, rather than feeding a body the answers that are left, which a loop that asks for the same Command each time would accept without a mismatch; only a hook that answers a Command it was handed, by calling its `next`, can get there.
- **A run of pure steps is fed straight back,** not through `chain`, so 5,000 `yield* step(Success(i))` in a loop do not grow the stack.
- **V8's error for `yield*` on a node gets a hint.** It has two wordings, `yield* (intermediate value) is not iterable` and `object is not iterable (cannot read property Symbol(Symbol.iterator))`; the second is not unique to `yield*`, so the hint says "if it came from yield*" and keeps the original as `cause`. Other engines keep their own message.
- **`Ask()` with no argument succeeds with the context,** as `Command` defaults its own `next`, so a body reads it with `yield* step(Ask())`. Only a call with no argument: an explicit `undefined` still throws, since it is usually a misspelt name.
- **Speed is not a documented cost.** Generator flows ran at about 1.6 times the cost of pipelines in the spike, which is not material, and code that does not use `effectGen` pays a `WeakMap` lookup for each node `chain` copies and one where a node stops the flow, which the benchmark could not measure: 50,000 runs of a three-step pipeline took 60 ms on the branch and 61 to 62 ms on `main`.
- **The Quick Start shows both styles, the pipeline first,** since Testing Without Mocks and later sections build on its steps, and the generator version is explained in its terms. A test keeps the two recording the same trace.

### No catch

An `Attempt` node was designed and rejected. Catch brings non-local control flow into a design whose point is explicit data flow. And every motivating case but one was already expressible, as the `Which Errors Are Data` section of `guides/failures.md` shows: an outcome the flow handles is data that a `next` branches on, and `Failure` means abort.

The exception, recovering from `Retry` exhaustion inside the flow, became `Retry`'s per-use `onExhausted`, for three reasons:

- It had no in-library expression, since the workaround split one operation across two runs and two traces.
- Retry-then-fallback is a standard resilience pairing (Polly, resilience4j), so the demand was predictable.
- It completes `Retry`'s own failure handling rather than adding catch.

The ceiling stands: no general catch, only an I/O fault is recoverable (from anywhere in the wrapped tree, deliberately), `onExhausted` is per-use, and a cancelled branch skips it. A `catch` around `yield*` in a generator flow runs, so it can log, but a `catch` that recovers is refused, which keeps this ceiling.

In November 2026 the maintainer moved one part of it: recovery no longer costs a second run of the tree. `retryIf` lets a `Retry` give up on an error at once, and `onExhausted` then runs, so `retryIf: () => false` with a fallback recovers from any I/O fault in one attempt. See [`retryIf`](#retryif). The rest holds: recovery is still only from an I/O fault, only through `onExhausted`, and only where a `Retry` is written.

### `retries: 0` throws

A `Retry` that does not retry is not a `Retry`, and `0` was the one spelling that made `onExhausted` a catch at no cost. `retries: 1` still recovers from any I/O fault, but at the visible cost of running the tree twice.

Since November 2026 `retryIf` is a second spelling without that cost (see [`retryIf`](#retryif)), and `0` still throws. A `retryIf` names the errors a `Retry` gives up on, where `0` gives up on all of them without saying so, and the message now points there.

A companion option was dropped for the same reason, since `settled` already isolates a batch branch.

### No settled Command

A settled Command, whose `next` receives the call's outcome (`Success(result)`, or `Failure(error)` with what its function threw), was built as a spike in October 2026 and dropped.

It worked, and cheaply: about 70 bytes and one branch in the interpreter's loop. A recorded throw replayed from JSON with its `code` and `cause`, so `next` took the same branch. It removed the `.then`/`.catch` mapping inside the Command's function, and the rule to copy an error's fields into the result. A first version flagged it with `meta.settled`, which mixed behaviour into metadata and gave a TypeScript error pointing at the flag; its own constructor, `Command.settled`, fixed both.

It was dropped for what it does to the design:

- It is the catch at no cost that `retries: 0` throws to prevent, for a single Command.
- What `next` receives would depend on how its Command was built, so a reader would have to look elsewhere to know whether it gets a result or an outcome.
- Catching inside the Command's function is still needed to retry some errors and handle others as data, so it would be a second way to handle an I/O error, not a replacement.

An I/O error the flow handles is caught inside the Command's function and returned as data, as `Which Errors Are Data` in `guides/failures.md` shows.

A flow that has to try something else after a whole flow ended in a `Failure` runs that flow as the only branch of a settled `Parallel`, whose `next` gets the outcome as a value. It needs nothing new, but in two DX rounds an agent had to work it out, so `guides/failures.md` teaches it in Trying something else after a `Failure`. It is not a catch: the branch is a boundary, so its undos have run by then, and the decision sits in the step that reads the outcome.

Since November 2026 `retryIf` covers the third reason's case, retrying some errors and handling others, without a catch in the function. The first two reasons still keep the settled Command out: `retryIf` is written on the `Retry`, where a reader looking for how a failure is handled already looks, and `next` still receives a result and nothing else.

### No global retry options

How a dependency misbehaves is a property of that dependency, not of the process. A shared `const flakyNetwork = { retries: 3, backoff: 2 }` passed to each `Retry` covers the repeated case, where anyone reading the flow can see it.

A `retry` key throws rather than being ignored, since ignoring it would quietly turn a configured `retries: 5` back into 3.

### `settled` hands `next` `Success` and `Failure` nodes

Not `Promise.allSettled`'s `{ status, value }`, since the library already has a vocabulary for succeeded or failed.

`settled` exists because a batch of independent records was the one shape nothing could express: one bad record cancelled the rest mid-flow, which in a billing job meant a charge with no invoice.

### `stopIf` stops a settled batch

The maintainer's choice, made in December 2026. `settled` decided for every failure at once, and the README's way to stop on some failures and collect others left `settled` off and turned each collected failure into a `Success` in its Command's `next`. That works only when the decision sits in one `next`: a branch of several steps whose later step fails cannot turn that `Failure` back into data, since there is no catch. In that month's third DX round, two of four agents named this the thing they hated most. One wrote a check for the fatal condition at the top of every branch and a `next` that failed the batch, which left the branches already running going after the config had expired. The other hit the related rule that a bug in one branch rejects even a settled batch.

How it works:

- `stopIf(error, index)` is asked about each branch that fails, with what a `next` returned or what a Command threw, and the branch's index. `true` cancels the others, `false` lets them go on, and either way `next` gets every outcome. So `settled` has one rule, that `next` decides what a failure means, and `stopIf` only decides when to stop starting work.
- It needs `settled: true`, refused when the `Parallel` is built otherwise, since without `settled` every failure already stops the batch. In TypeScript one pair of overloads types a settled `Parallel` with or without it, since both leave the branches' errors out of the `Parallel`'s error.
- It is not asked about a branch that fails after the batch was cancelled, whose failure is usually the cancellation itself.
- A throw from it, or an answer that is neither `true` nor `false`, rejects the run, as with `retryIf`. It is held as that branch's throw, so the other branches are cancelled and settle before the rejection, as with any throw in a branch.
- A replay asks it too, unlike the timing it otherwise replaces, since it decides what the flow does. A recorded stop it no longer agrees with, and a recorded collected failure it now stops on, are each a `TimeParadox`. Handed back as recorded, the first would replay branches as cancelled that would now run. It gets the error as the trace holds it, so one that decides by class is a sharp edge, as `retryIf`'s is.
- The decision holds `asked`, the branches it was asked about in order, and a replay asks about the same ones in that order, once every branch has settled. A replay used to ask about the stopping branch alone, so a `stopIf` that stopped on the second failure counted one and ended in a `TimeParadox`; an agent found it in December 2026. For a batch that collected every failure it asked in the replay's own order, which a rule such as two of the same error in a row could tell apart.
- Asking about every failure also catches a `stopIf` that would now stop earlier than the run did, a `TimeParadox` that used to be missed. A failure the run did not have is asked about last. A decision without `asked`, or with a list that does not end at the branch that stopped the batch, is checked as before.
- Passing `stopIf` the failures so far was put off until someone needs it: it adds to the API, and rests on `asked` to replay. A count kept outside the flow still carries over between runs, which the docs say.
- A throw from your own code in a branch still rejects a settled batch, since `settled` collects outcomes, not mistakes.

It is named `stopIf`, not the `stopOn` the agents proposed, because it is the counterpart of `retryIf`: a predicate on an error that decides what a node does next. Two alternatives were rejected. Teaching the check-first pattern in the docs leaves the branches already running going. Letting `settled` take a function would cost the typing that reads `settled: true` as a literal to type what `next` receives.

In 0.26.0 a stop ended the `Parallel` as one without `settled` ends: `next` was skipped and the stopping `Failure` was the result. The maintainer changed it later in December 2026. Four DX agents in three rounds lost the results of the branches that had finished: two rebuilt their report from the database, one wrote a loop over chunks instead, and one left the option out for a hand-written breaker. Its costs were weighed and accepted. A flow that relied on the stop to end it now carries on unless its `next` checks, with nothing to report the change; but that `next` already has to handle failures, and the stopping one is among them. And an enclosing `Retry` no longer tries a stopped batch again, since the batch succeeded; a `Retry` inside each branch does. Rejected: a separate `onStop(error, outcomes)`, which breaks nobody but adds a callback and keeps two rules for `settled`, and outcomes on the `Failure`, which carries only its error.

The fuzz test gives every other settled `Parallel` a `stopIf`, chosen by its id rather than by a draw, so every seed still builds the flow it did.

### A `Parallel`'s trigger is the first failure to finish

Not the first by array order. Either is a true answer, and a replay returns the recorded one. The docs once promised array order, and were corrected rather than the code.

### No `AbortSignal` for a whole run

None reaches a Command outside a `Parallel` either. Most flows are a few quick Commands, and a run is cancelled with a veto: an `onBeforeCommand` hook, passed for the one call, that throws once the request's signal has fired and lets undo steps through (`guides/hooks.md`'s Cancelling a Run). A veto is an abort, so nothing retries it and no fallback runs, and the run's undos run.

Until December 2026 this section told a caller to put a signal in the context instead. A signal read that way makes the function throw, which is an I/O fault, so a `Retry` around it retries and then runs `onExhausted`, and the flow goes on. A review's throwaway experiment showed how far. A flow that held a seat under an `Undo`, fetched a quote under a `Retry` with three retries, a 200 ms delay and a fallback, and then charged a card was cancelled 20 ms in. Through the context it made the quote call four times, fell back, charged the card and ended in a `Success` after 627 ms. Through the veto it ended in a `Failure` after 53 ms with the card never charged, and released the seat once the hook let undo steps through; without that check it refused the release too. Inside a `Parallel`, the interpreter checks its own signal and skips both the retry and the fallback.

A signal built into `runEffect` would add what the veto cannot: a `Retry`'s wait ending at once, the signal reaching the Command in flight without the context, and a replay of a cancelled run, which today stops at the vetoed Command, since a veto leaves no trace entry. Those are the reasons to revisit it.

### No finalizer inside a flow

Cleanup for a run, a transaction included, is a try/finally around `runEffect` in the shell. A generator flow's `finally` runs code that needs no steps; a `yield*` there while the flow stops is refused.

### `Undo` reverses "No undo node"

The maintainer's choice, made in November 2026: `Undo(effect, undo)` is a node, and the run is the boundary of what it undoes. It reverses a decision against an undo node, recorded here until then.

What October 2026 decided. A node that runs an undo when a later part of the flow stops was spiked after a DX experiment's booking flow left two holds in place when a later Command threw, since a throw never reaches the Command's `next`, where the undo was written. Two forms were weighed. Nested, `Undo(step, revert, rest)`, covered the part of the flow it wrapped; it took about 25 lines and 212 bytes, replayed with no I/O and typed on TypeScript 5.1, but two holds were two levels of nesting, and every step that needed a hold sat inside a callback. Flat, `Undo(step, revert)`, read like `async` code, but its reach had no good end: to the end of the run, a failure past the point of no return undid a committed write, and to the end of the flow it was written in, the interpreter would need to see that end, which `effectPipe` merges away. It was dropped because every form either hid how far the undo reaches or read unnaturally, and each brought back a reaction to a failure from elsewhere, which [No catch](#no-catch) rejects. The spike also ran its revert in a cancelled branch and let a failing revert replace the original failure, and a revival had to decide both again.

Why it was reversed:

- **The reach is stated, and bounded by the run.** "If the run ends in a `Failure`, its undos run" is one sentence. A step after the point of no return is a documented sharp edge with two ways out: it cannot fail the run, through an `onExhausted` that returns a `Success`, or it runs in a second `runEffect` once the first has succeeded. The guide teaches it beside `Retry` repeating its tree: `Retry` repeats what is inside it, and an undo is set off by what comes after it.
- **The flat node read naturally** in three DX rounds, and hand-written undo code shrank (below).
- **The reaction from elsewhere is accepted,** since it changes nothing about how the run ends, and that is what [No catch](#no-catch) forbids: nothing recovers.
- **October's two open questions are decided:** a cancelled branch starts no undo, and a failed undo never replaces the run's `Failure`; it is reported to `onUndoFailed`.
- The guide's settled `Parallel` recipe, a settled `Parallel` whose `next` undoes what succeeded, stays as the fallback for an undo that cannot be made safe when there is nothing to undo.

Decided by the maintainer: an undo primitive rather than an alternative to catch, written as data in a node; the run as the boundary, after the atomicity of ACID, all undone on failure and all kept on success; every `Undo` a boundary as well, so flows that use it compose; an undo that fails inside a `Retry` attempt leaving the decision to the `Retry`; an undo deciding what its own failure means, by its shape (a `Retry` in it, an `onExhausted` that counts it as handled, a pipeline for undos that depend on each other); the core silent, with nothing in `index.js` logging; and version B, below. `Undo(unit, () => Success(null))` is how a caller makes a unit final where it is used, taught in the guide rather than the README: only the caller of a reusable flow knows where its point of no return is, and this line says so with no new name.

How it got here. All figures are from throwaway spikes and DX rounds in November 2026, kept in a session scratchpad rather than the repository, on one machine, and from the agents' own reports unless marked as counted.

- Three DX rounds without the feature (twelve projects, on Fable and then Sonnet, with fakes and then real SQLite services). About eight of twelve agents asked for undo help unprompted. Every one hand-built a wrapper that gave up as data so a rollback step could run, and two of the four real bugs found were in undo paths.
- Two spikes on other shapes. A helper over today's nodes missed a sibling's cancellation, stopped an enclosing `Retry` from retrying, and added a `Parallel` to every trace. An undo scoped to a generator body needed stops delivered into a running body, and left pipelines out.
- Three DX rounds with a node, rounds four to six (six Sonnet projects each, four jobs about undoing work and two without). Every undo job used `Undo` unprompted in all three, and both other jobs left it alone. Three of four, then four of four twice, would keep it. The give-up-as-data wrappers fell to one per project, for the step that must not fail the run. Removing one `Undo` failed 7 to 21 tests per suite. The flow files went from 153 to 194 lines in round three to 108 to 131 (counted; one sample each). Three agents said an undo registered before its step covers a call that timed out after taking effect.
- A spike that made every `Undo`, `Retry` attempt and `Parallel` branch a boundary (counted): about 150 lines in `index.js` and about 550 bytes minified and gzipped. The fuzz suite at twenty times passed with 7,400 random flows checked against the undo laws, and seven deliberately broken versions were each caught.
- A critique of that version found it undid too much. With a rejected run undone too, and an undo set off by any failure up to the end of the run, a bug after the point of no return, such as one formatting a confirmation, refunded a saved booking. Fixing that needed a second name, `Atomic`, special handling of bugs inside a rollback, and an `AggregateError` fallback. The maintainer chose version B instead: a run that rejects is not undone, and there is no second name (see [Undo](#undo)).
- A seventh round on version B (the same six projects, with a step after the commit whose failure must not undo it in two briefs). All four undo jobs used `Undo`, both others left it alone, and four of four would keep it. All four wired `onUndoFailed`, and three recorded each failure with the item's ID for a recovery job. Both briefs with a step after the commit made the unit final with `Undo(unit, () => Success(null))` and kept the later step from failing the run. What it found wrong was all in the docs: none built the recovery job, though all four knew a bug after a charge leaves it in place; a table of failed undos had no reader; "any later `Failure` sets off earlier undos" was buried in a list; the code of a declined card in `failure` was shown in one example only; and `onUndoFailed` had no item ID where the run was given no context. The README's and the guide's `Undo` sections open with the two rules that round found buried, and every example passes the item's ID in the context.

Why version A was not chosen. Version A, the build the sixth round used, differed from B in two ways beyond undoing a rejected run:

- **It reported failed undos through a reader, `undoFailures(result)`,** which kept the list in a `WeakMap` keyed on the result. A probe showed the list lost by a spread, by a JSON round trip, and by the README's own wrapper that rethrows the error, and `assert.deepEqual(result, Failure(...))` passed while a failed undo hid behind it. The critique added that a returned outcome can be a module constant, which would carry one run's failures into another. A hook is how the library already reports what a run did, is wired once rather than at every call site, and keeps the result's shape unchanged.
- **It recorded a bug in an undo and went on.** B rejects the run at once, which is what every other bug does, and the undos left behind go to the same recovery job as the rest of a rejected run.

### `Final` names the final-unit idiom

The maintainer's choice, made in November 2026, after an eighth DX round. Until then a unit was made final where it is used with `Undo(unit, () => Success(null))`, taught in the failures guide. In that round three of the four agents who wrote undo jobs used the idiom, and called it a trick rather than an API; one was surprised that the wrapper's own undo runs when the unit fails.

- **It is a name, not a node.** `Final(unit)` returns the node `Undo(unit, () => Success(null))` returns. A walk sees an `Undo`, a trace records one under the same paths, and replay, the part of the library with the most edge cases, learns nothing new. The `Undo` form keeps working, so no rule needs the name to be safe. A second name that safety depended on is why `Atomic` was dropped (see [Undo](#undo)).
- **The helper rule holds.** A helper ships only when users would otherwise copy a library rule. Here they copied it: every final unit in the round was this exact idiom.
- **Why this name.** The docs and the agents already said "make a unit final". `Commit` and `Atomic` promise a transaction, which `Undo` is not, and `Atomic` is the second name the critique's version needed. `Keep` was the runner-up, and says less about what is kept from what.

### An undo's start goes through `onUndoStart`, never `onStep`

The maintainer's choice, made on 30 November 2026 with the decision record (see [Undo](#undo)). Each decision to start or refuse an undo is made in the moment the undo starts, reported to the `onUndoStart` listener, and answered in a replay by asking the `Resolver` directly. Recording it as an `onStep` step, as a `Parallel`'s decision is, was built as option A and dropped: a decision that passes through `onStep` waits for every hook around it, so an async hook let an undo start in a branch after the branch was cancelled, which the `Undo` design forbids. The atomicity test in `test/undo.js`, "should start no undo after its branch was cancelled, whatever an onStep hook awaits", pins it with a watching `onStep` hook that lets a sibling fail while it waits: option A failed it with `cancelled, ub started`, and the listener passes it. Do not propose moving the decision into `onStep` for uniformity with the `Parallel` decision.

### Nested pipelines for dependent values are a TypeScript cost only

In JavaScript a step can close over anything in scope. Threading the value is what keeps a typed pipeline checked.

### No `undoAll` helper

The maintainer's choice, made in November 2026, after DX round 11. `undoAll(undos, error)` ran undo steps as a settled `Parallel` and returned `Failure({ error, undoFailed })`. It began as guide code, after an October 2026 experiment in which `Parallel(undos, () => Failure(error))` let the first failed undo cancel the rest. It was not shipped, and the guide no longer teaches it:

- It copies no rule the library owns, so it misses the bar in [A helper ships only when users would otherwise copy a library rule](#a-helper-ships-only-when-users-would-otherwise-copy-a-library-rule). None of round 11's six agents used it or asked for it.
- It reported a failed undo in the result. `Undo` returns the `Failure` unchanged and sends a failed undo to `onUndoFailed`, so shipping it would have made two conventions official.
- `Undo` covers its last case. The guide kept it for an undo that needs its step's own result, such as a reservation's ID. An `Undo`'s undo gets the step's value as its first argument, `undefined` after a failure or a cancellation, so `(id) => id === undefined ? Success(null) : release(id)` is safe when there is nothing to undo. A call that timed out after it went through leaves no ID for either shape, so neither handled a case the other could not.

The guide's branch section now wraps each branch in `Undo`, with an undo that reads its step's value.

### No join helper

`pair(f)`, a step passing on `[value, result]`, was built, tested and dropped. It was exactly the local join `(value) => effectPipe(f, (result) => Success([value, result]))(value)`, and strict TypeScript inferred its parameter. But:

- It traded field names for positions, so two values of one type could swap without a compile error.
- Chained pairs carried everything forward, an accumulator with no names.
- Avoiding both took a reshaping step after each pair, at which point it was no shorter than the local join.
- An optional argument to shape its output was rejected as well, since `pair` would then not return a pair.

The awkward part of the local join, an argument trailing far from its function, is answered by naming the join as a step, as the README's `withCustomer` does. A lookup written in place joins in its Command's own `next`.

Two other shapes were rejected too. A builder that accumulates named results (`bind`, as fp-ts and Effect-TS do it) is the accumulator `guides/writing-flows.md` warns against. And direct style, written as an async function with `await run(name, fn)` steps, gives up the guarantee that a replay does no I/O, since a stray `await` would run for real.

### No flows written as one function

`flow(fn)`, where a synchronous `fn(input, run)` got each step's value back from `run`, was built as a spike and dropped.

It worked. It produced ordinary trees: `run` threw a marker at the first step without an answer, and that step's `next` ran the function again from the top with one more answer. So a flow stayed a reusable value, shared traces with the continuation style, and a `Retry` handed to `run` wrapped only its own tree.

It was dropped because its syntax hides how it runs:

- Code that reads as running once, in order, ran once per step. So it needed guards against the habits it invites: a decision that changes between runs, a `try`/`catch` around `run`, an `async` function, a `run` after returning.
- It copied every answer on every run, which took a 5,000-step loop of object answers to 7.8 s, against about 1 ms through `next`.
- It lost the error union in TypeScript, hid the data a flow is, which is what the README teaches, and left two styles for the docs to carry.

Newcomers from `async`/`await` get the `Coming from async/await` section of `guides/writing-flows.md` instead, which maps what they would write to the flow that does the same.

`effectGen` is the generator form this section's spike lacked. It advances its body live, so code in it runs once per run rather than once per step; it copies no answers, keeping them as a shared list; and it keeps the error union in TypeScript. It also keeps the two habits `flow(fn)` needed guards against loud: an `async function*` is refused, and a `catch` that recovers rejects the run.

### No loop helper; a loop is a `for` loop in a generator flow

`Loop(start, pass)`, whose pass returned `Again(state)` to go round again or took a separate `while` condition, was proposed and dropped before it was built. It removed the self-call from a loop whose passes need each other's answers. But it read no more like the loop a newcomer from `async`/`await` would write than the recursion it replaced, and `Again` would have been a seventh node type for `chain` and the interpreter to carry.

`guides/writing-flows.md` teaches a loop as a generator flow's `for` loop with `yield*`, the loop a reader coming from `async`/`await` already writes; each pass gets its own path in the trace. It once led with a pipeline's two parts, a step that gets the list and then `Parallel(list.map(f), { limit: 1 })`, and showed the `for` loop after; leading with the `for` loop made the section shorter as well as closer to that code.

- The `Parallel` stays, for a pipeline and for what a `for` loop cannot do: running items at the same time, and keeping going past a failure, since a `catch` in a generator body cannot recover.
- Cursor paging is a generator `do`/`while` loop, one page per step, so the trace records each page, a `Retry` repeats only the page that failed, and a flow test walks the pages. Before, that loop stayed an ordinary `async` function called from one Command, at the cost of one trace step holding the whole list, a `Retry` that started again from the first page, and a loop no flow test could see. A long paging loop holds little memory since a run an execution owns keeps no earlier answers ([Generator flows, judged by least surprise](#generator-flows-judged-by-least-surprise)).
- Recursion through a Command's `next` gets one sentence, for paging in a pipeline. The recursive paging example was dropped, since recursion is the hardest thing in a flow to follow.

### A `TimeParadox` after a flow changes shape is the design

A trace belongs to the version of the flow that recorded it, and nothing resumes a recorded run against newer code. Matching loose enough to survive an inserted step would have to guess. An incident test is re-recorded when its flow changes shape.

### A trace records results, never Command arguments

Given `initialInput` and the recorded results, the flow runs the same way again, so replaying to a step rebuilds its arguments.

- A guardrail vetoes on the context or on `meta`, which `onBeforeCommand` receives.
- A cache hook reads `meta`, which `onStep` gets in `step`, not recorded arguments.
- Recording arguments would double a trace's PII surface for no replay benefit, since arguments are usually the sensitive half of a call.

A Command's `meta` is recorded, since December 2026, and is not an argument: it is what the author chose to say about the step. See [An entry says when it started and what its Command said of itself](#an-entry-says-when-it-started-and-what-its-command-said-of-itself).

### An entry says when it started and what its Command said of itself

The maintainer's choice, made in December 2026, before 1.0. Agents in every DX round that month asked for start times or `meta` on an entry: a trace could not be lined up with a log, and several reads of one cache under one name could not be told apart.

- `startedAt` is an ISO string, as the journal's `at` is, on each entry, an undo's decision included, and on the trace, where it is when its recorder was built, since each run has its own. `durationMs` stays measured with `performance.now()`, which a clock change cannot bend.
- `meta` is stored without `name`, which the entry holds as `command`, and not at all when nothing else is in it. `timeTravel` prints it after the Command's name.
- It is on by default, as `recordOutcome` is, since an option would be found after the incident that needed it. The cost is that a `redact` written before it does not know its kind, and people do put IDs and amounts in `meta`, so the changelog calls it breaking.
- It has a kind of its own, `'meta'`, where the outcome has only a name. An outcome is a result or an error, so a `redact` for those covers it. A `meta` has neither's shape, and a `redact` that trims `cmdFetchWork`'s result by name would be handed its `meta` too.
- One that cannot be copied, or that `redact` throws on or returns `undefined` for, is left out with no mark (`recordMeta`). `unrecorded` stops a replay, and a replay reads neither field, so a mark would cost a replay for a label. Returning `undefined` is also how a `redact` keeps `meta` out.

### A trace keeps data, not objects

Keeping references to class instances brings back the mutation bug for the values most often mutated, ORM entities, and cannot survive JSON anyway. A tagged value encoding with per-class codecs is more machinery than the problem warrants. Commands return plain data instead, as the README says.

### A trace has one form, JSON

The recorder copied with `structuredClone` until October 2026. That kept a `Date`, a `Map` and class data in memory, and `copyAround` rebuilt what `structuredClone` refused, keeping functions and getters that throw as they were, while every sink stored JSON, which keeps none of them. So a replay from memory and one from storage disagreed. A `Date` replayed from memory passed where the stored trace made `next` throw, and the README and the code (`redactError` dropping `undefined` fields "as JSON drops it") patched over the difference. A value JSON cannot encode, such as a `BigInt` or an HTTP client's request and response that point at each other, recorded fine and then made the sink throw, losing the whole trace.

The copy is now a JSON round trip, with a reference back to an enclosing object cut. Memory and storage agree by construction, a trace is always one `JSON.stringify` can write, and a hazard shows in the first test that replays a recording rather than in production. It cost:

- A value with a getter that throws is left out whole, since the copy reads it before `redact` runs, where a `redact` could once drop the getter and keep the rest.
- A test that replayed a `Date`, `Map` or class instance from memory gets the JSON form, which is a breaking change for one that relied on the old copy.
- An object shared in many places is copied once per reference, so an in-memory trace of such a value grows; what a sink stores is unchanged.

A copy through `structuredClone` with a JSON check beside it was not tried: it would keep two forms and add a third pass.

### The trace format is not a contract

The maintainer's choice, made in December 2026, while weighing what 1.0 promises. The reference format `recorder` writes is a convenience, as its JSDoc says, and semver does not cover it: a major release may change it, and a trace recorded before then may need recording again. Putting it under semver, with a format version in every trace, was weighed and left. `replayEffect` takes any `Resolver`, so an older format, should one be needed, is read through an adapter that turns it into one, in the flight recorder or wherever traces are stored, without the core promising to read every format it ever wrote.

### `maxEntries` keeps its default of 500

The maintainer's choice, made in December 2026. In the fifth DX round an 80-item batch overran the default, and its replay stopped where the trace was cut. Raising the default was weighed and left: the flight recorder warns once per flow about a trace `maxEntries` cut short, and the replay's `ReplayError` names `maxEntries` and says to raise it, so the agent fixed it in one step. A higher default would store more of every run to spare the few long ones that one option already covers.

### Steps match by path, with no option to choose

A `strict` option once chose between positional matching and a per-name queue, and the queue was the bug paths fixed. It paired a step with the next entry of the same name, which is completion order, so two `Parallel` branches calling one Command swapped results whenever the replay finished in a different order. It was removed rather than left as a trap; a `Resolver` matches by any other rule.

Marking each step that finished after its branch was cancelled was rejected too. It fixes one case and leaves a branch stopped between steps with no step to mark.

### `fastRetry` is a parameter of the interpreter

Not a rewrite of the tree. `zeroRetryDelays` rewrote the tree into copies with `delay: 0`, which was replay walking the tree itself. It had to mirror the interpreter's node types, and a type it missed would have replayed a slightly different flow with nothing to flag it.

The interpreter already knows it may be replaying, since it reproduces recorded decisions and stops branches at a replay cut, so the flag adds a setting rather than a kind of knowledge. It lives on the private `interpret`, not on `runEffect`'s `callConfig` or as a fourth argument, so no public function carries a setting only a replay should use.

### Per-call configuration merges; it never replaces one slot

`inherit` is a boolean: merge over the installed wiring by default, over nothing when `false`. Replacing a single slot was dropped for three reasons:

- It caused a real bug: `recordEffect` inside an instrumented application produced runs with no spans.
- It means something only when you know what the other slots hold.
- Nothing but replay needed it.

The name `inherit` was chosen over `global`, Node's alias for `globalThis`, and `ambient`, a new noun. `configureEffect`'s layers replaced a one-slot rule, under which a later install displaced the earlier wiring and a late restore could discard another caller's hooks.

### What is internal stays internal

- `fromTrace` is not exported. A caller with traces in another shape writes a `Resolver`, and one who only wants to watch uses `onResolved`. Export it again if rewriting outcomes from a reference trace comes up, since `onResolved`'s return value is ignored.
- `observeSteps` was briefly exported as `observe` and removed, since it cost 270 bytes for one internal caller and no consumer, the same argument that removed `tap`. It was later folded into the recorder, its only caller, once its catches could no longer be reached (see [The recorder only watches](#the-recorder-only-watches)).
- `chainHooks` was briefly exported and folded into `configureEffect`, since a merge is only useful on the way into a configuration.

### A helper ships only when users would otherwise copy a library rule

Saving lines is not enough: `pair`, `Loop`, `flow(fn)`, `tap` and `observe` each saved typing and were dropped for what they cost in clarity, types or size.

`commandName` passed, since a test checking which Command a step is had to restate the identity rule, and a copy drifts from the one traces use.

`assertStep` and `assertCommand`, the README's TypeScript walking helpers, stay a snippet readers copy. Shipped, it would have to throw its own error rather than use `node:assert`, since the library is not Node-only, and it would make the library part of how tests are written.

### No contract API

No precondition, postcondition or invariant option, weighed in December 2026. A check on a value is a step: a returned `Failure` for a case the flow expects, a plain `assert` for one that means a bug, which rejects the run. An option would be a second way to write that step, and users would have to learn which kind of failure it is. An invariant guards an object that changes over time, and a flow has none. Checks that can be turned off in production would let a replay do something the recorded run did not. A rule about a whole run is checked in a test, with [`everyRun`](#everyrun-checks-a-rule-over-every-run).

### The conveniences stay

`recordEffect` and `timeTravel` own the trace metadata. `timeTravel` could be rebuilt from `onResolved` in ten lines, but the one-line form is what makes the feature graspable.

### Recording ships as its own entry point

Recording stayed out of the library until October 2026, for two reasons. `node:async_hooks` would be `index.js`'s only import, and a Node-only one. And the policy the reference wiring encodes (what to keep, where the sink is, what `redact` strips) belongs to the application.

The second reason lapsed as the wiring matured: it takes that policy as options (`sink`, `keep`, `redact`, `maxEntries`, `stack`, `version`, `onSinkError`, `onWarning`), so the application still decides it. Copying the file out of `node_modules` gave users nothing the options did not, and left each copy to miss every fix. So it ships as `pure-effect/flight-recorder`.

The first reason still holds, and it is why the wiring is a second entry point rather than an export of `index.js`. The core imports nothing and runs in a browser; only a user who imports the flight recorder pulls in `node:async_hooks`. A fallback without `AsyncLocalStorage` would be correct only when one run happens at a time, so it would mix concurrent runs without a word. A hook contract that handed hooks a run identity would make the recorder portable, but changes every hook, and was left for another time.

It is named `flight-recorder` rather than `recording`, since the core already exports `recorder` and `recordEffect`, and `recording` read as the place all recording lives. Like a plane's flight recorder, it is always on and keeps what happened for after a failure.

Telemetry may follow as `pure-effect/telemetry`, taking the tracer as an option so it imports nothing from OpenTelemetry. The two must never share an entry point: telemetry would run in a browser, and sharing would bring `node:async_hooks` in with it.

### `effectPipe` stops at 20 steps

A single variadic signature built from recursive types loses the parameter type an unannotated inline step infers from the step before, and its errors are far harder to read. A catch-all overload past 20 would silently stop checking a long pipeline while it looked typed. A compile error at 21, with nesting as the workaround, is the honest failure.

### `index.js` stays one file

Splitting it by concern would mean going back and forth between files to follow one path, such as a Command from the interpreter through a hook into the recorder, which costs a reader more than a long file does.

Two narrower splits were weighed in October 2026 and dropped:

- A `utils.js` for the helpers. Only about 90 lines are generic, and moving nearly all of them took the JSDoc types and `Success`, `Failure` and `commandName` along. That left a file of everything but the public API and the engine, rather than utilities.
- The core and recording and replay as two modules behind a re-exporting `index.js`. Recording separates cleanly at `onStep`, but replay runs through the interpreter by design, so the code that reproduces a recorded cancellation would sit on both sides of the line.

The sections and the contents comment give the navigation a split was wanted for.

### `runBranches` runs both modes through `settleBranches`

It once held two algorithms, running live and reproducing a recorded cancellation, with a `reproducing` flag checked in three places. Now `settleBranches` takes the one thing the modes differ in, the rule for whether a settled branch cancels the others, and `runBranches` reads the mode in two places a few lines apart.

Splitting the modes into `decideByTiming` and `reproduceCancellation` was tried and folded back: following one `Parallel` went through seven functions, with the same four arguments handed down unchanged.

### A result's error includes `Error`

A `Failure` can also carry what a Command's function threw, what an `onBeforeCommand` veto threw, or, in a replay, a `ReplayError` or `TimeParadox`. `runEffect`, `recordEffect` and `replayEffect` type a result's error as the union the flow's steps declare plus `Error`, and a settled `Parallel` types each outcome's error the same way. A step's own `Effect<T, E, Ctx>` keeps only `E`, so the union a pipeline or a generator flow collects is unchanged until it reaches a result.

The types named none of the thrown values until 0.22.0. `FailureState<E | Error>` had been weighed and dropped, on the grounds that whatever reaches the caller undeclared needs one fallback where the result is handled, and that widening every result would make every handler spell out a case it treats generically anyway. The README told readers to write that fallback, as `const thrown: unknown = result.error; if (thrown instanceof Error)`, before a `switch` ending in `never`. But nothing required it: the `switch` compiled without it, a flow that declared no failures typed its error `never`, and a settled batch of plain Commands typed its `Failure` branch `never` while that branch could hold only thrown errors. All four TypeScript readers in the fifth October 2026 DX round named it a type that lies by omission.

Adding `Error` to the result types makes the compiler require the fallback the earlier decision called for: a handler cannot read a domain error's field until `instanceof Error` has narrowed the `Error` away, which also replaces the copy into `unknown`. Handlers spell out the case once, which the README already told them to. A spike measured it before it was adopted: the README's handler and the four experiments' shells compiled with the check in place on TypeScript 5.1, 5.9 and 7; a domain error shaped like `{ name, message }` survives the narrowing; an `Error` subclass narrows with its own `instanceof`; the code of the four experiments broke in four lines, two of them a handler whose signature now names the `Error` its body already answered with a 500; and a replay's error casts to `ReplayFault` directly, which TypeScript refused for a flow whose errors are objects.

The alternatives were weighed then as well:

- `FailureState<E | unknown>` is `FailureState<unknown>`, and loses the union.
- Wrapping a thrown value, as in `{ thrown: error }`, would change what the `Failure` holds at runtime, and put provenance in a value user code holds.
- An `isThrown(result)` helper could only test `instanceof Error`, as user code does, since the runtime keeps no provenance, so it fails the bar for a shipped helper.

What it costs: a thrown value that is not an `Error` is typed `Error`, a returned `Failure(new MyError())` lands on the `Error` side unless its own `instanceof` comes first, and under a `Retry`, where a throw becomes `RetryExhaustedError`, the `Error` a handler must check for can come only from a veto.

`ReplayFault` types a replay's error for a test that casts to it. It was added after a TypeScript DX experiment in October 2026 could only read a `TimeParadox` as `unknown`. It is a union on `name`, each member declaring only the fields the runtime sets on it: a `TimeParadox` names the two sides in `expected` and `actual` and never sets `command`, and a `ReplayError` sets `command` or `field` and compares nothing. One shape with every field optional said a `TimeParadox` carried `command`, which it never does (found by the next experiment).

The README's checkout handler answers a thrown error with a 500 rather than a 400.

### A `Failure` carries only its error

Until October 2026 every `Failure` carried `initialInput`, the input of the flow that was called, at any depth. Holding that took two mechanisms. `chain` stamped every node but a `Success` with the pipeline's start, and `effectPipe` ended with an identity pass, `chain(tree, Success, start)`, so the last step's continuations were stamped too. The interpreter then restamped the final `Failure` with the root's input, since the subtrees a `Retry` or `Parallel` holds are run directly rather than reached through a continuation. The input was also threaded through every I/O fault and every cancelled branch.

It bought little:

- The shell already holds the input it called the flow with.
- A settled `Parallel`'s outcomes carried their branch's input only when the branch was built with `effectPipe`, so the README told readers to match outcomes to records by position anyway.
- Its one debugging use, logging a whole `Failure`, was what the README warned against, since a registration's input is its credentials, and the outcomes of a settled `Parallel` copied them once per branch.
- A step tested alone returned a `Failure` without the input, and the same step inside a flow returned one with it, an asymmetry the README had to explain. `Success` had already lost the field so that `assert.deepEqual(result, Success(v))` holds; the same argument applied to `Failure`.

What did depend on it was the hook-based recorder, which read the input off the root of the flow. The root is a `Failure` whenever a flow stops before its first Command, as a failed validation does, and that is a run the recorder keeps by default. Dropping the field outright would have left those traces with no input, so the input moved to `onRun` instead. Removing the identity pass also made a loop that recurses through `effectPipe` linear; see [`chain`](#chain).

Two alternatives were weighed. Dropping the input only from a settled `Parallel`'s outcomes removed the worst of the PII exposure but kept both mechanisms and the test asymmetry. A non-enumerable property on the root would stay out of `deepEqual`, but it is still something user code holds, and a hidden field on an Effect is how I/O fault provenance once went wrong, kept or dropped by composition depending on the pipeline's shape. A `WeakMap` puts nothing on the flow at all.

### Sharp edges are documented, not guarded

Nine sharp edges are pinned by the `Documented sharp edges` suite, and each has a Limitations entry in `REFERENCE.md`:

- `Retry` repeating its whole wrapped tree.
- A `Parallel` branch whose Command ignores its signal running to completion.
- A function passed by name taking the signal for a plain first parameter it treats as optional.
- A `retryIf` that decides by an error's class, which gives up in a replay where the run tried again, since a trace keeps an error as data.
- A `stopIf` that decides by an error's class, which stops a replay with a `TimeParadox` where the run stopped its batch, for the same reason.
- An undo set off by a later step: any `Failure` after an `Undo` in the run undoes it, so a step after the point of no return that fails the run undoes the work before it. It is bounded by the run and has two ways out, a step that cannot fail the run and a second `runEffect`, and a check could not tell a step meant to be final from any other.
- A later step inside an `Undo`'s tree. What an `Undo` wraps is the tree, `next` included, as with `Retry`, so `Undo(Command(cmd, (seat) => holdRoom(seat)), undo)` puts the room inside the seat's unit, and once that unit succeeds a later failure runs only the unit's undo. The worst case is a step undone with the unit rather than one repeated.
- An undo that decides by an error's class, which decides differently in a replay, since a trace keeps an error as data, as `retryIf`'s edge does.
- A step before a flow's first Command that changes its input, which a trace then records as changed. Those steps run as the flow is built, before `recordEffect` or the reference wiring copies the input. An October 2026 DX experiment found it with a generator body that ran `input.count++`; `effectPipe`'s first step does the same. Copying the input as every flow is built was weighed and dropped: every `effectPipe` and `effectGen` call records an input, nested ones included, so a `Parallel` over 5,000 items would copy 5,000 inputs whether or not the run is recorded, and `onRun` would have to be handed the copy rather than the caller's object. Copying only when a recorder is installed was dropped too, since `recordEffect` is handed a flow already built and the library cannot tell a recorder from any other hook, so the two ways of recording would hold different inputs.

The suite also pins a piece of `Undo` guidance that is not an edge of the library: one `Undo` per step duplicating stock where the undos depend on each other. A rejected run left to a recovery job is pinned by the suite of `examples/recovery-job.js`.

A guard would have to ban legitimate trees, since the hazard is not visible in the data. Replay's refusal of `onMissing: 'execute'` on a capped trace is consistent with this: the trace records its own cap, so that guard bans nothing legitimate.

Primitives stay generic. In September 2026 a guard that limited `Retry` to one Command per attempt was built, and rejected before it was committed. It made `Retry` a narrower primitive than `Command` and `Parallel`, which trust the caller, and it banned trees that are safe to repeat: an idempotent read, transform and write, a re-read before a write, a `Parallel` of idempotent reads. Whether a Command is safe to run twice is the caller's responsibility, so the hazard gets a JSDoc note, a Limitations entry and a pinning test instead.

Nor does one get a warning. In December 2026 a review proposed reporting, in `timeTravel` and through the flight recorder's `onWarning`, a `Retry` that ran a Command again after it had succeeded in an earlier attempt, which a trace shows from its paths alone, as `cmdCharge@0r0/0` then `cmdCharge@0r1/0`. The maintainer declined: rule 7 and its Limitations entry cover it, and the warning would also fire on repeats that are safe, such as a read before a write.

If `Retry` is ever changed to resume rather than repeat, that suite is the one to read first.

The signal edge was narrowed, not guarded, in October 2026. It used to cover any optional first parameter, and the signal now goes only to a function whose `length` is above 0, which leaves out parameters with default values, the commoner way to write an optional one. That rejects no flow and keeps every call that worked. For a function that reads the signal through a default value, `...args` or a wrapper that hides its parameters, the worst case moves from wrong data to running to completion, which is already how a function that ignores the signal behaves. Two alternatives were rejected. Making the signal opt-in would leave cancellation depending on users remembering to ask for it. Passing a signal outside a `Parallel` as well would make the mistake show up in every test, but breaks `Command(nanoid)` where it works today, and reopens the decision that no signal reaches a Command outside a `Parallel`. Reading `length` is the kind of hidden rule Express is criticised for, which is why the README states it.

## Tests

The runtime tests are in `test/`, a file for each concern (`core`, `retry`, `parallel`, `undo`, `hooks`, `recording`, `replay`, `gen`, `fuzz`, `testing`, `examples` and `docs`), with what more than one file needs in `test/helpers.js`, including the user-registration domain that is their running example. `registerUserFlow` has the same shape as the README's Quick Start, so the tests and the documentation demonstrate one idiom. Until October 2026 every runtime test was in one file, `test/all.js`, which reached 7,700 lines, three and a half times `index.js`. The case for keeping `index.js` whole does not carry over: nothing in the tests is followed from one suite into another, since each suite resets the hooks and reads top to bottom, so a split by concern cost only a shared helpers file. The split moved every test unchanged, and the full title of each was compared before and after. The Recording and replay suite, about 2,300 lines, became `Recording` and `Replay`, along runs of tests that were already grouped by theme.

The test names say what each suite covers. These are the conventions they follow.

- Assert on the returned data, such as Commands, Failures and traces, rather than on side effects. That is the usage pattern the library exists for.
- Reset the hooks in every suite with `beforeEach(() => configureEffect())`, a bare call. Hooks are process-wide and outlive a suite, and `configureEffect({})` adds an empty layer rather than resetting. Suites guarded that way once ran under whatever the previous suite had installed, and stayed green only because the leaked hooks wrote to arrays nobody read. The first suite resets too, since being declared first is luck rather than isolation.
- Count I/O in replay tests. Their Commands count their own invocations, so a test can assert that a replay performed none. A replay from memory gets what one from storage gets, so a test needs no trip through JSON.
- Test behaviour through the public surface. Composition such as `configureEffect merging` and `Per-call inherit` is checked by what runs rather than by inspecting a merged object, and an internal such as `fromTrace` is reached through its only public consumer.
- Anchor an equation to a value. The `Kleisli laws` suite checks the laws by running both sides. A `chain` that dropped every continuation would satisfy them with both sides equally broken, so it also anchors one composition to the value and I/O computed by hand.
- Each example file has a suite, so a change to the hook contract breaks the examples rather than letting them rot. The telemetry suite injects a stub through the example's `tracer` option, which is why that option exists.
- Audit the guidance when behaviour changes. Write the flow a careful reader would write after reading each documented sharp edge, and run it: twice the code here moved and the README's advice did not move with it.

`test/fuzz.js` builds seeded random flows twice, once as pipelines and once with generator flows mixed in, and checks that both reach the same outcome with the same Commands, that every generator body a successful run entered ran its `finally` once and last, that a `catch` only ever saw the stop, and that a recorded run replays to the same outcome with no I/O and every body closed. Timing comes from chains of `setImmediate` calls, so a seed reproduces exactly. The hops were timers of 0 ms until November 2026, each held for a millisecond. They moved together with a `Retry`'s wait of 0 ms (`callAfter`), since the two must stay in one queue: with either on timers and the other on `setImmediate`, the pipeline run and the generator run of one flow ordered their Commands differently and a test failed. Moved together, all 11,200 seeds of `npm run test:fuzz` made the same Commands in the same order with the same outcomes as before, and that run went from 151 s to 3 s on one machine. It was added in October 2026, after four experiments found bugs that a design review, mutation testing and 48 hand-written tests had missed: a body that ran again reused an object the first run had changed, a retried attempt abandoned the nested bodies it rebuilt, and a replay left open bodies inside a `Parallel` it cut. It checks none of the behaviour documented as timing-dependent: which `finally` blocks a rejected run runs, and the step at which a replay stops a cancelled branch. Three of its tests break rules on purpose: bodies that swallow the stop, and bodies whose `finally` runs a step. A stop reaching a swallowing body must reject the run; one reaching a body with a step in its `finally` must keep the run from succeeding, since that step can lose an error passing through (Documented sharp edges); and a run rejected by a throw, with a swallowing body still running beside it, must replay to the same error. That last test builds its flows from Commands only, since a replay finds where a cancelled branch stopped only by its Commands, and it caught a fix for a replayed crash that recorded only the throw that cancelled the others, missing one that came after. `npm test` runs a few hundred flows; `npm run test:fuzz`, which CI runs as its own job, runs twenty times as many.

Its undo mode builds `Undo` nodes into the random flows, inside `Retry`, `Parallel` and generator flows, with undos that sometimes fail, and holds every run to seven laws, read from the Command paths an `onStep` sees:

1. An `Undo`'s undo runs at most once for each time its step started.
2. When the run ends in a `Failure`, every `Undo` whose step started was undone, by itself or by an enclosing `Undo` whose step succeeded.
3. When the run succeeds, none of the run's own `Undo`s was undone.
4. When the run rejects, no undo started in a scope after a throw marked it, and the run's own undos did not run.
5. The run's own undos ran latest first.
6. An `Undo` whose step succeeded and one inside it are never both undone, unless a `Retry` attempt or `Parallel` branch between them undid the inner one on its own.
7. A `Retry` attempt followed by another attempt or the fallback undid everything it started.

- The laws need to know which undos were the run's own, as opposed to an attempt's or a branch's, so undo mode adds a marker Command at the end of each `Retry` attempt and each settled branch, and the run's own list is worked out from the paths.
- The generator leans toward a `Retry` around a pipeline with an `Undo` in it, since the boundary spike caught a broken attempt rollback only at ten times the default scale.
- Any leaf may sit inside a `Parallel`, and every undo-mode replay is checked to ask for the same undo steps the run did. Until the decision record, the leaves there were Commands only, to stay clear of a replay gap, and lifting that rule with the check added is what measured the old inference (see [Undo](#undo)). `FUZZ_ALL=1` runs every seed and lists each failing one, rather than stopping at the first.

`test/types.test-d.ts` holds the type-level tests, run by `tsd`. Its deliberate errors are `@ts-expect-error` directives, for the reason under TypeScript.

### README examples

README snippets are code readers copy, and the `README examples` suite runs them. It exists because wrong examples kept surviving review by looking right, and it was verified against the two that actually shipped wrong.

How it runs them:

- Every `js` block is extracted and executed as one program, with the Quick Start's definitions in scope, and everything outside the library stubbed, so every `assert` the README, a guide or `REFERENCE.md` prints is live.
- Each block sees what the blocks above it in its section defined. Its scope sits inside the previous one's rather than sharing it, since two independent examples in one section both declare `result`.
- It checks that blocks are found at all, since a regex that stopped matching would turn every check into a pass over nothing. It also checks that each block parses, and that every name imported from `'pure-effect'` is exported.

What that means for writing them:

- A fenced `js` block must be real JavaScript. A value shape goes in a `text` block, and a placeholder is written out rather than `...`.
- A block that reaches for something new outside the library needs a stub in that suite.
- A `ts` block must be real TypeScript. The `README TypeScript examples` suite compiles each one as a file of its own in a strict project with `exactOptionalPropertyTypes`, as a reader's copy would, with every library export in scope and a stub, under the block's heading, for what it reaches for outside the library. The blocks held `{ ... }` for function bodies until the October 2026 DX experiments, where TypeScript readers rated the docs lowest and cited examples that did not build. They compile rather than run: one file each keeps their names apart, and their behaviour is the `js` examples'.

What a test can see: a tree walk checks which Command comes next, and a step's `next` is where the piped value can be seen. So `assert.deepEqual(ensureEmailAvailable(input).next(null), Success(input))` is what catches a guard that resolves to `Success(true)`, which a walk misses. The one thing that cannot be asserted on is the body of a Command's function, since reading the values it closes over means calling it, so keep those bodies to a single call.

Two shape rules keep documented pipelines honest, and the Quick Start follows both:

- Every step accepts and returns the piped value. The email guard's `next` returns `Success(input)` rather than `Success(true)`, so `saveUser` receives the registration data. A guard that is already a Command threads the value at no cost, which is why no combinator is needed for it.
- Prefer threading the value over `() => f(outer)`, without presenting it as a rule. Closing over an outer variable works in JavaScript, and `REFERENCE.md` says so. The cost is TypeScript's: a step that ignores its parameter constrains nothing about what produced it, so a changed upstream type raises no error. JavaScript examples have no type check at all, which is how the `Success(true)` bug shipped; the equivalent TypeScript is rejected with `'boolean' is not assignable to 'User'`.

## Tooling and house rules

### Why `CLAUDE.md` and this file are separate

`CLAUDE.md` holds the rules and this file the reasons, because `CLAUDE.md` is loaded into every agent session and `AGENTS.md` links to it. When both lived in `CLAUDE.md`, it reached 85 KB, about 28,000 tokens spent before any work began, longer than `index.js` itself. Codex, which reads only the first 32 KiB of `AGENTS.md` and drops the rest without saying so, lost everything from the recording and replay invariants on, the settled decisions included. A test holds `CLAUDE.md` under 32 KiB.

`CONTRIBUTING.md` restates the rules for a human contributor and does not refer to `CLAUDE.md`, so it reads on its own. A new rule goes in both, and its reason here.

Nothing about the library lives in an agent's private memory. An agent once kept design verdicts and working preferences in notes only it could read; in October 2026 they moved here and into `CLAUDE.md`, since a private note cannot be reviewed or followed.

### The gate

- There is no build or lint step: the library ships as plain ES modules. Formatting is Prettier, configured in `.prettierrc`.
- CI (`.github/workflows/ci.yml`) runs `npm test` on Node 22, 24 and 26, Prettier's check, `npm run test:ts-minimum` and `npm run test:fuzz`, on pull requests and on pushes to `main`.
- The TypeScript 5.1 check stays out of `npm test`, because a second TypeScript installed as a dev dependency links its own `tsc` over the one the gate runs. So it fetches 5.1 with `npx` instead, and needs the network the first time.
- **Check `npm test` by its exit code.** A `tsd` failure prints neither "passing" nor "failing", so grepping the output for those words hides it.
- After a structural edit to `index.d.ts`, compare the runtime exports against the declared ones rather than trusting the diff.
- `package.json` has a `files` list, so anything new that must ship has to be added there, and `npm pack --dry-run` shows what would be published.

### Mutation testing

Mutation testing stays out of CI. Its survivors need reading rather than counting, so it sets no score to fail on, and a run is much slower than the rest of the gate. Run it after changing `index.js`, `flight-recorder.js` or their tests, since a test that passes whatever the code does is invisible to every other check.

`stryker.config.json` disables type checks only in `index.js` and `flight-recorder.js`, the files it mutates. By default Stryker adds `// @ts-nocheck` to every file it copies into its sandbox, the generated declaration files included, so the test that compares them with the generator's output failed the initial run and no mutant ran.

Its survivors are not a to-do list:

- Most are equivalent mutants that change nothing observable: arrays sized in advance and then filled, and a check after a retry backoff that the loop repeats. Others change only message wording.
- A few flip between runs, because some tests depend on timing.
- Two gaps are left on purpose: whether each nested `Parallel` removes its listener from the enclosing signal, and the exact wording of `timeTravel`'s narration.

Before calling a survivor new, apply the mutant by hand to the old code and the new and run the suite. A flip between runs is noise, and a mutant that survives both is an old gap rather than a regression. A survivor outside those classes is a behaviour no test pins, which is what the run is for.

### `RULES.md` holds the rules, and its index is generated

In December 2026 the rules moved out of the README, which became short (see [The README introduces](#the-readme-introduces-and-the-guides-teach)). `RULES.md` is now where they are written, between its markers, and `scripts/rules-file.js` writes only the task index around them. What follows is how it stood before, and why the file exists.

The thirteenth rule, to keep the record a recovery job looks for outside the flow, was added later that month. Two of four DX agents saved that record in the flow's first step and gave each step its own `Undo`, so when one undo failed the next deleted the record. Both had read the guide, and one's `everyRun` rule passed with the bug in place, since it checked that each release was asked for and not that it worked. The maintainer named the cause: the record, not the separate undos, which are right wherever neither depends on the other. One `Undo` around the unit is for work that has an order of its own, such as moving stock, which is what the guide's `everyRun` example checks.

`RULES.md` holds the README's twelve rules for writing a flow and an index of which README section covers each task. It ships in the package, and the first line of `index.d.ts` names it. `scripts/rules-file.js` writes it from the list between the README's `rules:start` and `rules:end` markers, pointing each link at `README.md`, and from the task index the script holds. A test fails when the file and the script disagree, and when a link names a heading the README lacks.

An agent working in someone's project sees the published package, not this repository. In October 2026 eight agents built projects from the packed library alone, four with no instructions. Each found the rules spread over six to ten README sections, with no list, and the caveats a newcomer needs about 800 lines after the Quick Start. Two of the four cold runs guessed a generator API whose `catch` recovers, a mistake the library refuses only at runtime and only on the failure path. The rules now sit at the end of the README's Getting started, after everything they refer to, and in a file an agent listing the package sees beside the README.

The README stays the one source. A copy edited by hand drifts, so the file is generated, as `effectPipe`'s overloads are. The task index lives in the script rather than the README, which is long enough. The file is not `llms.txt`: that convention is for the root of a website, and no agent looks for it inside a package.

### The size figure lives in one place

The README's introduction states the minified, gzipped size in prose. Re-measure it with the size command in `CLAUDE.md` after changing `index.js`, and reword it when the number moves.

The README has no size badge. `img.shields.io/bundlejs/size/pure-effect` was used until October 2026: it measured the latest published version with esbuild, the same tool, so it corrected itself after a publish. It was replaced by the Node version badge, `img.shields.io/node/v/pure-effect`, which reads `engines` from `package.json`, because a bundle-size badge at the top of the README signalled a frontend library, and this one is mostly used on servers, where the size matters for what it says about dependencies and cold starts rather than download cost. The bullet says that, and between a merge and a publish it no longer disagrees with a badge still showing the last release.

**A commit message and a changelog entry never mention the size.** Both are read long after the fact, when the number is stale and the reader cannot tell, and neither is what they are for: a changelog says what changed for a user, and a commit message says why.

### Changelogs and commit messages leave out documentation-only changes

A correction to the README, the JSDoc, `CLAUDE.md` or this file changes nothing the library does. So a changelog, which says what changed for a user of the library, has nothing to report. And a commit message, which says why the code changed, would only restate the diff by listing the documents updated alongside it.

So a docs change that ships with a behaviour change goes unmentioned in both, and one that ships alone gets no changelog entry. A commit that changes only documentation still needs a message, and it says why the docs changed.

There is no exception for a new documentation file the package ships. From October to December 2026 there was one, made for `RULES.md`, on the grounds that a user could act on such a file. The maintainer ended it in December 2026, from 0.27.0 on. Earlier sections keep their documentation entries, since a published section stays as it was released.

### The library is Pure Effect in prose

Prose calls the library Pure Effect, as the README's title does. `pure-effect` is the package name, an identifier like the names the library exports, so it appears as code where code needs it: an import, `npm install`, `package.json` and a URL.

### Commit messages are one short line

The maintainer's choice, made in October 2026. A message names the change in one short line and has no body: what the change does for a user goes in the changelog, and why the code works the way it does goes here.

### Changelog entries are ordered by importance

Someone upgrading reads each section from the top and may stop before its end, so the entry most likely to need a change in their code, or to change what their runs do, comes first. A breaking change leads, then what affects the most users. The order entries were written in says nothing to that reader, and the October 2026 `Unreleased` section had put a check on misspelt hooks above the change to every `Failure`'s shape.

Among breaking changes, one that fails silently comes first. A break the compiler or a runtime error reports announces itself the first time the reader builds or runs their code, so missing its entry costs them little. A silent one only shows as wrong behaviour, so its entry is the only warning they get. In 0.22.0, moving `flowName` out of the context left a JavaScript run unnamed with no error, so it comes before `Error` joining the result's error type, which reaches more users but fails to compile. The new `onRun` order is reported too: an old hook's `op()` call throws a `TypeError`, since `op` now holds the run's name. Within each group, the change more users meet comes first. A published section stays as it was released, since readers and tools may already link to its entries.

The sections follow the same idea, the maintainer's choice of December 2026, from 0.27.0 on: a release with a breaking change puts `Changed` before `Added`, since someone upgrading needs what might break before what is new. Any other release puts `Added` first. Keep a Changelog sets no order.

### Changelog entries are short and plain

The maintainer's choice, made in October 2026. Entries had grown into paragraphs that retold each fix, and the longest in 0.20.0 ran to six sentences. Someone upgrading scans for what changed and what they must do, so an entry is a plain sentence and at most one more; why the code changed belongs in this file. Every entry had opened with a bold sentence, and bold on every line marks nothing, so only a label such as `Breaking:` is bold, beside the Added, Changed and Fixed headings. Earlier sections were left as published, and the rule holds from 0.20.1 on.

### Markdown prose has no hard line breaks

Write each paragraph and list item as one line, and let the editor wrap it, since hard breaks turn a one-word edit into a reflowed paragraph. `proseWrap: never` unwraps anything that arrives wrapped, but write it unwrapped in the first place. Code blocks and table rows are untouched.

### No jargon in the README, the guides or `REFERENCE.md`

A reader meets the library there, and should not need vocabulary from functional programming, from the interpreter's internals, or from `CLAUDE.md` and this file.

The names the library exports are not jargon (`Command`, `Retry`, `Parallel`, `Resolver`, `TimeParadox`, `onStep`, `backoff` and the rest), and everything else gets the plain word:

- A flow, not an Effect tree.
- Part of a flow, not a node or a subtree.
- The Command's function, or `cmd`, not a thunk.
- Joining, not fan-in.
- Stops, not short-circuits.
- A stop, not an abort, for a returned `Failure`.
- A request, not cooperative.
- Attached, not stamped.
- Does the same thing again, not deterministic.
- No catch, not no catch combinator.
- Runs at the same time, not concurrently, wherever nothing turns on the distinction.

`grep -rniE "thunk|combinator|monad|kleisli|effect tree|fan-in|fan-out|short-circuit|cooperative|imperative shell|arity|stamp" README.md REFERENCE.md guides/` should print nothing.

Abort is kept out because JavaScript gives it a meaning of its own, `AbortSignal` cancelling; all four agents that built from the published package with no instructions flagged the README's "a `Failure` means abort" as clashing with it. `CLAUDE.md` and this file keep it for the kind of failure, where it is defined. The same study found "walk" used for two things and defined for neither, so a term the README coins is defined where it first appears, and means one thing.

A precise term may stay if the plain words follow it in the same breath, as `idempotent (safe to run more than once)` does. A term that needs a gloss every time it appears is one the README should not use. The precise words are fine everywhere else: `CLAUDE.md`, this file, JSDoc, code comments and test names.

### The README introduces, and the guides teach

The maintainer's choice, made in December 2026. The README was 993 lines and 73,043 bytes, after five guides had already moved out. It listed four of the building blocks in one sentence, explained pipelines and generators side by side in five sections, and repeated the same warnings in several places. It is now one example, a card per building block, six common workflows, the hazards that cost money or data, and links.

- `guides/writing-flows.md` took Coming from async/await, generators and pipelines, the context, `Parallel`, composing and loops. `guides/testing.md` took testing. `guides/failures.md` took `Retry`, and already covered what the README said about `Undo`. Limitations went to `REFERENCE.md`.
- The README's examples are pipelines, with one `effectGen` card as the alternative, and `guides/writing-flows.md` teaches generator flows. A draft led with generators; the maintainer found them ugly, since `yield* step(...)` repeats on every line, and the earlier decision to keep the Quick Start a pipeline stands.
- Two later sections describe the README before this change: Five guides, and the orientation sections.

### `REFERENCE.md` holds the rules

A guide teaches each feature: how it works, what to do, one example, and a closing link to its rules. (The README did until December 2026.) `REFERENCE.md` holds the API and every exact rule, edge case and "what happens when", by feature. A rule's full statement lives there once. Three kinds of short restatement stay, each with its own job and each linking to the full statement: the thirteen Rules for Writing a Flow (in `RULES.md`), a Limitations entry, and a guide's advice on what to do, such as "wrap only the Command that fails". What leaves a guide is the precise detail behind the advice: exactly which functions get the signal, how a fallback is typed, how each kind of entry is recorded. Both files ship, and `REFERENCE.md` keeps the API entries' headings, so their anchors survived the move.

The split reversed the rule below, in October 2026. The maintainer, trying to understand how a feature worked, kept meeting reference-level detail in the middle of its explanation, such as three paragraphs on exactly which Command functions receive the `AbortSignal` straight after cancellation is explained. Both DX rounds that month named the README's size, 129,329 bytes, as their top complaint. A survey found about 18 KB of reference prose outside the API Reference, about 7 KB of it inside guide sections, and four rules stated three times each, in a guide, the API Reference and Limitations: the signal rule, naming Commands, a trace keeping data rather than objects, and `Retry` repeating what it wraps. With nothing saying which statement was the authoritative one, a reader could not tell where to look.

The rule it replaced, as it stood until then:

Each entry gives the signature, what it returns, and one line per option, parameter or rule. Where a guide section already teaches something, the entry links to it rather than teaching it again. Explanations live in the guide sections, and reasons in this file.

The entries had grown into prose that re-taught the guides, a quarter of the README, which a cold DX evaluation called accurate throughout but dense. Rewritten this way, they lost a sixth of their words, and a rule such as one of `onStep`'s became a line a reader can find. A new option gets one line in its entry, and whatever more it needs goes in the section that teaches it.

### No block over about 50 words

The maintainer's choice, made in December 2026. After the README became short, a DX round still scored the docs 7.5, and all four agents called the guides or `REFERENCE.md` long or dense; none named the README. `REFERENCE.md` had 102 paragraphs, bullets and table cells over 50 words, the longest 164, since each new rule had been added to the end of an existing bullet.

So a paragraph, bullet or table cell in the README, `RULES.md`, the guides and `REFERENCE.md` holds about 50 words at most. A bullet that needs more becomes a nested list with one rule per item, and an object's fields get a line each. The limit is a guide for the writer, and no test enforces it. A sentence cut to fit must keep its condition: a shorter rule that is wrong is worse than a long one.

### Five guides hold what the README moved out

The maintainer's choice, made in November 2026. All four agents in that month's DX round named the README's size, 107,493 bytes by then, among what they disliked most, and two said they read about 25,000 tokens before writing any code. A person skims less patiently than they do.

`guides/time-travel.md` took Time-Travel Debugging and Replay in Depth, `guides/recording.md` took Recording in Production, `guides/typescript.md` took TypeScript: Typed Errors and Context, and `guides/hooks.md` took Hooks and Tracing with OpenTelemetry, which left the README at about 68 KB. `guides/failures.md` then took Which Errors Are Data, Translating `try`/`catch` and Undoing what succeeded when a branch fails, which left it at about 56 KB. Each of the first four subjects is what a reader comes back for after the first flow works, or what only some readers need, and the Quick Start's last step already shows a record and a replay. The TypeScript section sat a thousand lines down, where both TypeScript agents had to hunt for it; as a file of its own it is one link from the Quick Start. The move changed no prose, apart from the sentence that introduced Replay in Depth, which described a split that no longer exists. The README keeps no section for either: its table of contents links straight to each guide, as the maintainer chose, so a subject is taught in one place.

- A guide follows every rule the README does: its examples run, its links are checked, and it has no jargon. `GUIDES` in `scripts/rules-file.js` names them once, and the docs tests and the generator read that list.
- `RULES.md` links a task to the guide when both a guide and the README have the heading, since the guide is where it is taught.
- The guides ship in the package, since an agent or a reader who has only `node_modules` follows the README's links there.
- The failure guide was moved to gather a subject, not to shrink the README. What to do when a Command may fail was spread over Rule 1, Rule 6 and two sections, with the undo pattern a third, under `Parallel`, and an agent in the first round shipped a stock leak for not connecting the undo pattern to its case. A second round, after the first four guides, left the docs score where it was in all four reports, so size was not what readers were missing. The README keeps the short form, the Quick Start's third step and the rules, each linking to the guide.
- The other sections on building flows stayed in the README until December 2026, with Getting started, since every task in both rounds needed them.
- The Quick Start stays a pipeline, and gained one sentence pointing a TypeScript reader to the section on types, since both TypeScript agents reported hunting for it. Leading with generator flows was weighed and declined.

### The README's orientation sections stay short

The Core and the other orientation sections are a few plain sentences. In September 2026 a rewrite of the How It Works section added a stated mental model, a walk-through diagram and a three-bullet list. It removed some repetition and was more complete, and it was dropped as too dense. In an orientation section readability wins over completeness: repeating an idea stated elsewhere is fine there, and density is not. In October 2026 How It Works was removed, once the Quick Start became five steps: each of its three paragraphs was then said by a step, The Core or the section after it, so the whole section was repetition. Later that month a sixth step, Replay it, closed the Quick Start, so a reader who stops there sees replay working, the library's headline feature, rather than only a link to a section near the end of the README.

So a gap gets a sentence or two, shown as exact wording before anything is rewritten, and moving something is proposed apart from changing it.

### Docs are written for a reader who skims

The maintainer's choice, made in October 2026. In a DX round, all four agents that built from the published package named the README's length, and read it by jumping to the section they needed. What they missed had been stated once, in a section about something else: reading an operator's switch in a Command rather than vetoing it, under errors no branch returned in `REFERENCE.md`, and the recording example taking the context at the first Command, stated only in its comment. Rules repeated where they apply, such as wrapping only the Command in `Retry`, were followed.

So a section works on its own. It says where its code comes from, and it reminds the reader of each hazard that applies to it, in a sentence or a code comment that links to the full statement in `REFERENCE.md`, which still lives there once. Cutting length is not the goal; a reminder at the point of use is worth its sentence. Prose is written in short sentences, since dense sentences were what the maintainer kept asking to have rewritten.

In December 2026 the maintainer found that the README read as if it were written for agents rather than people. Under the old wording, one idea per sentence, it had become a string of bare statements, each a rule, with nothing joining one to the next. So a sentence may now carry its reason or consequence, joined by a word such as because, so or but, and a paragraph uses connecting words to read top to bottom; a sentence that carries three ideas is still split. The repetition stays: a reminder at the point of use is for the reader who skims, and the maintainer kept it when asked.

### No em dashes

The `—` character appears nowhere in the repository: not in the README, this file, JSDoc, comments, test names or assertion messages.

Use the punctuation that carries the relationship: a colon when the second half explains the first, parentheses for an aside, a semicolon between linked clauses, a comma for a light pause, and a full stop when the clause can stand alone, which is usually the honest fix. A table cell that needs a placeholder uses `n/a`.

Nothing enforces it; `grep -rn "—" --include="*.js" --include="*.ts" --include="*.md" .` checks a change before it lands.

### Name a condition when it's used more than once

Or when you'd otherwise need a comment to say what it means. This applies to `index.js`.

A concept written inline drifts into spellings that each have to be checked against the others: "a non-null object" was spelled three ways across six places before `isObject` replaced them. A condition one function uses once can be a named `const`, as `pastTheEnd` and `haltedByReplay` are.

Make a predicate a type guard (`@returns {value is T}`) only where a caller needs the narrowing, as the interpreter loop does with `isPending`. A guard to `object` on a value typed `any` narrows it to `object`, and reading a property off it stops compiling, which is why `isObject` returns a plain `boolean`.

### Comments in `index.js` stay short and about the present

A comment says what the code does now and why, in a sentence or two. The bug a line fixed, and the full case for a choice, go in this file.

By October 2026 the comments in `index.js` ran to as many lines as the code, about 8,700 words of prose. Many recounted the bug each line had fixed, in long chains of clauses that took rereading, and nearly every one of those reasons was already here, so the file said everything twice and its logic was hard to find. Cutting the comments to what the code does now and why removed a quarter of the prose and changed no code: the minified build stayed byte for byte the same. The rule is written down because an agent told to match the comments around a change rebuilds whatever density it finds, one fix at a time.

### Proposals come before builds

Two incidents set the order. The `Retry` guard in `Sharp edges are documented, not guarded` was built before anyone asked for it, and dropped. And a review in October 2026 called the rule that control structures stay in pipeline functions an afterthought of the continuation design, because nothing had written it down; the rule had held since the first version, and continuations were chosen to enforce it.

So a design critique is raised as an opinion, and the maintainer chooses before anything is built. A rule the docs do not state is asked about, or traced through the history, before it is judged; an undocumented rule is not a missing one.
