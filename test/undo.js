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
    commandName
} from '../index.js';

/** Commands that log their name when called, so a test asserts what ran and in what order. */
const track = () => {
    /** @type {string[]} */
    const log = [];
    const ok = (/** @type {string} */ name, /** @type {any} */ value = name) =>
        Command(async () => (log.push(name), value), { name });
    const throws = (/** @type {string} */ name) =>
        Command(
            async () => {
                log.push(name);
                throw new Error(name);
            },
            { name }
        );
    const refuses = (/** @type {string} */ name) =>
        Command(
            async () => (log.push(name), name),
            () => Failure(`${name} refused`),
            { name }
        );
    return { log, ok, throws, refuses };
};

describe('Undo: the node', function () {
    beforeEach(() => configureEffect());

    it('should build plain data a test can walk with no I/O', () => {
        const t = track();
        const node = Undo(t.ok('holdSeat'), () => t.ok('releaseSeat'));
        assert.equal(node.type, 'Undo');
        assert.equal(commandName(/** @type {any} */ (node.effect)), 'holdSeat');
        assert.equal(commandName(node.undo(undefined, undefined)), 'releaseSeat');
        assert.deepEqual(node.next('s1'), Success('s1'));
        assert.deepEqual(t.log, []);
    });
    it('should pass the step value on and run the step under its d/ path', async () => {
        const t = track();
        /** @type {string[]} */ const paths = [];
        const flow = effectPipe(
            () => Undo(t.ok('holdSeat', 's1'), () => t.ok('releaseSeat')),
            (s) => Success(`${s}!`)
        );
        const result = await runEffect(
            flow(null),
            {},
            {
                onStep: async (n, ty, op, path) => (paths.push(path), await op())
            }
        );
        assert.deepEqual(result, Success('s1!'));
        assert.deepEqual(paths, ['0d/0']);
        assert.deepEqual(t.log, ['holdSeat']);
    });
    it('should refuse a missing undo, a non-Effect step and a third argument as EffectTypeErrors', () => {
        const makers = [
            // @ts-expect-error a missing undo
            () => Undo(Success(1)),
            // @ts-expect-error a step that is not an Effect
            () => Undo(1, () => Success(1)),
            () =>
                Undo(
                    Success(1),
                    () => Success(1),
                    // @ts-expect-error a third argument
                    () => {}
                )
        ];
        for (const make of makers) {
            assert.throws(make, (/** @type {any} */ e) => e.name === 'EffectTypeError' && /Undo/.test(e.message));
        }
    });
    it('should work as a step in a generator flow', async () => {
        const t = track();
        const flow = effectGen(function* () {
            const s = yield* step(Undo(t.ok('holdSeat', 's1'), () => t.ok('releaseSeat')));
            return Success(s);
        });
        assert.deepEqual(await runEffect(flow(null)), Success('s1'));
    });
});

describe("Undo: the run's boundary", function () {
    beforeEach(() => configureEffect());

    it('should run undos latest first when the run ends in a returned Failure', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => Undo(t.ok('b'), () => t.ok('ub')),
            () => t.refuses('c')
        );
        assert.deepEqual(await runEffect(flow(null)), Failure('c refused'));
        assert.deepEqual(t.log, ['a', 'b', 'c', 'ub', 'ua']);
    });
    it('should drop every undo when the run succeeds', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => Undo(t.ok('b'), () => t.ok('ub')),
            () => t.ok('c')
        );
        assert.deepEqual(await runEffect(flow(null)), Success('c'));
        assert.deepEqual(t.log, ['a', 'b', 'c']);
    });
    it('should undo a step that threw, since the call may have gone through', async () => {
        const t = track();
        const result = await runEffect(Undo(t.throws('a'), () => t.ok('ua')));
        assert.equal(result.type, 'Failure');
        assert.ok(result.type === 'Failure' && result.error instanceof Error && result.error.message === 'a');
        assert.deepEqual(t.log, ['a', 'ua']);
    });
    it('should hand the undo the value on success and the Failure on failure', async () => {
        const t = track();
        /** @type {any[]} */ const seen = [];
        const undo = (/** @type {any} */ value, /** @type {any} */ failure) => (
            seen.push({ value, failure }),
            t.ok('u')
        );
        await runEffect(
            effectPipe(
                () => Undo(t.ok('a'), undo),
                () => t.refuses('c')
            )(null)
        );
        await runEffect(Undo(t.refuses('a'), undo));
        await runEffect(Undo(t.throws('a'), undo));
        assert.deepEqual(seen, [
            { value: 'a', failure: undefined },
            { value: undefined, failure: Failure('a refused') },
            { value: undefined, failure: Failure(new Error('a')) }
        ]);
    });
    it('should keep running the other undos after one fails', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => Undo(t.ok('b'), () => t.refuses('ub')),
            () => t.refuses('c')
        );
        assert.deepEqual(await runEffect(flow(null)), Failure('c refused'));
        assert.deepEqual(t.log, ['a', 'b', 'c', 'ub', 'ua']);
    });
    it("should undo nothing when a step's next throws", async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => {
                throw new Error('step bug');
            }
        );
        await assert.rejects(runEffect(flow(null)), /step bug/);
        assert.deepEqual(t.log, ['a']);
    });
    it("should reject at once when an undo's own code throws, leaving the rest", async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () =>
                Undo(t.ok('b'), () => {
                    throw new Error('bug');
                }),
            () => t.refuses('c')
        );
        await assert.rejects(runEffect(flow(null)), /bug/);
        assert.deepEqual(t.log, ['a', 'b', 'c']);
    });
    it("should reject when an undo reads its failed step's value", async () => {
        const t = track();
        const flow = Undo(t.refuses('a'), (/** @type {any} */ held) => t.ok(held.id));
        await assert.rejects(runEffect(flow), TypeError);
        assert.deepEqual(t.log, ['a']);
    });
    it("should reject with an EffectTypeError naming Undo's undo when the undo returns nothing", async () => {
        const t = track();
        const flow = Undo(
            t.refuses('a'),
            // @ts-expect-error an undo that forgets to return
            () => {
                t.ok('ua');
            }
        );
        await assert.rejects(
            runEffect(flow),
            (/** @type {any} */ e) => e.name === 'EffectTypeError' && /Undo's undo/.test(e.message)
        );
        assert.deepEqual(t.log, ['a']);
    });
    it('should undo only its own run when one flow tree runs twice at once', async () => {
        const t = track();
        /** @typedef {{ id: number }} Run */
        /** @type {number[]} */ const undone = [];
        // One tree, built once, as a module-level flow is.
        const tree = effectPipe(
            () => Undo(t.ok('a'), () => Ask((/** @type {Run} */ ctx) => (undone.push(ctx.id), Success(null)))),
            () => Ask((/** @type {Run} */ ctx) => (ctx.id === 2 ? t.refuses('c') : t.ok('c')))
        )(null);
        const [first, second] = await Promise.all([runEffect(tree, { id: 1 }), runEffect(tree, { id: 2 })]);
        assert.deepEqual(first, Success('c'));
        assert.deepEqual(second, Failure('c refused'));
        assert.deepEqual(undone, [2]);
    });
    it("should run a generator flow's finally before the run's undos", async () => {
        const t = track();
        const flow = effectGen(function* () {
            try {
                yield* step(Undo(t.ok('a'), () => t.ok('ua')));
                yield* step(t.refuses('b'));
            } finally {
                t.log.push('finally');
            }
            return Success(null);
        });
        assert.equal((await runEffect(flow(null))).type, 'Failure');
        assert.deepEqual(t.log, ['a', 'b', 'finally', 'ua']);
    });
    it('should leave the Failure unchanged whatever the undos return', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua', 'ignored')),
            () => t.refuses('c')
        );
        assert.deepEqual(await runEffect(flow(null)), Failure('c refused'));
        assert.deepEqual(t.log, ['a', 'c', 'ua']);
    });
});

describe('Undo: units', function () {
    beforeEach(() => configureEffect());

    it("should replace the undos inside a unit with the unit's own undo when it succeeds", async () => {
        const t = track();
        const unit = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => Undo(t.ok('b'), () => t.ok('ub'))
        );
        const flow = effectPipe(
            () => Undo(unit(null), () => t.ok('uUnit')),
            () => t.refuses('c')
        );
        assert.equal((await runEffect(flow(null))).type, 'Failure');
        assert.deepEqual(t.log, ['a', 'b', 'c', 'uUnit']);
    });
    it("should run the unit's inner undos and then its own when its step fails", async () => {
        const t = track();
        const unit = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('b')
        );
        assert.equal((await runEffect(Undo(unit(null), () => t.ok('uUnit')))).type, 'Failure');
        assert.deepEqual(t.log, ['a', 'b', 'ua', 'uUnit']);
    });
    it('should make a unit final with Undo(unit, () => Success(null))', async () => {
        const t = track();
        const flow = effectPipe(
            () =>
                Undo(
                    Undo(t.ok('a'), () => t.ok('ua')),
                    () => Success(null)
                ),
            () => t.refuses('c')
        );
        assert.equal((await runEffect(flow(null))).type, 'Failure');
        assert.deepEqual(t.log, ['a', 'c']);
    });
    it("should run an undo's own undos when it fails partway, and drop them when it succeeds", async () => {
        for (const [last, expected] of /** @type {const} */ ([
            ['refuses', ['a', 'c', 'u1', 'u2', 'uu1']],
            ['ok', ['a', 'c', 'u1', 'u2']]
        ])) {
            const t = track();
            const undo = effectPipe(
                () => Undo(t.ok('u1'), () => t.ok('uu1')),
                () => t[last]('u2')
            );
            const flow = effectPipe(
                () => Undo(t.ok('a'), () => undo(null)),
                () => t.refuses('c')
            );
            assert.deepEqual(await runEffect(flow(null)), Failure('c refused'));
            assert.deepEqual(t.log, expected);
        }
    });
});

describe('Undo: reporting a failed undo', function () {
    beforeEach(() => configureEffect());

    /** Runs a flow with a listener that collects what it is told. */
    const reported = async (/** @type {any} */ flow, /** @type {any} */ ctx = { id: 1 }) => {
        /** @type {any[]} */
        const reports = [];
        const result = await runEffect(flow, ctx, {
            onUndoFailed: (failure, context) => {
                reports.push([failure, context]);
            }
        });
        return { reports, result };
    };

    it('should report an undo that is a Command with its name, path and error', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.throws('ua')),
            () => t.refuses('b')
        );
        const { reports, result } = await reported(flow(null));
        assert.deepEqual(reports, [[{ name: 'ua', path: '0u/', error: new Error('ua') }, { id: 1 }]]);
        assert.deepEqual(result, Failure('b refused'));
    });
    it('should name the Command a pipeline undo was running', async () => {
        const t = track();
        const flow = effectPipe(
            () =>
                Undo(t.ok('a'), () =>
                    effectPipe(
                        () => t.ok('u1'),
                        () => t.refuses('u2')
                    )(null)
                ),
            () => t.refuses('b')
        );
        const { reports } = await reported(flow(null));
        assert.equal(reports.length, 1);
        assert.equal(reports[0][0].name, 'u2');
    });
    it("should report 'undo' for an undo that is a pure Failure", async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => Failure('nope')),
            () => t.refuses('b')
        );
        const { reports } = await reported(flow(null));
        assert.deepEqual(
            reports.map((r) => r[0]),
            [{ name: 'undo', path: '0u/', error: 'nope' }]
        );
    });
    it('should report a Retry undo once, after its attempts', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => Retry(t.throws('ua'), { retries: 2, delay: 0 })),
            () => t.refuses('b')
        );
        const { reports } = await reported(flow(null));
        assert.equal(reports.length, 1);
        assert.equal(reports[0][0].error.retryExhausted, true);
        assert.deepEqual(t.log, ['a', 'b', 'ua', 'ua', 'ua']);
    });
    it('should tell two failures of one Command apart by path', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.throws('u')),
            () => Undo(t.ok('b'), () => t.throws('u')),
            () => t.refuses('c')
        );
        const { reports } = await reported(flow(null));
        assert.deepEqual(
            reports.map((r) => r[0].path),
            ['1u/', '0u/']
        );
    });
    it('should report nothing when the undo succeeds', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('b')
        );
        const { reports } = await reported(flow(null));
        assert.deepEqual(reports, []);
    });
    it('should reject the run when onUndoFailed throws', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.throws('ua')),
            () => t.refuses('b')
        );
        await assert.rejects(
            runEffect(
                flow(null),
                {},
                {
                    onUndoFailed: () => {
                        throw new Error('listener bug');
                    }
                }
            ),
            /listener bug/
        );
    });
});

describe('Undo: hooks', function () {
    beforeEach(() => configureEffect());

    it('should let a veto hook stop forward steps but let an undo through', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('hold'), () => t.ok('release')),
            () => t.ok('charge')
        );
        const result = await runEffect(
            flow(null),
            {},
            {
                onBeforeCommand: (cmd, ctx, step) => {
                    if (!step?.undo && commandName(cmd) === 'charge') throw new Error('breaker open');
                }
            }
        );
        assert.deepEqual(result, Failure(new Error('breaker open')));
        assert.deepEqual(t.log, ['hold', 'release']);
    });
    it('should count a veto of an undo as a failed undo', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('hold'), () => t.ok('release')),
            () => t.refuses('charge')
        );
        /** @type {any[]} */
        const reports = [];
        await runEffect(
            flow(null),
            {},
            {
                onBeforeCommand: (cmd, ctx, step) => {
                    if (step?.undo) throw new Error('vetoed');
                },
                onUndoFailed: (failure) => {
                    reports.push(failure);
                }
            }
        );
        assert.deepEqual(reports, [{ name: 'release', path: '0u/', error: new Error('vetoed') }]);
        assert.deepEqual(t.log, ['hold', 'charge']);
    });
    it('should pass step on through every onBeforeCommand layer', async () => {
        const t = track();
        /** @type {any[]} */
        const seen = [];
        configureEffect({ onBeforeCommand: (cmd, ctx, step) => void seen.push(step) });
        await runEffect(
            Undo(t.ok('a'), () => t.ok('ua')),
            {},
            { onBeforeCommand: (cmd, ctx, step) => void seen.push(step) }
        );
        assert.equal(seen.length, 2);
        assert.deepEqual(seen[0], { attempts: [], branches: [], meta: { name: 'a' } });
        assert.deepEqual(seen[1], seen[0]);
    });
});

describe('Undo: Retry', function () {
    beforeEach(() => configureEffect());

    /** A Command that throws the first time it is called and succeeds after. */
    const flaky = (/** @type {string[]} */ log, /** @type {string} */ name) => {
        let calls = 0;
        return Command(
            async () => {
                log.push(name);
                if (calls++ === 0) throw new Error(name);
                return name;
            },
            { name }
        );
    };

    it('should undo a failed attempt before trying the unit again', async () => {
        const t = track();
        const b = flaky(t.log, 'b');
        const unit = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => b
        );
        const result = await runEffect(Retry(unit(null), { retries: 2, delay: 0 }));
        assert.deepEqual(result, Success('b'));
        assert.deepEqual(t.log, ['a', 'b', 'ua', 'a', 'b']);
    });
    it("should decide on the attempt's error whatever its undos did", async () => {
        const t = track();
        /** @type {any[]} */ const asked = [];
        const b = flaky(t.log, 'b');
        const unit = effectPipe(
            () => Undo(t.ok('a'), () => t.refuses('ua')),
            () => b
        );
        const result = await runEffect(
            Retry(unit(null), {
                retries: 2,
                delay: 0,
                retryIf: (error) => (asked.push(error), true)
            })
        );
        assert.deepEqual(result, Success('b'));
        assert.deepEqual(asked, [new Error('b')]);
    });
    it("should hand a successful attempt's undos to the run", async () => {
        const t = track();
        const flow = effectPipe(
            () => Retry(Undo(t.ok('a'), () => t.ok('ua'))),
            () => t.refuses('c')
        );
        assert.equal((await runEffect(flow(null))).type, 'Failure');
        assert.deepEqual(t.log, ['a', 'c', 'ua']);
    });
    it("should keep the fallback's work and undo each failed attempt", async () => {
        for (const later of [false, true]) {
            const t = track();
            const retry = Retry(
                effectPipe(
                    () => Undo(t.ok('a'), () => t.ok('ua')),
                    () => t.throws('b')
                )(null),
                { retries: 1, delay: 0, onExhausted: () => Undo(t.ok('cached'), () => t.ok('uncache')) }
            );
            const flow = later
                ? effectPipe(
                      () => retry,
                      () => t.refuses('z')
                  )(null)
                : retry;
            const result = await runEffect(flow);
            if (later) {
                assert.equal(result.type, 'Failure');
                assert.deepEqual(t.log, ['a', 'b', 'ua', 'a', 'b', 'ua', 'cached', 'z', 'uncache']);
            } else {
                assert.deepEqual(result, Success('cached'));
                assert.deepEqual(t.log, ['a', 'b', 'ua', 'a', 'b', 'ua', 'cached']);
            }
        }
    });
    it('should report a failed undo in an attempt the next attempt recovers from', async () => {
        const t = track();
        /** @type {any[]} */ const reports = [];
        const b = flaky(t.log, 'b');
        const unit = effectPipe(
            () => Undo(t.ok('a'), () => t.refuses('ua')),
            () => b
        );
        const result = await runEffect(
            Retry(unit(null), { retries: 1, delay: 0 }),
            {},
            { onUndoFailed: (failure) => void reports.push(failure.path) }
        );
        assert.deepEqual(result, Success('b'));
        assert.deepEqual(reports, ['0r0/0u/']);
    });
    it('should compose Undo(Retry(c), u) and Retry(Undo(c, u))', async () => {
        for (const make of [
            (/** @type {any} */ t) => Undo(Retry(t.ok('c'), { delay: 0 }), () => t.ok('u')),
            (/** @type {any} */ t) =>
                Retry(
                    Undo(t.ok('c'), () => t.ok('u')),
                    { delay: 0 }
                )
        ]) {
            const t = track();
            const flow = effectPipe(
                () => make(t),
                () => t.refuses('z')
            );
            assert.equal((await runEffect(flow(null))).type, 'Failure');
            assert.deepEqual(t.log, ['c', 'z', 'u']);
        }
    });
    it('should hand the undo the exhaustion after a Retry gave up, and the error onExhausted returned', async () => {
        const t = track();
        /** @type {any[]} */ const seen = [];
        const undo = (/** @type {any} */ v, /** @type {any} */ f) => (seen.push(f), t.ok('u'));
        await runEffect(Undo(Retry(t.throws('charge'), { retries: 1, delay: 0 }), undo));
        assert.equal(seen[0].error.retryExhausted, true);
        assert.equal(seen[0].error.lastError.message, 'charge');
        await runEffect(
            Undo(
                Retry(t.throws('charge'), { retries: 1, delay: 0, onExhausted: () => Failure({ code: 'declined' }) }),
                undo
            )
        );
        assert.deepEqual(seen[1].error, { code: 'declined' });
    });
    it('should undo an attempt that returns a Failure before the Failure leaves it', async () => {
        const t = track();
        const unit = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('b')
        );
        const flow = effectGen(function* () {
            try {
                yield* step(Retry(unit(null), { delay: 0 }));
            } finally {
                t.log.push('finally');
            }
            return Success(null);
        });
        assert.equal((await runEffect(flow(null))).type, 'Failure');
        assert.deepEqual(t.log, ['a', 'b', 'ua', 'finally']);
    });
    it('should undo every attempt when the Retry is exhausted with no onExhausted', async () => {
        const t = track();
        const unit = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.throws('b')
        );
        const result = await runEffect(Retry(unit(null), { retries: 1, delay: 0 }));
        assert.equal(result.type, 'Failure');
        assert.deepEqual(t.log, ['a', 'b', 'ua', 'a', 'b', 'ua']);
    });
});

describe('Undo: Parallel', function () {
    beforeEach(() => configureEffect());

    /** A promise the test resolves, to fix an interleaving without timers. */
    const gate = () => {
        /** @type {() => void} */
        let open = () => {};
        /** @type {Promise<void>} */
        const opened = new Promise((resolve) => {
            open = () => resolve();
        });
        return { opened, open };
    };

    /** Resolves once `signal`, a branch's, is aborted. */
    const cancelled = (/** @type {AbortSignal | undefined} */ signal) =>
        new Promise((resolve) => {
            assert.ok(signal, 'a branch Command receives its signal');
            if (signal.aborted) resolve(undefined);
            else signal.addEventListener('abort', () => resolve(undefined), { once: true });
        });

    /** A branch's Command that returns, or with `refuse` fails, only once its branch has been cancelled. */
    const afterCancel = (/** @type {string[]} */ log, /** @type {string} */ name, refuse = false) =>
        Command(
            async (/** @type {AbortSignal | undefined} */ signal) => {
                await cancelled(signal);
                log.push(name);
                return name;
            },
            refuse ? () => Failure(`${name} refused`) : undefined,
            { name }
        );

    /** Call configuration that logs 'settled' once each Parallel has returned its decision. */
    const markSettled = (/** @type {string[]} */ log) => ({
        onStep: async (
            /** @type {string} */ name,
            /** @type {string} */ type,
            /** @type {() => Promise<any>} */ op
        ) => {
            const result = await op();
            if (type === 'Parallel') log.push('settled');
            return result;
        }
    });

    it("should hand every branch's undos on in array order", async () => {
        const t = track();
        const second = gate();
        const a = Command(
            async () => {
                await second.opened;
                t.log.push('a');
                return 'a';
            },
            { name: 'a' }
        );
        const b = Command(
            async () => {
                t.log.push('b');
                second.open();
                return 'b';
            },
            { name: 'b' }
        );
        const c = Command(
            async () => {
                t.log.push('c');
                return 'c';
            },
            () => Failure('c refused'),
            { name: 'c' }
        );
        const flow = effectPipe(
            () => Parallel([Undo(a, () => t.ok('ua')), Undo(b, () => t.ok('ub'))]),
            () => c
        );
        assert.deepEqual(await runEffect(flow(null)), Failure('c refused'));
        assert.deepEqual(t.log, ['b', 'a', 'c', 'ub', 'ua']);
    });
    it("should roll back a failing branch's own unit inside the branch, then cancel the others", async () => {
        const t = track();
        const held = gate();
        const b = Command(
            async () => {
                await held.opened;
                t.log.push('b');
                return 'b';
            },
            { name: 'b' }
        );
        const ua = Command(
            async () => {
                t.log.push('ua');
                held.open();
                return 'ua';
            },
            { name: 'ua' }
        );
        const flow = Parallel([Undo(t.refuses('a'), () => ua), Undo(b, () => t.ok('ub'))]);
        assert.deepEqual(await runEffect(flow, {}, markSettled(t.log)), Failure('a refused'));
        assert.deepEqual(t.log, ['a', 'ua', 'b', 'settled', 'ub']);
    });
    it('should start no undo in a branch cancelled before its rollback', async () => {
        const t = track();
        /** @type {any[]} */ const seen = [];
        const flow = Parallel([
            t.refuses('a'),
            Undo(afterCancel(t.log, 'b', true), (v, f) => (seen.push(f), t.ok('ub')))
        ]);
        assert.deepEqual(await runEffect(flow, {}, markSettled(t.log)), Failure('a refused'));
        assert.deepEqual(t.log, ['a', 'b', 'settled', 'ub']);
        assert.deepEqual(seen, [undefined]);
    });
    it('should start no undo inside a branch cancelled while its Undo step is running', async () => {
        const t = track();
        /** @type {any[]} */ const seen = [];
        const unit = effectPipe(
            () => afterCancel(t.log, 'b1'),
            () => t.ok('b2')
        );
        const flow = Parallel([t.refuses('a'), Undo(unit(null), (v, f) => (seen.push(f), t.ok('ub')))]);
        assert.deepEqual(await runEffect(flow, {}, markSettled(t.log)), Failure('a refused'));
        assert.deepEqual(t.log, ['a', 'b1', 'settled', 'ub']);
        assert.deepEqual(seen, [undefined]);
    });
    it('should let a rollback already running finish when its branch is cancelled', async () => {
        const t = track();
        const failNow = gate();
        /** @type {AbortSignal | undefined} */
        let scope;
        const a = Command(
            async (/** @type {AbortSignal | undefined} */ signal) => {
                scope = signal;
                await failNow.opened;
                t.log.push('a');
                return 'a';
            },
            () => Failure('a refused'),
            { name: 'a' }
        );
        // The first undo lets branch 0 fail, and finishes only once that has cancelled its branch.
        const ub1 = Command(
            async () => {
                t.log.push('ub1 start');
                failNow.open();
                await cancelled(scope);
                t.log.push('ub1');
                return 'ub1';
            },
            { name: 'ub1' }
        );
        const unit = effectPipe(
            () => Undo(t.ok('b0'), () => t.ok('ub0')),
            () => Undo(t.ok('b1'), () => ub1),
            () => t.refuses('b2')
        );
        const flow = Parallel([a, Undo(unit(null), () => t.ok('ub'))]);
        assert.deepEqual(await runEffect(flow, {}, markSettled(t.log)), Failure('a refused'));
        // The undos not yet started run in the run's rollback, in the order they would have run in the branch.
        assert.deepEqual(t.log, ['b0', 'b1', 'b2', 'ub1 start', 'a', 'ub1', 'settled', 'ub0', 'ub']);
    });
    it('should start no further undo once a throw marked the scope, and undo nothing after', async () => {
        const t = track();
        const throwNow = gate();
        /** @type {AbortSignal | undefined} */
        let scope;
        const a = Command(
            async (/** @type {AbortSignal | undefined} */ signal) => {
                scope = signal;
                await throwNow.opened;
                t.log.push('a');
                return 'a';
            },
            () => {
                throw new Error('bug in a step');
            },
            { name: 'a' }
        );
        const ub1 = Command(
            async () => {
                t.log.push('ub1 start');
                throwNow.open();
                await cancelled(scope);
                t.log.push('ub1');
                return 'ub1';
            },
            { name: 'ub1' }
        );
        const unit = effectPipe(
            () => Undo(t.ok('b1'), () => ub1),
            () => t.refuses('b2')
        );
        const flow = effectPipe(
            () => Undo(t.ok('r'), () => t.ok('ur')),
            () => Parallel([a, Undo(unit(null), () => t.ok('ub'))])
        );
        await assert.rejects(runEffect(flow(null)), /bug in a step/);
        assert.deepEqual(t.log, ['r', 'b1', 'b2', 'ub1 start', 'a', 'ub1']);
    });
    it('should undo a failed settled branch before next, and the rest only if the run fails (Review Focus 4)', async () => {
        for (const later of [false, true]) {
            const t = track();
            const flow = Parallel(
                [Undo(t.ok('a'), () => t.ok('ua')), Undo(t.refuses('b'), () => t.ok('ub'))],
                () => (later ? Failure('later') : Success(null)),
                { settled: true }
            );
            const result = await runEffect(flow);
            assert.deepEqual(result, later ? Failure('later') : Success(null));
            assert.deepEqual(t.log, later ? ['a', 'b', 'ub', 'ua'] : ['a', 'b', 'ub']);
        }
    });
    it("should undo a failed settled branch's earlier units before next", async () => {
        for (const later of [false, true]) {
            const t = track();
            const branch = effectPipe(
                () => Undo(t.ok('b'), () => t.ok('ub')),
                () => t.refuses('c')
            );
            const flow = Parallel(
                [Undo(t.ok('a'), () => t.ok('ua')), branch(null)],
                () => (t.log.push('next'), later ? Failure('later') : Success(null)),
                { settled: true }
            );
            assert.equal((await runEffect(flow)).type, later ? 'Failure' : 'Success');
            assert.deepEqual(t.log, ['a', 'b', 'c', 'ub', 'next', ...(later ? ['ua'] : [])]);
        }
    });
    it("should give a cancelled branch's Command no signal inside an undo", async () => {
        const t = track();
        /** @type {any[]} */ const signals = [];
        const undo = (/** @type {string} */ name) =>
            Command(
                async (/** @type {AbortSignal | undefined} */ signal) => {
                    signals.push(signal);
                    return name;
                },
                { name }
            );
        const flow = Parallel([
            Undo(t.refuses('a'), () => undo('ua')),
            Undo(afterCancel(t.log, 'b'), () => undo('ub'))
        ]);
        assert.deepEqual(await runEffect(flow), Failure('a refused'));
        assert.deepEqual(signals, [undefined, undefined]);
    });
    it("should report an undo that fails in a branch's own rollback with the branch's path", async () => {
        const t = track();
        /** @type {any[]} */ const reports = [];
        const flow = Parallel([Undo(t.refuses('a'), () => t.refuses('ua')), t.ok('b')]);
        const result = await runEffect(flow, {}, { onUndoFailed: (failure) => void reports.push(failure) });
        assert.deepEqual(result, Failure('a refused'));
        assert.deepEqual(reports, [{ name: 'ua', path: '0p0/0u/', error: 'ua refused' }]);
    });
});
