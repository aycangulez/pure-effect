# Testing

This guide continues the [README](../README.md), and its examples use the Quick Start's `registerUserFlow`. It covers testing one step, a whole flow, and what a Command sends. The exact rules are in [REFERENCE.md](../REFERENCE.md#pure-effecttesting).

## Testing Without Mocks

A flow is plain data, so a test can check what it will do without running it. The tests below use `registerUserFlow` and `ensureEmailAvailable` from the [Quick Start](../README.md#quick-start).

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

Write both kinds, because only a step test sees the value passed from one step to the next. Suppose the email guard returned `Success(true)` instead of `Success(input)`. The step test would fail.

The flow test would still pass, since the calls and their order are unchanged, even though the flow now saves `true` instead of the user.

When a walk reaches a `Retry`, a `Parallel` or an `Undo`, it meets it as a step of its own. In each, `next` is the rest of the flow, and the step inside is held like this:

- A `Retry` holds the step it repeats as `effect`.
- A `Parallel` holds its branches as `effects`.
- An `Undo` holds its step as `effect` and the function that builds its undo as `undo`.

The walks in [Writing Loops](writing-flows.md#writing-loops) and [Undoing what succeeded when a branch fails](failures.md#undoing-what-succeeded-when-a-branch-fails) go through each.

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

In TypeScript, a walk needs a check at each step that the step is a Command; [Testing a flow in TypeScript](typescript.md#testing-a-flow-in-typescript) has a helper that makes that one line.

### Testing a whole flow

To run a whole flow in a test instead of walking it, `Retry` and `Parallel` included, hand `replayEffect` the answer each Command should give. Nothing is called, and no retry waits. `answers` from `pure-effect/testing` builds those answers from a table keyed by Command name.

This is the same replay that runs a failure recorded in production, only with answers written by hand; [Time-Travel Debugging](time-travel.md#time-travel-debugging) shows the recorded side:

```js
import { replayEffect } from 'pure-effect';
import { answers, assertStep } from 'pure-effect/testing';

const answer = answers({ cmdFindUser: { result: null }, cmdSaveUser: { result: { id: 1, ...input } } });
const { result } = await replayEffect(registerUserFlow(input), answer);
assert.deepEqual(assertStep(result, 'Success').value, { id: 1, ...input });
assert.deepEqual(answer.unused(), []);
```

`replayEffect` runs the flow just as it would run live, with one difference: where a Command would call its function, it asks the table instead, by the Command's name. The rest of the flow handles the answer exactly as it would in production.

Each entry in the table is one of three things:

- `{ result }` for the Command to return, or `{ error }` for it to throw. The Command gets the same answer every time it is asked.
- A list of those, handed out in turn, which is how a test reaches a `Retry`'s next attempt or its `onExhausted` fallback.
- A function that gets the step and returns `{ result }`, `{ error }`, or `undefined`, for anything a table cannot say.

An answer replaces the Command's function entirely, its `catch` included. So for a function that catches an error and returns it, answer with what it returns, not with `{ error }`. Here a save fails once, then goes through:

```js
const saveUserWithRetry = (input) => Retry(saveUser(input), { retries: 2 });

const answer = answers({ cmdSaveUser: [{ error: new Error('connection reset') }, { result: { id: 1, ...input } }] });
const { result } = await replayEffect(saveUserWithRetry(input), answer);
assert.deepEqual(result, Success({ id: 1, ...input }));
```

`assertStep(result, 'Success')` returns the result when the run succeeded. When it failed, it throws an error that names the `Failure`, which tells you far more than a bare `assert.equal(result.type, 'Success')` does.

For a run you expect to fail, use `assertStep(result, 'Failure')`. It also throws when the replay stopped at a Command the table has no answer for, so a gap in the table is not taken for the flow's own failure.

If the flow asks for a Command the table doesn't name, the replay ends in a `Failure` holding a `ReplayError`.

The opposite mistake, an answer the flow never asked for, passes silently unless the test checks `answer.unused()`. It lists each such answer, and returns `[]` when the replay used the whole table:

- `'cmdSaveUser: never asked for'` means the flow stopped earlier than the test expected.
- `'cmdSaveUser: 1 of 2 answers left'` usually means a planned retry never happened.

Check `unused()` only in a test that owns its whole table. A test that spreads a shared table into its own will see the shared entries its scenario never reached.

`answer.asked()` lists `{ name, path }` for each Command the replay asked for, in order, undo steps included, and `answer.names()` lists just their names. Use them to check that a step was or was not asked for.

Inside a `Parallel`, the order is the order steps finished in, so check membership or paths there.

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

`answers` returns an ordinary `Resolver`, so a test can also write one by hand: a function that gets each step, with its `name`, `path` and `branches`, and returns `{ result }`, `{ error }`, or `undefined`.

Two names besides your Commands may come up:

- **`'Parallel'`**, when a `Parallel` asks about its own decision. A table leaves that name out, so the branches run as written.
- **`'Undo'`**, when a flow that undoes work asks whether each undo starts. A table leaves that out too, and the replay decides as a live run would: it starts the undo, except in a branch already cancelled.

Name `'Undo'` only to test one outcome on purpose, such as an undo a cancelled branch refused; see [`pure-effect/testing`](../REFERENCE.md#pure-effecttesting).

For a flow that undoes work, `everyRun` checks one rule over every combination of answers; see [Checking every way a flow can fail](failures.md#checking-every-way-a-flow-can-fail).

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
