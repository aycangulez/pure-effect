// @ts-check

import { strict as assert } from 'assert';
import {
    Success,
    Failure,
    Command,
    Ask,
    Undo,
    Retry,
    Parallel,
    effectPipe,
    effectGen,
    step,
    runEffect,
    configureEffect,
    recorder,
    recordEffect,
    replayEffect,
    timeTravel
} from '../index.js';
import { registerUserFlow, valueOf, errorOf, makeFlow } from './helpers.js';

/** @import { User } from "./helpers.js" */

describe('Replay', function () {
    beforeEach(() => configureEffect());

    it('should refuse to replay a Command with no name, unless it is named anonymous on purpose', async function () {
        // An unnamed Command ran live and recorded as 'anonymous', so a replay could not notice two of them trading
        // places; it now stops at the first, with the path and the fix, by a trace or a Resolver alike.
        let calls = 0;
        const unnamed = () =>
            Command(
                () => ++calls,
                (/** @type {number} */ n) => Success(n)
            );
        const live = await recordEffect(unnamed());
        assert.deepEqual(live.result, Success(1), 'a live run is unaffected');
        assert.equal(live.trace.trace[0]?.command, 'anonymous');

        const fromTrace = await replayEffect(unnamed(), live.trace);
        const fromResolver = await replayEffect(unnamed(), () => ({ result: 5 }));
        for (const { result } of [fromTrace, fromResolver]) {
            const error = errorOf(result);
            assert.equal(error.name, 'ReplayError');
            assert.equal(error.path, '0');
            assert.equal(error.command, 'anonymous');
            assert.match(error.message, /^A replay reached a Command with no name at path '0'\./);
            assert.match(
                error.message,
                /Name its function, as in const cmdLoadUser = \(\) => db\.loadUser\(id\), or set meta\.name/
            );
            assert.match(error.message, /set meta\.name to 'anonymous'\.$/);
        }
        assert.equal(calls, 1, 'a replay executes nothing');

        // Named 'anonymous' on purpose, the same Command replays the trace recorded while it was unnamed.
        const optedOut = () =>
            Command(
                () => ++calls,
                (/** @type {number} */ n) => Success(n),
                { name: 'anonymous' }
            );
        assert.deepEqual((await replayEffect(optedOut(), live.trace)).result, Success(1));
        assert.equal(calls, 1);
    });

    it('should warn in timeTravel when recorded steps are anonymous', async function () {
        // Inline arrow Commands are all 'anonymous', and a replay tells steps apart by name, so a refactor that swapped
        // two of them replayed as a Success with each handed the other's recorded result.
        const inline = effectPipe(
            () => Command(() => 1),
            () => Command(() => 2)
        );
        const named = effectPipe(() =>
            Command(function cmdNamed() {
                return 1;
            })
        );
        for (const [flow, expected] of /** @type {const} */ ([
            [inline, true],
            [named, false]
        ])) {
            const { trace } = await recordEffect(flow({ id: 1 }));
            /** @type {string[]} */
            const lines = [];
            await timeTravel(flow, trace, { log: (/** @type {string} */ line) => void lines.push(line) });
            const warning = lines.find((l) => l.includes("named 'anonymous'"));
            assert.equal(Boolean(warning), expected);
            if (warning) {
                assert.match(warning, /2 of the recorded steps/);
                assert.match(warning, /cannot tell them apart/);
                assert.match(warning, /a const or meta\.name/);
            }
        }
    });

    it('should refuse a replay that reaches an Ask with no context', async function () {
        // A Resolver and a trace that recorded no context both handed Ask an empty object, so a flow reading a field
        // of it replayed with undefined, where production had a value, with nothing reported.
        const flow = effectPipe(() =>
            Ask((/** @type {any} */ ctx) =>
                Command(
                    function cmdLoadTenant() {
                        return { plan: 'pro' };
                    },
                    (/** @type {any} */ tenant) => Success({ ...tenant, requestId: ctx.requestId })
                )
            )
        );
        const resolver = () => ({ result: { plan: 'pro' } });
        const { result: fromResolver } = await replayEffect(flow('in'), resolver);
        const resolverError = /** @type {any} */ (errorOf(fromResolver));
        assert.equal(resolverError.name, 'ReplayError');
        assert.equal(resolverError.field, 'context');
        assert.match(
            resolverError.message,
            /^The flow reads the context at an Ask, and this replay has none: a Resolver holds no context, so pass options\.context\.$/
        );
        const withContext = await replayEffect(flow('in'), resolver, { context: { requestId: 'r1' } });
        assert.deepEqual(withContext.result, Success({ plan: 'pro', requestId: 'r1' }));

        const rec = recorder();
        await runEffect(
            flow('in'),
            { requestId: 'r1' },
            { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }
        );
        const { result: fromTrace } = await replayEffect(flow('in'), rec.toTrace({ initialInput: 'in' }));
        assert.match(
            /** @type {any} */ (errorOf(fromTrace)).message,
            /this replay has none: the trace recorded none, so pass options\.context\.$/
        );
        // A recorded null is a context, and a flow that never reads one needs none.
        const readsContext = effectPipe(() => Ask((/** @type {any} */ ctx) => Success(ctx)));
        const { result: nullContext } = await replayEffect(readsContext('in'), { context: null, trace: [] });
        assert.deepEqual(nullContext, Success(null));
        const noAsk = effectPipe(() => Command(function cmdPing() {}));
        assert.deepEqual((await replayEffect(noAsk('in'), () => ({ result: undefined }))).result, Success(undefined));
    });

    it('should narrate a replay as a tree of the flow, ordered by position', async function () {
        // The narration logged each step as it resolved, in completion order, with no path, so a Parallel's branches
        // and a Retry's attempts interleaved, and the header left out the Parallel decision the trace held.
        const flow = effectPipe(
            () =>
                Command(function cmdValidateCart() {
                    return { ok: true };
                }),
            () =>
                Parallel([
                    Retry(
                        Command(function cmdFetchStock() {
                            throw new Error('ECONNRESET');
                        }),
                        {
                            retries: 1,
                            delay: 0,
                            onExhausted: () =>
                                Command(function cmdStockFallback() {
                                    return 3;
                                })
                        }
                    ),
                    effectPipe(
                        () =>
                            Command(function cmdFetchPrice() {
                                return 120;
                            }),
                        () =>
                            Command(function cmdFetchTax() {
                                return 12;
                            })
                    )('cart_1')
                ]),
            () =>
                Retry(
                    Command(function cmdChargePrimary() {
                        throw new Error('503');
                    }),
                    {
                        retries: 1,
                        delay: 0,
                        onExhausted: () =>
                            Command(function cmdChargeSecondary() {
                                return { id: 'ch_1' };
                            })
                    }
                ),
            () =>
                Command(function cmdSendEmail() {
                    return { sent: true };
                })
        );
        const { trace } = await recordEffect(flow('cart_1'), { flowName: 'checkout' });
        // Without timings, so the lines are the same on every run.
        const untimed = { ...trace, trace: trace.trace.map(({ durationMs, ...entry }) => entry) };
        /** @type {string[]} */
        const lines = [];
        await timeTravel(flow, untimed, { log: (/** @type {string} */ line) => void lines.push(line) });
        assert.deepEqual(lines, [
            "Replaying 'checkout': 10 recorded steps and 1 Parallel decision",
            'Initial input: "cart_1"',
            '├─ cmdValidateCart returned {"ok":true}',
            '├─ Parallel',
            '│  ├─ branch 0',
            '│  │  └─ Retry',
            '│  │     ├─ attempt 0: cmdFetchStock threw {"name":"Error","message":"ECONNRESET"}',
            '│  │     ├─ attempt 1: cmdFetchStock threw {"name":"Error","message":"ECONNRESET"}',
            '│  │     └─ fallback: cmdStockFallback returned 3',
            '│  └─ branch 1',
            '│     ├─ cmdFetchPrice returned 120',
            '│     └─ cmdFetchTax returned 12',
            '├─ Retry',
            '│  ├─ attempt 0: cmdChargePrimary threw {"name":"Error","message":"503"}',
            '│  ├─ attempt 1: cmdChargePrimary threw {"name":"Error","message":"503"}',
            '│  └─ fallback: cmdChargeSecondary returned {"id":"ch_1"}',
            '└─ cmdSendEmail returned {"sent":true}',
            'Replay finished with state: Success',
            'Result: {\n  "sent": true\n}',
            'The outcome is the one recorded.'
        ]);
    });

    /** What timeTravel logs for a recording of `flow`, untimed and replayed from `edit(trace)`. */
    const narrationOf = async (
        /** @type {(input: any) => any} */ flow,
        /** @type {(trace: any) => any} */ edit = (trace) => trace
    ) => {
        const { trace } = await recordEffect(flow('in'));
        // Without timings, so the lines are the same on every run.
        const untimed = { ...trace, trace: trace.trace.map(({ durationMs, ...entry }) => entry) };
        /** @type {string[]} */
        const lines = [];
        await timeTravel(flow, edit(untimed), { log: (/** @type {string} */ line) => void lines.push(line) });
        return lines;
    };

    it("should print each step's duration to a tenth of a millisecond in timeTravel, and <0.1ms for a faster one", async function () {
        const step = (/** @type {string} */ name) => () =>
            Command(Object.defineProperty(() => 1, 'name', { value: name }));
        const flow = effectPipe(step('cmdA'), step('cmdB'), step('cmdC'), step('cmdD'));
        const durations = [41.277, 26.0, 0.049, 0.05];
        const lines = await narrationOf(flow, (trace) => ({
            ...trace,
            trace: trace.trace.map((/** @type {any} */ entry, /** @type {number} */ i) => ({
                ...entry,
                durationMs: durations[i]
            }))
        }));
        assert.deepEqual(lines.slice(2, 6), [
            '├─ cmdA returned in 41.3ms 1',
            '├─ cmdB returned in 26.0ms 1',
            '├─ cmdC returned in <0.1ms 1',
            '└─ cmdD returned in 0.1ms 1'
        ]);
    });

    it("should name what cancelled a Parallel, and whether it was settled, in timeTravel's tree", async function () {
        const declined = () =>
            Command(
                function cmdCheckFraud() {
                    return 'flagged';
                },
                () => Failure('fraud')
            );
        const held = () =>
            Command(function cmdReserve() {
                return 'held';
            });
        const cancelled = await narrationOf(effectPipe(() => Parallel([declined(), held()])));
        assert.ok(cancelled.includes('└─ Parallel, cancelled by branch 0'), cancelled.join('\n'));
        const settled = await narrationOf(effectPipe(() => Parallel([declined(), held()], { settled: true })));
        assert.ok(settled.includes('└─ Parallel, settled'), settled.join('\n'));
        // A nested Parallel's decision sits at its own path, under the branch it ran in.
        const slowHeld = () =>
            Command(async function cmdSlowReserve() {
                await new Promise((resolve) => setTimeout(resolve, 20));
                return 'held';
            });
        const nested = await narrationOf(effectPipe(() => Parallel([declined(), Parallel([slowHeld(), slowHeld()])])));
        assert.ok(nested.includes('└─ Parallel, cancelled by branch 0'), nested.join('\n'));
        assert.ok(nested.includes('   └─ branch 1'), nested.join('\n'));
        assert.ok(nested.includes('      └─ Parallel, cancelled by an enclosing Parallel'), nested.join('\n'));
        // A trace without decisions, as one from before they were recorded, names the Parallel alone.
        const undecided = await narrationOf(
            effectPipe(() => Parallel([held(), held()])),
            (trace) => ({
                ...trace,
                trace: trace.trace.filter((/** @type {any} */ e) => e.command !== 'Parallel')
            })
        );
        assert.ok(undecided.includes('└─ Parallel'), undecided.join('\n'));
        assert.match(undecided[0], /: 2 recorded steps$/);
    });

    it("should keep positions and attempts of more than one digit apart in timeTravel's tree", async function () {
        const step = (/** @type {number} */ n) => () => Command(() => n, undefined, { name: `cmdStep${n}` });
        const flaky = () =>
            Retry(
                Command(function cmdFlaky() {
                    throw new Error('ECONNRESET');
                }),
                {
                    retries: 10,
                    delay: 0,
                    onExhausted: () => Command(() => 'fallback', undefined, { name: 'cmdFallback' })
                }
            );
        const flow = /** @type {any} */ (effectPipe)(...Array.from({ length: 10 }, (_, n) => step(n)), flaky);
        const lines = await narrationOf(flow);
        assert.equal(lines[2], '├─ cmdStep0 returned 0');
        assert.equal(lines[11], '├─ cmdStep9 returned 9');
        assert.equal(lines[12], '└─ Retry');
        assert.equal(lines[23], '   ├─ attempt 10: cmdFlaky threw {"name":"Error","message":"ECONNRESET"}');
        assert.equal(lines[24], '   └─ fallback: cmdFallback returned "fallback"');
    });

    it('should narrate the value a step was answered with, not what the flow changed it to', async function () {
        // The tree is drawn once the replay ends, and it held the answers themselves, so a step that changed one in
        // place showed the changed value rather than the recorded one.
        const flow = effectPipe(
            () =>
                Command(function cmdLoadStock() {
                    return { apple: 5 };
                }),
            (/** @type {{ apple: number }} */ levels) => {
                levels.apple = 0;
                return Success(levels);
            }
        );
        const lines = await narrationOf(flow);
        assert.ok(lines.includes('└─ cmdLoadStock returned {"apple":5}'), lines.join('\n'));
    });

    it('should narrate the steps a replay reached before a step the trace lacks', async function () {
        // The step the trace lacks is reported to the narration with no outcome, and drawing it would have thrown.
        const flow = effectPipe(
            () =>
                Command(function cmdRead() {
                    return 1;
                }),
            () =>
                Command(function cmdWrite() {
                    return 2;
                })
        );
        const lines = await narrationOf(flow, (trace) => ({ ...trace, trace: trace.trace.slice(0, 1) }));
        assert.ok(lines.includes('└─ cmdRead returned 1'), lines.join('\n'));
        assert.ok(lines.includes('Replay finished with state: Failure'), lines.join('\n'));
    });

    it("should print a nested error's message in timeTravel's closing line", async function () {
        // The closing line printed a Retry's exhaustion as JSON, and an Error's message is not enumerable, so
        // lastError read {"code": "invalid_amount"} with no message, while the step lines above it had one.
        const flow = effectPipe(() =>
            Retry(
                Command(function cmdCharge() {
                    throw Object.assign(new Error('Amount must be positive.'), { code: 'invalid_amount' });
                }),
                { retries: 1, delay: 0 }
            )
        );
        const { trace } = await recordEffect(flow({ amount: 0 }));
        /** @type {string[]} */
        const lines = [];
        await timeTravel(flow, trace, { log: (/** @type {string} */ line) => void lines.push(line) });
        const closing = lines.find((l) => l.startsWith('Error:')) ?? '';
        assert.match(closing, /"lastError": \{[^}]*"message": "Amount must be positive\."/);
    });

    it('should record and replay the registration flow end to end', async function () {
        const input = { email: 'replay@test.com', password: 'password123' };
        const { result, trace } = await recordEffect(registerUserFlow(input));
        assert.equal(result.type, 'Success');
        assert.deepEqual(
            trace.trace.map((e) => e.command),
            ['cmdFindUser', 'cmdSaveUser'],
            'every Command in the flow is recorded, including the guard'
        );

        const { result: replayed } = await replayEffect(
            registerUserFlow(/** @type {User} */ (trace.initialInput)),
            trace
        );
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(valueOf(replayed), valueOf(result));
    });

    /** A flow whose Commands count their own invocations, so tests can assert zero I/O. */

    it('should replay a recorded flow without performing any I/O', async function () {
        const a = makeFlow();
        const { result, trace } = await recordEffect(a.flow({ id: 'x1' }), { version: 'abc123' });
        assert.equal(result.type, 'Success');
        assert.deepEqual(a.calls, { read: 1, write: 1 });
        assert.equal(trace.version, 'abc123');

        const b = makeFlow();
        const { result: replayed } = await replayEffect(b.flow(trace.initialInput), trace);
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(valueOf(replayed), valueOf(result));
        assert.deepEqual(b.calls, { read: 0, write: 0 }, 'replay must not touch the world');
    });

    it('should consume duplicate Command names in recorded order', async function () {
        let n = 0;
        const readTwice = (/** @type {any} */ input) =>
            effectPipe(
                () =>
                    Command(
                        function cmdRead() {
                            return ++n;
                        },
                        (/** @type {any} */ v) => Success(v)
                    ),
                (/** @type {any} */ first) =>
                    Command(
                        function cmdRead() {
                            return ++n;
                        },
                        (/** @type {any} */ second) => Success([first, second])
                    )
            )(input);

        const { trace } = await recordEffect(readTwice(null));
        assert.deepEqual(
            trace.trace.map((e) => e.result),
            [1, 2]
        );

        n = 100;
        const { result: replayed } = await replayEffect(readTwice(null), trace);
        assert.deepEqual(valueOf(replayed), [1, 2], 'each call got its own recorded value');
        assert.equal(n, 100, 'the real command never ran');
    });

    it('should restore the recorded context so Ask replays faithfully', async function () {
        const flow = (/** @type {any} */ id) =>
            Ask((/** @type {any} */ ctx) =>
                Command(
                    function cmdFindProduct() {
                        return { id, tenant: ctx.tenant };
                    },
                    (/** @type {any} */ p) => Success(p)
                )
            );

        const { trace } = await recordEffect(flow('sku-1'), { context: { tenant: 'acme' }, flowName: 'lookup' });
        assert.equal(/** @type {any} */ (trace.context).tenant, 'acme');

        const { result: replayed } = await replayEffect(flow('sku-1'), trace, { context: trace.context });
        assert.deepEqual(valueOf(replayed), { id: 'sku-1', tenant: 'acme' });
    });

    it('should replay recorded Retry attempts without waiting out the backoff', async function () {
        this.timeout(2000);
        let attempt = 0;
        const flow = () =>
            Retry(
                Command(
                    function cmdFetch() {
                        if (++attempt < 3) throw new Error(`transient ${attempt}`);
                        return { tempC: 21 };
                    },
                    (/** @type {any} */ d) => Success(d)
                ),
                { retries: 3, delay: 200, backoff: 2 }
            );

        const { result, trace } = await recordEffect(flow());
        assert.equal(result.type, 'Success');
        assert.equal(trace.trace.length, 3, 'every attempt is a recorded step');

        attempt = 0;
        const start = Date.now();
        const { result: replayed } = await replayEffect(flow(), trace);
        const elapsed = Date.now() - start;
        assert.deepEqual(valueOf(replayed), { tempC: 21 });
        assert.equal(attempt, 0, 'no attempt was re-executed');
        assert.ok(elapsed < 100, `replay skipped 200 ms + 400 ms of backoff (took ${elapsed} ms)`);
    });

    it('should wait out the backoff when a replay passes fastRetry: false', async function () {
        let calls = 0;
        const flow = () =>
            Retry(
                Command(function cmdFlaky() {
                    if (++calls === 1) throw new Error('once');
                    return 'ok';
                }),
                { retries: 1, delay: 120 }
            );
        const { trace } = await recordEffect(flow());
        const start = Date.now();
        const { result } = await replayEffect(flow(), trace, { fastRetry: false });
        const elapsed = Date.now() - start;
        assert.equal(valueOf(result), 'ok');
        assert.ok(elapsed >= 100, `the replay waited the recorded delay (took ${elapsed} ms)`);
    });

    it('should strip Retry delays inside a Parallel branch during replay', async function () {
        this.timeout(3000);
        let calls = 0;
        const flow = () =>
            Parallel([
                Retry(
                    Command(function cmdFlaky() {
                        if (++calls === 1) throw new Error('once');
                        return 'ok';
                    }),
                    { retries: 1, delay: 300 }
                )
            ]);
        const { trace } = await recordEffect(flow());
        const start = Date.now();
        const { result } = await replayEffect(flow(), trace);
        assert.deepEqual(result, Success(['ok']));
        assert.ok(Date.now() - start < 150, 'the replay did not wait out the production delay');
    });

    it('should replay retry exhaustion as the same structured Failure', async function () {
        let calls = 0;
        const flow = () =>
            Retry(
                Command(
                    function cmdFlaky() {
                        calls++;
                        throw new Error('down');
                    },
                    (/** @type {any} */ v) => Success(v)
                ),
                { retries: 2, delay: 0 }
            );

        const { result, trace } = await recordEffect(flow());
        assert.equal(result.type, 'Failure');

        const during = calls;
        const { result: replayed } = await replayEffect(flow(), trace);
        assert.equal(calls, during, 'the replay executes nothing');
        assert.equal(replayed.type, 'Failure', 'a recorded error still replays as an I/O fault, so it is retried');
        const error = /** @type {import('../index.js').RetryExhaustedError<Error>} */ (errorOf(replayed));
        assert.equal(error.retryExhausted, true);
        assert.equal(error.retries, 2);
        assert.equal(error.lastError.message, 'down');
    });

    it('should replay a Parallel flow whose branches finish out of order', async function () {
        const flow = (/** @type {any} */ id) =>
            Parallel(
                [
                    Command(
                        function cmdSlow() {
                            return new Promise((r) => setTimeout(() => r({ id }), 20));
                        },
                        (/** @type {any} */ v) => Success(v)
                    ),
                    Command(
                        function cmdFast() {
                            return Promise.resolve('fast');
                        },
                        (/** @type {any} */ v) => Success(v)
                    )
                ],
                ([slow, fast]) => Success({ slow, fast })
            );

        const { result, trace } = await recordEffect(flow('u1'));
        assert.deepEqual(
            trace.trace.map((e) => e.command),
            ['cmdFast', 'cmdSlow', 'Parallel'],
            'recording order follows completion, not the effects array, and the decision follows its branches'
        );
        assert.deepEqual(
            trace.trace.map((e) => e.path),
            ['0p1/0', '0p0/0', '0p'],
            'each entry is labelled by its branch, so completion order does not matter'
        );

        // Paths are order-independent, so the trace replays correctly whatever order the branches finished in.
        const { result: replayed } = await replayEffect(flow('u1'), trace);
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(valueOf(replayed), valueOf(result));
    });

    it('should keep two Parallel branches that call the same Command apart', async function () {
        // The failure this pins is silent: per-Command queues pair branches by completion order, so
        // reversing the branch latencies between recording and replay swapped one branch's result
        // onto the other and the replay still reported Success.
        const flow = (/** @type {[number, number]} */ delays) =>
            Parallel(
                [
                    Command(
                        function cmdFetch() {
                            return new Promise((r) => setTimeout(() => r('A'), delays[0]));
                        },
                        (/** @type {any} */ v) => Success(v)
                    ),
                    Command(
                        function cmdFetch() {
                            return new Promise((r) => setTimeout(() => r('B'), delays[1]));
                        },
                        (/** @type {any} */ v) => Success(v)
                    )
                ],
                (/** @type {any} */ vals) => Success(vals)
            );

        const { result, trace } = await recordEffect(flow([40, 5]));
        assert.deepEqual(valueOf(result), ['A', 'B']);

        // B finished first in the recording, while a replay asks for the steps in array order, A first:
        // it runs no Commands, so the latencies play no part. Pairing steps by name in completion order
        // would hand A the result B recorded.
        const { result: replayed } = await replayEffect(flow([40, 5]), trace);
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(valueOf(replayed), ['A', 'B'], 'branch results were not swapped');
    });

    it('should number the steps after a Retry and a Parallel the way stored traces expect', async function () {
        // Paths are the trace format. A change to their numbering still records and replays against itself,
        // so only pinning them catches it, and it would break replay of every trace already stored.
        const flow = () =>
            effectPipe(
                () =>
                    Retry(
                        Command(function cmdA() {
                            return 1;
                        }),
                        { retries: 1, delay: 0 }
                    ),
                () =>
                    Parallel([
                        Command(function cmdB() {
                            return 2;
                        })
                    ]),
                () =>
                    Command(function cmdC() {
                        return 3;
                    })
            )(null);
        const { trace } = await recordEffect(flow());
        assert.deepEqual(
            trace.trace.map((e) => `${e.path} ${e.command}`),
            ['0r0/0 cmdA', '1p0/0 cmdB', '1p Parallel', '2 cmdC']
        );
    });

    it('should still resolve a legacy trace that carries no paths', async function () {
        const a = makeFlow();
        const { result, trace } = await recordEffect(a.flow({ id: 'legacy' }));
        const legacy = {
            ...trace,
            trace: trace.trace.map(({ path, ...rest }) => rest)
        };
        assert.ok(
            legacy.trace.every((e) => !('path' in e)),
            'the fixture really has no paths'
        );

        const b = makeFlow();
        const { result: replayed } = await replayEffect(b.flow(trace.initialInput), legacy);
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(valueOf(replayed), valueOf(result));
        assert.deepEqual(b.calls, { read: 0, write: 0 }, 'a legacy trace still performs no I/O');
    });

    it('should raise a TimeParadox naming the path when a flow diverges', async function () {
        const original = (/** @type {any} */ id) =>
            effectPipe(
                () =>
                    Command(
                        function cmdRead() {
                            return id;
                        },
                        (/** @type {any} */ v) => Success(v)
                    ),
                (/** @type {any} */ v) =>
                    Command(
                        function cmdWrite() {
                            return v;
                        },
                        (/** @type {any} */ w) => Success(w)
                    )
            )(id);
        const { trace } = await recordEffect(original('x1'));

        // The second step is a different Command than the trace recorded at that path.
        const diverged = (/** @type {any} */ id) =>
            effectPipe(
                () =>
                    Command(
                        function cmdRead() {
                            return id;
                        },
                        (/** @type {any} */ v) => Success(v)
                    ),
                (/** @type {any} */ v) =>
                    Command(
                        function cmdAudit() {
                            return v;
                        },
                        (/** @type {any} */ w) => Success(w)
                    )
            )(id);

        const { result: replayed } = await replayEffect(diverged('x1'), trace);
        assert.equal(replayed.type, 'Failure');
        const error = /** @type {any} */ (errorOf(replayed));
        assert.equal(error.name, 'TimeParadox');
        assert.equal(error.path, '1');
        assert.equal(error.expected, 'cmdWrite');
        assert.equal(error.actual, 'cmdAudit');
    });

    describe('a flow that changed shape', function () {
        /** @param {string} name */
        const step = (name) => Command(() => name, undefined, { name });
        const retried = (/** @type {string} */ name) => Retry(step(name), { retries: 1, delay: 0 });
        /** effectPipe over a list of steps, which its typed overloads cannot take as a spread. */
        const flowOf = (/** @type {((v: any) => any)[]} */ ...steps) => /** @type {any} */ (effectPipe)(...steps);
        /** A paradox's location and what each side had there. */
        const paradox = (/** @type {any} */ result) => {
            const error = /** @type {any} */ (errorOf(result));
            return { name: error.name, path: error.path, expected: error.expected, actual: error.actual };
        };

        it('should raise a TimeParadox for a Command added where the trace recorded a Retry', async function () {
            // The added step asked for path '1', which the trace never had, so it was reported as missing rather
            // than as the divergence it is.
            const { trace } = await recordEffect(
                flowOf(
                    () => step('cmdA'),
                    () => retried('cmdB')
                )('in')
            );
            const added = flowOf(
                () => step('cmdA'),
                () => step('cmdX'),
                () => retried('cmdB')
            );
            const { result } = await replayEffect(added('in'), trace);
            assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '1', expected: 'Retry', actual: 'cmdX' });
            assert.match(
                /** @type {any} */ (errorOf(result)).message,
                /trace recorded a Retry there, with 'cmdB' at path '1r0\/0'/
            );
        });

        it('should raise a TimeParadox for a step removed in front of a Retry', async function () {
            const { trace } = await recordEffect(
                flowOf(
                    () => step('cmdA'),
                    () => retried('cmdB'),
                    () => step('cmdC')
                )('in')
            );
            const removed = flowOf(
                () => retried('cmdB'),
                () => step('cmdC')
            );
            const { result } = await replayEffect(removed('in'), trace);
            assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0', expected: 'cmdA', actual: 'Retry' });
            assert.match(
                /** @type {any} */ (errorOf(result)).message,
                /Time paradox at path '0': flow has a Retry there, trace recorded 'cmdA'$/
            );
        });

        it('should raise a TimeParadox for a Command newly wrapped in Retry, even under onMissing: execute', async function () {
            let calls = 0;
            const charge = () =>
                Command(function cmdCharge() {
                    calls++;
                    return 'ch_1';
                });
            const { trace } = await recordEffect(flowOf(charge)('in'));
            calls = 0;
            const wrapped = flowOf(() => Retry(charge(), { retries: 2, delay: 0 }));
            const { result } = await replayEffect(wrapped('in'), trace, { onMissing: 'execute' });
            assert.deepEqual(paradox(result), {
                name: 'TimeParadox',
                path: '0',
                expected: 'cmdCharge',
                actual: 'Retry'
            });
            assert.equal(calls, 0, 'a reshaped flow runs nothing live');
        });

        it('should stop at a TimeParadox when a step gained an Undo', async function () {
            let calls = 0;
            const counted = (/** @type {string} */ name) => Command(() => (calls++, name), undefined, { name });
            const { trace } = await recordEffect(
                flowOf(
                    () => counted('cmdA'),
                    () => counted('cmdB')
                )('in')
            );
            calls = 0;
            const wrapped = flowOf(
                () => Undo(counted('cmdA'), () => counted('cmdUndoA')),
                () => counted('cmdB')
            );
            const { result } = await replayEffect(wrapped('in'), trace);
            assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0', expected: 'cmdA', actual: 'Undo' });
            assert.match(
                /** @type {any} */ (errorOf(result)).message,
                /Time paradox at path '0': flow has an Undo there, trace recorded 'cmdA'$/
            );
            assert.equal(calls, 0, 'a reshaped flow runs nothing live');
        });

        it("should stop at a TimeParadox where only an undo's recorded decision shows the Undo", async function () {
            let calls = 0;
            const counted = (/** @type {string} */ name) => Command(() => (calls++, name), undefined, { name });
            const refused = Command(
                () => (calls++, 'cmdB'),
                () => Failure('refused'),
                { name: 'cmdB' }
            );
            // The Undo's step and its undo are pure, so the trace holds only cmdB and the decision at '0s0'.
            const { trace } = await recordEffect(
                flowOf(
                    () => Undo(Success('held'), () => Success(null)),
                    () => refused
                )('in')
            );
            assert.deepEqual(
                trace.trace.map((e) => e.path),
                ['1', '0s0']
            );
            const replaced = flowOf(
                () => counted('cmdA'),
                () => refused
            );
            for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
                calls = 0;
                const { result } = await replayEffect(replaced('in'), trace, { onMissing });
                assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0', expected: 'Undo', actual: 'cmdA' });
                assert.equal(calls, 0, `a reshaped flow runs nothing live under onMissing: '${onMissing}'`);
            }
        });

        it('should name the first undo step in a reshaped-flow message', async function () {
            const { trace } = await recordEffect(
                flowOf(
                    () => Undo(step('cmdA'), () => step('cmdUndoA')),
                    () => step('cmdB')
                )('in')
            );
            const unwrapped = flowOf(
                () => step('cmdA'),
                () => step('cmdB')
            );
            const { result } = await replayEffect(unwrapped('in'), trace);
            assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0', expected: 'Undo', actual: 'cmdA' });
            assert.match(
                /** @type {any} */ (errorOf(result)).message,
                /flow asked for 'cmdA', trace recorded an Undo there, with 'cmdA' at path '0d\/0'$/
            );
        });

        it('should raise a TimeParadox for a Parallel where the trace recorded a Command', async function () {
            const { trace } = await recordEffect(
                flowOf(
                    () => step('cmdA'),
                    () => step('cmdB')
                )('in')
            );
            const parallel = flowOf(
                () => step('cmdA'),
                () => Parallel([step('cmdB'), step('cmdC')])
            );
            const { result } = await replayEffect(parallel('in'), trace);
            assert.deepEqual(paradox(result), {
                name: 'TimeParadox',
                path: '1',
                expected: 'cmdB',
                actual: 'Parallel'
            });
        });

        it('should raise a TimeParadox for a Parallel that runs no Commands where the trace recorded one', async function () {
            // Its branches ask for no step, so only the Parallel's own step can see the change: without that check, the
            // step after it matches the trace and the reshaped flow replays as a Success.
            const { trace } = await recordEffect(
                flowOf(
                    () => step('cmdA'),
                    () => step('cmdB')
                )('in')
            );
            const parallel = flowOf(
                () => Parallel([Success(1), Success(2)]),
                () => step('cmdB')
            );
            const { result } = await replayEffect(parallel('in'), trace);
            assert.deepEqual(paradox(result), {
                name: 'TimeParadox',
                path: '0',
                expected: 'cmdA',
                actual: 'Parallel'
            });
        });

        it('should raise a TimeParadox for a Retry where the trace recorded a Parallel', async function () {
            const { trace } = await recordEffect(flowOf(() => Parallel([step('cmdA')]))('in'));
            const { result } = await replayEffect(flowOf(() => retried('cmdA'))('in'), trace);
            assert.deepEqual(paradox(result), {
                name: 'TimeParadox',
                path: '0',
                expected: 'Parallel',
                actual: 'Retry'
            });
            assert.match(
                /** @type {any} */ (errorOf(result)).message,
                /flow has a Retry there, trace recorded a Parallel there, with 'cmdA' at path '0p0\/0'$/
            );
        });

        it('should raise a TimeParadox for a step moved into a new Parallel branch, even under onMissing: execute', async function () {
            // The new branch's paths were ones the trace never had, so its step was reported as missing and ran live
            // under 'execute' before the step after the Parallel showed the change.
            let calls = 0;
            const reserve = () =>
                Retry(
                    Command(function cmdReserve() {
                        calls++;
                        return 'held';
                    }),
                    { retries: 1, delay: 0 }
                );
            const { trace } = await recordEffect(
                flowOf(
                    () => Parallel([step('cmdA'), step('cmdB')]),
                    reserve,
                    () => step('cmdShip')
                )('in')
            );
            calls = 0;
            const moved = flowOf(
                () => Parallel([step('cmdA'), step('cmdB'), reserve()]),
                () => step('cmdShip')
            );
            const { result } = await replayEffect(moved('in'), trace, { onMissing: 'execute' });
            assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0p', expected: 2, actual: 3 });
            assert.match(
                /** @type {any} */ (errorOf(result)).message,
                /Time paradox at path '0p': this Parallel has 3 branches, and the trace recorded 2\.$/
            );
            assert.equal(calls, 0, 'a reshaped flow runs nothing live');
        });

        it('should raise a TimeParadox for a Parallel that lost a branch', async function () {
            // The branches left still match their recordings, so the replay was a Success with the lost branch's step
            // unreached.
            const { trace } = await recordEffect(
                flowOf(() => Parallel([step('cmdA'), step('cmdB'), step('cmdC')]))('in')
            );
            const fewer = flowOf(() => Parallel([step('cmdA'), step('cmdB')]));
            const { result } = await replayEffect(fewer('in'), trace);
            assert.equal(result.type, 'Failure');
            assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0p', expected: 3, actual: 2 });
        });

        it('should not judge a decision recorded without a branch count by the number of branches', async function () {
            // A trace recorded before decisions carried the count still replays; only the paths along a step are checked.
            const { trace } = await recordEffect(flowOf(() => Parallel([step('cmdA'), step('cmdB')]))('in'));
            const uncounted = {
                ...trace,
                trace: trace.trace.map((e) => (e.command === 'Parallel' ? { ...e, result: { cancelled: false } } : e))
            };
            const wider = flowOf(() => Parallel([step('cmdA'), step('cmdB'), Success('c')]));
            const { result } = await replayEffect(wider('in'), uncounted);
            assert.deepEqual(result, Success(['cmdA', 'cmdB', 'c']));
        });

        it('should raise a TimeParadox for a Retry given more attempts than the recorded one gave up after', async function () {
            // The extra attempt was reported as a step the trace lacks, blamed on a veto or the end of the recording,
            // and under onMissing: 'execute' it ran live before the fallback was answered from the old trace.
            let calls = 0;
            const flow = (/** @type {number} */ retries) =>
                flowOf(() =>
                    Retry(
                        Command(function cmdCharge() {
                            calls++;
                            throw new Error('503');
                        }),
                        { retries, delay: 0, onExhausted: () => step('cmdChargeSecondary') }
                    )
                );
            const { trace } = await recordEffect(flow(1)('in'));
            calls = 0;
            for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
                const { result } = await replayEffect(flow(3)('in'), trace, { onMissing });
                assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0', expected: 1, actual: 2 });
                assert.match(
                    /** @type {any} */ (errorOf(result)).message,
                    /^Time paradox at path '0': this Retry asks for attempt 2, and the trace recorded it giving up after attempt 1\.$/
                );
            }
            assert.equal(calls, 0, 'a Retry given more attempts runs nothing live');
            // Fewer attempts reach the recorded fallback, and the attempts left over are unreached, as before.
            const { trace: longer } = await recordEffect(flow(2)('in'));
            const { result: fewer, unreached } = await replayEffect(flow(1)('in'), longer);
            assert.deepEqual(fewer, Success('cmdChargeSecondary'));
            assert.deepEqual(
                unreached.map((e) => e.path),
                ['0r2/0']
            );
        });

        it('should refuse to run live an attempt past the last one the trace recorded for its Retry', async function () {
            // A Retry whose fallback leaves no entry, or that has none, gives no sign of having given up, so a raised
            // retries count asked for an attempt the trace lacks, and under onMissing: 'execute' it ran for real.
            let calls = 0;
            const flow = (/** @type {number} */ retries, /** @type {any} */ onExhausted) =>
                flowOf(() =>
                    Retry(
                        Command(function cmdCharge() {
                            calls++;
                            throw new Error('503');
                        }),
                        { retries, delay: 0, ...(onExhausted ? { onExhausted } : {}) }
                    )
                );
            for (const onExhausted of [() => Success('parked'), undefined]) {
                const { trace } = await recordEffect(flow(2, onExhausted)('in'));
                calls = 0;
                for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
                    const { result } = await replayEffect(flow(5, onExhausted)('in'), trace, { onMissing });
                    const error = /** @type {any} */ (errorOf(result));
                    assert.equal(error.name, 'ReplayError');
                    assert.equal(error.path, '0r3/0');
                    assert.match(
                        error.message,
                        /attempt 3 of the Retry at path '0', and the trace's last attempt there is 2\. Either the Retry now makes more attempts than the recorded one did, or a hook vetoed this attempt/
                    );
                }
                assert.equal(calls, 0, 'nothing ran live');
            }
            // An attempt a hook vetoed in the recorded run is refused the same way.
            let vetoes = 0;
            configureEffect({
                onBeforeCommand: async () => {
                    if (++vetoes === 2) throw new Error('kill switch');
                }
            });
            const { trace: killed } = await recordEffect(flow(2, undefined)('in'));
            configureEffect();
            calls = 0;
            const { result: replayed } = await replayEffect(flow(2, undefined)('in'), killed, { onMissing: 'execute' });
            assert.equal(/** @type {any} */ (errorOf(replayed)).path, '0r1/0');
            assert.equal(calls, 0, 'the vetoed attempt did not run live');
        });

        it('should find a Retry given more attempts inside a Parallel branch, and leave a missing step alone', async function () {
            const throwing = (/** @type {number} */ retries) =>
                Retry(
                    Command(function cmdCharge() {
                        throw new Error('503');
                    }),
                    { retries, delay: 0, onExhausted: () => step('cmdChargeSecondary') }
                );
            const flow = (/** @type {number} */ retries) => flowOf(() => Parallel([step('cmdA'), throwing(retries)]));
            const { trace } = await recordEffect(flow(10)('in'));
            const { result } = await replayEffect(flow(12)('in'), trace);
            assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0p1/0', expected: 10, actual: 11 });
            // A step missing from an attempt the Retry did make, as one a hook vetoed is, stays a missing step.
            const vetoed = { ...trace, trace: trace.trace.filter((e) => e.path !== '0p1/0r4/0') };
            const { result: missing } = await replayEffect(flow(10)('in'), vetoed);
            assert.equal(/** @type {any} */ (errorOf(missing)).name, 'ReplayError');
            assert.equal(/** @type {any} */ (errorOf(missing)).path, '0p1/0r4/0');
        });

        it('should raise a TimeParadox for a Parallel whose settled option changed', async function () {
            // The decision did not say whether the Parallel was settled, so a recording with settled replayed on a
            // flow without it as a Failure, with nothing unreached and nothing reported.
            const failing = () =>
                Command(
                    () => 'b',
                    () => Failure('Card declined.'),
                    { name: 'cmdB' }
                );
            const flow = (/** @type {boolean} */ settled) =>
                flowOf(() =>
                    settled
                        ? Parallel([step('cmdA'), failing()], { settled: true })
                        : Parallel([step('cmdA'), failing()])
                );
            const { trace } = await recordEffect(flow(true)('in'));
            const decision = trace.trace.find((e) => e.command === 'Parallel');
            assert.deepEqual(decision?.result, { cancelled: false, branches: 2, settled: true, failed: [1] });
            for (const [recorded, replayed] of [
                [true, false],
                [false, true]
            ]) {
                const { trace: recordedTrace } = await recordEffect(flow(recorded)('in'));
                const { result } = await replayEffect(flow(replayed)('in'), recordedTrace);
                assert.deepEqual(paradox(result), {
                    name: 'TimeParadox',
                    path: '0p',
                    expected: recorded,
                    actual: replayed
                });
                assert.match(
                    /** @type {any} */ (errorOf(result)).message,
                    new RegExp(
                        `Time paradox at path '0p': this Parallel is ${replayed ? '' : 'not '}settled, and the ` +
                            `trace recorded one that was${recorded ? '' : ' not'}\\.$`
                    )
                );
            }
        });

        describe('a stopIf that keeps a count', function () {
            /**
             * A batch whose branches fail with their error after their wait, or succeed with none, under a `stopIf`
             * built with the batch, so each run starts it fresh.
             * @param {{ error?: string, ms: number }[]} branches
             * @param {() => (error: any, index: number) => boolean} makeStopIf
             * @param {number} [limit]
             */
            const batch = (branches, makeStopIf, limit) =>
                effectPipe(() =>
                    Parallel(
                        branches.map(({ error, ms }, i) =>
                            Command(
                                () => new Promise((resolve) => setTimeout(resolve, ms, i)),
                                (value) => (error === undefined ? Success(value) : Failure(error)),
                                { name: `cmd${i}` }
                            )
                        ),
                        { limit, settled: true, stopIf: makeStopIf() }
                    )
                );
            const after = (/** @type {number} */ most) => () => {
                let failures = 0;
                return () => ++failures >= most;
            };
            const twiceInARow = () => {
                /** @type {any} */
                let last;
                return (/** @type {any} */ error) => {
                    const again = error === last;
                    last = error;
                    return again;
                };
            };
            const stored = (/** @type {any} */ trace) => JSON.parse(JSON.stringify(trace));
            const decisionOf = (/** @type {any} */ trace) =>
                trace.trace.find((/** @type {any} */ entry) => entry.path === '0p').result;

            it('should replay the stop, asking about the failures the run asked about, in the same order', async function () {
                // The replay asked only about branch 0, so the count was one short and it ended in a TimeParadox.
                const branches = [{ error: 'x', ms: 20 }, { error: 'x', ms: 1 }, { ms: 40 }];
                /** @type {number[][]} */
                const asked = [];
                const counting = () => {
                    /** @type {number[]} */
                    const mine = [];
                    asked.push(mine);
                    return (/** @type {any} */ _error, /** @type {number} */ index) => mine.push(index) >= 2;
                };
                const flow = batch(branches, counting);
                const { result, trace } = await recordEffect(flow('in'));
                assert.deepEqual(decisionOf(trace).asked, [1, 0]);
                const replay = await replayEffect(flow('in'), stored(trace));
                assert.deepEqual(replay.result, result);
                assert.equal(replay.changed, null);
                assert.deepEqual(asked, [
                    [1, 0],
                    [1, 0]
                ]);
            });

            it('should replay a batch that collected every failure in the order the run asked', async function () {
                // By array order the two 'a' failures come together, and the replay would stop where the run did not.
                const branches = [
                    { error: 'a', ms: 1 },
                    { error: 'a', ms: 40 },
                    { error: 'b', ms: 20 }
                ];
                const flow = batch(branches, twiceInARow);
                const { result, trace } = await recordEffect(flow('in'));
                assert.deepEqual(decisionOf(trace).asked, [0, 2, 1]);
                const replay = await replayEffect(flow('in'), stored(trace));
                assert.deepEqual(replay.result, result);
                assert.equal(replay.changed, null);
            });

            it('should raise a TimeParadox when stopIf now stops before the branch that stopped the batch', async function () {
                const branches = [{ error: 'x', ms: 20 }, { error: 'x', ms: 1 }, { ms: 40 }];
                const { trace } = await recordEffect(batch(branches, after(2))('in'));
                const { result } = await replayEffect(batch(branches, after(1))('in'), stored(trace));
                assert.equal(/** @type {any} */ (result).error.name, 'TimeParadox');
                assert.match(
                    /** @type {any} */ (result).error.message,
                    /at path '0p': the recorded run was stopped by branch 0, and this Parallel's stopIf now stops on branch 1's failure, which came first\.$/
                );
            });

            it('should still stop when a batch collected every failure and stopIf now stops', async function () {
                const branches = [
                    { error: 'x', ms: 1 },
                    { error: 'x', ms: 10 }
                ];
                const { trace } = await recordEffect(batch(branches, after(3))('in'));
                const { result } = await replayEffect(batch(branches, after(2))('in'), stored(trace));
                assert.match(
                    /** @type {any} */ (result).error.message,
                    /the recorded run collected every failure, and this Parallel's stopIf now stops on branch 1's\.$/
                );
            });

            it('should ask as before for a trace that does not say what it asked, or says it wrongly', async function () {
                const branches = [{ error: 'x', ms: 20 }, { error: 'x', ms: 1 }, { ms: 40 }];
                const flow = batch(branches, () => (_error, index) => index === 0);
                const { result, trace } = await recordEffect(flow('in'));
                for (const asked of [undefined, 'x', [1], [7, 0], [0, 1], []]) {
                    const old = stored(trace);
                    decisionOf(old).asked = asked;
                    const replay = await replayEffect(flow('in'), old);
                    assert.deepEqual(replay.result, result, `asked: ${JSON.stringify(asked)}`);
                }
            });

            it('should ask last about a failure the recorded run did not have', async function () {
                const before = [{ error: 'x', ms: 1 }, { ms: 1 }];
                const now = [
                    { error: 'x', ms: 1 },
                    { error: 'x', ms: 1 }
                ];
                const { trace } = await recordEffect(batch(before, after(2))('in'));
                const { result } = await replayEffect(batch(now, after(2))('in'), stored(trace));
                assert.match(/** @type {any} */ (result).error.message, /stopIf now stops on branch 1's\.$/);
            });

            it('should ask only about branches that failed, and leave asked out when none did', async function () {
                const failed = [
                    { error: 'x', ms: 1 },
                    { error: 'x', ms: 20 }
                ];
                const now = [{ ms: 1 }, { error: 'x', ms: 20 }];
                /** @type {number[]} */
                const asked = [];
                const last = () => (/** @type {any} */ _error, /** @type {number} */ index) => {
                    asked.push(index);
                    return index === 1;
                };
                const { trace } = await recordEffect(batch(failed, last)('in'));
                asked.length = 0;
                await replayEffect(batch(now, last)('in'), stored(trace));
                assert.deepEqual(asked, [1], 'branch 0 succeeds in the replay, so it has no error to ask about');
                const fine = await recordEffect(batch([{ ms: 1 }], last)('in'));
                assert.equal('asked' in decisionOf(fine.trace), false);
            });

            it('should replay every random batch as it ran', async function () {
                let seed = 7;
                const random = (/** @type {number} */ n) => (seed = (seed * 48271) % 2147483647) % n;
                const batches = Array.from({ length: 60 }, () => ({
                    branches: Array.from({ length: 2 + random(5) }, () => ({
                        error: [undefined, 'a', 'b'][random(3)],
                        ms: random(12)
                    })),
                    makeStopIf: [after(2), after(3), twiceInARow][random(3)],
                    limit: [undefined, 1, 2, 3][random(4)]
                }));
                await Promise.all(
                    batches.map(async ({ branches, makeStopIf, limit }) => {
                        const flow = batch(branches, makeStopIf, limit);
                        const { result, trace } = await recordEffect(flow('in'));
                        const replay = await replayEffect(flow('in'), stored(trace));
                        const shape = JSON.stringify({ branches, limit, decision: decisionOf(trace) });
                        assert.deepEqual(replay.result, result, shape);
                        assert.deepEqual(replay.unreached, [], shape);
                    })
                );
            });
        });

        describe('a settled Parallel whose stopIf changed', function () {
            const failing = (/** @type {string} */ name, /** @type {string} */ code) =>
                Command(
                    () => name,
                    () => Failure({ code }),
                    { name }
                );
            const stopsOn = (/** @type {string[]} */ codes) => (/** @type {any} */ error) => codes.includes(error.code);
            const flow = (/** @type {((error: any) => boolean) | undefined} */ stopIf) =>
                flowOf(() =>
                    Parallel([failing('cmdA', 'not_found'), failing('cmdB', 'auth_expired')], {
                        limit: 1,
                        settled: true,
                        // Either form, so the overloads cannot pick one.
                        stopIf: /** @type {any} */ (stopIf)
                    })
                );

            it('should raise a TimeParadox when stopIf no longer stops on the branch that stopped the batch', async function () {
                // Handed back as recorded, the stop would replay as the run's Failure, and a replay that matched
                // the outcome would hide a flow that now carries on.
                const { trace } = await recordEffect(flow(stopsOn(['auth_expired']))('in'));
                for (const stopIf of [stopsOn([]), undefined]) {
                    const { result } = await replayEffect(flow(stopIf)('in'), trace);
                    assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0p', expected: 1, actual: null });
                    assert.match(
                        /** @type {any} */ (errorOf(result)).message,
                        /Time paradox at path '0p': the recorded run was stopped by branch 1, whose failure this Parallel's stopIf no longer stops on\.$/
                    );
                }
            });

            it('should raise a TimeParadox when stopIf now stops on a failure the run collected', async function () {
                const { trace } = await recordEffect(flow(stopsOn([]))('in'));
                const { result } = await replayEffect(flow(stopsOn(['not_found']))('in'), trace);
                assert.deepEqual(paradox(result), { name: 'TimeParadox', path: '0p', expected: null, actual: 0 });
                assert.match(
                    /** @type {any} */ (errorOf(result)).message,
                    /Time paradox at path '0p': the recorded run collected every failure, and this Parallel's stopIf now stops on branch 0's\.$/
                );
            });

            it('should replay a stop that still holds', async function () {
                const { result, trace } = await recordEffect(flow(stopsOn(['auth_expired']))('in'));
                const replay = await replayEffect(flow(stopsOn(['auth_expired', 'other']))('in'), trace);
                assert.deepEqual(replay.result, result);
                assert.equal(replay.changed, null);
            });
        });

        it('should not judge a decision recorded without settled by it', async function () {
            // A trace recorded before decisions carried settled still replays.
            const { trace } = await recordEffect(flowOf(() => Parallel([step('cmdA'), step('cmdB')]))('in'));
            const older = {
                ...trace,
                trace: trace.trace.map((e) =>
                    e.command === 'Parallel' ? { ...e, result: { cancelled: false, branches: 2 } } : e
                )
            };
            const settled = flowOf(() => Parallel([step('cmdA'), step('cmdB')], { settled: true }));
            const { result } = await replayEffect(settled('in'), older);
            assert.deepEqual(result, Success([Success('cmdA'), Success('cmdB')]));
        });

        it('should not judge a hand-written trace by the shape of paths it does not write as the recorder does', async function () {
            const handWritten = { trace: [{ command: 'cmdA', path: 'first', result: 'a' }] };
            const { result } = await replayEffect(flowOf(() => retried('cmdA'))('in'), handWritten);
            assert.equal(/** @type {any} */ (errorOf(result)).name, 'ReplayError');
            assert.equal(/** @type {any} */ (errorOf(result)).path, '0r0/0');
        });

        it('should still report a step past the end of the recording as missing', async function () {
            // Nothing was recorded at or around path '2', so this is a step production never reached.
            const { trace } = await recordEffect(
                flowOf(
                    () => step('cmdA'),
                    () => retried('cmdB')
                )('in')
            );
            const longer = flowOf(
                () => step('cmdA'),
                () => retried('cmdB'),
                () => retried('cmdC')
            );
            const { result } = await replayEffect(longer('in'), trace);
            assert.equal(/** @type {any} */ (errorOf(result)).name, 'ReplayError');
            assert.equal(/** @type {any} */ (errorOf(result)).path, '2r0/0');
        });

        it('should still replay a Retry attempt production did not need when the replay answers it differently', async function () {
            // A later attempt is the same Retry at the same position, so it is missing, not a change of shape.
            const { trace } = await recordEffect(flowOf(() => retried('cmdB'))('in'));
            const { result } = await replayEffect(flowOf(() => retried('cmdB'))('in'), {
                ...trace,
                trace: [{ command: 'cmdB', path: '0r0/0', threw: true, error: 'down' }]
            });
            assert.equal(/** @type {any} */ (errorOf(result)).name, 'ReplayError');
            assert.equal(/** @type {any} */ (errorOf(result)).path, '0r1/0');
        });
    });

    it('should report recorded steps a shortened flow never reached, which no TimeParadox covers', async function () {
        const a = makeFlow();
        const { trace } = await recordEffect(a.flow({ id: 'x1' }));
        assert.equal(trace.trace.length, 2);

        // The same flow with its last Command removed: no step mismatches, so replay ends in Success
        // with the recorded write never asked for. That silence is the gap `unreached` closes.
        const shortened = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) => (i.id ? Success(i) : Failure('no_id')),
                (/** @type {any} */ i) =>
                    Command(
                        function cmdRead() {
                            return { row: i.id };
                        },
                        (/** @type {any} */ row) => Success({ ...i, ...row })
                    )
            )(input);

        const { result: replayed, unreached } = await replayEffect(shortened(trace.initialInput), trace);
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(
            unreached.map((/** @type {any} */ e) => e.command),
            ['cmdWrite']
        );
        assert.equal(unreached[0].path, '1');
        assert.strictEqual(unreached[0], trace.trace[1], 'the recorded entry itself, not a copy');
    });

    it('should report an empty unreached list when every recorded step was replayed', async function () {
        const a = makeFlow();
        const { trace } = await recordEffect(a.flow({ id: 'x1' }));
        const b = makeFlow();
        const { unreached } = await replayEffect(b.flow(trace.initialInput), trace);
        assert.deepEqual(unreached, []);
    });

    it('should still report unreached steps when replay halts on a TimeParadox', async function () {
        const a = makeFlow();
        const { trace } = await recordEffect(a.flow({ id: 'x1' }));
        const diverged = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) => Success(i),
                (/** @type {any} */ i) =>
                    Command(
                        function cmdAudit() {
                            return i;
                        },
                        (/** @type {any} */ v) => Success(v)
                    )
            )(input);
        const { result: replayed, unreached } = await replayEffect(diverged(trace.initialInput), trace);
        assert.equal(/** @type {any} */ (errorOf(replayed)).name, 'TimeParadox');
        // The paradox fired at the first step, so nothing in the trace was handed out.
        assert.deepEqual(
            unreached.map((/** @type {any} */ e) => e.command),
            ['cmdRead', 'cmdWrite']
        );
    });

    it('should report unreached steps for a legacy trace and for a bare entries array', async function () {
        const a = makeFlow();
        const { trace } = await recordEffect(a.flow({ id: 'legacy' }));
        const legacy = trace.trace.map(({ path, ...rest }) => rest);
        const readOnly = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) => Success(i),
                (/** @type {any} */ i) =>
                    Command(
                        function cmdRead() {
                            return { row: i.id };
                        },
                        (/** @type {any} */ row) => Success(row)
                    )
            )(input);

        const { result: replayed, unreached } = await replayEffect(readOnly(trace.initialInput), legacy);
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(
            unreached.map((/** @type {any} */ e) => e.command),
            ['cmdWrite']
        );
    });

    it('should return no unreached list when a Resolver supplies the outcomes', async function () {
        const a = makeFlow();
        const { trace } = await recordEffect(a.flow({ id: 'x1' }));
        const b = makeFlow();
        const replay = await replayEffect(b.flow(trace.initialInput), (step) => ({
            result: trace.trace[step.index].result
        }));
        assert.equal(replay.result.type, 'Success');
        assert.equal('unreached' in replay, false, 'only a trace knows what it holds');
    });

    it('should refuse to match a Parallel step positionally when the trace carries no paths', async function () {
        const flow = (/** @type {any} */ id) =>
            Parallel(
                [
                    Command(function cmdLeft() {
                        return { id };
                    }),
                    Command(function cmdRight() {
                        return 'r';
                    })
                ],
                (/** @type {any} */ v) => Success(v)
            );
        const { trace } = await recordEffect(flow('u1'));
        const legacy = trace.trace.map(({ path, ...rest }) => rest);

        const { result: replayed } = await replayEffect(flow('u1'), legacy);
        assert.equal(replayed.type, 'Failure');
        const error = /** @type {any} */ (errorOf(replayed));
        assert.equal(error.name, 'ReplayError');
        assert.match(error.message, /Parallel/);
    });

    it('should accept a trace directly, without building a Resolver', async function () {
        const a = makeFlow();
        const { result, trace } = await recordEffect(a.flow({ id: 'direct' }));

        const b = makeFlow();
        const { result: replayed } = await replayEffect(b.flow(trace.initialInput), trace);
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(valueOf(replayed), valueOf(result));
        assert.deepEqual(b.calls, { read: 0, write: 0 });

        // A bare entries array is a valid trace too, without the surrounding TraceLog.
        const c = makeFlow();
        const { result: fromEntries } = await replayEffect(c.flow(trace.initialInput), trace.trace);
        assert.equal(fromEntries.type, 'Success');
        assert.deepEqual(valueOf(fromEntries), valueOf(result));
    });

    it('should reject a malformed trace as a ReplayError, not a TypeError', async function () {
        const { flow } = makeFlow();
        const cases = /** @type {[any, string][]} */ ([
            [undefined, 'undefined'],
            [null, 'null'],
            [42, 'the number 42'],
            [{}, 'an object with no `trace` array'],
            [{ trace: 'nope' }, 'an object with no `trace` array']
        ]);
        const expects =
            "replayEffect expects a Resolver, a trace from recordEffect or a recorder's toTrace, or its array";
        for (const [bad, got] of cases) {
            await assert.rejects(
                () => replayEffect(flow({ id: 'x' }), bad),
                (/** @type {any} */ e) =>
                    e.name === 'ReplayError' && e.message === `${expects} of entries, got ${got}.`,
                `expected a ReplayError for ${JSON.stringify(bad)}`
            );
        }
    });

    it('should stop at a hand-built entry JSON cannot encode with a ReplayError naming it', async function () {
        // A replay copies each outcome the way a trace is stored, so a BigInt, which no recorded trace holds, threw a
        // bare TypeError naming no step.
        const flow = Command(function cmdCount() {
            return 0;
        });
        const { result } = await replayEffect(flow, [{ command: 'cmdCount', path: '0', result: 1n }]);
        const error = /** @type {any} */ (errorOf(result));
        assert.equal(error.name, 'ReplayError');
        assert.match(error.message, /'cmdCount' at path '0' holds a value JSON cannot encode/);
        assert.deepEqual([error.command, error.path], ['cmdCount', '0']);
    });

    it('should detect a trace recorded from a different flow', async function () {
        const flowA = () =>
            Command(
                function cmdAlpha() {
                    return 1;
                },
                (/** @type {any} */ v) => Success(v)
            );
        const flowB = () =>
            Command(
                function cmdBeta() {
                    return 2;
                },
                (/** @type {any} */ v) => Success(v)
            );

        const { trace } = await recordEffect(flowA());
        const { result: replayed } = await replayEffect(flowB(), trace);
        assert.equal(replayed.type, 'Failure');
        assert.equal(/** @type {Error} */ (errorOf(replayed)).name, 'TimeParadox');
        assert.match(
            /** @type {Error} */ (errorOf(replayed)).message,
            /asked for 'cmdBeta', trace recorded 'cmdAlpha'/
        );
    });

    it('should detect a different Command in a trace without paths', async function () {
        const { flow, calls } = makeFlow();
        const legacy = { trace: [{ command: 'cmdSomethingElse', result: { row: 'x' } }] };
        const { result: replayed } = await replayEffect(flow({ id: 'x' }), legacy);
        assert.equal(/** @type {Error} */ (errorOf(replayed)).name, 'TimeParadox');
        assert.deepEqual(calls, { read: 0, write: 0 });
    });

    it('should refuse a trace with two steps at the same path', async function () {
        const { flow } = makeFlow();
        const entry = { command: 'cmdRead', path: '0', result: {} };
        await assert.rejects(
            replayEffect(flow({ id: 'x' }), { trace: [entry, { ...entry }] }),
            (/** @type {any} */ e) => e.name === 'ReplayError' && /duplicate step paths/.test(e.message)
        );
    });

    it('should report an exhausted trace rather than silently succeeding', async function () {
        const { flow } = makeFlow();
        const { result: replayed } = await replayEffect(flow({ id: 'x' }), { trace: [] });
        assert.equal(replayed.type, 'Failure');
        assert.match(/** @type {Error} */ (errorOf(replayed)).message, /Trace exhausted/);
    });

    it('should refuse to run an unrecorded Command by default', async function () {
        const { flow, calls } = makeFlow();
        const { result: replayed } = await replayEffect(flow({ id: 'x' }), () => undefined);
        assert.equal(replayed.type, 'Failure');
        const { message } = /** @type {Error} */ (errorOf(replayed));
        assert.match(message, /refusing to run the real Command/);
        // A Resolver is usually a test's answers, so the message names the step it has no answer for, and does not
        // explain how a recorded run could lack one.
        assert.match(message, /^The Resolver has no answer for 'cmdRead' at path '0'/);
        assert.match(message, /Give the Resolver an answer for this step/);
        assert.match(message, /every step after it that the Resolver has no answer for either/);
        assert.doesNotMatch(message, /production|vetoed/i);
        assert.deepEqual(calls, { read: 0, write: 0 });
    });

    it('should allow a recorded prefix and a live tail when onMissing is execute', async function () {
        const { flow, calls } = makeFlow();
        const recorded = [{ command: 'cmdRead', result: { row: 'FROM_TRACE' } }];
        /** @type {import('../index.js').Resolver} */
        const resolve = (step) => (step.index === 0 ? { result: recorded[0].result } : undefined);

        const { result: replayed } = await replayEffect(flow({ id: 'x' }), resolve, { onMissing: 'execute' });
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(valueOf(replayed), { written: 'FROM_TRACE' });
        assert.deepEqual(calls, { read: 0, write: 1 }, 'only the unrecorded step performed I/O');
    });

    it('should give a trace a recorded prefix and a live tail under onMissing: execute', async function () {
        // The option used to work only with a Resolver: a trace answered a missing step with a
        // ReplayError of its own before onMissing was consulted, so the README's live tail never ran.
        const recorded = makeFlow();
        const { trace } = await recordEffect(recorded.flow({ id: 'FROM_TRACE' }));
        const prefix = { ...trace, trace: trace.trace.slice(0, 1) }; // as recorded before the flow gained its write

        const { flow, calls } = makeFlow();
        const { result: replayed } = await replayEffect(flow({ id: 'FROM_TRACE' }), prefix, { onMissing: 'execute' });
        assert.deepEqual(replayed, Success({ written: 'FROM_TRACE' }));
        assert.deepEqual(calls, { read: 0, write: 1 }, 'only the step the trace does not hold performed I/O');
    });

    it('should refuse a step a trace does not hold by default, and name the option', async function () {
        const recorded = makeFlow();
        const { trace } = await recordEffect(recorded.flow({ id: 'x' }));
        const { flow, calls } = makeFlow();
        const { result: replayed } = await replayEffect(flow({ id: 'x' }), {
            ...trace,
            trace: trace.trace.slice(0, 1)
        });
        const error = /** @type {Error} */ (errorOf(replayed));
        assert.equal(error.name, 'ReplayError');
        assert.match(error.message, /Trace has no step at path '1' for 'cmdWrite'/);
        assert.match(error.message, /onMissing: 'execute'/, 'the message says how to allow it');
        assert.deepEqual(calls, { read: 0, write: 0 });
    });

    it('should warn that a step a trace does not hold may be one production vetoed', async function () {
        // A Command an onBeforeCommand hook vetoed never reaches onStep, so the trace holds nothing for it.
        // The message once said only to pass onMissing: 'execute', which runs the I/O production refused.
        configureEffect({
            onBeforeCommand: () => {
                throw new Error('Rate limit exceeded');
            }
        });
        const recorded = makeFlow();
        const { result, trace } = await recordEffect(recorded.flow({ id: 'x' }));
        configureEffect();
        assert.equal(result.type, 'Failure');
        assert.deepEqual(trace.trace, []);

        const { flow, calls } = makeFlow();
        const { result: replayed } = await replayEffect(flow({ id: 'x' }), trace);
        const error = /** @type {Error} */ (errorOf(replayed));
        assert.match(error.message, /onBeforeCommand hook vetoed/);
        assert.match(error.message, /only where every Command the flow can still reach goes to a test double/);
        assert.doesNotMatch(error.message, /production/i, 'a trace can come from a test run as well');
        assert.deepEqual(calls, { read: 0, write: 0 });
    });

    it("should warn that onMissing: 'execute' runs every later step the trace lacks too", async function () {
        // The message advised 'execute' where the Commands only read, so a replay that met a newly added lookup ran it
        // with 'execute', and the steps after it ran live as well: a receipt was sent and the event marked
        // processed. A step added where the trace recorded another now ends in a TimeParadox; one added past the end
        // of the recording, as here, still runs live, and so does everything after it.
        const calls = { read: 0, check: 0, write: 0 };
        const read = () =>
            Command(function cmdRead() {
                calls.read++;
                return { row: 'x' };
            });
        const check = (/** @type {any} */ row) =>
            Command(
                function cmdCheck() {
                    calls.check++;
                    return true;
                },
                () => Success(row)
            );
        const write = () =>
            Retry(
                Command(function cmdWrite() {
                    calls.write++;
                    return 'written';
                }),
                { delay: 0 }
            );
        const before = effectPipe(read);
        const after = effectPipe(read, check, write);
        const { trace } = await recordEffect(before({ id: 'x' }));
        Object.assign(calls, { read: 0, check: 0, write: 0 });

        const { result } = await replayEffect(after({ id: 'x' }), trace);
        const error = /** @type {Error} */ (errorOf(result));
        assert.match(error.message, /no step at path '1' for 'cmdCheck'/);
        assert.match(error.message, /and every step after it that the trace also lacks/);
        assert.deepEqual(calls, { read: 0, check: 0, write: 0 });

        // What the message warns of: the added lookup runs, and so does the write after it.
        const { result: executed } = await replayEffect(after({ id: 'x' }), trace, { onMissing: 'execute' });
        assert.deepEqual(executed, Success('written'));
        assert.deepEqual(calls, { read: 0, check: 1, write: 1 });
    });

    it('should refuse an option name recording or replay does not read', async function () {
        // A misspelt option ran with its default: `onMising: 'execute'` stopped at the first missing step, and a
        // `verison` passed to timeTravel never warned about a stale trace.
        const { flow, calls } = makeFlow();
        assert.throws(() => recorder(/** @type {any} */ ({ maxEntry: 10 })), {
            name: 'TypeError',
            message: /recorder has no option named 'maxEntry'; its options are redact, maxEntries and stack\./
        });
        await assert.rejects(recordEffect(flow({ id: 'x' }), /** @type {any} */ ({ ctx: {} })), {
            name: 'TypeError',
            message:
                /recordEffect has no option named 'ctx'; its options are context, flowName, version, recordOutcome, redact, maxEntries and stack\./
        });
        assert.deepEqual(calls, { read: 0, write: 0 }, 'refused before the flow runs');

        const { trace } = await recordEffect(flow({ id: 'x' }));
        await assert.rejects(replayEffect(flow({ id: 'x' }), trace, /** @type {any} */ ({ onMising: 'execute' })), {
            name: 'TypeError',
            message:
                /replayEffect has no option named 'onMising'; its options are context, fastRetry, hooks, onMissing, onResolved and redact\./
        });
        const log = () => {};
        await assert.rejects(timeTravel(flow, trace, /** @type {any} */ ({ log, verison: 'b2' })), {
            name: 'TypeError',
            message: /timeTravel has no option named 'verison'; its options are log, context, version and redact\./
        });
    });

    it('should refuse an option value recording or replay cannot use', async function () {
        // A name was checked and its value was not: `maxEntries: null` recorded nothing, `stack: 'no'` recorded
        // stacks, `fastRetry: 'false'` waited no time, and `hooks: 'false'` was refused as `callConfig.inherit`, a
        // name the caller never wrote.
        const { flow, calls } = makeFlow();
        for (const [options, refusal] of /** @type {const} */ ([
            [{ maxEntries: null }, `'maxEntries' must be a positive integer or Infinity, received null.`],
            [{ maxEntries: 0 }, `'maxEntries' must be a positive integer or Infinity, received the number 0.`],
            [{ maxEntries: '500' }, `'maxEntries' must be a positive integer or Infinity, received the string "500".`],
            [{ stack: 'no' }, `'stack' must be true or false, received the string "no".`],
            [{ redact: 'email' }, `'redact' must be a function, received the string "email".`]
        ])) {
            // Each names the function the caller called.
            assert.throws(() => recorder(/** @type {any} */ (options)), {
                name: 'TypeError',
                message: `recorder ${refusal}`
            });
            await assert.rejects(recordEffect(flow({ id: 'x' }), /** @type {any} */ (options)), {
                name: 'TypeError',
                message: `recordEffect ${refusal}`
            });
        }
        assert.doesNotThrow(() => recorder({ maxEntries: Infinity, stack: undefined }));
        assert.deepEqual(calls, { read: 0, write: 0 }, 'refused before the flow runs');

        const { trace } = await recordEffect(flow({ id: 'x' }));
        Object.assign(calls, { read: 0, write: 0 });
        for (const [options, message] of /** @type {const} */ ([
            [{ hooks: 'false' }, /replayEffect 'hooks' must be true or false, received the string "false"/],
            [{ fastRetry: 0 }, /replayEffect 'fastRetry' must be true or false/],
            [
                { onMissing: 'Execute' },
                /replayEffect 'onMissing' must be 'throw' or 'execute', received the string "Execute"/
            ],
            [{ onResolved: true }, /replayEffect 'onResolved' must be a function/]
        ])) {
            await assert.rejects(replayEffect(flow({ id: 'x' }), trace, /** @type {any} */ (options)), {
                name: 'TypeError',
                message
            });
        }
        await assert.rejects(timeTravel(flow, trace, /** @type {any} */ ({ log: 'console' })), {
            name: 'TypeError',
            message: /timeTravel 'log' must be a function/
        });
        assert.deepEqual(calls, { read: 0, write: 0 });
    });

    it('should refuse an options argument that is not an object, and take null as none', async function () {
        // Only the options inside were checked, so `recorder(42)` ran with every default, and `null` threw a bare
        // TypeError reading the first option.
        const { flow, calls } = makeFlow();
        const { trace } = await recordEffect(flow({ id: 'x' }));
        Object.assign(calls, { read: 0, write: 0 });
        assert.throws(() => recorder(/** @type {any} */ (42)), {
            name: 'TypeError',
            message: "recorder's options must be an object, got the number 42."
        });
        for (const options of [42, 'stack', [], true]) {
            const given = /** @type {any} */ (options);
            assert.throws(() => recorder(given), {
                name: 'TypeError',
                message: /^recorder's options must be an object/
            });
            await assert.rejects(recordEffect(flow({ id: 'x' }), given), {
                name: 'TypeError',
                message: /^recordEffect's options must be an object/
            });
            await assert.rejects(replayEffect(flow({ id: 'x' }), trace, given), {
                name: 'TypeError',
                message: /^replayEffect's options must be an object/
            });
            await assert.rejects(timeTravel(flow, trace, given), {
                name: 'TypeError',
                message: /^timeTravel's options must be an object/
            });
        }
        assert.deepEqual(calls, { read: 0, write: 0 }, 'refused before any flow runs');

        // `null` is no options, as it is for Retry and Parallel.
        const none = /** @type {any} */ (null);
        assert.doesNotThrow(() => recorder(none));
        assert.equal((await recordEffect(flow({ id: 'x' }), none)).result.type, 'Success');
        assert.equal((await replayEffect(flow({ id: 'x' }), trace, none)).result.type, 'Success');
        const consoleLog = console.log;
        console.log = () => {};
        try {
            assert.equal((await timeTravel(flow, trace, none)).result.type, 'Success');
        } finally {
            console.log = consoleLog;
        }
    });

    it('should reject a trace a replay cannot read with a ReplayError that names what is wrong', async function () {
        // replayEffect checked only for a `trace` array, and nothing checked its entries: a null entry threw a bare
        // TypeError reading its path, and 42 replayed as a TimeParadox saying the trace recorded undefined.
        const { flow, calls } = makeFlow();
        const { trace } = await recordEffect(flow({ id: 'x' }));
        Object.assign(calls, { read: 0, write: 0 });
        /** @param {() => Promise<unknown>} replay @param {RegExp} named */
        const refused = (replay, named) =>
            assert.rejects(replay(), (/** @type {any} */ e) =>
                e.name === 'ReplayError' && named.test(e.message) ? true : assert.fail(`${e.name}: ${e.message}`)
            );
        const cases = /** @type {[any, string][]} */ ([
            [null, 'is null'],
            [42, 'is the number 42'],
            [{ path: '1', result: { written: 'x' } }, 'has no string command']
        ]);
        for (const [entry, what] of cases) {
            const broken = { ...trace, trace: [trace.trace[0], entry] };
            const named = new RegExp(`trace entry 1 ${what}; an entry is an object with a string command\\.$`);
            await refused(() => replayEffect(flow({ id: 'x' }), broken), new RegExp(`^replayEffect's ${named.source}`));
            await refused(
                () => replayEffect(flow({ id: 'x' }), broken.trace),
                new RegExp(`^replayEffect's ${named.source}`)
            );
            await refused(
                () => timeTravel(flow, broken, { log: () => {} }),
                new RegExp(`^timeTravel's ${named.source}`)
            );
        }
        const expects =
            /^replayEffect expects a Resolver, a trace from recordEffect or a recorder's toTrace, or its array/;
        await refused(() => replayEffect(flow({ id: 'x' }), /** @type {any} */ (42)), expects);
        await refused(() => replayEffect(flow({ id: 'x' }), /** @type {any} */ ({})), expects);
        assert.deepEqual(calls, { read: 0, write: 0 }, 'refused before anything replays');
    });

    it('should refuse what is not a flow in recordEffect, and a flow that is not a function in timeTravel', async function () {
        // Each called what it was given, so a number failed with "flowFn is not a function", naming a parameter the
        // caller never wrote.
        const { flow, calls } = makeFlow();
        const { trace } = await recordEffect(flow({ id: 'x' }));
        await assert.rejects(recordEffect(/** @type {any} */ (42)), {
            name: 'EffectTypeError',
            message: /^The flow returned the number 42\./
        });
        // A call written as before 0.20.0, with the flow function and its input, is named as that rather than as an
        // option the input does not have.
        await assert.rejects(recordEffect(/** @type {any} */ (flow), /** @type {any} */ ({ id: 'x' })), {
            name: 'EffectTypeError',
            message: /without being called with its input/
        });
        assert.deepEqual(calls, { read: 1, write: 1 }, 'only the first recording ran');
        // The likely mistake: the flow called with its input, where timeTravel calls it with the recorded one.
        await assert.rejects(timeTravel(/** @type {any} */ (flow({ id: 'x' })), trace, { log: () => {} }), {
            name: 'TypeError',
            message:
                "timeTravel expects the function that builds the flow from its input, got an Effect of type 'Command'."
        });
    });

    it('should give a trace without paths a live tail under onMissing: execute', async function () {
        const { flow, calls } = makeFlow();
        const legacy = { trace: [{ command: 'cmdRead', result: { row: 'FROM_TRACE' } }] };
        const { result: replayed } = await replayEffect(flow({ id: 'x' }), legacy, { onMissing: 'execute' });
        assert.deepEqual(replayed, Success({ written: 'FROM_TRACE' }));
        assert.deepEqual(calls, { read: 0, write: 1 });
    });

    it('should still raise a TimeParadox under onMissing: execute', async function () {
        // Only a missing step may run live. A step recorded under another name is a divergence.
        const { flow, calls } = makeFlow();
        const diverged = { trace: [{ command: 'cmdSomethingElse', path: '0', result: {} }] };
        const { result: replayed } = await replayEffect(flow({ id: 'x' }), diverged, { onMissing: 'execute' });
        assert.equal(/** @type {Error} */ (errorOf(replayed)).name, 'TimeParadox');
        assert.deepEqual(calls, { read: 0, write: 0 });
    });

    it('should refuse onMissing: execute on a trace maxEntries cut short, before any I/O', async function () {
        // The steps a capped trace lacks are steps production ran, so running them live repeats production's
        // I/O. The README and this message once advised exactly that for such a trace, and a billing batch
        // replayed that way charged and invoiced subscriptions production had already billed.
        const recorded = makeFlow();
        const { trace } = await recordEffect(recorded.flow({ id: 'x' }), { maxEntries: 1 });
        assert.equal(trace.dropped, 1);
        const { flow, calls } = makeFlow();
        for (const stored of [trace, JSON.parse(JSON.stringify(trace))]) {
            await assert.rejects(
                replayEffect(flow({ id: 'x' }), stored, { onMissing: 'execute' }),
                (/** @type {any} */ e) => {
                    assert.equal(e.name, 'ReplayError');
                    assert.match(e.message, /dropped 1 entries under maxEntries/);
                    assert.match(e.message, /would run it again/);
                    assert.doesNotMatch(e.message, /production/i);
                    assert.match(
                        e.message,
                        /stop at the first missing step, or record the flow with a higher maxEntries/
                    );
                    return true;
                }
            );
        }
        assert.deepEqual(calls, { read: 0, write: 0 }, 'nothing ran, not even the recorded prefix');
    });

    it('should say a capped trace may lack steps production ran, and not offer onMissing: execute', async function () {
        const recorded = makeFlow();
        const { trace } = await recordEffect(recorded.flow({ id: 'x' }), { maxEntries: 1 });
        const { flow, calls } = makeFlow();
        const { result: replayed, unreached } = await replayEffect(flow({ id: 'x' }), trace);
        const error = /** @type {Error} */ (errorOf(replayed));
        assert.equal(error.name, 'ReplayError');
        assert.match(error.message, /Trace has no step at path '1' for 'cmdWrite'/);
        assert.match(error.message, /the recorded run may have reached this step/);
        assert.doesNotMatch(error.message, /production/i);
        assert.match(error.message, /record the flow with a higher maxEntries to replay past it/);
        assert.doesNotMatch(error.message, /onMissing/);
        assert.deepEqual(unreached, [], 'the recorded prefix replayed');
        assert.deepEqual(calls, { read: 0, write: 0 });
    });

    it('should narrate a replay and flag a flow that diverged', async function () {
        /** @type {string[]} */
        const lines = [];
        const traceLog = {
            flowName: 'checkout',
            version: 'deadbee',
            initialInput: { id: 1 },
            trace: [
                { command: 'cmdRead', result: { row: 1 } },
                { command: 'cmdWrite', result: { written: 1 } }
            ]
        };
        // This flow stops after one Command, so the second recorded step is unreachable.
        const shortFlow = (/** @type {any} */ input) =>
            effectPipe(() =>
                Command(
                    function cmdRead() {
                        return { row: 1 };
                    },
                    () => Success('stopped early')
                )
            )(input);

        const { result } = await timeTravel(shortFlow, traceLog, { log: (l) => lines.push(l), version: 'cafe123' });
        assert.equal(result.type, 'Success');
        const out = lines.join('\n');
        assert.match(out, /trace was recorded at deadbee, replaying against cafe123/);
        assert.match(out, /^Replaying 'checkout': 2 recorded steps$/m);
        assert.match(out, /^└─ cmdRead returned \{"row":1\}$/m);
        assert.doesNotMatch(out, / in \d/, 'a hand-written trace has no timings to narrate');
        assert.match(out, /1 recorded step was never reached: cmdWrite\. The flow diverged/);
    });

    it("should name an unreached step's path when the trace carries paths", async function () {
        const read = () =>
            Command(function cmdRead() {
                return { row: 1 };
            });
        const write = () =>
            Command(function cmdWrite() {
                return { written: 1 };
            });
        const { trace } = await recordEffect(effectPipe(read, write)({ id: 1 }));
        /** @type {string[]} */
        const lines = [];
        await timeTravel((/** @type {any} */ input) => effectPipe(read)(input), trace, { log: (l) => lines.push(l) });
        assert.match(lines.join('\n'), /1 recorded step was never reached: cmdWrite \(path '1'\)\. The flow diverged/);
    });

    it('should not warn about unreached steps when a TimeParadox already named the divergence', async function () {
        const a = makeFlow();
        const { trace } = await recordEffect(a.flow({ id: 'x1' }));
        const diverged = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) => Success(i),
                (/** @type {any} */ i) =>
                    Command(
                        function cmdAudit() {
                            return i;
                        },
                        (/** @type {any} */ v) => Success(v)
                    )
            )(input);
        /** @type {string[]} */
        const lines = [];
        const { result } = await timeTravel(diverged, trace, { log: (l) => lines.push(l) });
        assert.equal(/** @type {any} */ (errorOf(result)).name, 'TimeParadox');
        const out = lines.join('\n');
        assert.match(out, /Time paradox at path '0'/);
        assert.doesNotMatch(out, /never reached/, 'the paradox is the news; the steps behind it are not');
    });

    it("should warn about unreached steps when the flow's own error only shares a replay error's name", async function () {
        const read = () =>
            Command(function cmdRead() {
                return { row: 1 };
            });
        const write = () =>
            Command(function cmdWrite() {
                return { written: 1 };
            });
        const { trace } = await recordEffect(effectPipe(read, write)({ id: 1 }));
        // A domain error that happens to be named like a replay fault, returned where the write used to be.
        const refuse = () => Failure(Object.assign(new Error('Refused.'), { name: 'ReplayError' }));
        /** @type {string[]} */
        const lines = [];
        const { result } = await timeTravel((/** @type {any} */ input) => effectPipe(read, refuse)(input), trace, {
            log: (l) => lines.push(l)
        });
        assert.equal(/** @type {any} */ (errorOf(result)).name, 'ReplayError');
        assert.match(lines.join('\n'), /1 recorded step was never reached: cmdWrite/);
    });

    it('should warn in timeTravel only when the trace was recorded at a different version', async function () {
        const { flow } = makeFlow();
        const { trace } = await recordEffect(flow({ id: 'v' }), { version: 'build-1' });
        const cases = /** @type {{ version?: string, warned: boolean }[]} */ ([
            { version: 'build-2', warned: true },
            { version: 'build-1', warned: false },
            { warned: false }
        ]);
        for (const { version, warned } of cases) {
            /** @type {string[]} */
            const lines = [];
            await timeTravel(flow, trace, { version, log: (/** @type {string} */ line) => void lines.push(line) });
            const saw = lines.some((l) => /^Warning: trace was recorded at/.test(l));
            assert.equal(saw, warned, `replaying against ${version}`);
        }
    });

    it('should warn in timeTravel when the trace holds no initial input', async function () {
        // timeTravel rebuilds the flow from the recorded input, and a hook-based recorder finds one only on a
        // flow built with effectPipe, so a bare Command's trace is rebuilt from undefined.
        const bare = () =>
            Command(function cmdRead() {
                return 1;
            });
        /** @type {string[]} */
        const lines = [];
        const log = (/** @type {string} */ line) => void lines.push(line);
        await timeTravel(bare, (await recordEffect(bare())).trace, { log });
        assert.ok(
            lines.some((l) =>
                l.endsWith('If the flow takes an input, build its outermost flow with effectPipe or effectGen.')
            ),
            lines.join('\n')
        );

        lines.length = 0;
        const { flow } = makeFlow();
        await timeTravel(flow, (await recordEffect(flow({ id: 'in' }))).trace, { log });
        assert.ok(!lines.some((l) => /no initial input/.test(l)));

        // A trace that holds its input needs no warning, whoever built the flow that replays it.
        lines.length = 0;
        const piped = effectPipe((/** @type {number} */ n) => bare());
        await timeTravel(bare, (await recordEffect(piped(5))).trace, { log });
        assert.ok(!lines.some((l) => /no initial input/.test(l)), lines.join('\n'));
    });

    it('should not warn in timeTravel about a missing input for a flow effectPipe or effectGen built from undefined', async function () {
        // The warning fired for a flow that takes no input, such as a nightly job, which the README builds this
        // way; a root either builds from undefined shows the recorded input was undefined.
        const cmdCount = () => 3;
        const flows = [
            effectPipe((/** @type {void} */ _input) => Command(cmdCount)),
            effectGen(function* () {
                return yield* step(Command(cmdCount));
            })
        ];
        for (const flow of flows) {
            /** @type {string[]} */
            const lines = [];
            const { result } = await timeTravel(flow, (await recordEffect(flow(undefined))).trace, {
                log: (/** @type {string} */ line) => void lines.push(line)
            });
            assert.deepEqual(result, Success(3));
            assert.ok(!lines.some((l) => /no initial input/.test(l)), lines.join('\n'));
        }
    });

    it('should warn in timeTravel before a flow that cannot be built from undefined throws', async function () {
        // The flow is built before the warnings are given, to see who built it, so its throw is held until after them.
        const needsInput = (/** @type {any} */ input) => Success(input.id);
        /** @type {string[]} */
        const lines = [];
        const trace = { trace: [], initialInput: undefined };
        await assert.rejects(
            timeTravel(needsInput, trace, { log: (/** @type {string} */ line) => void lines.push(line) }),
            TypeError
        );
        assert.ok(
            lines.some((l) => /^Warning: the trace holds no initial input/.test(l)),
            lines.join('\n')
        );
    });

    it('should reject a trace timeTravel cannot read with a ReplayError, as replayEffect does', async function () {
        // timeTravel read the trace's own fields before replayEffect checked its shape, so a malformed trace failed
        // with a bare TypeError from inside timeTravel.
        const { flow } = makeFlow();
        const cases = /** @type {[any, RegExp][]} */ ([
            [{}, /got an object with no `trace` array\.$/],
            [[], /got an array of entries, which holds no initialInput.*replay the entries with replayEffect\.$/],
            [null, /got null\.$/]
        ]);
        for (const [traceLog, named] of cases) {
            await assert.rejects(timeTravel(flow, traceLog, { log: () => {} }), (/** @type {any} */ e) =>
                e.name === 'ReplayError' && /^timeTravel expects a trace from recordEffect/.test(e.message)
                    ? named.test(e.message) || assert.fail(e.message)
                    : assert.fail(`${e.name}: ${e.message}`)
            );
        }
    });

    it('should record and replay a run whose context is null, as runEffect runs one', async function () {
        // recordEffect read the context's flowName, which then named the run, and threw a bare TypeError on null, which runEffect accepts; and a
        // replay defaulted a recorded null to {}, so Ask got a context production never had.
        const flow = () =>
            Ask((/** @type {any} */ ctx) =>
                Command(
                    function cmdLoad() {
                        return 1;
                    },
                    () => Success(ctx)
                )
            );
        const { result, trace } = await recordEffect(flow(), { context: null });
        assert.deepEqual(result, Success(null));
        assert.equal(trace.context, null);
        assert.deepEqual((await replayEffect(flow(), trace)).result, Success(null));
    });

    it("should keep the run's name out of its context, and name a replay run under hooks as production did", async function () {
        // The name was read off the context, so every trace stored it twice and Ask saw it; a replay under hooks
        // named its run from the recorded context.
        const flow = () =>
            Ask((/** @type {any} */ ctx) =>
                Command(
                    function cmdLoad() {
                        return 1;
                    },
                    () => Success(ctx)
                )
            );
        const { result, trace } = await recordEffect(flow(), { context: { tenant: 'acme' }, flowName: 'nightly' });
        assert.deepEqual(result, Success({ tenant: 'acme' }));
        assert.equal(trace.flowName, 'nightly');
        assert.deepEqual(trace.context, { tenant: 'acme' });

        /** @type {string[]} */
        const named = [];
        configureEffect({
            onRun: async (op, run) => {
                named.push(run.flowName);
                return await op();
            }
        });
        await replayEffect(flow(), trace, { hooks: true });
        await replayEffect(flow(), { ...trace, flowName: undefined }, { hooks: true });
        assert.deepEqual(named, ['nightly', '']);
        await assert.rejects(
            recordEffect(flow(), /** @type {any} */ ({ flowName: 3 })),
            /^TypeError: recordEffect 'flowName' must be a string, received the number 3\.$/
        );
    });

    it('should give Ask the recorded context in timeTravel, or the one it is handed', async function () {
        const flow = (/** @type {any} */ input) =>
            Ask((/** @type {any} */ ctx) =>
                Command(
                    function cmdLoad() {
                        return { id: input.id };
                    },
                    (/** @type {any} */ row) => Success({ ...row, tenant: ctx.tenant })
                )
            );
        const { trace } = await recordEffect(flow({ id: 1 }), { context: { tenant: 'acme' } });
        const quiet = { log: () => {} };
        assert.deepEqual((await timeTravel(flow, trace, quiet)).result, Success({ id: 1, tenant: 'acme' }));
        assert.deepEqual(
            (await timeTravel(flow, trace, { ...quiet, context: { tenant: 'globex' } })).result,
            Success({ id: 1, tenant: 'globex' })
        );
    });

    it('should narrate a Parallel flow', async function () {
        const flow = (/** @type {any} */ id) =>
            Parallel(
                [
                    Command(
                        function cmdSlow() {
                            return new Promise((r) => setTimeout(() => r({ id }), 20));
                        },
                        (/** @type {any} */ v) => Success(v)
                    ),
                    Command(
                        function cmdFast() {
                            return Promise.resolve('fast');
                        },
                        (/** @type {any} */ v) => Success(v)
                    )
                ],
                ([slow, fast]) => Success({ slow, fast })
            );

        const { trace } = await recordEffect(flow('u1'));
        /** @type {string[]} */
        const lines = [];
        const { result } = await timeTravel(flow, trace, { log: (l) => lines.push(l) });

        assert.equal(result.type, 'Success');
        const out = lines.join('\n');
        assert.match(out, /cmdSlow returned/);
        assert.match(out, /cmdFast returned/);
        assert.doesNotMatch(out, /never reached/, 'both recorded steps were consumed');
    });

    it('should replay Ask with the context the trace recorded when none is passed', async function () {
        // The README's replays pass only the flow and the trace. The replay used an empty context, so an Ask gate
        // went the other way and a run that succeeded replayed as a Failure, with no paradox to flag it.
        const approve = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) =>
                    Ask((/** @type {any} */ ctx) => (ctx.role === 'admin' ? Success(i) : Failure('forbidden'))),
                (/** @type {any} */ i) =>
                    Command(function cmdApprove() {
                        return { approved: i.invoiceId };
                    })
            )(input);
        const { result, trace } = await recordEffect(approve({ invoiceId: 'inv_1' }), { context: { role: 'admin' } });
        const stored = JSON.parse(JSON.stringify(trace));

        const { result: replayed, unreached } = await replayEffect(approve(stored.initialInput), stored);
        assert.deepEqual(replayed, result);
        assert.deepEqual(unreached, []);

        const { result: asViewer } = await replayEffect(approve(stored.initialInput), stored, {
            context: { role: 'viewer' }
        });
        assert.deepEqual(asViewer, Failure('forbidden'), 'a context passed in still wins');
    });

    it('should reject a replay whose onResolved throws, without asking for the step again', async function () {
        // A throw from the observer happened before the replayed result was handed back, so it counted as the
        // Command failing: the Retry asked for an attempt production never made, and the replay came back as a
        // retry exhaustion instead of the observer's error.
        const flow = () =>
            Retry(
                Command(function cmdFindOrder() {
                    return { total: 100 };
                }),
                { retries: 2, delay: 0 }
            );
        const { trace } = await recordEffect(flow());
        /** @type {(string | undefined)[]} */
        const asked = [];
        await assert.rejects(
            replayEffect(flow(), trace, {
                onResolved: (step) => {
                    asked.push(step.path);
                    throw new Error('logger down');
                }
            }),
            /logger down/
        );
        assert.deepEqual(asked, ['0r0/0'], 'the recorded step was replayed once');
    });

    it('should reject a replay whose Resolver throws, without retrying the step or running its fallback', async function () {
        // A throw from a Resolver counted as the Command failing, so the Retry asked again for attempts production
        // never made, ran the fallback, and the replay reported a Success production never had.
        let fallbacks = 0;
        const flow = () =>
            Retry(
                Command(function cmdFindOrder() {
                    return { total: 100 };
                }),
                {
                    retries: 2,
                    delay: 0,
                    onExhausted: () => {
                        fallbacks++;
                        return Success({ total: 0 });
                    }
                }
            );
        /** @type {string[]} */
        const asked = [];
        const resolve = (/** @type {any} */ step) => {
            asked.push(step.path);
            throw new Error('lookup bug');
        };
        await assert.rejects(replayEffect(flow(), resolve), /lookup bug/);
        assert.deepEqual(asked, ['0r0/0'], 'the step was asked for once');
        assert.equal(fallbacks, 0);
        // The same holds for a Parallel's step, which always rejected.
        await assert.rejects(replayEffect(Parallel([Success(1)]), resolve), /lookup bug/);
    });

    it('should reject a replay whose Resolver answers with anything but an outcome or undefined', async function () {
        // `null` made the interpreter throw a TypeError that counted as the Command failing, so a Retry asked again
        // and fell back; `{}` replayed as a Command that returned undefined. Only undefined means not recorded.
        const flow = () =>
            Retry(
                Command(function cmdFindOrder() {
                    return { total: 100 };
                }),
                { retries: 2, delay: 0, onExhausted: () => Success({ total: 0 }) }
            );
        for (const answer of [null, {}, [], 'not recorded', 0]) {
            let asked = 0;
            const resolve = () => {
                asked++;
                return /** @type {any} */ (answer);
            };
            await assert.rejects(replayEffect(flow(), resolve), (/** @type {any} */ e) => {
                assert.equal(e.name, 'TypeError');
                assert.match(e.message, /A Resolver answers with \{ result \}, \{ error \}, or undefined/);
                assert.match(e.message, /'cmdFindOrder' at path '0r0\/0'/);
                return true;
            });
            assert.equal(asked, 1, `asked once when it answered ${JSON.stringify(answer)}`);
        }
        // A Parallel's step is held to the same rule, and an outcome that holds no decision still replays by timing.
        await assert.rejects(
            replayEffect(Parallel([Success(1)]), () => /** @type {any} */ (null)),
            /'Parallel' at path '0p'/
        );
        const { result } = await replayEffect(Parallel([Success(1)]), () => ({ result: 'no decision' }));
        assert.deepEqual(result, Success([1]));
    });

    it('should not execute any Command across every primitive during replay', async function () {
        let invocations = 0;
        const trap = (/** @type {string} */ name, /** @type {any} */ value) => {
            const thunk = () => {
                invocations++;
                return value;
            };
            Object.defineProperty(thunk, 'name', { value: name });
            return Command(thunk, (/** @type {any} */ v) => Success(v));
        };

        const flow = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) => Success(i),
                (/** @type {any} */ i) =>
                    Ask((/** @type {any} */ ctx) =>
                        Parallel(
                            [trap('cmdLoadUser', { tenant: ctx.tenant }), Retry(trap('cmdLoadQuota', { quota: 10 }))],
                            ([user, quota]) => Success({ ...i, user, quota })
                        )
                    ),
                (/** @type {any} */ acc) => trap('cmdWriteAudit', { audited: acc.user.tenant })
            )(input);

        const { result, trace } = await recordEffect(flow({ id: 1 }), { context: { tenant: 'acme' } });
        assert.equal(result.type, 'Success');
        assert.equal(invocations, 3);

        invocations = 0;
        const { result: replayed } = await replayEffect(flow({ id: 1 }), trace, { context: trace.context });
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(valueOf(replayed), valueOf(result));
        assert.equal(invocations, 0, 'no Command thunk was applied');
    });
});

describe('Whether a replay ends as the run did', function () {
    beforeEach(() => configureEffect());

    /** Orders placed in slots by a rule, with each decision returned, as `recordOutcome` needs to check them. */
    const placeOrders = (/** @type {(slots: number[]) => number[]} */ choose) =>
        effectPipe((/** @type {string} */ day) =>
            Command(
                function cmdLoadSlots() {
                    return { day, slots: [13, 15, 17] };
                },
                (/** @type {any} */ loaded) =>
                    Success({ day, placements: [{ order: 'o-1', slot: choose(loaded.slots)[0] }], 'by-zone': { n: 1 } })
            )
        );
    const earliest = (/** @type {number[]} */ slots) => slots;
    const latest = (/** @type {number[]} */ slots) => [...slots].reverse();

    it('should say null when the replay ends as recorded, from memory and from JSON', async function () {
        const { trace } = await recordEffect(placeOrders(earliest)('mon'));
        for (const stored of [trace, JSON.parse(JSON.stringify(trace))]) {
            const replay = await replayEffect(placeOrders(earliest)(stored.initialInput), stored);
            assert.equal(replay.changed, null);
            assert.deepEqual(replay.unreached, []);
        }
    });

    it('should name where a decision changed with the same steps, and the value each side holds there', async function () {
        const { trace } = await recordEffect(placeOrders(earliest)('mon'));
        const replay = await replayEffect(placeOrders(latest)(/** @type {string} */ (trace.initialInput)), trace);
        assert.deepEqual(replay.unreached, [], 'the steps alone cannot tell');
        assert.deepEqual(replay.changed, { path: '$.value.placements[0].slot', recorded: 13, replayed: 17 });
    });

    it('should write a key that is not an identifier in brackets, and a missing one as undefined', async function () {
        const trace = {
            initialInput: 'mon',
            outcome: {
                type: 'Success',
                value: { day: 'mon', placements: [{ order: 'o-1', slot: 13 }], 'by-zone': { n: 2 } }
            },
            trace: [{ command: 'cmdLoadSlots', path: '0', result: { day: 'mon', slots: [13, 15, 17] } }]
        };
        const replay = await replayEffect(placeOrders(earliest)('mon'), trace);
        assert.deepEqual(replay.changed, { path: '$.value["by-zone"].n', recorded: 2, replayed: 1 });
        const twoPlaced = { type: 'Success', value: { day: 'mon', placements: [{ order: 'o-1', slot: 13 }, {}] } };
        const longer = await replayEffect(placeOrders(earliest)('mon'), { ...trace, outcome: twoPlaced });
        assert.deepEqual(longer.changed, { path: '$.value.placements[1]', recorded: {}, replayed: undefined });
        const shorter = { ...trace, outcome: { type: 'Success', value: { day: 'mon' } } };
        const extra = await replayEffect(placeOrders(earliest)('mon'), shorter);
        assert.equal(extra.changed?.path, '$.value.placements');
        assert.equal(extra.changed?.recorded, undefined);
    });

    it('should leave changed out for a trace that recorded no outcome, its bare entries and a Resolver', async function () {
        const { trace } = await recordEffect(placeOrders(earliest)('mon'), { recordOutcome: false });
        assert.equal('changed' in (await replayEffect(placeOrders(earliest)('mon'), trace)), false);
        const recorded = await recordEffect(placeOrders(earliest)('mon'));
        assert.equal('changed' in (await replayEffect(placeOrders(earliest)('mon'), recorded.trace.trace)), false);
        const fromResolver = await replayEffect(placeOrders(earliest)('mon'), () => ({ result: { slots: [1] } }));
        assert.equal('changed' in fromResolver, false);
    });

    it("should compare a Failure's error as recorded, with no stack, and tell a Success from a Failure", async function () {
        const charge = effectPipe(() =>
            Command(function cmdCharge() {
                throw Object.assign(new Error('card declined'), { code: 'declined' });
            })
        );
        const { trace } = await recordEffect(charge(1), { stack: true });
        assert.equal((await replayEffect(charge(1), trace)).changed, null, 'a replay has no stack to compare');

        const lookup = (/** @type {string} */ missing) =>
            effectPipe(() =>
                Command(
                    function cmdFind() {
                        return null;
                    },
                    () => Failure(missing)
                )
            );
        const refused = await recordEffect(lookup('no_user')(1));
        const reworded = await replayEffect(lookup('missing_user')(1), refused.trace);
        assert.deepEqual(reworded.changed, { path: '$.error', recorded: 'no_user', replayed: 'missing_user' });

        const asSuccess = { ...trace, outcome: { type: 'Success', value: 'charged' } };
        const replay = await replayEffect(charge(1), asSuccess);
        assert.equal(replay.changed?.path, '$.type');
        assert.deepEqual([replay.changed?.recorded, replay.changed?.replayed], ['Success', 'Failure']);
    });

    it("should mask the replay's outcome with the redact it is given, for a value the flow computed", async function () {
        const greet = effectPipe((/** @type {string} */ name) =>
            Command(
                function cmdLoadVisits() {
                    return 3;
                },
                (/** @type {number} */ visits) => Success({ greeting: `Hello ${name}`, visits })
            )
        );
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
            name === 'outcome' ? { ...value, greeting: '[redacted]' } : value;
        const { trace } = await recordEffect(greet('Ada'), { redact });
        const unmasked = await replayEffect(greet('Ada'), trace);
        assert.deepEqual(unmasked.changed, { path: '$.value.greeting', recorded: '[redacted]', replayed: 'Hello Ada' });
        assert.equal((await replayEffect(greet('Ada'), trace, { redact })).changed, null);
        await assert.rejects(
            replayEffect(greet('Ada'), trace, {
                redact: () => {
                    throw new Error('redact bug');
                }
            }),
            { message: 'redact bug' }
        );
    });

    it("should hand a replay's redact its outcome as the recorder did, a result or an error named 'outcome'", async function () {
        /** @type {string[][]} */
        const calls = [];
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
            if (name === 'outcome') calls.push([name, kind]);
            return value;
        };
        const ok = effectPipe(() =>
            Command(function cmdRead() {
                return 1;
            })
        );
        const fails = effectPipe(() =>
            Command(
                function cmdRead() {
                    return 1;
                },
                () => Failure('no')
            )
        );
        for (const flow of [ok, fails]) {
            const { trace } = await recordEffect(flow(1), { redact });
            await replayEffect(flow(1), trace, { redact });
        }
        assert.deepEqual(calls, [
            ['outcome', 'result'],
            ['outcome', 'result'],
            ['outcome', 'error'],
            ['outcome', 'error']
        ]);
    });

    it('should say an outcome the replay cannot copy differs at the root', async function () {
        const counted = (/** @type {any} */ total) =>
            effectPipe(() =>
                Command(
                    function cmdCount() {
                        return 1;
                    },
                    () => Success(total)
                )
            );
        const { trace } = await recordEffect(counted(10)(1));
        const replay = await replayEffect(counted(10n)(1), trace);
        assert.deepEqual(replay.changed, { path: '$', recorded: { type: 'Success', value: 10 }, replayed: undefined });
    });

    it('should narrate whether the replay ended as recorded in timeTravel, and return changed', async function () {
        const { trace } = await recordEffect(placeOrders(earliest)('mon'));
        /** @type {string[]} */
        const lines = [];
        const log = (/** @type {string} */ line) => void lines.push(line);
        const same = await timeTravel(placeOrders(earliest), trace, { log });
        assert.equal(same.changed, null);
        assert.equal(lines[lines.length - 1], 'The outcome is the one recorded.');
        const differs = await timeTravel(placeOrders(latest), trace, { log });
        assert.equal(differs.changed?.path, '$.value.placements[0].slot');
        assert.equal(
            lines[lines.length - 1],
            'The outcome differs from the one recorded at $.value.placements[0].slot: recorded 13, replayed 17.'
        );
        const untraced = await recordEffect(placeOrders(earliest)('mon'), { recordOutcome: false });
        const before = lines.length;
        const plain = await timeTravel(placeOrders(earliest), untraced.trace, { log });
        assert.equal('changed' in plain, false);
        assert.ok(!lines.slice(before).some((line) => line.startsWith('The outcome')));
    });
});

describe('Replaying a cancelled Parallel', function () {
    beforeEach(() => configureEffect());

    // Which branch cancels a Parallel is decided by timing, and a replay runs at its own pace. The
    // decision used to go unrecorded, so a replay could let a cancelled branch's AbortError win, or let
    // a branch run past the point production stopped it and ask for a step that was never recorded.
    // Each Parallel now records its decision, and a replay reproduces it rather than recomputing it.

    /** Waits, and rejects with an AbortError when the signal fires, as fetch does. */
    const sleep = (/** @type {number} */ ms, /** @type {AbortSignal | undefined} */ signal) =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            signal?.addEventListener(
                'abort',
                () => {
                    clearTimeout(timer);
                    reject(new DOMException('This operation was aborted', 'AbortError'));
                },
                { once: true }
            );
        });

    /** Counts live executions, so each test can assert that a replay performed none. */
    const io = { calls: 0 };
    /** @param {string} name @param {(signal: AbortSignal | undefined) => any} fn */
    const step = (name, fn) =>
        Command(
            async (/** @type {AbortSignal | undefined} */ signal) => {
                io.calls++;
                return fn(signal);
            },
            undefined,
            { name }
        );

    const declined = () => Object.assign(new Error('Your card was declined.'), { code: 'card_declined' });
    // Looks the customer up, then the charge is declined: the cancelling branch takes two steps.
    const chargeBranch = () =>
        effectPipe(
            () => step('findCustomer', (s) => sleep(5, s).then(() => ({ id: 'cu_1' }))),
            () =>
                step('charge', async (s) => {
                    await sleep(5, s);
                    throw declined();
                })
        )(null);
    // One slow step that accepts the signal, so it is cancelled with an AbortError.
    const reserveBranch = (/** @type {string} */ name = 'reserveStock') =>
        step(name, async (s) => {
            await sleep(200, s);
            return { reserved: true };
        });

    /** Records a run, then replays it from memory and from JSON, asserting neither replay did I/O. */
    const recordAndReplay = async (/** @type {(input: any) => any} */ flow, /** @type {any} */ input = null) => {
        const { result, trace } = await recordEffect(flow(input));
        const before = io.calls;
        const memory = await replayEffect(flow(input), trace);
        const json = await replayEffect(flow(input), JSON.parse(JSON.stringify(trace)));
        assert.equal(io.calls, before, 'a replay executes nothing');
        return { result, trace, replays: [memory, json] };
    };

    /** @param {any} replay */
    const assertDeclined = (replay) => {
        assert.equal(replay.result.type, 'Failure');
        assert.equal(replay.result.error.code, 'card_declined', 'the failure that cancelled the others');
        assert.deepEqual(replay.unreached, [], 'every recorded step was replayed');
    };

    it('should replay the failure that cancelled the others, not the cancelled branch', async function () {
        const { result, replays } = await recordAndReplay(() => Parallel([chargeBranch(), reserveBranch()]));
        assert.equal(/** @type {any} */ (result).error.code, 'card_declined', 'production');
        replays.forEach(assertDeclined);
    });

    it('should replay it when the cancelling branch comes later in the array', async function () {
        const { result, replays } = await recordAndReplay(() => Parallel([reserveBranch(), chargeBranch()]));
        assert.equal(/** @type {any} */ (result).error.code, 'card_declined', 'production');
        replays.forEach(assertDeclined);
    });

    it('should record each Parallel decision, how many branches it had and whether it was settled, at the Parallel path', async function () {
        const { trace } = await recordEffect(Parallel([chargeBranch(), reserveBranch()]));
        const decision = trace.trace.find((e) => e.path === '0p');
        assert.deepEqual(
            { command: decision?.command, result: decision?.result },
            { command: 'Parallel', result: { cancelled: true, branch: 0, branches: 2, settled: false } }
        );
        const { trace: calm } = await recordEffect(Parallel([step('a', () => 1), step('b', () => 2)]));
        assert.deepEqual(calm.trace.find((e) => e.path === '0p')?.result, {
            cancelled: false,
            branches: 2,
            settled: false
        });
    });

    it('should stop a branch where production stopped it during a retry backoff', async function () {
        // The backoff was cut short by the cancellation, so the second attempt was never recorded.
        const retried = Retry(
            step('flakyLookup', () => {
                throw new Error('ECONNRESET');
            }),
            { retries: 2, delay: 50 }
        );
        const { replays } = await recordAndReplay(() => Parallel([chargeBranch(), retried]));
        replays.forEach(assertDeclined);
    });

    it('should stop a branch whose in-flight step ignored the signal and finished late', async function () {
        const ignoresSignal = effectPipe(
            () => step('slowIgnoresSignal', () => new Promise((r) => setTimeout(() => r('late'), 30))),
            () => step('afterSlow', () => 'never reached in production')
        )(null);
        const { replays } = await recordAndReplay(() => Parallel([chargeBranch(), ignoresSignal]));
        replays.forEach(assertDeclined);
    });

    it('should replay a nested Parallel cancelled by its enclosing one', async function () {
        const flow = () => Parallel([chargeBranch(), Parallel([reserveBranch('reserveA'), reserveBranch('reserveB')])]);
        const { trace, replays } = await recordAndReplay(flow);
        assert.deepEqual(trace.trace.find((e) => e.path === '0p1/0p')?.result, {
            cancelled: true,
            branch: null,
            branches: 2,
            settled: false
        });
        replays.forEach(assertDeclined);
    });

    it('should stop queued branches that production never started under limit', async function () {
        // Twelve branches, so the queued ones reach two-digit indexes in their paths.
        const flow = () =>
            Parallel([chargeBranch(), ...Array.from({ length: 11 }, (_, i) => reserveBranch(`r${i + 1}`))], {
                limit: 2
            });
        const { replays } = await recordAndReplay(flow);
        replays.forEach(assertDeclined);
    });

    it('should not start a Retry fallback that production never started', async function () {
        let attempts = 0;
        const withFallback = Retry(
            step('fetchLivePrice', async (s) => {
                if (attempts++ === 0) throw new Error('ECONNRESET');
                await sleep(200, s);
                return { amount: 1 };
            }),
            { retries: 1, delay: 1, onExhausted: () => step('fetchCachedPrice', () => ({ amount: 0 })) }
        );
        const { replays } = await recordAndReplay(() => Parallel([chargeBranch(), withFallback]));
        replays.forEach(assertDeclined);
    });

    it('should raise a TimeParadox when the recorded cancelling branch no longer fails', async function () {
        let skipCharge = false;
        const branch = () =>
            effectPipe(
                () => step('findCustomer', (s) => sleep(5, s).then(() => ({ id: 'cu_1' }))),
                () =>
                    skipCharge
                        ? Success('charge skipped')
                        : step('charge', async (s) => {
                              await sleep(5, s);
                              throw declined();
                          })
            )(null);
        const flow = () => Parallel([branch(), reserveBranch()]);
        const { trace } = await recordEffect(flow());
        skipCharge = true;
        const { result } = await replayEffect(flow(), trace);
        assert.equal(result.type, 'Failure');
        assert.equal(/** @type {any} */ (result).error.name, 'TimeParadox');
        assert.match(/** @type {any} */ (result).error.message, /'0p'.*branch 0/);
    });

    it('should stop a branch before a nested Parallel that production never started', async function () {
        const lateThenParallel = effectPipe(
            () => step('slowIgnoresSignal', () => new Promise((r) => setTimeout(() => r('late'), 30))),
            () => Parallel([step('neverA', () => 1), step('neverB', () => 2)])
        )(null);
        const { trace, replays } = await recordAndReplay(() => Parallel([chargeBranch(), lateThenParallel]));
        assert.equal(
            trace.trace.some((e) => e.path === '0p1/1p'),
            false,
            'production never reached it'
        );
        replays.forEach(assertDeclined);
    });

    it('should not run a nested Parallel that production never started, as a hook watching the replay sees', async function () {
        // The outcome is the recorded trigger's failure either way, so only a hook can tell whether the replay ran the
        // nested Parallel. Running it would show the hook a step production never took.
        const lateThenParallel = effectPipe(
            () => step('slowIgnoresSignal', () => new Promise((r) => setTimeout(() => r('late'), 30))),
            () => Parallel([step('neverA', () => 1), step('neverB', () => 2)])
        )(null);
        const flow = () => Parallel([chargeBranch(), lateThenParallel]);
        const { trace } = await recordEffect(flow());
        /** @type {string[]} */
        const ran = [];
        configureEffect({
            onStep: async (op, step) => {
                const result = await op();
                if (step.type === 'Parallel') ran.push(step.path);
                return result;
            }
        });
        const before = io.calls;
        const replay = await replayEffect(flow(), trace, { hooks: true });
        assert.equal(io.calls, before, 'a replay executes nothing');
        assertDeclined(replay);
        assert.deepEqual(ran, ['0p'], 'only the Parallel production ran');
    });

    it('should not run the next of a nested Parallel cancelled from outside', async function () {
        // Its branches failed because they were cancelled, so its next never ran in production. Running it
        // on a replay would hand it values the branches never produced.
        const inner = Parallel([reserveBranch('reserveA'), reserveBranch('reserveB')], (/** @type {any} */ values) =>
            Success(values[0].reserved && values[1].reserved)
        );
        const { result, replays } = await recordAndReplay(() => Parallel([chargeBranch(), inner]));
        assert.equal(/** @type {any} */ (result).error.code, 'card_declined', 'production');
        replays.forEach(assertDeclined);
    });

    it('should still report a step missing from a Parallel that was not cancelled', async function () {
        const flow = () => Parallel([step('a', () => 1), step('b', () => 2)]);
        const { trace } = await recordEffect(flow());
        const lost = { ...trace, trace: trace.trace.filter((e) => e.path !== '0p1/0') };
        const { result } = await replayEffect(flow(), lost);
        assert.equal(/** @type {any} */ (result).error.name, 'ReplayError');
        assert.match(/** @type {any} */ (result).error.message, /no step at path '0p1\/0'/);
    });

    it('should still report a step missing from the branch that cancelled the others', async function () {
        const flow = () => Parallel([chargeBranch(), reserveBranch()]);
        const { trace } = await recordEffect(flow());
        const lost = { ...trace, trace: trace.trace.filter((e) => e.path !== '0p0/1') };
        const { result } = await replayEffect(flow(), lost);
        assert.equal(/** @type {any} */ (result).error.name, 'ReplayError');
        assert.match(/** @type {any} */ (result).error.message, /no step at path '0p0\/1'/);
    });

    it('should raise a TimeParadox when the recorded cancelling branch no longer exists', async function () {
        // Recorded with the charge as the third branch, which cancelled the other two; the code has since
        // dropped it. The two remaining branches still match their recordings, so only the decision can
        // tell: it names a branch this Parallel no longer has. Falling back to timing let the first
        // reservation's AbortError become the replay's answer.
        let withCharge = true;
        const flow = () =>
            Parallel([reserveBranch('r0'), reserveBranch('r1'), ...(withCharge ? [chargeBranch()] : [])]);
        const { trace } = await recordEffect(flow());
        assert.deepEqual(trace.trace.find((e) => e.path === '0p')?.result, {
            cancelled: true,
            branch: 2,
            branches: 3,
            settled: false
        });
        withCharge = false;
        const before = io.calls;
        const { result } = await replayEffect(flow(), trace);
        assert.equal(io.calls, before);
        assert.equal(/** @type {any} */ (result).error.name, 'TimeParadox');
        assert.match(/** @type {any} */ (result).error.message, /branch 2.*2 branches/);
    });

    it('should replay a trace without Parallel decisions as before', async function () {
        const flow = () => Parallel([step('a', () => 1), step('b', () => 2)]);
        const { trace } = await recordEffect(flow());
        const legacy = { ...trace, trace: trace.trace.filter((e) => e.command !== 'Parallel') };
        const { result, unreached } = await replayEffect(flow(), legacy);
        assert.deepEqual(result, Success([1, 2]));
        assert.deepEqual(unreached, []);
    });

    it('should reject when a hook returns without calling op for a Parallel', async function () {
        configureEffect({
            onStep: async (op, step) => (step.type === 'Parallel' ? 'skipped' : op())
        });
        await assert.rejects(
            runEffect(Parallel([Success(1)])),
            (e) => e instanceof TypeError && /onStep hook returned without/.test(e.message)
        );
    });

    it('should reject when a hook swallows what op threw for a Parallel, rather than continue with no results', async function () {
        // A decision naming a branch the Parallel does not have makes `op` throw a TimeParadox.
        /** @type {import('../index.js').StepRunner} */
        const swallowing = async (op, step) => {
            if (step.type !== 'Parallel') return op();
            try {
                return await op({ cancelled: true, branch: 5 });
            } catch {
                return 'swallowed';
            }
        };
        await assert.rejects(
            runEffect(Parallel([Success(1), Success(2)]), {}, { onStep: swallowing }),
            (e) => e instanceof TypeError && /onStep hook returned without/.test(e.message)
        );
    });

    it('should let a Resolver supply the decision, and ignore one that is not a decision', async function () {
        const flow = () => Parallel([chargeBranch(), reserveBranch()]);
        const { trace } = await recordEffect(flow());
        const byPath = new Map(trace.trace.map((e) => [e.path, e]));
        /** @type {number[]} */
        const commandIndexes = [];
        const fromStore = (/** @type {any} */ s) => {
            if (s.type !== 'Parallel') commandIndexes.push(s.index);
            const e = /** @type {any} */ (byPath.get(s.path));
            if (!e) return undefined;
            return 'error' in e ? { error: e.error } : { result: e.result };
        };
        const { result } = await replayEffect(flow(), fromStore);
        assert.equal(/** @type {any} */ (result).error.message, 'Your card was declined.');
        assert.deepEqual(commandIndexes, [0, 1, 2], 'a Parallel step does not advance step.index');

        const notADecision = (/** @type {any} */ s) => ({ result: s.type === 'Parallel' ? 'no decision' : s.name });
        const { result: plain } = await replayEffect(Parallel([step('a', () => 1), step('b', () => 2)]), notADecision);
        assert.deepEqual(plain, Success(['a', 'b']));

        // A branch that is not an index into the Parallel, such as a string from a trace edited by hand or a negative
        // number, which is never recorded, is not a decision either.
        for (const branch of ['0', -1]) {
            const notAnIndex = (/** @type {any} */ s) => ({
                result: s.type === 'Parallel' ? { cancelled: true, branch } : s.name
            });
            const { result: timed } = await replayEffect(
                Parallel([step('a', () => 1), step('b', () => 2)]),
                notAnIndex
            );
            assert.deepEqual(timed, Success(['a', 'b']), `branch ${JSON.stringify(branch)} is not a decision`);
        }
    });

    it('should not redact a Parallel decision', async function () {
        const { trace } = await recordEffect(Parallel([step('a', () => 1)]), {
            redact: () => '[redacted]'
        });
        assert.deepEqual(trace.trace.find((e) => e.command === 'Parallel')?.result, {
            cancelled: false,
            branches: 1,
            settled: false
        });
        assert.equal(trace.trace.find((e) => e.command === 'a')?.result, '[redacted]');
    });

    it('should stop a cancelled branch rather than run it live under onMissing: execute', async function () {
        // The queued branches never started in production, so their first steps are missing. A decision
        // explains the gap, and running them live would do I/O production never did.
        const flow = () =>
            Parallel([chargeBranch(), reserveBranch('r1'), reserveBranch('r2'), reserveBranch('r3')], { limit: 2 });
        const { trace } = await recordEffect(flow());
        const before = io.calls;
        const replay = await replayEffect(flow(), trace, { onMissing: 'execute' });
        assert.equal(io.calls, before, 'a step production never ran is not run live either');
        assertDeclined(replay);
    });

    // A branch whose own code throws, a pure step reading a field the API stopped sending, cancels the other
    // branches just as a failing one does, and the run rejects with the throw. The Parallel used to throw it
    // from inside its step, so the trace recorded the error where the decision belonged, and a replay raced the
    // branches at its own pace: the throw it exists to reproduce went missing, or was hidden behind a
    // ReplayError for a step production never reached, which onMissing: 'execute' then ran live.

    /** Records a run that rejects, as the recording wiring does, since `recordEffect` keeps no trace for one. */
    const recordCrash = async (/** @type {() => any} */ flow) => {
        const rec = recorder();
        /** @type {any} */
        let crash;
        await assert.rejects(
            runEffect(flow(), {}, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }),
            (e) => ((crash = e), true)
        );
        return { crash, trace: rec.toTrace() };
    };

    /** Replays from memory and from JSON, letting unrecorded steps run live, and expects the same throw. */
    const assertCrashReplays = async (
        /** @type {() => any} */ flow,
        /** @type {any} */ trace,
        /** @type {any} */ crash
    ) => {
        const before = io.calls;
        for (const recorded of [trace, JSON.parse(JSON.stringify(trace))]) {
            await assert.rejects(replayEffect(flow(), recorded, { onMissing: 'execute' }), (/** @type {any} */ e) => {
                assert.equal(`${e.name}: ${e.message}`, `${crash.name}: ${crash.message}`);
                return true;
            });
        }
        assert.equal(io.calls, before, 'a replay executes nothing, including a step production never ran');
    };

    // Answers, then the next step reads a field that is not there.
    const crashingBranch = (/** @type {() => boolean} */ fixed = () => false) =>
        effectPipe(
            () => step('fetchCart', (s) => sleep(1, s).then(() => ({ lines: [] }))),
            (/** @type {any} */ cart) => Success(fixed() ? 0 : cart.items.length)
        )(null);
    // A slow step that ignores the signal, then a step production never reached.
    const slowBranch = () =>
        effectPipe(
            () => step('slowIgnoresSignal', () => new Promise((r) => setTimeout(() => r('late'), 30))),
            () => step('afterSlow', () => 'never reached in production')
        )(null);

    it('should replay a Parallel cancelled by a branch whose own code threw', async function () {
        const flow = () => Parallel([slowBranch(), crashingBranch()]);
        const { crash, trace } = await recordCrash(flow);
        assert.ok(crash instanceof TypeError, 'production rejects with the throw');
        assert.deepEqual(trace.trace.find((e) => e.path === '0p')?.result, {
            cancelled: true,
            branch: 1,
            branches: 2,
            settled: false,
            threw: true
        });
        await assertCrashReplays(flow, trace, crash);
    });

    it('should replay a throw in a branch still running after another branch cancelled the Parallel', async function () {
        // The decline cancelled first, so it is the decision; the confirmation ignored the signal, finished,
        // and the step after it threw, which is what the run rejected with. The decline takes one step, so a
        // replay racing at its own pace cancels the confirmation before it is asked for, and the throw is lost.
        const decline = step('charge', async (s) => {
            await sleep(3, s);
            throw declined();
        });
        const confirming = effectPipe(
            () => step('reserve', (s) => sleep(1, s).then(() => 'held')),
            () => step('confirmIgnoresSignal', () => new Promise((r) => setTimeout(() => r({ lines: [] }), 30))),
            (/** @type {any} */ order) => Success(order.items.length)
        )(null);
        const flow = () => Parallel([decline, confirming]);
        const { crash, trace } = await recordCrash(flow);
        assert.ok(crash instanceof TypeError, 'production rejects with the throw, not the decline');
        // The decline is the decision, and the throw that came after it is recorded too.
        assert.deepEqual(trace.trace.find((e) => e.path === '0p')?.result, {
            cancelled: true,
            branch: 0,
            branches: 2,
            settled: false,
            threw: true
        });
        await assertCrashReplays(flow, trace, crash);
    });

    it('should replay a settled Parallel cancelled by a branch whose own code threw', async function () {
        // Under settled no failing branch cancels the others, but a throw still does, since the run is
        // rejecting either way.
        const flow = () => Parallel([slowBranch(), crashingBranch()], { settled: true });
        const { crash, trace } = await recordCrash(flow);
        assert.deepEqual(trace.trace.find((e) => e.path === '0p')?.result, {
            cancelled: true,
            branch: 1,
            branches: 2,
            settled: true,
            threw: true
        });
        await assertCrashReplays(flow, trace, crash);
    });

    it('should rethrow the throw production rethrew when two branches threw', async function () {
        // The later branch threw first and cancelled the other, which was four steps in; its slow fifth step
        // ignored the signal, finished, and the step after it threw too. Production rethrows the first by
        // array order, the earlier branch's. A replay that let the first throw abort again would stop that
        // branch a few steps in, since the other reaches its throw after one, and rethrow the wrong error.
        const quick = (/** @type {string} */ name) => () => step(name, (s) => sleep(1, s).then(() => name));
        const lateCrash = effectPipe(
            quick('lookup'),
            quick('price'),
            quick('tax'),
            quick('shipping'),
            () => step('slowIgnoresSignal', () => new Promise((r) => setTimeout(() => r({ lines: [] }), 80))),
            (/** @type {any} */ order) => Success(order.total.toFixed(2))
        )(null);
        const earlyCrash = effectPipe(
            () => step('fetchCart', (s) => sleep(40, s).then(() => ({ lines: [] }))),
            (/** @type {any} */ cart) => Success(cart.items.length)
        )(null);
        const flow = () => Parallel([lateCrash, earlyCrash]);
        const { crash, trace } = await recordCrash(flow);
        assert.match(crash.message, /toFixed/, "production rethrows the earlier branch's throw");
        assert.deepEqual(trace.trace.find((e) => e.path === '0p')?.result, {
            cancelled: true,
            branch: 1,
            branches: 2,
            settled: false,
            threw: true
        });
        await assertCrashReplays(flow, trace, crash);
    });

    it('should keep the failure that cancelled first as the decision when a running branch threw later', async function () {
        // So once the throw is fixed, the replay returns the decline that really cancelled the Parallel,
        // rather than a TimeParadox about a branch that never cancelled anything.
        let fixed = false;
        const confirming = effectPipe(
            () => step('confirmIgnoresSignal', () => new Promise((r) => setTimeout(() => r({ lines: [] }), 30))),
            (/** @type {any} */ order) => Success(fixed ? 0 : order.items.length)
        )(null);
        const decline = step('charge', async (s) => {
            await sleep(3, s);
            throw declined();
        });
        const flow = () => Parallel([confirming, decline]);
        const { trace } = await recordCrash(flow);
        assert.deepEqual(trace.trace.find((e) => e.path === '0p')?.result, {
            cancelled: true,
            branch: 1,
            branches: 2,
            settled: false,
            threw: true
        });
        fixed = true;
        const before = io.calls;
        const { result } = await replayEffect(flow(), trace);
        assert.equal(io.calls, before);
        assert.equal(/** @type {any} */ (result).error.code, 'card_declined');
    });

    it('should raise a TimeParadox when the recorded throw no longer happens', async function () {
        // Once the bug is fixed nothing cancels the slow branch, so it would run on to a step the trace does
        // not hold; the trace cannot say what the fixed flow does, and the decision is how the replay knows.
        let fixed = false;
        const flow = () => Parallel([slowBranch(), crashingBranch(() => fixed)]);
        const { trace } = await recordCrash(flow);
        fixed = true;
        const before = io.calls;
        const { result } = await replayEffect(flow(), trace);
        assert.equal(io.calls, before);
        assert.equal(/** @type {any} */ (result).error.name, 'TimeParadox');
        assert.match(/** @type {any} */ (result).error.message, /'0p'.*branch 1/);
    });
});

describe('Replay errors are harness errors', function () {
    beforeEach(function () {
        configureEffect();
    });

    // A trace that cannot answer a step, or that disagrees with the flow, is a problem with the replay
    // rather than an outcome the flow produced. It used to become a domain `Failure` while the flow was
    // still running, so `Retry`'s `onExhausted` caught it and a settled `Parallel` folded it into its
    // outcomes: a truncated trace then replayed as `Success` with every branch carrying the ReplayError
    // as though production had returned it. It is rethrown inside the flow now and becomes a `Failure`
    // only at `replayEffect`'s own boundary, which is the shape this function has always returned.
    const step = (/** @type {number} */ n) =>
        Command(function cmdStep() {
            return Promise.resolve(n);
        });

    const nameOf = (/** @type {any} */ result) => result.error?.name;

    /**
     * Records a flow keeping only its first entry, as a recorder with `maxEntries: 1` does, so the trace
     * still carries paths and every later step is genuinely missing. An emptied trace would not do: with
     * no entries it cannot be matched by path, and a Parallel step is then refused rather than missing.
     */
    const truncatedTrace = async (/** @type {() => any} */ flow) =>
        (await recordEffect(flow(), { maxEntries: 1 })).trace;

    /** A replay stopped by a step the truncated trace does not hold. */
    const assertMissing = (/** @type {any} */ result) => {
        assert.equal(result.type, 'Failure');
        assert.equal(nameOf(result), 'ReplayError');
        assert.match(result.error.message, /Trace has no step at path/);
    };

    it('should report a missing entry in a plain flow', async function () {
        const flow = () =>
            effectPipe(
                () => step(1),
                () => step(2)
            )(null);
        assertMissing((await replayEffect(flow(), await truncatedTrace(flow))).result);
    });

    it('should report a missing entry in a plain Parallel', async function () {
        const flow = () => Parallel([step(1), step(2)]);
        assertMissing((await replayEffect(flow(), await truncatedTrace(flow))).result);
    });

    it('should not let onExhausted swallow a missing entry', async function () {
        const flaky = () =>
            Command(function cmdFlaky() {
                return Promise.reject(new Error('down'));
            });
        const flow = () => Retry(flaky(), { retries: 1, delay: 0, onExhausted: () => Success(99) });
        const { result } = await replayEffect(flow(), await truncatedTrace(flow));
        assertMissing(result);
    });

    it('should not let a settled Parallel fold a missing entry into its outcomes', async function () {
        const flow = () => Parallel([step(1), step(2)], { settled: true });
        const { result } = await replayEffect(flow(), await truncatedTrace(flow));
        assertMissing(result);
    });

    const moving = (/** @type {boolean} */ moved) =>
        moved
            ? Command(function cmdMoved() {
                  return Promise.resolve(1);
              })
            : Command(function cmdOriginal() {
                  return Promise.resolve(1);
              });

    it('should not let a settled Parallel fold a TimeParadox', async function () {
        const flow = (/** @type {boolean} */ moved) => Parallel([moving(moved), step(2)], { settled: true });
        const { trace } = await recordEffect(flow(false));
        const { result } = await replayEffect(flow(true), trace);
        assert.equal(result.type, 'Failure');
        assert.equal(nameOf(result), 'TimeParadox');
    });

    it('should not let onExhausted swallow a TimeParadox', async function () {
        const flow = (/** @type {boolean} */ moved) =>
            Retry(moving(moved), { retries: 1, delay: 0, onExhausted: () => Success(99) });
        const { trace } = await recordEffect(flow(false));
        const { result } = await replayEffect(flow(true), trace);
        assert.equal(result.type, 'Failure');
        assert.equal(nameOf(result), 'TimeParadox');
    });

    it('should still execute a missing step under onMissing: execute', async function () {
        let ran = 0;
        const flow = () =>
            Parallel(
                [
                    Command(function cmdCounted() {
                        ran++;
                        return Promise.resolve('live');
                    })
                ],
                { settled: true }
            );
        const { result } = await replayEffect(flow(), () => undefined, { onMissing: 'execute' });
        assert.equal(result.type, 'Success');
        assert.equal(ran, 1, 'the replay was told to run the real Command');
    });

    it('should still fold a real branch failure in a settled Parallel', async function () {
        // The fix must not reach past harness errors into the outcomes settled exists to collect.
        const flow = () =>
            Parallel(
                [
                    step(1),
                    Command(function cmdBoom() {
                        return Promise.reject(new Error('boom'));
                    })
                ],
                { settled: true }
            );
        const { trace } = await recordEffect(flow());
        const { result } = await replayEffect(flow(), trace);
        assert.equal(result.type, 'Success');
        assert.deepEqual(
            /** @type {any} */ (result).value.map((/** @type {any} */ o) => o.type),
            ['Success', 'Failure']
        );
    });

    it('should still let onExhausted catch a real failure on replay', async function () {
        const flow = () =>
            Retry(
                Command(function cmdBoom() {
                    return Promise.reject(new Error('boom'));
                }),
                { retries: 1, delay: 0, onExhausted: () => Success('fallback') }
            );
        const { trace } = await recordEffect(flow());
        const { result } = await replayEffect(flow(), trace);
        assert.deepEqual(result, Success('fallback'));
    });

    it('should still let an EffectTypeError escape a replay', async function () {
        // A malformed flow is a bug in the flow, not a problem with the trace, so it keeps propagating
        // rather than coming back as a Failure a caller might read as a business outcome.
        const flow = () =>
            effectPipe(
                () => step(1),
                /** @type {any} */ (
                    function missingReturn() {
                        /* returns undefined */
                    }
                )
            )(null);
        const { trace } = await recordEffect(step(1));
        await assert.rejects(() => replayEffect(flow(), trace), /missingReturn/);
    });
});

describe('The steps a Resolver is asked about', function () {
    beforeEach(() => configureEffect());

    it('should carry the branch taken at each Parallel, outermost first, for a Command and a decision alike', async function () {
        // Tests that answered each branch apart once parsed `step.path` with a regex, which copied the path's format
        // into every project; `branches` reads it once, where the format is written.
        const leaf = (/** @type {string} */ name) => Command(() => name, { name: 'cmdLeaf' });
        const flow = Parallel([leaf('a'), Parallel([leaf('b'), Retry(leaf('c'))])]);
        /** @type {[string, string, number[]][]} */
        const asked = [];
        const { result } = await replayEffect(flow, (s) => {
            asked.push([s.type, s.path, [...s.branches]]);
            return s.type === 'Parallel' ? undefined : { result: s.path };
        });
        assert.deepEqual(result, Success(['0p0/0', ['0p1/0p0/0', '0p1/0p1/0r0/0']]));
        assert.deepEqual(
            asked.sort((x, y) => x[1].localeCompare(y[1])),
            [
                ['Parallel', '0p', []],
                ['Command', '0p0/0', [0]],
                ['Parallel', '0p1/0p', [1]],
                ['Command', '0p1/0p0/0', [1, 0]],
                ['Command', '0p1/0p1/0r0/0', [1, 1]]
            ]
        );
    });

    it("should ask about an undo's start as a step of type 'UndoStart' named 'Undo', which index does not count", async function () {
        const leaf = (/** @type {string} */ name) => Command(() => name, { name });
        const flow = effectPipe(
            () => Undo(leaf('cmdA'), () => leaf('cmdUndoA')),
            () =>
                Command(
                    () => 'b',
                    () => Failure('refused'),
                    { name: 'cmdB' }
                )
        );
        /** @type {any[]} */
        const asked = [];
        /** @type {(string | undefined)[]} */
        const resolved = [];
        const { result } = await replayEffect(
            flow(null),
            (s) => {
                asked.push({ ...s, branches: [...s.branches] });
                return s.type === 'UndoStart' ? { result: 'started' } : { result: s.name };
            },
            { onResolved: (s) => void resolved.push(s.path) }
        );
        assert.deepEqual(result, Failure('refused'));
        assert.deepEqual(asked, [
            { index: 0, name: 'cmdA', type: 'Command', path: '0d/0', branches: [] },
            { index: 1, name: 'cmdB', type: 'Command', path: '1', branches: [] },
            { index: 2, name: 'Undo', type: 'UndoStart', path: '0s0', branches: [], live: 'started' },
            { index: 2, name: 'cmdUndoA', type: 'Command', path: '0u/0', branches: [] }
        ]);
        assert.deepEqual(resolved, ['0d/0', '1', '0u/0'], 'onResolved sees Commands only');
    });

    it('should read positions and branch numbers of more than one digit', async function () {
        const leaf = () => Command(() => 0, { name: 'cmdLeaf' });
        // effectPipe is typed for a written-out list of steps, so a spread one goes through a looser view of it.
        const pipe = /** @type {(...steps: (() => any)[]) => (input: unknown) => any} */ (effectPipe);
        const flow = pipe(...Array.from({ length: 10 }, () => leaf), () => Parallel(Array.from({ length: 12 }, leaf)));
        /** @type {Map<string, number[]>} */
        const branches = new Map();
        await replayEffect(flow(undefined), (s) => {
            branches.set(s.path, [...s.branches]);
            return s.type === 'Parallel' ? undefined : { result: 0 };
        });
        assert.deepEqual(branches.get('9'), []);
        assert.deepEqual(branches.get('10p11/0'), [11]);
    });
});
