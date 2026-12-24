// @ts-check

import { strict as assert } from 'assert';
import {
    Ask,
    Command,
    configureEffect,
    effectPipe,
    Failure,
    Parallel,
    recordEffect,
    replayEffect,
    Retry,
    runEffect,
    Success,
    Undo
} from '../index.js';
import { consumerTypeErrors, errorOf } from './helpers.js';

/** @import { CommandInterceptor } from "../index.js" */

describe('Parallel cancellation', function () {
    beforeEach(function () {
        configureEffect();
    });

    /**
     * Resolves after `ms`, or rejects as soon as `signal` aborts.
     * @param {number} ms
     * @param {AbortSignal} [signal] - Optional, matching the Command contract: absent outside a `Parallel`.
     */
    const cancellableSleep = (ms, signal) =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            signal?.addEventListener(
                'abort',
                () => {
                    clearTimeout(timer);
                    reject(new Error('aborted'));
                },
                { once: true }
            );
        });

    it('should cancel a branch whose thunk honours the signal', async function () {
        let completed = false;
        const started = Date.now();
        const result = await runEffect(
            Parallel(
                [
                    Command(function cmdFail() {
                        throw new Error('fail_fast');
                    }),
                    Command(async function cmdSlow(/** @type {AbortSignal | undefined} */ signal) {
                        await cancellableSleep(400, signal);
                        completed = true;
                        return 'wrote';
                    })
                ],
                (/** @type {any} */ v) => Success(v)
            )
        );
        assert.equal(result.type, 'Failure');
        assert.equal(/** @type {Error} */ (errorOf(result)).message, 'fail_fast');
        assert.equal(completed, false, 'the cancelled branch never finished its work');
        assert.ok(Date.now() - started < 200, 'the run did not wait out the cancelled branch');
    });

    it('should hand the signal only to a function that declares a parameter', async function () {
        // A parameter with a default value does not count toward a function's `length`, so a function passed by
        // name like `nanoid(size = 21)` keeps its default inside a Parallel instead of reading the signal as its size.
        const makeId = /** @type {any} */ ((size = 21) => 'x'.repeat(size | 0));
        /** @type {unknown[]} */
        const seen = [];
        const takesSignal = (/** @type {AbortSignal | undefined} */ signal) => {
            seen.push(signal);
            return 'ok';
        };
        const result = await runEffect(Parallel([Command(makeId), Command(takesSignal)]));
        assert.deepEqual(result, Success(['x'.repeat(21), 'ok']));
        assert.ok(seen[0] instanceof AbortSignal, 'a declared parameter still receives the signal');
    });

    it('should not start a later Command in a cancelled branch', async function () {
        /** @type {string[]} */
        const ran = [];
        const step = (/** @type {string} */ name) => () =>
            Command(
                async function cmdWrite() {
                    await cancellableSleep(30, undefined);
                    ran.push(name);
                    return name;
                },
                (/** @type {any} */ v) => Success(v)
            );
        const result = await runEffect(
            Parallel(
                [
                    Command(async function cmdFail() {
                        await cancellableSleep(5, undefined);
                        throw new Error('validation_failed');
                    }),
                    effectPipe(step('write1'), step('write2'), step('write3'))(null)
                ],
                (/** @type {any} */ v) => Success(v)
            )
        );
        assert.equal(result.type, 'Failure');
        assert.deepEqual(ran, ['write1'], 'the in-flight write landed; the two after it never started');
    });

    it('should stop retrying in a cancelled branch', async function () {
        let attempts = 0;
        const result = await runEffect(
            Parallel(
                [
                    Command(async function cmdFail() {
                        await cancellableSleep(30, undefined);
                        throw new Error('primary_failed');
                    }),
                    Retry(
                        Command(function cmdFlaky() {
                            attempts++;
                            throw new Error('flaky');
                        }),
                        { retries: 5, delay: 100 }
                    )
                ],
                (/** @type {any} */ v) => Success(v)
            )
        );
        assert.equal(/** @type {Error} */ (errorOf(result)).message, 'primary_failed');
        assert.ok(attempts < 5, `the cancelled branch stopped retrying (made ${attempts} attempts, not 6)`);
    });

    it('should not wait out a retry backoff in a branch it cancels', async function () {
        // A branch between attempts has nothing in flight, so cancelling it ends the wait at once. Otherwise
        // the Parallel, which waits for every branch, would report its failure only once the backoff ran out.
        const start = Date.now();
        const result = await runEffect(
            Parallel([
                Command(async function cmdFails() {
                    await new Promise((r) => setTimeout(r, 5));
                    throw new Error('declined');
                }),
                Retry(
                    Command(function cmdFlaky() {
                        throw new Error('ECONNRESET');
                    }),
                    { retries: 1, delay: 1500 }
                )
            ])
        );
        const elapsed = Date.now() - start;
        assert.equal(/** @type {any} */ (result).error.message, 'declined');
        assert.ok(elapsed < 500, `the Parallel reported its failure after ${elapsed} ms`);
    });

    it('should not wait out a retry backoff that starts after the branch was cancelled', async function () {
        // The recommended Command, one that honours the signal, rejects the moment a sibling fails. That is an
        // I/O fault, so the Retry around it starts its backoff on a signal that has already fired, and a
        // listener added to an aborted signal never runs.
        const start = Date.now();
        const result = await runEffect(
            Parallel([
                Command(async function cmdFails() {
                    await new Promise((r) => setTimeout(r, 5));
                    throw new Error('declined');
                }),
                Retry(
                    Command(function cmdFetch(/** @type {AbortSignal | undefined} */ signal) {
                        return cancellableSleep(1000, signal);
                    }),
                    { retries: 1, delay: 1500 }
                )
            ])
        );
        const elapsed = Date.now() - start;
        assert.equal(/** @type {any} */ (result).error.message, 'declined');
        assert.ok(elapsed < 500, `the Parallel reported its failure after ${elapsed} ms`);
    });

    it('should not start a Command whose onBeforeCommand was still running when the branch was cancelled', async function () {
        // A rate limiter that waits before a Command is an interceptor that performs I/O. The branch was checked
        // for cancellation before the interceptor and not after it, so the charge started once the wait ended,
        // after a sibling had already failed.
        /** @type {string[]} */
        const started = [];
        /** @type {CommandInterceptor} */
        const rateLimiter = async (command) => {
            if (command.meta?.name === 'chargeCard') await new Promise((r) => setTimeout(r, 50));
        };
        const checkout = Command(
            function cmdReserve() {
                started.push('reserve');
                return 'r1';
            },
            () =>
                Command(
                    function cmdCharge() {
                        started.push('charge');
                        return 'ch_1';
                    },
                    undefined,
                    { name: 'chargeCard' }
                )
        );
        const result = await runEffect(
            Parallel([
                checkout,
                Command(async function cmdCheckStock() {
                    await new Promise((r) => setTimeout(r, 10));
                    throw new Error('out of stock');
                })
            ]),
            {},
            { onBeforeCommand: rateLimiter }
        );
        assert.equal(/** @type {any} */ (result).error.message, 'out of stock');
        assert.deepEqual(started, ['reserve'], 'the charge never started');
    });

    it('should propagate cancellation into a nested Parallel', async function () {
        let inner = false;
        const result = await runEffect(
            Parallel(
                [
                    Command(function cmdOuterFail() {
                        throw new Error('outer_failed');
                    }),
                    Parallel(
                        [
                            Command(async function cmdInner(/** @type {AbortSignal | undefined} */ signal) {
                                await cancellableSleep(300, signal);
                                inner = true;
                                return 1;
                            })
                        ],
                        (/** @type {any} */ v) => Success(v)
                    )
                ],
                (/** @type {any} */ v) => Success(v)
            )
        );
        assert.equal(/** @type {Error} */ (errorOf(result)).message, 'outer_failed');
        assert.equal(inner, false, 'the inner branch was cancelled with the outer one');
    });

    it('should return the triggering Failure rather than the cancellation', async function () {
        const result = await runEffect(
            Parallel(
                [
                    Command(async function cmdSlowOk(/** @type {AbortSignal | undefined} */ signal) {
                        await cancellableSleep(200, signal);
                        return 'ok';
                    }),
                    Command(function cmdRealFailure() {
                        throw new Error('THE_REAL_ERROR');
                    })
                ],
                (/** @type {any} */ v) => Success(v)
            )
        );
        assert.equal(
            /** @type {Error} */ (errorOf(result)).message,
            'THE_REAL_ERROR',
            'a cancelled sibling must not displace the failure that caused the cancellation'
        );
    });

    it('should still pick the first Failure by array order when branches fail together', async function () {
        const result = await runEffect(Parallel([Failure('a'), Failure('b')], (/** @type {any} */ v) => Success(v)));
        assert.equal(errorOf(result), 'a');
    });

    it('should pass no argument to a Command outside a Parallel', async function () {
        /** @type {any[]} */
        const args = [];
        // It declares a parameter, so it is a function that takes the signal inside a Parallel; one without would
        // be called with nothing anywhere, and could not tell this rule apart from that one.
        const result = await runEffect(
            Command(function cmdRecordArgs(/** @type {AbortSignal | undefined} */ signal) {
                args.push([...arguments]);
                return 'done';
            })
        );
        assert.equal(result.type, 'Success');
        assert.deepEqual(args, [[]], 'a function outside a Parallel is called with no arguments at all');
    });
});

describe('Parallel limit and settled', function () {
    beforeEach(function () {
        configureEffect();
    });

    it('should name the option, not next, in the type error for an options mistake', function () {
        // A compiler that reports only the last overload a call fails reported a two-argument call's options as
        // a next that does not fit, since the last overload took next; the last one now takes either.
        this.timeout(20000);
        const errors = consumerTypeErrors(
            "import { Parallel, Success } from 'pure-effect';\n" +
                'declare const flag: boolean;\n' +
                'Parallel([Success(42)], { settled: flag });\n' +
                "Parallel([Success(42)], { limit: '2' });\n" +
                'Parallel([Success(42)], ([n]) => n + 1);\n' +
                'Parallel([Success(42)], (outs) => outs.length, { settled: true });\n'
        );
        assert.equal(errors.length, 4);
        assert.match(
            errors[0],
            /The last overload gave the following error\.\s+Type 'boolean' is not assignable to type 'false'/
        );
        assert.match(
            errors[1],
            /The last overload gave the following error\.\s+Type 'string' is not assignable to type 'number'/
        );
        assert.match(errors[2], /Type 'number' is not assignable to type 'AnyEffect'/);
        // The last overload took a third argument too, so a settled next that returned a plain value was reported as
        // one typed for the values; with two arguments only, three are reported against the overloads above it.
        assert.match(errors[3], /Type 'number' is not assignable to type 'AnyEffect'/);
        assert.doesNotMatch(errors[3], /are incompatible/);
    });

    /** A Command that records when it starts and finishes, so in-flight counts can be asserted. */
    const tracked = (/** @type {{ inFlight: number, peak: number }} */ meter, /** @type {any} */ value, ms = 5) =>
        Command(function cmdTracked() {
            meter.inFlight++;
            meter.peak = Math.max(meter.peak, meter.inFlight);
            return new Promise((resolve) =>
                setTimeout(() => {
                    meter.inFlight--;
                    resolve(value);
                }, ms)
            );
        });

    it('should cap how many branches are in flight at once', async function () {
        const meter = { inFlight: 0, peak: 0 };
        const effects = Array.from({ length: 9 }, (_, i) => tracked(meter, i));
        const result = await runEffect(Parallel(effects, { limit: 3 }));
        assert.equal(result.type, 'Success');
        assert.equal(meter.peak, 3);
    });

    it('should keep results in array order regardless of the limit', async function () {
        const meter = { inFlight: 0, peak: 0 };
        // Descending durations, so completion order is the reverse of array order.
        const effects = [tracked(meter, 'a', 30), tracked(meter, 'b', 20), tracked(meter, 'c', 1)];
        const result = await runEffect(Parallel(effects, { limit: 2 }));
        assert.deepEqual(/** @type {any} */ (result).value, ['a', 'b', 'c']);
    });

    it('should keep paths tied to array position, not to completion order', async function () {
        // Two slots, and the second branch is the faster, so it finishes first. The trace lists it first,
        // and its path still names its place in the array.
        const meter = { inFlight: 0, peak: 0 };
        const effects = [tracked(meter, 'a', 20), tracked(meter, 'b', 1)];
        const { trace } = await recordEffect(Parallel(effects, { limit: 2 }));
        assert.deepEqual(
            trace.trace.map((e) => [e.path, e.result]),
            [
                ['0p1/0', 'b'],
                ['0p0/0', 'a'],
                ['0p', { cancelled: false, branches: 2, settled: false }]
            ]
        );
    });

    it('should run branches one after another, in array order, under a limit of 1', async function () {
        // The README translates a `for` loop into this, so the order branches start in is part of what
        // it promises, not only the order results come back in.
        const events = /** @type {string[]} */ ([]);
        const step = (/** @type {string} */ id, /** @type {number} */ ms) =>
            Command(function cmdStep() {
                events.push(`start ${id}`);
                return new Promise((resolve) =>
                    setTimeout(() => {
                        events.push(`end ${id}`);
                        resolve(id);
                    }, ms)
                );
            });
        // Descending durations, so any overlap or reordering would show.
        await runEffect(Parallel([step('a', 3), step('b', 2), step('c', 1)], { limit: 1 }));
        assert.deepEqual(events, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
    });

    it('should not start queued branches once one has failed', async function () {
        let started = 0;
        const counted = (/** @type {boolean} */ fail) =>
            Command(function cmdCounted() {
                started++;
                return fail ? Promise.reject(new Error('boom')) : Promise.resolve('ok');
            });
        const effects = [counted(true), counted(false), counted(false), counted(false)];
        const result = await runEffect(Parallel(effects, { limit: 1 }));
        assert.equal(result.type, 'Failure');
        assert.equal(started, 1, 'the branches behind the failure should never have started');
    });

    it('should refuse a limit that is not a positive integer as the Parallel is built', function () {
        for (const limit of [0, -1, 1.5, '3', null]) {
            assert.throws(() => Parallel([Success(1)], { limit: /** @type {any} */ (limit) }), {
                name: 'EffectTypeError',
                message: /Parallel 'limit' must be a positive integer, received/
            });
        }
    });

    it('should refuse a settled that is not true or false as the Parallel is built', function () {
        // `settled: 'false'` was truthy, so it ran the batch settled.
        for (const settled of ['false', 1, null]) {
            assert.throws(() => Parallel([Success(1)], { settled: /** @type {any} */ (settled) }), {
                name: 'EffectTypeError',
                message: /Parallel 'settled' must be true or false, received/
            });
        }
    });

    it('should hand settled branches to next as their own outcomes, in order', async function () {
        const effects = [
            Command(function cmdOk() {
                return Promise.resolve('a');
            }),
            Command(function cmdBoom() {
                return Promise.reject(new Error('boom'));
            }),
            Command(function cmdAlsoOk() {
                return Promise.resolve('c');
            })
        ];
        const result = await runEffect(Parallel(effects, { settled: true }));
        assert.equal(result.type, 'Success');
        assert.deepEqual(
            /** @type {any} */ (result).value.map((/** @type {any} */ o) => o.type),
            ['Success', 'Failure', 'Success']
        );
        const outcomes = /** @type {any[]} */ (result.value);
        assert.equal(outcomes[0].value, 'a');
        assert.equal(outcomes[1].error.message, 'boom');
        assert.equal(outcomes[2].value, 'c');
    });

    it('should let every settled branch finish rather than cancelling siblings', async function () {
        let finished = 0;
        const slow = () =>
            Command(function cmdSlow() {
                return new Promise((resolve) => setTimeout(() => resolve(++finished), 10));
            });
        const effects = [
            Command(function cmdFailsFast() {
                return Promise.reject(new Error('boom'));
            }),
            slow(),
            slow()
        ];
        const result = await runEffect(Parallel(effects, { settled: true }));
        assert.equal(result.type, 'Success');
        assert.equal(finished, 2, 'both slow branches should have run to completion');
    });

    it('should turn a thrown Command into that branch and not the whole Parallel', async function () {
        const effects = [
            effectPipe(
                () =>
                    Command(function cmdFirst() {
                        return Promise.resolve(1);
                    }),
                () =>
                    Command(function cmdThrows() {
                        throw new TypeError('unmodelled');
                    })
            )(null),
            Success('sibling')
        ];
        const result = await runEffect(Parallel(effects, { settled: true }));
        assert.equal(result.type, 'Success');
        const outcomes = /** @type {any[]} */ (result.value);
        assert.equal(outcomes[0].type, 'Failure');
        assert.equal(outcomes[0].error.message, 'unmodelled');
        assert.equal(outcomes[1].value, 'sibling');
    });

    it('should still let an EffectTypeError escape a settled Parallel', async function () {
        // A malformed flow is a bug, not a branch outcome; settled mode must not be where flow bugs
        // go quiet.
        const effects = [
            effectPipe(
                () =>
                    Command(function cmdFine() {
                        return Promise.resolve(1);
                    }),
                /** @type {any} */ (
                    function missingReturn() {
                        /* returns undefined */
                    }
                )
            )(null),
            Success('sibling')
        ];
        await assert.rejects(() => runEffect(Parallel(effects, { settled: true })), /missingReturn/);
    });

    it('should combine a limit with settled', async function () {
        const meter = { inFlight: 0, peak: 0 };
        const effects = [
            tracked(meter, 'a'),
            Command(function cmdBoom() {
                return Promise.reject(new Error('boom'));
            }),
            tracked(meter, 'c'),
            tracked(meter, 'd')
        ];
        const result = await runEffect(Parallel(effects, { limit: 2, settled: true }));
        assert.deepEqual(
            /** @type {any} */ (result).value.map((/** @type {any} */ o) => o.type),
            ['Success', 'Failure', 'Success', 'Success']
        );
        assert.ok(meter.peak <= 2);
    });

    it('should accept next alongside options', async function () {
        const effects = [Success(1), Success(2)];
        const result = await runEffect(
            Parallel(effects, (values) => Success(values.reduce((a, b) => a + b, 0)), { limit: 1 })
        );
        assert.deepEqual(result, Success(3));
    });

    it('should still read the options when next is passed as undefined or null', async function () {
        // A caller forwarding an absent next keeps its options. They were dropped, so a batch ran with no
        // limit and one failing branch cancelled the rest.
        for (const next of [undefined, null]) {
            const meter = { inFlight: 0, peak: 0 };
            const effects = [
                tracked(meter, 'a'),
                Command(function cmdBoom() {
                    return Promise.reject(new Error('boom'));
                }),
                tracked(meter, 'c'),
                tracked(meter, 'd')
            ];
            const result = await runEffect(Parallel(effects, /** @type {any} */ (next), { limit: 2, settled: true }));
            assert.equal(meter.peak, 2, `the limit should hold with next ${next}`);
            assert.deepEqual(
                /** @type {any} */ (result).value.map((/** @type {any} */ o) => o.type),
                ['Success', 'Failure', 'Success', 'Success']
            );
        }
    });

    it('should leave the existing two-argument forms alone', async function () {
        assert.deepEqual(await runEffect(Parallel([Success(1), Success(2)])), Success([1, 2]));
        assert.deepEqual(
            await runEffect(Parallel([Success(1), Success(2)], (values) => Success(values.join('-')))),
            Success('1-2')
        );
    });

    it('should replay a limited settled Parallel from its trace with no I/O', async function () {
        let calls = 0;
        const flow = () =>
            Parallel(
                [
                    Command(function cmdOne() {
                        calls++;
                        return Promise.resolve('one');
                    }),
                    Command(function cmdTwo() {
                        calls++;
                        return Promise.reject(new Error('two failed'));
                    })
                ],
                { limit: 1, settled: true }
            );
        const { result, trace } = await recordEffect(flow());
        const during = calls;
        const { result: replayed, unreached } = await replayEffect(flow(), trace);
        assert.equal(calls, during, 'replay must not execute a Command');
        assert.deepEqual(unreached, []);
        assert.deepEqual(
            /** @type {any} */ (replayed).value.map((/** @type {any} */ o) => o.type),
            /** @type {any} */ (result).value.map((/** @type {any} */ o) => o.type)
        );
    });
});

describe('Parallel decision failed', function () {
    beforeEach(() => configureEffect());

    /** The decision each Parallel's op returned, as an onStep hook sees it. */
    const decisionsOf = async (/** @type {any} */ flow) => {
        /** @type {any[]} */
        const decisions = [];
        const result = await runEffect(
            flow,
            {},
            {
                onStep: async (op, step) => {
                    const returned = await op();
                    if (step.type === 'Parallel') decisions.push(returned);
                    return returned;
                }
            }
        );
        return { result, decisions };
    };
    const ok = (/** @type {string} */ name) => Command(() => name, { name });
    const fails = (/** @type {string} */ name) =>
        Command(
            () => name,
            () => Failure(name),
            { name }
        );
    const throws = (/** @type {string} */ name) =>
        Command(
            () => {
                throw new Error(name);
            },
            { name }
        );

    it("should list a settled Parallel's failed branches in array order, a thrown Command's among them", async function () {
        const { result, decisions } = await decisionsOf(
            Parallel([fails('a'), ok('b'), throws('c'), ok('d')], { settled: true })
        );
        assert.equal(result.type, 'Success');
        assert.deepEqual(decisions, [{ cancelled: false, branches: 4, settled: true, failed: [0, 2] }]);
    });

    it('should leave failed out when no branch failed, and from a Parallel that is not settled', async function () {
        const settled = await decisionsOf(Parallel([ok('a'), ok('b')], { settled: true }));
        assert.deepEqual(settled.decisions, [{ cancelled: false, branches: 2, settled: true }]);
        const failFast = await decisionsOf(Parallel([ok('a'), fails('b')]));
        assert.deepEqual(failFast.decisions, [{ cancelled: true, branch: 1, branches: 2, settled: false }]);
        const stopped = await decisionsOf(
            Parallel([fails('a'), fails('b')], { settled: true, stopIf: (/** @type {any} */ e) => e === 'b' })
        );
        assert.deepEqual(
            stopped.decisions,
            [{ cancelled: true, branch: 1, branches: 2, settled: true, failed: [0, 1], asked: [0, 1], cut: [] }],
            'and list them for a batch stopIf stopped, since next gets them'
        );
    });

    it('should replay a trace whose failed no longer matches, since a replay does not check it', async function () {
        // failed reports what the branches computed, and a replay proves the Commands, not what the flow computes.
        const flow = (/** @type {boolean} */ strict) =>
            effectPipe(() =>
                Parallel(
                    [
                        Command(
                            () => 0,
                            (/** @type {number} */ n) => (strict && n === 0 ? Failure('zero') : Success(n)),
                            { name: 'cmdCount' }
                        )
                    ],
                    { settled: true }
                )
            );
        const { trace } = await recordEffect(flow(true)('in'));
        assert.deepEqual(trace.trace.find((e) => e.command === 'Parallel')?.result, {
            cancelled: false,
            branches: 1,
            settled: true,
            failed: [0]
        });
        const { result, unreached } = await replayEffect(flow(false)('in'), trace);
        assert.equal(result.type, 'Success');
        assert.deepEqual(unreached, []);
    });
});

describe('Parallel stopIf', function () {
    beforeEach(() => configureEffect());

    /** A branch that fails with `error` after `ms`, as a Command whose `next` returns the Failure. */
    const failsWith = (/** @type {any} */ error, ms = 0) =>
        Command(
            () => new Promise((resolve) => setTimeout(resolve, ms)),
            () => Failure(error),
            { name: `cmdFail_${error.code ?? error}` }
        );
    /** A branch that succeeds after `ms`, or rejects at once when its signal fires, as fetch does. */
    const slow = (/** @type {string} */ value, /** @type {number} */ ms, /** @type {string[]} */ log) =>
        Command(
            (/** @type {AbortSignal | undefined} */ signal) =>
                new Promise((resolve, reject) => {
                    const timer = setTimeout(() => (log.push(value), resolve(value)), ms);
                    signal?.addEventListener('abort', () => (clearTimeout(timer), reject(new Error('aborted'))), {
                        once: true
                    });
                }),
            undefined,
            { name: `cmdSlow_${value}` }
        );
    const fatal = (/** @type {any} */ error) => error?.code === 'auth_expired';

    /** Each outcome's value, or its error's code, name or message, whichever says most. */
    const brief = (/** @type {any[]} */ outcomes) =>
        outcomes.map(({ type, value, error }) => {
            if (type === 'Success') return value;
            return error.code ?? (error.name === 'Error' ? error.message : (error.name ?? error));
        });

    it('should cancel the others on a failure stopIf accepts, and hand next every outcome', async function () {
        /** @type {string[]} */
        const log = [];
        const flow = Parallel(
            [
                Success('a'),
                failsWith({ code: 'not_found' }),
                failsWith({ code: 'auth_expired' }, 5),
                slow('d', 200, log),
                slow('e', 0, log)
            ],
            (outcomes) => Success(brief(outcomes)),
            { limit: 2, settled: true, stopIf: fatal }
        );
        assert.deepEqual(
            await runEffect(flow),
            Success(['a', 'not_found', 'auth_expired', 'aborted', 'ParallelCancelled']),
            'what finished is kept, a call cut short is what it threw, and a branch never started was cancelled'
        );
        assert.deepEqual(log, [], 'the running branch was cancelled, and the waiting one never started');
    });

    it('should keep the value of a branch whose last Command was running when the batch stopped', async function () {
        const ignoresSignal = Command(() => new Promise((resolve) => setTimeout(() => resolve('b'), 10)), undefined, {
            name: 'cmdSaves'
        });
        const twoSteps = effectPipe(
            () => ignoresSignal,
            () => Command(() => 'second', undefined, { name: 'cmdSecond' })
        );
        const { result } = await recordEffect(
            Parallel(
                [failsWith({ code: 'auth_expired' }), ignoresSignal, twoSteps(null)],
                (outcomes) => Success(brief(outcomes)),
                { settled: true, stopIf: fatal }
            )
        );
        assert.deepEqual(result, Success(['auth_expired', 'b', 'ParallelCancelled']));
    });

    it('should let next end the flow on a stopped batch, and later steps run when it does not', async function () {
        const batch = (/** @type {(outcomes: any[]) => any} */ next) =>
            effectPipe(
                () => Parallel([failsWith({ code: 'auth_expired' })], next, { settled: true, stopIf: fatal }),
                (value) => Success(`then ${value}`)
            )(null);
        assert.deepEqual(await runEffect(batch(([only]) => only)), Failure({ code: 'auth_expired' }));
        assert.deepEqual(await runEffect(batch(() => Success('report'))), Success('then report'));
    });

    it('should collect a failure stopIf refuses, asking it with the error and the branch index', async function () {
        /** @type {[any, number][]} */
        const asked = [];
        const flow = Parallel([Success('a'), failsWith({ code: 'not_found' }), Success('c')], {
            settled: true,
            stopIf: (error, index) => (asked.push([error, index]), fatal(error))
        });
        const result = await runEffect(flow);
        assert.deepEqual(
            /** @type {any} */ (result).value.map((/** @type {any} */ o) => o.type),
            ['Success', 'Failure', 'Success']
        );
        assert.deepEqual(asked, [[{ code: 'not_found' }, 1]], 'stopIf is asked only about failures');
    });

    it('should hand stopIf what a Command threw', async function () {
        /** @type {any[]} */
        const asked = [];
        const flow = Parallel(
            [
                Command(function cmdThrows() {
                    throw Object.assign(new Error('Unauthorized'), { status: 401 });
                })
            ],
            { settled: true, stopIf: (/** @type {any} */ error) => (asked.push(error), error.status === 401) }
        );
        const [outcome] = /** @type {any} */ (await runEffect(flow)).value;
        assert.equal(outcome.type, 'Failure');
        assert.equal(outcome.error.message, 'Unauthorized');
        assert.equal(asked.length, 1);
        assert.equal(asked[0].status, 401);
    });

    it('should not ask stopIf about a branch that failed after the batch stopped', async function () {
        /** @type {number[]} */
        const asked = [];
        /** @type {string[]} */
        const log = [];
        const flow = Parallel([failsWith({ code: 'auth_expired' }), slow('b', 200, log)], {
            settled: true,
            stopIf: (error, index) => (asked.push(index), fatal(error))
        });
        assert.deepEqual(brief(/** @type {any} */ (await runEffect(flow)).value), ['auth_expired', 'aborted']);
        assert.deepEqual(asked, [0]);
    });

    it('should not have an enclosing Retry try a stopped batch again, since the batch succeeded', async function () {
        let calls = 0;
        const flaky = Command(function cmdFlaky() {
            calls++;
            throw Object.assign(new Error('Unauthorized'), { status: 401 });
        });
        const flow = Retry(
            Parallel([flaky], { settled: true, stopIf: (/** @type {any} */ error) => error.status === 401 }),
            { retries: 1, delay: 0 }
        );
        assert.equal((await runEffect(flow)).type, 'Success');
        assert.equal(calls, 1);
    });

    it('should replay a cancelled branch as cancelled where it ran no Command to show it', async function () {
        // The trace holds no entry such a branch could be missing, so the decision says where each was cut.
        const opened = Command(() => 'opened', undefined, { name: 'cmdOpen' });
        const pure = {
            ask: () => Ask(() => Success('read')),
            retry: () => Retry(Ask(() => Success('read'))),
            undo: () =>
                Undo(
                    Ask(() => Success('read')),
                    () => Success(null)
                ),
            // Cancelled between its Command and the Ask after it.
            later: () =>
                effectPipe(
                    () => Command(() => new Promise((r) => setTimeout(() => r('b'), 5)), undefined, { name: 'cmdB' }),
                    () => Ask(() => Success('read'))
                )(null),
            // Its first attempt fails once the batch has stopped, so retryIf is never asked.
            gaveUp: () =>
                Retry(
                    Command(() => new Promise((_, no) => setTimeout(() => no(new Error('late')), 5)), undefined, {
                        name: 'cmdLate'
                    }),
                    { retries: 1, delay: 0, retryIf: () => false }
                ),
            // Its fallback runs no Command either.
            fallback: () =>
                Retry(
                    Command(() => new Promise((_, no) => setTimeout(() => no(new Error('late')), 5)), undefined, {
                        name: 'cmdLate'
                    }),
                    { retries: 1, delay: 0, onExhausted: () => Success('fell back') }
                ),
            nested: () => Parallel([Ask(() => Success('read'))], { settled: true })
        };
        for (const [kind, branch] of Object.entries(pure)) {
            const flow = () =>
                Parallel([failsWith({ code: 'auth_expired' }), branch(), opened], (o) => Success(brief(o)), {
                    limit: ['later', 'gaveUp', 'fallback'].includes(kind) ? 2 : 1,
                    settled: true,
                    stopIf: fatal
                });
            const { result, trace } = await recordEffect(flow());
            assert.deepEqual(result, Success(['auth_expired', 'ParallelCancelled', 'ParallelCancelled']), kind);
            const replay = await replayEffect(flow(), JSON.parse(JSON.stringify(trace)), { context: {} });
            assert.deepEqual(replay.result, result, kind);
            assert.equal(replay.changed, null, kind);
            assert.deepEqual(replay.unreached, [], kind);
        }
    });

    it('should replay a fallback the stop kept from starting as cancelled', async function () {
        const flow = () => {
            let attempt = 0;
            const late = Command(
                () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), attempt++ ? 30 : 0)),
                undefined,
                { name: 'cmdLate' }
            );
            const branch = Retry(late, { retries: 1, delay: 0, onExhausted: () => Ask(() => Success('fell back')) });
            return Parallel([failsWith({ code: 'auth_expired' }, 15), branch], (o) => Success(brief(o)), {
                settled: true,
                stopIf: fatal
            });
        };
        const { result, trace } = await recordEffect(flow());
        assert.deepEqual(result, Success(['auth_expired', 'ParallelCancelled']));
        const decision = /** @type {any} */ (trace.trace.find((e) => e.command === 'Parallel')?.result);
        assert.deepEqual(decision.cut, ['0p1/0rf/']);
        assert.deepEqual((await replayEffect(flow(), trace, { context: {} })).result, result);
    });

    it('should record only its own cuts, and none for a batch an enclosing Parallel cancelled', async function () {
        const stopped = () =>
            Parallel([failsWith({ code: 'auth_expired' }), Ask()], { limit: 1, settled: true, stopIf: fatal });
        const { trace } = await recordEffect(effectPipe(stopped, stopped)(null));
        const decisions = trace.trace.filter((entry) => entry.command === 'Parallel').map((entry) => entry.result);
        assert.deepEqual(
            decisions.map((decision) => /** @type {any} */ (decision).cut),
            [['0p1/0'], ['1p1/0']]
        );
        const inner = Parallel([failsWith('missing'), slow('b', 200, [])], { settled: true, stopIf: fatal });
        const outer = await recordEffect(Parallel([inner, failsWith('refused', 10)]));
        const cancelled = outer.trace.trace.find((entry) => entry.path === '0p0/0p');
        assert.deepEqual(cancelled?.result, { cancelled: true, branch: null, branches: 2, settled: true });
    });

    it('should not replay a branch a hook vetoed as one the stop cancelled', async function () {
        // A veto leaves no entry, and next got the veto's error, so the replay cannot know it and has to say so.
        const vetoed = Command(() => 'a', undefined, { name: 'cmdVetoed' });
        const flow = () =>
            Parallel([vetoed, failsWith({ code: 'auth_expired' })], (o) => Success(brief(o)), {
                limit: 1,
                settled: true,
                stopIf: fatal
            });
        configureEffect({
            onBeforeCommand: (command) => {
                if (command === vetoed) throw new Error('not allowed');
            }
        });
        const { result, trace } = await recordEffect(flow());
        configureEffect();
        assert.deepEqual(result, Success(['not allowed', 'auth_expired']));
        const replay = /** @type {any} */ (await replayEffect(flow(), trace));
        assert.equal(replay.result.error?.name, 'ReplayError');
        assert.match(replay.result.error.message, /onBeforeCommand hook vetoed/);
    });

    it('should reject the run when stopIf throws, cancelling the others and waiting for every branch to settle', async function () {
        let finished = false;
        // Ignores its signal, so the Parallel has to wait for it.
        const unstoppable = Command(
            () => new Promise((resolve) => setTimeout(() => resolve((finished = true)), 10)),
            undefined,
            { name: 'cmdUnstoppable' }
        );
        /** @type {string[]} */
        const log = [];
        const flow = Parallel([failsWith('missing'), unstoppable, slow('c', 200, log)], {
            settled: true,
            stopIf: () => {
                throw new Error('stopIf bug');
            }
        });
        await assert.rejects(() => runEffect(flow), /stopIf bug/);
        assert.equal(finished, true);
        assert.deepEqual(log, [], 'a throw from stopIf cancels the others, as a throw in a branch does');
    });

    it('should reject the run when stopIf answers anything but true or false', async function () {
        const flow = Parallel([failsWith('missing')], {
            settled: true,
            stopIf: /** @type {any} */ (() => 'yes')
        });
        await assert.rejects(() => runEffect(flow), {
            name: 'EffectTypeError',
            message:
                /Parallel's stopIf must return true or false for branch 0's failure, and it returned the string "yes"/
        });
    });

    it('should refuse stopIf without settled: true, and one that is not a function, as the Parallel is built', function () {
        for (const options of [{ stopIf: fatal }, { settled: false, stopIf: fatal }]) {
            assert.throws(() => Parallel([Success(1)], /** @type {any} */ (options)), {
                name: 'EffectTypeError',
                message: /Parallel's stopIf needs settled: true/
            });
        }
        assert.throws(() => Parallel([Success(1)], { settled: true, stopIf: /** @type {any} */ (true) }), {
            name: 'EffectTypeError',
            message: /Parallel 'stopIf' must be a function that returns whether a failure stops the batch, received/
        });
        assert.doesNotThrow(() => Parallel([Success(1)], { settled: true, stopIf: undefined }));
    });

    it('should record which branch stopped the batch, and replay it with no I/O', async function () {
        let calls = 0;
        const counted = (/** @type {string} */ name, /** @type {any} */ error = undefined) =>
            Command(() => (calls++, name), error === undefined ? undefined : () => Failure(error), { name });
        const flow = () =>
            Parallel([counted('cmdA', 'missing'), counted('cmdB', { code: 'auth_expired' }), counted('cmdC')], {
                limit: 1,
                settled: true,
                stopIf: fatal
            });
        const { result, trace } = await recordEffect(flow());
        assert.deepEqual(brief(/** @type {any} */ (result).value), ['missing', 'auth_expired', 'ParallelCancelled']);
        const decision = trace.trace.find((entry) => entry.command === 'Parallel');
        assert.deepEqual(decision?.result, {
            cancelled: true,
            branch: 1,
            branches: 3,
            settled: true,
            failed: [0, 1, 2],
            asked: [0, 1],
            cut: ['0p2/0']
        });
        const during = calls;
        const replay = await replayEffect(flow(), JSON.parse(JSON.stringify(trace)));
        assert.equal(calls, during, 'a replay executes no Command');
        assert.deepEqual(brief(/** @type {any} */ (replay.result).value), brief(/** @type {any} */ (result).value));
        assert.deepEqual(replay.unreached, []);
        assert.equal(replay.changed, null);
    });
});
