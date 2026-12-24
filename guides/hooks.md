# Hooks

This guide continues the [README](../README.md), and its examples use the Quick Start's `registerUserFlow` and `input`. The exact rules are in [REFERENCE.md](../REFERENCE.md#configureeffectconfigs).

Hooks see every run, and recording, replay and the [telemetry example](#tracing-with-opentelemetry) are built on them. There are five: `onRun` wraps a whole run, `onStep` wraps each Command and each `Parallel`, `onBeforeCommand` runs before each Command and can veto it by throwing, `onUndoFailed` is told about each undo that fails, and `onUndoStart` is told whether each undo started. For logging, metrics and alerts, build them with [`observer`](#logging-metrics-and-alerts), whose errors can't affect a run. A hook you write yourself must `await` what it wraps and return its result, and what it throws counts as a failure of the step or the run; [`configureEffect`](../REFERENCE.md#configureeffectconfigs) lists each hook's arguments.

Use a veto as a [guardrail](#guardrails), not as part of the flow's logic. A veto stops the whole run. The trace has no entry for the vetoed Command, so a replay of that run fails there. Put a decision the flow should handle in a step instead. Check a permission with `Ask` before the first Command writes anything, so a refusal leaves nothing half done. To turn off a supplier, read the switch in a Command and let its `next` fall back or return a `Failure`. The trace then records the switch, and a replay makes the same decision; [Errors no branch returned](../REFERENCE.md#errors-no-branch-returned) shows one.

`configureEffect` adds a layer of hooks for the whole process and returns a function that removes it. Removing a layer removes only that layer, even when others were installed after it, so a library can add and remove its own hooks without touching the application's:

```js
// recordingHooks comes from pure-effect/flight-recorder; telemetryHooks from the telemetry example.
const remove = configureEffect(telemetryHooks(), recordingHooks({ sink }));
// One layer whose hooks run as two calls' layers would; remove() removes both.
remove();
```

Layers run in the order they were installed, the first outermost, so a result or a thrown error unwinds from the innermost hook out:

```
runEffect(flow(input))
│
├─ telemetry.onRun                       first configuration: outermost
│  └─ recording.onRun                    last configuration: innermost
│     │
│     │  for each Command:
│     ├─ telemetry.onStep
│     │  └─ recording.onStep             closest to the Command
│     │     └─ cmd()
│     │  ┌─ recording.onStep returns     a result, or a thrown error, unwinds
│     ├─ telemetry.onStep returns        from the inside out
│     │
│  ┌─ recording.onRun returns
├─ telemetry.onRun returns
```

Neither the telemetry example nor the flight recorder has an `onBeforeCommand` hook. One you add runs before `onStep` for each Command. If several layers have one, they run in the order the layers were installed. The flight recorder has an `onUndoFailed` and an `onUndoStart`, and the telemetry example marks the run's span when an undo fails.

**Knowing which try a step is, and what it calls.** `onStep` gets two arguments: `op`, which runs the step, and `step`, which describes it. Besides `step.name`, `step.type` (`'Command'` or `'Parallel'`), `step.path` and `step.context`, it holds what the name does not say, so a hook never has to read it out of the path:

- `step.attempts` is the attempt at each `Retry` around the step, outermost first. `0` is a first try, so `step.attempts.at(-1) > 0` means a retry. A step no `Retry` wraps has `[]`, and so does a step in an `onExhausted` fallback.
- `step.branches` is the branch at each `Parallel` around the step, outermost first.
- `step.meta` is the Command's `meta`. A Command built as `Command(cmdCharge, { external: true })` can be picked out by `step.meta?.external`, without matching its name. [Guardrails](#guardrails) builds rules on it.
- `step.undo` is `true` for a step run as part of an undo, and absent for every other step.

`onBeforeCommand(command, step)` gets the same `step`. A hook that calls another hook itself passes `step` on, and an `onRun` that calls another passes `run` on.

**Hearing about a failed undo.** `onUndoFailed(failure, context)` is called once for each undo that ends in a `Failure`, with `{ name, path, error }`, and the run's context. It has no default, so outside the flight recorder nothing reports a failed undo until you add one. A failed undo is not in the run's result, so wire this hook once, at startup, to whatever reaches a person; [Undoing work when a flow fails](failures.md#undoing-work-when-a-flow-fails) shows one. Every layer's `onUndoFailed` is called, earliest first, and a throw from one rejects the run, unless [`observer`](#logging-metrics-and-alerts) built it.

**Hearing whether an undo started.** `onUndoStart(start, context)` is called each time a boundary decides whether to start an undo, with `{ path, started }`, and the run's context. A cancelled branch starts no undo and hands it on, so one undo can be refused in a branch and started after the `Parallel`. The recorder uses this hook to keep each decision, so a replay starts an undo exactly where the run did. It only observes: nothing awaits it, so it cannot delay a start. Write it synchronously. One that returns a promise rejects the run with a `TypeError`, so hand a slow write to a queue. Every layer's `onUndoStart` is called, earliest first, and a throw from one rejects the run.

A Command that `onBeforeCommand` vetoes never reaches `onStep`, so log a veto where you make it. The run's `Failure` holds what the hook threw. Throw an error with a `code`, as in `Object.assign(new Error('Missing permission.'), { code: 'FORBIDDEN' })`, so the code that calls `runEffect` can answer it, with a 403 say, without matching the message.

In tests, call `configureEffect()` with no arguments in a `beforeEach`, so a test that fails before removing its hooks does not leave them installed for the next. A bare call removes every layer, your app's own hooks included. So when a test needs the app's hooks, such as a server's permission check or its recording, install them after the reset, in the same `beforeEach`, not once in a `before`. Nothing warns when they are missing: the run just goes ahead without them.

**Per-call hooks.** `runEffect`'s third argument takes hooks for that call only, and the run's `flowName`.

Exact rules: [per-call hooks](../REFERENCE.md#per-call-hooks).

## Logging, metrics and alerts

To watch runs without affecting them, build the hooks with `observer`. It tells `onStepStart` about each step just before it runs, `onStepEnd` as it ends, `onRunEnd` about each run, and `onUndoFailed` about each undo that failed. Each gets the run's context, so put the request's ID in the context where you call `runEffect`, and every log line can carry it:

```js
import { observer } from 'pure-effect';

const logLines = [];
const log = (line) => logLines.push(line); // stands for your logger

const removeLogging = configureEffect(
    observer({
        onStepEnd: (step, { threw, error, durationMs }) => {
            const { requestId } = step.context;
            // The attempt at the nearest Retry: 0 for a first try, and for a step no Retry wraps.
            const attempt = step.attempts.at(-1) ?? 0;
            log({
                requestId,
                flow: step.flowName,
                step: step.name,
                attempt,
                ms: durationMs,
                ...(threw && { error: String(error) })
            });
        },
        onRunEnd: (run, { threw, result, durationMs }) => {
            const ended = threw ? 'rejected' : result.type;
            log({ requestId: run.context.requestId, flow: run.flowName, ended, ms: durationMs });
        },
        // What a listener throws comes here and never reaches the run.
        onError: (error) => console.error('Logging failed:', error)
    })
);

await runEffect(registerUserFlow(input), { requestId: 'req_1' }, { flowName: 'register' });
assert.deepEqual(
    logLines.map((line) => [line.requestId, line.step ?? line.ended]),
    [
        ['req_1', 'cmdFindUser'],
        ['req_1', 'cmdSaveUser'],
        ['req_1', 'Success']
    ]
);
removeLogging();
```

**Don't log from a plain `onStep` hook.** `onStep` can replace a step, so what it throws counts. If a log write fails just after a charge went through, the run rejects, and a run that rejects undoes nothing: the card is charged, and there is neither an order nor a refund. With `observer`, the error goes to `onError` and the run carries on.

What to know:

- **Add `onStepStart` for calls that can hang.** `onStepEnd` hears of a step only once it has ended, so a step that hangs, or was running when the process was killed, leaves no line. To get back what a killed run was doing, use the flight recorder's [journal](recording.md#seeing-what-a-crashed-run-was-doing).
- **`onError` is required,** because nothing else says that a listener failed. Its second argument says which one and gives the run's context, as `{ listener, context }`.
- **A run that ends in a `Failure` has not thrown.** `onRunEnd` gets it as `result`. `threw` is `true` only for a run that rejected, which is a bug.
- **A `Parallel` is a step too.** Under `settled: true` its failures don't fail the run, so a log of how runs ended doesn't show them. The `Parallel`'s own `result` lists the branches that failed, as `failed`, and each Command that threw has a line of its own.
- **Only `onUndoFailed` is waited for,** so an alert goes out before the run returns. Give a slow alert a timeout, since the run waits for it.
- **Don't change what a listener is given.** `result` is the value the flow gets, not a copy.

A trace records the context, so a log line and the run's trace share the request's ID, and a replay with `hooks: true` hands its hooks the same one. Keep the context to plain values, since recording copies it into every trace. For anything that is not one, such as a logger made for each request, enter an `AsyncLocalStorage` scope around `runEffect`: it reaches every hook the run calls, and the flight recorder uses one to give each run its own recorder.

Exact rules: [`observer`](../REFERENCE.md#observerlisteners).

## Guardrails

A rule written in a README holds only while every reviewer remembers it. A guardrail holds it at runtime. Tag each Command with `meta`, saying what it does, and one `onBeforeCommand` hook checks every Command against the run's context before it runs. The keys are your own; the library reads only `meta.name`.

A refusal is a veto. The Command never runs, and the run ends in a `Failure` holding what the hook threw. No `Retry` tries it again, and the run's undos run. As with any veto, the trace has no entry for the refused Command, so a replay of that run stops there.

The rules below keep real text messages out of development, keep billing code away from user records, and keep high-risk actions for admins. The services are stand-ins:

```js
// Your own words for what a Command does. The library reads none of them.
const Domain = { BILLING: 'billing', USERS: 'users', NOTIFICATIONS: 'notifications' };
const Action = { SEND_SMS: 'sendSms' };
const Risk = { HIGH: 'high' };

const refuse = (message, code) => {
    throw Object.assign(new Error(message), { code });
};

// Checks every Command before it runs. An undo goes through: it puts back what the run did, and refusing it would
// leave that half done.
const appGuardrails = (command, step) => {
    if (step.undo) return;
    const { context } = step;
    const meta = command.meta ?? {};
    if (!meta.domain) refuse(`${commandName(command)} has no domain, so no rule can check it.`, 'UNTAGGED');
    if (context.env === 'development' && meta.action === Action.SEND_SMS)
        refuse('Real text messages are off in development.', 'DEV_SMS');
    if (context.domain === Domain.BILLING && meta.domain === Domain.USERS)
        refuse('Billing code may not change user records.', 'CROSS_DOMAIN');
    if (meta.risk === Risk.HIGH && context.user?.role !== 'admin')
        refuse('High-risk actions need an admin.', 'FORBIDDEN');
};

const sms = { send: async () => ({ sent: true }) };
const users = { suspend: async () => ({ suspended: true }) };

const textInvoice = (invoice) => {
    const cmdTextInvoice = () => sms.send(invoice.phone, `Invoice ${invoice.id} is due.`);
    return Command(cmdTextInvoice, { domain: Domain.NOTIFICATIONS, action: Action.SEND_SMS });
};
const suspendUser = (invoice) => {
    const cmdSuspendUser = () => users.suspend(invoice.userId);
    return Command(cmdSuspendUser, { domain: Domain.USERS, risk: Risk.HIGH });
};
```

Install the hook once, at startup, and every run is checked:

```js
const removeGuardrails = configureEffect({ onBeforeCommand: appGuardrails });
const invoice = { id: 'inv_1', userId: 'u_1', phone: '+15550100' };
const billing = { env: 'production', domain: Domain.BILLING, user: { role: 'admin' } };
const support = { env: 'production', domain: Domain.USERS, user: { role: 'support' } };

assert.equal((await runEffect(textInvoice(invoice), billing)).type, 'Success');
assert.equal((await runEffect(textInvoice(invoice), { ...billing, env: 'development' })).error.code, 'DEV_SMS');
assert.equal((await runEffect(suspendUser(invoice), billing)).error.code, 'CROSS_DOMAIN');
assert.equal((await runEffect(suspendUser(invoice), support)).error.code, 'FORBIDDEN');
// The Quick Start's Commands carry no domain, so the hook refuses the first one.
assert.equal((await runEffect(registerUserFlow(input), billing)).error.code, 'UNTAGGED');
removeGuardrails();
```

**Refuse what nobody tagged.** A rule that returns early when `meta` is missing lets through every Command nobody tagged, which includes every Command written after the rules were. Requiring one key, as `domain` is here, makes a missing tag fail the first run that reaches it, in a test or in development.

**Let undos through.** Return early for `step.undo`. A refusal sets off the run's undos, and a rule that refused them too would leave the work half done.

**Test a rule as a function.** A guardrail is a plain function of the Command and the step, so a test calls it with no run, passing a step that holds only what the rule reads:

```js
const suspend = suspendUser(invoice);
const admin = { ...support, user: { role: 'admin' } };
assert.equal(appGuardrails(suspend, { context: admin }), undefined);
assert.throws(() => appGuardrails(suspend, { context: support }), { code: 'FORBIDDEN' });
assert.equal(appGuardrails(suspend, { context: support, undo: true }), undefined); // an undo goes through
```

**Keep it cheap.** The hook runs before every Command. Keep it to plain checks on the Command and the context; it need not be async.

**Know what it cannot see.** A guardrail sees only Commands. A call made outside one, from a step's own code, never reaches it, which is one more reason every call goes through a Command.

**A kill switch.** A guardrail can also be installed for a while and removed. This one refuses every payment while payments are halted, but still lets a refund through when it runs as an undo:

```js
// Installed while payments are halted: refuses each Command marked as a payment, but never an undo, which puts money back.
const haltPayments = (command, step) => {
    if (command.meta?.payment && !step.undo) throw Object.assign(new Error('Payments are halted.'), { code: 'HALTED' });
};

const removeHalt = configureEffect({ onBeforeCommand: haltPayments });
const refund = Command(() => Promise.resolve({ refunded: true }), { name: 'cmdRefundCard', payment: true });
assert.equal(haltPayments(refund, { undo: true }), undefined);
assert.throws(() => haltPayments(refund, {}), { code: 'HALTED' });
removeHalt();
```

The case for guardrails is made in full in [Beyond the README: Enforcing Application Guardrails at Runtime](https://lackofimagination.org/2026/03/beyond-the-readme-enforcing-application-guardrails-at-runtime/).

Exact rules: [`onBeforeCommand`](../REFERENCE.md#configureeffectconfigs) and [`Command`'s `meta`](../REFERENCE.md#commandcmdfn-nextfn-meta).

## Cancelling a Run

A `Parallel` cancels only its own branches. Nothing cancels a whole run for you. To stop a run when its request is cancelled, as when a client disconnects, veto its next Command from an `onBeforeCommand` hook. A veto is a stop: no `Retry` tries it again, no `onExhausted` runs, and the run ends in a `Failure` holding what the hook threw. The run's undos then run, so let undo steps through, or the veto refuses them too.

The hook below is passed for one call, since the signal belongs to one request. The services are stand-ins, and the client disconnects while its seat is being held:

```js
// Stops the run at its next Command once the request is cancelled. Undo steps go through, so the run can put back what it did.
const stopWhenCancelled = (signal) => (command, step) => {
    if (!step.undo) signal.throwIfAborted();
};

const request = new AbortController();
const calls = [];
const seats = {
    hold: async () => {
        calls.push('hold');
        request.abort(new Error('Client went away.'));
        return { held: true };
    },
    release: async () => {
        calls.push('release');
        return { released: true };
    }
};
const fares = {
    charge: async () => {
        calls.push('charge');
        return { charged: true };
    }
};

const holdSeat = (bookingId) =>
    Undo(
        Command(() => seats.hold(bookingId), { name: 'cmdHoldSeat' }),
        () => Command(() => seats.release(bookingId), { name: 'cmdReleaseSeat' })
    );
const chargeFare = (bookingId) => Command(() => fares.charge(bookingId), { name: 'cmdChargeFare' });

const bookTrip = effectGen(function* (bookingId) {
    yield* step(holdSeat(bookingId));
    return yield* step(chargeFare(bookingId));
});

const result = await runEffect(bookTrip('bk_1'), {}, { onBeforeCommand: stopWhenCancelled(request.signal) });
assert.equal(result.error.message, 'Client went away.');
assert.deepEqual(calls, ['hold', 'release']); // the fare was never charged, and the seat was released
```

Don't cancel by having a Command's function read the signal and throw. That throw counts as a call that broke, so a `Retry` around it tries again, then runs `onExhausted`, and the flow goes on after the request was cancelled. To stop the call that is running sooner, pass it the signal as well, through the context or the function that builds the flow, and keep the hook to decide what happens next.

The hook stops the run only at its next Command. A call already running finishes, and a `Retry` that is waiting finishes its wait first. As with any veto, the trace has no entry for the vetoed Command, so a replay of a cancelled run stops there.

Exact rules: [`onBeforeCommand`](../REFERENCE.md#configureeffectconfigs) and [cancellation and the signal](../REFERENCE.md#cancellation-and-the-signal).

## Tracing with OpenTelemetry

The telemetry example opens a span for each run, a child span for each Command, and one for each `Parallel` around its branches' spans. Spans carry names, timings and status, never values, so nothing a step returns reaches your tracing backend.

It is reference code you copy, not an entry point you import. It ships in the package's `examples` folder, `node_modules/pure-effect/examples`, and in the repository's [examples folder](https://github.com/aycangulez/pure-effect/blob/main/examples); copy it into your project.

In a TypeScript project, copy its `.d.ts` beside it, which types the import, so the project needs no `allowJs`. Without `allowJs`, though, `tsc` does not copy a `.js` file into its output folder. If your compiled code runs from that folder, copy the example's `.js` there as part of the build, or the import fails at runtime with `ERR_MODULE_NOT_FOUND`.

The telemetry example needs `@opentelemetry/api` installed, and its `.d.ts` does not compile without it. Its `startTelemetrySdk` loads `@opentelemetry/sdk-node`, `@opentelemetry/exporter-trace-otlp-proto` and `@opentelemetry/sdk-trace-base` only when it is called, so a project that starts the SDK itself needs none of them. If you start OpenTelemetry that way, also register a context manager, such as `AsyncLocalStorageContextManager` from `@opentelemetry/context-async-hooks`. Without one, each Command's span is a separate root instead of a child of the run's span.

```js
import { enableTelemetry, startTelemetrySdk } from './opentelemetry-example.js';

await startTelemetrySdk({ serviceName: 'checkout' }); // or start the OpenTelemetry SDK yourself
enableTelemetry(); // installs telemetryHooks(); returns a function that removes them
```

Telemetry and the flight recorder work together as two layers: call `enableTelemetry()` and `enableRecording()` once each. Or install `telemetryHooks()` and `recordingHooks()` in one `configureEffect` call, as [Hooks](#hooks) shows, in place of both, never beside them, or each run is traced or recorded twice.
