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
        assert.deepEqual(seen, [
            { value: 'a', failure: undefined },
            { value: undefined, failure: Failure('a refused') }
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

    it('should mark a step run as part of an undo with undo: true', async () => {
        const t = track();
        /** @type {Record<string, any>} */
        const steps = {};
        const flow = effectPipe(
            () => Undo(t.ok('hold'), () => t.ok('release')),
            () => t.refuses('charge')
        );
        await runEffect(
            flow(null),
            {},
            {
                onStep: async (name, type, op, path, step) => {
                    steps[path ?? ''] = step;
                    return await op();
                }
            }
        );
        assert.equal(steps['0u/0']?.undo, true);
        assert.ok(!('undo' in steps['0d/0']));
        assert.ok(!('undo' in steps['1']));
    });
    it('should hand onBeforeCommand the same step as onStep', async () => {
        const t = track();
        /** @type {any[]} */
        const before = [];
        /** @type {any[]} */
        const during = [];
        const flow = Parallel([t.ok('x'), Retry(t.ok('y'), { retries: 1, delay: 0 })]);
        await runEffect(
            flow,
            {},
            {
                onBeforeCommand: (cmd, ctx, step) => {
                    before.push([commandName(cmd), step]);
                },
                onStep: async (name, type, op, path, step) => {
                    if (type === 'Command') during.push([name, step]);
                    return await op();
                }
            }
        );
        assert.equal(before.length, 2);
        assert.deepEqual(before, during);
        assert.deepEqual(before[1][1], { attempts: [0], branches: [1], meta: { name: 'y' } });
    });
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
