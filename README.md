# Pure Effect

[![npm version](https://img.shields.io/npm/v/pure-effect)](https://www.npmjs.com/package/pure-effect) [![CI](https://github.com/aycangulez/pure-effect/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aycangulez/pure-effect/actions/workflows/ci.yml) [![node](https://img.shields.io/node/v/pure-effect)](https://www.npmjs.com/package/pure-effect) [![license](https://img.shields.io/npm/l/pure-effect)](https://github.com/aycangulez/pure-effect/blob/main/LICENSE)

**Pure Effect** records what your business logic did in production and replays it anywhere: time-travel debugging for JavaScript and TypeScript, with zero dependencies. And because your business logic becomes plain data, you can test it without mocks.

- Test flows without mocks, and replay production failures the same way
- Read request values, such as the tenant, from any step with `Ask`, without passing them along
- Built-in retry, and parallel execution that cancels the other branches on the first failure
- Undo earlier steps when a later one fails, with `Undo` and `Final`
- OpenTelemetry-ready via lifecycle hooks, with a reference integration to copy
- Zero dependencies, about 18 KB minified and gzipped
- Works in JavaScript on Node 22 or later, and in TypeScript 5.1 or later (full generics, bundled `.d.ts`)

## Table of Contents

- **Getting started:** [Installation](#installation) · [The Core](#the-core) · [Quick Start](#quick-start) · [Coming from async/await](#coming-from-asyncawait) · [Writing Flows as Generators](#writing-flows-as-generators) · [Testing Without Mocks](#testing-without-mocks) · [Rules for Writing a Flow](#rules-for-writing-a-flow)
- **Building flows:** [Passing Runtime Context](#passing-runtime-context) · [Retrying Transient Failures](#retrying-transient-failures) · [Undoing Work When a Flow Fails](#undoing-work-when-a-flow-fails) · [Running Effects in Parallel](#running-effects-in-parallel) · [Composing Larger Flows](#composing-larger-flows) · [Writing Loops](#writing-loops) · [Handling Failure](guides/failures.md) · [TypeScript](guides/typescript.md)
- **Recording and replay:** [Time-Travel Debugging](guides/time-travel.md) · [Recording in Production](guides/recording.md) · [Hooks](guides/hooks.md) · [Guardrails](guides/hooks.md#guardrails) · [Tracing with OpenTelemetry](guides/hooks.md#tracing-with-opentelemetry)
- **Reference:** [Why Pure Effect](#why-pure-effect) · [Limitations](#limitations) · [REFERENCE.md](REFERENCE.md): the API and the exact rules

The sections under Getting started are enough to write and test a flow in an afternoon, and you can come back to the rest when a flow needs it. The one exception is undo: before a flow that charges a card or books something goes live, read [Undoing Work When a Flow Fails](#undoing-work-when-a-flow-fails), because its rules decide what a failed run leaves behind.

If everything a flow writes is in one database, you may not need undo at all: make the writes in one Command, as a single database transaction. The database then undoes them together if one fails, even after a crash, which `Undo` can't do. `Undo` is for work spread over several services.

## Installation

```
npm install pure-effect
```

## The Core

Every flow is built from these:

| Piece | What it is |
| --- | --- |
| `Success(value)` | A step that succeeded, carrying its value on to the next step. |
| `Failure(error)` | A step that stops the flow, carrying its error to the caller. |
| `Command(cmd, next)` | A call to make, and a function that turns its answer into the next step. |
| `effectPipe(...)`, `effectGen(...)` | Join steps into a flow: as a pipeline, or written like `async` code with `yield* step(...)`. |
| `runEffect(flow)` | Runs the flow, the only place the calls are made, and returns a `Success` or a `Failure`. |

Everything else builds on these: `Ask` reads request values, `Retry` and `Parallel` wrap steps, `Undo` pairs a step with the step that undoes it, and recording and replay watch `runEffect` make its calls.

## Quick Start

Six steps take you from a plain `async` function to a tested flow you can replay, with user registration as the example.

The examples are in JavaScript; if you use TypeScript, [TypeScript: Typed Errors and Context](guides/typescript.md#typescript-typed-errors-and-context) shows how to type a flow's errors and context.

**1. Describe each call as a Command.** A Command holds a call to make and a `next` function that turns the call's answer into the next step. Building a Command doesn't make the call; it only describes it.

```js
import { Success, Failure, Command, Retry, effectPipe, effectGen, step, runEffect } from 'pure-effect';

// Name each Command's function: traces, replay and telemetry refer to the Command by it.
const ensureEmailAvailable = (input) => {
    const cmdFindUser = () => db.findUser(input.email);
    const next = (found) => (found ? Failure('Email already in use.') : Success(input));
    return Command(cmdFindUser, next);
};

// With no next function, the result passes straight through.
const saveUser = (input) => {
    const cmdSaveUser = () => db.saveUser(input);
    return Command(cmdSaveUser);
};
```

Keep a Command's function to that one call. Tests never run it, so anything else you put in it goes untested.

You can also name a Command where you build it, which saves the separate `const`: `Command(() => db.saveUser(input), { name: 'cmdSaveUser' })`. When there is a `next`, the name goes third: `Command(() => db.findUser(input.email), next, { name: 'cmdFindUser' })`.

**2. Join the steps into a flow.** A step with no I/O simply returns `Success` or `Failure`, and `effectPipe` hands each step the value the previous one produced.

```js
// Pure. No I/O, instantly testable.
const validateRegistration = (input) => {
    if (!input.email.includes('@')) return Failure('Invalid email.');
    if (input.password.length < 8) return Failure('Password too short.');
    return Success(input);
};

// Validation runs as the flow is built. No I/O happens until runEffect.
const registerUserFlow = (input) => effectPipe(validateRegistration, ensureEmailAvailable, saveUser)(input);
```

If you prefer code that reads like `async`/`await`, write the same flow as a generator, using `yield* step(...)` where you would write `await`. [Writing Flows as Generators](#writing-flows-as-generators) covers what to know.

```js
const registerUserFlowGen = effectGen(function* (input) {
    yield* step(validateRegistration(input));
    yield* step(ensureEmailAvailable(input));
    return yield* step(saveUser(input));
});
```

**3. Return a `Failure`, and throw only when trying again could help.** There are two ways to fail, and they do different things:

- When the flow itself decides the outcome, as with an invalid email or one already in use, a step returns a `Failure`. The flow stops there, and nothing retries it.
- When a call fails, as with a timeout or a dropped connection, the Command's function throws, and `Retry` can make the call again:

```js
// Up to three calls. Wrap only the Command: Retry runs everything it wraps again.
const saveUserWithRetry = (input) => Retry(saveUser(input), { retries: 2 });
```

Either way, the caller gets a `Failure` once the flow gives up. Outside a `Retry`, that happens at the first throw, and the `Failure` holds the error that was thrown.

When a `Retry` gives up, its `Failure` holds `{ retryExhausted, lastError, retries }`, where `lastError` is the last error thrown. Some thrown errors are really decisions, such as a declined card. For those, either catch the error inside the Command's function and return it, or have `Retry` give up on it at once with `retryIf`; [Which Errors Are Data](guides/failures.md#which-errors-are-data) shows both.

**4. Test it without mocks.** Because a flow is plain data, a test can hand a step any answer it likes and check what comes back:

```js
// The email is taken, so the flow stops here. No database was touched.
const taken = ensureEmailAvailable({ email: 'taken@test.com', password: 'password123' }).next({ id: 1 });
assert.deepEqual(taken, Failure('Email already in use.'));
```

[Testing Without Mocks](#testing-without-mocks) shows each kind of test, and how to run a whole flow with no I/O.

**5. Run it.** `runEffect` makes the calls and returns a `Success` or a `Failure`. Since it is the only place a call is made, it belongs at the edge of your app, such as a route handler. One thing to watch: a bug in a step before the first Command throws from `registerUserFlow(input)` itself, while the flow is being built, so put that call inside your `try` too:

```js
async function registerUser(input) {
    const result = await runEffect(registerUserFlow(input));

    if (result.type === 'Success') {
        console.log('User created:', result.value);
    } else {
        console.error('Error:', result.error);
    }
}
```

**6. Replay it.** `recordEffect` runs the flow and keeps what each Command returned, and `replayEffect` runs it again from those answers, with no database or network:

```js
import { recordEffect, replayEffect } from 'pure-effect';
import { assertReproduced } from 'pure-effect/testing';

// Keeps the password out of the trace, wherever it appears. A stand-in of the same length gets the same verdict from
// validation on replay.
const redact = (value) => (value?.password ? { ...value, password: '*'.repeat(value.password.length) } : value);
const { trace } = await recordEffect(registerUserFlow(input), { redact });
// Fails if the replay stopped, skipped a recorded step, or ended differently from the recorded run.
assertReproduced(await replayEffect(registerUserFlow(trace.initialInput), trace));
```

Record runs in production, and any failure can be replayed on your machine and kept as a regression test; [Time-Travel Debugging](guides/time-travel.md#time-travel-debugging) shows how. A test that writes its answers by hand goes through the same replay, as [Testing a whole flow](#testing-a-whole-flow) shows.

That is a whole flow. Before you write your own, skim [Rules for Writing a Flow](#rules-for-writing-a-flow): twelve rules that cover most of what goes wrong. In TypeScript, [TypeScript: Typed Errors and Context](guides/typescript.md#typescript-typed-errors-and-context) covers typing a flow's errors and context, handling every error, and testing a flow.

## Coming from async/await

A flow does what `async`/`await` code does, but as data. Instead of making a call and waiting for it, a step returns a Command that says which call to make and what to do with the answer. So everything you would write with `async`/`await` has an equivalent.

Here is where the two styles differ:

| `async`/`await` | Generator flow | Pipeline |
| --- | --- | --- |
| `await db.findUser(email)` | `yield* step(findUser(email))` | `Command(cmdFindUser, next)` |
| the code after the `await` | the next `yield*` | the Command's `next` |
| an `if` on a result | a step that returns `Success` or `Failure` | a branch in `next` |
| `return value` | `return value` | `Success(value)` |
| an early `return` | `return` | a step that returns `Success`, last in its pipeline; see [Ending a flow early](#ending-a-flow-early-without-an-error) |
| `throw` to stop | a step that returns `Failure(error)` | `Failure(error)` |
| a `for` loop with an `await` inside | the same loop, with `yield*` | `Parallel(list.map(...), { limit: 1 })` |
| a call that needs two earlier results | two variables | a named step that passes both on |

The rest look the same in both styles, and a generator flow runs each one with `yield* step(...)`:

- `try`/`catch` around a call: a catch inside the Command's function
- a `catch` that undoes earlier calls when a later one fails: `Undo`, which pairs a step with the step that undoes it
- a loop that retries a call: `Retry`
- `await Promise.all([...])`: `Parallel`
- a loop that keeps going past a failure: `Parallel` with `settled: true`
- a value from the request: `Ask`
- `Date.now()` or a random ID: a Command

Cleanup that a `finally` would do goes outside the flow, in a `try`/`finally` around `runEffect`.

In the table, `cmdFindUser` is the named function `() => db.findUser(email)`, and `findUser` stands for a step that returns the Command, as `ensureEmailAvailable` does in the Quick Start. Note that a `catch` around `yield*` can log and rethrow, but it cannot recover; see [Which Errors Are Data](guides/failures.md#which-errors-are-data).

One rule sits behind both columns: each decision lives in a small step function that receives the answer it depends on and returns `Success` or `Failure`. JavaScript can't stop the code between two steps from doing I/O, so the library relies on this habit instead. It pays off three ways: a call that does I/O stands out, a test can call each decision directly with no mock, and a replay can run every decision again against the recorded answers. That is why a flow has more small functions than its `async` version. A pipeline joins those steps with `effectPipe`, and a generator flow lists them in order with `yield*`. An `if` around a `yield*` does work, but it's better to leave decisions to step functions, so that each one reads, tests and reuses on its own and the body stays a list of steps. A `for` loop that runs a step for each item is fine, since it decides nothing.

The Quick Start's `registerUserFlow` is this function translated row by row: each `await` became a Command, the code after it became that Command's `next`, and each `throw` became a `Failure`.

```js
async function registerUserAsync(input) {
    if (!input.email.includes('@')) throw new Error('Invalid email.');
    const found = await db.findUser(input.email);
    if (found) throw new Error('Email already in use.');
    return db.saveUser(input);
}
```

The difference shows in the tests. To reach the branch where the email is taken, a test of `registerUserAsync` has to replace `db.findUser` and `db.saveUser` with mocks, run the function, and put them back. The flow's test just hands the one step its answer, `ensureEmailAvailable(input).next({ id: 1 })`, with nothing to replace or put back. In fairness, the mocks do check one thing that test cannot: the arguments each call received. [Testing what a Command sends](#testing-what-a-command-sends) shows how to cover those.

You don't have to convert everything at once. Switch one function at a time: keep its name and parameters, run the flow in its body, and turn a `Failure` back into a throw, so the code that calls it doesn't change:

```js
// Callers still await registerUserAsync and catch what it throws.
async function registerUserAsync(input) {
    const result = await runEffect(registerUserFlow(input));
    // A step's Failure holds the error as written, here a string; a Command's function threw an Error.
    if (result.type === 'Failure') throw result.error instanceof Error ? result.error : new Error(result.error);
    return result.value;
}

await assert.rejects(registerUserAsync({ email: 'bad-email', password: '123' }), { message: 'Invalid email.' });
```

If the flow has a `Retry` that gives up, its `Failure` holds `{ retryExhausted, lastError, retries }`, so throw `lastError` to rethrow what the call threw, as the old function did.

As the table shows, a `for` loop stays a `for` loop in a generator flow but becomes a `Parallel` over the list in a pipeline; [Writing Loops](#writing-loops) translates one.

## Writing Flows as Generators

A generator flow reads like `async` code, with `yield* step(...)` where you would write `await`; the Quick Start's `registerUserFlowGen` is one. Under the hood, `effectGen` turns it into the same Commands a pipeline builds, so recording, replay, `Retry`, `Parallel` and the tests in [Testing Without Mocks](#testing-without-mocks) all work the same for both. The same steps in the same order even record the same paths, so a trace recorded from a pipeline replays against its generator version. The one exception is a loop: a `for` loop records differently from a `Parallel`, as [Writing Loops](#writing-loops) explains.

### Choosing between the two forms

Both forms build the same flow, so pick whichever reads better for the flow at hand. A codebase can mix them, and a step function works in either. A pipeline reads as a list of named steps, each showing the one value it receives, while a generator reads like `async` code and keeps earlier results in scope as variables. That matters when a step needs more than the result just before it. Here the welcome email needs both the saved user and the workspace created for them:

```js
import { commandName } from 'pure-effect';

const onboardUser = effectGen(function* (input) {
    const user = yield* step(registerUserFlowGen(input));

    const cmdCreateWorkspace = () => db.createWorkspace(user.id);
    const workspace = yield* step(Command(cmdCreateWorkspace));

    const cmdSendWelcome = () => mailer.sendWelcome(user.email, workspace.name);
    yield* step(Command(cmdSendWelcome));

    return { user, workspace };
});

// Hand each Command the answer you choose, as Testing Without Mocks shows; nothing runs.
const user = { id: 1, ...input };
const workspace = { id: 'ws_1', name: 'Personal' };
const creating = onboardUser(input).next(null).next(user); // no user found, then the saved user
assert.equal(commandName(creating), 'cmdCreateWorkspace');
const welcoming = creating.next(workspace);
assert.equal(commandName(welcoming), 'cmdSendWelcome');

// The user saved two steps back is still in scope at the end.
assert.deepEqual(welcoming.next({ sent: true }), Success({ user, workspace }));
```

A simple rule of thumb: if a step needs a result from further back than the step before it, use a generator, and let the rest of the flow stay a pipeline if you like. As a pipeline, this flow would need a named step that passes the user and the workspace on together; see [Composing Larger Flows](#composing-larger-flows). In either form, keep decisions in step functions, as `registerUserFlowGen` does, so each can be tested on its own.

Keep in mind that the body runs again from the top for each `Retry` attempt and each run of the flow, just as an `async` function does when called again. A test that walks a second branch, handing an earlier step a different answer, runs it again too. So the body should touch only its own variables, and get `Date.now()` or a random ID from a Command, so that a replay sees the recorded value. [REFERENCE.md](REFERENCE.md#what-runs-once-and-what-runs-again) covers when the body runs again, how a `catch` or `finally` in it behaves when a step stops the flow, and the mistakes `effectGen` catches.

A `catch` around `yield*` can log and rethrow, but it cannot recover. To handle an error, catch it inside the Command's function and return it as data, as [Which Errors Are Data](guides/failures.md#which-errors-are-data) shows.

## Testing Without Mocks

A flow is plain data, so a test can check what it will do without running it. The tests below use `registerUserFlow` and `ensureEmailAvailable` from the [Quick Start](#quick-start).

Start with validation. It runs as soon as the flow is built, so testing it needs nothing else:

```js
const badInput = { email: 'bad-email', password: '123' };
assert.deepEqual(registerUserFlow(badInput), Failure('Invalid email.'));
```

Next, test the steps by handing each one an answer and checking what it returns:

```js
const input = { email: 'test@test.com', password: 'password123' };

// The email is free, so the step passes the input on.
assert.deepEqual(ensureEmailAvailable(input).next(null), Success(input));

// The email is taken, so the flow stops here.
assert.deepEqual(ensureEmailAvailable(input).next({ id: 1 }), Failure('Email already in use.'));
```

Then test the flow as a whole: the right calls, in the right order. You walk the flow by handing each Command's `next` an answer and checking the step it returns, and nothing actually runs. `commandName` gives the name a Command is recorded under:

```js
import { commandName } from 'pure-effect';

const step1 = registerUserFlow(input);
assert.equal(commandName(step1), 'cmdFindUser');

const step2 = step1.next(null); // pretend no user was found
assert.equal(commandName(step2), 'cmdSaveUser');
// The database was never touched.
```

Write both kinds, because only a step test sees the value passed from one step to the next. Suppose the email guard returned `Success(true)` instead of `Success(input)`. The step test would fail, but the flow test would still pass, since the calls and their order are unchanged, even though the flow now saves `true` instead of the user.

When a walk reaches a `Retry`, a `Parallel` or an `Undo`, it meets it as a step of its own. A `Retry` holds the step it repeats as `effect`; a `Parallel` holds its branches as `effects`; an `Undo` holds its step as `effect` and the function that builds its undo as `undo`. In each case, `next` is the rest of the flow. The walks in [Writing Loops](#writing-loops) and [Undoing what succeeded when a branch fails](guides/failures.md#undoing-what-succeeded-when-a-branch-fails) go through each.

Nor does a flow always start with a Command. One that reads the context first starts with an `Ask`, whose `next` takes the context, so check each step's `type` as you walk, since `commandName` takes only a Command:

```js
// Reads the tenant's region from the context, then retries the lookup.
const loadPlan = (tenantId) =>
    Ask((ctx) => {
        const cmdLoadPlan = () => db.findPlan(ctx.region, tenantId);
        return Retry(Command(cmdLoadPlan), { retries: 2 });
    });

const asked = loadPlan('t_1');
assert.equal(asked.type, 'Ask');
const retried = asked.next({ region: 'eu' }); // hand the Ask a context
assert.equal(retried.type, 'Retry');
assert.equal(commandName(retried.effect), 'cmdLoadPlan'); // the Command the Retry repeats
```

A generator flow is tested the same way: test its step functions as above, and walk it or run it whole as you would `registerUserFlow`. A walk straight through runs the body once; walking a second branch runs it again.

None of these tests runs a Command's function, so none of them sees what it sends. [Testing what a Command sends](#testing-what-a-command-sends) shows how to cover that without running it.

In TypeScript, a walk needs a check at each step that the step is a Command; [Testing a flow in TypeScript](guides/typescript.md#testing-a-flow-in-typescript) has a helper that makes that one line.

### Testing a whole flow

To run a whole flow in a test instead of walking it, `Retry` and `Parallel` included, hand `replayEffect` the answer each Command should give; nothing is called, and no retry waits. `answers` from `pure-effect/testing` builds those answers from a table keyed by Command name. This is the same replay that runs a failure recorded in production, only with answers written by hand, so a test you write today and a run you record tomorrow go through the same `replayEffect`. [Time-Travel Debugging](guides/time-travel.md#time-travel-debugging) shows the recorded side:

```js
import { replayEffect } from 'pure-effect';
import { answers, assertStep } from 'pure-effect/testing';

const answer = answers({ cmdFindUser: { result: null }, cmdSaveUser: { result: { id: 1, ...input } } });
const { result } = await replayEffect(registerUserFlow(input), answer);
assert.deepEqual(assertStep(result, 'Success').value, { id: 1, ...input });
assert.deepEqual(answer.unused(), []);
```

`replayEffect` runs the flow just as it would run live, with one difference: where a Command would call its function, it asks the table instead, by the Command's name. The table's answer stands in for what the function would have returned or thrown, so the rest of the flow handles it exactly as it would in production.

Each entry in the table is one of three things:

- `{ result }` for the Command to return, or `{ error }` for it to throw. The Command gets the same answer every time it is asked.
- A list of those, handed out in turn, which is how a test reaches a `Retry`'s next attempt or its `onExhausted` fallback.
- A function that gets the step and returns `{ result }`, `{ error }`, or `undefined`, for anything a table cannot say.

An answer replaces the Command's function entirely, its `catch` included. So for a function that catches an error and returns it, answer with what it returns, not with `{ error }`. Here the Quick Start's `saveUserWithRetry` fails once, then goes through:

```js
const answer = answers({ cmdSaveUser: [{ error: new Error('connection reset') }, { result: { id: 1, ...input } }] });
const { result } = await replayEffect(saveUserWithRetry(input), answer);
assert.deepEqual(result, Success({ id: 1, ...input }));
```

`assertStep(result, 'Success')` returns the result when the run succeeded. When it failed, it throws an error that names the `Failure`, which tells you far more than a bare `assert.equal(result.type, 'Success')` does. For a run you expect to fail, use `assertStep(result, 'Failure')`: it also throws when the replay stopped before the flow ended, as it does at a Command the table has no answer for, so a gap in the table is not taken for the flow's own failure.

If the flow asks for a Command the table doesn't name, the replay ends in a `Failure` holding a `ReplayError`. The opposite mistake, an answer the flow never asked for, passes silently unless the test checks for it. `answer.unused()` lists each such answer, as `'cmdSaveUser: never asked for'` or `'cmdSaveUser: 1 of 2 answers left'`, and returns `[]` when the replay used the whole table. An answer left in a list usually means a planned retry never happened, while an entry never asked for means the flow stopped earlier than the test expected. Check `unused()` only in a test that owns its whole table, though: a test that spreads a shared table into its own will see the shared entries its scenario never reached.

`answer.asked()` lists `{ name, path }` for each Command the replay asked for, in order, undo steps included, and `answer.names()` lists just their names, so a test can check that a step was or was not asked for. Inside a `Parallel`, though, the order is the order steps finished in, so check membership or paths there.

The table is copied as it is built, so a list used up in one test is whole again in the next. A replay from answers has no `unreached` in its result, since that list compares a replay with a recording.

The branches of a `Parallel` usually ask for Commands with the same name. To answer each branch differently, use a function entry and read the step's `branches`: the branch it is in at each `Parallel`, outermost first, where branch `i` is the `i`th effect given to the `Parallel`:

```js
const zones = ['nyc-1', 'nyc-2'];
const forecasts = { 'nyc-1': [{ result: [1, 2] }], 'nyc-2': [{ error: new Error('HTTP 503') }, { result: [3] }] };
const answerByZone = answers({
    cmdLoadZones: { result: zones },
    cmdFetchForecast: (step) => forecasts[zones[step.branches[0]]].shift()
});
```

`answers` returns an ordinary `Resolver`, so a test can also write one by hand: a function that gets each step, with its `name`, `path` and `branches`, and returns `{ result }`, `{ error }`, or `undefined`. Two names besides your Commands may come up. A `Parallel` asks about its own decision under the name `'Parallel'`; a table leaves that name out, so the branches run as written. A flow that undoes work asks whether each undo starts under the name `'Undo'`. A table leaves that out too, and the replay then decides as a live run would: it starts the undo, except in a branch already cancelled. Name `'Undo'` only to test one outcome on purpose, such as an undo a cancelled branch refused; see [`pure-effect/testing`](REFERENCE.md#pure-effecttesting).

For a flow that undoes work, `everyRun` checks one rule over every combination of answers; see [Checking every way a flow can fail](guides/failures.md#checking-every-way-a-flow-can-fail).

### Testing what a Command sends

A walk or a replay never runs a Command's function, so no test of the flow sees what it sends. If `cmdFindUser` said `db.findUser(input.name)` instead of `input.email`, every test above would still pass.

The fix is to keep the function to one call on a value, and build anything that takes work, such as a URL, a query or a request body, in a plain function before it. A test can then call that function directly, with nothing standing in for the service:

```js
// Builds the URL the search sends. Plain, so a test calls it directly.
const searchUrl = (subject, page) =>
    `https://openlibrary.org/search.json?subject=${encodeURIComponent(subject)}&page=${page}`;

// The Command's function is one call on the URL; http is your HTTP client.
const searchPage = ({ subject, page }) => {
    const url = searchUrl(subject, page);
    const cmdSearchPage = () => http.getJson(url);
    return Command(cmdSearchPage);
};

assert.equal(searchUrl('science fiction', 2), 'https://openlibrary.org/search.json?subject=science%20fiction&page=2');
assert.equal(commandName(searchPage({ subject: 'poetry', page: 1 })), 'cmdSearchPage');
```

A decision about what to send, such as which page comes next, belongs in a step function, tested as above. That leaves only the call itself untested: one line on a value you have already tested, which the first trace of a real run will show.

## Rules for Writing a Flow

Twelve rules cover most of what goes wrong. They also ship in the package as `RULES.md`, with an index of where each task is covered.

<!-- rules:start -->

1. **Do all I/O inside a Command, and keep its function to that one call.** Write `const cmdFindUser = () => db.findUser(email)`, then `Command(cmdFindUser)`. Never pass the call itself, as in `step(db.findUser(email))`. Tests never run the Command's function, so any other code in it goes untested: build a URL, a query or a request body in a plain function before it, and test that function. The one exception is catching an error to return it as data (rule 6); cover that with an integration test. See [Testing what a Command sends](#testing-what-a-command-sends).
2. **Name every Command.** Use a named function, such as `const cmdFindUser = () => ...`, or name it where you build it, as in `Command(() => db.findUser(email), { name: 'cmdFindUser' })`. Traces, replay and telemetry know a Command by its name. A replay stops at a Command without one, and a minifier can strip function names. See [`Command`](REFERENCE.md#commandcmdfn-nextfn-meta).
3. **Put each decision in a step function.** A step receives one value and returns `Success`, `Failure` or the next Command, so a test can call it directly, without mocks. That is why a flow has more functions than its `async` version. See [Coming from async/await](#coming-from-asyncawait).
4. **Return an outcome the caller should see as `Failure(error)`; never throw it.** A `Failure` stops the flow and is never retried, and only the code that calls `runEffect` acts on it. See [Which Errors Are Data](guides/failures.md#which-errors-are-data).
5. **A `catch` in a generator flow cannot recover.** It can only log and rethrow, and what it sees is a `FlowStopped` error saying where the flow stopped, not the original error. To handle an error, catch it inside the Command's function and return it as data. See [How a generator flow stops](REFERENCE.md#how-a-generator-flow-stops).
6. **Let a Command's function throw only an error `Retry` should decide on.** An error it catches and returns is data, and `Retry` never sees it. `Retry` tries a thrown error again unless its `retryIf` returns `false`, and `onExhausted` handles what it gave up on. To undo an earlier step when a later one fails, however it fails, wrap the earlier step in `Undo` rather than undoing in a `next`, which a throw skips. See [Which Errors Are Data](guides/failures.md#which-errors-are-data).
7. **Wrap only the failing Command in `Retry`, and continue in a later step.** `Retry` runs everything it wraps again, the Command's `next` included. `retries: 2` means up to three calls. `onExhausted` is where you give up. See [Retrying Transient Failures](#retrying-transient-failures).
8. **Write a loop as a `for` loop with `yield*` in a generator flow.** In a pipeline, write `Parallel(list.map(f), { limit: 1 })`. In either form, use `Parallel` with a higher `limit` to run items at the same time, or with `settled: true` to keep going past a failure. See [Writing Loops](#writing-loops).
9. **Get the time, random IDs and other values that change between runs from a Command.** A replay then gets the recorded value, and a generator body that runs more than once sees the same value each time. A value read once per request, such as its start time, can come from the context instead, which a trace also records. See [What runs once, and what runs again](REFERENCE.md#what-runs-once-and-what-runs-again).
10. **Return plain data from Commands, and keep the context to plain values.** A trace stores JSON, so a `Date` comes back as a string. Reach a service from the Command's function, and pass the service to the function that builds the flow. See [Passing Runtime Context](#passing-runtime-context).
11. **Clean up in a `try`/`finally` around `runEffect`, not inside the flow.** See [How a generator flow stops](REFERENCE.md#how-a-generator-flow-stops).
12. **Check the replay of a recorded run with `assertReproduced`, from `pure-effect/testing`.** It fails if the flow's shape changed (a `TimeParadox`), if the flow asked for a step the recording lacks (a `ReplayError`), if a recorded step was never reached, or if the run ended differently. A replay reports the first two as a `Failure`, so a test that only expects a `Failure` passes by accident. See [Checking that a replay ends the same way](guides/time-travel.md#checking-that-a-replay-ends-the-same-way).

<!-- rules:end -->

## Passing Runtime Context

Some values come from the framework (an authenticated tenant, a request ID, environment config) rather than from the data being processed. Rather than threading them through every function, use `Ask`, which lets any step read the `context` object passed to `runEffect`:

```js
import { Success, Failure, Command, Ask, effectPipe, runEffect } from 'pure-effect';

const findProduct = (productId) =>
    Ask((ctx) => {
        const cmdFindProduct = () => db[ctx.tenant].findProduct(productId);
        return Command(cmdFindProduct, (product) => (product ? Success(product) : Failure('Product not found.')));
    });

app.post('/checkout', async (req, res) => {
    const result = await runEffect(checkoutFlow(req.body.productId), { tenant: req.tenant });
    if (result.type === 'Success') return res.json(result.value);
    // A Failure holds the full error, so send the client only an error meant for it.
    // Answer the errors the flow returns by name, and anything else, such as a database outage, as a server error.
    if (result.error === 'Product not found.') return res.status(400).json({ error: result.error });
    res.status(500).json({ error: 'Checkout failed.' });
});
```

In a generator flow, read the context once and keep it in a variable, so the steps after it need no `Ask` of their own:

```js
import { effectGen, step } from 'pure-effect';

const findProductGen = effectGen(function* (productId) {
    const ctx = yield* step(Ask());
    const cmdFindProduct = () => db[ctx.tenant].findProduct(productId);
    const product = yield* step(Command(cmdFindProduct));
    if (!product) return Failure('Product not found.');
    return product;
});
```

Recording stores the context alongside the trace, so `Ask` replays with the values the original request saw. That makes the context a good home for the time a request started: read it once where you call `runEffect`, as in `{ now: Date.now() }`. A time the flow needs later, such as after a slow call, should come from a Command instead.

Keep the context to plain values such as IDs, flags and settings. Recording copies it into every trace, so a database client or connection pool in it would put its connection string there. Instead, reach a service from the Command's function, as `findProduct` reaches `db`. To run a flow against a test database, have the function that builds it take its services as parameters. To test what a Command sends, see [Testing what a Command sends](#testing-what-a-command-sends).

The context is also where permissions come from. Check them with `Ask` in a step that runs before the first Command that writes anything, so a refused request stops before anything is half done. A hook can refuse a Command too, but it stops the run wherever that Command happens to be, so save hooks for a rule every flow must keep. Tag a Command with `meta`, such as `{ risk: 'high' }`, and an `onBeforeCommand` hook can refuse it at runtime, turning a rule written in a README into one the code enforces; see [Guardrails](guides/hooks.md#guardrails).

Hooks see the context too, so a log line can carry the request's ID; see [Logging, metrics and alerts](guides/hooks.md#logging-metrics-and-alerts).

In TypeScript, [Typed context with `Ask`](guides/typescript.md#typed-context-with-ask) shows how to type the context.

Exact rules: [the context](REFERENCE.md#the-context).

## Retrying Transient Failures

`Retry` runs part of a flow again when a Command's function throws. It never retries a `Failure` a step returned, because that means the flow decided to stop; the `Failure` passes on at once, unchanged. Options are given where `Retry` is used, since each set describes one dependency, and to reuse settings you share an object:

```js
const flakyNetwork = { retries: 3, delay: 200, backoff: 2 };
Retry(fetchPrice(sku), flakyNetwork);
```

The settings are a plain object, so a test can check them without running anything.

You don't give `Retry` a `next`; it passes on what it wraps, unchanged. So wrap only the Command, and decide what to do with its answer in the next step of the pipeline, or the next `yield*`, outside the `Retry`:

```js
import { Success, Failure, Command, Retry, effectPipe } from 'pure-effect';

const fetchWeather = (city) => {
    const cmdFetchWeather = () =>
        fetch(`https://example-weather-api.com/v1/current?city=${city}`).then((r) => r.json());
    // Four calls in all, waiting 200ms, 400ms, then 800ms.
    return Retry(Command(cmdFetchWeather), { retries: 3, delay: 200, backoff: 2 });
};

const requireWeather = (data) => (data.error ? Failure(data.error) : Success(data));
const weatherFlow = (city) => effectPipe(fetchWeather, requireWeather)(city);

const weatherFn = fetchWeather('Tokyo');
assert.equal(weatherFn.type, 'Retry');
assert.equal(weatherFn.options.retries, 3);
```

**Wrap the Command that fails, not the pipeline.** Each attempt runs everything inside the `Retry` again, including Commands that already succeeded:

```js
// Dangerous: a flaky receipt step charges the customer again on every attempt.
Retry(effectPipe(chargeCard, sendReceipt)(order), { retries: 3 });

// Correct: only the step that fails transiently is retried.
effectPipe(chargeCard, (charge) => Retry(sendReceipt(charge), { retries: 3 }))(order);
```

Wrapping a pipeline is safe only when every Command in it is idempotent (safe to run more than once).

**Wrapping one Command is not always enough.** A Command's `next` is inside the `Retry` too, so a `next` that continues the flow puts everything after it inside the `Retry` as well:

```js
// Dangerous: `next` continues the booking, so every later step is inside the Retry.
Retry(
    Command(cmdHoldSeat, (seat) => chargeCard(trip, seat)),
    { retries: 2 }
);
```

If a later Command's function throws, the `Retry` holds the seat and charges the card again. With two of these nested, a failure in the last step of a booking would charge the card nine times. Instead, give the retried Command its default `next` and continue in a later step, outside the `Retry`:

```js
// Safe: the tree the Retry repeats is that one Command.
effectPipe(
    () => Retry(Command(cmdHoldSeat), { retries: 2 }),
    (seat) => chargeCard(trip, seat)
);
```

A `next` that only returns a value is safe inside the `Retry`, as in `Command(cmdHoldSeat, (seat) => Success({ trip, seat }))`, because running it again changes nothing. The danger is a `next` that returns more Commands.

When every attempt fails, `runEffect` returns a `Failure` with this error:

```text
{ retryExhausted: true, lastError: <the last error>, retries: 3 }
```

**Use `onExhausted` to fall back when every attempt fails.** The fallback runs in place of the `Failure`: if it succeeds, its value continues down the pipeline, and if it fails, its own `Failure` is returned as is. It can be any Effect, such as a Command that reads a cache, or `Success(defaultValue)`:

```js
const fetchPrice = (sku) =>
    Retry(fetchLivePrice(sku), {
        retries: 3,
        onExhausted: (err) => fetchCachedPrice(sku) // err = { retryExhausted, lastError, retries }
    });
```

**Use `retryIf` to give up on an error that won't go away.** It receives what the last attempt threw and the number of the attempt about to run, and returns whether to try again. When it returns `false`, the `Retry` gives up at once and `onExhausted` gets the error as `lastError`:

```js
// A 404 will be a 404 next time too. Only a rate limit or a server error is tried again.
const fetchProfile = (id) => {
    const cmdFetchProfile = () => profiles.get(id);
    return Retry(Command(cmdFetchProfile), {
        retries: 3,
        retryIf: (error) => error.status === 429 || error.status >= 500,
        // A missing profile is an answer the flow goes on with. Anything else still fails.
        onExhausted: (gaveUp) => (gaveUp.lastError.status === 404 ? Success(null) : Failure(gaveUp))
    });
};
```

Decide on the error's fields, such as `status` or `code`, rather than its class. A replay hands `retryIf` the error as the trace stored it, and that copy is no longer an instance of the original class.

`Retry` only sees an error that the Command's function throws. A function that catches an error and returns it is never retried; see [Which Errors Are Data](guides/failures.md#which-errors-are-data).

In TypeScript, each `Retry` adds `RetryExhaustedError` to the flow's error union. If you write out a flow's error type yourself, include it.

Exact rules: [`Retry`](REFERENCE.md#retryeffect-options).

### Waiting as long as the server asks

A server that limits requests often says how long to wait, as a `Retry-After` header does. To respect it, give `delay` a function in place of a number. The function receives what the last attempt threw and the number of the attempt about to run (`1` for the first retry), and returns the wait in milliseconds, so have the Command's function throw an error that carries the wait:

```js
// sendWebhook throws on a 429 or a 5xx. On a 429 the error carries the wait the server asked for, as retryAfterMs.
const deliverWebhook = (event) => {
    const cmdSendWebhook = () => sendWebhook(event);
    return Retry(Command(cmdSendWebhook), {
        retries: 4,
        // Waits as long as the server asked, or else 200ms, 400ms, 800ms, then 1600ms.
        delay: (error, attempt) => error.retryAfterMs ?? 200 * 2 ** (attempt - 1)
    });
};
```

Since the function works out every wait, giving `backoff` beside it throws. It is ordinary code, not I/O, so if it throws or returns anything but a number of 0 or more, the run rejects instead of retrying. A replay doesn't wait and so never calls the function; test it on its own, as you would a step.

## Undoing Work When a Flow Fails

A flow that holds a seat and then fails to charge the card has to release the seat. To make that happen, wrap the hold in `Undo`, together with the step that undoes it. (When every write goes to one database, a transaction inside one Command is simpler and safer, because it also survives a crash.)

Two rules decide when an undo runs:

- **Any later `Failure` sets it off.** If the run ends in a `Failure`, at this step or any step after it, the undo runs, and the caller still gets the original `Failure`. If the run succeeds, nothing is undone.
- **A bug sets off nothing.** A run that rejects because of a bug undoes nothing, and neither does a crash. Those are left to a recovery job, which runs the same undo steps. [A recovery job for runs that rejected](guides/failures.md#a-recovery-job-for-runs-that-rejected) has one to copy.

```js
import { Undo, configureEffect, observer } from 'pure-effect';
import { answers, assertStep } from 'pure-effect/testing';

// Once, at startup. A failed undo leaves something in place, such as a held seat, and it is not in the run's
// result, so send it to whatever reaches a person.
configureEffect(
    observer({
        onUndoFailed: async (failure, context) => {
            await pager.alert(`Undo ${failure.name} failed for booking ${context.bookingId}.`);
        },
        // A pager that is down must not reject the run, so what the alert throws comes here.
        onError: (error) => console.error('Could not report a failed undo:', error)
    })
);

// The airline releases a hold by booking ID, and releasing one it never made changes nothing.
const releaseSeat = (bookingId) => {
    const cmdReleaseSeat = () => airline.release(bookingId);
    return Command(cmdReleaseSeat);
};

const holdSeat = (booking) => {
    const cmdHoldSeat = () => airline.hold(booking.id, booking.flight);
    return Undo(
        Command(cmdHoldSeat, () => Success(booking)),
        () => releaseSeat(booking.id)
    );
};

const chargeCard = (booking) => {
    const cmdChargeCard = () => payments.charge(booking.id, booking.total);
    return Command(cmdChargeCard, () => Success(booking));
};

const bookSeat = (booking) => effectPipe(holdSeat, chargeCard)(booking);

// A declined card releases the seat. Answers stand in for the airline and the gateway, as in Testing a whole flow.
// A replay runs the rollback too, so a table for a run that fails answers the undo steps as well.
const answer = answers({
    cmdHoldSeat: { result: { held: true } },
    cmdChargeCard: { error: Object.assign(new Error('Card declined.'), { code: 'card_declined' }) },
    cmdReleaseSeat: { result: { released: true } }
});
const booking = { id: 'bk_1', flight: 'TK1', total: 500 };
// Pass the booking's ID in the context, so a report of a failed undo can say which booking it was.
const { result } = await replayEffect(bookSeat(booking), answer, { context: { bookingId: booking.id } });
// assertStep, not result.error alone, so a table missing an answer fails here rather than passing as a Failure.
assert.equal(assertStep(result, 'Failure').error.code, 'card_declined');
assert.deepEqual(answer.names(), ['cmdHoldSeat', 'cmdChargeCard', 'cmdReleaseSeat']);
```

Five things to get right:

- **Make the undo safe when there is nothing to undo.** The undo also runs when its own step fails, because a call that timed out may still have gone through. So release by ID and refund by ID, which are safe either way. The undo gets the step's `Failure` as its second argument, so it can skip a refund after a refusal that left nothing behind.
- **Choose one `Undo` per step, or one around a unit.** One per step suits undos that don't depend on each other, such as releasing a seat and refunding a charge. When they do depend on each other, as when stock should go back into the source only once it has come out of the destination, wrap the whole unit in one `Undo` and make its undo a pipeline, which stops at its first `Failure`. Bear in mind that once a unit succeeds, its `Undo` drops the undos inside it, and only its own undo runs on a later failure, so that undo must put back everything in the unit.
- **Put `Retry` inside `Undo`.** `Undo(Retry(step), undo)` undoes once, after the `Retry` has given up or a later step failed. The other order, `Retry(Undo(step, undo))`, undoes each failed attempt before the next, so a charge that timed out is refunded and then made again. Choose it only where an attempt must be put back before the next one starts; see [When undos run](REFERENCE.md#when-undos-run).
- **Protect work past the point of no return.** Once a booking is made, a later step such as publishing an event must not undo it. Wrap the work up to that point in `Final`, as below, and nothing after it can undo that work. If the caller shouldn't see that later step fail either, give it an `onExhausted` that returns a `Success`.
- **Report a failed undo to a person.** A failed undo doesn't show up in the run's result, so wire `onUndoFailed` once, at startup, to something that reaches a person, as the example does. A flag or a table nobody reads tells nobody.

`Final(unit)` turns a unit into a point of no return. If the unit itself fails, its own undos run, but once it has succeeded, nothing later in the run undoes it:

```js
import { Final } from 'pure-effect';

const publishBooked = (booking) => {
    const cmdPublishBooked = () => events.publish('booking.made', booking.id);
    return Command(cmdPublishBooked, () => Success(booking));
};

// The seat is held and paid for before the publish, so a failed publish must not release it.
const bookSeatFinal = (booking) => Final(bookSeat(booking));
const bookAndPublish = (booking) => effectPipe(bookSeatFinal, publishBooked)(booking);

const publishFails = answers({
    cmdHoldSeat: { result: { held: true } },
    cmdChargeCard: { result: { charged: true } },
    cmdPublishBooked: { error: new Error('Broker unavailable.') }
});
await replayEffect(bookAndPublish(booking), publishFails, { context: { bookingId: booking.id } });
// The publish failed, and the seat was not released.
assert.deepEqual(publishFails.names(), ['cmdHoldSeat', 'cmdChargeCard', 'cmdPublishBooked']);
```

Keep a test like this even when nothing after the unit can fail today: put a step that returns a `Failure` after the unit, so that a change that drops `Final` fails the test. [Checking every way a flow can fail](guides/failures.md#checking-every-way-a-flow-can-fail) does it for every way the unit can go. Then take `Final` out once, to see the test fail. If it still passes, the test is too weak or the unit doesn't need `Final`.

A unit whose undos depend on each other, made final, is `Final(Undo(unit, undo))`. The [recovery job template](guides/failures.md#a-recovery-job-for-runs-that-rejected) builds one, and its job runs the same undo for a run that rejected.

[Undoing work when a flow fails](guides/failures.md#undoing-work-when-a-flow-fails) has the rest, including a recovery job. Exact rules: [`Undo`](REFERENCE.md#undoeffect-undo) and [`Final`](REFERENCE.md#finaleffect).

## Running Effects in Parallel

`Parallel` runs several flows at the same time and passes their results to `next` as an array, in order. If a branch fails, the other branches are cancelled, `next` is not called, and that branch's `Failure` is returned.

```js
import { Success, Command, Parallel } from 'pure-effect';

const loadProfile = (userId) =>
    Parallel([getUser(userId), getPermissions(userId)], ([user, permissions]) => Success({ user, permissions }));
```

As with `Command`, `next` is optional; without it, `Parallel(effects)` returns the array of values. Every branch can read the `Ask` context.

**Options for batches.** The second argument can be either `next` or an options object:

```js
// At most 5 branches run at once, for a gateway that rate limits. A limit applies to its own Parallel only:
// 3 batches at a time, each running 5 items at a time, is up to 15 calls at once.
Parallel(subscriptions.map(billOne), { limit: 5 });

// Every branch runs to completion, and `next` receives the outcomes rather than the values.
Parallel(subscriptions.map(billOne), { limit: 5, settled: true });
```

Without `settled`, one failing branch cancels the rest and becomes the result of the whole `Parallel`, so one bad record can stop a batch halfway through. With `settled: true`, every branch runs to the end and `next` receives one `Success` or `Failure` per branch, in order, so a failed record becomes something you can count rather than the end of the job. In TypeScript, write `settled` as `true` or `false`, since it changes what `next` receives; to choose at runtime, branch on the flag and write each `Parallel`.

```js
Parallel(subscriptions.map(billOne), (outcomes) => Success(outcomes.map(summarize)), { limit: 5, settled: true });
```

A `Failure` in the list holds only its error, not the record it came from, so match outcomes to records by their position in the list. To report them, read `value` from a `Success` and `error` from a `Failure`:

```js
Parallel(work, (outcomes) => Success(outcomes.map((o) => (o.type === 'Success' ? o.value : o.error.message))), {
    settled: true
});
```

In TypeScript, each outcome is a `SuccessState<T> | FailureState<E>`. Both types are exported, for a function that reads the outcomes.

**Collecting some failures and stopping on others.** Sometimes a batch should note a missing record and go on, yet stop everything when its credentials expire. For that, add `stopIf` beside `settled: true`. It gets each failure's error and the branch's index, and when it returns `true`, the other branches are cancelled. `next` still gets one outcome per branch, so what finished is not lost, and a branch that was cut short or never started is a `Failure` whose error is named `ParallelCancelled`. **A stop doesn't end the flow by itself**, so check for it in `next`:

```js
// A missing user is collected; an expired token stops the batch.
const fetchProfile = (userId) => {
    const cmdFetchProfile = () => api.getProfile(userId); // resolves to { status, body }
    return Command(cmdFetchProfile, (response) => {
        if (response.status === 401) return Failure('auth_expired');
        if (response.status === 404) return Failure('not_found');
        return Success(response.body);
    });
};

const stopsBatch = (error) => error === 'auth_expired';

// Ends the flow on the failure that stopped the batch. To report what finished instead, return a Success.
const checkProfiles = (outcomes) => {
    const stopped = outcomes.find((outcome) => outcome.type === 'Failure' && stopsBatch(outcome.error));
    return stopped ?? Success(outcomes);
};

const fetchProfiles = (userIds) =>
    Parallel(userIds.map(fetchProfile), checkProfiles, { limit: 4, settled: true, stopIf: stopsBatch });

const profiles = fetchProfiles(['u1', 'u2']);
assert.deepEqual(profiles.effects[0].next({ status: 401 }), Failure('auth_expired'));
assert.equal(stopsBatch('auth_expired'), true);
assert.equal(stopsBatch('not_found'), false);
assert.deepEqual(profiles.next([Success('ann'), Failure('auth_expired')]), Failure('auth_expired'));
assert.deepEqual(profiles.next([Failure('not_found')]), Success([Failure('not_found')]));
```

A Command whose function throws, such as on a network error, fails its branch too, so `stopIf` gets what it threw. Decide on the error's fields, such as `status` or `code`, rather than its class, because a replay hands `stopIf` the error as the trace stored it. A throw from `stopIf` itself, or an answer other than `true` or `false`, rejects the run, as a bug in a step does.

**Cancelling is a request, not a guarantee.** A cancelled branch starts no new Commands, but it doesn't interrupt the one already running: a three-step branch whose first step is running when a sibling fails finishes that step, then stops. To stop the running step itself, its function has to take the `AbortSignal` as a parameter, written without a default value, and pass it on to the I/O:

```js
// Cancellable: the request is aborted the moment a sibling branch fails.
const fetchProfile = (userId) => {
    const cmdFetchProfile = (signal) => fetch(`/users/${userId}`, { signal }).then((r) => r.json());
    return Command(cmdFetchProfile);
};

// Not cancellable: this runs to completion even after a sibling fails.
const fetchProfileUncancellable = (userId) => {
    const cmdFetchProfile = () => fetch(`/users/${userId}`).then((r) => r.json());
    return Command(cmdFetchProfile);
};
```

In TypeScript, write the parameter as optional, `(signal?: AbortSignal) =>`, because outside a `Parallel` the function is called with no signal, and a required `signal: AbortSignal` does not compile.

Watch out for a function passed by name, since it gets the signal too. Inside a `Parallel`, `Command(listUsers)` calls `listUsers(signal)`, so if `listUsers(page)` treats `page` as optional, it gets the signal as its page. Wrap such a function: `Command(() => listUsers())`.

A `Parallel` cancels only its own branches. To stop a whole run when its request is cancelled, see [Cancelling a Run](guides/hooks.md#cancelling-a-run).

Branches built by the same function share their Commands' names. Recording and replay still work, because a trace tells branches apart by their path, but a test that answers Commands by name gives every branch the same answer. To answer each branch differently, read `step.branches` in a function entry, as in [Testing a whole flow](#testing-a-whole-flow), or give each Command its own `meta.name`. With no `next`, `meta` can come second: `Command(cmdQuote, { name: 'cmdQuote:ups' })`.

When one branch fails after another has already done something, such as charging a card, wrap that branch's step in `Undo`; see [Undoing Work When a Flow Fails](#undoing-work-when-a-flow-fails).

Exact rules: [`Parallel`](REFERENCE.md#paralleleffects-next-options).

## Composing Larger Flows

`effectPipe` runs steps in a straight line, but branching and joining need no new pieces:

**A step can return a sub-pipeline.** `effectPipe(...)(value)` is a flow like any other, so a step can branch by returning one. A `Failure` in that flow stops the outer pipeline too:

```js
const processOrder = (order) => (order.isGift ? giftFlow(order) : standardFlow(order));

const fulfillment = effectPipe(validateOrder, processOrder, scheduleShipping);
```

**Use `Parallel` to join values that do not depend on each other.** When a later step needs several such values, fetch them at the same time; without `next`, the results arrive as an array, in order:

```js
const loadCheckout = effectPipe(
    (input) => Parallel([fetchCart(input.cartId), fetchUser(input.userId)]),
    ([cart, user]) => Success({ cart, user, total: cartTotal(cart) })
);
```

**Join values that depend on each other in a named step.** When step B needs step A's result and step C needs both, write a small step that runs B and passes both forward in one value. Give it a name, and the pipeline still reads as a list of steps:

```js
// Fetches the order's customer and passes on both.
const withCustomer = (order) => effectPipe(fetchCustomer, (customer) => Success({ order, customer }))(order.customerId);

const applyLoyaltyDiscount = (orderId) =>
    effectPipe(fetchOrder, withCustomer, ({ order, customer }) => Success(discountedTotal(order, customer)))(orderId);
```

**Pass only what the next steps need.** It's tempting to grow one object that collects everything computed so far, but avoid it. When a step's input is all it gets, it can't depend on a value from far upstream without showing it, stale fields don't linger, and two steps can't clash over the same key. Data also lives only as long as the flow needs it, which matters for credentials and personal data. In TypeScript, it also keeps the pipeline type-checked: if an upstream step changes what it returns, the step that reads the value fails to compile instead of getting `undefined` at runtime.

In a generator flow, the same three patterns are simpler. A step that branches into another flow is yielded like any other, as in `yield* step(processOrder(order))`. Values that don't depend on each other are joined with `const [cart, user] = yield* step(Parallel([fetchCart(input.cartId), fetchUser(input.userId)]))`. And values that do are just variables, with no step needed to pass them on together; see [Choosing between the two forms](#choosing-between-the-two-forms). The advice above still applies, though: keep each decision in a step function that takes only what it needs.

### Ending a flow early without an error

Not every early end is an error. A webhook that has already handled an event, for example, should answer `duplicate` and do nothing else. Since a pipeline stops only at a `Failure`, the step that decides ends the flow through what it returns: either a `Success` holding the result, or the rest of the flow. Make that step the last in its pipeline, because a `Success` anywhere else just passes on to the next step:

```js
const requireOrderId = (event) => (event.orderId ? Success(event) : Failure('Missing order ID.'));

// The rest of the flow, for an event seen for the first time.
const markOrderPaid = (event) => {
    const cmdMarkOrderPaid = () => orderStore.markPaid(event.orderId);
    return Command(cmdMarkOrderPaid, () => Success({ status: 'processed' }));
};

// Claiming the event decides: a duplicate ends the flow here, with a result rather than an error. The claim must check
// and record the event ID in one call, such as an insert that fails on a duplicate key; with a separate check and
// write, two deliveries arriving together would both see the event as new.
const claimEvent = (event) => {
    const cmdClaimEvent = () => eventLog.claim(event.eventId);
    return Command(cmdClaimEvent, (firstTime) => (firstTime ? markOrderPaid(event) : Success({ status: 'duplicate' })));
};

const handleEvent = (event) => effectPipe(requireOrderId, claimEvent)(event);

// Validation runs as the flow is built, so a missing order ID needs no I/O at all.
assert.deepEqual(handleEvent({ eventId: 'evt_2' }), Failure('Missing order ID.'));

const claim = handleEvent({ eventId: 'evt_1', orderId: 'order_1' });
assert.equal(commandName(claim), 'cmdClaimEvent');

// Seen before: the flow ends here with a result, not an error.
assert.deepEqual(claim.next(false), Success({ status: 'duplicate' }));

// First time: the rest of the flow runs.
const marking = claim.next(true);
assert.equal(commandName(marking), 'cmdMarkOrderPaid');
assert.deepEqual(marking.next({ paid: true }), Success({ status: 'processed' }));
```

When the rest of the flow is longer, the step returns it as a pipeline of its own, as `processOrder` does above. In a generator flow, `return` ends the flow anywhere, but keep the decision in a step all the same: `return yield* step(claimEvent(event))`.

A claim like this has to be released if a later step fails; otherwise the provider's retry is answered as `duplicate`, and the event is never processed. A flow has no `finally`, so the release goes in one of two places:

- **In the flow, with `Undo`.** Wrap the claim in `Undo`, with the release as its undo, so any `Failure` after the claim releases it, a Command that throws included; see [Undoing Work When a Flow Fails](#undoing-work-when-a-flow-fails).
- **In the code that calls `runEffect`, for a run that rejects,** since a bug rejects the run and undoes nothing. That code has the event, so it can release the claim when `runEffect` rejects.

Either way, release only a claim this run made, for example one recorded with the delivery's own ID, as in `eventLog.release(event.eventId, deliveryId)` that deletes the claim only when `deliveryId` made it. This matters because an undo also runs when the claim itself fails, so a duplicate delivery that fails would otherwise release the claim of a delivery still running.

## Writing Loops

In a generator flow, a loop is a `for` loop with `yield*`, just as in `async` code. This one pays a customer's unpaid invoices in order and stops at the first that fails:

```js
const findUnpaidInvoices = (customerId) => {
    const cmdFindUnpaid = () => billing.findUnpaid(customerId);
    return Command(cmdFindUnpaid);
};

const chargeInvoice = (invoice) => {
    const cmdChargeInvoice = () => payments.charge(invoice);
    return Retry(Command(cmdChargeInvoice), { retries: 3 });
};

const sendReceipt = (receipt) => {
    const cmdSendReceipt = () => mailer.sendReceipt(receipt);
    return Command(cmdSendReceipt);
};

const payUnpaid = effectGen(function* (customerId) {
    const invoices = yield* step(findUnpaidInvoices(customerId));
    for (const invoice of invoices) {
        const receipt = yield* step(chargeInvoice(invoice));
        yield* step(sendReceipt(receipt));
    }
    return invoices.length;
});

// Hand each step its answer; nothing runs.
const flow = payUnpaid('cus_1');
assert.equal(commandName(flow), 'cmdFindUnpaid');
const charging = flow.next([{ id: 1 }, { id: 2 }]);
assert.equal(commandName(charging.effect), 'cmdChargeInvoice'); // the Retry holds the charge as its effect
const sending = charging.next({ id: 'receipt_1' });
assert.equal(commandName(sending), 'cmdSendReceipt');
assert.equal(commandName(sending.next({ sent: true }).effect), 'cmdChargeInvoice'); // the second invoice

// An empty list runs nothing.
assert.deepEqual(payUnpaid('cus_1').next([]), Success(0));
```

Each invoice is paid after the one before it has finished, and the first that fails stops the rest, as in the `async` version.

Put a `Retry` on just the step that needs one, here the charge, since a `Retry` runs everything it wraps again (see [Retrying Transient Failures](#retrying-transient-failures)). Around the whole flow, it would charge the invoices already paid, and around the charge and the receipt together, a receipt that failed to send would charge the card again.

A `Parallel` over the list can do two things a `for` loop cannot. With `limit: 3` it runs three invoices at the same time, and with `settled: true` it tries every invoice and returns one `Success` or `Failure` for each, which a `catch` in the loop can't do, since it cannot recover. To use it, build the loop's body as a flow for one item, and map the list onto it:

```js
const payInvoice = (invoice) => effectPipe(chargeInvoice, sendReceipt)(invoice);

// In a generator flow, yield the Parallel in place of the loop.
const payEveryUnpaid = effectGen(function* (customerId) {
    const invoices = yield* step(findUnpaidInvoices(customerId));
    return yield* step(Parallel(invoices.map(payInvoice), { limit: 3, settled: true }));
});

// A pipeline writes every loop this way; limit: 1 runs one invoice at a time, as the for loop does.
const payAll = (invoices) => Parallel(invoices.map(payInvoice), { limit: 1 });
const payUnpaidInOrder = (customerId) => effectPipe(findUnpaidInvoices, payAll)(customerId);

// Both hold one branch per invoice once the list arrives.
const unpaid = [{ id: 1 }, { id: 2 }];
assert.equal(payEveryUnpaid('cus_1').next(unpaid).effects.length, 2);
assert.equal(payUnpaidInOrder('cus_1').next(unpaid).effects.length, 2);
```

A `for` loop and a `Parallel` record different paths, so if you switch one for the other, a trace recorded before the switch ends its replay in a `TimeParadox`, and you need to record it again; see [Reading a trace](guides/time-travel.md#reading-a-trace).

### Paging

Sometimes getting the list is a loop of its own, as when paging through an API with a cursor, where each request needs the cursor from the page before. Fetch one page per pass:

```js
const fetchOrdersPage = (cursor) => {
    const cmdListOrders = () => api.listOrders(cursor);
    return Retry(Command(cmdListOrders), { retries: 3 });
};

const listAllOrders = effectGen(function* () {
    const orders = [];
    let cursor = null;
    do {
        const page = yield* step(fetchOrdersPage(cursor));
        orders.push(...page.items);
        cursor = page.nextCursor;
    } while (cursor);
    return orders;
});

const secondPage = listAllOrders().next({ items: [{ id: 1 }], nextCursor: 'c2' });
assert.deepEqual(secondPage.next({ items: [{ id: 2 }], nextCursor: null }), Success([{ id: 1 }, { id: 2 }]));
```

Because each page is a step of its own, the trace records each page, a `Retry` repeats only the page that failed, and a test walks the pages as above. A pipeline writes this loop as a Command whose `next` returns the Command for the next page, until there are none.

Exact rules: [loops](REFERENCE.md#loops).

## Why Pure Effect

**vs. Temporal and durable execution (Restate, Inngest):** These are the closest relatives, built on the same idea of recording what every step returned and replaying it. The difference is that those engines store the history on a server and resume workflows automatically after a crash, while Pure Effect replays a run to test or debug it, not to finish it: a run a crash stopped stays stopped, and storing traces is up to your application. In return, there is no infrastructure to run. If a workflow has to survive a crash and carry on, use one of those engines.

**vs. Effect-TS (and fp-ts):** Effect-TS is a full ecosystem with fibers, streaming, schema validation, structured concurrency, and more, but it comes with a steep learning curve and its own vocabulary. Pure Effect takes only the idea of describing side effects as data and deliberately does less: testable pipelines, context injection, retry, parallel execution, and replayable traces. If you need fibers or streaming, use Effect-TS.

**When to use something else:** If your code does little async I/O, or testing and debugging production are not problems for you, plain async/await is simpler.

## Limitations

- **`Retry` repeats everything it wraps, including a Command's `next`.** Commands that already succeeded run again, and a retried Command whose `next` continues the flow repeats the rest of the flow with it. See [what an attempt runs again](REFERENCE.md#what-an-attempt-runs-again).
- **Cancelling a `Parallel` branch cannot stop a call already running.** A cancelled branch starts no new Commands, but a function that ignores its `AbortSignal`, or is never given one, runs to the end. See [cancellation and the signal](REFERENCE.md#cancellation-and-the-signal).
- **Inside a `Parallel`, a Command's function that takes a parameter without a default value gets the `AbortSignal` in it.** So `Command(listUsers)`, where `listUsers(page)` treats `page` as optional, gets the signal as its page inside a `Parallel` and nothing outside one. Wrap such a function, as in `Command(() => listUsers())`; see [cancellation and the signal](REFERENCE.md#cancellation-and-the-signal).
- **`redact` covers a trace, not a result.** A `Failure` holds the full error, and an error can quote what a Command sent, as a database's duplicate-key error quotes the key. Keeping it out of your logs is up to you.
- **An undo runs when anything later in the run fails, not only its own step.** A step after the point of no return, such as publishing an event once a booking is saved, undoes the booking if it fails the run. Wrap the work up to that point in `Final`, give the later step an `onExhausted` that returns a `Success`, or run it in a second `runEffect`; see [when undos run](REFERENCE.md#when-undos-run).
- **A run that rejects, or that a crash stopped, undoes nothing more.** A bug in a step or an undo rejects the run and stops the rollback where it is, so a saved booking stands. Undo such runs from a recovery job, with the same undo steps; see [A recovery job for runs that rejected](guides/failures.md#a-recovery-job-for-runs-that-rejected).
- **Replay checks the path, not the values.** Every result comes from the recording, so a replay cannot check a fix that changes what a flow computes. See [What a replay cannot check](guides/time-travel.md#what-a-replay-cannot-check).
- **A trace keeps data, not objects.** A replayed value is what JSON stores: a class instance loses its methods, a `Date` becomes a string, and a thrown error comes back as a plain `Error`, so check `error.name` rather than `instanceof`. A `retryIf` that decides by class gives up in a replay where the run tried again, a `stopIf` that decides by class stops a replay with a `TimeParadox` where the run stopped its batch, and an undo that decides by class can ask in a replay for a step the run skipped. See [what a trace keeps](REFERENCE.md#what-a-trace-keeps).
- **A trace records the input as the run starts, and a step before the first Command has already run by then.** That step runs as the flow is built, so one that changes its input, as `input.count++` does, leaves the trace holding the changed input. Return a new value rather than change the one a step receives.
- **A replay reproduces what one flow saw, not when it happened.** See [timing](REFERENCE.md#timing).
- **Configuration and recording belong to one copy of the library.** Two copies in one process, such as two versions in the dependency tree, a linked package beside an installed one, or a worker thread, do not share hooks, and a flow built with one copy and run with another records no input, so its trace cannot be replayed. `import` and `require()` load the same copy.
