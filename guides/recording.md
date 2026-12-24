# Recording in Production

This guide continues the [README](../README.md), and its examples use the Quick Start's `registerUserFlow` and `input`. The exact rules are in [REFERENCE.md](../REFERENCE.md#pure-effectflight-recorder).

Pick the recording function by the job:

- One run, in a test or a script: `recordEffect`.
- Every run of an application: `enableRecording`, from `pure-effect/flight-recorder`.
- Reading a trace back: `replayEffect` or `timeTravel`.

To build your own wiring instead, start from [`recorder`](../REFERENCE.md#recorderoptions), and install its `hooks`, as `runEffect(flow, context, rec.hooks)` does. They hold its three hooks: `onStep`, `onUndoFailed` and `onUndoStart`. Install them together: without `onUndoStart`, the trace of a run that undid work holds no record of whether each undo started, and a replay refuses it.

The flight recorder records every run of an application without changing any call site. Like a plane's flight recorder, it is always on, and it keeps the runs worth looking at after a failure, plus a successful run of each flow now and then. Install it once at startup.

It ships as a second entry point, `pure-effect/flight-recorder`, so the core stays free of imports. It needs `AsyncLocalStorage` from `node:async_hooks`, so it runs in Node, Deno, Bun, and Cloudflare Workers with `nodejs_compat`, but not in a browser.

```js
import { randomUUID } from 'node:crypto';
import { enableRecording } from 'pure-effect/flight-recorder';

enableRecording({
    // trace.flowName is the name passed as runEffect(flow, context, { flowName }), so pass one for every run.
    sink: (trace) => putObject(`traces/${trace.flowName}/${randomUUID()}.json`, JSON.stringify(trace)),
    // Attached to each trace, so timeTravel(flow, trace, { version }) warns when it replays one against another build.
    version: process.env.BUILD_ID,
    // Keeps the password out of every value it appears in. A replay runs validation again on the stored input, and a
    // stand-in of the same length gets the same verdict.
    redact: (value) => (value?.password ? { ...value, password: '*'.repeat(value.password.length) } : value),
    maxEntries: 500
});
```

To install it beside other hooks, such as the [telemetry example](hooks.md#tracing-with-opentelemetry)'s, pass `recordingHooks` to `configureEffect` instead. It takes the same options, and [Hooks](hooks.md#hooks) shows how hooks installed together run.

The flight recorder keeps the trace of a run that failed, in which a Command threw, in which an undo failed, or in which a settled `Parallel` collected a `Failure`, and a [baseline](#keeping-a-baseline-of-successful-runs) of successful runs: the first of each flow, then one an hour. It passes every value through `redact`, caps a trace at `maxEntries`, reports a storage failure to `onSinkError` and a failed undo to `onUndoFailed`, which default to `console.error`, and warns once per flow about a trace that has no input, was capped, is missing values, or has steps named `'anonymous'`. It also warns once about a run with no `flowName`, kept or not, because unnamed runs share one name, so their traces, shares, baseline and `perMinute` cap are pooled across flows. Each trace also holds how its run ended, unless it is given `recordOutcome: false`, so a replay can say whether it ends the same way; see [Checking that a replay ends the same way](time-travel.md#checking-that-a-replay-ends-the-same-way).

Both reports also say which run they are about, as `{ flowName, context }`, so an alert can name the request:

```js
import { recordingHooks } from 'pure-effect/flight-recorder';

const pages = []; // stands for your pager
const reporting = recordingHooks({
    onUndoFailed: (failures, run) => {
        const undos = failures.map((failure) => failure.name).join(', ');
        pages.push(`${run.flowName} ${run.context.requestId}: ${undos} failed`);
    }
});
```

A trace stores every value as JSON, so return plain data from Commands; [Keeping a replay faithful](time-travel.md#keeping-a-replay-faithful) shows how.

A run whose process is killed never reaches the sink; [Seeing what a crashed run was doing](#seeing-what-a-crashed-run-was-doing) covers those.

Exact rules: [the flight recorder](../REFERENCE.md#pure-effectflight-recorder).

## Storing fewer traces

By default the flight recorder stores every run that ended in a `Failure`, in which a Command threw, or in which an undo failed. A busy application returns many routine failures, such as a rejected email, and one fault can repeat thousands of times while a supplier is down. `sample` stores a share of each kind of run, and caps how many traces a flow stores in a minute:

```js
import { enableRecording } from 'pure-effect/flight-recorder';

enableRecording({
    sink, // your function that stores a trace, as in Recording in Production
    sample: {
        undoFailed: 1, // an undo failed, so something may be left in place: store every run
        threw: 1, // a Command threw, or the flow's own code did: store every run
        failed: 0.1, // a step returned a Failure: store one run in ten
        succeeded: 0, // store none
        perMinute: 20, // at most 20 traces per flow per minute
        // By flowName. A flow's entry replaces only the keys it names.
        flows: {
            checkout: { failed: 1, succeeded: 0.01 },
            search: { perMinute: 5 }
        }
    }
});
```

What to know:

- **Every run is one kind.** A run in which an undo failed is `undoFailed`, whatever else happened in it. Otherwise a run in which a Command threw is `threw`, even when a `Retry` then made it succeed. Any other run is `failed` if it ended in a `Failure` or a settled `Parallel` in it collected one, since a batch whose items failed is worth a look though it succeeded, and `succeeded` otherwise.
- **A share is counted, not picked at random.** One in ten is a flow's first run of that kind, then its eleventh, so a failure is stored the first time it happens.
- **A key left out keeps what the flight recorder stores without `sample`:** 1 for `undoFailed`, `threw` and `failed`, 0 for `succeeded`, a `baseline` of 60 minutes, and no cap.
- **The cap comes after the shares.** It counts one flow's traces of every kind together, so a fault that makes every run throw cannot fill your storage.
- **`sample` saves storage, not work.** The choice is made once a run has ended, since a failure is not known before then, so every run is still recorded in memory.
- **Each process counts for itself.** Ten servers with `perMinute: 20` can store 200 traces of a flow in a minute.

`sample` takes the place of `keep`, so pass one or the other. For a choice `sample` cannot make, such as one that reads the result, write a `keep(result, run)`; `run` holds the run's `flowName`, its `kind` as `sample` counts it, its trace's `entries` and its failed undos as `undoFailed`. A `keep` of your own decides alone, so it keeps no baseline unless it keeps successful runs itself.

Exact rules: [the flight recorder](../REFERENCE.md#pure-effectflight-recorder).

## Keeping a baseline of successful runs

A bug that returns wrong data, such as a field read under the wrong name, fails nothing. Every run ends in a `Success`, so a flight recorder that kept only failures would hold no trace to debug it from. The trace of a successful run is often all it takes: it shows what each Command returned next to what the flow did with it.

So the flight recorder also keeps a baseline of successful runs: the first of each flow at once, then one an hour, in each process. A deploy that brings a bug in leaves a trace of its first successful run. Storage stays the same however busy the application is: at most one trace per flow per hour in each process, plus the first.

`sample.baseline` sets the minutes between them, for every flow or for one under `flows`. `Infinity` keeps only the first, and `false` none. A successful run a `succeeded` share keeps counts as the baseline too, so the two never double up:

```js
import { enableRecording } from 'pure-effect/flight-recorder';

enableRecording({
    // The second argument says why the trace was kept, so baselines can go to their own folder and expire sooner.
    sink: (trace, { kind, baseline }) =>
        putObject(
            `traces/${baseline ? 'baseline' : kind}/${trace.flowName}/${randomUUID()}.json`,
            JSON.stringify(trace)
        ),
    sample: {
        baseline: 60, // the default: a successful run of each flow an hour
        flows: {
            checkout: { baseline: 10 }, // a flow that changes often: one every 10 minutes
            healthCheck: { baseline: false } // none
        }
    }
});
```

- **`kind` is the run's kind,** as `sample` counts it: `'undoFailed'`, `'threw'`, `'failed'` or `'succeeded'`. `baseline` is `true` only for a successful run kept as its flow's baseline.
- **A bug that only some inputs set off may miss the baseline.** For that, keep a small share of successful runs with `succeeded`, or while an incident is open, a `keep` that reads a feature flag for the flow it is about.
- **A baseline counts toward `perMinute`,** as any stored trace does. One the cap refuses stays due, so the next successful run is kept.
- **A baseline holds your users' data,** as a failed run's trace does, so the same `redact` covers it.

Exact rules: [the flight recorder](../REFERENCE.md#pure-effectflight-recorder).

## Seeing what a crashed run was doing

The flight recorder stores a trace once its run has ended. So a process that is killed, by a deploy, by running out of memory or by a crash, takes the traces of the runs it was in the middle of with it. `journal` writes each step down as it happens, and `unfinishedRuns` reads back the runs that never ended:

```js
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { enableRecording, unfinishedRuns } from 'pure-effect/flight-recorder';

// One file per run, named after its process and deleted when the run ends. So a file left behind by a process that is
// gone is a run that never ended.
const folder = 'journal';
const reported = 'journal-reported';
mkdirSync(folder, { recursive: true });
mkdirSync(reported, { recursive: true });

const isRunning = (pid) => {
    try {
        process.kill(pid, 0); // signal 0 only asks whether the process exists
        return true;
    } catch (error) {
        return error.code === 'EPERM'; // it exists and belongs to another user
    }
};

// At startup, before this process runs any flow: what were the processes that died doing?
for (const name of readdirSync(folder)) {
    const pid = Number(name.split('-')[0]);
    // This process has no runs yet, so a file with its own ID was left by an earlier one.
    if (pid !== process.pid && isRunning(pid)) continue;
    const lines = readFileSync(`${folder}/${name}`, 'utf8').split('\n');
    for (const { trace, startedAt, inFlight } of unfinishedRuns(lines)) {
        const steps = inFlight.map((step) => `${step.command} ${JSON.stringify(step.meta ?? {})}`).join(', ');
        console.error(`${trace.flowName}, started ${startedAt}, never ended. In flight: ${steps || 'nothing'}`);
    }
    renameSync(`${folder}/${name}`, `${reported}/${name}`); // so the next start doesn't report it again
}

enableRecording({
    sink, // your function that stores a trace, as in Recording in Production
    redact, // the journal holds only what it lets through
    journal: (event) => {
        const file = `${folder}/${process.pid}-${event.run}.ndjson`;
        if (event.event === 'end') unlinkSync(file);
        else appendFileSync(file, JSON.stringify(event) + '\n');
    }
});
```

It prints a line such as `checkout, started 2026-12-22T09:00:00.000Z, never ended. In flight: cmdChargeCard {"orderId":"o1"}`. The order's ID is there because the Command was built with it in its `meta`, as in `Command(cmdChargeCard, next, { orderId: order.id })`. Each run's `trace` also replays with `timeTravel`, which shows what every finished step returned and where the run was when it died:

```text
Replaying 'checkout': 1 recorded step
Initial input: {"orderId":"o1"}
The recorded run never ended. In flight when it stopped: cmdChargeCard {"orderId":"o1"}
├─ cmdHoldStock returned in 12.4ms {"held":true}
└─ cmdChargeCard {"orderId":"o1"} was in flight
The replay stopped where the recording does: 'cmdChargeCard' at path '1' was in flight when the recorded run stopped, so it may or may not have taken effect, and the trace holds no answer for it. Ask the service it calls.
```

What to know:

- **A step in flight may or may not have happened.** The process died between starting the charge and hearing back, so the journal can't say whether the card was charged. Ask the service, or undo it with an undo that is safe when there is nothing to undo.
- **It shows what happened and doesn't finish the run.** Leave that to a [recovery job](failures.md#a-recovery-job-for-runs-that-rejected). Don't replay the trace with `onMissing: 'execute'` to carry on from it: that runs the step in flight again, and hands later steps the values `redact` masked, so a charge could go out with a card number of `***`.
- **Don't share the folder between machines or containers.** The check for a running process sees only its own, so another one's live runs would be reported as crashed. The disk has to outlive the process too, which a container's own often does not.
- **Keep the process ID in the file's name.** A run still going in another process looks the same as one that died, and the ID is what tells them apart. If another program has since been given a dead process's ID, that run is reported at a later start.
- **Clear out `journal-reported` in time,** since nothing else deletes those files.
- **The write must be synchronous,** as `appendFileSync` is, since one still waiting when the process dies is lost. So a slow disk holds up the whole process. Each step writes two lines, and every run is written, kept or not.
- **It survives a killed process, not always a power cut,** since the operating system may still hold the last lines in memory.

Exact rules: [the journal](../REFERENCE.md#the-journal).

## Keeping secrets out of a trace

`redact` sees everything a trace stores: each result, each thrown error, each Command's `meta`, the flow's input, the context, and how the run ended, as a result or an error named `'outcome'`, told apart by `kind`.

Check a value before replacing a field in it, since `{ ...value, email: '[redacted]' }` turns a `null` into an object and the replay takes the other branch:

```js
// Masks a field only where there is one, so a lookup that found nothing still records null.
const mask = (value, field) =>
    value && typeof value === 'object' && field in value ? { ...value, [field]: '[redacted]' } : value;

const redact = (value, name, kind) => {
    if (kind === 'initialInput') return mask(value, 'cardNumber');
    if (kind === 'context') return mask(value, 'authToken');
    if (kind === 'error') return mask(value, 'attempted');
    if (kind === 'meta') return mask(value, 'email');
    // The flow returns the user it fetched, so its outcome holds the email too.
    return name === 'cmdFetchUser' || name === 'outcome' ? mask(value, 'email') : value;
};
// Pass it as the redact option of enableRecording, recordEffect or recorder.

assert.equal(redact(null, 'cmdFetchUser', 'result'), null); // still nothing found
assert.equal(redact('card_declined', 'cmdCharge', 'error'), 'card_declined'); // still a string
```

A trace keeps each Command's `meta`, apart from its `name`, so that you can tell two steps with the same name apart. If you put an email or an amount there, mask it, as above, or return `undefined` when `kind` is `'meta'` to store none of it. A replay doesn't read `meta`, so nothing in it needs a stand-in.

A replay rebuilds the flow from the redacted input and context. So a field a step checks, such as a password, needs a stand-in the check treats the same way, as the `redact` in [Recording in Production](#recording-in-production) does. A context field an `Ask` reads should stay.

Some checks have no such stand-in. A webhook's signature check needs the real signature and the secret. Make that check a Command, as in `const cmdVerifySignature = () => verifySignature(event, secret)`. The trace then records its verdict, and a replay uses the recorded verdict instead of checking the redacted field again.

Exact rules: [what `redact` gets](../REFERENCE.md#what-redact-gets).

## Keeping traces small

A trace stores every value a Command returned, whole. One call to an API that answers with a large JSON document puts all of it in the trace, once per branch and once per attempt, so a batch of a hundred lookups can store megabytes. `maxEntries` does not help here, because it caps how many entries a trace holds, not how big they are.

Most of each response is never read. `redact`, the option that keeps secrets out of a trace, gets each Command's name as its second argument, so it can trim one Command's result down to the fields the flow reads. The example uses `recordEffect` and `replayEffect` from `pure-effect` and `assertReproduced` from `pure-effect/testing`, and `catalog` stands for your API client:

```js
import { Success, Command, effectPipe, recordEffect, replayEffect } from 'pure-effect';
import { assertReproduced } from 'pure-effect/testing';

// The catalog answers with the whole work: its title and authors, and a description, covers, subjects and links.
const fetchWork = (key) => {
    const cmdFetchWork = () => catalog.getWork(key);
    return Command(cmdFetchWork);
};

// The flow reads only the key, the title and the authors.
const toListing = (work) => Success({ key: work.key, title: work.title, authors: work.authors.length });
const listWork = (key) => effectPipe(fetchWork, toListing)(key);

// Keeps the three fields the flow reads, and each author's key. A value of any other shape, such as null for a lookup
// that found nothing, is kept whole: a redact that throws leaves the value out of the trace, so its replay stops there.
const trimWork = (work) =>
    work !== null && typeof work === 'object' && Array.isArray(work.authors)
        ? { key: work.key, title: work.title, authors: work.authors.map((author) => ({ key: author?.key })) }
        : work;
const redact = (value, name, kind) => (kind === 'result' && name === 'cmdFetchWork' ? trimWork(value) : value);

// The records worth replaying most are the malformed ones, so the trim copes with them.
assert.equal(trimWork(null), null);
assert.deepEqual(trimWork({ key: 'w1', authors: [null] }).authors, [{ key: undefined }]);

// In a test: record a run with the trim, then replay it. A field toListing reads that the trim dropped fails here.
const { trace } = await recordEffect(listWork('/works/OL45804W'), { redact });
assertReproduced(await replayEffect(listWork(trace.initialInput), trace));
```

Four things to get right:

- **Keep every field a later step reads.** A replay hands each step the trimmed value in place of the real one. If the trim dropped a field a step reads, the step does something else or throws, and the replay no longer matches the run. The test in the example catches that, so keep one for each flow you trim, and run it again when a step starts reading a new field.
- **Trim the outcome too when the flow returns the value.** A trace also stores how the run ended, through `redact` under the name `'outcome'`. A flow that returns the fetched value records the whole value as its outcome, but its replay ends with the trimmed one, so `assertReproduced` reports the difference. Trim `'outcome'` the same way, as the `redact` in [Keeping secrets out of a trace](#keeping-secrets-out-of-a-trace) masks it.
- **Never throw from the trim.** A value `redact` throws on is left out of the trace, and a replay stops at it. The run most worth replaying is often one with a malformed record, a `null` where an object belongs, so check each shape before reading from it, and keep whole any value the trim does not expect, as `trimWork` does.
- **Trim in `redact`, not in the Command's function.** Tests never run a Command's function, so code added there goes untested. Trimming there would also hand the live run less than the API returned, while `redact` changes only what the trace keeps.

A flow has one `redact`, so the same function masks secrets and trims results.

A trace is JSON, which compresses well, so a sink can also compress each trace before storing it:

```js
import { gzipSync } from 'node:zlib';
import { enableRecording } from 'pure-effect/flight-recorder';

enableRecording({
    // Read a trace back with JSON.parse(gunzipSync(stored)) before handing it to replayEffect or timeTravel.
    sink: (trace) => putObject(`traces/${trace.flowName}/${randomUUID()}.json.gz`, gzipSync(JSON.stringify(trace))),
    redact
});
```

Exact rules: [the flight recorder](../REFERENCE.md#pure-effectflight-recorder) and [what `redact` gets](../REFERENCE.md#what-redact-gets).
