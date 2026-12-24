# Writing Flows

This guide continues the [README](../README.md), and its examples use the Quick Start's `registerUserFlow`, and `input` stands for a user such as its `ada`.

It covers moving from `async`/`await`, the two ways to write a flow, reading request values, running steps in parallel, joining flows together, and loops. The exact rules are in [REFERENCE.md](../REFERENCE.md#building-flows).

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

In the table, `cmdFindUser` is the named function `() => db.findUser(email)`, and `findUser` stands for a step that returns the Command, as `ensureEmailAvailable` does in the Quick Start. Note that a `catch` around `yield*` can log and rethrow, but it cannot recover; see [Which Errors Are Data](failures.md#which-errors-are-data).

One rule sits behind both columns: each decision lives in a small step function that receives the answer it depends on and returns `Success` or `Failure`. JavaScript can't stop the code between two steps from doing I/O, so the library relies on this habit instead.

The habit pays off three ways:

- A call that does I/O stands out.
- A test can call each decision directly, with no mock.
- A replay can run every decision again against the recorded answers.

That is why a flow has more small functions than its `async` version. A pipeline joins those steps with `effectPipe`, and a generator flow lists them in order with `yield*`.

An `if` around a `yield*` does work, but it's better to leave decisions to step functions, so that each can be read, tested and reused on its own. A `for` loop that runs a step for each item is fine, since it decides nothing.

The Quick Start's `registerUserFlow` is this function translated row by row, plus a check on the password: each `await` became a Command, the code after it became that Command's `next`, and each `throw` became a `Failure`.

```js
async function registerUserAsync(input) {
    if (!input.email.includes('@')) throw new Error('Invalid email.');
    const found = await db.findUser(input.email);
    if (found) throw new Error('Email already in use.');
    return db.saveUser(input);
}
```

The difference shows in the tests. To reach the branch where the email is taken, a test of `registerUserAsync` has to replace `db.findUser` and `db.saveUser` with mocks, run the function, and put them back. The flow's test just hands the one step its answer: `ensureEmailAvailable(input).next({ id: 1 })`.

In fairness, the mocks do check one thing that test cannot: the arguments each call received. [Testing what a Command sends](testing.md#testing-what-a-command-sends) shows how to cover those.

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

## Generators and Pipelines

There are two ways to join steps into a flow. The Quick Start's `registerUserFlow` is a pipeline: it lists the step functions, and `effectPipe` hands each one the value the step before it returned. A generator flow reads like `async` code instead, with `yield* step(...)` where you would write `await`:

```js
import { effectGen, step, recordEffect, replayEffect } from 'pure-effect';
import { assertReproduced } from 'pure-effect/testing';

const registerUserFlowGen = effectGen(function* (input) {
    yield* step(validateRegistration(input));
    yield* step(ensureEmailAvailable(input));
    return yield* step(saveUser(input));
});

// Both forms make the same flow, so a run recorded from one replays through the other.
const { trace } = await recordEffect(registerUserFlow(input));
assertReproduced(await replayEffect(registerUserFlowGen(trace.initialInput), trace));
```

Recording, replay, `Retry`, `Parallel` and tests work the same for both. The one exception is a loop: a `for` loop records differently from a `Parallel`, as [Writing Loops](#writing-loops) explains.

Pick whichever reads better. You can mix them, and a step function works in either. In a pipeline, each step sees only the value it is handed. In a generator, earlier results stay in scope as variables.

That helps when a step needs more than the result just before it. Here the welcome email needs both the saved user and the workspace created for them:

```js
import { commandName } from 'pure-effect';

const onboardUser = effectGen(function* (input) {
    const user = yield* step(registerUserFlow(input));

    const cmdCreateWorkspace = () => db.createWorkspace(user.id);
    const workspace = yield* step(Command(cmdCreateWorkspace));

    const cmdSendWelcome = () => mailer.sendWelcome(user.email, workspace.name);
    yield* step(Command(cmdSendWelcome));

    return { user, workspace };
});

// Hand each Command the answer you choose, as the Testing guide shows; nothing runs.
const user = { id: 1, ...input };
const workspace = { id: 'ws_1', name: 'Personal' };
const creating = onboardUser(input).next(null).next(user); // no user found, then the saved user
assert.equal(commandName(creating), 'cmdCreateWorkspace');
const welcoming = creating.next(workspace);
assert.equal(commandName(welcoming), 'cmdSendWelcome');

// The user saved two steps back is still in scope at the end.
assert.deepEqual(welcoming.next({ sent: true }), Success({ user, workspace }));
```

So if a step needs a result from further back than the step before it, use a generator. As a pipeline, this flow would need a named step that passes the user and the workspace on together; see [Composing Larger Flows](#composing-larger-flows).

In either form, keep decisions in step functions, as `registerUserFlowGen` does, so each can be tested on its own.

The body runs again from the top for each `Retry` attempt and each run of the flow, just as an `async` function does when called again. A test that hands an earlier step a different answer runs it again too.

So the body should touch only its own variables, and get `Date.now()` or a random ID from a Command, so that a replay sees the recorded value.

For more, see [What runs once, and what runs again](../REFERENCE.md#what-runs-once-and-what-runs-again) and [How a generator flow stops](../REFERENCE.md#how-a-generator-flow-stops).

A `catch` around `yield*` can log and rethrow, but it cannot recover. To handle an error, catch it inside the Command's function and return it as data, as [Which Errors Are Data](failures.md#which-errors-are-data) shows.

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

Recording stores the context alongside the trace, so `Ask` replays with the values the original request saw. That makes the context a good home for the time a request started: read it once where you call `runEffect`, as in `{ now: Date.now() }`.

A time the flow needs later, such as after a slow call, should come from a Command instead.

Keep the context to plain values such as IDs, flags and settings. Recording copies it into every trace, so a database client or connection pool in it would put its connection string there. Instead, reach a service from the Command's function, as `findProduct` reaches `db`.

To run a flow against a test database, have the function that builds it take its services as parameters. To test what a Command sends, see [Testing what a Command sends](testing.md#testing-what-a-command-sends).

The context is also where permissions come from. Check them with `Ask` in a step that runs before the first Command that writes anything, so a refused request stops before anything is half done.

A hook can refuse a Command too, but it stops the run wherever that Command happens to be. So save hooks for a rule every flow must keep: tag a Command with `meta`, such as `{ risk: 'high' }`, and let an `onBeforeCommand` hook refuse it at runtime. See [Guardrails](hooks.md#guardrails).

Hooks see the context too, so a log line can carry the request's ID; see [Logging, metrics and alerts](hooks.md#logging-metrics-and-alerts).

In TypeScript, [Typed context with `Ask`](typescript.md#typed-context-with-ask) shows how to type the context.

Exact rules: [the context](../REFERENCE.md#the-context).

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

Without `settled`, one failing branch cancels the rest and becomes the result of the whole `Parallel`, so one bad record can stop a batch halfway through.

With `settled: true`, every branch runs to the end and `next` receives one `Success` or `Failure` per branch, in order. A failed record becomes something you can count rather than the end of the job.

In TypeScript, write `settled` as `true` or `false`, since it changes what `next` receives. To choose at runtime, branch on the flag and write each `Parallel`.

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

**Collecting some failures and stopping on others.** Sometimes a batch should note a missing record and go on, yet stop everything when its credentials expire. For that, add `stopIf` beside `settled: true`.

It gets each failure's error and the branch's index, and when it returns `true`, the other branches are cancelled.

`next` still gets one outcome per branch, so what finished is not lost. A branch that was cut short or never started is a `Failure` whose error is named `ParallelCancelled`. **A stop doesn't end the flow by itself**, so check for it in `next`:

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
```

A test checks each decision by calling it, and nothing runs:

```js
const profiles = fetchProfiles(['u1', 'u2']);
assert.deepEqual(profiles.effects[0].next({ status: 401 }), Failure('auth_expired'));
assert.equal(stopsBatch('auth_expired'), true);
assert.equal(stopsBatch('not_found'), false);
assert.deepEqual(profiles.next([Success('ann'), Failure('auth_expired')]), Failure('auth_expired'));
assert.deepEqual(profiles.next([Failure('not_found')]), Success([Failure('not_found')]));
```

A Command whose function throws, such as on a network error, fails its branch too, so `stopIf` gets what it threw. Decide on the error's fields, such as `status` or `code`, rather than its class, because a replay hands `stopIf` the error as the trace stored it.

`stopIf` can keep a count, for example to stop on the third failure. Create the count in the step that builds the `Parallel`, because one kept outside the flow carries over into the next run and into a replay.

A throw from `stopIf` itself, or an answer other than `true` or `false`, rejects the run, as a bug in a step does.

**Cancelling is a request, not a guarantee.** A cancelled branch starts no new Commands, but it doesn't interrupt the one already running. A three-step branch whose first step is running when a sibling fails finishes that step, then stops.

To stop the running step itself, its function has to take the `AbortSignal` as a parameter, written without a default value, and pass it on to the I/O:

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

A `Parallel` cancels only its own branches. To stop a whole run when its request is cancelled, see [Cancelling a Run](hooks.md#cancelling-a-run).

Branches built by the same function share their Commands' names. Recording and replay still work, because a trace tells branches apart by their path, but a test that answers Commands by name gives every branch the same answer. To answer each branch differently, do one of these:

- Read `step.branches` in a function entry, as in [Testing a whole flow](testing.md#testing-a-whole-flow).
- Give each Command its own `meta.name`. With no `next`, `meta` can come second: `Command(cmdQuote, { name: 'cmdQuote:ups' })`.

When one branch fails after another has already done something, such as charging a card, wrap that branch's step in `Undo`; see [Undoing Work When a Flow Fails](failures.md#undoing-work-when-a-flow-fails).

Exact rules: [`Parallel`](../REFERENCE.md#paralleleffects-next-options).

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

**Join values that depend on each other in a named step.** When step B needs step A's result and step C needs both, write a small step that runs B and passes both forward in one value:

```js
// Fetches the order's customer and passes on both.
const withCustomer = (order) => effectPipe(fetchCustomer, (customer) => Success({ order, customer }))(order.customerId);

const applyLoyaltyDiscount = (orderId) =>
    effectPipe(fetchOrder, withCustomer, ({ order, customer }) => Success(discountedTotal(order, customer)))(orderId);
```

**Pass only what the next steps need.** It's tempting to grow one object that collects everything computed so far, but avoid it:

- When a step's input is all it gets, it can't depend on a value from far upstream without showing it.
- Stale fields don't linger, and two steps can't clash over the same key.
- Data lives only as long as the flow needs it, which matters for credentials and personal data.
- In TypeScript, if an upstream step changes what it returns, the step that reads the value fails to compile instead of getting `undefined` at runtime.

In a generator flow, the same three patterns are simpler; see [Generators and Pipelines](#generators-and-pipelines):

- A step that branches into another flow is yielded like any other, as in `yield* step(processOrder(order))`.
- Values that don't depend on each other are joined with `const [cart, user] = yield* step(Parallel([fetchCart(input.cartId), fetchUser(input.userId)]))`.
- Values that do are just variables, with no step needed to pass them on together.

The advice above still applies: keep each decision in a step function that takes only what it needs.

### Ending a flow early without an error

Not every early end is an error. A webhook that has already handled an event, for example, should answer `duplicate` and do nothing else.

A pipeline stops only at a `Failure`, so the step that decides ends the flow through what it returns: either a `Success` holding the result, or the rest of the flow.

Make that step the last in its pipeline, because a `Success` anywhere else just passes on to the next step:

```js
const requireOrderId = (event) => (event.orderId ? Success(event) : Failure('Missing order ID.'));

// The rest of the flow, for an event seen for the first time.
const markOrderPaid = (event) => {
    const cmdMarkOrderPaid = () => orderStore.markPaid(event.orderId);
    return Command(cmdMarkOrderPaid, () => Success({ status: 'processed' }));
};

// Claiming the event decides: a duplicate ends the flow here, with a result rather than an error.
const claimEvent = (event) => {
    const cmdClaimEvent = () => eventLog.claim(event.eventId);
    return Command(cmdClaimEvent, (firstTime) => (firstTime ? markOrderPaid(event) : Success({ status: 'duplicate' })));
};

const handleEvent = effectPipe(requireOrderId, claimEvent);
```

A test walks each way the flow can end, and nothing runs:

```js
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

**The claim must check and record the event ID in one call,** such as an insert that fails on a duplicate key. With a separate check and write, two deliveries arriving together would both see the event as new.

When the rest of the flow is longer, the step returns it as a pipeline of its own, as `processOrder` does above. In a generator flow, `return` ends the flow anywhere, but keep the decision in a step all the same: `return yield* step(claimEvent(event))`.

A claim like this has to be released if a later step fails; otherwise the provider's retry is answered as `duplicate`, and the event is never processed. A flow has no `finally`, so the release goes in one of two places:

- **In the flow, with `Undo`.** Wrap the claim in `Undo`, with the release as its undo, so any `Failure` after the claim releases it, a Command that throws included; see [Undoing Work When a Flow Fails](failures.md#undoing-work-when-a-flow-fails).
- **In the code that calls `runEffect`, for a run that rejects,** since a bug rejects the run and undoes nothing. That code has the event, so it can release the claim when `runEffect` rejects.

Either way, release only a claim this run made. One way is to record the claim with the delivery's own ID, and have `eventLog.release(event.eventId, deliveryId)` delete it only when `deliveryId` made it.

This matters because an undo also runs when the claim itself fails. A duplicate delivery that fails would otherwise release the claim of a delivery still running.

## Writing Loops

In a generator flow, a loop is a `for` loop with `yield*`, just as in `async` code. This one pays a customer's unpaid invoices in order and stops at the first that fails:

```js
const findUnpaid = (customerId) => Command(() => billing.findUnpaid(customerId), { name: 'cmdFindUnpaid' });
const chargeInvoice = (invoice) =>
    Retry(
        Command(() => payments.charge(invoice), { name: 'cmdChargeInvoice' }),
        { retries: 3 }
    );
const sendReceipt = (receipt) => Command(() => mailer.sendReceipt(receipt), { name: 'cmdSendReceipt' });

const payUnpaid = effectGen(function* (customerId) {
    const invoices = yield* step(findUnpaid(customerId));
    for (const invoice of invoices) {
        const receipt = yield* step(chargeInvoice(invoice));
        yield* step(sendReceipt(receipt));
    }
    return invoices.length;
});
```

A test hands each Command its answer, with no I/O. With two unpaid invoices, the flow charges and sends a receipt twice:

```js
import { answers } from 'pure-effect/testing';

const answer = answers({
    cmdFindUnpaid: { result: [{ id: 1 }, { id: 2 }] },
    cmdChargeInvoice: [{ result: { id: 'r_1' } }, { result: { id: 'r_2' } }],
    cmdSendReceipt: [{ result: {} }, { result: {} }]
});
const { result } = await replayEffect(payUnpaid('cus_1'), answer);
assert.deepEqual(result, Success(2));
assert.deepEqual(answer.names().slice(1), ['cmdChargeInvoice', 'cmdSendReceipt', 'cmdChargeInvoice', 'cmdSendReceipt']);
```

Each invoice is paid after the one before it has finished, and the first that fails stops the rest, as in the `async` version.

Put a `Retry` on just the step that needs one, here the charge, since a `Retry` runs everything it wraps again (see [Retrying Transient Failures](failures.md#retrying-transient-failures)):

- Around the whole flow, it would charge the invoices already paid.
- Around the charge and the receipt together, a receipt that failed to send would charge the card again.

A `Parallel` over the list can do two things a `for` loop cannot. With `limit: 3` it runs three invoices at the same time.

With `settled: true` it tries every invoice and returns one `Success` or `Failure` for each; a `catch` in the loop can't do that, since it cannot recover.

To use it, build the loop's body as a flow for one item, and map the list onto it:

```js
const payInvoice = (invoice) => effectPipe(chargeInvoice, sendReceipt)(invoice);

// In a generator flow, yield the Parallel in place of the loop.
const payEveryUnpaid = effectGen(function* (customerId) {
    const invoices = yield* step(findUnpaid(customerId));
    return yield* step(Parallel(invoices.map(payInvoice), { limit: 3, settled: true }));
});

// A pipeline writes every loop this way; limit: 1 runs one invoice at a time, as the for loop does.
const payAll = (invoices) => Parallel(invoices.map(payInvoice), { limit: 1 });
const payUnpaidInOrder = (customerId) => effectPipe(findUnpaid, payAll)(customerId);

// Both hold one branch per invoice once the list arrives.
const unpaid = [{ id: 1 }, { id: 2 }];
assert.equal(payEveryUnpaid('cus_1').next(unpaid).effects.length, 2);
assert.equal(payUnpaidInOrder('cus_1').next(unpaid).effects.length, 2);
```

A `for` loop and a `Parallel` record different paths, so if you switch one for the other, a trace recorded before the switch ends its replay in a `TimeParadox`, and you need to record it again; see [Reading a trace](time-travel.md#reading-a-trace).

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

Because each page is a step of its own, the trace records each page, a `Retry` repeats only the page that failed, and a test walks the pages as above.

A pipeline writes this loop as a Command whose `next` returns the Command for the next page, until there are none.

Exact rules: [loops](../REFERENCE.md#loops).
