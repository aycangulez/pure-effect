# CLAUDE.md

Guidance for Claude Code working in this repository. `AGENTS.md` is a symlink to this file; edit this file, never the link.

This file holds the rules. `DESIGN.md` holds the reasons: how each part works, what broke before, and the case for every settled decision. Read the matching `DESIGN.md` section before changing how something works.

## Commands

```bash
npm test                                          # run all tests
npx mocha --grep "pattern"                        # one test by name; npx mocha test/replay.js runs one file
npm run format                                    # Prettier over the files package.json's format script lists
npx tsd                                           # type-level gate over test/types.test-d.ts
npx tsc -p jsconfig.json                          # strict tsc, reading index.d.ts as a consumer
npm run test:fuzz                                 # test/fuzz.js over twenty times the seeds; CI runs it
npm run test:ts-minimum                           # compiles the shipped declarations with TypeScript 5.1
npm run generate                                  # rewrites effectPipe's overloads, RULES.md and the generated .d.ts files
npx esbuild index.js --minify --format=esm | gzip -9 | wc -c    # the size the README claims
npx stryker run                                   # mutation testing; report in reports/mutation/
npx stryker run --mutate "index.js:120-180"       # the same, limited to the lines a change touched
```

No build or lint step: plain ES modules, formatted by Prettier (`.prettierrc`). CI (`.github/workflows/ci.yml`) runs `npm test` on Node 22, 24 and 26, Prettier's check, `test:ts-minimum` and `test:fuzz` on pull requests and pushes to `main`; the 5.1 check fetches TypeScript with `npx`, so it needs the network once. **Check `npm test` by its exit code**: a `tsd` failure prints neither "passing" nor "failing". After a structural edit to `index.d.ts`, compare runtime and declared exports rather than trusting the diff. Anything new that must ship goes in `package.json`'s `files`; `npm pack --dry-run` shows what would publish.

Mutation testing stays out of CI; run it after changing `index.js`, `flight-recorder.js`, `testing.js` or their tests. Survivors are not a to-do list: `DESIGN.md`'s Mutation testing names the expected kinds and the two deliberate gaps. Before calling a survivor new, apply the mutant by hand to the old code and the new and run the suite; one that survives both is an old gap.

## Where things go

- A rule goes here and in `CONTRIBUTING.md` (restated for a human, never referring to this file), its reason in `DESIGN.md`; change all three together.
- A design verdict goes in `DESIGN.md`, plus one line under Settled decisions once settled. Nothing about this library lives in an agent's private memory: verdicts, critiques accepted or rejected, and working preferences go here or in `DESIGN.md`.
- This file stays well under 32 KiB: every session loads it, Codex reads only the first 32 KiB of `AGENTS.md`, and a test fails past that. History and explanation go in `DESIGN.md`.
- `index.js` is one file in five `#region` sections (Types, Building flows, Configuration, Running flows, Recording and replay), listed in a contents comment at its top. A new definition goes in the section it serves, usually its caller's; update the contents comment when a section gains or loses something it names. Where two sections share a private protocol, as replay and the interpreter do, the comment at each end names the function at the other.

## House rules

- The size figure lives only in the README's introduction: re-measure after changing `index.js`, reword when it moves. **Never mention the size in a commit message or changelog entry.**
- A commit message is one short line, no body.
- **Never mention a docs change in the changelog**, a new guide or other shipped docs file included. Docs changes stay out of commit messages too, except that a docs-only commit's message says why the docs changed.
- In a changelog release with a breaking change, `Changed` comes before `Added`; otherwise `Added` comes first. Entries go by importance within each section: breaking first (one nothing reports before one a type or runtime error catches; within each, the one more users meet), then what affects the most users or changes what runs do. From 0.20.1 on, an entry is one plain sentence on what changed and at most one on what a user must do, with no bold except a label such as `Breaking:`; a fix's story goes in `DESIGN.md`. Published sections stay as released.
- Prose says Pure Effect; `pure-effect` appears only as code (an import, `npm install`, `package.json`, a URL).
- Markdown prose has no hard line breaks: one line per paragraph or list item. Code blocks and table rows are untouched.
- No jargon in the README, the guides or `REFERENCE.md`. Exported names are fine; everything else gets the plain word: a flow, not an Effect tree; a stop, not an abort, for a returned `Failure`; does the same thing again, not deterministic (`DESIGN.md` lists every pair). `grep -rniE "thunk|combinator|monad|kleisli|effect tree|fan-in|fan-out|short-circuit|cooperative|imperative shell|arity|stamp" README.md REFERENCE.md guides/` prints nothing. A precise term may stay if plain words follow in the same breath, as in `idempotent (safe to run more than once)`, and a term the README coins is defined where it first appears. Precise words are fine everywhere else.
- Docs are for a reader who skims and lands mid-file, in prose that reads smoothly: short sentences, but a fact joins its reason with because, so or but, and a sentence of three ideas is split. A section stands alone: it says where its code comes from and repeats a hazard where it applies, in a sentence or code comment linking to the full rule.
- `README.md` introduces: one example, a short card per building block (what it does, a snippet, one hazard, a link), common workflows, and the hazards that cost money or data. The guides teach; `REFERENCE.md` holds the API and every exact rule, by feature: signature, return value, one line per option, parameter or rule. A rule is stated in full once, in `REFERENCE.md`; a guide section teaches it and links there, and the Rules list, Limitations and a guide's advice summarise and link.
- `RULES.md` holds the thirteen rules, edited there between its `rules:start` and `rules:end` markers; its task index comes from `scripts/rules-file.js`, so change the script and run `npm run generate`.
- The guides (`guides/writing-flows.md`, `testing.md`, `failures.md`, `typescript.md`, `time-travel.md`, `recording.md`, `hooks.md`) are linked from the README's last section. Each follows every README rule; `GUIDES` in `scripts/rules-file.js` lists them for the tests and `RULES.md`.
- The README stays short: a new detail goes in a guide, and a card or workflow changes only when what it says is wrong. Its examples are pipelines, with one `effectGen` card as the alternative; `guides/writing-flows.md` teaches generator flows.
- No paragraph, bullet or table cell in the README, `RULES.md`, the guides or `REFERENCE.md` runs past about 50 words: nest a list, one rule per item, rather than add to the end of a bullet.
- No em dashes anywhere in the repository, JSDoc, comments, test names and assertion messages included. Use a colon, parentheses, a semicolon, a comma or a full stop; a placeholder table cell is `n/a`. Check with `grep -rn "—" --include="*.js" --include="*.ts" --include="*.md" .`.
- An `index.js` comment says what the code does now and why, in a sentence or two, never an incident or a restatement of the line below; history and the case for a choice go in `DESIGN.md`.
- In `index.js`, name a condition used more than once or one that would need a comment; a one-off can be a named `const`, as `pastTheEnd` is. A predicate is a type guard (`@returns {value is T}`) only where a caller needs the narrowing, as the interpreter loop does with `isPending`; `isObject` returns a plain `boolean`.

## Design rules

Pure Effect is a zero-dependency effect system for "Functional Core, Imperative Shell": business logic returns plain data instead of running side effects, so it is tested without mocks and a recorded run replays through the interpreter with no I/O. Everything is in `index.js`, declared in `index.d.ts`. Exports: `Success`, `Failure`, `Command`, `Ask`, `Retry`, `Parallel`, `Undo`, `Final`, `effectPipe`, `effectGen`, `step`, `runEffect`, `configureEffect`, `observer`, `commandName`, `recorder`, `recordEffect`, `replayEffect`, `timeTravel`. `effectPipe` composes steps through the internal `chain`.

### Failures and throws

- Three kinds of failure underpin the design. A `Failure` a step returned is an **abort**: the flow decided, so it is never retried and `onExhausted` never sees it. A throw from a Command's function is an **I/O fault**, which `Retry` retries. An `EffectTypeError`, a replay fault, or a throw from a continuation or pure step is a **harness error**: `runEffect` rejects with it, or, from a step before the first Command, building the flow throws it. An I/O fault is the internal `IoFault` state, returned only by `execute` and its per-node functions, and becomes a plain `Failure` wherever it would reach user code. The loop accepts only the six public types, so a continuation cannot forge a fault. **Keep provenance out of anything user code can hold.** A domain outcome is returned, never thrown.
- In `runCommand` a throw means something different per region, each pinned by the `Where a throw comes from` suite. From `onBeforeCommand`: an abort, a veto. From the step runner: an I/O fault, unless the Command's function had already succeeded; then it is an `onStep` hook bug and rejects the run, as does a hook that called `op` and returned `undefined` for its value. From `next` and the pure steps it reaches, which run in `execute` outside both catches: it rejects the run. Harness errors carry the `harnessError` mark, and both catches rethrow them.
- A malformed flow throws an `EffectTypeError` built by `malformed`, when the flow is built where possible, naming the source and the likely mistake before any I/O runs. Use the shared checks, never a new one: `asEffect`, `describeArgument`, `checkOptions`, `checkTrace`, `checkFlowFn`, `checkConfiguration`. `null` options count as none; only `undefined` leaves a hook out. A new option gets a rule in its function's list, or the function refuses it. `malformed` attaches a handler only to a native `Promise`: never call `then` on another thenable, since a query builder runs its query.

### Composition

- Outside `effectGen`, control structures stay in pipeline functions: no `if` or loop wraps a Command. A decision sits in a function that receives one value; control that spans I/O is a node. `effectGen` is the one API that lets control span a Command, and its body yields only Effects (`DESIGN.md`'s Overview says why).
- A `Failure` carries only its error, untrimmed; no node or outcome carries the flow's input. Only `effectPipe` and `effectGen` record the input, in the private `flowInputs` map keyed on a copy of the returned root; `interpret` hands it to `onRun` as `initialInput`, where hook-based recorders and `recordEffect` read it.
- A Command's identity is `commandName(eff)`: a non-empty string `meta.name`, else `cmd.name`, else `'anonymous'`. Traces, replay matching, spans and tests all use it; never restate the rule. A replay refuses a Command with no name of its own (`ownName`); an explicit `meta.name: 'anonymous'` counts as one.
- Docs and examples thread minimal values between steps, not a growing accumulator object.

### Generator flows

- `effectGen` is an adapter over `chain`; its nodes are ordinary plain data. A mistake with `step` or `effectGen` is an `EffectTypeError`, never a warning.
- `chain`'s `onStop` and `execute`'s `stopAt` share the stop listeners, and `execute`'s `ownRun` reads `restarts`, which `effectGen` fills. `chain` and `copyRoot` keep both on their copies; the comment at each end names the other.
- A step that stops the flow throws `FlowStopped` into the waiting body; only that error coming back out is accepted. A harness error stops no generator.
- Every execution but the first rebuilds a generator flow from its input. A body walked down a second branch is fed its earlier answers and checked against the steps it asked for before; a run an execution owns keeps none (`droppedAnswers`), and `rerun` refuses to go past them.

### Retry and Parallel

- `Retry` merges per-use options over `retries: 3`, `delay: 100`, `backoff: 1`; an option set to `undefined` keeps its default. `Retry` and `Parallel` check options once, when built, and keep a frozen copy.
- A `delay` function returns each wait from the last error and attempt number (`retryWait`); `retryIf` returns from the same two whether to try again (`retriesAfter`), and `false` gives up at once on exhaustion's path, with `retries` counting the retries made. Neither runs in a cancelled branch. `delay` is refused beside `backoff` and never called under `fastRetry`; `retryIf` runs in a replay too, on the error as the trace holds it, and is not asked after the last attempt. A throw from either, or an answer that is no wait or no boolean, rejects the run. A 0 ms wait takes `setImmediate` where there is one (`callAfter`), and a replay waits 0 ms rather than skipping.
- An abort passes through unretried and unwrapped. Exhaustion is `{ retryExhausted, lastError, retries }`, itself an I/O fault, so an enclosing `Retry` retries it. `onExhausted` runs a fallback under the `f` path prefix, never in a cancelled branch. Each attempt reruns the **entire** wrapped tree, `next` included, so a retried Command keeps its default `next` and branching happens in a later step.
- Primitives stay generic. A hazard the data cannot show, such as a Command under `Retry` that is unsafe to run twice, gets a JSDoc note, a `REFERENCE.md` Limitations entry and a test in `Documented sharp edges`, never a check refusing a shape. `Retry` repeats rather than resumes unless the maintainer asks otherwise.
- `Parallel` runs branches through `runBounded`, so results and paths follow array order with or without `limit`; `limit: 1` is a sequential loop. The first branch to fail or throw cancels the others: its `Failure` is the result, or its throw rejects the run once every branch has settled. Under `settled` `next` gets every outcome as `Success` or `Failure`, and a failure cancels nothing unless `stopIf(error, index)` stops on it: that cancels the others, whose outcomes are `ParallelCancelled` Failures, whose paths the decision records as `cut` for a replay to stop at, beside `asked`, the order `stopIf` was asked in and a replay asks in, and a replay that disagrees with the recorded stop is a `TimeParadox`. A throw still cancels and rejects. A settled decision lists the branches whose `Failure` `next` gets as `failed`, which the flight recorder counts as a failed run and a replay does not check. The whole `Parallel` is one `onStep` step of type `'Parallel'` whose `op` runs the branches and returns the decision, so a hook must call it.
- Cancellation is a request, via an `AbortController` per `Parallel` linked to the enclosing one by `linkedScope`. A cancelled branch starts no further Command, attempt or fallback, and a backoff ends at once. `cmd` gets the signal only inside a `Parallel` and only if it declares a parameter (`cmd.length > 0`, which excludes defaulted ones). `Parallel` awaits every branch before returning.

### Undo

- A boundary is undone as a whole when it ends in a `Failure`: the run, a `Retry` attempt, a `Parallel` branch, an `Undo`'s step, each undo. A failing one runs its undos latest first, each to its end (`rollback`). A succeeding one hands them on, except that an `Undo`'s step hands on only its own undo, an undo drops its own, and the run drops what reaches it.
- An `Undo` registers its undo before its step runs, so an undo must be safe when there is nothing to undo.
- `Final(unit)` builds the same node as `Undo(unit, () => Success(null))`, so walks, traces and replay see an `Undo`; no new node type.
- A rejected run undoes nothing; a throw from an undo's own code rejects at once.
- A cancelled branch, or one under a thrown scope, starts no undo and hands it on (`mayStartUndo`). `decideStart` decides with no `await` before the start, tells `onUndoStart`, and in a replay follows the recorded decision. A decision never goes through `onStep`, whose hooks could delay a start past a cancellation.
- The core stays silent: a failed undo goes to `onUndoFailed` (no default) and never changes how the run ends.

### Hooks

- `onStep(op, step)` wraps each Command and `Parallel`; a watching hook must `await op()` and return its result. `step` is `{ name, type, path, attempts, branches, meta, context, flowName }`, built by `stepInfo`, so no hook parses a path or needs `AsyncLocalStorage` for its request. `onRun(op, run)` wraps a run once, with `run` as `{ flowName, initialInput, context }`. `onBeforeCommand(command, step)` runs before each Command; a throw vetoes it as an abort. `onUndoFailed(failure, context)` hears each undo ending in a `Failure`; `step.undo` marks an undo's steps. `onUndoStart({ path, started }, context)` hears each decision to start or refuse an undo; it is never awaited, and a returned thenable rejects the run.
- `configureEffect` is additive: each call adds one layer of everything passed and returns its remover; a bare call removes every layer; a call with only `undefined` arguments does nothing. `chainHooks` merges layers earliest outermost: `onStep` and `onRun` nest; `onBeforeCommand`, `onUndoFailed` and `onUndoStart` run earliest first. Keep these semantics if hook shapes change. A per-call `callConfig` merges innermost, or over nothing under `inherit: false`; a non-boolean `inherit` throws, as does any key no hook has, `retry` included.
- **The three wrapping hooks take two arguments, the second an object, so what a hook is told grows as a field and never moves an argument; a wrapper passes that object on.** `checkConfiguration` refuses one declaring more parameters. The flight recorder's `keep(result, run)`, `onUndoFailed(failures, run)` and `onSinkError(error, run)` follow the same rule. Only the innermost hook can pass `op` an argument, the recorded decision.
- `observer` builds the hooks for logging and alerts: what a listener throws goes to its required `onError`, never to the run, and only `onUndoFailed` is awaited. Docs and examples that only watch use it, never a bare `onStep`.
- The recorder only watches: `op` always runs, its result is returned, its error propagates. Every read of the caller's value, and of what `redact` returns, goes through `recordPart`, which marks the value `unrecorded` with whether `redact` or the copy threw. Nothing else in it may throw, and it has no catch-all to hide its own bugs.

### Recording and replay

- Give each run its own recorder; a process-wide one mixes runs into a trace replay refuses. `fromTrace` (internal) turns a trace into a `Resolver`; `replayEffect` defaults its `context` to the trace's. A hand-wired recorder installs its `hooks` (`onStep`, `onUndoFailed`, `onUndoStart`), which `recorder` returns only together; a trace with an undo's steps but no decision is refused (`throwIfUndoUndecided`).
- Seven invariants hold replay together (`DESIGN.md` explains each):
    1. Replay drives the real interpreter and never touches the flow, replacing only I/O (an `onStep` answering from the trace) and waiting (`fastRetry`). The only execution point is `await runtime.onStep(calls.op, step)` in `runCommand`, and replay's `onStep` calls `op` only under `onMissing: 'execute'`, so by default no side effect occurs; **never execute a Command anywhere else**. `hooks` defaults to `false`; a replay with no context stops at its first `Ask` (`noContext`).
    2. Steps match by path: `0p1/0r2/0` is branch 1, attempt 2, first Command; a fallback opens `0rf/`; an `Undo` at step 2 runs its step under `2d/` and its undo under `2u/`. A flow that changed shape stops at a `TimeParadox` or `ReplayError` (`nodesAlong`) and never runs live under `onMissing: 'execute'`. A trace without paths matches in order and refuses a step inside a `Parallel`. Every path is read through `segmentsOf`, which holds the grammar.
    3. A cancelled `Parallel` replays its recorded decision (its own entry at its path) rather than recomputing it. A step missing from a branch it cancelled is a cut (`replayCut`), an undo start decision there is a refusal, and a decision that no longer holds is a `TimeParadox`.
    4. A replay fault is a harness error marked `harnessError` and `replayFault`, which `replayEffect` turns into a `Failure` at its own boundary. A new harness error gets a mark, never a name to match on.
    5. The outcome wrapper is load-bearing: a `Resolver` returns `{ result }`, `{ error }`, or `undefined` for not recorded; any other answer, or a throw, rejects the replay rather than counting as the Command failing. A trace with `dropped` above 0 refuses `onMissing: 'execute'`; a step that threw is recorded with `threw: true`.
    6. Errors survive JSON through `serializeError` and `reviveError`, `cause` and an `AggregateError`'s `errors` included, as does one anywhere in a recorded value (`needsReplacer`, `revived`), and survive `redact` through `recordError`; a chain that loops back is cut where it returns.
    7. Recorded values are JSON copies both ways: `snapshot` on the way in, what `redact` returns included, `entryToOutcome` on the way out; `toTrace` is called before the run. A value JSON cannot encode, or a Command's result holding `NaN` or `Infinity`, is marked `unrecorded: 'copy'`.
- `redact` sees everything a trace holds, told apart by `kind`: results, serialized errors, each Command's `meta` (left out unmarked if it cannot be recorded, since no replay reads it), the trace's `initialInput`, `context` and `undoFailed`, and the outcome. **Keep that coverage complete if the trace format grows a field.** A stand-in must get the same verdict from the flow as the value it replaces, so a value `redact` throws on or returns `undefined` for (an error aside), or one the recorder cannot copy, is left out and marked `unrecorded`, and a replay that needs it stops.
- A replay proves the flow asks for the same Commands and handles the same answers, not what it computes. A trace holds the run's outcome unless `recordOutcome` is `false` (given to `redact` as a result or an error named `'outcome'`, with no stack), and its replay returns `changed`. Test a value change against the pure step that computes it; rename a Command whose result changes shape. A recording test asserts `unreached` is empty, or names the step a fix removed.
- `onResolved` observes a replay; a `Resolver` supplies outcomes. A throw from either rejects the replay with that error.

### TypeScript

- `index.d.ts` is handwritten except `effectPipe`'s overloads, which change only in `scripts/effect-pipe-overloads.js` plus `npm run generate`, **never by hand**. The `Declaration parity` test, `tsd` and `tsc -p jsconfig.json` keep it matched to `index.js`; add any checked JavaScript to `jsconfig.json`'s `include`.
- The declarations support TypeScript 5.1 and later; raising the minimum is a breaking change, noted in the changelog.
- An optional option or hook field is declared `T | undefined` for `exactOptionalPropertyTypes`; `tsd` runs with that flag, and a test compiles each example under it.
- A doc comment in `index.d.ts` is a hover: a sentence or two a user needs. Reasons go in `DESIGN.md`; a non-obvious type trick gets a one-line `//` note above its doc comment.
- Deliberate type errors are one-line `// @ts-expect-error` directives with a reason, never `tsd`'s `expectError`, small enough that only the intended mistake can trigger them.
- `index.d.ts` ends with `export {}`, so only declarations marked `export` are public; helper types stay unmarked.
- Declarations that exist for a reason are pinned in `test/types.test-d.ts` and listed in `DESIGN.md`'s "Declarations that exist for a reason"; read it before changing a declaration, and extend the tsd file when touching the recording, replay or `CallConfiguration` types.

### Reference integrations

- `examples/opentelemetry-example.js` ships as reference code, `flight-recorder.js` as `pure-effect/flight-recorder`; edit either only with `npm test`. Each exports a function returning a configuration and one installing it; nothing happens on import. The example imports `'pure-effect'`, so a copy runs as is; the flight recorder imports `'./index.js'`. `npm run generate` writes each `.d.ts` from JSDoc; never edit one by hand. Observing a run never decides it.
- `examples/recovery-job.js` is the whole recovery job that `guides/failures.md` shows in parts; change the two together.
- `testing.js` ships as `pure-effect/testing`, imports `'./index.js'`, and is for tests only. `answers` keeps the outcome wrappers, copies its table, and decides an undo's start as a live run would (`step.live`) unless its table names `'Undo'`; `assertStep` refuses a `Failure` that holds a stopped replay; `assertReproduced` fails a trace with no outcome; `everyRun` never passes with a run unchecked (more than `maxRuns`, a name never asked for and a flow that does not repeat all fail); `branches` is read in `index.js`, which owns the path format.
- Telemetry spans carry names, timings and status, never values, and nothing ahead of a run may throw. The flight recorder keeps one recorder per run in an `AsyncLocalStorage` scope; an error from `keep` or the sink goes to `onSinkError`; a field the recorder cannot copy is marked, not reported, since `toTrace` never throws; each warning fires once per flow. `journal` is synchronous, gets only what has been through `redact`, and writes a step's start before its I/O and a run's end after its sink; it is for diagnosis, never for resuming a run.

## Proposing changes

- Raise a design critique as an opinion, and let the maintainer choose before building it.
- An unstated rule may still be deliberate, as keeping control structures in pipeline functions was long before it was written down. Ask, or read the history, before calling a choice an afterthought.

## Settled decisions

Each was weighed and decided: do not propose it again as an improvement or rank it as a weakness. `DESIGN.md` gives the reasons.

- Generator flows go through `step`: no iterable nodes, no proxy on a node. A stop runs a generator's `catch` and `finally`; a swallowed stop, a different error, or a `yield*` during a stop rejects the run.
- No catch: `Retry`'s `onExhausted` is the only recovery, only from an I/O fault, and `retryIf` can hand it one at once. No settled Command: an I/O error the flow handles is given up on by `retryIf` and handled in `onExhausted`, or caught inside the Command's function.
- `retries: 0` throws. No global retry options; a `retry` key throws.
- `settled` hands `next` `Success` and `Failure` nodes, not `{ status, value }`. A `Parallel`'s trigger is the first failure to finish, not the first by array order. `runBranches` runs both modes through `settleBranches`.
- No `AbortSignal` for a whole run, and none reaches a Command outside a `Parallel`.
- No finalizer inside a flow: cleanup is a try/finally around `runEffect`.
- `Undo` reversed "No undo node": the run is its boundary, a rejected run undoes nothing, and failures go to a hook, not the result. An undo's start is reported through the `onUndoStart` listener, never as an `onStep` step.
- No helpers for a join (`pair(f)`), undoing a branch (`undoAll`: wrap the branch in `Undo`, whose undo reads its step's result from its first argument), a flow written as one function (`flow(fn)`, replaced by `effectGen`), or a loop (a `for` loop with `yield*` in a generator flow, `Parallel(list.map(f), { limit: 1 })` in a pipeline). A helper ships only when users would otherwise copy a library rule, as `commandName` does; the conveniences `recordEffect` and `timeTravel` stay.
- No contract API: a check on a value is a step, and a rule about a whole run is checked with `everyRun`.
- Nested pipelines for dependent values are a TypeScript cost only. `effectPipe` stops at 20 steps; nesting is the workaround.
- A `TimeParadox` after a flow changes shape is the design; its incident test is re-recorded. Steps match by path, with no option to choose.
- A trace records results and each Command's `meta`, by default, never Command arguments, and keeps data, not objects, in one form, JSON.
- The trace format is not a contract: a major release may change it, and an older format is read through an adapter that turns it into a `Resolver`. `maxEntries` keeps its default of 500.
- `fastRetry` is a parameter of the private `interpret`, not a rewrite of the tree or a `runEffect` option. `fromTrace` and `chainHooks` stay internal.
- Per-call configuration merges; it never replaces one slot.
- Recording ships as its own entry point, `pure-effect/flight-recorder`, never in `index.js`. The flight recorder keeps a baseline of successful runs by default, counted over time per flow, never a share of traffic.
- `index.js` stays one file in sections: no `utils.js`, no split into the core and recording and replay.
- A result's error, and a settled outcome's, includes `Error` for what was thrown; a step's `Effect` keeps only its declared errors.
- `meta` is unchecked: a `meta.name` that is not a non-empty string falls back to the function's name.
- A `Failure` carries only its error; the flow's input reaches `onRun`, never an outcome. A run's name is `flowName` in `runEffect`'s call configuration and `recordEffect`'s options, never the context.
- Sharp edges are documented, not guarded, and none gets a warning: `Retry` repeating its whole wrapped tree, a Command that succeeded included; a branch whose Command ignores its signal running to completion; a function passed by name taking the signal for a plain first parameter it treats as optional; a step before the first Command that changes its input; a `retryIf` that decides by an error's class giving up in a replay; a `stopIf` that decides by one stopping a replay; an undo set off by a later step; a later step inside an `Undo`'s tree; and an undo that decides by an error's class in a replay.

## Tests

Runtime tests live in `test/`, one file per concern (`core`, `retry`, `parallel`, `undo`, `hooks`, `recording`, `replay`, `gen`, `fuzz`, `testing`, `examples`, `docs`); a new test goes in its concern's file. `test/helpers.js` holds what several files share, including the user-registration example, whose `registerUserFlow` has the shape of the README's Quick Start. `test/types.test-d.ts` holds the `tsd` type tests. `fuzz` runs seeded random flows as pipelines and with generator flows mixed in and checks they agree; run `npm run test:fuzz` after changing `chain`, `execute`, `Retry`, `Parallel`, replay or `gen`, and turn a failing seed into a test. Its Commands hop on `setImmediate`, the queue a 0 ms `Retry` wait takes, so change both or neither.

- Assert on returned data (Commands, Failures, traces), not side effects.
- Reset hooks in every suite with `beforeEach(() => configureEffect())`, a bare call; `configureEffect({})` adds an empty layer instead.
- Count I/O in replay tests.
- Test behaviour through the public surface; reach an internal such as `fromTrace` through its public consumer.
- Anchor an equation to a value, as the `Kleisli laws` suite does.
- Each example file has a suite.
- When behaviour changes, audit the guidance: write the flow a careful reader would write after each documented sharp edge, and run it.
- README, guide and `REFERENCE.md` examples run: `README examples` executes every `js` block of each file as one program with live asserts, and `README TypeScript examples` compiles each `ts` block of the README and guides in a strict project. So a fenced block is real code: a value shape goes in a `text` block, a placeholder is written out rather than `...`, and anything new outside the library gets a stub in its suite.
- Documented pipelines keep their shape: every step accepts and returns the piped value, so a guard's `next` returns `Success(input)`, not `Success(true)`; threading the value is preferred over `() => f(outer)`, without presenting it as a rule; a Command's function body stays a single call.
