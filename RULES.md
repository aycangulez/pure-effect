# Rules for Writing a Pure Effect Flow

<!-- Edit the rules here. The rest is written by scripts/rules-file.js: edit that, then run npm run generate. -->

Thirteen rules cover most of what goes wrong when writing a flow. The index after them says which guide covers each task.

## Rules

<!-- rules:start -->

1. **Do all I/O inside a Command, and keep its function to that one call.** Never pass the call itself, as in `step(db.findUser(email))`. Tests never run the function, so build a URL or body before it. The one exception is catching an error (rule 6), which needs an integration test. See [Testing what a Command sends](guides/testing.md#testing-what-a-command-sends).
2. **Name every Command.** Use a named function, `const cmdFindUser = () => ...`, or name it where you build it: `Command(() => db.findUser(email), { name: 'cmdFindUser' })`. A replay stops at a Command without a name, and a minifier can strip function names. See [`Command`](REFERENCE.md#commandcmdfn-nextfn-meta).
3. **Put each decision in a step function.** A step receives one value and returns `Success`, `Failure` or the next Command, so a test can call it directly, without mocks. That is why a flow has more functions than its `async` version. See [Coming from async/await](guides/writing-flows.md#coming-from-asyncawait).
4. **Return an outcome the caller should see as `Failure(error)`; never throw it.** A `Failure` stops the flow and is never retried, and only the code that calls `runEffect` acts on it. See [Which Errors Are Data](guides/failures.md#which-errors-are-data).
5. **A `catch` in a generator flow cannot recover.** It can only log and rethrow, and it sees a `FlowStopped` error, not the original. To handle an error, catch it inside the Command's function and return it as data. See [How a generator flow stops](REFERENCE.md#how-a-generator-flow-stops).
6. **Let a Command's function throw only an error `Retry` should decide on.** An error it catches and returns is data, and `Retry` never sees it. To undo an earlier step when a later one fails, wrap the earlier one in `Undo`. See [Which Errors Are Data](guides/failures.md#which-errors-are-data).
7. **Wrap only the failing Command in `Retry`, and continue in a later step.** `Retry` runs everything it wraps again, the Command's `next` included. `retries: 2` means up to three calls. `onExhausted` is where you give up. See [Retrying Transient Failures](guides/failures.md#retrying-transient-failures).
8. **Write a loop as a `for` loop with `yield*` in a generator flow.** In a pipeline, write `Parallel(list.map(f), { limit: 1 })`. Raise the `limit` to run items at the same time, or add `settled: true` to keep going past a failure. See [Writing Loops](guides/writing-flows.md#writing-loops).
9. **Get the time, random IDs and other values that change between runs from a Command.** A replay then gets the recorded value. A value read once per request, such as its start time, can come from the context instead. See [What runs once, and what runs again](REFERENCE.md#what-runs-once-and-what-runs-again).
10. **Return plain data from Commands, and keep the context to plain values.** A trace stores JSON, so a `Date` comes back as a string. Reach a service from the Command's function, and pass the service to the function that builds the flow. See [Passing Runtime Context](guides/writing-flows.md#passing-runtime-context).
11. **Clean up in a `try`/`finally` around `runEffect`, not inside the flow.** See [How a generator flow stops](REFERENCE.md#how-a-generator-flow-stops).
12. **Check the replay of a recorded run with `assertReproduced`, from `pure-effect/testing`.** A changed flow also ends in a `Failure`, so expecting one is not enough. `assertReproduced` catches that, a recorded step never reached, and a changed outcome. See [Checking that a replay ends the same way](guides/time-travel.md#checking-that-a-replay-ends-the-same-way).
13. **Keep the record your recovery job looks for outside the flow.** Undos all run, even after one fails, so an undo that deletes the record hides the failure. When one undo must wait for another, use one `Undo` around both steps. See [Undoing work when a flow fails](guides/failures.md#undoing-work-when-a-flow-fails).

<!-- rules:end -->

## Find It by Task

- Test a decision or a branch without mocks: [Testing Without Mocks](guides/testing.md#testing-without-mocks)
- Run a whole flow in a test from a table of answers, a retry that fails and then succeeds included: [Testing a whole flow](guides/testing.md#testing-a-whole-flow)
- Write a flow that reads like `async` code: [Generators and Pipelines](guides/writing-flows.md#generators-and-pipelines)
- Port an `async` function, `try`/`catch` included: [Coming from async/await](guides/writing-flows.md#coming-from-asyncawait), [Translating `try`/`catch`](guides/failures.md#translating-trycatch)
- Read request values such as a tenant or a request ID: [Passing Runtime Context](guides/writing-flows.md#passing-runtime-context)
- Test what a Command sends, such as a URL or a query: [Testing what a Command sends](guides/testing.md#testing-what-a-command-sends)
- Retry a flaky call, or only some of its errors: [Retrying Transient Failures](guides/failures.md#retrying-transient-failures), [Which Errors Are Data](guides/failures.md#which-errors-are-data)
- Wait as long as a server asks before trying again: [Waiting as long as the server asks](guides/failures.md#waiting-as-long-as-the-server-asks)
- Run steps at the same time, with a limit: [Running Effects in Parallel](guides/writing-flows.md#running-effects-in-parallel)
- Undo earlier steps when a later one fails: [Undoing work when a flow fails](guides/failures.md#undoing-work-when-a-flow-fails)
- Check that an undo is safe: [Is your undo safe?](guides/failures.md#is-your-undo-safe)
- Try something else when a flow ends in a `Failure`: [Trying something else after a `Failure`](guides/failures.md#trying-something-else-after-a-failure)
- Undo what succeeded when a branch fails: [Undoing what succeeded when a branch fails](guides/failures.md#undoing-what-succeeded-when-a-branch-fails)
- Check a rule over every way a flow can fail: [Checking every way a flow can fail](guides/failures.md#checking-every-way-a-flow-can-fail)
- Loop over a list: [Writing Loops](guides/writing-flows.md#writing-loops)
- End a flow early with a result that isn't an error: [Ending a flow early without an error](guides/writing-flows.md#ending-a-flow-early-without-an-error)
- Record every run in production: [Recording in Production](guides/recording.md#recording-in-production)
- Find out what a killed process was doing: [Seeing what a crashed run was doing](guides/recording.md#seeing-what-a-crashed-run-was-doing)
- Keep secrets out of a trace: [Keeping secrets out of a trace](guides/recording.md#keeping-secrets-out-of-a-trace)
- Keep traces small: [Keeping traces small](guides/recording.md#keeping-traces-small)
- Turn a production incident into a test: [Time-Travel Debugging](guides/time-travel.md#time-travel-debugging)
- Prove a fix with a recorded trace: [Proving a fix that changes the flow's shape](guides/time-travel.md#proving-a-fix-that-changes-the-flows-shape)
- Check that a replay decides what the recorded run decided: [Checking that a replay ends the same way](guides/time-travel.md#checking-that-a-replay-ends-the-same-way)
- Log each step, or alert on a failed undo: [Logging, metrics and alerts](guides/hooks.md#logging-metrics-and-alerts)
- Add telemetry: [Tracing with OpenTelemetry](guides/hooks.md#tracing-with-opentelemetry)
- Type a flow's errors and context: [TypeScript: Typed Errors and Context](guides/typescript.md#typescript-typed-errors-and-context)
- Handle every error a flow can end with, in TypeScript: [Handling every error](guides/typescript.md#handling-every-error)
- Test a flow in TypeScript: [Testing a flow in TypeScript](guides/typescript.md#testing-a-flow-in-typescript)
