# Pure Effect

[![npm version](https://img.shields.io/npm/v/pure-effect)](https://www.npmjs.com/package/pure-effect) [![CI](https://github.com/aycangulez/pure-effect/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aycangulez/pure-effect/actions/workflows/ci.yml) [![node](https://img.shields.io/node/v/pure-effect)](https://www.npmjs.com/package/pure-effect) [![license](https://img.shields.io/npm/l/pure-effect)](https://github.com/aycangulez/pure-effect/blob/main/LICENSE)

**Pure Effect** lets you test business logic without mocks, and replay production failures on your own machine.

You write a flow as a list of small steps. Each call to a database or an API is described first and made later, when you run the flow.

So a test can hand the flow an answer and check what it does next, and a recorded production run can go through the same flow again with no database or network.

**On this page:** [Features](#features) · [Installation](#installation) · [Quick Start](#quick-start) · [Building Blocks](#building-blocks) · [Common Workflows](#common-workflows) · [Before You Ship](#before-you-ship) · [Where to Go Next](#where-to-go-next)

## Features

- Test flows without mocks, and replay production failures the same way
- Read request values, such as the tenant, from any step with `Ask`, without passing them along
- Built-in retry, and parallel execution that cancels the other branches on the first failure
- Undo earlier steps when a later one fails, with `Undo` and `Final`
- OpenTelemetry-ready via lifecycle hooks, with a reference integration to copy
- Zero dependencies, about 18 KB minified and gzipped
- Works in JavaScript on Node 22 or later, and in TypeScript 5.1 or later (full generics, bundled `.d.ts`)

## Installation

```
npm install pure-effect
```

## Quick Start

This example registers a user: check the input, make sure the email is free, save the user.

**1. Write the steps.** Each step is a small function that returns one of three things: `Success` to go on, `Failure` to stop, or a `Command` that describes a call to make.

```js
import { Success, Failure, Command, effectPipe, runEffect } from 'pure-effect';

// No call to make: just check the input.
const validateRegistration = (input) => {
    if (!input.email.includes('@')) return Failure('Invalid email.');
    if (input.password.length < 8) return Failure('Password too short.');
    return Success(input);
};

// A call to make, and what to do with its answer.
const ensureEmailAvailable = (input) => {
    const cmdFindUser = () => db.findUser(input.email);
    const next = (found) => (found ? Failure('Email already in use.') : Success(input));
    return Command(cmdFindUser, next);
};

// With no second function, the answer is passed on as it is.
const saveUser = (input) => {
    const cmdSaveUser = () => db.saveUser(input);
    return Command(cmdSaveUser);
};
```

**2. Join them into a flow.** `effectPipe` runs the steps in order and hands each one the value the step before it returned. The flow stops at the first `Failure`.

```js
const registerUserFlow = (input) => effectPipe(validateRegistration, ensureEmailAvailable, saveUser)(input);
```

If you prefer the look of `async`/`await`, you can write the same flow with [`effectGen`](#effectgen-the-same-flow-written-like-async-code).

**3. Run it.** This is where the calls are made.

```js
async function registerUser(input) {
    const result = await runEffect(registerUserFlow(input));

    if (result.type === 'Success') console.log('User created:', result.value);
    else console.error('Not created:', result.error);
}
```

**4. Test it.** Give a step the answer the database would have given. Nothing is called.

```js
import assert from 'node:assert/strict';

const ada = { email: 'ada@example.com', password: 'correct-horse' };

assert.deepEqual(registerUserFlow({ ...ada, email: 'oops' }), Failure('Invalid email.'));
assert.deepEqual(ensureEmailAvailable(ada).next({ id: 1 }), Failure('Email already in use.'));
assert.deepEqual(ensureEmailAvailable(ada).next(null), Success(ada));
```

**5. Record a run and replay it.** The replay uses the recorded answers, so it needs no database.

```js
import { recordEffect, replayEffect } from 'pure-effect';
import { assertReproduced } from 'pure-effect/testing';

// Keep the password out of the recording. The same length still passes the length check on replay.
const redact = (value) => (value?.password ? { ...value, password: '*'.repeat(value.password.length) } : value);

const { trace } = await recordEffect(registerUserFlow(ada), { redact });
const replay = await replayEffect(registerUserFlow(trace.initialInput), trace);

assertReproduced(replay); // throws if the replay went differently from the recorded run
```

## Building Blocks

Everything in this section is imported from `pure-effect`.

Every flow uses the ones up to `runEffect`, with either `effectPipe` or `effectGen` to join the steps. Add the others when you need them.

### `Success` and `Failure`: go on, or stop

`Success(value)` passes a value to the next step. `Failure(error)` stops the flow and gives the error to whoever called `runEffect`.

**Return a `Failure` when your logic says no,** such as an email already in use. It is never retried. **Let a call throw when it breaks,** such as on a timeout. `Retry` can try it again, and if nothing does, the caller gets a `Failure` holding the error.

**Learn more:** [Which errors to return and which to throw](guides/failures.md#which-errors-are-data)

### `Command`: describe a call

`Command(call, next)` holds a function that makes the call, and a function that turns its answer into the next step.

```js
const cmdFindUser = () => db.findUser('ada@example.com');
const findAda = Command(cmdFindUser, (user) => (user ? Success(user) : Failure('No such user.')));
```

**Watch out:** give the function a name, as `cmdFindUser` has here, because recordings and tests find the call by it. Keep it to one call, because tests never run it.

**Learn more:** [All the ways to write a `Command`](REFERENCE.md#commandcmdfn-nextfn-meta)

### `effectPipe`: join steps into a flow

`effectPipe(stepA, stepB, stepC)` returns a function that runs the steps in order. Each step gets the value the one before it returned. A step can return another flow, so you can build big flows from small ones.

```js
const sendWelcome = (user) => {
    const cmdSendWelcome = () => mailer.sendWelcome(user.email);
    return Command(cmdSendWelcome, () => Success(user));
};

const signUp = (input) => effectPipe(registerUserFlow, sendWelcome)(input);
```

**Watch out:** the next step sees only what you return. `sendWelcome` returns `Success(user)`, so the flow ends with the user and not with the mailer's reply.

**Learn more:** [Composing larger flows](guides/writing-flows.md#composing-larger-flows)

### `effectGen`: the same flow, written like `async` code

`effectGen` is the alternative to `effectPipe`. Write `yield* step(...)` where you would write `await`:

```js
import { effectGen, step } from 'pure-effect';

const registerUserFlowGen = effectGen(function* (input) {
    yield* step(validateRegistration(input));
    yield* step(ensureEmailAvailable(input));
    return yield* step(saveUser(input));
});
```

Both build the same flow, and you can mix them. `effectGen` is handy when a step needs a result from further back, since earlier results stay in variables, and for loops, since a plain `for` loop works.

**Watch out:** a `catch` around `yield*` can log an error but cannot recover from it. Use `Retry` with `onExhausted`, or catch the error inside the Command's function.

**Learn more:** [Generators and pipelines](guides/writing-flows.md#generators-and-pipelines)

### `runEffect`: run the flow

`await runEffect(flow, context)` makes the calls and returns a `Success` or a `Failure`. Call it at the edge of your app, such as in a route handler.

**Watch out:** a bug in a step or a `next`, such as reading a field of `undefined`, throws instead of coming back as a `Failure`. A step before the first call runs while the flow is being built, so put `registerUserFlow(input)` inside your `try` too.

**Learn more:** [Everything `runEffect` accepts and returns](REFERENCE.md#runeffecteffect-context-callconfig)

### `Ask`: read request values

`Ask` reads the `context` object given to `runEffect`, so you don't have to pass a tenant or a request ID through every step.

```js
const findProduct = (productId) =>
    Ask(({ tenant }) => {
        const cmdFindProduct = () => db[tenant].findProduct(productId);
        return Command(cmdFindProduct);
    });
```

**Watch out:** the context is saved in every recording, so put plain values in it, never a database client or a secret.

**Learn more:** [Passing runtime context](guides/writing-flows.md#passing-runtime-context)

### `Retry`: try a failed call again

`Retry` makes the call again when it throws. It never retries a `Failure` your step returned.

```js
// Up to three calls in all, waiting 200ms, then 400ms.
const saveUserWithRetry = (input) => Retry(saveUser(input), { retries: 2, delay: 200, backoff: 2 });
```

**Watch out:** `Retry` repeats everything inside it. Wrap one Command, not a whole flow, or a failed receipt email could charge the card again.

**Learn more:** [Retrying transient failures](guides/failures.md#retrying-transient-failures)

### `Parallel`: do several things at once

`Parallel` runs steps at the same time and gives you their values in order. If one fails, the others are cancelled.

```js
const loadDashboard = (userId) =>
    Parallel([getProfile(userId), getOrders(userId)], ([profile, orders]) => Success({ profile, orders }));
```

Add `limit: 5` to run at most five at a time, or `settled: true` to keep going when one fails.

**Watch out:** cancelling starts no new calls, but a call already running goes on unless its function uses the `AbortSignal` it is given.

**Learn more:** [Running effects in parallel](guides/writing-flows.md#running-effects-in-parallel)

### `Undo` and `Final`: reverse a step if a later one fails

`Undo(step, undo)` pairs a step with the one that reverses it. If the run ends in a `Failure`, the undos run, latest first. `Final(flow)` marks a point of no return: once that flow has succeeded, nothing later undoes it.

```js
const reserveStock = (order) => Undo(holdStock(order.id), () => releaseStock(order.id));
```

**Watch out:** the undo also runs when its own step fails, because a call that timed out may still have gone through. Make it safe to run when there is nothing to undo.

**Learn more:** [Undoing work when a flow fails](guides/failures.md#undoing-work-when-a-flow-fails)

### `recordEffect` and `replayEffect`: record a run, run it again

`recordEffect` runs a flow and also returns a trace: the input, and what each call returned. `replayEffect` runs the flow from that trace, or from answers you write yourself in a test, without making any calls.

**Watch out:** a trace holds real data. Use `redact` to remove passwords and personal details before you store it.

**Learn more:** [Time-travel debugging](guides/time-travel.md#time-travel-debugging)

## Common Workflows

### Answer an HTTP request

Run the flow in the handler and turn its result into a status code. Send the client only the errors you meant it to see:

```js
app.post('/users', async (req, res) => {
    const result = await runEffect(registerUserFlow(req.body), { requestId: req.id });

    if (result.type === 'Success') return res.status(201).json({ id: result.value.id });
    // Our own steps return strings. Anything else is a broken call, and its details stay on the server.
    if (typeof result.error === 'string') return res.status(400).json({ error: result.error });
    res.status(500).json({ error: 'Something went wrong.' });
});
```

### Call an unreliable API

Retry the live call, and fall back to a saved value when it keeps failing:

```js
const fetchCachedPrice = (sku) => {
    const cmdFetchCachedPrice = () => cache.get(sku);
    return Command(cmdFetchCachedPrice);
};

const fetchPrice = (sku) => {
    const cmdFetchPrice = () => pricing.get(sku); // throws on a network error or a 5xx
    return Retry(Command(cmdFetchPrice), {
        retries: 3,
        delay: 200,
        backoff: 2,
        onExhausted: () => fetchCachedPrice(sku)
    });
};
```

Without `onExhausted`, the flow stops with a `Failure` holding `{ retryExhausted, lastError, retries }`. To give up early on an error that won't go away, such as a 404, use [`retryIf`](guides/failures.md#retrying-transient-failures).

### Process a batch without stopping at the first failure

With `settled: true`, you get one `Success` or `Failure` per item, in the same order as the list:

```js
const billCustomer = (customer) => {
    const cmdCharge = () => payments.charge(customer.id, customer.total);
    return Command(cmdCharge);
};

const billAll = (customers) => {
    const report = (outcomes) => {
        const unpaid = customers.filter((customer, i) => outcomes[i].type === 'Failure');
        return Success({ paid: customers.length - unpaid.length, unpaid });
    };
    return Parallel(customers.map(billCustomer), report, { limit: 5, settled: true });
};

// Test it by handing it the outcomes.
const customers = [
    { id: 'c1', total: 20 },
    { id: 'c2', total: 35 }
];
const billed = billAll(customers).next([Success('ok'), Failure('card_declined')]);
assert.deepEqual(billed, Success({ paid: 1, unpaid: [customers[1]] }));
```

To take items one by one and stop at the first failure, use `{ limit: 1 }` without `settled`; see [Writing loops](guides/writing-flows.md#writing-loops).

### Undo earlier steps when a later one fails

Here a declined card releases the seat. If all your writes go to one database, use a transaction inside one Command instead: it is simpler, and it survives a crash.

```js
const releaseSeat = (booking) => {
    const cmdReleaseSeat = () => airline.release(booking.id); // releasing a seat never held does nothing
    return Command(cmdReleaseSeat);
};

const holdSeat = (booking) => {
    const cmdHoldSeat = () => airline.hold(booking.id, booking.flight);
    return Undo(
        Command(cmdHoldSeat, () => Success(booking)),
        () => releaseSeat(booking)
    );
};

const chargeCard = (booking) => {
    const cmdChargeCard = () => payments.charge(booking.id, booking.total);
    return Command(cmdChargeCard, () => Success(booking));
};

const bookSeat = (booking) => effectPipe(holdSeat, chargeCard)(booking);
```

The caller still gets the original `Failure`. An undo that fails is not in the result, so send it to a person with [`onUndoFailed`](guides/failures.md#undoing-work-when-a-flow-fails).

### Test a whole flow

List the answer each call should give, by name, and replay the flow. `Retry`, `Parallel` and `Undo` all run as they would live, but nothing is called and no retry waits:

```js
import { answers } from 'pure-effect/testing';

const answer = answers({
    cmdFindUser: { result: null },
    cmdSaveUser: { error: new Error('Database unavailable.') } // makes the call throw
});
const { result } = await replayEffect(registerUserFlow(ada), answer);

assert.equal(result.error.message, 'Database unavailable.');
assert.deepEqual(answer.names(), ['cmdFindUser', 'cmdSaveUser']); // what was asked for, in order
```

[Testing](guides/testing.md) covers answering a retry differently each time, and checking what a call sends.

### Replay a production failure

Turn on recording once, at startup. It keeps every run that failed, and a few that worked:

```js
import { enableRecording } from 'pure-effect/flight-recorder';

enableRecording({
    sink: (trace) => putObject(`traces/${trace.flowName}/${crypto.randomUUID()}.json`, JSON.stringify(trace)),
    redact // from the Quick Start
});

// Name each run, so you can tell the traces apart.
const register = (input) => runEffect(registerUserFlow(input), {}, { flowName: 'registerUser' });
```

When something breaks, download the trace and keep it as a test:

```js
it('replays the failed signup', async () => {
    const trace = JSON.parse(readFileSync('test/traces/failed-signup.json', 'utf8'));
    assertReproduced(await replayEffect(registerUserFlow(trace.initialInput), trace));
});
```

This test passes while the bug is still there, because it checks that the flow does what it did in production. Once you fix the bug, change the test to expect the right result. [Time-travel debugging](guides/time-travel.md) shows how, and [Recording in production](guides/recording.md) covers storage and privacy.

## Before You Ship

Know these before a flow goes live:

- **`Retry` around more than one Command** repeats the ones that already worked, charges included.
- **A `Command` whose `next` starts another Command** is the same trap: inside a `Retry`, both run again. Continue in a later step instead.
- **A crash or a bug undoes nothing.** `Undo` runs only when the run ends in a `Failure`. For the rest you need a [recovery job](guides/failures.md#a-recovery-job-for-runs-that-rejected).
- **Any later `Failure` sets off an `Undo`,** even one in a step that hardly matters, such as sending an event. Wrap the work before it in `Final`.
- **Keep the record your recovery job looks for outside the flow.** An undo runs even when another one failed, so an undo that deletes that record hides what is left to undo. The [recovery job template](guides/failures.md#a-recovery-job-for-runs-that-rejected) shows where to keep it.
- **`redact` cleans traces, not results.** An error in a `Failure` can still hold personal data, so check what you log.
- **A replay takes every answer from the recording,** so it cannot show that a query is right or that a sum is now correct. Test those directly.

[RULES.md](RULES.md) has the thirteen rules for writing a flow, and [Limitations](REFERENCE.md#limitations) has the full list of limits.

## Where to Go Next

| If you want to | Read |
| --- | --- |
| Convert `async` code, write loops, share request values, run steps in parallel | [Writing Flows](guides/writing-flows.md) |
| Test steps, whole flows, and what a call sends | [Testing](guides/testing.md) |
| Handle errors, retry, undo, recover after a crash | [Handling Failure](guides/failures.md) |
| Replay a recorded run and prove a fix | [Time-Travel Debugging](guides/time-travel.md) |
| Record every run, keep secrets out, limit storage | [Recording in Production](guides/recording.md) |
| Add logs, alerts, rules every call must pass, or OpenTelemetry | [Hooks](guides/hooks.md) |
| Type errors and context | [TypeScript](guides/typescript.md) |
| Avoid the common mistakes | [Rules](RULES.md) |
| Look up an exact rule or option | [Reference](REFERENCE.md) |
