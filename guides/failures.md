# Handling Failure

This guide continues the [README](../README.md). It covers which errors a flow returns and which it lets a Command throw, how to retry a call, how a `try`/`catch` translates, and how to undo what succeeded when a later step fails. The exact rules are in [REFERENCE.md](../REFERENCE.md#building-flows).

## Which Errors Are Data

Pure Effect has no catch, on purpose. A flow's outcomes are of two kinds, and each is written differently.

**An outcome the flow handles is data.** A Command's `next` receives the result and can return any Effect, including a fallback pipeline. When the I/O can reject, catch the error inside the Command's function and return it as a value:

```js
const fetchCachedPrice = (sku) => {
    const cmdFetchCachedPrice = () => cache.get(sku);
    return Command(cmdFetchCachedPrice, (price) => Success({ ...price, stale: true }));
};

const fetchPrice = (sku) => {
    const cmdFetchLivePrice = () =>
        pricing
            .get(sku)
            .then((price) => ({ ok: true, price }))
            .catch((error) => ({ ok: false, code: error.code, message: error.message }));
    return Command(cmdFetchLivePrice, (r) => (r.ok ? Success({ ...r.price, stale: false }) : fetchCachedPrice(sku)));
};
```

The failed attempt is recorded as that Command's result, with the error's `code` and `message`, so a replay takes the same fallback branch.

Copy the fields you need rather than returning the error itself, because an error stored inside a result loses its class and its stack; see [What a trace keeps](../REFERENCE.md#what-a-trace-keeps).

A thrown error loses its class in a replay. It comes back as a plain `Error` that keeps its `name`. So wherever you check a thrown error, such as in `retryIf`, in `onExhausted` or in the run's result, check its `name` or `code`, not `instanceof`.

**A `Failure` stops the flow.** It goes back to the code that called `runEffect`, which decides what it means: an HTTP status, a queue retry, an alert. No later step runs, and none can catch it.

Rule of thumb: if you would handle it, return it as a value; if you would only report it, return a `Failure`.

There are two exceptions:

- **A `Retry` that gave up:** handle it with `onExhausted`; see [Retrying Transient Failures](#retrying-transient-failures).
- **A settled `Parallel`:** its `next` gets each branch's `Failure` as a value; see [Trying something else after a `Failure`](#trying-something-else-after-a-failure).

**Catch or retry, not both.** `Retry` only reacts to a function that throws. If you catch a 503 inside the function and return it as a value, then wrap the step in `Retry`, it makes one call and never retries.

Catch the error when the flow should handle it as data, as `fetchPrice` above does. Let it throw when `Retry` should try again:

```js
// Retried: the function lets the rejection out, so the interpreter sees an I/O fault.
Retry(
    Command(function cmdFetchPrice() {
        return pricing.get(sku);
    }),
    { retries: 3 }
);
```

To retry some errors and not others, let the function throw them all, and tell `Retry` which to try again. `retryIf` gets what the last attempt threw and returns whether another try could help.

When it returns `false` the `Retry` gives up at once, and `onExhausted` gets the error as `lastError`.

Here a charge the gateway refuses is handled, and anything else, such as a timeout, is retried:

```js
const chargeAmount = (amount) => {
    const cmdChargeAmount = () => gateway.charge(amount);
    return Retry(Command(cmdChargeAmount), {
        retries: 2,
        // A refused charge will be refused again. Anything else may pass on a later try.
        retryIf: (error) => error.code !== 'invalid_amount',
        // The flow goes on with the refusal as data, and still fails with anything else.
        onExhausted: (gaveUp) =>
            gaveUp.lastError.code === 'invalid_amount'
                ? Success({ refused: true, code: gaveUp.lastError.code })
                : Failure(gaveUp)
    });
};

// A later step turns the handled error into the flow's outcome.
const requireCharge = (charge) => (charge.refused ? Failure(`Charge refused: ${charge.code}`) : Success(charge));
const pay = (amount) => effectPipe(chargeAmount, requireCharge)(amount);

assert.deepEqual(await runEffect(pay(0)), Failure('Charge refused: invalid_amount'));
assert.deepEqual(await runEffect(pay(25)), Success({ chargeId: 'ch_1', amount: 25 }));
```

The Command's function stays one call, and `retryIf` and `onExhausted` are plain functions, so a test can call each with an error and check what it returns. A hook sees the refused charge as a call that threw, not as one that worked.

`runEffect` tells these cases apart:

| what happened | what it is | what `Retry` does | what `onExhausted` sees | what the caller's `Failure` holds |
| --- | --- | --- | --- | --- |
| a step returned `Failure(...)`, or an `onBeforeCommand` hook threw | a stop | nothing; it propagates at once, unwrapped | nothing | the error returned or thrown |
| a Command's function threw | an I/O fault | retries it, unless `retryIf` returns `false` | the exhaustion, once the attempts are gone or `retryIf` gives up | the error thrown, or, once a `Retry` gives up, `{ retryExhausted, lastError, retries }` |
| a `next` function or a pure step threw, or the flow is malformed | a bug | nothing; it is thrown, not returned | nothing | nothing; `runEffect` rejects |

A throw anywhere else in the flow is a bug: `runEffect` rejects with it, or, from a step before the first Command, the call that builds the flow throws it.

Don't return `Failure(...)` from a Command's function. Whatever it returns is its result, so a returned `Failure` reaches `next` as a value and the flow keeps going. Return the data and let a step decide, as `requireCharge` does above.

Exact rules: [a malformed flow](../REFERENCE.md#a-malformed-flow).

## Retrying Transient Failures

`Retry` runs part of a flow again when a Command's function throws. It never retries a `Failure` a step returned, because that means the flow decided to stop.

Options are given where `Retry` is used, since each set describes one dependency. To reuse settings, share an object:

```js
const flakyNetwork = { retries: 3, delay: 200, backoff: 2 };

// Unlike fetchPrice above, it lets the error throw, so Retry sees it.
const fetchLivePrice = (sku) => {
    const cmdFetchLivePrice = () => pricing.get(sku);
    return Command(cmdFetchLivePrice);
};

const fetchPriceWithRetry = (sku) => Retry(fetchLivePrice(sku), flakyNetwork);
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

If a later Command's function throws, the `Retry` holds the seat and charges the card again. With two of these nested, a failure in the last step of a booking would charge the card nine times.

Instead, give the retried Command its default `next` and continue in a later step, outside the `Retry`:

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

**Use `onExhausted` to fall back when every attempt fails.** The fallback runs in place of the `Failure`. If it succeeds, its value continues down the pipeline, and if it fails, its own `Failure` is returned. It can be any Effect, such as a Command that reads a cache, or `Success(defaultValue)`:

```js
const fetchPrice = (sku) =>
    Retry(fetchLivePrice(sku), {
        retries: 3,
        onExhausted: (err) => fetchCachedPrice(sku) // err = { retryExhausted, lastError, retries }
    });
```

**Use `retryIf` to give up on an error that won't go away.** It receives what the last attempt threw and the number of the attempt about to run. When it returns `false`, the `Retry` gives up at once and `onExhausted` gets the error as `lastError`:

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

`Retry` only sees an error that the Command's function throws. A function that catches an error and returns it is never retried; see [Which Errors Are Data](#which-errors-are-data).

In TypeScript, each `Retry` adds `RetryExhaustedError` to the flow's error union. If you write out a flow's error type yourself, include it.

Exact rules: [`Retry`](../REFERENCE.md#retryeffect-options).

### Waiting as long as the server asks

A server that limits requests often says how long to wait, as a `Retry-After` header does. To respect it, give `delay` a function in place of a number.

It receives what the last attempt threw and the number of the attempt about to run (`1` for the first retry), and returns the wait in milliseconds.

So have the Command's function throw an error that carries the wait:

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

Since the function works out every wait, giving `backoff` beside it throws. If the function throws, or returns anything but a number of 0 or more, the run rejects instead of retrying.

A replay doesn't wait and so never calls the function. Test it on its own, as you would a step.

## Translating `try`/`catch`

A `catch` around `yield*` can log and rethrow, but it cannot recover, and it sees a `FlowStopped` error rather than the original. So each `try`/`catch` in an `async` function moves to where its error happens. The common shapes:

- **Carry on past a failed call.** Catch inside the Command's function and return the error as data, as in the example below.
- **Undo earlier calls when a later one fails, or one running beside them.** Wrap each step that needs undoing in `Undo`, with the step that undoes it; see [Undoing work when a flow fails](#undoing-work-when-a-flow-fails).
- **Undo an earlier call by hand.** You need this only where an undo cannot be made safe to run when there is nothing to undo; see [Undoing by hand](#undoing-by-hand).
- **Try something else after a refusal.** See [Trying something else after a `Failure`](#trying-something-else-after-a-failure).
- **Retry, then give up.** Wrap the Command in `Retry`, and put what the `catch` did after the last try in `onExhausted`; see [Retrying Transient Failures](#retrying-transient-failures).

A welcome email whose failure the flow reports but does not stop for:

```js
// Takes the mailer, so a test can hand it one that fails.
const makeSendWelcome = (mailer) => (user) => {
    const cmdSendWelcome = () =>
        mailer
            .sendWelcome(user.email)
            .then(() => ({ sent: true }))
            .catch((error) => ({ sent: false, reason: error.message }));
    return Command(cmdSendWelcome);
};

const failingMailer = {
    sendWelcome: async () => {
        throw new Error('smtp down');
    }
};
const welcome = await runEffect(makeSendWelcome(failingMailer)({ email: 'test@test.com' }));
assert.deepEqual(welcome, Success({ sent: false, reason: 'smtp down' }));
```

### Undoing by hand

A `next` that undoes an earlier step runs only if the later Command returns. So make sure a failed call still reaches the step that undoes:

- **Without `Retry`,** catch inside the later Command's function and return the error as data. Its `next` then returns the Command that undoes the earlier one.
- **Under `Retry`,** give the later Command no `next`, since a `Retry` that gives up never reaches it. Have `onExhausted` return the failure as data, and decide in the step after the `Retry`. Every refusal and every failed call then reaches one place that undoes.

This covers less than `Undo` does: a hook's veto, or a failure in a later step, undoes nothing.

A reservation made after a charge, which refunds the charge when the reservation fails:

```js
const refundCharge = (charge, reason) => {
    const cmdRefundCharge = () => payments.refund(charge.chargeId);
    return Command(cmdRefundCharge, (r) => {
        const error = `Reservation failed: ${reason}`;
        return Failure(r.refunded ? error : { error, undoFailed: ['refund_failed'] });
    });
};

const reserveStock = (charge) => {
    const cmdReserveStock = () =>
        warehouse
            .reserve(charge.orderId)
            .then(() => ({ reserved: true }))
            .catch((error) => ({ reserved: false, reason: error.message }));
    return Command(cmdReserveStock, (reservation) =>
        reservation.reserved ? Success(charge) : refundCharge(charge, reservation.reason)
    );
};

const reservation = await runEffect(reserveStock({ orderId: 'order_1', chargeId: 'ch_1' }));
assert.deepEqual(reservation, Failure('Reservation failed: out of stock'));
```

A courier booked after the charge, under `Retry`. Giving up answers like a refusal, so one step decides both, and refunds the charge with the `refundCharge` above:

```js
const bookCourier = (charge) => {
    const cmdBookCourier = () => courier.book(charge.orderId); // { ok: false } for a refusal; throws on a timeout
    return Retry(Command(cmdBookCourier), { onExhausted: () => Success({ ok: false, reason: 'courier unavailable' }) });
};

const confirmBooking = (charge, booking) => (booking.ok ? Success(booking) : refundCharge(charge, booking.reason));

assert.equal(commandName(confirmBooking({ chargeId: 'ch_1' }, { ok: false, reason: 'no slots' })), 'cmdRefundCharge');
```

In a generator flow, the body only puts them in order: `const booking = yield* step(bookCourier(charge))`, then `yield* step(confirmBooking(charge, booking))`. When several earlier calls need undoing, wrap each in `Undo` instead; see [Undoing work when a flow fails](#undoing-work-when-a-flow-fails).

### Trying something else after a `Failure`

A `Failure` ends the flow. Often you don't need to get past it: when one Command's answer decides, have its `next` return the other Command instead of a `Failure`.

When the refusal comes from a whole flow, run that flow as the only branch of a settled `Parallel`. Its `next` gets how the flow ended as a value, so the step after it can choose. Here a booking falls back to a second slot when the first is taken:

```js
import { answers } from 'pure-effect/testing';

// Runs a flow and hands on how it ended, a Success or a Failure, as a value.
const attempt = (flow) => Parallel([flow], ([outcome]) => Success(outcome), { settled: true });

const bookSlot = (slot) => {
    const cmdBookSlot = () => calendar.book(slot);
    return Command(cmdBookSlot, (r) => (r.booked ? Success(slot) : Failure('slot_taken')));
};

// Only a taken slot is worth another try. A Success, or any other Failure, is returned as it is.
const orBook = (slot) => (outcome) => (outcome.error === 'slot_taken' ? bookSlot(slot) : outcome);

const bookEither = ({ first, second }) => effectPipe(() => attempt(bookSlot(first)), orBook(second))({ first, second });

const taken = answers({ cmdBookSlot: [{ result: { booked: false } }, { result: { booked: true } }] });
const booked = await replayEffect(bookEither({ first: '09:00', second: '10:00' }), taken);
assert.deepEqual(booked.result, Success('10:00'));
```

- **Check which error it is.** The outcome also holds what a Command threw, such as a timeout. A timed-out booking may have gone through, so trying the next slot could book two.
- **A failed attempt is undone first.** Any [`Undo`](#undoing-work-when-a-flow-fails) inside it runs before the next step does.
- **For a list of slots,** do the same in a `for` loop in a generator flow, with `yield* step(attempt(bookSlot(slot)))`; see [Writing Loops](writing-flows.md#writing-loops).
- **For a call that keeps throwing,** use `Retry`'s `onExhausted` instead; see [Retrying Transient Failures](#retrying-transient-failures).

## Undoing work when a flow fails

`Undo(step, undo)` pairs a step with the step that undoes it. When every write goes to one database, a transaction inside one Command is simpler and safer, because it also survives a crash. Otherwise, two rules decide when the undo runs:

- **Any later `Failure` sets it off.** If the run ends in a `Failure`, at that step or any step after it, the undos run, latest first. The caller still gets the original `Failure`. If the run succeeds, nothing is undone.
- **A bug sets off nothing.** A run that rejects because of a bug undoes nothing, and neither does a crash. A recovery job undoes those; [A recovery job for runs that rejected](#a-recovery-job-for-runs-that-rejected) shows one.

`Undo` is not a catch: the run ends as it would have without it.

Before you ship a flow with undos, go through [Is your undo safe?](#is-your-undo-safe)

Here a trip holds a seat, charges the card and saves the booking. Each undo works from the booking's own ID:

```js
import { Undo, Final } from 'pure-effect';
import { answers } from 'pure-effect/testing';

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

// The gateway refunds by booking ID too, and refunds nothing when nothing was charged.
const refundCard = (bookingId) => {
    const cmdRefundCard = () => payments.refund(bookingId);
    return Command(cmdRefundCard);
};

const chargeCard = (booking) => {
    const cmdChargeCard = () => payments.charge(booking.id, booking.total);
    return Undo(
        Command(cmdChargeCard, () => Success(booking)),
        () => refundCard(booking.id)
    );
};

const saveBooking = (booking) => {
    const cmdSaveBooking = () => bookings.save(booking);
    return Command(cmdSaveBooking, () => Success(booking));
};

const bookTrip = (booking) => effectPipe(holdSeat, chargeCard, saveBooking)(booking);
```

A test hands each Command its answer, as [Testing a whole flow](testing.md#testing-a-whole-flow) shows. Then `names()` lists the name of every Command the replay asked for, in order, undo steps included.

A replay runs the rollback too, with no I/O, so a table for a run that fails answers the undo steps as well. An undo step the table does not answer stops the replay at a `ReplayError`:

```js
const booking = { id: 'bk_1', flight: 'TK1', total: 500 };
const answer = answers({
    cmdHoldSeat: { result: { held: true } },
    cmdChargeCard: { result: { charged: true } },
    cmdSaveBooking: { error: new Error('Database unavailable.') },
    cmdRefundCard: { result: { refunded: true } },
    cmdReleaseSeat: { result: { released: true } }
});
// The context carries the booking's ID, so a report of a failed undo can say which booking it was.
const { result } = await replayEffect(bookTrip(booking), answer, { context: { bookingId: booking.id } });
assert.equal(result.error.message, 'Database unavailable.'); // the Failure goes on unchanged

// The save failed, so the charge is refunded and then the seat released: latest first.
assert.deepEqual(answer.names(), ['cmdHoldSeat', 'cmdChargeCard', 'cmdSaveBooking', 'cmdRefundCard', 'cmdReleaseSeat']);
```

Inside a `Parallel`, `names()` lists Commands in the order they finished, so check membership there, or the paths `asked()` lists.

A table that does not name `'Undo'` starts each undo as a live run would. To test a particular outcome, answer `'Undo'` with `{ result: 'started' }` or `{ result: 'refused' }`; see [`pure-effect/testing`](../REFERENCE.md#pure-effecttesting).

**An undo also runs when its own step fails.** The undo is set up before its step runs, since a call that timed out may have gone through. So write every undo to be safe when there is nothing to undo. An undo by ID is:

```js
// The charge timed out, but the gateway may have charged the card, so the refund runs too.
const timedOut = answers({
    cmdHoldSeat: { result: { held: true } },
    cmdChargeCard: { error: Object.assign(new Error('Gateway timeout.'), { code: 'ETIMEDOUT' }) },
    cmdRefundCard: { result: { refunded: true } },
    cmdReleaseSeat: { result: { released: true } }
});
await replayEffect(bookTrip(booking), timedOut, { context: { bookingId: booking.id } });
assert.deepEqual(timedOut.names(), ['cmdHoldSeat', 'cmdChargeCard', 'cmdRefundCard', 'cmdReleaseSeat']);
```

**Undo by the flow's own ID, never by what the step returned.** The undo function gets the step's value as its first argument, but only when the step succeeded. After a timeout it is `undefined`, so `(charge) => refundCard(charge.chargeId)` throws.

A throw from an undo is a bug: the run rejects with nothing else undone.

So give each call an ID the flow has before the call, such as the booking's. Then the undo has it, whatever happened.

**One `Undo` per step, or one around the unit.** Choose by whether the undos depend on each other:

- **They do not:** use one `Undo` per step. Releasing a seat and refunding a charge are like this: each runs whatever the other did.
- **They do:** wrap the whole unit in one `Undo`, and make its undo a pipeline, which stops at its first `Failure`. Once the unit succeeds, only this undo runs, not any `Undo` inside it, so it must put back everything in the unit.

Moving stock is a unit like this. The stock goes back into the source only once it has come back out of the destination. Otherwise it ends up in both places.

```js
const takeFromSource = (transfer) => {
    const cmdTakeFromSource = () => inventory.take(transfer.id, transfer.from);
    return Command(cmdTakeFromSource, () => Success(transfer));
};

const putIntoDestination = (transfer) => {
    const cmdPutIntoDestination = () => inventory.put(transfer.id, transfer.to);
    return Command(cmdPutIntoDestination, () => Success(transfer));
};

// Each cancel answers cancelled: true when there was nothing to cancel, and a cancel that did not happen is a
// Failure, which stops the pipeline before stock goes back into the source.
const cancelPut = (transfer) => {
    const cmdCancelPut = () => inventory.cancelPut(transfer.id);
    return Command(cmdCancelPut, (r) => (r.cancelled ? Success(transfer) : Failure('cancel_put_failed')));
};

const cancelTake = (transfer) => {
    const cmdCancelTake = () => inventory.cancelTake(transfer.id);
    return Command(cmdCancelTake, (r) => (r.cancelled ? Success(transfer) : Failure('cancel_take_failed')));
};

const moveStock = (transfer) =>
    Undo(effectPipe(takeFromSource, putIntoDestination)(transfer), () => effectPipe(cancelPut, cancelTake)(transfer));

// A walk reads the unit's step as effect, and calls undo for the step that undoes it; nothing runs.
const transfer = { id: 'tr_1', from: 'nyc-1', to: 'nyc-2' };
assert.equal(commandName(moveStock(transfer).effect), 'cmdTakeFromSource');
assert.equal(commandName(moveStock(transfer).undo(undefined, undefined)), 'cmdCancelPut');
```

[Checking every way a flow can fail](#checking-every-way-a-flow-can-fail) has a test that catches separate undos here.

**Keep the record a recovery job looks for outside the flow.** Say the first step saves a `pending` row, and its undo deletes that row. If a refund then fails, the row is deleted anyway, and nothing shows the customer is still charged.

So let the code that calls `runEffect` write the record, and mark it finished only when `runEffect` returned a result and no undo failed. The [recovery job template](#a-recovery-job-for-runs-that-rejected) does this. Separate undos are then safe, because no undo touches the record.

**`Retry` inside `Undo`, or `Undo` inside `Retry`.** A `Retry` attempt that fails is undone on its own, so the order decides when the undo runs:

- **`Undo(Retry(step), undo)`** undoes once, after the `Retry` has given up or a later step failed. Use it for a call that is safe to repeat, as a charge keyed by the booking's ID is: nothing is refunded between attempts. `chargeWithRetry`, below, is written this way.
- **`Retry(Undo(step, undo))`** undoes each failed attempt before the next, so a charge that timed out is refunded and then made again. Use it only where an attempt must be put back before the next one starts.

Exact rules: [Boundaries](../REFERENCE.md#boundaries).

**Making a unit final where it is used.** A flow built from `Undo`s is undone by whatever its caller runs after it. Only the caller knows where the point of no return is. So the caller wraps the flow in `Final`: `Final(bookTrip(booking))`.

- If `bookTrip` fails, its own undos run.
- Once it has succeeded, its undos are dropped. Nothing after it can undo the booking.

`Final(unit)` is `Undo(unit, () => Success(null))`, an `Undo` whose undo does nothing, so a walk and a trace see an `Undo`.

A unit with one undo of its own is made final the same way: `Final(Undo(unit, undo))`, as the [recovery job template](#a-recovery-job-for-runs-that-rejected) does.

**A step after the point of no return.** Some steps must not undo the rest when they fail, such as publishing an event once a booking is saved. An undo is set off by anything after it, so write such a step one of two ways:

- **It cannot fail the run.** Its `Retry` has an `onExhausted` that returns a `Success`, and the flow returns whether it worked.
- **It runs in a second `runEffect`,** once the first has succeeded. Use this when the caller must see it fail.

```js
const publishBooked = (booking) => {
    const cmdPublishBooked = () => events.publish('booking.saved', booking.id);
    return Retry(
        Command(cmdPublishBooked, () => Success({ booking, published: true })),
        {
            retries: 3,
            // The booking is saved, so a publish that fails must not fail the run.
            onExhausted: () => Success({ booking, published: false })
        }
    );
};

// Final once saved, so nothing after it can undo the trip.
const bookTripFinal = (booking) => Final(bookTrip(booking));
const bookAndPublish = (booking) => effectPipe(bookTripFinal, publishBooked)(booking);

const gaveUp = { retryExhausted: true, lastError: new Error('Broker unavailable.'), retries: 3 };
assert.deepEqual(publishBooked(booking).options.onExhausted(gaveUp), Success({ booking, published: false }));
```

Test `Final` with a step after it that fails the run, and check that no undo step was asked for. A flow whose later steps cannot fail never exercises it, so a test that only runs the real flow leaves `Final` untested:

```js
const savedThenFailed = answers({
    cmdHoldSeat: { result: { held: true } },
    cmdChargeCard: { result: { charged: true } },
    cmdSaveBooking: { result: { saved: true } }
});
const failAfterFinal = (booking) => effectPipe(bookTripFinal, () => Failure('a later step failed'))(booking);
const failedLater = await replayEffect(failAfterFinal(booking), savedThenFailed, {
    context: { bookingId: booking.id }
});
assert.deepEqual(failedLater.result, Failure('a later step failed'));
// No refund and no release: the booking stands.
assert.deepEqual(savedThenFailed.names(), ['cmdHoldSeat', 'cmdChargeCard', 'cmdSaveBooking']);
```

Take `Final` out once, to see the test fail. If it still passes, one of two things is true:

- **The test is too weak.** Nothing in it fails after the unit, or it doesn't check that no undo ran.
- **The unit doesn't need `Final`.** An undo that acts only when its own step failed, by checking its second argument, `failure`, already ignores a later failure. Leave `Final` out there, since it would promise a protection that comes from somewhere else.

[Checking every way a flow can fail](#checking-every-way-a-flow-can-fail) runs the same check for every way the unit can go.

A bug in a step after the point of no return rejects the run. A rejected run undoes nothing, so the saved booking stands. The recovery job decides from the booking's own state.

**How the step failed.** The undo function's second argument, `failure`, is the step's `Failure`, as a run's result would hold it. It is `undefined` when the step succeeded or never finished.

Use it to skip an undo after a refusal that left nothing behind, such as a declined card. Undo after anything else, since a timeout may have charged the card.

Under a `Retry`, `failure` tells you only about the last attempt. An earlier one may have timed out after charging the card.

So skip the undo only if a retry of a charge that went through returns that charge, never a decline. A gateway that remembers the booking's ID does this.

If yours may decline it, always refund: the refund does nothing when nothing was charged.

Where the declined card's code sits depends on how the step gave up. After a `Retry` gave up, `failure.error` is `{ retryExhausted, lastError, retries }`, so the code is `failure.error.lastError.code`:

```js
const chargeWithRetry = (booking) => {
    const cmdChargeCard = () => payments.charge(booking.id, booking.total);
    const charge = Retry(
        Command(cmdChargeCard, () => Success(booking)),
        {
            retries: 2,
            retryIf: (error) => error.code !== 'card_declined'
        }
    );
    // A decline means no attempt charged the card, because this gateway answers a repeated booking ID with the first
    // charge. Anything else, a timeout included, may have charged it.
    return Undo(charge, (_, failure) =>
        failure?.error.lastError?.code === 'card_declined' ? Success(null) : refundCard(booking.id)
    );
};
```

After an `onExhausted` returned a `Failure`, `failure.error` is that `Failure`'s error:

```js
const chargeWithFallback = (booking) => {
    const cmdChargeCard = () => payments.charge(booking.id, booking.total);
    const charge = Retry(
        Command(cmdChargeCard, () => Success(booking)),
        {
            retries: 2,
            retryIf: (error) => error.code !== 'card_declined',
            onExhausted: (gaveUp) => Failure(gaveUp.lastError.code === 'card_declined' ? 'card_declined' : gaveUp)
        }
    );
    // Skipping the refund relies on the same gateway rule as chargeWithRetry.
    return Undo(charge, (_, failure) => (failure?.error === 'card_declined' ? Success(null) : refundCard(booking.id)));
};

// The undo is a plain function, so a test hands it each failure, with no I/O.
const declined = { retryExhausted: true, lastError: { code: 'card_declined' }, retries: 0 };
assert.deepEqual(chargeWithRetry(booking).undo(undefined, Failure(declined)), Success(null));
assert.deepEqual(chargeWithFallback(booking).undo(undefined, Failure('card_declined')), Success(null));
const timeout = { retryExhausted: true, lastError: { code: 'ETIMEDOUT' }, retries: 2 };
assert.equal(commandName(chargeWithRetry(booking).undo(undefined, Failure(timeout))), 'cmdRefundCard');
```

Decide on the error's fields, such as `code`, not on its class. A replay hands the undo the error as the trace holds it, as it does for `retryIf`, and that is no longer an instance of the class.

**Nothing to undo is a success.** A refund API that answers 404 when no charge was made has nothing to put back. So for the undo, that answer is a success. Otherwise every declined card reports a failed undo.

An undo is an ordinary flow, so it decides what its own failure means. Here a `Retry` tries again, `retryIf` gives up on the 404, and `onExhausted` turns the 404 into a `Success`:

```js
// The gateway answers 404 when there is no charge to refund: nothing was left in place.
const refundCard = (bookingId) => {
    const cmdRefundCard = () => payments.refund(bookingId);
    return Retry(Command(cmdRefundCard), {
        retries: 2,
        retryIf: (error) => error.status !== 404,
        onExhausted: (gaveUp) => (gaveUp.lastError.status === 404 ? Success(null) : Failure(gaveUp))
    });
};

const noCharge = { retryExhausted: true, lastError: { status: 404 }, retries: 0 };
assert.deepEqual(refundCard('bk_1').options.onExhausted(noCharge), Success(null));
```

An `onExhausted` can also file a task for a manual refund and then return a `Success`. That counts the failure as handled too, and nothing is reported.

**Wrapping a step in `Undo` changes its trace.** An `Undo` takes a step number, as a `Retry` does, so the [paths](../REFERENCE.md#paths) after it change. A trace recorded before the change stops at a `TimeParadox`. Record it again.

**Reporting a failed undo.** An undo that ends in a `Failure` is not in the result. The other undos still run, and the run ends as it would have. The failure goes to an `onUndoFailed` hook instead, which has no default.

A failed undo means something was left in place, such as a charge with no booking. So wire the hook once, at startup, to two things: whatever reaches a person, and a record the recovery job reads. A table of failed undos nobody reads tells nobody.

```js
import { observer } from 'pure-effect';

// Once, at startup. Every run passes its booking's ID in the context, so the alert says which booking.
configureEffect(
    observer({
        onUndoFailed: async (failure, context) => {
            // failure is { name, path, error }: the Command that failed in the undo (else the last it ran, else
            // 'undo'), its path, and how it ended.
            await recovery.record(context.bookingId, failure);
            await pager.alert(`Undo ${failure.name} failed for booking ${context.bookingId}.`);
        },
        onError: (error, { context }) => console.error(`Booking ${context.bookingId}: failed undo not reported`, error)
    })
);
```

A few more details about the hook:

- It is called as each undo fails, even in a `Retry` attempt that the next attempt recovered from.
- A throw from it goes to `onError`, because [`observer`](hooks.md#logging-metrics-and-alerts) built the hook. Passed to `configureEffect` on its own, an `onUndoFailed` that throws rejects the run, so a pager that is down would hide how the run ended.
- The flight recorder keeps every run with a failed undo, and reports it to its own `onUndoFailed`, by default `console.error`; see [Recording in Production](recording.md#recording-in-production).
- A hook that vetoes Commands can let an undo through; see [Guardrails](hooks.md#guardrails).

**What else to know.**

- A `Retry` attempt that fails undoes its own work before the `Retry` tries again.
- A branch of a settled `Parallel` that fails is undone before `next`, since the flow goes on. So is a branch `stopIf` cancelled. A branch that succeeded keeps its work unless the flow fails later, as when `next` returns a `Failure`.
- A cancelled branch starts no undo. It hands its undos on, to be run outside the `Parallel`, or before the `Parallel`'s `next` when `stopIf` cancelled the branch.
- What is inside an `Undo` is the tree it wraps, a Command's `next` included, as with `Retry`. So `Undo(Command(cmdHoldSeat, (seat) => holdRoom(seat)), undo)` puts the room inside the seat's unit, and once the unit succeeds, only the seat's undo runs. Continue in a later step instead.
- It is not a transaction. Other requests see a hold before it is released, and nothing survives a crash.
- A call that hangs sets off nothing: no retry and no undo runs until it throws. So give every call a timeout in its Command's function, as the [recovery job](#a-recovery-job-for-runs-that-rejected) needs.

Exact rules: [`Undo`](../REFERENCE.md#undoeffect-undo).

### Is your undo safe?

An undo runs when something has already gone wrong, so its mistakes are easy to miss. Go through these for each `Undo` before you ship it:

1. **Does it do nothing when there is nothing to undo?** It also runs when its own step failed, perhaps before doing anything.
2. **Does it cover every state the step can leave behind?** Say a flow saves a loan, and the save goes through but times out. The loan is now `active`, so an undo that cancels only `pending` loans misses it.
3. **Does it use an ID the flow had before the call?** The step's value is `undefined` after a timeout.
4. **Does it decide only from its own step's failure?** That is its second argument, `failure`. A later error, such as a locked database, says nothing about whether the card was charged.
5. **Does it undo when it is not sure?** Skip it only for an error you know left nothing behind, such as a declined card. Under a `Retry` you see only the last error, and an earlier try may have gone through.
6. **Does it end in a `Failure` when it did not work?** An answer such as `{ refunded: false }` counts as a success until a `next` turns it into a `Failure`.
7. **Does it end in a `Success` when nothing was there?** Otherwise every declined card pages someone about a failed undo.
8. **Can it run twice?** A [recovery job](#a-recovery-job-for-runs-that-rejected) may run it again.
9. **Does a failed undo reach a person?** Until you wire `onUndoFailed`, it is at most a line in the flight recorder's `console.error`.
10. **Is finished work wrapped in `Final`?** Otherwise a later step that fails undoes it.
11. **Does it need another undo to have worked first?** It runs even when that one failed. Put both steps in [one `Undo`](#undoing-work-when-a-flow-fails).
12. **Does it delete the record your recovery job looks for?** Keep that record [outside the flow](#a-recovery-job-for-runs-that-rejected), where no undo touches it.

[`everyRun`](#checking-every-way-a-flow-can-fail), next, checks a flow's undos against every way its Commands can answer.

### Checking every way a flow can fail

A flow with undos can fail in many ways: the charge times out, the save fails, the refund fails after that. `everyRun`, from `pure-effect/testing`, tries them all.

You list what each Command could answer and write one rule, and it replays the flow for every combination, with no I/O and no waiting.

Here it checks a flow that charges a card and then saves the booking, with an [`Undo`](#undoing-work-when-a-flow-fails) that refunds the charge:

```js
import { everyRun } from 'pure-effect/testing';

const refundCard = (booking) => {
    const cmdRefundCard = () => payments.refund(booking.id);
    return Command(cmdRefundCard);
};
const chargeCard = (booking) => {
    const cmdChargeCard = () => payments.charge(booking.id, booking.total);
    return Command(cmdChargeCard, () => Success(booking));
};
const chargeOrRefund = (booking) => Undo(chargeCard(booking), () => refundCard(booking));
const saveBooking = (booking) => {
    const cmdSaveBooking = () => bookings.save(booking);
    return Command(cmdSaveBooking, () => Success(booking));
};
const payAndSave = effectPipe(chargeOrRefund, saveBooking);

const ok = { result: {} };
const timeout = { error: Object.assign(new Error('Timed out.'), { code: 'ETIMEDOUT' }) };
const refused = { error: Object.assign(new Error('Card declined.'), { code: 'card_declined' }) };

// List what each Command could answer, the usual answer first. The refund can fail too.
const outcomes = {
    cmdChargeCard: [ok, timeout, refused],
    cmdSaveBooking: [ok, timeout],
    cmdRefundCard: [ok, timeout]
};

// The rule: a run that failed refunds a card that may have been charged. A timeout may have charged it.
const refundsWhatItCharged = ({ result, asked }) => {
    const mayHaveCharged = asked.some((step) => step.name === 'cmdChargeCard' && step.outcome !== refused);
    const refunded = asked.some((step) => step.name === 'cmdRefundCard');
    if (result.type === 'Failure' && mayHaveCharged) assert.ok(refunded, 'charged, not refunded');
};

const booking = { id: 'bk_1', total: 500 };
const { runs } = await everyRun(payAndSave(booking), { outcomes, check: refundsWhatItCharged });
assert.equal(runs, 7);
```

`check` gets how the run ended as `result`, and every Command it asked for as `asked`, in order, undo steps included. It throws when the rule is broken, and the error then names the steps that broke it.

**Break the flow on purpose once, to see the rule fail.** A rule that is too weak passes everything. Here the charge has lost its `Undo`:

```js
const { cmdRefundCard, ...withoutRefund } = outcomes; // no run asks for a refund now
await assert.rejects(
    everyRun(effectPipe(chargeCard, saveBooking)(booking), {
        outcomes: withoutRefund,
        check: refundsWhatItCharged
    }),
    /charged, not refunded\nIn run 2: cmdChargeCard threw Error: Timed out\./
);
```

**Checking `Final`.** [`Final`](../REFERENCE.md#finaleffect) matters only when something fails after the unit it wraps. So a rule checked on the flow alone passes with or without it. Add a step that always fails after the flow, and write a rule about what must stay:

```js
const thenFails = (flow) => effectPipe(flow, () => Failure('a later step failed'));

// The rule: a booking that was saved is never refunded.
const keepsWhatItSaved = ({ asked }) => {
    const saved = asked.some((step) => step.name === 'cmdSaveBooking' && step.outcome === ok);
    const refunded = asked.some((step) => step.name === 'cmdRefundCard');
    assert.ok(!(saved && refunded), 'refunded a saved booking');
};

const payAndSaveFinal = (booking) => Final(payAndSave(booking));
await everyRun(thenFails(payAndSaveFinal)(booking), { outcomes, check: keepsWhatItSaved });

// Without Final, the later failure refunds a booking that stands.
await assert.rejects(
    everyRun(thenFails(payAndSave)(booking), { outcomes, check: keepsWhatItSaved }),
    /refunded a saved booking/
);
```

**Checking undos that depend on each other.** This flow moves stock between two warehouses. The stock may go back into the source only once it is out of the destination, or it ends up in both. This version gives each step its own `Undo`:

```js
const take = (transfer) => {
    const cmdTake = () => inventory.take(transfer.id, transfer.from);
    return Command(cmdTake, () => Success(transfer));
};
const put = (transfer) => {
    const cmdPut = () => inventory.put(transfer.id, transfer.to);
    return Command(cmdPut, () => Success(transfer));
};
const cancelPut = (transfer) => {
    const cmdCancelPut = () => inventory.cancelPut(transfer.id);
    return Command(cmdCancelPut, () => Success(transfer));
};
const cancelTake = (transfer) => {
    const cmdCancelTake = () => inventory.cancelTake(transfer.id);
    return Command(cmdCancelTake, () => Success(transfer));
};
const takeOrCancel = (transfer) => Undo(take(transfer), () => cancelTake(transfer));
const putOrCancel = (transfer) => Undo(put(transfer), () => cancelPut(transfer));
const separateUndos = effectPipe(takeOrCancel, putOrCancel);

const moves = {
    cmdTake: [ok, timeout],
    cmdPut: [ok, timeout],
    cmdCancelPut: [ok, timeout],
    cmdCancelTake: [ok, timeout]
};

// The rule: when the put could not be cancelled, the stock does not go back into the source.
const neverInBoth = ({ asked }) => {
    const putStands = asked.some((step) => step.name === 'cmdCancelPut' && step.outcome !== ok);
    const wentBack = asked.some((step) => step.name === 'cmdCancelTake');
    assert.ok(!(putStands && wentBack), 'the stock is in both warehouses');
};

const transfer = { id: 'tr_1', from: 'nyc-1', to: 'nyc-2' };
await assert.rejects(
    everyRun(separateUndos(transfer), { outcomes: moves, check: neverInBoth }),
    /the stock is in both warehouses/
);
```

A rule that checked only that both cancels were asked for would pass here. So check each undo's `outcome` too, not only its name.

The fix is one `Undo` around both steps. Its undo is a pipeline, so it stops when the put cannot be cancelled:

```js
const moveStock = (transfer) =>
    Undo(effectPipe(take, put)(transfer), () => effectPipe(cancelPut, cancelTake)(transfer));

await everyRun(moveStock(transfer), { outcomes: moves, check: neverInBoth });
```

Use `everyRun` for a flow where failing halfway costs something. It takes the place of the tests that each set up one failure and check the same cleanup. Keep a test or two with `answers` that show what the flow does.

It has limits:

- **It tries only the answers you list.** It may also try a mix a real service never gives, such as a charge that times out and is then declined when tried again. Decide whether yours can, and if not, have `check` return early for that mix.
- **It does not see what a Command sends,** since a replay never runs a Command's function. A charge for the wrong amount passes; see [Testing what a Command sends](testing.md#testing-what-a-command-sends).
- **It tries one finishing order for a `Parallel`,** so it can miss a bug that needs one branch to finish before another.
- **The number of runs multiplies.** Each step under a `Retry`, and each item in a loop or a `Parallel`, adds a factor. A flow with more than 10,000 runs fails the test rather than pass with some of them unchecked. Then list fewer answers, or test a smaller part.

Exact rules: [`pure-effect/testing`](../REFERENCE.md#pure-effecttesting).

### A recovery job for runs that rejected

A run that rejects undoes nothing more: a bug in a step or in an undo stops the rollback where it is, as a crash does. So an application with undos needs a recovery job. The template below has every part one needs; copy it whole and rename:

1. **A status row per item.** The code that calls `runEffect` records the item as started, and marks it finished when the run ends, unless an undo failed. A run that got past its point of no return is finished as booked, even if a later step failed.
2. **A point of no return the job can read.** The flow records the booking as saved, as the last step of its final unit. The unit's undo clears that record first, since a save that timed out may have gone through.
3. **One copy of the undo steps.** The unit's undo and the job both run `undoBooking`, so the two cannot drift apart.
4. **A lease.** The job takes only items started longer ago than a run can take, so it never undoes one still running. So give every call a timeout, such as `AbortSignal.timeout(ms)` passed to `fetch`: a hung call can outlast any lease, and charge after the job refunded.
5. **A state check before undoing.** A saved booking is finished as booked, never undone. Any other booking gets the undo steps.
6. **A person told.** A failed undo in a run, and an undo the job could not finish, each page a person.
7. **A schedule.** Something must run the job: a cron job, or a timer started with the application. A job nobody runs recovers nothing.

Every undo is safe when there is nothing to undo, so the job need not know how far a run got before its point of no return.

It must know whether the run got past it. A bug or a crash after the save leaves the booking started too, and undoing it would refund a saved booking.

The undo steps are one pipeline, which stops at its first `Failure`. So a failed refund leaves the seat held until the job's next pass. That is safe, since every step can run again.

Where an undo must run whatever the others did, give each step an `Undo` of its own, and have the job run the same steps.

The flow and the job take their services, as [Passing Runtime Context](writing-flows.md#passing-runtime-context) suggests, so the test below can pass in services that keep state in memory:

```js
const makeBookings = ({ airline, payments, trips, mailer, pager, leaseMs = 10 * 60 * 1000 }) => {
    const releaseSeat = (bookingId) => {
        const cmdReleaseSeat = () => airline.release(bookingId);
        return Command(cmdReleaseSeat, () => Success(bookingId));
    };
    const refundCard = (bookingId) => {
        const cmdRefundCard = () => payments.refund(bookingId);
        return Command(cmdRefundCard, () => Success(bookingId));
    };
    // A save that timed out may have gone through, so the undo clears it, or the booking would read as booked.
    const unsaveBooking = (bookingId) => {
        const cmdUnsaveBooking = () => trips.unsave(bookingId);
        return Command(cmdUnsaveBooking, () => Success(bookingId));
    };
    // The undo steps, latest first, written once: the flow's unit and the recovery job both run them.
    const undoBooking = (bookingId) => effectPipe(unsaveBooking, refundCard, releaseSeat)(bookingId);

    const holdSeat = (booking) => {
        const cmdHoldSeat = () => airline.hold(booking.id, booking.flight);
        return Command(cmdHoldSeat, () => Success(booking));
    };
    const chargeCard = (booking) => {
        const cmdChargeCard = () => payments.charge(booking.id, booking.total);
        return Command(cmdChargeCard, () => Success(booking));
    };
    // The point of no return. The trips store records the booking as saved, which the job reads.
    const saveBooking = (booking) => {
        const cmdSaveBooking = () => trips.save(booking.id);
        return Command(cmdSaveBooking, () => Success(booking));
    };
    // One unit with the job's undo, made final once saved, so nothing after it can undo the trip.
    const reserve = (booking) =>
        Final(Undo(effectPipe(holdSeat, chargeCard, saveBooking)(booking), () => undoBooking(booking.id)));
    // After the point of no return: a mail server that is down fails the run, and the trip stays booked.
    const sendItinerary = (booking) => {
        const cmdSendItinerary = () => mailer.send(booking.id);
        return Command(cmdSendItinerary, () => Success(booking));
    };
    // A bug: a booking with no passenger name throws here, after the booking is saved.
    const confirm = (booking) =>
        Success({ bookingId: booking.id, greeting: `Have a good trip, ${booking.passenger.trim()}!` });
    const bookTrip = (booking) => effectPipe(reserve, sendItinerary, confirm)(booking);

    // Marks the booking started before the run, and finished only once nothing is left to undo. A run that rejects,
    // or one in which an undo failed, leaves it started for the job, and a failed undo pages a person too.
    const book = async (booking) => {
        await trips.start(booking.id);
        let undoFailed = false;
        const result = await runEffect(
            bookTrip(booking),
            { bookingId: booking.id },
            {
                onUndoFailed: async (failure) => {
                    undoFailed = true;
                    await pager.alert(`Undo ${failure.name} failed for booking ${booking.id}.`);
                }
            }
        );
        if (undoFailed) return result;
        // As the job decides: a run that got past its point of no return is booked, even if a later step failed.
        const booked = result.type === 'Success' || (await trips.isSaved(booking.id));
        await trips.finish(booking.id, booked ? 'booked' : 'undone');
        return result;
    };

    // Run it on a schedule. It takes only bookings started more than a lease ago, so never one still running. A
    // saved booking got past its point of no return, so it is finished as booked. An undo it cannot finish pages a
    // person and leaves the booking started for the next pass. `now` is a parameter so a test can move the clock.
    const recoverBookings = async (now = Date.now()) => {
        for (const bookingId of await trips.findStarted(now - leaseMs)) {
            if (await trips.isSaved(bookingId)) {
                await trips.finish(bookingId, 'booked');
                continue;
            }
            const result = await runEffect(undoBooking(bookingId), { bookingId });
            if (result.type === 'Success') await trips.finish(bookingId, 'undone');
            else await pager.alert(`Recovery could not undo booking ${bookingId}; the next pass tries again.`);
        }
    };

    return { book, recoverBookings };
};
```

A test runs each case the job exists for:

- a run a bug rejected after the save
- a failed undo
- a run still in progress
- a pass of the job that fails and is tried again

It also checks how `book` finishes a run that fails after the save, and one whose save went through and then timed out:

```js
// In-memory services and a clock, so the test sees what each call did, and when.
const held = new Set();
const charged = new Set();
const saved = new Set();
const status = new Map();
const startedAt = new Map();
const pages = [];
let clock = 0;
let refundsToFail = 0;
const trips = {
    start: async (id) => {
        status.set(id, 'started');
        startedAt.set(id, clock);
    },
    // bk_5's save goes through and then times out.
    save: async (id) => {
        saved.add(id);
        if (id === 'bk_5') throw Object.assign(new Error('Database timeout.'), { code: 'ETIMEDOUT' });
    },
    unsave: async (id) => saved.delete(id),
    isSaved: async (id) => saved.has(id),
    finish: async (id, to) => status.set(id, to),
    findStarted: async (before) =>
        [...status].filter(([id, to]) => to === 'started' && startedAt.get(id) <= before).map(([id]) => id)
};
const { book, recoverBookings } = makeBookings({
    airline: { hold: async (id) => held.add(id), release: async (id) => held.delete(id) },
    payments: {
        // bk_2's charge goes through and then times out.
        charge: async (id) => {
            charged.add(id);
            if (id === 'bk_2') throw Object.assign(new Error('Gateway timeout.'), { code: 'ETIMEDOUT' });
        },
        refund: async (id) => {
            if (refundsToFail > 0) {
                refundsToFail -= 1;
                throw new Error('Gateway unavailable.');
            }
            charged.delete(id);
        }
    },
    trips,
    // bk_4's itinerary email fails.
    mailer: {
        send: async (id) => {
            if (id === 'bk_4') throw new Error('Mail server down.');
        }
    },
    pager: { alert: async (message) => pages.push(message) },
    leaseMs: 60_000
});

// The bug rejects the run after the booking is saved, and the rejected run undoes nothing.
await assert.rejects(book({ id: 'bk_1', flight: 'TK1', total: 500 }), TypeError);
assert.deepEqual([held.has('bk_1'), charged.has('bk_1'), status.get('bk_1')], [true, true, 'started']);

// The charge times out, so the run fails and runs the undo steps, but the refund fails and the pipeline stops: the
// card is still charged, the seat still held, the booking stays started, and a person is paged.
refundsToFail = 1;
const timedOut = await book({ id: 'bk_2', flight: 'TK1', total: 500, passenger: 'Ada' });
assert.equal(timedOut.error.code, 'ETIMEDOUT');
assert.deepEqual([held.has('bk_2'), charged.has('bk_2'), status.get('bk_2')], [true, true, 'started']);
assert.deepEqual(pages, ['Undo cmdRefundCard failed for booking bk_2.']);

// bk_3 starts later and is still running when the job passes.
clock = 100_000;
await trips.start('bk_3');

// The first pass, at 120 s with a 60 s lease, takes bk_1 and bk_2 but not bk_3. bk_1 was saved, so it is finished
// as booked, with its seat and charge kept. bk_2's refund fails again, so it stays started and a person is paged.
refundsToFail = 1;
await recoverBookings(120_000);
assert.deepEqual([held.has('bk_1'), charged.has('bk_1'), status.get('bk_1')], [true, true, 'booked']);
assert.deepEqual([held.has('bk_2'), charged.has('bk_2'), status.get('bk_2')], [true, true, 'started']);
assert.equal(pages[1], 'Recovery could not undo booking bk_2; the next pass tries again.');

// The next pass refunds bk_2 and releases its seat, and still leaves bk_3 alone.
await recoverBookings(130_000);
assert.deepEqual([held.has('bk_2'), charged.has('bk_2'), status.get('bk_2')], [false, false, 'undone']);
assert.equal(status.get('bk_3'), 'started');

// A step after the save fails, so the run fails. The booking got past its point of no return, so it is finished as
// booked, with its seat and charge kept.
const unsent = await book({ id: 'bk_4', flight: 'TK1', total: 500, passenger: 'Ada' });
assert.equal(unsent.error.message, 'Mail server down.');
assert.deepEqual([held.has('bk_4'), charged.has('bk_4'), status.get('bk_4')], [true, true, 'booked']);

// The save goes through and then times out, so the unit fails and its undo clears the save, refunds the card and
// releases the seat. The booking is no longer saved, so it is finished as undone.
const saveTimedOut = await book({ id: 'bk_5', flight: 'TK1', total: 500, passenger: 'Ada' });
assert.equal(saveTimedOut.error.code, 'ETIMEDOUT');
assert.deepEqual(
    [held.has('bk_5'), charged.has('bk_5'), saved.has('bk_5'), status.get('bk_5')],
    [false, false, false, 'undone']
);
```

The same job undoes a booking a crash left started.

The per-call `onUndoFailed` in `book` does two things: it keeps the booking started for the job, and it pages a person. Never drop both: a flag only the job reads tells nobody, and a booking that keeps failing its undo needs a person.

Page from one place, though. A per-call hook runs beside the ones wired at startup. If one of those already pages, as the one in [Undoing work when a flow fails](#undoing-work-when-a-flow-fails) does, keep only the flag here.

## Undoing what succeeded when a branch fails

Wrap each branch's step in `Undo`, as [Undoing work when a flow fails](#undoing-work-when-a-flow-fails) teaches. When one branch fails, the `Parallel` cancels the others, and the run ends in that `Failure`. That sets off the undo of every branch that needs one.

The caller still gets the original `Failure`, and an undo that fails goes to `onUndoFailed`.

Charging a card for an order whose stock then ran out is such a case. Here each undo needs the ID its step returned.

The undo gets the step's value when the step succeeded, and `undefined` when it failed or was cancelled. So it checks first: with no ID, there is nothing to undo.

```js
const reserveStock = (order) => {
    const cmdReserveStock = () => inventory.reserve(order.items);
    return Command(cmdReserveStock, (r) => (r.ok ? Success(r.reservationId) : Failure('out_of_stock')));
};

const chargeOrder = (order) => {
    const cmdChargeOrder = () => payments.charge(order.customerId, order.total);
    return Command(cmdChargeOrder, (c) => (c.ok ? Success(c.chargeId) : Failure('card_declined')));
};

// Each undo step checks its answer, so an undo that did not happen is a Failure, which onUndoFailed hears.
const releaseStock = (reservationId) => {
    const cmdReleaseStock = () => inventory.release(reservationId);
    return Command(cmdReleaseStock, (r) => (r.released ? Success(reservationId) : Failure('release_failed')));
};

const refundCharge = (chargeId) => {
    const cmdRefundCharge = () => payments.refund(chargeId);
    return Command(cmdRefundCharge, (r) => (r.refunded ? Success(chargeId) : Failure('refund_failed')));
};

// Each undo reads the ID its step returned. A step that failed returned none, so there is nothing to undo.
const reserveAndCharge = (order) =>
    Parallel(
        [
            Undo(reserveStock(order), (reservationId) =>
                reservationId === undefined ? Success(null) : releaseStock(reservationId)
            ),
            Undo(chargeOrder(order), (chargeId) => (chargeId === undefined ? Success(null) : refundCharge(chargeId)))
        ],
        ([reservationId, chargeId]) => Success({ order, reservationId, chargeId })
    );
```

Prefer an ID the flow has before the call, such as the order's, where the service accepts one. A call that timed out after it went through returns no value, so an undo that reads the value cannot put it back.

The [recovery job](#a-recovery-job-for-runs-that-rejected) doesn't see that case, because the run ended normally and no undo failed. So where the ID can be missing, have the undo return a `Failure` unless its `failure` argument shows a clear refusal, or is `undefined`. A person then hears of it.

A test answers each Command, and the replay decides each undo's start as a live run would, as [Undoing work when a flow fails](#undoing-work-when-a-flow-fails) says. A walk reaches each branch's `Undo` through `effects`:

```js
const order = { id: 'order_1', customerId: 'cus_1', items: [], total: 120 };

// The card was charged, then the stock ran out: the charge is refunded, and the Failure goes on unchanged.
const outOfStock = answers({
    cmdReserveStock: { result: { ok: false } },
    cmdChargeOrder: { result: { ok: true, chargeId: 'ch_1' } },
    cmdRefundCharge: { result: { refunded: true } }
});
const { result } = await replayEffect(reserveAndCharge(order), outOfStock);
assert.deepEqual(result, Failure('out_of_stock'));
// Inside a Parallel, names() follows the order Commands finished in, so check membership.
assert.ok(outOfStock.names().includes('cmdRefundCharge'));
assert.ok(!outOfStock.names().includes('cmdReleaseStock'));

// A walk: the charge's branch is an Undo, which holds its step as effect and builds its undo with undo.
const charge = reserveAndCharge(order).effects[1];
assert.equal(commandName(charge.effect), 'cmdChargeOrder');
assert.equal(commandName(charge.undo('ch_1')), 'cmdRefundCharge');
assert.deepEqual(charge.undo(undefined), Success(null)); // the charge failed: nothing to refund
```

Exact rules: [`Undo`](../REFERENCE.md#undoeffect-undo).
