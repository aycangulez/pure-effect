# Changelog

All notable changes to Pure Effect are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and from 1.0.0 the project follows [Semantic Versioning](https://semver.org/). Before 1.0.0 a minor version could change behaviour; each such change is marked below.

## [0.27.0] - 2026-12-24

### Changed

- Breaking: a trace stores each Command's `meta`, apart from its `name`, and `timeTravel` prints it. If your `meta` holds personal data, mask it in `redact`, which gets it with the new kind `'meta'`, or return `undefined` for that kind to store none.
- Breaking: a batch `stopIf` stops hands `next` every branch's outcome instead of ending the flow with the `Failure` that stopped it. To end the flow there, return that `Failure` from `next`.
- Breaking: the flight recorder's `onUndoFailed` and `onSinkError` get the run, `{ flowName, context }`, as their second argument in place of `flowName`. Read `run.flowName` there.
- Breaking: a trace leaves out a Command's result that holds `NaN` or `Infinity`, and a replay stops there, where it used to hand the flow `null` instead. Return a value JSON can hold from that Command.
- `recordingHooks` and `enableRecording` throw a `TypeError` for an option they do not read or a value they cannot use, where a misspelt `redact` stored every value unmasked.
- A replay asks `stopIf` about the same failures as the run did, in the same order, so one that keeps a count no longer ends its replay in a `TimeParadox`.
- A trace and each of its entries hold `startedAt`, an ISO time.

### Added

- `step`, which `onStep` and `onBeforeCommand` get, holds the run's `flowName`. In TypeScript, a test that builds a `StepInfo` by hand has to add it.
- `observer` builds hooks for logging, metrics and alerts that cannot change a run: what a listener throws goes to its `onError`. Move logging out of a plain `onStep` hook, where a throw rejects the run and leaves its undos unrun.
- `everyRun(flow, { outcomes, check })` in `pure-effect/testing` replays a flow for every combination of the outcomes its Commands can have, and fails on the first run that breaks the rule in `check`.
- The flight recorder takes `journal`, which is handed each step as it starts and as it ends, and `unfinishedRuns` rebuilds from it the runs a killed process never finished, with the steps they were in the middle of and each one's `meta`. `timeTravel` replays such a run up to where it stopped and says which steps were in flight.
- The flight recorder's warning about a trace with no input names `effectGen` as well as `effectPipe`, and the wrappers that hide an input.

## [0.26.0] - 2026-12-20

### Added

- `Parallel` takes `stopIf` beside `settled: true`: a failure it returns `true` for stops the batch as a `Parallel` without `settled` stops, and the rest are collected.
- A settled `Parallel`'s decision, which an `onStep` hook gets from `op`, lists the branches that collected a `Failure` as `failed`.
- The flight recorder warns once when it records a run with no `flowName`, since unnamed runs pool their traces, shares, baseline and `perMinute` cap.
- `onStep` and `onBeforeCommand` hooks get the run's context as `step.context`, so a hook can log which request a step belongs to without an `AsyncLocalStorage` scope.
- A Resolver's `'UndoStart'` step has `live`, what a live run would decide there: `'started'`, or `'refused'` in a branch already cancelled.

### Changed

- Breaking: `onStep` is called as `onStep(op, step)`, `onBeforeCommand` as `onBeforeCommand(command, step)` and `onRun` as `onRun(op, run)`, with the step's `name`, `type` and `path` on `step`, the context on `step.context`, and `flowName`, `initialInput` and `context` on `run`. Rewrite each such hook to take two arguments, since one that declares more is refused when it is installed.
- Breaking: the flight recorder calls `keep(result, run)`, with the run's `flowName`, `kind`, `entries` and `undoFailed` on `run`, in place of `keep(result, entries, flowName, undoFailed)`. Rewrite a `keep` of your own to read them from `run`, since one that declares more than two parameters is refused.
- Breaking: `recorder()` returns its hooks only together, as `hooks`, so install `rec.hooks.onStep` and the others where you installed `rec.onStep`, `rec.onUndoFailed` or `rec.onUndoStart`.
- The flight recorder counts a run in which a settled `Parallel` collected a `Failure` as `failed`, so its default keeps such a run though it ended in a `Success`. Lower `sample.failed` if your batches fail items routinely.
- `answers` decides whether an undo starts as a live run would when its table does not name `'Undo'`, inside a `Parallel` too, so a table no longer needs an `'Undo'` entry to test a rollback in a branch.
- `assertStep(result, 'Failure')` throws when the `Failure` holds a `ReplayError` or a `TimeParadox`, so a table missing an answer is no longer taken for the flow's own failure.

## [0.25.0] - 2026-12-03

### Added

- `Undo(effect, undo)` pairs a step with the step that undoes it: when the run ends in a `Failure`, its undos run, latest first, and the `Failure` is returned unchanged. A run that rejects undoes nothing, so undo those from a recovery job.
- `Final(unit)` makes a unit final where it is used: if it fails, its own undos run, and once it has succeeded, nothing later in the run undoes it. It builds the same node as `Undo(unit, () => Success(null))`.
- `onUndoFailed(failure, context)` and `onUndoStart(start, context)`, hooks for `configureEffect` and `runEffect`'s call configuration, are called once for each undo that ends in a `Failure` and for each decision to start or refuse an undo. The core logs nothing, so wire `onUndoFailed` to your logger or pager.
- The flight recorder keeps a run in which an undo failed, stores the failures in the trace's `undoFailed`, and reports them through its `onUndoFailed` option, by default to `console.error` as `redact` left them. Pass `sample.undoFailed`, or a `keep` that reads its new fourth argument, to keep fewer such runs.
- `recorder()` returns `onUndoFailed` and `onUndoStart` hooks, which `recordEffect` installs, so a trace keeps the run's failed undos as `undoFailed` and each undo's start, which a replay follows. Where you wire a recorder by hand, install its new `hooks`, which holds all three.
- The flight recorder's `sink` gets a second argument, `{ kind, baseline }`, saying why it kept the trace, so storage can file or expire baselines apart from failures.
- `answers` in `pure-effect/testing` returns a Resolver with `asked()`, which lists every Command a replay asked for, undo steps included, and `names()`, which lists just their names.

### Changed

- Breaking: the flight recorder also stores a baseline of successful runs by default, the first of each flow and then one an hour in each process, so a bug that returns wrong data without failing leaves a trace. Set `sample: { baseline: false }` to store no successful runs, as before; a `keep` of your own keeps none either.
- Breaking: a `Retry` wait of 0 ms, as `delay: 0` gives, no longer runs in turn with your own `setTimeout` calls of 0 ms in Node, where it now takes `setImmediate`. A test that counted on that order should wait for the run's result instead.
- Breaking: `onBeforeCommand` gets the step as its third argument, as `onStep` does, and the step has `undo: true` for a step an undo runs. In TypeScript, code that calls an `onBeforeCommand` hook itself must pass `context` and `step` on, as 0.24.0 required for `onStep`.
- A walk over a flow's `type` now meets `'Undo'`, and a `Resolver`'s `step.type` now meets `'UndoStart'`, so give an exhaustive `switch` a case for each.
- A replay no longer waits a millisecond between the attempts of a `Retry` in Node, so a test that replays one finishes in a fraction of the time.

### Fixed

- A trace keeps an `Error` that sits inside a recorded value, such as the last error of a `Retry` that gave up in the run's outcome or one a Command returns in its result, where it stored `{}` before, and a replay hands it back as an `Error`. Record again a trace whose outcome held one, since its replay now reports `changed`.

## [0.24.0] - 2026-11-12

### Added

- `pure-effect/testing`, with `answers`, which builds a Resolver from a table of answers keyed by Command name, `assertStep` and `assertCommand`, which walk a flow with any test runner, and `assertReproduced`, which checks that a replay did what the recorded run did. Import them in place of a hand-written Resolver or a copy of the README's walk helpers.
- `Retry` takes `retryIf`, a function of the last error and the attempt's number that returns whether to try again. When it returns `false` the `Retry` gives up at once and `onExhausted` runs, so a Command's function no longer has to catch the errors a retry cannot fix.
- `Retry`'s `delay` takes a function of the last error and the attempt's number that returns each wait, so a flow can wait as long as a server's `Retry-After` asks. Leave `backoff` out beside it.
- `onStep` gets a fifth argument, `step`, with the attempt at each `Retry` and the branch at each `Parallel` around the step, and a Command's `meta`, so a hook no longer reads them out of the path or the name.
- A replay of a trace that holds how its run ended returns `changed`, which says whether the replay ended the same way and where it first differs. `timeTravel` reports it too.
- A step handed to a Resolver carries `branches`, the branch taken at each `Parallel` on its path, so a test answers each branch without reading the path.
- The flight recorder takes `sample`, which stores a share of the runs that threw, failed and succeeded, with a cap on the traces a flow stores in a minute and other shares for the flows it names. Use it in place of `keep` where routine failures fill your storage.
- The flight recorder's `keep` gets the run's `flowName` as its third argument.

### Changed

- Breaking: `recordEffect` and the flight recorder store how each run ended in the trace's `outcome`, which `redact` gets as a result or an error named `'outcome'`. A `redact` that masks results by Command name must mask `name === 'outcome'` too, or pass `recordOutcome: false`.
- Breaking: in TypeScript, code that calls an `onStep` hook itself, as a hook wrapping a recorder's does, must pass `step` on as the fifth argument.
- Recording copies each value in less time, and once rather than twice when no `redact` is given, so a large result holds up other requests for less long.

## [0.23.0] - 2026-10-27

### Added

- `pure-effect/flight-recorder`, which records every run of an application with one recorder per run, replaces `examples/recording-example.js`. Import `recordingHooks` or `enableRecording` from it instead of copying the example.

### Fixed

- `Retry` refuses a third argument, which it ignored, so `Retry(effect, options, next)` no longer drops its `next` without a word.

## [0.22.0] - 2026-10-24

### Added

- `REFERENCE.md` ships the API reference and the exact rules, moved from the README, which now teaches each feature and links to it.
- `Command(cmd, { name })` names a Command with no `next`, which had to be written `Command(cmd, undefined, { name })`.
- Each example ships a `.d.ts` beside it, so a TypeScript project copies it with its declarations and needs no `allowJs`.
- The OpenTelemetry example puts each step's path on its span as `effect.path`, so `Retry` attempts and `Parallel` branches are told apart.

### Changed

- Breaking: a run is named by `flowName` in `runEffect`'s third argument or `recordEffect`'s options, not by `context.flowName`, which is now ordinary context data. Move the name: `runEffect(flow, ctx, { flowName })` and `recordEffect(flow, { context, flowName })`.
- Breaking: a result's error, and each settled `Parallel` outcome's, is typed with `Error` added to the declared union, for what a Command's function threw. Check `error instanceof Error` before reading a domain error's fields.
- Breaking: a replay stops at a Command with no name, neither `meta.name` nor a function name, with a `ReplayError` naming its path, since a replay could not tell two of them apart. Name the function or set `meta.name`; `meta.name: 'anonymous'` replays a trace recorded while it was unnamed.
- Breaking: `onRun` is `onRun(op, flowName, initialInput, context)`. It gets the run's context, and no longer the flow, which nothing read. Drop the first parameter from each `onRun` hook.
- Breaking: `effectGen` refuses a generator function that declares more than one parameter, whose extra parameters were always `undefined`. Pass several values as one object.
- Breaking: the `RunContext` type is removed, since a context no longer carries `flowName`.
- The recording example records the context as the run starts, so a run that stops before its first Command, such as one a permission check refuses, still replays.
- A `Command` given only its result type, with a `next` that keeps the value and cannot fail, types its error as `never` rather than `unknown`.

### Fixed

- `timeTravel` no longer warns that a trace holds no initial input when the flow was built with `effectPipe` or `effectGen` and takes none.
- `Retry`'s types accept `onExhausted: undefined`, as they do every other option, so a fallback chosen at runtime compiles. Its errors then keep `RetryExhaustedError`.
- Hovers and type errors show a generator flow's error union rather than an unexpanded `GenError<Step<...>>`.
- A bare `yield` of an Effect in a generator flow gets a type error that ends by naming `yield* step(effect)`.
- A `Parallel` whose `settled` is typed `boolean`, or whose options are otherwise wrong, gets a type error that names the option, rather than one about `next`.
- A type error in a Command's `next` reports two overloads rather than three.

## [0.21.0] - 2026-10-17

### Added

- `index.d.ts` exports `ReplayFault`, the type of the `ReplayError` or `TimeParadox` a replay stops with, told apart by `name`, so a test can cast a replay's error to it.

### Changed

- Breaking: a replay that reaches an `Ask` with no context, from a resolver or a trace that recorded none, stops with a `ReplayError` rather than handing `Ask` an empty object. Pass `options.context`, or give a `recorder`'s `toTrace` the context.
- `timeTravel` narrates a replay as a tree of the flow, each Command under the `Parallel` branch or `Retry` attempt it ran in, and its header counts the `Parallel` decisions. A script that reads its lines must read the new layout.
- `timeTravel` prints each step's duration to a tenth of a millisecond, and `<0.1ms` for a faster step. The trace still keeps it to the microsecond.
- The recording example hands `keep` the trace's entries as well as the outcome, and by default also keeps a run in which a Command threw, such as one that succeeded on a retry or went to a dead-letter fallback.

### Fixed

- A replay refuses an attempt past the last one the trace recorded for its `Retry`, rather than running it live under `onMissing: 'execute'`: as a `TimeParadox` when the trace holds the fallback Command the `Retry` gave up to, and otherwise as a `ReplayError` that names the two causes, more attempts or a vetoed one.
- A `step(...)` a generator body never runs with `yield*`, written as a bare statement or only tested for truth, throws an `EffectTypeError` rather than being skipped, which dropped its `Failure` or left its Command unrun.
- A replay refuses a `Parallel` whose `settled` option changed since the recording, as a `TimeParadox`, since a recorded decision now says whether it was settled. Traces recorded before this are not checked.
- In TypeScript, a step that returns one of several Effects requires every context any of them reads, so a branch that returns a plain Command beside an `Ask`, or two `Ask`s reading different contexts, no longer lets `runEffect` run without what the flow reads.
- A result, input or context that `redact` returns `undefined` for is marked `unrecorded`, as one it throws on, so a replay stops there rather than hand the flow `undefined`.
- A `Retry` wait longer than `setTimeout` can hold, about 24.8 days, is capped there, rather than overflowing and retrying after 1 ms.
- An `onRun` hook that returns anything but a `Success` or `Failure` rejects the run with a `TypeError`, rather than `runEffect` resolving with that value. A hook that forgot to return `op()`'s result must return it.
- A Command node built by hand whose `cmd` is not a function rejects the run with an `EffectTypeError`, rather than failing as an I/O fault that `Retry` retried.
- `runEffect` refuses a context that is not an object or `null`, and so does the `context` option of `recordEffect`, `replayEffect` and `timeTravel`.
- An error that `redact` rebuilt without a `name` replays with the `name` its class gives it, rather than an own `name` of `undefined`.
- `recordEffect` given no context records the empty one without handing it to `redact`, so a `redact` that throws on it no longer blocks the replay.
- `Parallel` refuses a fourth argument, as it already refused a third after the options.
- The warning for a trace that holds no initial input, in `timeTravel` and in the recording example, no longer tells a flow that takes no input to change how it is built.
- `timeTravel`'s closing line prints the message of an error nested in the result, such as a `Retry`'s `lastError`.

## [0.20.1] - 2026-10-15

### Added

- The package ships `RULES.md`, the README's twelve rules for writing a flow with an index of where each task is covered, for coding agents and their instructions.
- The recording example takes a `version` and attaches it to each trace, so `timeTravel` warns when it replays a trace from another build.

### Fixed

- A Resolver with no answer for a step is named as the cause, and the other replay errors speak of the recorded run rather than production.
- A function given to an option, such as `Retry`'s `delay`, is named plainly in the error, rather than taken for a flow passed without its input.
- The recording example types `redact` as `recorder` declares it, so a TypeScript `redact` that names the four kinds can be passed to `recordingHooks`.

## [0.20.0] - 2026-10-13

### Changed

- **Breaking: `recordEffect` takes the flow already called with its input, as `runEffect` and `replayEffect` do.** Write `recordEffect(checkoutFlow(input), options)` where you wrote `recordEffect(checkoutFlow, input, options)`. The trace still holds the input of a flow `effectPipe` or `effectGen` built, so `timeTravel` builds the flow again from it, and a flow built some other way records none, as it does when recorded in production. A call written the old way is refused as a flow passed without its input. In TypeScript the trace's `initialInput` is now `unknown`, as it is in a trace read back from storage.
- **Breaking: `Retry`'s `attempts` option is renamed `retries`, and so is the exhaustion's field.** It always counted the tries after the first, so `retries: 2` makes at most three calls, which the old name hid. `attempts` is refused as an option `Retry` does not have, as the flow is built, and `onExhausted` receives `{ retryExhausted, lastError, retries }`.
- **Breaking: `timeTravel` returns `{ result, unreached }`, as `replayEffect` does for a trace,** rather than the outcome alone, so a test can check the steps it narrated as never reached.
- **Running a generator flow again builds it again from its input, as calling an `async` function again does.** A `Retry` around a generator flow repeated its first Command as the first attempt built it and built the rest again, so a value the body made, such as an ID or the time, was one value in the first Command and another in the next: a retried reservation and charge could go out under two different IDs. One flow value run twice, or put in two branches of a `Parallel`, mixed its runs the same way. Each `Retry` attempt, each run and each branch now builds the flow afresh, so every Command in it gets the same values, and the first takes over the body that ran as the flow was built, so a single run still runs the body once. A flow a test walked before running it is built afresh too. Getting such a value from a Command is still the way to replay it.
- **A long loop in a generator flow no longer holds every earlier result.** Each step kept the answers before it, so the body could be run again, and a loop over 2,000 pages of 10,000 items held about 160 MB at its last page. Now that running a flow again builds it again, a run keeps only the answer it is on, as a pipeline does; a body a test walks keeps its answers, as walking a second branch needs them. An `onBeforeCommand` hook that answers the Command it was handed, by calling its `next`, now makes the run reject with an `EffectTypeError` when the interpreter reaches that step's answer, since the run keeps no earlier answers to run the body again with.
- **TypeScript: a step's `type` is `'Command' | 'Parallel'`, a `Parallel`'s `options` are always present, and `timeTravel`'s options are the named `TimeTravelOptions`.** An `onStep` hook and a `Resolver` can switch on the step's type, and a hook that declares it a plain `string` still fits.

## [0.19.0] - 2026-10-11

### Added

- **Flows can be written as generator functions.** `effectGen(function* (input) { ... })` builds a flow function from a generator that writes `yield* step(effect)` where `async` code writes `await`, so `if`s and `for` loops wrap steps as they wrap `await`. A plain return value is the flow's `Success`, a returned `Failure` stops it, and a returned Effect runs. The flow is made of the same nodes a pipeline is, so it records, replays, retries and runs in a `Parallel` as one does, and a recorded trace of a generator flow matches its pipeline's. When a step stops the flow, the body's `catch` and `finally` blocks run; a `catch` that recovers or throws another error, or a `finally` that runs a step, rejects the run. `step` throws an `EffectTypeError` when it is used other than with `yield*`, and so do the other common mistakes: a missing star, a yielded Promise, and an `async function*`. TypeScript infers each step's value, the error union and the context from the body.
- **A `Parallel` in which a branch threw records `threw: true` in its decision.** An `onStep` hook sees it in what `op` returns, and a replay of such a trace stops no generator flow, as production did not; a trace recorded without it replays as before.
- **`Ask()` with no argument reads the context.** It succeeds with the context itself, so a generator flow reads it with `yield* step(Ask())`, and TypeScript names its type with `Ask<AppContext>()`. `Ask(undefined)` still throws, since an explicit `undefined` is usually a misspelt name.

## [0.18.0] - 2026-10-09

### Changed

- **A `Failure` carries only its error, and the flow's input goes to `onRun`.** Every `Failure` carried `initialInput`, the input the flow was called with, so a `Failure` from a flow compared unequal to the same one from a step tested alone, and logging a `Failure`, or the outcomes a settled `Parallel` hands `next`, logged the input too, which for a registration is its credentials. A `Failure` is now `{ type: 'Failure', error }` wherever it comes from, `Failure` takes one argument, and no part of a flow carries the input. An `onRun` hook receives it as a fourth argument, `onRun(effect, op, flowName, initialInput)`, for a flow `effectPipe` built, and a hook that calls another passes it on. An `onRun` hook that read `effect.initialInput` reads that argument instead, and code that read `result.initialInput` uses the input it called the flow with. An assertion written as `Failure(error, input)` still passes, since the second argument is ignored, but TypeScript refuses it.
- **A trace has one form, JSON, so a replay from memory gets what a replay from storage gets.** The recorder copied values with `structuredClone`, which kept a `Date`, a `Map` and class data in memory, while a sink stores JSON, which keeps none of them. So a test that replayed a recording from memory passed where the same trace read back from storage made the flow throw, and a value JSON cannot encode, such as a `BigInt` or an HTTP client's request and response that point at each other, recorded fine and then made the sink throw, losing the whole trace. Every recorded value is now copied through JSON: a `Date` replays as a string and a `Map` as `{}` from memory too, a reference back to an enclosing object is cut, and a value JSON cannot encode is left out and marked `unrecorded: 'copy'`, so a sink can always write the trace. A value with a getter that throws is now left out whole, since the copy reads it before `redact` runs, where a `redact` could once drop the getter and keep the rest. A trace built by hand that holds a value JSON cannot encode stops the replay with a `ReplayError` naming the entry, rather than a bare `TypeError`.
- **A hook configuration is checked.** `configureEffect` and a per-call `callConfig` ignored a key they do not read, so a misspelt `onstep` switched its hook off without a word, and accepted a hook that is not a function, so `onStep: 42` turned every Command into an I/O fault that `Retry` retried and reported as exhausted, without the Command ever running. A key other than `onStep`, `onRun` and `onBeforeCommand` (and `inherit` in a `callConfig`), a hook that is not a function, and a configuration that is not an object now throw a `TypeError`: from `configureEffect` before anything is installed, and from `runEffect` before the run. Only `undefined` leaves a configuration or a hook out: `null`, `false`, `0` and `''`, which `configureEffect` skipped, now throw as well, as the types already refused them. A `retry` key, which had a message of its own pointing to `Retry(effect, options)`, is now refused with the message any other key gets.
- **An option value a function cannot use throws, and `Retry` and `Parallel` check theirs where they are built.** An option's name was checked and its value was not, except `Retry`'s, which threw a `TypeError` only when the `Retry` ran, after the Commands ahead of it. So `Parallel(batch, { settled: 'false' })` ran the batch settled, `recorder({ maxEntries: null })` kept no entries, `stack: 'no'` recorded stacks, `Retry(effect, { onExhausted: fetchCachedPrice(sku) })`, the Effect rather than a function returning it, ran with no fallback, and `replayEffect`'s `hooks: 'false'` was refused as `callConfig.inherit`. `Retry`'s `attempts`, `delay`, `backoff` and `onExhausted`, and `Parallel`'s `limit` and `settled`, now throw an `EffectTypeError` where the node is built, which keeps a frozen copy of them, so a later change to the caller's options object no longer reaches the node, and assigning to a node's `options` throws in strict mode, which TypeScript now refuses as well, since `RetryState` and `ParallelState` declare their `options` read-only; `recorder`, `recordEffect`, `replayEffect` and `timeTravel` throw a `TypeError` naming the option. A test that expected a `TypeError` from `runEffect` for a bad `attempts`, `delay`, `backoff` or `limit` now gets an `EffectTypeError` from the constructor. `maxEntries` takes a positive integer or `Infinity`, so `0` and a numeric string are refused too. An option set to `undefined` still keeps its default.
- **TypeScript checks a run's context against the one the flow reads.** `runEffect`, `recordEffect`, `replayEffect` and `timeTravel` inferred the context's type from the context they were given as well as from the flow, so a variable typed with fewer fields than the flow reads, such as a shell's `const ctx: { tenant: string }` for a flow that also reads `requestId`, compiled, and `Ask` got `undefined` for the rest. The type now comes from the flow alone, so such a call fails to compile and names the missing field, as a literal already did. `replayEffect` given a `Resolver` now requires a context when the flow reads one, as `runEffect` does, since a `Resolver` holds none; a replay from a trace still defaults to the trace's.
- **A replay of a flow that changed shape around a `Retry` or `Parallel` stops at a `TimeParadox`.** A step added in front of a recorded `Retry` or `Parallel`, a step removed in front of one, and a Command newly wrapped in `Retry` all asked for a path the trace never had, so the replay ended in a `ReplayError` for a missing step, and `onMissing: 'execute'` ran the reshaped steps for real. Such a replay now ends in a `TimeParadox` at the position where the trace recorded another kind of node, with `expected` and `actual` naming each side, and runs nothing live. A step past the end of the recording is still a missing step. A `Parallel` that gained or lost a branch was not caught either: a step moved into a new branch asked for paths the trace never had, so it was a missing step that `onMissing: 'execute'` ran live before the step after the `Parallel` showed the change, and a branch removed from the end replayed as a `Success` with its steps unreached. A `Parallel`'s decision now records how many branches it had, as `branches`, which `onStep` hooks see in what `op` returns, and a replay of a `Parallel` with a different count ends in a `TimeParadox` before any of its branches run. A decision recorded without a count, as in a trace from 0.17.0, is not checked.

### Fixed

- **Recording no longer changes a run through a value it cannot clone.** A value `structuredClone` refuses, such as an instance of a class with an arrow-function field, was kept as it was rather than copied, so `redact` was handed the object the run held, and one that deleted a field in place, as `delete value.password` does, changed what the run's `next` received. The trace held that live object too, so a later change to it rewrote what the trace said the step returned, and a replay from memory handed the flow the same object. Such a value is now copied as plain data, as every recorded value is (see the entry on a trace's one form, under Changed), so a context holding a logger replays without the logger's methods.
- **A `Resolver` that throws, or answers with anything but an outcome or `undefined`, rejects the replay.** Either counted as the Command failing: a `Resolver` that answered `null` for a step it had no record of made a `Retry` ask again for attempts production never made and then run its fallback, so the replay reported a `Success` production never had, and one that answered `{}` replayed the Command as returning `undefined`. The replay now rejects with what the `Resolver` threw, or with a `TypeError` naming the step and the answer, as it does for a throw from `onResolved`. A `Resolver` that answered a `Parallel`'s step with `null` replayed it by timing and is refused too; `undefined` still means no record.
- **A value the recorder cannot record is left out of the trace and marked, and a replay stops there.** A value `redact` threw on was stored as `'[redaction failed]'`, and a replay handed that string to the flow as what production saw, so a `redact` that read a field of a lookup that found nothing replayed the lookup as one that found something, with no error. A value the recorder could not copy, such as a thrown error whose `cause` getter throws, lost its whole entry: the trace lacked a step production ran, `dropped` stayed 0, and a replay under `onMissing: 'execute'` ran the step again for real. Such a step's entry now holds no `result` or `error` and is marked with why, `unrecorded: 'redact'` or `unrecorded: 'copy'`, and a replay stops at it with a `ReplayError` naming the cause, even under `onMissing: 'execute'`. An `initialInput` or `context` the recorder cannot record is left out, and the trace's new `unrecorded` field says why, as in `{ context: 'copy' }`; `timeTravel` refuses a trace without its input, and `replayEffect` one without its context unless `options.context` is passed. The run still keeps its own outcome. A trace recorded before this change still holds the string.
- **An input or context the recorder cannot copy no longer decides the run.** `toTrace` threw on a getter that throws when read, such as a lazy client's, although a part that cannot be copied is documented as kept as it is, so `recordEffect` rejected before running the flow, and the reference recording wiring vetoed the run's first Command and failed the run. `toTrace` now never throws: an input or context it cannot copy, such as one holding that getter, is left out and marked `unrecorded`, so `recordEffect` runs the flow and the wiring lets the run go on and warns through `onWarning`.
- **An error `redact` rebuilt replays as an `Error`.** A `redact` that returned a fresh object for a thrown error, such as `{ name: value.name, message: value.message }`, dropped the mark that told a replay the value was an `Error`, so production handed the flow an `Error` and the replay a plain object, with nothing to say so. The recorder now keeps any object `redact` returns for a thrown `Error` marked as one, and drops the fields it left `undefined`, as JSON does, so a replay from memory matches one from storage. A value that is not an object, such as `'[redacted]'`, is stored and replayed as it is.
- **An option or hook set to `undefined` compiles under `exactOptionalPropertyTypes`.** Such an option keeps its default, as the README says, but with that compiler flag on the declarations refused it, so `Retry(command, { attempts: config.attempts })`, with `attempts` read from configuration as `number | undefined`, failed to compile, and so did a TypeScript project that copied the recording example, which passes `redact` and `stack` on as it gets them. The options of `Retry`, `Parallel`, `recorder`, `recordEffect`, `replayEffect` and `timeTravel`, the hooks given to `configureEffect` or a `callConfig`, `inherit`, and the `flowName` of a context or of `toTrace` now take `undefined`. The telemetry example no longer sets a span status `message` to `undefined`, which OpenTelemetry's types refuse under the same flag.
- **An options argument that is not an object is refused.** Only the options inside were checked, so `recorder(42)`, `recordEffect(flow, input, 42)` and `replayEffect(effect, trace, 42)` ran with every default, which for a recorder means no `redact`, and a `null` made `recorder`, `recordEffect`, `replayEffect` and `timeTravel` throw a bare `TypeError` reading their first option. Options that are not an object now throw a `TypeError` naming the function and what it got, and `null` counts as no options, as it already did for `Retry` and `Parallel`.
- **`recordEffect` records a run whose context is `null`, and a replay hands `Ask` that `null`.** `runEffect` runs a flow with a `null` context, but `recordEffect` read the context's `flowName` and threw a `TypeError` before running the flow, and `replayEffect` replaced a recorded `null` context with `{}`, so `Ask` got a context production never had. A recorded `null` now replays as `null`. A trace that holds no context still replays against `{}`, and a context passed in `options` still wins.
- **`replayEffect` and `timeTravel` reject a malformed trace with a `ReplayError` that names what is wrong.** `timeTravel` read the trace's own fields before `replayEffect` checked its shape, so an object with no `trace` array, a bare array of entries, or `null` failed with a bare `TypeError` from inside `timeTravel`, and neither checked the entries: a `null` entry threw a bare `TypeError`, and an entry such as `42` replayed as a `TimeParadox` saying the trace recorded `undefined`. Both now reject with a `ReplayError` that names what they got, or the entry that is not an object with a string `command`. For an array of entries, `timeTravel` says to pass the whole trace, since the flow is rebuilt from its `initialInput`, or to replay the entries with `replayEffect`.
- **`recordEffect` and `timeTravel` name a flow that is not a function.** Each called what it was given, so a number failed with "flowFn is not a function", naming a parameter the caller never wrote, and a flow already called with its input did the same. Both now throw a `TypeError` that names what they got, as in `got an Effect of type 'Command'`.
- **A `callConfig.inherit` that is not a boolean is named in the error.** The message printed the value with `JSON.stringify`, so a function or a symbol showed as `undefined`, and a `BigInt` made it throw `Do not know how to serialize a BigInt` in place of the intended message. It now names the value as the other option errors do, as in `got the string "false"`.

## [0.17.0] - 2026-10-06

### Changed

- **Inside a `Parallel`, a Command's function gets the `AbortSignal` only if it takes a parameter.** Every function was handed the signal, so one passed by name whose first parameter has a default value read the signal in its place: `Command(nanoid)` returned an empty ID inside a `Parallel` and a full one outside, and a helper with a default page size got the signal as its page size. The signal now goes only to a function that declares a parameter, counted as `Function.length` counts them, which leaves out parameters with default values, so such a function keeps its default everywhere. A function that reads the signal through a parameter with a default value or through `...args`, or that a wrapper hides behind a `length` of 0, is no longer given it, and runs to completion when its branch is cancelled, as a function that ignores the signal does; write it as `(signal) => ...`. A plain first parameter that a function treats as optional still takes the signal, as before.
- **An `options` argument refuses a name it does not read.** `Retry`, `Parallel`, `recorder`, `recordEffect`, `replayEffect` and `timeTravel` ignored any other name, so a misspelt or borrowed one ran with the default and nothing said so: `Parallel(batch, { concurrency: 4 })`, the name p-limit uses, ran with no limit, `{ settle: true }` ran fail-fast so one bad record cancelled the batch, and `{ attemps: 5 }` got 3 attempts. Such a name now throws, naming it and the options the function reads; `Retry` and `Parallel` throw an `EffectTypeError` as the flow is built, the others a `TypeError`. TypeScript already refused most of them in an object literal written in the call. An option set to `undefined` is still accepted.
- **The message for a step a trace lacks says what `onMissing: 'execute'` would run.** It advised `'execute'` where the Commands only read, so a replay that met a newly added lookup could run it that way, and every step after it, which had moved to a new path, ran live too. The message now says so, and advises `'execute'` only where every Command the flow can still reach goes to a test double or only reads.

### Fixed

- **An `onStep` hook that calls `op()` without awaiting it can no longer replace a Command's result with `undefined`.** A hook that returned `undefined` in place of the Command's value made the run reject, but the check ran as soon as the hook returned, while a Command that took any time was still running, so a found user still reached `next` as `undefined` and the flow took the branch for a missing one. The interpreter now waits for a Command the hook left running before it judges the step: the run rejects if the Command returned a value, a throw from it is an I/O fault, as it is for a hook that awaited `op`, and nothing is left running unobserved.
- **`timeTravel` warns about unreached steps after a flow's own error named like a replay error.** It recognized its own replay errors by name, so a flow that ended on an error of its own named `ReplayError` or `TimeParadox` lost the warning about recorded steps it never reached. It now recognizes only the errors the library raises.

## [0.16.0] - 2026-10-01

### Added

- **`commandName` gives a Command's name as a trace records it:** `meta.name`, else the function's name, else `'anonymous'`. A test that walks a flow checks each step with it. Reading `step.cmd.name`, as the README's tests did, could not check a Command named through `meta.name` whose function is an inline arrow, since such a function has no name. Anything but a Command throws an `EffectTypeError`.
- **`timeTravel` warns about anonymous steps.** A trace whose steps include any named `'anonymous'`, usually inline arrow Commands, gets a warning in the narration, since a replay tells steps apart by name and two such steps that trade places after a refactor replay without complaint.
- **`recordEffect`'s trace keeps the input and context types.** `TraceLog` takes the input and context as type parameters, and `recordEffect` and `recorder().toTrace` fill them in, so `replayEffect(flow(trace.initialInput), trace)` needs no cast straight after recording. A trace read back from storage is typed as before.
- **`EffectValue`, `EffectError` and `EffectContext` read the value, error and context of an Effect**, as in `EffectError<ReturnType<typeof checkoutFlow>>`. `Parallel`'s declaration is built on them, alongside `ParallelBranches`, `ParallelValues` and `ParallelContext`.

### Changed

- **`replayEffect` refuses `onMissing: 'execute'` on a trace that dropped entries.** A trace whose `dropped` is above 0 now rejects with a `ReplayError` before anything runs; replay it without the option to stop at the first step it lacks, or record the flow with a higher `maxEntries`. The message for a missing step now says whether the cap may have dropped it, and `'execute'` is documented for Commands that reach test doubles or only read.
- **An error union survives a pipeline without return annotations.** A step that cannot return a `Failure`, such as a Command with the default `next`, a Command whose `next` only succeeds, or a pure step that only returns `Success`, declared its error as `unknown`, which absorbed every other step's. So the Quick Start written in TypeScript typed `result.error` as `unknown`, and so did every pipeline that retried a Command in the recommended shape. Such a step now declares `never`, and the union holds the `Failure`s the steps can return: `Retry(Command(fn))` declares `RetryExhaustedError` alone, and a `Retry` whose fallback cannot fail declares nothing of its own. A `Command` call that gives some type arguments, such as `Command<User | null>(fetchJson, next)`, keeps the types it had, since TypeScript infers none of the others in such a call. A `Command` without a `next` takes only its result's type as a type argument. `Ask` and `Retry` given only some type arguments, as in `Ask<Product>(...)`, now refuse a step that can fail; give every type argument or none. A variable that holds the results of two different flows, which both used to type as `FailureState<unknown>`, may need a wider annotation. A Command whose function throws still ends the run with a `Failure` the union does not name, so where a flow's declared error is now only strings, or nothing, `result.error instanceof Error` stops compiling: copy the error into a variable typed `unknown` first, as in `const error: unknown = result.error`.
- **A `Parallel` declares its branches' errors.** Its branches were typed with one shared error that nothing inferred, so every `Parallel` declared `unknown`, and so did every pipeline holding one, including every loop written as the README writes it. A `Parallel` now declares each branch's error together with what `next` can return, and each outcome a settled `Parallel` hands `next` carries its own branch's error. A settled `Parallel` declares only `next`'s error, since a branch's failure reaches `next` as an outcome rather than escaping. `ParallelOutcomes` takes the branches instead of the values and one error, so `ParallelOutcomes<[User, Order], MyError>` is now written `ParallelOutcomes<[Effect<User, MyError>, Effect<Order, MyError>]>`, and `ParallelState` takes a sixth, optional parameter for the branches' error. `Parallel`'s type parameter is now the branches rather than their values, so an explicit `Parallel<[number]>(...)` stops compiling; leave it to be inferred.
- **The type declarations need TypeScript 5.1 or later.** The new `Parallel` declaration relies on 5.1, the first version that treats a mapped type over the branches as an array. TypeScript 5.1 is now checked on every change.
- **`Failure` keeps the literal type of its error.** Its type parameter is `const`, so `Failure('invalid_email')` is typed `'invalid_email'` rather than `string`, and an inferred error union stays exact with no `as const`. An object error is typed as readonly with literal properties, which is still assignable to a mutable object type, and an array error as a readonly tuple, which a mutable array type does not accept. A value typed `string` stays `string`.
- **A `next` that can only fail no longer widens a step's value.** `Command` with an explicit `next` declared its function's result as its value when `next` could only fail, and `Ask`, `Parallel` and `effectPipe` declared `unknown`, so a step that either succeeds or compensates and then fails, as in `ok ? Success(order) : Command(refund, () => Failure('declined'))`, did not compile in a pipeline, and a compensation written as a sub-pipeline failed the same way. Such a `next` now declares `never`, which adds nothing to the step's value.
- **`Parallel` refuses a third argument after its options.** Nothing reads a third argument once the options come second, so `Parallel(effects, { limit: 1 }, next)` ran without its `next` and handed the branch values on as they were, which only TypeScript refused. It now throws an `EffectTypeError` that gives the order, and so does a second options object passed there. `undefined` or `null` in that place still counts as absent.
- **An error for a `next` that returned something other than an Effect names whose `next` it was.** It said only that the flow or a continuation had returned it, so finding the culprit meant reading every `next`. It now reads, for example, `The next of Command 'cmdChargeCard' returned the number 2`, naming a Command by its name and an `Ask` or `Parallel` by its type.
- **Node 22 or later.** `engines` says `>=22`, where it said `>=18`: Node 18 and 20 have reached their end of life, and the tests run on 22, 24 and 26. Nothing in the library needs a newer Node, so code on an older one keeps running, but it is no longer tested there.

### Fixed

- **A `Parallel` requires the context its branches read.** The same shared type made its context `unknown`, so `runEffect` accepted a flow with no context, or the wrong one, whenever only a `Parallel`'s branches read it, and `Ask` then got an empty object: a query filtered on `ctx.tenant` received `undefined`. A `Parallel` now needs every context its branches and its `next` read, as a pipeline needs its steps', whether the branches are listed, built with `map`, settled, or inside a pipeline.
- **A function that returns `Failure`s of different shapes compiles without an annotation.** A pipeline step, a `next` given to `Command`, `Ask` or `Parallel`, or an `onExhausted` fallback that could fail with, say, `Failure('cart_empty')` and `Failure({ code: 'invalid_quantity', sku })` did not compile unless its return type was written out. Such a function is now typed from its whole return, so its errors join into a union, each kept as written, and its values join the same way. Explicit type arguments type a call as before. A step that returns something other than an Effect is now reported as not assignable to `AnyEffect`, the type every step returns.
- **A stored trace imported as a JSON module type-checks.** `TraceEntry.threw` was declared `true`, and a JSON import widens `true` to `boolean`, so `replayEffect(flow(incident.initialInput), incident)` with `incident` imported from a trace file was refused whenever the trace held a failed step, which is how the README turns an incident into a regression test. It is declared `boolean` now; the recorder still writes only `true`.
- **A typed context accepts `flowName`.** `runEffect`, `recordEffect`, `replayEffect` and `timeTravel` refused `{ tenant, flowName }` for a flow whose context type does not declare `flowName`, though that key is how a run is named in traces and spans, so the README's `recordEffect` example did not compile against a typed flow. The context they take is now `RunContext`, the flow's context with an optional `flowName`.
- **A test walking a flow through a `Retry` can hand its `next` what the retried Command returned.** A `Retry` that starts a pipeline typed its `next` as taking the pipeline's final value, although it receives the retried Command's, so such a walk did not compile without a cast. `RetryState` takes a fourth, optional parameter for the value `next` receives, which defaults to the first.

## [0.15.0] - 2026-09-27

### Added

- **`timeTravel` and the reference recording wiring warn about a trace with no input.** A recorder installed as a hook reads the input off the flow, where only `effectPipe` puts it, so a flow whose outermost node is a bare `Command`, `Ask`, `Retry` or `Parallel` recorded none, and `timeTravel` rebuilt it from `undefined` without saying so. `timeTravel` now logs a warning when a trace holds no `initialInput`, and `recordingHooks` reports the first kept trace of such a flow through a new `onWarning` option, once per flow, which defaults to `console.warn`.

### Changed

- **The building blocks check their arguments when the flow is built.** `Command`, `Ask`, `Retry`, `Parallel` and `effectPipe` throw an `EffectTypeError` naming the mistake for an argument they cannot use, before any of the flow's I/O runs. `Command(db.findUser(email))` made the query while the flow was being built and then counted as an I/O fault, so a `Retry` around it ran it again and a replay repeated it; `Command(fn, { name })` ran the function, charging the card, before the run rejected with `effect.next is not a function`; and an `effectPipe` step that was `undefined` failed only when the flow reached it. A flow that passed such an argument now throws where it is built. A `null` next counts as omitted in `Command`, as it does in `Parallel`.
- **An `onStep` hook that calls `op` and returns nothing makes the run reject.** A hook that awaited `op()` and forgot to return its result handed the flow `undefined` in place of the Command's value, so a metrics hook written that way turned an email that was taken into one that was free and saved a duplicate account, while a recorder installed inside it kept the real answer and the trace contradicted production. The run now rejects with a `TypeError` naming the Command when a hook returns `undefined` after the Command's function returned a value. A hook that returns a copy of the result, one that never calls `op`, as replay does, and one wrapping a Command that itself returned `undefined` are unaffected.
- **`Retry` treats an option set to `undefined` as unset, and refuses a wait it cannot keep.** An undefined option overrode its default, so `attempts: config.attempts` with the key absent threw, and `backoff: undefined` made every wait after the first `NaN` milliseconds, which is no wait: a flapping dependency was called back to back. An undefined option now keeps its default, and a `delay` or `backoff` that is not a finite number of 0 or more throws a `TypeError` when the `Retry` runs, as `attempts` already did. A `Retry` given `delay: -1`, `NaN`, or a string such as `'250'` now throws instead of waiting no time.
- **A replay that refuses to run an unrecorded step no longer recommends `onMissing: 'execute'` without a warning.** The message said to pass it, but a step with no entry may be one production never ran: a Command that an `onBeforeCommand` hook vetoed leaves no entry, so following that advice while replaying a rate-limited run performed the I/O the limiter had refused and replayed as `Success`. The message now says so, and names the option for a trace that was cut short, as by `maxEntries`.

### Fixed

- **A Command whose error's `cause` chain loops back is recorded.** Serializing the error followed the cause forever, and the stack overflow was dropped with the recorder's other failures, so the step vanished from the trace, `dropped` still said 0, and the replay reported a missing entry instead of the failure. A chain that comes back to an error it passed through is now cut there, and the step is recorded like any other.
- **An error whose `name` or `cause` was assigned replays as the same error.** `e.name = 'TimeoutError'` and `Object.assign(error, { name })` make `name` an own enumerable property, and revival always made it non-enumerable, so the README's check `assert.deepEqual(replayed, result)` failed on a plain `Error`. `e.cause = inner`, the idiom from before the `cause` option, lost the cause entirely: it was copied as the raw `Error`, which JSON stores as `{}`. Both now come back as the Command threw them.
- **`Parallel` keeps its options when `next` is passed as `undefined` or `null`.** The options were read from the second argument whenever it was not a function, so a call that forwarded an absent `next`, as in `Parallel(branches, config.summarize, { limit: 5, settled: true })`, lost them silently: every branch started at once, and one failing branch cancelled the rest of the batch instead of reaching `next` as an outcome. A skipped `next` now leaves the options third, where the documented signature `Parallel(effects, next?, options?)` puts them.

## [0.14.0] - 2026-09-24

### Added

- **`Parallel` takes options: `limit` and `settled`.** `Parallel(effects, { limit: 5 })` keeps at most five branches in flight, for a dependency that rate limits; results and recorded paths stay in array order, so a limit changes pacing and nothing else. `Parallel(effects, { settled: true })` runs every branch to completion and hands `next` one outcome per branch, `Success` or `Failure`, in array order, so a batch survives one bad record instead of being cancelled mid-flow by it. An `EffectTypeError` still escapes a settled `Parallel`, because a malformed flow is a bug rather than a branch outcome. The second argument is `next` or the options, whichever it looks like, so existing calls are untouched and neither form needs a placeholder.
- **`effectPipe` is typed for up to 20 steps.** It was 8, and a ninth step was a compile error. A pipeline is itself a step, so a longer one still nests: `effectPipe(effectPipe(s1, s2), effectPipe(s3, s4))`.

### Changed

- **`Retry` reacts to an I/O fault, not to an abort.** A `Failure` a step returned now propagates immediately, unretried and unwrapped, and `onExhausted` never sees it; only a Command whose function threw is retried. Previously both were retried, so a guard returning `Failure('email already in use')` cost four database round trips for an answer that could not change and arrived wrapped in `{ retryExhausted, lastError, attempts }`, and `onExhausted` could answer a deliberate abort and report `Success`. The rule this settles: you can recover from an error your I/O produced, and you cannot catch an abort. A value thrown by a Command's function is an I/O fault by definition, which is what the README already asked for when it said a domain outcome is returned rather than thrown.
- **A throw from a Command's `next` or a pure step rejects the run.** It used to become a `Failure`, and inside a `Retry` it was treated as an I/O fault, so a `TypeError` in pure code after a Command that had succeeded ran that Command again. It is now a bug in the flow, as a throw from any other continuation already was, and `runEffect` rejects with the error as thrown. A test or caller that expected a `Failure` for such a throw sees a rejection instead.
- **`onStep` also wraps each `Parallel`.** A `Parallel` is now one step, with `name` and `type` both `'Parallel'`, whose `op` runs the branches and returns which branch, if any, cancelled the others, even when a branch threw: the run rejects with the throw once the hook has returned. A hook must call `op` for it; one that returns without calling it makes the run reject with a `TypeError`. Telemetry gets a span per `Parallel` with its branches' Command spans inside it, and a trace gains one entry per `Parallel`, `{ command: 'Parallel', path, result }`, which `redact` is not asked about.
- **An `onStep` hook that throws after its Command succeeded rejects the run.** It used to count as the Command failing, so inside a `Retry` a telemetry hook whose exporter failed once a charge had gone through ran the charge again on every attempt. The Command's work is done at that point, so the throw is now a bug in the hook and `runEffect` rejects with it, as it does for a throw from `next`. A hook that throws without calling `op` still counts as the Command failing, which is how replay reports a recorded error.
- **`Retry`'s `attempts` must be a positive integer.** `0` now throws a `TypeError` naming the alternatives rather than meaning run once, because a `Retry` that does not retry is not a `Retry`. It was also the one spelling that turned `onExhausted` into a plain catch at no cost. To handle an outcome without retrying, branch on it as data in the Command's `next`, or isolate a failing branch with `Parallel`'s `settled`.
- **A throwing `onBeforeCommand` is an abort.** The run still returns a `Failure` carrying the thrown error, but `Retry` no longer retries it and `onExhausted` never sees it, which is what the documented "throw to abort" meant.
- **The type declarations check a flow's context across the whole pipeline, and require it where it is read.** Each `effectPipe` step now has its own context type and the pipeline's is all of them together, so a step that reads no context no longer erases a later step's: a pipeline that validated its input before looking up a tenant accepted any context, including a wrong one. `runEffect` and `recordEffect` require a context when the flow reads one, where the runtime would have handed `Ask` an empty object. Code that passed no context, or the wrong one, to such a flow stops compiling.
- **A `settled` known only as a `boolean` matches no `Parallel` overload.** A shared options object widens `settled: true` to `boolean`, and so does a caller's `ParallelOptions`; either matched the overload that types `next` as the values, so a batch compiled while it read outcome objects as values. Write `settled: true` inline or add `as const`. An options variable typed `ParallelOptions` for its `limit` alone stops compiling too; type it `{ limit: number }` instead.
- **Hook types match what the runtime passes.** `onStep`'s `path`, `onRun`'s `flowName`, and a replay step's `path` are declared as present, since the runtime always passes them, so a wrapper that calls another `onStep` without passing `path` on stops compiling, where it used to record a trace that could not replay a `Parallel`. `onBeforeCommand` may be a plain function, since a guard that throws to abort needs no `async`. `recordEffect` checks its input against the flow's.
- **`op` always returns a promise.** A hook's `op()` handed back a synchronous Command's value as it was, although the declared type and the README's "must `await op()`" both say it returns a promise, so a hook written as `op().then(...)` compiled and then rejected every run with a synchronous Command. A hook that called `op()` without awaiting it and used the value directly now gets a promise.

### Fixed

- **A step that threw `undefined` replays as a throw after its trace has been through JSON.** A trace entry said a step threw by having an `error` key, and `JSON.stringify` drops a key whose value is `undefined`, so a Command that rejected with no reason, as `reject()` does, or whose error `redact` replaced with `undefined`, came back from storage as a step that returned `undefined`. The replay reported `Success` for a run that failed, a `Retry` that ran out of attempts replayed as succeeding at once, and under `onMissing: 'execute'` the replay ran the next Command live. Entries for a step that threw now carry `threw: true`. An entry with an `error` and no `threw`, as earlier traces have, still replays as a throw.
- **Recording no longer changes the run when `redact` edits a value in place.** `redact` was handed the live value: a Command's result before its `next` received it, a thrown error before the caller did, and the input and context the flow's Commands read. A redact written as `delete value.password` therefore saved users without a password and failed every correct login, but only while recording was installed. `redact` now receives a copy. A value that cannot be copied whole, such as a context holding a logger, is copied around the parts that cannot be copied, which are kept as they are, where the whole value used to be kept by reference; so a Command that writes to such a context no longer rewrites the trace either.
- **A trace records the input and context the run received.** `recordEffect` and the reference recording wiring copied the flow's input and the context only when the trace was packaged, after the run, so a Command that wrote to either rewrote what the trace said production received. An ORM save that assigns the new id to the object it is handed, as TypeORM and Mongoose do, recorded the input with that id, and the unchanged flow replayed down another branch as a `TimeParadox`; a Command that wrote to the context made the replay take another branch with no warning at all. Both are now redacted and copied as the run starts. `recorder().toTrace` copies what it is given when it is called, so a recorder you wire yourself should call it before the run too.
- **A replay from a trace uses the context the trace recorded.** `replayEffect` used an empty context unless it was handed one, although the trace carries the context production ran with and `timeTravel` already used it. A caller who passed only the flow and the trace, as the README's replays do, replayed an `Ask` check the other way: an approval that succeeded in production replayed as `Failure('forbidden')`, with no `TimeParadox` to flag it. A `context` passed in still wins, and a `Resolver`, which has no recorded context, still defaults to `{}`.
- **A replay that cannot answer a step no longer reports `Success`.** A `ReplayError` or `TimeParadox` became a domain `Failure` while the flow was still running, so `Retry`'s `onExhausted` caught it and a settled `Parallel` folded it into its outcomes. A truncated trace, which is what a recorder with `maxEntries` produces, then replayed as a `Success` whose branches each carried the replay error as though production had returned it, and a `Retry` reported a fallback that never ran. Both now reach `replayEffect`'s boundary and come back as the `Failure` it has always returned. An `EffectTypeError` still propagates, since a malformed flow is a bug in the flow rather than a problem with the trace.
- **A cancelled `Parallel` replays with the failure production returned.** Which branch fails first and cancels the others depends on timing, and it was not recorded, so a replay reached its own decision: a checkout whose charge was declined replayed as the `AbortError` of the stock reservation it had cancelled, and a branch production stopped between two steps could ask for a step that was never recorded and fail the replay. The decision is now recorded, and a replay reproduces it: the recorded branch's failure is the result, and every other branch stops where its recording stops. That includes a `Parallel` cancelled by a branch whose own code threw, so the trace of a run that crashed inside one replays the same throw. If that branch no longer fails, or the `Parallel` no longer has it, the replay raises a `TimeParadox` naming it. A trace recorded before this replays as it did.
- **An `async` step no longer crashes the process.** An `async` step or `next` returns a Promise, which is reported as an `EffectTypeError`. When the step also threw, its Promise rejected with nothing attached, so Node exited on an unhandled rejection after the caller had already caught the `EffectTypeError`. The rejection is now handled, and the message names the Promise and says to do the awaited work in a Command, where it used to call it a plain object and ask for `Success(value)`, which the step already returned.
- **A cancelled branch no longer starts a Command after a slow `onBeforeCommand`.** A `Parallel` branch was checked for cancellation before a Command's interceptor ran and not after, so an interceptor that waits, such as a rate limiter, let the Command start after a sibling had already failed. It is checked again once the interceptor returns.
- **A `Parallel` branch that throws cancels its siblings and waits for them.** An error thrown inside a branch, such as an `EffectTypeError`, used to reject the run at once and leave the other branches running with nothing observing them; under `limit` it also stopped that worker. The branch now cancels the others the way a failing branch does, every branch settles, and then the first thrown error by array order is rethrown.
- **A cancelled branch no longer waits out its retry backoff.** A Command that honours its `AbortSignal` rejects the moment a sibling fails, and the `Retry` around it then started its backoff on a signal that had already fired, whose abort listener never ran, so the `Parallel` reported its failure only once the full delay had passed. The backoff now ends at once when the branch is already cancelled.
- **An `onResolved` that throws stops the replay instead of changing its outcome.** A throw from `replayEffect`'s `onResolved` counted as the replayed Command failing, so a `Retry` asked for an attempt production never made and the replay reported a retry exhaustion. The replay now stops, and `replayEffect` rejects with the observer's error. `timeTravel`'s narration printed each step with `JSON.stringify`, which throws on a `BigInt` or a circular result, and it hit the same path; it now falls back to plain text for such a value, and the replay's outcome is the one production had.
- **A replay no longer changes the trace it replays.** Recorded results were handed to the flow as the trace's own objects, so a step that mutated its result rewrote the recording, and replaying the same trace twice could give two different answers; a caller mutating a replayed `Failure`'s error did the same. Each replay now receives a copy.
- **`RetryExhaustedError`'s `lastError` is typed `unknown`.** `Retry` declared it as the wrapped steps' error type, which it can never hold now that a `Failure` a step returns is not retried: `lastError` is always what a Command's function threw. So `const e: 'flaky' = result.error.lastError` compiled and held an `Error` at runtime. Narrow `lastError` where you use it. `RetryExhaustedError<T>` still works as an annotation when you know what your function throws.
- **`onMissing: 'execute'` works when replaying from a trace.** A step the trace did not hold raised a `ReplayError` before the option was consulted, so the documented recorded prefix with a live tail only worked with a `Resolver`. A missing step now runs live under `'execute'`. Under the default `'throw'` the error still names the missing path and now also names the option. A step recorded under another name is still a `TimeParadox`, and a step production never ran because its `Parallel` branch was cancelled is still not run.
- **An `AggregateError`'s `errors` survives a trace.** It is non-enumerable, like `message`, so a recorded error kept the name and an often empty message and lost the list that says what failed: a refused connection to `localhost` recorded as `AggregateError` with no addresses. Each entry is now serialized and revived like `cause`, and the revived error carries them as a non-enumerable `errors`, as a native one does. An enumerable `errors`, such as a validation error's, is copied as before.
- **A settled `Parallel` outcome returned from `next` is an abort.** Returning one of the `Failure`s a settled `Parallel` hands `next`, as it is, inside a `Retry` used to be retried when the pipeline was called without an input and passed on when it was called with one, because whether a `Failure` was an I/O fault rode on the object as a hidden mark that composition sometimes dropped. The interpreter now keeps that distinction to itself, so every `Failure` your code holds is plain data and any `Failure` a step returns is an abort.

### Removed

- **Global `retry` defaults.** `configureEffect({ retry })` and a per-call `runEffect(..., { retry })` both throw a `TypeError` now: retry options are per-use, passed to `Retry(effect, options)`. How often a dependency misbehaves is a property of that dependency rather than of the process, and a shared `const flakyNetwork = { attempts: 3, backoff: 2 }` handed to each `Retry` covers the repeated case explicitly.

## [0.13.0] - 2026-09-22

### Changed

- **`configureEffect` is additive.** Installing hooks no longer switches off hooks someone else installed: each call adds a layer on top of those already there and returns a function that removes that one layer, wherever it sits by then. Layers merge the way several configurations passed to one call always did: `onStep` and `onRun` nest with the earliest layer outermost, `onBeforeCommand` interceptors run in installation order, and `retry` merges with later layers winning. Calling it with no arguments removes every layer, while a call whose arguments are all `undefined` installs and removes nothing. Previously a later call replaced the hooks an earlier one had installed, and the returned function put back whatever had been configured before it.
- **A per-call `callConfig` merges over the hooks already installed** instead of replacing them one at a time, with the call innermost. Passing an `onStep` to `runEffect` used to switch the configured `onStep` off for that run, which is how `recordEffect` inside an application that already had tracing silently produced runs with no spans.
- **Every `Failure` carries the input the flow was called with**, however deep it came from. A `Failure` escaping a `Parallel` branch, a `Retry` fallback, or a sub-pipeline previously carried that subtree's own input or none.
- A Command continuation that returns nothing, at any position in a pipeline, rejects with an `EffectTypeError` naming the missing return, rather than resolving to a `Failure` carrying a bare `TypeError`.
- A `Success` no longer carries `initialInput`, so `assert.deepEqual(result, Success(v))` holds for every flow rather than only those whose last step returned a `Success` directly.

### Added

- **`runEffect`'s third argument takes `inherit`, a boolean.** `true`, the default, is the merge above; `false` leaves the installed hooks out of the run entirely, so anything the call does not set falls back to the library defaults, `retry` included. Anything other than a boolean throws a `TypeError`.
- A GitHub Actions workflow runs the test gate on Node 18 through 24, plus Prettier's format check.

### Fixed

- **`replayEffect` under the default `hooks: false` still applies global `retry` defaults.** Ignoring the installed hooks for a replay dropped `retry` along with them, so a `Retry` that production ran under a configured `attempts` exhausted early on replay and reported a `Failure` production never saw.

## [0.12.0] - 2026-09-04

### Changed

- **`replayEffect` returns `{ result, unreached }`** for a trace and `{ result }` for a `Resolver`, mirroring `recordEffect`'s `{ result, trace }`. `unreached` is the recorded entries the flow never asked for: a flow that stops issuing Commands before its recording ends mismatches nothing, so no `TimeParadox` fires and the replay can end in `Success` with steps left over. Previously the bare outcome was returned.
- **The `strict` replay option is removed.** Every trace since 0.9.0 carries paths, which are order-independent and paradox-detecting, so the option had nothing left to choose. A path-less trace is matched positionally, and a `Parallel` step in one is refused with a `ReplayError`.

### Fixed

- Revived errors define `name` and `cause` as non-enumerable own properties, as a native `Error` keeps them, so `assert.deepEqual(replayed, result)` holds for a `Failure` carrying a plain error.

## [0.11.0] - 2026-09-01

### Added

- **`Retry(effect, { onExhausted })`** runs a fallback Effect when every attempt has failed, instead of returning the structured exhaustion `Failure`. The fallback's success feeds `next` and its failure propagates unwrapped. It executes under the retry's own path prefix so replays reproduce it, a cancelled `Parallel` branch skips it, and `fastRetry` rewrites it. Per-use only: the global `retry` defaults cannot carry one.
- `Parallel`'s `next` is optional, defaulting to `(values) => Success(values)`, matching `Command`.
- README sections **Composing Larger Flows** and **Which Errors Are Data**, documenting sub-pipeline branching, joining results from `Parallel`, local joins, and why there is no catch.

### Fixed

- Serialized errors carry `cause` recursively. It is non-enumerable on `Error`, so traces silently dropped it.
- `Retry`'s declared error type matches what `runEffect` returns: `RetryExhaustedError<E>` without `onExhausted`, the fallback's own error type with it. The declaration previously claimed `E`.

## [0.10.0] - 2026-08-28

### Added

- **`Parallel` cancels its other branches when one fails.** The first branch to fail aborts an `AbortController` scoped to that `Parallel` and linked to any enclosing one. Cancelling is a request rather than a guarantee: a cancelled branch starts no further Commands, and a Command function that accepts the `AbortSignal` it is passed can be cut off in flight. Inside a `Parallel` the function is called as `cmd(signal)`; anywhere else it is called with no argument. `Parallel` still awaits every branch before returning, and the triggering `Failure` is returned rather than a cancellation.

## [0.9.0] - 2026-08-08

### Added

- **Time-travel debugging**: `recorder(options)` returns an `onStep` hook and a trace packager; `recordEffect(flow, input)` runs a flow for real and returns `{ result, trace }`; `replayEffect(effect, traceOrResolver)` replays a flow from a trace or a `Resolver` with no I/O; `timeTravel(flow, trace)` is a narrated replay with timings and divergence warnings. Every recorded step carries a `path`, its position in the flow, and a `durationMs`.
- `Command(cmd, next, meta)`: a non-empty `meta.name` is the Command's identity, then `cmd.name`, then `'anonymous'`, so an inline arrow or a minified function can still be named in a trace.
- `Command`'s `next` is optional, defaulting to `(result) => Success(result)`.
- `configureEffect` accepts several configurations and merges them, and returns a function that puts back whatever was configured before.
- A pipeline step returning something other than an Effect throws an `EffectTypeError` naming the step, instead of failing later with a bare `TypeError`.
- `examples/recording-example.js`, a reference for production recording with one recorder per run in an `AsyncLocalStorage` scope. Both examples are covered by tests.

## [0.8.0] - 2026-05-03

### Added

- **`Parallel(effects, next)`** runs several flows at the same time with the same context. The first `Failure` by array index is returned; otherwise `next` receives the array of unwrapped success values.

## [0.7.0] - 2026-05-02

### Added

- **`Retry(effect, options)`** repeats the flow it wraps on failure with `attempts`, `delay`, and `backoff`, handled natively by `runEffect`. On exhaustion it returns `Failure({ retryExhausted: true, lastError, attempts })`. `configureEffect({ retry })` sets global defaults.
- `runEffect(effect, context, callConfig)`: per-call configuration overriding the global hooks and retry defaults.
- A `Ctx` type parameter flows through every Effect type and `effectPipe`, so `runEffect` checks the supplied context against what `Ask` reads.

### Changed

- `initialInput` is threaded through the pipeline by `chain` rather than attached after the flow is built.

### Fixed

- `onRun` fires once per `runEffect` call rather than once per `Retry` attempt.

## [0.6.0] - 2026-05-01

### Added

- **`Ask(next)`** reads the `context` passed to `runEffect` from any pipeline step, for ambient values such as tenant id or auth info.

## [0.5.0] - 2026-04-27

### Added

- **TypeScript declarations** in `index.d.ts` with full generics: `Success<T>`, `Failure<E>`, `Command`, `effectPipe` overloads, and `runEffect`'s return type. Type-level tests run under `tsd` as part of `npm test`.

## [0.4.0] - 2026-03-31

### Added

- `Command(cmd, next, meta)`: a `meta` object carried on the Command for hooks to read.
- `runEffect(effect, context)`: a context object passed to `onBeforeCommand`.
- `onBeforeCommand` hook, intercepting each Command before it runs.

### Changed

- `configureTelemetry` is renamed `configureEffect`.

## [0.3.0] - 2026-02-21

### Added

- `configureTelemetry({ onStep, onRun })`: hooks wrapping each Command and each run, with an OpenTelemetry example.

## [0.2.0] - 2025-11-29

### Added

- JSDoc type annotations throughout `index.js`.

## [0.1.2] - 2025-11-27

### Changed

- README revisions.

## [0.1.0] - 2025-11-24

### Added

- Initial release: `Success`, `Failure`, `Command`, `effectPipe`, and `runEffect`.

[0.27.0]: https://github.com/aycangulez/pure-effect/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/aycangulez/pure-effect/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/aycangulez/pure-effect/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/aycangulez/pure-effect/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/aycangulez/pure-effect/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/aycangulez/pure-effect/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/aycangulez/pure-effect/compare/v0.20.1...v0.21.0
[0.20.1]: https://github.com/aycangulez/pure-effect/compare/v0.20.0...v0.20.1
[0.20.0]: https://github.com/aycangulez/pure-effect/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/aycangulez/pure-effect/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/aycangulez/pure-effect/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/aycangulez/pure-effect/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/aycangulez/pure-effect/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/aycangulez/pure-effect/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/aycangulez/pure-effect/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/aycangulez/pure-effect/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/aycangulez/pure-effect/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/aycangulez/pure-effect/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/aycangulez/pure-effect/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/aycangulez/pure-effect/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/aycangulez/pure-effect/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/aycangulez/pure-effect/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/aycangulez/pure-effect/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/aycangulez/pure-effect/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/aycangulez/pure-effect/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/aycangulez/pure-effect/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/aycangulez/pure-effect/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/aycangulez/pure-effect/compare/v0.1.0...v0.1.2
[0.1.0]: https://github.com/aycangulez/pure-effect/releases/tag/v0.1.0
