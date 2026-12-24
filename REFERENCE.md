# Pure Effect Reference

The exact rules and the API, by feature. [README.md](README.md) and the guides teach each feature; this file is where to look a rule up.

**Contents:** [Building blocks](#building-blocks) · [Building flows](#building-flows) · [Running a flow](#running-a-flow) · [Recording and replay](#recording-and-replay) · [Testing](#testing) · [TypeScript](#typescript) · [Limitations](#limitations)

Every `options` argument and hook configuration below throws for a name it does not read or a value it cannot use, so a misspelt option fails instead of running with its default. `Retry` and `Parallel` throw an `EffectTypeError` where they are built.

## Building blocks

### `Success(value)`

Returns `{ type: 'Success', value }`.

### `Failure(error)`

Returns `{ type: 'Failure', error }`. Stops the pipeline immediately.

### `Command(cmdFn, nextFn?, meta?)`

Returns `{ type: 'Command', cmd, next, meta }`.

- `cmd`: the function, sync or async, that does the I/O. Inside a `Parallel` branch, one that declares a parameter without a default value gets an `AbortSignal` that fires when a sibling fails; see [Cancellation and the signal](#cancellation-and-the-signal).
- `next`: receives `cmd`'s result and returns the next Effect; by default `(result) => Success(result)`. Whatever `cmd` returns is the result, an Effect included: a `Failure` it returns reaches `next` as a value and stops nothing.
- `meta`: an object with any keys your hooks need, such as what a [guardrail](guides/hooks.md#guardrails) checks.
    - `onBeforeCommand` reads it as `command.meta`, and `onStep` as `step.meta`.
    - A non-empty string `meta.name` names the Command. Any other `name` is ignored, and the function's name is used.
    - With no `next`, `meta` can come second, as in `Command(cmdFn, { name: 'chargeCard' })`. Given both second and third, the Command throws.

**Every Command needs a name**, which tests, traces, replay matching and telemetry all use. It is `meta.name`, else the function's name, else `'anonymous'`:

```js
Command(cmdFn, next, { name: 'chargeCard' }); // 1. meta.name, independent of how cmdFn was written
Command(cmdFn, { name: 'chargeCard' }); // 1. the same, for a Command with no next
Command(function cmdChargeCard() {
    return api.charge();
}, next); // 2. the function's own name
Command(() => api.charge(), next); // 3. neither, so 'anonymous', which a replay refuses
```

- Use `meta.name` in code that gets minified, since a minifier renames functions and with them every step in every trace.
- Otherwise naming the function is enough. An arrow assigned to a `const` first, as in `const cmdChargeCard = () => api.charge()`, takes the `const`'s name.
- An inline arrow does not. A replay stops at a Command with no name, in a `Failure` holding a `ReplayError` whose `path` says where. A live run is unaffected.
- The replay stops because it tells steps apart by name. Two `'anonymous'` Commands that a refactor swapped would each be handed the other's recorded result.
- To replay a trace recorded while a Command was unnamed, give it `meta.name: 'anonymous'`, which counts as a name.

### `commandName(command)`

Returns a Command's name, chosen in the order above, so a test checks a step by the name its trace would record: `assert.equal(commandName(step), 'cmdFindUser')`. Anything but a Command throws an `EffectTypeError`.

### `Ask(nextFn?)`

Returns `{ type: 'Ask', next }`. Passes the `context` from `runEffect` into `nextFn`. With no argument, the flow gets the context itself, as `yield* step(Ask())` reads it.

### `Retry(effect, options?)`

Returns `{ type: 'Retry', effect, options, next }`. See [Retrying Transient Failures](guides/failures.md#retrying-transient-failures).

- `options.retries`: tries after the first, a positive integer (default `3`), so `2` makes at most three calls. Anything else throws, `0` included: to give up on an error without retrying, return `false` for it from `retryIf`.
- `options.delay`: milliseconds before the first retry, a finite number of 0 or more (default `100`).
    - A wait past about 24.8 days, the longest `setTimeout` holds, is capped there.
    - A wait of `0` still lets the other branches of a `Parallel` run before the next attempt. It keeps no order with your own `setTimeout` calls of 0 ms.
- `options.delay(error, attempt)`: or a function that returns the wait before each retry, in milliseconds. See [Waiting as long as the server asks](guides/failures.md#waiting-as-long-as-the-server-asks).
    - `error` is what the last attempt threw. `attempt` is the number of the attempt about to run, `1` for the first retry.
    - A throw from it, or an answer that is not a finite number of 0 or more, rejects the run.
    - It is not called in a cancelled `Parallel` branch, or in a replay, which does not wait, unless `fastRetry` is `false`.
- `options.backoff`: the multiplier applied to the delay on each attempt, a finite number of 0 or more (default `1`, flat). It throws beside a `delay` function, which works out every wait itself.
- `options.retryIf(error, attempt)`: returns whether to try again. It gets the same two arguments as a `delay` function.
    - `false` gives up at once, as running out of attempts does, so `onExhausted` runs if there is one.
    - It is not asked after the last attempt, or for a `Failure` a step returned.
    - A throw from it, or an answer that is not `true` or `false`, rejects the run.
    - A replay calls it with the error as the trace holds it, so decide on the error's fields, not its class.
- `options.onExhausted(error)`: a fallback Effect to run once the `Retry` has given up, given `{ retryExhausted, lastError, retries }`. `retries` is how many retries were made: the `retries` option, or fewer when `retryIf` gave up sooner. Its success feeds `next`; its failure is returned unwrapped. Per use only.
- An option set to `undefined` keeps its default.
- A third argument throws, since `Retry` takes no `next`.

#### The fallback

- Every attempt and the fallback are recorded, so a replay repeats the same failures and the same fallback, without the delays.
- A fallback never starts in a `Parallel` branch that has already been cancelled.
- With `onExhausted` set, the fallback's error type takes the place of `RetryExhaustedError` in the TypeScript error union.

#### Exhaustion in TypeScript

In TypeScript, a `Retry` adds `RetryExhaustedError` to the error union, beside the errors of the steps it wraps. `lastError` is typed `unknown`, since it is whatever the Command's function threw, so check it before using it, for example with `instanceof Error`.

Tell your own error classes apart by `name`, as in `lastError instanceof Error && lastError.name === 'HttpError'`. A replay hands back a plain `Error`, so `instanceof HttpError` would take another branch there and stop at a `TimeParadox`.

#### What an attempt runs again

`Retry` repeats everything it wraps, including a Command's `next`:

- Commands that already succeeded run again.
- A retried Command whose `next` continues the flow repeats the rest of the flow with it.

Wrap only the Command that fails, and continue in a later step; see [Retrying Transient Failures](guides/failures.md#retrying-transient-failures). A function that catches its own error is never retried; see [Which Errors Are Data](guides/failures.md#which-errors-are-data).

### `Parallel(effects, next?, options?)`

Returns `{ type: 'Parallel', effects, next, options }`. Runs the branches at the same time and hands `next` their values in order; by default `(values) => Success(values)`. See [Running Effects in Parallel](guides/writing-flows.md#running-effects-in-parallel).

- The first branch to fail cancels the others, and its `Failure` is the result, with `next` skipped. Which branch that is depends on timing, so it is recorded, and a replay returns the same one.
- A branch's Command gets an `AbortSignal` to pass to its I/O when its function declares a parameter without a default value; see [Cancellation and the signal](#cancellation-and-the-signal).
- The second argument is `next` or the options, so `Parallel(effects, { limit: 5 })` works; after the options, a third argument throws, as does a fourth after `next` and the options.
- `limit`: the most branches running at once, a positive integer. Results and recorded paths stay in array order, so it changes only the pacing.
- `settled`: run every branch to the end and hand `next` one `Success` or `Failure` per branch, in array order.
    - No failure fails the `Parallel`, and none cancels the other branches unless `stopIf` says so.
    - A bug still rejects the run. A step or `next` that throws, or returns something other than an Effect, is not a branch outcome.
- `stopIf(error, index)`: decides which failures stop a settled batch. See [`stopIf`](#stopif), below.
- In TypeScript, a settled `Parallel` leaves the branches' errors out of the flow's union, with a `stopIf` or without, unless `next` returns them.

#### `stopIf`

It works only beside `settled: true`. Without it, building the `Parallel` throws an `EffectTypeError`.

- **When it is asked:** about each branch that fails, with the branch's error, or what its Command threw, and the branch's index. It is not asked about a branch that fails after the batch was cancelled.
- **`true`** cancels the other branches. `next` then gets every outcome as usual, so return the `Failure` from `next` to end the flow.
- **`false`** lets the others go on.
- **A throw, or any other answer,** rejects the run once every branch has settled.
- **A `stopIf` that keeps a count,** such as one that stops on the third failure, replays as it ran.
    - The trace records which failures it was asked about, and a replay asks about them in the same order.
    - Create the count in the step that builds the `Parallel`. Kept outside the flow, it carries over from one run to the next.

A cancelled branch's outcome is a `Failure` whose error is named `ParallelCancelled`, with one exception. When the branch's last Command was already running, its outcome is what that Command returned or threw.

Under a `Retry`, a running Command that throws with retries left gives `ParallelCancelled` instead, because the next try never starts. Its own error is lost, even if `retryIf` would have given up on it.

A stopped batch doesn't fail by itself, so a `Retry` around it doesn't try it again. Put the `Retry` inside each branch.

In TypeScript, `stopIf`'s `error` is any branch's declared error or `Error`.

#### `settled`, `limit` and outcomes

In TypeScript, write `settled: true` where you call `Parallel`, or mark a shared options object `as const`. Since `settled` decides what `next` receives, a value the compiler only knows as `true` or `false` is refused.

The outcomes are plain `Success` and `Failure` objects. Returning one of them from `next` is the same as returning any other `Failure`: the flow stops, and `Retry` does not run it again.

`limit` caps how many branches run at once; the rest start as others finish. Results and recorded paths stay in array order, so a trace recorded with a limit replays the same without one. A `limit` that is not a positive integer throws an `EffectTypeError` where the `Parallel` is built.

#### Cancellation and the signal

- A cancelled branch starts no new Commands, but a function that ignores its `AbortSignal`, or is never given one, runs to the end. So a branch whose _first_ Command is a write can still write after another branch has failed.
- `Parallel` waits for every branch before it returns.
- A `Retry` inside a cancelled branch stops retrying.
- Outside a `Parallel`, a Command's function is called with no arguments, so its signal is `undefined`. TypeScript types it `AbortSignal | undefined`. Under `exactOptionalPropertyTypes`, pass it to `fetch` as `{ signal: signal ?? null }`.

A function gets the signal only when it declares a parameter without a default value:

- One written as `(...args)` or `({ signal } = {})`, or wrapped by a helper that hides its parameters, gets none, so once started it runs to the end.
- A parameter with a default value does not count, so `Command(nanoid)`, whose size is written `size = 21`, works everywhere.

That rule catches a function passed by name whose first parameter is optional and has no default. Inside a `Parallel`, `function listUsers(page) { page ??= 1; return db.users(page); }` gets the signal as its page. Outside one, it gets nothing.

Wrap such a function, as in `Command(() => listUsers())`. In TypeScript, a function whose first parameter cannot be an `AbortSignal` does not compile as a Command.

Nothing cancels a whole run, and no signal reaches a Command outside a `Parallel`. To stop a run when its request is cancelled, veto its next Command from `onBeforeCommand`, letting undo steps through; see [Cancelling a Run](guides/hooks.md#cancelling-a-run).

A Command whose function throws because a signal of its own fired is an I/O fault, which `Retry` tries again and `onExhausted` handles.

#### Undoing under `settled`

Wrap each branch's step in `Undo` first; see [`Undo`](#undoeffect-undo). The rules below are for an undo written by hand in `next`, for one that cannot be made safe to run when there is nothing to undo.

A settled `Parallel` without a `stopIf` cancels nothing, so every branch runs to the end, and the undoing starts once all have finished.

- The undo steps are part of the flow, so a trace records them and a replay repeats them.
- An undo step that fails ends the flow with its own error rather than the original one. Wrap it in `Retry` if it can fail for a moment.
- Some undos answer that they did not happen, as `{ refunded: false }` does. Give such a Command a `next` that turns that answer into a `Failure`, or nothing reports it.

Run several undo steps as a settled `Parallel` of their own, whose `next` returns the original error and reports any undo that failed. An undo that fails then cancels none of the others, and with `limit: 1` they run one at a time, in array order.

Without `settled`, the first undo to fail cancels the rest and ends the flow with its own error.

Under `settled`, a branch whose Command throws reaches `next` as a `Failure`, so the undo still runs. It is different when one call follows another, as a shipment follows a charge, and the undo is written by hand:

- The later Command's function has to catch its own error and return it as data. A throw stops the flow before its `next` runs, and the charge stays.
- A `Retry` that gives up never reaches its Command's `next` either. So give a later Command under `Retry` no `next`, and have `onExhausted` return the failure as data. The step after the `Retry` then sees every refusal and every failed call, and undoes in one place.

[Translating `try`/`catch`](guides/failures.md#translating-trycatch) shows both shapes.

#### Loops

A generator flow's `for` loop and a `Parallel` over the list record differently, so a trace recorded from one replays against the other as a `TimeParadox`.

When a Command's function gets a whole list by paging, a trace records the finished list as that step's result, and a replay hands the list back without replaying the pages. A `Retry` around the Command starts again from the first page.

#### Errors no branch returned

A `Failure` among a settled `Parallel`'s outcomes can also hold an error the branch never returned: what one of its Commands threw, or what an `onBeforeCommand` hook vetoed it with. Neither is in the branch's declared error type.

So give the code that reads the outcomes a case for an error it does not recognise, as for a run's result (see [TypeScript](guides/typescript.md#typescript-typed-errors-and-context)). Otherwise the error falls into the last case the code handles, and a vetoed charge is reported as a declined card.

Fewer such errors reach the outcomes when a branch returns what it can as data:

- Catch an error the flow can handle inside the Command's function and return it (see [Which Errors Are Data](guides/failures.md#which-errors-are-data)).
- To stop a batch, read the operator's switch in a Command whose `next` returns a `Failure`, rather than vetoing in `onBeforeCommand`:

```js
// Read before each charge, so a switch flipped mid-batch stops the charges that have not started.
const cmdBillingHalted = () => flags.get('billing.halted');
const billUnlessHalted = (subscription) =>
    Command(cmdBillingHalted, (halted) => (halted ? Failure('halted') : billOne(subscription)));

Parallel(subscriptions.map(billUnlessHalted), (outcomes) => Success(outcomes.map(summarize)), {
    limit: 5,
    settled: true
});
```

The halt is then one of the branch's declared errors, typed like a declined card, and the trace records each read of the switch, so the batch replays. A vetoed Command leaves no entry in the trace, so a replay of a vetoed batch fails at the first veto.

Bugs in the flow are not collected. An `EffectTypeError`, thrown for a malformed flow, and an error thrown by a `next` function or a pure step both still escape a settled `Parallel`, after the other branches are cancelled.

#### Replaying a cancelled `Parallel`

Which branch failed first and cancelled the others depends on timing, so it is recorded with the trace. A replay of a cancelled `Parallel` returns the same failure or outcomes production did, and stops each other branch where production stopped it.

The same holds when the branch that cancelled the others was a `next` function or a pure step that threw: the replay throws the same error.

A replay ends in a `TimeParadox` when the flow no longer agrees with the recorded cancellation:

- The branch that cancelled the others no longer fails, or no longer exists.
- A `stopIf` no longer stops on the failure that stopped the recorded batch, or now stops on one the recorded batch collected. A replay asks it about the error as the trace holds it, so decide on the error's fields, not its class.
- The `Parallel` has gained or lost a branch. The replay then stops before any of its branches run.

Whether a boundary in a cancelled branch started an undo depends on timing too. So the trace records each decision to start or refuse an undo, and a replay starts an undo exactly where the recorded run did, and nowhere else.

- A decision in a branch the run cancelled before it got there is a refusal.
- An undo the run started runs to its end. A step of it the trace lacks is a missing step, as in a changed flow: a `ReplayError` by default, or run for real under `onMissing: 'execute'`.

A trace marks where a branch stopped only by its Commands, so a replay of a cancelled branch can go slightly further than production did:

- A generator flow can run its `catch` and `finally` one step later.
- A branch cancelled during a `Retry`'s wait, just before an `Ask`, or at a `Retry` or `Parallel` with no Command in it replays as though it stopped at its next Command.
- When the cancellation landed inside an `Undo`'s step, at a point that is not a Command, the replay can finish that step. Such points include a step with no Command, and an `Ask` or a pure step after the step's Command.

In that last case the unit succeeds in the replay, though the run cancelled it.

The replay reports the difference in `unreached`, which lists the decisions the run made in that step about its undos, and the steps of any undo inside the unit that the run started later.

### `Undo(effect, undo)`

Returns `{ type: 'Undo', effect, undo, next }`: a step, and the step that undoes it. See [Undoing work when a flow fails](guides/failures.md#undoing-work-when-a-flow-fails).

- `effect`: the step, any Effect, a whole flow included. Its value passes on to the next step unchanged, as a `Retry`'s does, and a third argument throws, since `Undo` takes no `next`.
- `undo(value, failure)`: returns the Effect that undoes `effect`. `value` is what `effect` succeeded with, and `undefined` when it did not succeed, so undo by an ID the flow had before the step rather than by `value`'s fields.
- `failure`: the `Failure` the step ended in, as a run's result would hold it. It is `undefined` when the step succeeded or never finished, as when its branch was cancelled.
    - After a `Retry` gave up, its error is `{ retryExhausted, lastError, retries }`.
    - After an `onExhausted` returned a `Failure`, it is that `Failure`'s error.
- An `undo` that is not a function throws an `EffectTypeError` where the `Undo` is built. A throw from it, or an answer that is not an Effect, rejects the run at once, and the undos not yet run are left.
- In TypeScript, `failure` is typed `FailureState<E | Error> | undefined`, with `E` the step's declared errors, and an `Undo` adds no error to the flow's union. It does add the context its undo reads, so `runEffect` requires that too, as it does for a `Retry`'s `onExhausted`.

#### When undos run

- A run that ends in a `Failure` runs its undos, latest first, one at a time, each to its end whatever the others do, and then returns the `Failure` unchanged. A run that succeeds drops them.
- Any `Failure` after an `Undo` in the run sets its undo off, not only its own step's: a `Failure` a step returned, a Command that threw, a `Retry` that gave up, an `onBeforeCommand` veto, or a sibling branch.
- So a step after the point of no return would undo the work before it if it failed. Wrap that work in [`Final`](#finaleffect), give the step an `onExhausted` that returns a `Success`, or run it in a second `runEffect`.
- An `Undo` registers its undo before its step runs, so the undo also runs when that step fails, a call that took effect and then timed out included. Every undo must be safe to run when there is nothing to undo.
- A run that rejects undoes nothing more. A bug in a step or an undo, a malformed flow, a hook bug or a replay fault stops the rollback where it is, as a crash does. Undo such a run from a [recovery job](guides/failures.md#a-recovery-job-for-runs-that-rejected).
- What is inside an `Undo` is the tree it wraps, including any `next` in it that continues the flow, as with `Retry`. `Undo(Command(cmdHoldSeat, (seat) => holdRoom(seat)), undo)` puts the room inside the seat's unit, so once that unit succeeds, a later failure runs only the seat's undo.

#### Boundaries

A boundary is a part of the flow that is undone as a whole when it ends in a `Failure`: the run, a `Retry` attempt, a `Parallel` branch, an `Undo`'s step, and each undo.

A boundary that fails runs its undos as a run does, and one that succeeds hands them to the boundary around it.

- A `Retry` attempt that fails runs its undos before the `Retry` decides, and the `Retry` decides on the error the attempt failed with, whatever its undos did.
- An `Undo`'s step that succeeds drops the undos inside it and hands on its own undo in their place, so the unit is undone as a unit. One that fails runs the undos inside it, then its own.
- So [`Final(unit)`](#finaleffect), which is `Undo(unit, () => Success(null))`, makes a unit final once it has succeeded.
- An undo is a boundary of its own: if it fails, the undos it registered run; if it succeeds, they are dropped, never handed on.
- In a `Parallel`, an `Undo` that fails inside a branch undoes its unit at once, in the branch.
- A branch that failed under `settled: true`, or that `stopIf` cancelled, is undone before `next`, branch by branch in array order. Every other branch, finished or cancelled, hands its undos on, in array order.
- A cancelled branch starts no undo itself. An undo already running finishes, and the rest are handed on. When `stopIf` cancelled the branch, they go to the `Parallel`, which runs them before `next`. Otherwise they go to the boundary around the `Parallel`.
- Once a branch has thrown, no further undo starts in that `Parallel`, since the run is about to reject.
- Each time a boundary starts an undo or hands it on unstarted, it tells `onUndoStart`, and a recorder keeps that decision, so a replay makes the same one; see [`configureEffect`](#configureeffectconfigs).
- A generator flow's `finally` runs as the body stops, before the boundary around the flow runs its undos.

#### When an undo fails

- The other undos still run, and the run ends as it would have. The failed undo is not in the result.
- It is reported to `onUndoFailed` as it happens, once for each undo that ends in a `Failure`, a failed undo in a `Retry` attempt that a later attempt recovered from included; see [`configureEffect`](#configureeffectconfigs).
- The report comes after the undos the failed undo registered have run, except in a cancelled branch, where those are handed on: there it can come before them, and no order between the two is promised.
- An undo decides what its own failure means, by its shape: a `Retry` in it tries again, an `onExhausted` that returns a `Success` counts the failure as handled and reports nothing, and undos that depend on each other go in one pipeline, which stops at its first `Failure`.

#### Paths

- An `Undo` takes a step number, as a `Retry` does. Its step runs under `<n>d/` and its undo under `<n>u/`:

| Where the `Undo` is                                      | Its step's Command | Its undo's Command |
| -------------------------------------------------------- | ------------------ | ------------------ |
| At step 2                                                | `2d/0`             | `2u/0`             |
| At step 2 of the second branch of a `Parallel` at step 0 | `0p1/2d/0`         | `0p1/2u/0`         |
| At step 1 inside the step of an `Undo` at step 0         | `0d/1d/0`          | `0d/1u/0`          |
| First in the undo of an `Undo` at step 0                 | `0u/0d/0`          | `0u/0u/0`          |

- Wrapping a step in `Undo`, or removing one, changes the paths after it, so a trace recorded before the change stops at a `TimeParadox`.
- A replay answers undo steps from the trace, and runs none live unless `onMissing` is `'execute'`. It starts an undo only where the trace says the recorded run started it; see [Replaying a cancelled `Parallel`](#replaying-a-cancelled-parallel).
- A replay hands an undo the error as the trace holds it, so decide in an undo on the error's fields, such as `code`, not on its class.

### `Final(effect)`

Returns the node `Undo(effect, () => Success(null))` returns: `effect` made final where it is used. See [Undoing work when a flow fails](guides/failures.md#undoing-work-when-a-flow-fails).

- If `effect` fails, its own undos run, as for any `Undo`'s step.
- Once it has succeeded, its undos are dropped and an undo that does nothing stands in for them, so nothing later in the run undoes it.
- A walk sees an `Undo` whose `undo` returns `Success(null)`, and a trace records it as one, under the same paths.
- A second argument throws an `EffectTypeError`: to undo the unit some other way, use `Undo`.

## Building flows

### `effectPipe(...functions)`

Composes steps into a pipeline: each step gets the previous step's `Success` value, and a `Failure` from any step stops it. The pipeline is called with one input, so pass several values as one object.

A step may ignore the value it gets and use a variable from outside instead, which is fine in JavaScript:

```js
// The last step ignores what came before and uses the enclosing input instead.
const registerUserFlow = (input) => effectPipe(validateRegistration, () => saveUser(input))(input);
```

In TypeScript, type checking stops at that step, since a function that ignores its parameter constrains nothing before it. Passing the value through every step, as the [Quick Start](README.md#quick-start) does, keeps the whole pipeline checked; see [TypeScript: Typed Errors and Context](guides/typescript.md#typescript-typed-errors-and-context).

In either language, a Command a step builds and does not return never runs, and any `Failure` it would have produced is lost:

```js
(value) => {
    sendWelcomeEmail(value); // built and thrown away: the email is never sent
    return Success(value);
};
```

Return the Command, and have its `next` return the value the rest of the pipeline needs.

### `effectGen(body)`

Returns a flow function, `(input) => Effect`, from a generator function, `function* (input) { ... }`. See [Generators and Pipelines](guides/writing-flows.md#generators-and-pipelines).

- Calling it runs the body up to its first `yield*`, so a `Failure` before the first step comes back at once, as a pipeline's does.
- `return value` is `Success(value)`, `return Failure(error)` stops the flow, and a returned Effect runs.
- When a step stops the flow, the body's `catch` and `finally` blocks run; a `catch` that recovers or throws another error, or a `finally` that runs a step, rejects the run.
- An `async function*`, and a body that yields anything but `yield* step(effect)`, throws an `EffectTypeError`.
- A flow takes one input, so a generator function that declares more than one parameter throws an `EffectTypeError`; pass several values as one object.

### `step(effect)`

Wraps an Effect for `yield*` inside `effectGen`, which gives back its value: `const user = yield* step(findUser(email))`. Anything but an Effect throws an `EffectTypeError`, and so does using the result any other way than `yield*`.

#### What runs once, and what runs again

A run goes through the body once, top to bottom, as `async` code does. Running the flow again starts the body from the top, as calling an `async` function again does.

Each `Retry` attempt, each run of one flow value, and each `Parallel` branch holding it gets a fresh build, so every Command in it sees the same values.

A test that hands an earlier step a second answer, to walk another branch, runs the body again from the top too, feeding it the answers before that step:

```js
const registerUserFlowGen = effectGen(function* (input) {
    yield* step(ensureEmailAvailable(input));
    return yield* step(saveUser(input));
});

const flow = registerUserFlowGen(input);
assert.equal(commandName(flow), 'cmdFindUser');

// The first answer finds a user, so the flow stops there.
assert.deepEqual(flow.next({ id: 1 }), Failure('Email already in use.'));

// A second answer to the same step runs the body again from the top, and this time it goes on to save.
assert.equal(commandName(flow.next(null)), 'cmdSaveUser');
```

So keep the body to its own variables. A body run again for a walk has to ask for the same steps in the same order. One that asks for a different step stops with an `EffectTypeError` naming both.

Some values change between runs. Get `Date.now()` and random IDs from a Command, so a replay gets the recorded value. Pass a variable from outside the body in the flow's input.

#### How a generator flow stops

`return` ends the flow:

- A plain value is its `Success`.
- `return Failure(error)` stops it with that error.
- Returning a Command or any other Effect runs it, as `return fetch(url)` does in an `async` function.

A `throw` in the body is a bug, as one in a pipeline step is, and `runEffect` rejects with it.

When a step stops the flow, because its Command threw or it returned a `Failure`, the body's `catch` and `finally` blocks run, as they would for an `await` that rejected.

The `catch` gets an error named `FlowStopped`, which says where the flow stopped. It is not the original, which stays the flow's `Failure`, so fields such as `e.code` are `undefined`. The `catch` can log, but it cannot recover:

```js
const unreliableDb = {
    saveUser: async () => {
        throw new Error('connection reset');
    }
};

const saveUser = effectGen(function* (user) {
    try {
        const cmdSaveUser = () => unreliableDb.saveUser(user);
        return yield* step(Command(cmdSaveUser));
    } catch (error) {
        // Runs when the save throws. It can log, and it has to let the error pass.
        throw error;
    }
});

const result = await runEffect(saveUser({ id: 1 }));
assert.equal(result.error.message, 'connection reset');
```

A `catch` that returns or carries on, one that throws a different error, and a `finally` that runs another step all stop the run with an `EffectTypeError` that says so:

```js
const saveLater = effectGen(function* (user) {
    try {
        const cmdSaveUser = () => unreliableDb.saveUser(user);
        return yield* step(Command(cmdSaveUser));
    } catch {
        return 'saved later';
    }
});

await assert.rejects(runEffect(saveLater({ id: 1 })), /kept going after Command 'cmdSaveUser' stopped it/);
```

- Handle an error the flow expects inside the Command's function, and return it as data for the body to branch on; see [Which Errors Are Data](guides/failures.md#which-errors-are-data).
- Recover from one that keeps happening with `Retry`'s `onExhausted`.
- Put cleanup for the whole run in a `try`/`finally` around `runEffect`, as for a pipeline.

A body's `finally` does not always run. It does not run when a bug or a `TimeParadox` rejects the run. In a `Parallel` where one branch threw, another branch that stops for its own reason before the rejection reaches it may still run its `catch` and `finally`, depending on timing.

A step in a body's `finally` is not supported. It runs when the body ends normally, and is refused when a step stopped the body.

It can also lose an error. Say an error is passing through the body when its `finally` reaches a step, and the flow is cancelled before that step starts: the error is gone.

#### Mistakes it catches

| Written | What happens |
| --- | --- |
| `yield step(x)`, without the star | an `EffectTypeError`: write `yield*` |
| `yield x` | an `EffectTypeError`: write `yield* step(x)` |
| `yield* x`, without `step` | the engine's `TypeError`, which on V8 becomes an `EffectTypeError` saying to write `yield* step(x)` |
| `const found = step(x)`, then `found.id` | an `EffectTypeError`: `step(...)` was used as a value |
| `step(x)` with no `yield*`, as a statement or in `if (step(x))` | an `EffectTypeError`: `step(...)` was called without `yield*` |
| `[...step(x)]` or `for (const v of step(x))` | an `EffectTypeError`: `step(...)` was iterated outside `yield*` |
| `step(db.findUser(email))` | an `EffectTypeError`: put the call in a Command |
| `effectGen(async function* () {})` | an `EffectTypeError`: write `function*` |
| `effectGen(function* (batch, options) {})` | an `EffectTypeError`: a flow takes one input, so pass one object, as in `function* ({ batch, limit })` |

In TypeScript, most of these do not compile; see [Generator flows](#generator-flows).

### A malformed flow

A flow that is not made of Effects is a bug, so it throws an `EffectTypeError` that says where, rather than returning a `Failure`.

The steps before a flow's first Command run as it is built, so a mistake in one of them is thrown by the call that builds the flow. If the first step returned a plain object, `registerUserFlow(input)` would throw:

```
Step 'validateRegistration' returned a plain object. Return Success, Failure, Command, Ask,
Retry, Parallel, or Undo: a plain value has to be wrapped, as in Success(value).
```

A mistake after the first Command makes `runEffect` reject. That covers:

- a missing `return`
- a `next` that returns a plain value
- a step or `next` written as `async` (do the awaited work in a Command instead)
- `runEffect(flow)` where `runEffect(flow(input))` was meant

The building blocks check their arguments where they are built, before their own I/O runs. Each of these throws an `EffectTypeError` there:

- `Command(db.findUser(email))`, which makes the call while the flow is built
- `Command(fn, { name })`, with the metadata in `next`'s place
- a `Parallel`, `Undo` or `effectPipe` given the wrong thing

One built inside a `next` is checked when that `next` runs.

## Running a flow

### `runEffect(effect, context?, callConfig?)`

Runs a flow and resolves with its `Success` or `Failure`. See [Which Errors Are Data](guides/failures.md#which-errors-are-data).

- `context`: what `Ask` reads, also given to every hook. Anything but an object or `null` makes `runEffect` reject with a `TypeError` before the run, and the `context` option of `recordEffect`, `replayEffect` and `timeTravel` is checked the same way.
- `callConfig`: `onStep`, `onRun`, `onBeforeCommand`, `onUndoFailed` and `onUndoStart` for this call only, added to the configured hooks, or used alone with `inherit: false`; see [Hooks](guides/hooks.md#hooks).
- `callConfig.flowName`: a string naming the run, which `onRun` receives, so a recorder's trace and a telemetry span carry it. Left out, the name is `''`. `configureEffect` refuses it, since a name belongs to one run.
- A throw from a Command's function, or an `onBeforeCommand` veto, ends the run with a `Failure` holding the error thrown; under a `Retry` that gave up, it holds `{ retryExhausted, lastError, retries }`.
- A malformed flow, or a throw from a `next` or a pure step, is a bug. The call that builds the flow throws it before the first Command, and `runEffect` rejects with it after.

#### The context

A trace records the context once, as the run starts, but `Ask` hands the flow the object you passed. A change made to it during a run reaches the live run and not the trace, so a replay sees the value as it was at the start.

So put a value that can change while a run is under way in a Command, whose result the trace records each time. A switch an operator can flip to stop a batch is one.

A context whose properties throw when read, as a lazy client's can, is left out whole, and a replay then needs one passed in.

### `configureEffect(...configs)`

Adds a layer of hooks for the whole process and returns a function that removes that layer only. See [Hooks](guides/hooks.md#hooks).

- Several configurations passed to one call form one layer.
- `configureEffect()` with no arguments removes every layer, and a call whose arguments are all `undefined` changes nothing.
- Throws a `TypeError`, before installing anything, for a configuration that is not an object, a key other than the five below (`retry` included), a hook that is not a function (`null` included), or an `onRun`, `onStep` or `onBeforeCommand` that declares more than two parameters.
- `onRun(op, run)`: wraps the whole run once, retries included. It must `await op()` and return its result; anything but a `Success` or `Failure` rejects the run with a `TypeError`. Pass `run` on to any hook it calls. `run` holds:
    - `flowName`: the run's `callConfig.flowName`, or `''`.
    - `initialInput`: what the flow was called with when `effectPipe` or `effectGen` built it, and `undefined` otherwise.
    - `context`: what `Ask` reads, `{}` when the run was given none.
- `onStep(op, step)`: wraps each Command, and each `Parallel`. It must `await op()` and return its result, and pass `step` on to any hook it calls, since a replay matches steps on `step.path`. See [What `onStep` gets](#what-onstep-gets), below.
- `onBeforeCommand(command, step)`: runs before each Command. `step` is what `onStep` gets for the same Command; pass it on to any hook it calls.
    - A hook reads the run's context as `step.context`, and one that vetoes can let an undo through by checking `step.undo`.
    - A throw vetoes the Command: the run returns a `Failure` carrying the thrown error, and `Retry` does not retry it.
    - A vetoed Command leaves no entry in a trace, so a replay of that run fails where it was vetoed; see [Errors no branch returned](#errors-no-branch-returned).
- `onUndoFailed(failure, context)`: called once for each undo that ends in a `Failure`, as it happens; see [When an undo fails](#when-an-undo-fails). `context` is what `Ask` reads. `failure` holds:
    - `name`: the Command that failed in the undo, the latest if several did. One that a later retry recovered does not count. If none failed, it is the last Command the undo ran, or `'undo'` if it ran none.
    - `path`: the undo's path, which tells two failures of one Command apart.
    - `error`: the error the undo ended with.
- `onUndoFailed` has no default. A throw from it rejects the run, unless [`observer`](#observerlisteners) built it.
- `onUndoStart(start, context)`: called once each time a boundary decides whether to start an undo, after it decides and before a started undo begins; see [Boundaries](#boundaries).
    - `start` is `{ path, started }`: a path that names the decision, which a trace keeps, and whether the undo started or was handed on.
    - A refused undo is decided again by each boundary around it, each under a path of its own.
    - It only observes. Nothing awaits it and what it returns is ignored, so it cannot delay or change a start.
    - It must be synchronous: one that returns a promise or other thenable rejects the run with a `TypeError`. A throw from it rejects the run too.
    - `recorder()` returns one, which keeps each decision for a replay.
- Every layer's `onUndoFailed` and `onUndoStart` is called, earliest first. `onBeforeCommand` hooks run in the same order, but the first to throw vetoes the Command, so the later ones are not called.
- A replay calls configured hooks only with `hooks: true`.

#### What `onStep` gets

`step` holds:

- `name`: the Command's [name](#commandnamecommand), or `'Parallel'`.
- `type`: `'Command'` or `'Parallel'`.
- `path`: the step's position in the flow, as in `0p1/0r2/0`; see [Paths](#paths).
- `attempts`: the attempt at each `Retry` around the step, outermost first, `0` for a first try. A fallback adds none.
- `branches`: the branch at each `Parallel` around it, outermost first.
- `meta`: the Command's `meta`, and `undefined` for a Command without one and for a `Parallel`.
- `context`: the run's context, the object `Ask` reads, and `{}` for a run given none. A replay's is the trace's unless `replayEffect` is given one.
- `flowName`: the run's, or `''`. A replay's is the trace's.
- `undo`: `true` for a step run as part of an undo, and absent for every other step.

For a Command:

- `op()` returns a promise, even for a synchronous function.
- Returning a value without calling `op()` answers for the Command, which is how replay works. Throwing without calling it counts as the Command failing.
- A throw after `op()` succeeded, or `undefined` in place of its value (a forgotten `return` or `await`), is a bug in the hook. The run rejects, undoing nothing, and `Retry` does not run the Command again. For a hook that only watches, use [`observer`](#observerlisteners).

For a `Parallel`, `op()` runs the branches, so a hook must call it or the run rejects with a `TypeError`. It returns the `Parallel`'s decision, as in `{ cancelled: true, branch: 0, branches: 2, settled: false }`:

- `cancelled`: whether the branches were cancelled.
- `branch`: the branch that cancelled the others, or `null` when an enclosing `Parallel` cancelled them all. It is absent when nothing was cancelled.
- `branches`: how many branches there were.
- `settled`: whether the `Parallel` was settled.
- `threw`: `true` when a branch threw.
- `failed`: the failed branches of a settled `Parallel` that collected a `Failure`, in array order, as in `[0, 2]`. A replay does not check it.
- `asked`: the branches `stopIf` was asked about, in the order it was. A replay asks in that order too. It is absent when `stopIf` was asked about none.
- `cut`: the paths where the cancelled branches stopped, for a `Parallel` that `stopIf` stopped. A replay stops them there.

### `observer(listeners)`

Builds hooks for logging, metrics and alerts, to pass to `configureEffect` or as `runEffect`'s third argument. They cannot change how a run ends. See [Logging, metrics and alerts](guides/hooks.md#logging-metrics-and-alerts).

- `onStepStart(step)`: called just before each Command and each `Parallel` runs, with what `onStep` gets as `step`.
- `onStepEnd(step, end)`: called as each Command and each `Parallel` ends. `step` is what `onStep` gets. A Command that `onBeforeCommand` vetoed never started, so neither `onStepStart` nor `onStepEnd` is called for one.
- `onRunEnd(run, end)`: called as each run ends. `run` is what `onRun` gets.
- `end` is `{ threw: false, result, durationMs }`, or `{ threw: true, error, durationMs }` for a Command that threw or a run that rejected. A run that ended in a `Failure` has it as `result`. A `Parallel`'s `result` is its decision, as `onStep`'s `op()` returns it.
- `onUndoFailed(failure, context)`: called for each undo that ends in a `Failure`, with what the hook of that name gets.
- `onError(error, source)`: required. Called with what another listener threw or rejected with, and `{ listener, context }`: the listener's name and the run's context. What it throws itself is dropped.
- A listener may be async. Only `onUndoFailed` is awaited, so the run waits for it.
- A listener is given the live values, not copies.
- Left out, a listener installs no hook. A name it does not have, or a value that is not a function, throws a `TypeError`, as does leaving out `onError`.

### Per-call hooks

Hooks passed as `runEffect`'s third argument are merged with the configured ones by the same rules. The configured wrappers run outside them, and the configured `onBeforeCommand`, `onUndoFailed` and `onUndoStart` hooks run first. `inherit: false` leaves the configured hooks out.

With configured hooks `C` and a call `K` that supplies only `onStep`:

```
                  inherit: true (default)        inherit: false

onRun             C.onRun                        (none)
onBeforeCommand   C.onBeforeCommand              (none)
onUndoFailed      C.onUndoFailed                 (none)
onUndoStart       C.onUndoStart                  (none)
onStep            C.onStep( K.onStep( cmd ) )    K.onStep
```

`recordEffect` inherits, so recording inside an application that already traces still produces spans. `replayEffect` passes `inherit: false` unless `hooks: true`.

## Recording and replay

### `recorder(options?)`

Returns `{ hooks, entries, toTrace }`: `hooks` records every step of a run, passed as `runEffect(flow, context, rec.hooks)`. Give each run its own recorder: one shared by a whole application mixes requests into one trace, which a replay refuses. `recordEffect` and the [flight recorder](#pure-effectflight-recorder) both do this for you.

- `hooks`: three hooks in one object, for `runEffect`'s call configuration or `configureEffect`. Install them together. Recording never changes a run's outcome.
    - `hooks.onStep` records each step.
    - `hooks.onUndoFailed` keeps each failed undo for the trace's `undoFailed`; see [What a trace keeps](#what-a-trace-keeps).
    - `hooks.onUndoStart` keeps each decision to start or refuse an undo, which a replay follows. Wired without it, a recorder writes a trace whose undo steps have no decision, and a replay refuses that trace.
- `entries`: the steps recorded so far, one per Command, one per `Parallel` and one per decision about an undo. A replay matches each on its `path`, the step's position in the flow.

```text
{ command, path, result, ... }                                           a Command that returned
{ command, path, threw: true, error, ... }                               a Command that threw
{ command: 'Parallel', path, result: { cancelled, branch, branches, settled }, ... }
                                                                         which branch, if any, cancelled the others, how many
                                                                         branches there were, and whether it was settled;
                                                                         and 'threw: true' in 'result' when a branch threw. A settled
                                                                         one can add 'failed' and 'cut'; see 'onStep'
{ command: 'Undo', path, result: 'started' | 'refused', ... }            whether a boundary started an undo or handed it on
{ command, path, unrecorded, ... }                                       a Command whose result or error could not be recorded,
                                                                         because 'redact' threw on it or the 'copy' failed
```

- Each entry also holds the following, which are for whoever reads the trace. A replay ignores them.
    - `startedAt`: when the step started, as an ISO time such as `'2026-12-22T14:07:28.413Z'`, to line it up with a log.
    - `durationMs`: how long it took. An `'Undo'` entry has none.
    - `meta`: the Command's [`meta`](#commandcmdfn-nextfn-meta) without its `name`, through `redact`, to tell apart steps that share a name. It is left out when there is nothing else in it, and when it could not be recorded.
- An older entry with `error` and no `threw` still counts as a throw.
- `toTrace(meta)`: the entries as a trace, copied into the form JSON stores when it is called.
    - From `meta` it takes `initialInput`, `context`, `flowName` and `version`, and `outcome` when given.
    - It adds `startedAt`, when the recorder was built, and `undoFailed`, the run's failed undos, when there were any.
    - If a Command can change the input or the context, as an ORM save that adds an id does, call it before the run as well, as `recordEffect` does.
- `options.redact(value, name, kind)`: returns what the trace stores in place of `value`. See [Keeping secrets out of a trace](guides/recording.md#keeping-secrets-out-of-a-trace).

    | What `value` is | `kind` | `name` |
    | --- | --- | --- |
    | What a Command returned or threw | `'result'` or `'error'` | the Command's name |
    | A Command's `meta` | `'meta'` | the Command's name |
    | The input or the context | `'initialInput'` or `'context'` | the same as `kind` |
    | How the run ended | `'result'` or `'error'` | `'outcome'` |
    | A failed undo's error | `'error'` | the Command that failed in the undo, else the last one it ran, else `'undo'` |

    Return `undefined` for a `'meta'` to keep it out of the trace.

- `options.maxEntries`: the most entries a trace keeps, with no limit by default; the rest are counted in `dropped`, and a replay stops at the first step the trace lacks.
- `options.stack`: record stack traces for thrown errors (off by default).
- A value is left out and marked `unrecorded` when `redact` throws on it or returns `undefined` for it, or when JSON cannot hold it. See [What a trace keeps](#what-a-trace-keeps) for what a copy keeps.
    - The mark is on the step's entry, or for the input, context and outcome in the trace's `unrecorded`, as in `{ context: 'copy' }`.
    - A replay stops there with a `ReplayError` rather than hand the flow a stand-in.
    - An error `redact` returns `undefined` for is recorded as a throw with nothing to show.

#### What `redact` gets

`redact` gets a copy in the form the trace stores, so changing it in place is safe. What it returns is stored in that form too.

A thrown `Error` arrives as a plain object holding its `name`, `message` and own fields, and any object returned for it replays as an `Error`.

### `recordEffect(effect, options?)`

Runs a flow for real while recording, returning `{ result, trace }`. It is for tests and scripts. To record an application without changing call sites, use the [flight recorder](#pure-effectflight-recorder), which gives each run its own recorder.

- It accepts `recorder` options plus `context`, `flowName`, `version` and `recordOutcome`.
- The trace holds the flow's input when `effectPipe` or `effectGen` built it, so `timeTravel` can build the flow again.
- Without a `context`, the trace records the empty one the run gets, which `redact` is not handed.

- `options.recordOutcome` (default `true`): store how the run ended in the trace's `outcome`, as `{ type: 'Success', value }` or `{ type: 'Failure', error }`, through `redact`; `false` leaves it out. An error in it keeps no stack. See [Checking that a replay ends the same way](guides/time-travel.md#checking-that-a-replay-ends-the-same-way).
- A run whose own code throws makes it reject without a trace. The flight recorder keeps the trace of such a run; see [`pure-effect/flight-recorder`](#pure-effectflight-recorder).

### `replayEffect(effect, traceOrResolver, options?)`

Runs a flow with each Command answered from a trace instead of run, and returns `{ result, unreached }`: the flow's outcome, and the recorded steps it never asked for. See [Time-Travel Debugging](guides/time-travel.md#time-travel-debugging).

- For a trace that recorded its outcome, it also returns `changed`: `null` when the replay ended the same way, else `{ path, recorded, replayed }`. That is the first place the two differ, such as `$.value[0].slot`, and the value each holds there.
    - The replay's outcome is recorded as the trace's was, and both are compared as JSON. One it cannot copy differs at `$`.
    - A trace that recorded none, its bare entries, and a resolver get no `changed`.

- A flow that no longer matches the trace ends in a `Failure` whose `error` is a `TimeParadox`, or a `ReplayError` for a step the trace lacks. Neither is thrown, so a test checks `error.name`.
    - In TypeScript, a result's error includes `Error`, which both are, so cast it directly, as in `result.error as ReplayFault`. `ReplayFault` types `name` and the fields locating the stop, such as `path`.
- A malformed trace rejects with a `ReplayError`.
- So does a trace with paths that holds an undo's steps but no decision to start it. The error names the undo's path and `onUndoStart`: the recorder was wired without its `onUndoStart`. Record the flow again with the recorder's `hooks` installed.
- A Command with no name, neither `meta.name` nor a function name, stops the replay in a `Failure` holding a `ReplayError` with its `path` and `command: 'anonymous'`, with a trace or a resolver; see [`Command`](#commandcmdfn-nextfn-meta).
- `traceOrResolver`: a trace, its bare entries, or a resolver: a function that answers each step with `{ result }`, `{ error }`, or `undefined` for a step it has no record of. See [Testing a whole flow](guides/testing.md#testing-a-whole-flow) and [Replaying from your own storage](guides/time-travel.md#replaying-from-your-own-storage).
- Any other answer from a resolver, `null` included, or a throw from it, rejects the replay. With a resolver, `unreached` is absent.
- A resolver is also asked about each `Parallel`, with `step.type` set to `'Parallel'`.
    - Answering with the recorded cancellation as `{ result }` replays it as production decided. A recorded decision whose number of branches or `settled` differs from the flow's is a `TimeParadox`.
    - Answering `undefined` or `{ error }` replays it by timing.
- A resolver is also asked whether each boundary starts an undo, with `step.name` set to `'Undo'` and `step.type` to `'UndoStart'`.
    - `step.live` is what a live run would decide there: `'started'`, or `'refused'` in a branch already cancelled.
    - Answer `{ result: 'started' }` or `{ result: 'refused' }`. Any other outcome stops the replay with a `ReplayError`.
    - `undefined` stands as a refusal where a live run would refuse too. Otherwise it stops the replay with a `ReplayError`, or decides as a live run would under `onMissing: 'execute'`.
- Neither an undo decision nor a `Parallel`'s advances `step.index` or reaches `onResolved`.
- `options.context`: the context for `Ask`, by default the one the trace recorded.
    - A resolver has none, so pass one if the flow reads `Ask`. A replay that reaches an `Ask` with no context, from a resolver or a trace that recorded none, stops with a `ReplayError`.
    - A trace whose context could not be recorded refuses to replay without one.
- `options.onMissing`: `'throw'` (default) stops at a step the trace lacks; `'execute'` runs its Command for real, so use it only where Commands reach test doubles or only read.
- Three things stop a replay even under `'execute'`:
    - A trace that dropped entries refuses it.
    - A flow that changed shape stops at a `TimeParadox`, as when a Command is newly wrapped in `Retry` or moved into a new `Parallel` branch.
    - An attempt past the last one the trace recorded for its `Retry` never runs live. It is a `TimeParadox` when the trace holds the fallback Command the `Retry` gave up to. Otherwise it is a `ReplayError`, since a hook that vetoed that attempt leaves the same trace.
- `options.fastRetry` (default `true`): strip `Retry` delays.
- `options.hooks` (default `false`): run the replay inside the configured hooks, a configured recorder included, so they see the replayed steps. Off, a replay cannot reach a telemetry backend or a trace sink.
- `options.onResolved(step, outcome)`: observes each replayed step. A throw stops the replay, and `replayEffect` rejects with it; it never changes an outcome.
- `options.redact(value, name, kind)`: masks the replay's outcome before it is compared, as the recorder's `redact` masked the trace's. Pass the recorder's where it masks a value the flow built itself rather than one a Command returned. A throw rejects the replay.
- A trace whose entries have no `path`, written by hand or recorded before paths existed, is matched in order, and a Command inside a `Parallel` is refused with a `ReplayError`. Outside every `Parallel` nothing is cancelled, so such a trace starts every undo.

#### What ends a replay

A step the trace lacks ends the replay in a `Failure` holding a `ReplayError`. A trace lacks a step that:

- comes after the end of the recording
- a hook vetoed in production
- the recorder dropped under `maxEntries`
- was in flight when the run's process was killed

An empty `unreached` catches a removed step only when it is the last one the flow reaches. Remove a step from the middle and every later step moves to a different path. The replay then stops at a `TimeParadox`, and `unreached` lists the steps it never got to.

#### How errors come back

A replayed `Failure` compares equal to the recorded one when the Command threw a plain `Error`. It comes back with its message, name, cause, custom properties and an `AggregateError`'s list of errors, even a `name` or `cause` set after it was created.

An `Error` anywhere else in a recorded value comes back the same way, without its stack: one a Command returns inside its result, one in a thrown error's property, and the last error of a `Retry` that gave up, in the trace's `outcome`.

An error of any other class, built-in ones included, comes back as a plain `Error` carrying that class's name. So `deepEqual` from `node:assert/strict` refuses the replayed `TypeError` that `fetch` rejects with when the network fails. Where a Command can throw one, compare `error.name` and `error.message` instead.

#### Timing

A stale read replays exactly. Two kinds of race do not:

- **Between two requests,** because a trace records one flow.
- **Between branches that share state,** because branches replay with the results they saw, not the order they ran in.

A cancelled generator branch can stop one step later in a replay; see [Replaying a cancelled `Parallel`](#replaying-a-cancelled-parallel).

### `timeTravel(flowFn, traceLog, options?)`

Replays a trace and prints it as a tree of the flow, with each Command under the `Parallel` branch or `Retry` attempt it ran in. Returns `{ result, unreached }`, as `replayEffect` does for a trace.

Each Command's line has its recorded `meta`, when it has any, and its duration to a tenth of a millisecond (`<0.1ms` for a faster step).

- Names any recorded steps that were never reached.
- For a run that never ended, as [`unfinishedRuns`](#the-journal) rebuilds one, it lists the Commands in flight, marks each one the replay reaches as `was in flight`, and says that the replay stopped where the recording does.
- Warns when the trace's `version` differs from `options.version`, and when steps are named `'anonymous'`.
- Refuses a trace whose input could not be recorded, since the flow is rebuilt from it.
- `options.context` overrides the trace's; `options.log` replaces `console.log`; `options.redact` is passed to `replayEffect`.
- For a trace that recorded its outcome, its last line says whether the replay ended the same way, or the first place it differs, and it returns `changed` too.

### `pure-effect/flight-recorder`

The flight recorder, a second entry point, records every run of an application with one recorder per run: `import { enableRecording, recordingHooks, unfinishedRuns } from 'pure-effect/flight-recorder'`. For one run in a test or a script, use `recordEffect`.

It needs `AsyncLocalStorage` from `node:async_hooks`, so it runs in Node, Deno, Bun, and Cloudflare Workers with `nodejs_compat`, not in a browser.

- `recordingHooks(options?)`: returns the configuration that records each run, to pass to `configureEffect` beside your other hooks.
- `enableRecording(options?)`: installs that configuration, and returns a function that removes it.
- `unfinishedRuns(events)`: rebuilds the runs that never ended from what `journal` wrote. See [The journal](#the-journal).

Options, each optional:

- `sink(trace, kept)`: receives each kept trace, to write to S3 or a database, and why it was kept, as `{ kind, baseline }`. Hand slow writes to a queue rather than awaiting them inside a request.
- `keep(result, run)`: decides which runs reach the sink, from the outcome and `run`, which is `{ flowName, kind, entries, undoFailed }`, in place of `sample`'s defaults. See below.
- `sample`: stores a share of each kind of run, and a baseline of successful runs, in place of `keep`, as `{ undoFailed, threw, failed, succeeded, perMinute, baseline, flows }`. See below.
- `redact`: scrubs every value before it enters the trace, as `recorder`'s does.
- `maxEntries`: caps a trace's length, 500 by default.
- `stack`: records stack traces for thrown errors.
- `recordOutcome` (default `true`): stores how each run ended in its trace, as `recordEffect`'s does, so a replay can say whether it ends the same way; `false` leaves it out.
- `version`: a commit or build id attached to each trace, so `timeTravel` warns when it replays a trace against another build.
- `journal(event)`: receives each step of every run as it starts and as it ends, to append to a file, so a process that is killed leaves behind what its runs were doing. Off by default. See [The journal](#the-journal).
- `onSinkError(error, run)`: receives an error thrown by `keep`, `sink` or `onUndoFailed`, and the first one `journal` throws in a run. Defaults to `console.error`.
    - `run` is `{ flowName, context }`: the run's name, `''` for one with none, and the context it ran with, to find the request by.
    - That context is the live object, not the trace's copy, so `redact` has not seen it.
- `onUndoFailed(failures, run)`: receives a run's failed undos, as `{ name, path, error }`, and the run, as `onSinkError` gets it. It is called once for each run that had any, whether its trace is kept or not.
    - The hook receives the live errors. The default, `console.error`, prints them as the trace keeps them, after `redact`.
    - A throw from it goes to `onSinkError`.
- `onWarning`: receives a warning, once per flow, about a kept trace that will not replay as recorded, about a `journal` that returns a Promise, and once about a run with no `flowName`. Defaults to `console.warn`.

What the flight recorder does with each run:

- **Which runs it keeps.** By default it keeps the runs below and discards the rest after holding them in memory. These are `sample`'s defaults.
    - A run that ended in a `Failure`.
    - One in which a Command threw, even if it then succeeded on a retry or a fallback.
    - One in which an undo failed.
    - One in which a settled `Parallel` collected a `Failure`. It counts as failed, though it ends in a `Success`, since its decision lists the branches that failed.
    - A baseline of successful runs: the first of each flow, then one an hour.
- **Choosing yourself.** `keep(result, run)` decides instead, and keeps no baseline. Return `true` to keep everything. One declaring more than two parameters throws a `TypeError` when the hooks are built. `run` holds:
    - `flowName`: the run's name, `''` for a run with none.
    - `kind`: the run's kind, as `sample` counts it.
    - `entries`: its trace's entries.
    - `undoFailed`: its failed undos, `[]` for none.
- **A share of them, with `sample`.** `sample` takes the place of `keep`, and giving both throws. See [Storing fewer traces](guides/recording.md#storing-fewer-traces).
    - Each run is one kind: `undoFailed` when an undo in it failed, else `threw` when a Command in it threw or the flow's own code did, whatever the run ended in, else `failed` when it ended in a `Failure` or a settled `Parallel` in it collected one, else `succeeded`.
    - `undoFailed`, `threw`, `failed` and `succeeded` are each the share of that kind to store, a number from 0 to 1. Left out, they are 1, 1, 1 and 0.
    - A share is counted for each flow and kind, not picked at random: the first run is stored, then each run that brings the stored share back up, so `0.1` stores the first, the eleventh, and so on.
    - `baseline` is the minutes between stored successful runs of a flow, a whole number from 1, `60` by default. `Infinity` stores only the first, and `false` none. See [Keeping a baseline of successful runs](guides/recording.md#keeping-a-baseline-of-successful-runs).
        - The first successful run of each flow is stored at once, and then the first after `baseline` minutes have passed since the last one stored.
        - Any stored success restarts the wait, whichever rule stored it, so a `succeeded` share counts toward it.
    - `perMinute`, a positive integer, is the most traces one flow stores in a minute, of every kind together. It applies after the shares and the baseline, the minute starts at the first trace stored, and there is no cap by default. A baseline it refuses stays due.
    - `flows` holds the same six keys for one flow, by its `flowName`, and replaces only the keys it names. A run with no name is the flow `''`.
    - A key set to `undefined` keeps its default. Any other value a key cannot use, and a key `sample` does not have, throws a `TypeError` as the hooks are built.
    - Each call to `recordingHooks` or `enableRecording` keeps its own counts and clocks, so each process counts for itself.
- **Why it kept a trace.** `sink`'s second argument is `{ kind, baseline }`. `kind` is the run's kind, as `sample` counts it, under `keep` too. `baseline` is `true` only for a successful run stored as its flow's baseline rather than by a share or by `keep`.
- **When your own code throws.** A `TypeError` after an API changed the shape of its response, say, makes the run reject. `keep` is offered a `Failure` carrying the thrown error, so by default its trace is kept, and replaying it reproduces the throw.
- **When a step before the first Command throws.** It runs when the flow is built, outside `runEffect`, so its throw reaches no hook and is not recorded. That run did no I/O, so its input reproduces it.
- **What a trace holds.** `redact` runs before anything enters the trace, including the stored `initialInput` and `context`. Everything is in the form JSON holds, so the sink can write it to S3 or a database column with `JSON.stringify`.
- **What it leaves out.** A value `redact` throws on, or one JSON cannot hold, such as a `BigInt`, is left out and marked `unrecorded`, and a replay stops there.
- **How long a trace gets.** `maxEntries` caps how many entries it holds and reports the overflow as `dropped`. A capped trace replays only up to the first step it lacks.
- **How big each value is.** Nothing limits it: a Command's result is stored whole. `redact` can store a smaller value in its place; see [Keeping traces small](guides/recording.md#keeping-traces-small).
    - A replay hands the steps that smaller value, so it must keep every field a later step reads.
    - `redact` must not throw on a malformed value, since a value it throws on is left out and a replay stops there.
    - A flow whose outcome holds the result needs its `'outcome'` trimmed the same way, or `assertReproduced` reports the difference.
- **When storage fails.** If `keep` or the sink throws, for example because storage is unreachable, the run keeps its own outcome and the error goes to `onSinkError`, which defaults to `console.error`.
- **What it warns about.** It warns through `onWarning`, once per flow, when it keeps a trace that:
    - has no input
    - was capped
    - holds values, or an outcome, it could not record
    - has steps named `'anonymous'`
- **Runs with no `flowName`.** It also warns once about any run, kept or not, that has no name. Every unnamed run shares the name `''`, and with it a bucket for `sample`'s shares, the baseline and `perMinute`.

Build the outermost flow with `effectPipe` or `effectGen`, because the flight recorder gets the input only for a flow one of them built. A flow that starts with a bare `Command`, `Ask`, `Retry`, or `Parallel` records no input, and `timeTravel` would rebuild it from `undefined`.

A one-step pipeline is enough, as in `runEffect(effectPipe(loadProfile)(userId))`.

The flight recorder warns through `onWarning`, which defaults to `console.warn`, the first time it keeps a trace with no input, and `timeTravel` warns when it replays one.

A flow that takes no input, such as a nightly job, gets the flight recorder's warning too. The recorder sees only that the input is missing, not why, so ignore the warning there. `timeTravel` can tell, and does not warn about such a flow.

The flight recorder takes the context as the run starts, so a run that stops before its first Command, such as one a permission check refuses, still records it.

### The journal

The sink gets a trace once its run has ended, so a run whose process was killed, or that hangs, never reaches it. `journal` is handed the same steps while the run goes on. [Seeing what a crashed run was doing](guides/recording.md#seeing-what-a-crashed-run-was-doing) shows it writing to files.

- Every event has `event`, its kind; `run`, an ID the flight recorder gives the run; and `at`, the time as an ISO string. The kinds are:
    - `'run'`: a run started. `trace` holds its `flowName`, `version`, `initialInput` and `context`.
    - `'start'`: a step is about to start, a Command or a `Parallel`, with its `command` and `path`, and the Command's `meta` as its entry in the trace holds it.
    - `'entry'`: a step ended, or a decision to undo was made. `entry` is what the trace holds for it.
    - `'dropped'`: the step at `path` ended, and `maxEntries` kept it out of the trace.
    - `'undoFailed'`: an undo failed. `failure` is what the trace holds for it.
    - `'end'`: the run ended, whatever it ended in, and its sink, if its trace was kept, has finished.
- Every value in an event has been through `redact`, and is in the form JSON holds.
- It is called for every run, including those `keep` or `sample` then discards.
- It must be synchronous, since a write still pending when the process dies is lost. One that returns a Promise gets a warning through `onWarning`, once per flow.
- A throw from it changes nothing about the run. The first in each run goes to `onSinkError`, and the later events are still handed to it.
- A Command an `onBeforeCommand` hook vetoes has no `'start'`, as it has no entry.

`unfinishedRuns(events)` takes the journal's lines, or the events themselves, in the order they were written, and returns a list of `{ run, startedAt, trace, inFlight }`, one for each run with no `'end'`:

- `trace` holds the steps that ended, as a trace for `timeTravel` or `replayEffect`.
    - The replay stops with a `ReplayError` at a step in flight, saying that it was, or at the first step the run had not started.
    - It has no `outcome`, since the run had none. It holds `inFlight` too, so a trace stored on its own still says that its run never ended.
- `inFlight` lists each step that started and has no entry, as `{ command, path, startedAt }`, with the Command's `meta` when there is one. It may or may not have taken effect. It is empty for a run stopped between steps, or while its sink was storing its trace.
- A run still going in a live process looks the same as one that died, so tell them apart by the process that wrote the journal, or by `startedAt`.
- A line that is not a journal event is skipped, such as one cut short as the process died. A run whose first line is missing is still listed, with no input or context, so `timeTravel` refuses its trace.
- One string in place of the lines throws a `TypeError`.
- Don't pass its trace to a replay with `onMissing: 'execute'` to finish the run. The replay would run the step in flight again, and would hand the steps after it values `redact` has masked.

### What a trace keeps

A value is copied into the form JSON stores when it is recorded, and again each time a replay hands it to the flow. So neither a later step nor a replay can change what the trace says, and a replay from memory gets what a replay from storage gets.

The copy keeps values but not classes:

| Recorded                                 | Replayed as                                                        |
| ---------------------------------------- | ------------------------------------------------------------------ |
| a money object or a database entity      | a plain object, without its methods                                |
| a `Date`                                 | a string                                                           |
| a `Map` or a `Set`                       | `{}`                                                               |
| a `Buffer`                               | `{ type: 'Buffer', data }`                                         |
| `undefined` in an array                  | `null`                                                             |
| `NaN` or `Infinity`, but not in a result | `null`                                                             |
| an error returned inside a result        | a plain `Error` with its message and own fields, without its stack |

A trace keeps each decision to start or refuse an undo as an entry, `{ command: 'Undo', path, result: 'started' | 'refused' }`, which a replay follows. It holds none of your values, so `redact` never sees it, and it counts toward `maxEntries`.

A decision is recorded wherever a boundary rolls back. A run that rolls back nothing records none, and a run that ends in a `Success` records one for each `Retry` attempt or settled branch that rolled back.

A trace also keeps the run's failed undos, when there were any, as `undoFailed`: a list of `{ name, path, error }`. Each error is copied and passed through `redact`, or left out, with `unrecorded` in its place, when it could not be. A replay ignores the list.

A reference back to an object the value is inside of, as between an HTTP client's request and response, is cut.

A value JSON cannot hold at all, such as a `BigInt` or an object whose getter throws, is left out of the trace and marked `unrecorded` before `redact` sees it. So a context holding a lazy client is left out whole.

A Command's result that holds `NaN` or `Infinity` anywhere is left out the same way, because JSON would turn it into `null` and the flow could decide differently. A replay stops at that Command. To keep the rest of a large result, return only the fields the flow needs.

## Testing

### `pure-effect/testing`

Helpers for tests, with any test runner: `import { answers, assertCommand, assertReproduced, assertStep, everyRun } from 'pure-effect/testing'`. See [Testing a whole flow](guides/testing.md#testing-a-whole-flow).

- `assertStep(step, type)`: returns `step` when its `type` is `type`, typed as that kind of step. Otherwise throws an `AssertionError` with `expected` and `actual`, which test runners show as a diff.
    - A `Failure` in its place is named with its error.
    - Asked for a `Failure`, it also throws for one holding a `ReplayError` or a `TimeParadox`, since that is a replay that stopped, not the flow's own failure.
- `assertCommand(step, name)`: returns `step` when it is a Command whose `commandName` is `name`, typed as a Command. Otherwise throws an `AssertionError`.
- `answers(table)`: returns a `Resolver` for `replayEffect`. `table` maps each Command name to one of:
    - `{ result }` or `{ error }`, given every time
    - a non-empty list of them, given in turn
    - a function `(step) => outcome | undefined`
- A replay runs a rollback with no I/O too, so a table for a run that fails answers its undo steps as well. An undo step it does not answer stops the replay at a `ReplayError`.
- A Command the table does not name gets `undefined`, which ends the replay with a `ReplayError`. A `Parallel` asks about its decision under the name `'Parallel'`, which a table leaves out, so its branches run as written.
- A boundary asks whether it starts an undo under the name `'Undo'`.
    - A table that does not name `'Undo'` answers with `step.live`, what a live run would decide. It starts the undo, except in a branch already cancelled, which leaves it to the boundary around it.
    - A table that names `'Undo'` answers every decision from that entry, such as a function of `step.path`.
- The table is copied as it is built. An entry of any other shape, such as a plain value, throws a `TypeError` there.
- `asked()`, on the Resolver `answers` returns, lists `{ name, path }` for every Command the replay asked about, undo steps included, so a test can check that a refund was or was not asked for. Each call returns a fresh copy.
    - It lists no decision about an undo.
    - Inside a `Parallel` the order is the order steps finished in, so check membership or paths there.
- `names()`, on the same Resolver, returns the names of the Commands `asked()` lists, in the same order, as a fresh array each call: `answer.names()` in place of `answer.asked().map((asked) => asked.name)`.
- `unused()`, on the Resolver `answers` returns, lists each answer the replay never asked for: `'cmdX: never asked for'` for an entry never reached, and `'cmdX: 1 of 2 answers left'` for a list not used up. It returns `[]` when every answer was used.
- `assertReproduced(replay)`: returns `replay.result` when a replay of a trace reproduced the run. That means it stopped at no `TimeParadox` or `ReplayError`, `unreached` is empty, and `changed` is `null`. See [Checking that a replay ends the same way](guides/time-travel.md#checking-that-a-replay-ends-the-same-way).
    - Otherwise it throws an `AssertionError` naming the first of those that failed. For an outcome that changed, `expected` and `actual` hold the recorded and replayed values.
    - A trace recorded with `recordOutcome: false` fails it, and what a replay from a resolver returns throws a `TypeError`.
- `everyRun(flow, options)`: replays `flow` once for every combination of the outcomes its Commands can have, with no I/O, hands each run to `check`, and returns `{ runs }`, the number of runs. See [Checking every way a flow can fail](guides/failures.md#checking-every-way-a-flow-can-fail). Its options:
    - `outcomes`: maps each Command name to a non-empty list of `{ result }` and `{ error }`. The list means any of these, where a list given to `answers` means these in turn. A Command asked for several times, as under a `Retry`, takes any of them each time.
    - `check({ result, asked })`: called for each run, and awaited. It throws when the rule is broken.
        - `result` is the run's `Success` or `Failure`.
        - `asked` lists `{ name, path, outcome }` for every Command, undo steps included, where `outcome` is the very object listed in `outcomes`. Inside a `Parallel` the order is the order steps finished in.
        - One that returns `true` or `false` is refused with a `TypeError`, since what it returns is ignored.
    - `context`: the context for `Ask`, required when the flow reads one.
    - `maxRuns`: the most runs a flow may have, 10,000 by default.
- `everyRun` tries runs in order of how many outcomes differ from the first listed, and stops at the first that breaks the rule. It throws an `AssertionError` when:
    - `check` threw, the run rejected, or the run stopped at a `ReplayError`, as for a Command `outcomes` does not name. The error names the run's steps, and its `cause` is what was thrown, or the `ReplayError`.
    - The flow has more than `maxRuns` runs.
    - No run asked for a Command in `outcomes`.
    - The flow asks for a different Command when given the same answers.
- `everyRun` starts each undo as a live run would, and tries one finishing order for a `Parallel`'s branches. Every run gets the same flow and the same outcome objects, so a step that changes its input or an answer in place changes them for the later runs.
- A step handed to any `Resolver` carries `branches`: the branch taken at each `Parallel` on its path, outermost first. Branch `i` is the `i`th effect given to that `Parallel`. A step outside any `Parallel`, as in a generator flow's `for` loop, has none.

## TypeScript

### Typing what a Command returns

To type what a Command's function returns, such as a JSON response, write the function's result type, as in `Command((): Promise<User | null> => fetchJson(url), next)`.

`Command<User | null>(…)` also compiles, but avoid it. With some type arguments given, TypeScript infers none of the others, so that Command's errors are typed `unknown`, which hides the rest of the union.

### A result's error

- `runEffect`, `recordEffect` and `replayEffect` type a `Failure`'s error as the union the flow's steps declare plus `Error`, for what a Command's function threw or an `onBeforeCommand` veto threw. A settled `Parallel` types each outcome's error the same way. A step's own `Effect<T, E, Ctx>` keeps only `E`.
- `result.error instanceof Error` narrows to `Error`, and its other side to the declared union, so the check comes before reading a field of a domain error. A domain error shaped like an `Error`, with a `name` and a `message`, stays on the union's side.
- A domain error that is a class extending `Error` lands on the `Error` side too, so check for it with its own `instanceof` first.
- A thrown value that is not an `Error`, as `throw 'boom'` is, is typed `Error` but fails the check at runtime, so throw `Error`s.
- Under a `Retry`, a throw becomes `RetryExhaustedError` once the attempts run out, so an `Error` there comes from an `onBeforeCommand` veto.

### Literals in `Success` and `Failure`

`Failure` keeps a literal exactly as written, but `Success` widens it, as TypeScript does for any object: `Success({ status: 'queued' })` holds a `status` of type `string`. A later step that tells values apart by such a field then refuses it, often several steps from where the value was built.

So give the type where you build the value, as in `Success<Queued>({ status: 'queued', jobId })`.

### `effectPipe`'s length

`effectPipe` is typed for up to 20 steps. A pipeline is itself a step, so a longer one nests, which is usually easier to read anyway: `effectPipe(effectPipe(s1, s2), effectPipe(s3, s4))`.

### Context

Every step's context counts, so a pipeline needs all the contexts its steps read, even when the first step reads none, and a `Parallel` needs every context its branches read.

- `runEffect` requires a context whenever the flow reads one, since the flow would otherwise get an empty object. Left out, it is reported as TypeScript's `Expected 2-3 arguments, but got 1` (`Expected 2 arguments` from `recordEffect`), which means the context is missing.
- It checks one passed as a variable as it checks one written in place, so a variable whose type lacks a field the flow reads does not compile.
- `recordEffect`, `replayEffect` and `timeTravel` check a context the same way. `replayEffect` given a resolver requires one, since a resolver holds none.

Name the context `Ask()` reads as `Ask<AppContext>()`.

Given a function, `Ask`'s first type argument is the value instead, so `Ask<AppContext>((ctx) => ...)` types `ctx` as `unknown` and reports `'ctx' is of type 'unknown'`. Annotate the parameter, `Ask((ctx: AppContext) => ...)`, and the rest is inferred. Or give all three: `Ask<Value, Error, AppContext>`.

### Generator flows

These do not compile:

- `yield* x` without `step`
- a bare `yield` of an Effect, whose error ends by naming `yield* step(effect)`
- reading a property of a step
- an `async function*`

These compile, and fail when they run:

- `yield step(x)` without the star
- returning a step or a Promise, so that a generic helper returning a value of its type parameter compiles too

A body that returns an untyped value keeps its steps' errors.

### Walking a flow in a test

For a step that returns its Command directly, as in `ensureEmailAvailable(input).next(found)`, `next` is checked against what the Command's function returns. So where [Testing Without Mocks](guides/testing.md#testing-without-mocks) passes `{ id: 1 }` for a user that was found, a TypeScript test passes a whole user, of the type `db.findUser` returns.

A Command reached any other way, by walking the whole flow or through an `Ask`'s `next`, accepts any value, since its type does not say which Command it is.

## Limitations

- **`Retry` repeats everything it wraps, including a Command's `next`.** Commands that already succeeded run again, and a retried Command whose `next` continues the flow repeats the rest of the flow with it. See [what an attempt runs again](#what-an-attempt-runs-again).
- **Cancelling a `Parallel` branch cannot stop a call already running.** A cancelled branch starts no new Commands, but a function that ignores its `AbortSignal`, or is never given one, runs to the end. See [cancellation and the signal](#cancellation-and-the-signal).
- **Inside a `Parallel`, a Command's function that takes a parameter without a default value gets the `AbortSignal` in it.** So `Command(listUsers)`, where `listUsers(page)` treats `page` as optional, gets the signal as its page. Wrap it, as in `Command(() => listUsers())`; see [cancellation and the signal](#cancellation-and-the-signal).
- **`redact` covers a trace, not a result.** A `Failure` holds the full error, and an error can quote what a Command sent, as a database's duplicate-key error quotes the key. Keeping it out of your logs is up to you.
- **An undo runs when anything later in the run fails, not only its own step.** If publishing an event fails the run once a booking is saved, it undoes the booking. Wrap the work up to that point in `Final`; see [when undos run](#when-undos-run) for two other ways.
- **An `Undo` wraps everything in its step, a Command's `next` included.** Once that step succeeds, only its own undo is kept, so an `Undo` started from the `next` is dropped. Continue in a later step instead; see [boundaries](#boundaries).
- **A run that rejects, or that a crash stopped, undoes nothing more.** A bug in a step or an undo stops the rollback where it is, so a saved booking stands. Undo such runs from a [recovery job](guides/failures.md#a-recovery-job-for-runs-that-rejected), with the same undo steps.
- **Replay checks the path, not the values.** Every result comes from the recording, so a replay cannot check a fix that changes what a flow computes. See [What a replay cannot check](guides/time-travel.md#what-a-replay-cannot-check).
- **A trace keeps data, not objects.** A class instance loses its methods, a `Date` becomes a string, and a thrown error comes back as a plain `Error`; see [what a trace keeps](#what-a-trace-keeps).
- **Deciding by an error's class goes wrong in a replay.** Check `error.name` or `error.code`, not `instanceof`. Otherwise:
    - a `retryIf` gives up where the run tried again
    - a `stopIf` stops the replay with a `TimeParadox` where the run stopped its batch
    - an undo can ask for a step the run skipped
- **A step before the first Command must not change its input.** That step runs as the flow is built, before the trace records the input. So one that does `input.count++` leaves the trace holding the changed input. Return a new value instead.
- **A replay reproduces what one flow saw, not when it happened.** See [timing](#timing).
- **Configuration and recording belong to one copy of the library.** Two copies in one process share no hooks. A flow built with one copy and run with another records no input, so its trace cannot be replayed.
    - Two versions in the dependency tree, a linked package beside an installed one, and a worker thread each give you a second copy.
    - `import` and `require()` load the same copy.
