// @ts-check

import { strict as assert } from 'assert';
import {
    Success,
    Failure,
    Command,
    Ask,
    Undo,
    Final,
    Retry,
    Parallel,
    effectPipe,
    effectGen,
    step,
    runEffect,
    configureEffect,
    commandName,
    recorder,
    recordEffect,
    replayEffect,
    timeTravel
} from '../index.js';
import { errorOf } from './helpers.js';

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
                onStep: async (op, step) => (paths.push(step.path), await op())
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
    it('should build with Final the node Undo(unit, () => Success(null)) builds, so a walk sees an Undo', () => {
        const t = track();
        const node = Final(t.ok('holdSeat'));
        assert.equal(node.type, 'Undo');
        assert.equal(commandName(/** @type {any} */ (node.effect)), 'holdSeat');
        assert.deepEqual(node.undo(undefined, undefined), Success(null));
        assert.deepEqual(node.next('s1'), Success('s1'));
        assert.deepEqual(t.log, []);
    });
    it('should refuse a non-Effect unit and a second argument to Final as EffectTypeErrors', () => {
        const makers = [
            // @ts-expect-error a unit that is not an Effect
            () => Final(1),
            // @ts-expect-error a second argument, as an undo would be given to Undo
            () => Final(Success(1), () => Success(1))
        ];
        for (const make of makers) {
            assert.throws(make, (/** @type {any} */ e) => e.name === 'EffectTypeError' && /^Final/.test(e.message));
        }
        // A second argument is most likely an undo, so the message points to Undo.
        assert.throws(makers[1], /use Undo\.$/);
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
    it('should make a unit final with Final: a later failure undoes nothing in it, and its own failure undoes it', async () => {
        const t = track();
        const unit = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => Undo(t.ok('b'), () => t.ok('ub'))
        );
        const flow = effectPipe(
            () => Final(unit(null)),
            () => t.refuses('c')
        );
        assert.deepEqual(await runEffect(flow(null)), Failure('c refused'));
        assert.deepEqual(t.log, ['a', 'b', 'c']);

        const failing = effectPipe(
            () => Undo(t.ok('d'), () => t.ok('ud')),
            () => t.refuses('e')
        );
        t.log.length = 0;
        assert.deepEqual(await runEffect(Final(failing(null))), Failure('e refused'));
        assert.deepEqual(t.log, ['d', 'e', 'ud']);
    });
    it('should record and replay a flow with Final, with no I/O', async () => {
        const t = track();
        const flow = effectPipe(
            () => Final(Undo(t.ok('a', 'a1'), () => t.ok('ua'))),
            () => t.refuses('c')
        );
        const { result, trace } = await recordEffect(flow(null));
        assert.deepEqual(result, Failure('c refused'));
        const ran = t.log.length;
        const replay = await replayEffect(flow(null), trace);
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
        assert.equal(t.log.length, ran);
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
    it('should name the Command that failed, not one the rollback inside the undo ran', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => Undo(t.refuses('refund'), () => t.ok('fileTask'))),
            () => t.refuses('b')
        );
        const { reports } = await reported(flow(null));
        assert.deepEqual(t.log, ['a', 'b', 'refund', 'fileTask']);
        assert.deepEqual(
            reports.map((r) => r[0]),
            [{ name: 'refund', path: '0u/', error: 'refund refused' }]
        );
    });
    it('should name the branch that failed in an undo that runs its steps side by side, not the last to start', async () => {
        const t = track();
        const removeAll = () => Parallel([t.throws('deprovision'), t.ok('deleteAccount')], { settled: true });
        const flow = effectPipe(
            () =>
                Undo(t.ok('a'), () =>
                    effectPipe(removeAll, (/** @type {any[]} */ outcomes) =>
                        outcomes.every((o) => o.type === 'Success') ? Success(null) : Failure('incomplete')
                    )(null)
                ),
            () => t.refuses('b')
        );
        const { reports } = await reported(flow(null));
        assert.deepEqual(t.log, ['a', 'b', 'deprovision', 'deleteAccount']);
        assert.deepEqual(
            reports.map((r) => r[0].name),
            ['deprovision']
        );
    });
    it('should name a branch whose next refused, or a hook vetoed, though another branch ran after it', async () => {
        const settledUndo = (/** @type {any[]} */ branches) =>
            effectPipe(
                () => Parallel(branches, { settled: true }),
                (/** @type {any[]} */ outcomes) =>
                    outcomes.every((o) => o.type === 'Success') ? Success(null) : Failure('incomplete')
            )(null);
        const t = track();
        const refused = effectPipe(
            () => Undo(t.ok('a'), () => settledUndo([t.refuses('cancelPut'), t.ok('notify')])),
            () => t.refuses('b')
        );
        assert.deepEqual(
            (await reported(refused(null))).reports.map((r) => r[0].name),
            ['cancelPut']
        );
        const vetoed = effectPipe(
            () => Undo(t.ok('a'), () => settledUndo([t.ok('refund'), t.ok('release')])),
            () => t.refuses('b')
        );
        const off = configureEffect({
            onBeforeCommand: (command) => {
                if (commandName(command) === 'refund') throw new Error('payments are off');
            }
        });
        try {
            assert.deepEqual(
                (await reported(vetoed(null))).reports.map((r) => r[0].name),
                ['refund']
            );
        } finally {
            off();
        }
    });
    it('should not name a Command a retry inside the undo recovered, and name a refusal from next', async () => {
        const t = track();
        let calls = 0;
        const flaky = Command(
            async () => {
                calls += 1;
                // Ten failures, so the attempt that succeeds has a two-digit number.
                if (calls <= 10) throw new Error('flaky');
                return 'ok';
            },
            { name: 'flaky' }
        );
        const recovered = effectPipe(
            () =>
                Undo(t.ok('a'), () =>
                    effectPipe(
                        () => Retry(flaky, { retries: 10, delay: 0 }),
                        // In a Retry, so the Failure after it is not this Command refusing its answer.
                        () => Retry(t.ok('u2'), { delay: 0 }),
                        () => Failure('nope')
                    )(null)
                ),
            () => t.refuses('b')
        );
        assert.deepEqual(
            (await reported(recovered(null))).reports.map((r) => r[0].name),
            ['u2']
        );
        const refusedFirst = effectPipe(
            () =>
                Undo(t.ok('a'), () =>
                    effectPipe(
                        () => t.refuses('u1'),
                        () => t.ok('u2')
                    )(null)
                ),
            () => t.refuses('b')
        );
        assert.deepEqual(
            (await reported(refusedFirst(null))).reports.map((r) => r[0].name),
            ['u1']
        );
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
    it('should name the Command each undo ran when undos in two branches run at once', async () => {
        const t = track();
        const started = gate();
        // ua waits until ub has started, so each undo's Command starts while the other undo is running.
        const ua = Command(
            async () => {
                await started.opened;
                t.log.push('ua');
                return 'ua';
            },
            () => Failure('ua failed'),
            { name: 'ua' }
        );
        const ub = Command(
            async () => {
                t.log.push('ub');
                started.open();
                return 'ub';
            },
            () => Failure('ub failed'),
            { name: 'ub' }
        );
        const flow = Parallel([Undo(t.refuses('a'), () => ua), Undo(t.refuses('b'), () => ub)], { settled: true });
        const { reports } = await reported(flow);
        assert.deepEqual(reports.map((r) => [r[0].path, r[0].name]).sort(), [
            ['0p0/0u/', 'ua'],
            ['0p1/0u/', 'ub']
        ]);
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
                onBeforeCommand: (cmd, step) => {
                    if (!step.undo && commandName(cmd) === 'charge') throw new Error('breaker open');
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
                onBeforeCommand: (cmd, step) => {
                    if (step.undo) throw new Error('vetoed');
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
        configureEffect({ onBeforeCommand: (cmd, step) => void seen.push(step) });
        await runEffect(
            Undo(t.ok('a'), () => t.ok('ua')),
            {},
            { onBeforeCommand: (cmd, step) => void seen.push(step) }
        );
        assert.equal(seen.length, 2);
        assert.deepEqual(seen[0], {
            name: 'a',
            type: 'Command',
            path: '0d/0',
            attempts: [],
            branches: [],
            meta: { name: 'a' },
            context: {},
            flowName: ''
        });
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

    /** Call configuration that logs 'settled' once each Parallel has returned its decision. */
    const markSettled = (/** @type {string[]} */ log) => ({
        onStep: async (/** @type {() => Promise<any>} */ op, /** @type {any} */ step) => {
            const result = await op();
            if (step.type === 'Parallel') log.push('settled');
            return result;
        }
    });

    it('should undo the failed branches of a stopped settled batch before next, and hand the rest on', async () => {
        const t = track();
        const branches = () => [
            Undo(t.ok('a'), () => t.ok('ua')),
            effectPipe(
                () => Undo(t.ok('b'), () => t.ok('ub')),
                () => t.refuses('b2')
            )(null),
            t.refuses('c'),
            Undo(t.ok('d'), () => t.ok('ud'))
        ];
        const stopIf = (/** @type {any} */ error) => error === 'c refused';
        const options = /** @type {const} */ ({ limit: 1, settled: true });
        const stopped = { ...options, stopIf };
        assert.equal((await runEffect(Parallel(branches(), () => t.ok('next'), stopped))).type, 'Success');
        assert.deepEqual(t.log, ['a', 'b', 'b2', 'c', 'ub', 'next'], 'what finished stays, and d never started');
        t.log.length = 0;
        assert.deepEqual(await runEffect(Parallel(branches(), () => Failure('stop'), stopped)), Failure('stop'));
        assert.deepEqual(t.log, ['a', 'b', 'b2', 'c', 'ub', 'ua'], 'and the run undoes it when next fails');
    });

    it('should undo a branch a stop cut short before next, though it was cancelled', async () => {
        const t = track();
        const refused = gate();
        const cut = effectPipe(
            () =>
                Undo(
                    Command(
                        async () => {
                            t.log.push('a');
                            await refused.opened;
                            // Past the cancellation the refusal below sets off.
                            await new Promise((resolve) => setTimeout(resolve, 5));
                        },
                        { name: 'a' }
                    ),
                    () => t.ok('ua')
                ),
            () => t.ok('a2')
        );
        const refuses = Command(
            () => refused.open(),
            () => Failure('b refused'),
            { name: 'b' }
        );
        const flow = () => Parallel([cut(null), refuses], () => t.ok('next'), { settled: true, stopIf: () => true });
        const { result, trace } = await recordEffect(flow());
        assert.equal(result.type, 'Success');
        assert.deepEqual(t.log, ['a', 'ua', 'next']);
        const replay = await replayEffect(flow(), trace);
        assert.deepEqual(replay.unreached, []);
        assert.equal(replay.changed, null);
        assert.deepEqual(t.log, ['a', 'ua', 'next'], 'a replay runs nothing');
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
    it('should hand refused undos on above the undos the branch already held, so the run undoes them latest first', async () => {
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
        // The branch holds up's undo before the unit's rollback starts.
        const branch = effectPipe(
            () => Undo(t.ok('p'), () => t.ok('up')),
            () => Undo(unit(null), () => t.ok('ub'))
        );
        const flow = Parallel([a, branch(null)]);
        assert.deepEqual(await runEffect(flow, {}, markSettled(t.log)), Failure('a refused'));
        assert.deepEqual(t.log, ['p', 'b0', 'b1', 'b2', 'ub1 start', 'a', 'ub1', 'settled', 'ub0', 'ub', 'up']);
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

describe('Undo: start decisions', function () {
    beforeEach(() => configureEffect());

    /** An `onUndoStart` listener that keeps each decision it hears, in order. */
    const heard = () => {
        /** @type {{ path: string, started: boolean }[]} */
        const starts = [];
        const onUndoStart = (/** @type {{ path: string, started: boolean }} */ start) => void starts.push(start);
        return { starts, onUndoStart };
    };

    /** A unit whose undo logs its call, then a step that fails, so the run's rollback decides about the undo. */
    const failsAfterUnit = (/** @type {ReturnType<typeof track>} */ t) =>
        effectPipe(
            () => Undo(t.ok('a'), () => (t.log.push('undo called'), t.ok('ua'))),
            () => t.refuses('b')
        );

    it('should report each decision to onUndoStart, latest first, with its path', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => Undo(t.ok('b'), () => t.ok('ub')),
            () => t.refuses('c')
        );
        const { starts, onUndoStart } = heard();
        const result = await runEffect(
            flow(null),
            {},
            { onUndoStart: (start) => (onUndoStart(start), void t.log.push(`decided ${start.path}`)) }
        );
        assert.deepEqual(result, Failure('c refused'));
        assert.deepEqual(starts, [
            { path: '1s0', started: true },
            { path: '0s0', started: true }
        ]);
        assert.deepEqual(t.log, ['a', 'b', 'c', 'decided 1s0', 'ub', 'decided 0s0', 'ua'], 'each before its undo');
    });
    it('should report a refused undo once per boundary that decides it', async () => {
        const t = track();
        // a cancels branch 1, whose Undo's step then fails: the step's boundary refuses the undo, and the run's starts it.
        const flow = Parallel([t.refuses('a'), Undo(afterCancel(t.log, 'b', true), () => t.ok('ub'))]);
        const { starts, onUndoStart } = heard();
        const result = await runEffect(flow, {}, { onUndoStart });
        assert.deepEqual(result, Failure('a refused'));
        // A decision's depth is the number of segments in the path of the boundary that made it.
        const depth = (/** @type {string} */ boundary) => boundary.split('/').length - 1;
        assert.deepEqual(starts, [
            { path: `0p1/0s${depth('0p1/0d/')}`, started: false },
            { path: '0p1/0s0', started: true }
        ]);
        assert.deepEqual(t.log, ['a', 'b', 'ub']);
    });
    it('should start no undo after its branch was cancelled, whatever an onStep hook awaits', async () => {
        const t = track();
        /** @type {string[]} */
        const events = [];
        const release = gate();
        // Branches share their Parallel's scope, so a hears branch 1's cancellation.
        const a = Command(
            async (/** @type {AbortSignal | undefined} */ signal) => {
                signal?.addEventListener('abort', () => events.push('cancelled'), { once: true });
                await release.opened;
                return 'a';
            },
            () => Failure('a refused'),
            { name: 'a' }
        );
        const flow = Parallel([a, Undo(t.refuses('b'), () => (events.push('undo called'), t.ok('ub')))]);
        // A watching hook that, after each step of branch 1 past its forward step, lets a fail while it waits, as a
        // slow exporter could.
        configureEffect({
            onStep: async (op, step) => {
                const result = await op();
                if (step.path.startsWith('0p1/') && step.path !== '0p1/0d/0') {
                    release.open();
                    await new Promise((resolve) => setTimeout(resolve, 5));
                }
                return result;
            }
        });
        const result = await runEffect(flow);
        assert.deepEqual(result, Failure('a refused'), 'a fails while the hook waits, and cancels branch 1');
        assert.deepEqual(events, ['undo called', 'cancelled'], 'the undo was called before the branch was cancelled');
    });
    it("should call every layer's onUndoStart, earliest first", async () => {
        const t = track();
        /** @type {any[]} */
        const order = [];
        configureEffect({ onUndoStart: (start, context) => void order.push(['layer 1', start.path, context]) });
        configureEffect({ onUndoStart: (start, context) => void order.push(['layer 2', start.path, context]) });
        const context = { tenant: 't1' };
        await runEffect(failsAfterUnit(t)(null), context, {
            onUndoStart: (start, context) => void order.push(['per-call', start.path, context])
        });
        assert.deepEqual(order, [
            ['layer 1', '0s0', context],
            ['layer 2', '0s0', context],
            ['per-call', '0s0', context]
        ]);
        assert.deepEqual(t.log, ['a', 'b', 'undo called', 'ua']);
    });
    it('should reject the run when an onUndoStart listener returns a promise', async () => {
        const t = track();
        await assert.rejects(
            runEffect(failsAfterUnit(t)(null), {}, { onUndoStart: async () => {} }),
            (/** @type {any} */ e) => e instanceof TypeError && /onUndoStart.*must be synchronous/.test(e.message)
        );
        assert.deepEqual(t.log, ['a', 'b'], 'the undo did not start');
    });
    it('should reject the run when an onUndoStart listener returns a thenable that is not a promise', async () => {
        const t = track();
        const thenable = /** @type {any} */ (() => ({ then() {} }));
        await assert.rejects(
            runEffect(failsAfterUnit(t)(null), {}, { onUndoStart: thenable }),
            (/** @type {any} */ e) => e instanceof TypeError && /onUndoStart.*must be synchronous/.test(e.message)
        );
        assert.deepEqual(t.log, ['a', 'b'], 'the undo did not start');
    });
    it('should leave no unhandled rejection when an async onUndoStart listener fails', async () => {
        const t = track();
        /** @type {unknown[]} */
        const unhandled = [];
        const onUnhandled = (/** @type {unknown} */ reason) => void unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            await assert.rejects(
                runEffect(
                    failsAfterUnit(t)(null),
                    {},
                    {
                        onUndoStart: async () => {
                            throw new Error('log write failed');
                        }
                    }
                ),
                (/** @type {any} */ e) => e instanceof TypeError && /must be synchronous/.test(e.message)
            );
            await new Promise((resolve) => setImmediate(resolve));
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
        assert.deepEqual(unhandled, [], "the listener's rejection is handled, since the run reports it");
        assert.deepEqual(t.log, ['a', 'b'], 'the undo did not start');
    });
    it('should reject the run when an onUndoStart listener throws, with the undo unstarted', async () => {
        const t = track();
        await assert.rejects(
            runEffect(
                failsAfterUnit(t)(null),
                {},
                {
                    onUndoStart: () => {
                        throw new Error('listener bug');
                    }
                }
            ),
            /listener bug/
        );
        assert.deepEqual(t.log, ['a', 'b'], 'the undo did not start');
    });
    it('should refuse an onUndoStart that is not a function', async () => {
        const t = track();
        assert.throws(() => configureEffect(/** @type {any} */ ({ onUndoStart: 42 })), {
            name: 'TypeError',
            message: "configureEffect's onUndoStart must be a function, got the number 42."
        });
        await assert.rejects(runEffect(failsAfterUnit(t)(null), {}, /** @type {any} */ ({ onUndoStart: 'log' })), {
            name: 'TypeError',
            message: 'callConfig.onUndoStart must be a function, got the string "log".'
        });
        assert.deepEqual(t.log, [], 'nothing ran under a refused configuration');
    });
});

describe('Undo: replay', function () {
    beforeEach(() => configureEffect());

    /**
     * Installs a layer that logs each step's path as it starts, and 'settled' once a Parallel has returned its
     * decision, so a live run and its replay under `hooks: true` can be compared step by step.
     */
    const watch = () => {
        /** @type {string[]} */
        const log = [];
        const remove = configureEffect({
            onStep: async (op, step) => {
                log.push(step.path);
                const result = await op();
                if (step.type === 'Parallel') log.push('settled');
                return result;
            }
        });
        return { log, remove };
    };

    /** The decision a trace recorded for the Parallel at `path`. */
    const decisionAt = (/** @type {any} */ trace, /** @type {string} */ path) =>
        trace.trace.find((/** @type {any} */ e) => e.path === path)?.result;

    it('should replay a rollback with no I/O, undo steps answered from the trace', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => Undo(t.ok('b'), () => t.ok('ub')),
            () => t.refuses('c')
        );
        const live = watch();
        const { result, trace } = await recordEffect(flow(null));
        live.remove();
        assert.deepEqual(t.log, ['a', 'b', 'c', 'ub', 'ua']);
        assert.deepEqual(live.log, ['0d/0', '1d/0', '2', '1u/0', '0u/0']);
        t.log.length = 0;
        const replayed = watch();
        const replay = await replayEffect(flow(null), trace, { hooks: true });
        replayed.remove();
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
        assert.deepEqual(replayed.log, live.log);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should replay an undo that failed, and report it only under hooks: true', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.refuses('ua')),
            () => t.refuses('c')
        );
        /** @type {any[]} */
        const reports = [];
        configureEffect({ onUndoFailed: (failure) => void reports.push(failure) });
        const { result, trace } = await recordEffect(flow(null));
        assert.deepEqual(result, Failure('c refused'));
        assert.deepEqual(reports, [{ name: 'ua', path: '0u/', error: 'ua refused' }]);
        const [liveReport] = reports.splice(0);
        t.log.length = 0;
        const quiet = await replayEffect(flow(null), trace);
        assert.deepEqual(quiet.result, result);
        assert.deepEqual(quiet.unreached, []);
        assert.deepEqual(reports, [], 'a replay runs no hooks by default');
        const heard = await replayEffect(flow(null), trace, { hooks: true });
        assert.deepEqual(heard.result, result);
        assert.deepEqual(reports, [liveReport]);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should replay a branch cancelled before its rollback in the live order', async () => {
        const t = track();
        /** @type {any[]} */ const seen = [];
        const flow = () =>
            Parallel([t.refuses('a'), Undo(afterCancel(t.log, 'b', true), (v, f) => (seen.push(f), t.ok('ub')))]);
        const live = watch();
        const { result, trace } = await recordEffect(flow());
        live.remove();
        assert.deepEqual(result, Failure('a refused'));
        assert.deepEqual(live.log, ['0p', '0p0/0', '0p1/0d/0', 'settled', '0p1/0u/0']);
        assert.deepEqual(decisionAt(trace, '0p'), {
            cancelled: true,
            branch: 0,
            branches: 2,
            settled: false
        });
        t.log.length = 0;
        const replayed = watch();
        const replay = await replayEffect(flow(), trace, { hooks: true });
        replayed.remove();
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
        assert.deepEqual(replayed.log, live.log);
        assert.deepEqual(seen, [undefined, undefined], 'the undo again gets no failure');
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should replay a rollback a throw stopped partway', async () => {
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
        // `recordEffect` keeps no trace of a run that rejects, so this records as the recording wiring does.
        const rec = recorder();
        const live = watch();
        await assert.rejects(
            runEffect(flow(null), {}, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }),
            /bug in a step/
        );
        live.remove();
        const trace = rec.toTrace();
        assert.deepEqual(t.log, ['r', 'b1', 'b2', 'ub1 start', 'a', 'ub1']);
        assert.deepEqual(live.log, ['0d/0', '1p', '1p0/0', '1p1/0d/0d/0', '1p1/0d/1', '1p1/0d/0u/0', 'settled']);
        assert.deepEqual(decisionAt(trace, '1p'), {
            cancelled: true,
            branch: 0,
            branches: 2,
            settled: false,
            threw: true
        });
        t.log.length = 0;
        const replayed = watch();
        await assert.rejects(replayEffect(flow(null), trace, { hooks: true }), /bug in a step/);
        replayed.remove();
        assert.deepEqual(replayed.log, live.log, 'the undo that ran is answered, and none starts after it');
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should replay the undos a nested Parallel ran before a throw outside it rejected the run', async () => {
        const t = track();
        const retried = gate();
        const slow = Command(
            async () => {
                await retried.opened;
                // A turn of the event loop, so the inner Parallel settles before this branch throws.
                await new Promise((resolve) => setImmediate(resolve));
                t.log.push('slow');
                return 'slow';
            },
            () => {
                throw new Error('bug in a step');
            },
            { name: 'slow' }
        );
        let tries = 0;
        const flaky = Command(
            async () => {
                t.log.push('flaky');
                if (tries++ === 0) throw new Error('flaky');
                retried.open();
                return 'flaky';
            },
            { name: 'flaky' }
        );
        const attempt = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => flaky
        );
        const flow = () => Parallel([slow, Parallel([Retry(attempt(null), { delay: 0 })])]);
        const rec = recorder();
        const live = watch();
        await assert.rejects(
            runEffect(flow(), {}, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }),
            /bug in a step/
        );
        live.remove();
        const trace = rec.toTrace();
        assert.deepEqual(t.log, ['a', 'flaky', 'ua', 'a', 'flaky', 'slow']);
        assert.ok(live.log.includes('0p1/0p0/0r0/0u/0'), 'the first attempt was undone');
        assert.equal(decisionAt(trace, '0p').threw, true);
        assert.equal(decisionAt(trace, '0p1/0p').cancelled, false, 'the inner Parallel settled before the throw');
        t.log.length = 0;
        const replayed = watch();
        await assert.rejects(replayEffect(flow(), trace, { hooks: true }), /bug in a step/);
        replayed.remove();
        assert.deepEqual(replayed.log, live.log, 'the replay asks for the undo production ran');
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });

    /**
     * Branch 1 fails, and its rollback starts an undo with undos of its own, whose last step lets branch 0 fail and
     * then ends with `last` once that has cancelled the branch.
     */
    const failingUndoInCancelledBranch = (/** @type {ReturnType<typeof track>} */ t, /** @type {() => any} */ last) => {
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
        const e3 = Command(
            async () => {
                t.log.push('e3 start');
                failNow.open();
                await cancelled(scope);
                t.log.push('e3');
                return 'e3';
            },
            last,
            { name: 'e3' }
        );
        const undo = effectPipe(
            () => Undo(t.ok('e1'), () => t.ok('ue1')),
            () => Undo(t.ok('e2'), () => t.ok('ue2')),
            () => e3
        );
        const unit = effectPipe(
            () => Undo(t.ok('b0'), () => t.ok('ub0')),
            () => Undo(t.ok('b1'), () => undo(null)),
            () => t.refuses('b2')
        );
        return () => Parallel([a, Undo(unit(null), () => t.ok('ub'))]);
    };

    it("should replay an undo that failed in a cancelled branch, its own undos handed on to the run's rollback", async () => {
        const t = track();
        const flow = failingUndoInCancelledBranch(t, () => Failure('e3 refused'));
        const live = watch();
        const { result, trace } = await recordEffect(flow());
        live.remove();
        assert.deepEqual(result, Failure('a refused'));
        assert.deepEqual(t.log, ['b0', 'b1', 'b2', 'e1', 'e2', 'e3 start', 'a', 'e3', 'ue2', 'ue1', 'ub0', 'ub']);
        assert.deepEqual(live.log.slice(live.log.indexOf('settled')), [
            'settled',
            '0p1/0d/1u/1u/0',
            '0p1/0d/1u/0u/0',
            '0p1/0d/0u/0',
            '0p1/0u/0'
        ]);
        t.log.length = 0;
        const replayed = watch();
        const replay = await replayEffect(flow(), trace, { hooks: true });
        replayed.remove();
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
        assert.deepEqual(replayed.log, live.log);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should replay an undo that threw in a cancelled branch, starting none of the undos after it', async () => {
        const t = track();
        const flow = failingUndoInCancelledBranch(t, () => {
            throw new Error('bug in an undo');
        });
        const rec = recorder();
        const live = watch();
        await assert.rejects(
            runEffect(flow(), {}, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }),
            /bug in an undo/
        );
        live.remove();
        const trace = rec.toTrace();
        assert.deepEqual(t.log, ['b0', 'b1', 'b2', 'e1', 'e2', 'e3 start', 'a', 'e3']);
        t.log.length = 0;
        const replayed = watch();
        await assert.rejects(replayEffect(flow(), trace, { hooks: true }), /bug in an undo/);
        replayed.remove();
        assert.deepEqual(replayed.log, live.log);
        assert.equal(replayed.log.at(-2), '0p1/0d/1u/2', 'no undo step is asked for after the one that threw');
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should hand on an undo production refused when a replay cuts its step short', async () => {
        const t = track();
        /** @type {any[]} */ const seen = [];
        const unit = effectPipe(
            () => afterCancel(t.log, 'b1'),
            () => t.ok('b2')
        );
        const flow = () => Parallel([t.refuses('a'), Undo(unit(null), (v, f) => (seen.push(f), t.ok('ub')))]);
        const live = watch();
        const { result, trace } = await recordEffect(flow());
        live.remove();
        assert.deepEqual(t.log, ['a', 'b1', 'ub']);
        assert.deepEqual(live.log, ['0p', '0p0/0', '0p1/0d/0', 'settled', '0p1/0u/0']);
        t.log.length = 0;
        const replayed = watch();
        const replay = await replayEffect(flow(), trace, { hooks: true });
        replayed.remove();
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, [], "the undo is answered in the run's rollback");
        // The replay asks for b2, which production never reached, and the cut stops the branch there.
        assert.deepEqual(replayed.log, ['0p', '0p0/0', '0p1/0d/0', '0p1/0d/1', 'settled', '0p1/0u/0']);
        assert.deepEqual(seen, [undefined, undefined]);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should stop a replay whose undo from a cancelled branch gained a step', async () => {
        const t = track();
        const recorded = () => t.ok('ub');
        const changed = effectPipe(
            () => t.ok('ub'),
            () => t.ok('ub2')
        );
        const flow = (/** @type {() => any} */ undo) =>
            Parallel([t.refuses('a'), Undo(afterCancel(t.log, 'b'), () => undo())]);
        const { result, trace } = await recordEffect(flow(recorded));
        assert.deepEqual(result, Failure('a refused'));
        assert.deepEqual(t.log, ['a', 'b', 'ub'], "the cancelled branch's undo ran in the run's rollback");
        t.log.length = 0;
        const replay = await replayEffect(
            flow(() => changed(null)),
            trace
        );
        const error = errorOf(replay.result);
        assert.deepEqual({ name: error.name, path: error.path }, { name: 'ReplayError', path: '0p1/0u/1' });
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should stop a replay whose undo, deeper in a cancelled branch, gained a step', async () => {
        const t = track();
        const recorded = () => t.ok('ub');
        const changed = effectPipe(
            () => t.ok('ub'),
            () => t.ok('ub2')
        );
        // Each shape puts the Undo somewhere other than the branch's second segment: inside a Retry, and tenth in a
        // pipeline.
        const shapes = {
            '0p1/0r0/0u/1': (/** @type {any} */ unit) => Retry(unit),
            '0p1/10u/1': (/** @type {any} */ unit) =>
                /** @type {any} */ (effectPipe)(
                    ...Array.from({ length: 10 }, (_, i) => () => t.ok(`s${i}`)),
                    () => unit
                )(null)
        };
        for (const [path, shape] of Object.entries(shapes)) {
            const flow = (/** @type {() => any} */ undo) => {
                const reached = gate();
                const a = Command(
                    async () => {
                        await reached.opened;
                        t.log.push('a');
                        return 'a';
                    },
                    () => Failure('a refused'),
                    { name: 'a' }
                );
                const b = Command(
                    async (/** @type {AbortSignal | undefined} */ signal) => {
                        reached.open();
                        await cancelled(signal);
                        t.log.push('b');
                        return 'b';
                    },
                    { name: 'b' }
                );
                return Parallel([a, shape(Undo(b, () => undo()))]);
            };
            t.log.length = 0;
            const { result, trace } = await recordEffect(flow(recorded));
            assert.deepEqual(result, Failure('a refused'));
            assert.ok(t.log.includes('ub'), "the cancelled branch's undo ran in the run's rollback");
            t.log.length = 0;
            const replay = await replayEffect(
                flow(() => changed(null)),
                trace
            );
            const error = errorOf(replay.result);
            assert.deepEqual({ name: error.name, path: error.path }, { name: 'ReplayError', path });
            assert.deepEqual(t.log, [], 'a replay runs no Command');
        }
    });
    it('should start no undo when a replay of a changed flow throws beside it', async () => {
        const t = track();
        const unit = effectPipe(
            () => t.ok('c1'),
            () => t.ok('c2'),
            () => t.ok('c3'),
            () => t.ok('c4'),
            () => t.ok('c5')
        );
        const flow = (/** @type {string} */ name) => Parallel([Undo(unit(null), () => t.ok('ub')), t.ok(name)]);
        const { result, trace } = await recordEffect(flow('x'));
        assert.deepEqual(result, Success(['c5', 'x']));
        assert.ok(!t.log.includes('ub'), 'production never ran ub');
        // The renamed Command throws a TimeParadox in its branch, which cancels the other while its Undo's step runs.
        for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
            t.log.length = 0;
            const replay = await replayEffect(flow('y'), trace, { onMissing });
            const error = errorOf(replay.result);
            assert.deepEqual({ name: error.name, path: error.path }, { name: 'TimeParadox', path: '0p1/0' });
            assert.deepEqual(t.log, [], `a replay under onMissing: '${onMissing}' runs no Command`);
        }
    });
    /**
     * A recorded throw outside a Parallel that settled with no cancellation. `inner` builds that Parallel around an
     * Undo whose step runs ten Commands, long enough for the change to throw first, and the Command named `name`, so
     * renaming it changes the flow.
     */
    const changedInsideAThrow = (
        /** @type {ReturnType<typeof track>} */ t,
        /** @type {(unit: any, changed: any) => any} */ inner
    ) => {
        const unit = /** @type {any} */ (effectPipe)(...Array.from({ length: 10 }, (_, i) => () => t.ok(`c${i}`)));
        const bug = Command(
            async () => (t.log.push('z'), 'z'),
            () => {
                throw new Error('bug in a step');
            },
            { name: 'z' }
        );
        return (/** @type {string} */ name) =>
            Parallel([
                effectPipe(
                    () =>
                        inner(
                            Undo(unit(null), () => t.ok('ub')),
                            t.ok(name)
                        ),
                    () => bug
                )(null),
                afterCancel(t.log, 'w')
            ]);
    };

    /** Records `flow('x')`, then replays `flow('y')` under both onMissing modes and checks it names the change. */
    const replaysTheChange = async (
        /** @type {ReturnType<typeof track>} */ t,
        /** @type {(name: string) => any} */ flow,
        /** @type {string} */ path
    ) => {
        const rec = recorder();
        await assert.rejects(
            runEffect(flow('x'), {}, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }),
            /bug in a step/
        );
        const trace = rec.toTrace();
        assert.ok(!t.log.includes('ub'), 'production never ran ub');
        for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
            t.log.length = 0;
            const replay = await replayEffect(flow('y'), trace, { onMissing });
            const error = errorOf(replay.result);
            assert.deepEqual({ name: error.name, path: error.path }, { name: 'TimeParadox', path });
            assert.deepEqual(t.log, [], `a replay under onMissing: '${onMissing}' runs no Command`);
        }
    };

    it('should start no undo after a changed flow throws inside a Parallel under a recorded throw', async () => {
        const t = track();
        const flow = changedInsideAThrow(t, (undone, changed) => Parallel([undone, changed]));
        await replaysTheChange(t, flow, '0p0/0p1/0');
    });
    it('should start no undo after a changed flow throws deeper inside a Parallel under a recorded throw', async () => {
        const t = track();
        const flow = changedInsideAThrow(t, (undone, changed) => Parallel([undone, Parallel([changed])]));
        await replaysTheChange(t, flow, '0p0/0p1/0p0/0');
    });
    it("should start no undo in a Parallel linked under the scope a changed flow's throw marks", async () => {
        const t = track();
        const flow = changedInsideAThrow(t, (undone, changed) => Parallel([Parallel([undone]), changed]));
        await replaysTheChange(t, flow, '0p0/0p1/0');
    });
    /**
     * A Parallel that settled with no cancellation, inside a branch whose `next` throws once it has. Its Undo's step
     * runs ten Commands, long enough for `k` to finish first, and a changed `k` fails where it succeeded, so a value
     * change cancels the Undo's step. `after` is the step that follows the cancelled branch's Command.
     */
    const changedValueInsideAThrow = (
        /** @type {ReturnType<typeof track>} */ t,
        /** @type {(w: string) => any} */ after
    ) => {
        const unit = /** @type {any} */ (effectPipe)(...Array.from({ length: 10 }, (_, i) => () => t.ok(`c${i}`)));
        const bug = Command(
            async () => (t.log.push('z'), 'z'),
            () => {
                throw new Error('bug in a step');
            },
            { name: 'z' }
        );
        return (/** @type {boolean} */ changed) =>
            Parallel([
                effectPipe(
                    () =>
                        Parallel([
                            Undo(unit(null), () => t.ok('ub')),
                            effectPipe(
                                () => t.ok('k'),
                                (k) => (changed ? Failure('k refused') : Success(k))
                            )(null)
                        ]),
                    () => bug
                )(null),
                effectPipe(() => afterCancel(t.log, 'w'), after)(null)
            ]);
    };

    it('should start no undo after a changed value cancels a Parallel under a recorded throw', async () => {
        const t = track();
        const flow = changedValueInsideAThrow(t, () => {
            throw new Error('second bug');
        });
        const rec = recorder();
        await assert.rejects(
            runEffect(flow(false), {}, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }),
            /bug in a step/
        );
        const trace = rec.toTrace();
        t.log.length = 0;
        await assert.rejects(runEffect(flow(true)), /second bug/);
        assert.ok(!t.log.includes('ub'), 'the changed flow run live leaves ub unrun');
        for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
            t.log.length = 0;
            await assert.rejects(replayEffect(flow(true), trace, { onMissing }), /second bug/, `under '${onMissing}'`);
            assert.deepEqual(t.log, [], `a replay under onMissing: '${onMissing}' runs no Command`);
        }
    });
    it("should run an undo a changed value hands on where the changed flow runs it, at the run's end", async () => {
        const t = track();
        const flow = changedValueInsideAThrow(t, (w) => Success(w));
        const rec = recorder();
        await assert.rejects(
            runEffect(flow(false), {}, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }),
            /bug in a step/
        );
        const trace = rec.toTrace();
        const live = watch();
        const changed = await runEffect(flow(true));
        live.remove();
        assert.deepEqual(changed, Failure('k refused'));
        assert.equal(live.log.at(-1), '0p0/0p0/0u/0', 'the changed flow runs ub once both Parallels settle');
        t.log.length = 0;
        const stopped = await replayEffect(flow(true), trace);
        const error = errorOf(stopped.result);
        assert.deepEqual({ name: error.name, path: error.path }, { name: 'ReplayError', path: '0p0/0p0/0s0' });
        assert.deepEqual(t.log, [], 'the default replay runs nothing');
        const replayed = watch();
        const executed = await replayEffect(flow(true), trace, { onMissing: 'execute', hooks: true });
        replayed.remove();
        assert.deepEqual(executed.result, changed);
        assert.deepEqual(replayed.log, live.log, 'the replay runs ub where the changed flow does');
        assert.deepEqual(t.log, ['ub'], 'only the missing undo step runs, once');
    });
    it('should refuse an undo a cancelled branch skipped in production, since its decision is a cut', async () => {
        const t = track();
        // Production's cancellation skips the Undo after b, so ub never runs. The replay meets that Undo and registers
        // ub, and each decision to start it falls past the cut, which reads as a refusal, so ub's step is never asked.
        const branch = effectPipe(
            () => afterCancel(t.log, 'b'),
            () => Undo(Success('x'), () => t.ok('ub')),
            () => t.ok('c')
        );
        const flow = () => Parallel([t.refuses('a'), branch(null)]);
        const { result, trace } = await recordEffect(flow());
        assert.deepEqual(result, Failure('a refused'));
        assert.deepEqual(t.log, ['a', 'b'], 'production never ran ub');
        for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
            t.log.length = 0;
            const replay = await replayEffect(flow(), trace, { onMissing });
            assert.deepEqual(replay.result, result, `under onMissing: '${onMissing}'`);
            assert.deepEqual(replay.unreached, []);
            assert.deepEqual(t.log, [], `a replay under onMissing: '${onMissing}' runs no Command`);
        }
    });
    it('should cut a step in a branch that a Parallel inside an undo cancelled', async () => {
        const t = track();
        const late = effectPipe(
            () => afterCancel(t.log, 'y'),
            () => t.ok('z')
        );
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => Parallel([t.refuses('x'), late(null)])),
            () => t.refuses('b')
        );
        const { result, trace } = await recordEffect(flow(null));
        assert.deepEqual(t.log, ['a', 'b', 'x', 'y'], 'production never reached z');
        t.log.length = 0;
        const replay = await replayEffect(flow(null), trace);
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should start no undo in a replay for an Undo a cancellation skipped in production', async () => {
        const t = track();
        /** @type {any[]} */ const called = [];
        /** @type {any[]} */ const reports = [];
        configureEffect({ onUndoFailed: (failure) => void reports.push(failure) });
        const branch = effectPipe(
            () => Undo(afterCancel(t.log, 'x'), () => t.ok('ux')),
            () => Undo(t.ok('y', { id: 'y1' }), (held) => (called.push(held), t.ok(`uy:${held.id}`)))
        );
        const flow = () => Parallel([t.refuses('a'), branch(null)]);
        const { result, trace } = await recordEffect(flow());
        assert.deepEqual(result, Failure('a refused'));
        assert.deepEqual(t.log, ['a', 'x', 'ux']);
        assert.deepEqual(called, [], 'production skipped the second Undo');
        for (const hooks of [false, true]) {
            t.log.length = 0;
            const replay = await replayEffect(flow(), trace, { hooks });
            assert.deepEqual(replay.result, result);
            assert.deepEqual(replay.unreached, []);
            assert.deepEqual(called, [], 'the replay starts no undo production never registered');
            assert.deepEqual(reports, []);
            assert.deepEqual(t.log, [], 'a replay runs no Command');
        }
    });
    it("should run a missing undo step live under onMissing: 'execute' and nowhere else", async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('c')
        );
        const { result, trace } = await recordEffect(flow(null));
        const pruned = { ...trace, trace: trace.trace.filter((e) => e.path !== '0u/0') };
        t.log.length = 0;
        const stopped = await replayEffect(flow(null), pruned);
        assert.equal(errorOf(stopped.result).name, 'ReplayError');
        assert.match(errorOf(stopped.result).message, /Trace has no step at path '0u\/0' for 'ua'/);
        assert.deepEqual(t.log, [], 'the default replay runs nothing');
        const executed = await replayEffect(flow(null), pruned, { onMissing: 'execute' });
        assert.deepEqual(executed.result, result);
        assert.deepEqual(executed.unreached, []);
        assert.deepEqual(t.log, ['ua'], 'only the missing undo step runs, once');
    });
    it('should hand an undo the error as the trace holds it', async () => {
        // A trace keeps an error as data, so an undo that decides by its class decides differently in a replay.
        class DeclinedError extends Error {
            constructor(/** @type {string} */ message) {
                super(message);
                this.name = 'DeclinedError';
            }
        }
        const t = track();
        /** @type {boolean[]} */ const declined = [];
        const charge = Command(
            async () => {
                t.log.push('charge');
                throw new DeclinedError('card declined');
            },
            { name: 'charge' }
        );
        const flow = () =>
            Undo(charge, (v, failure) => {
                const wasDeclined = failure?.error instanceof DeclinedError;
                declined.push(wasDeclined);
                return wasDeclined ? t.ok('voidHold') : t.ok('refund');
            });
        const { trace } = await recordEffect(flow());
        assert.deepEqual(t.log, ['charge', 'voidHold']);
        t.log.length = 0;
        const replay = await replayEffect(flow(), trace);
        assert.deepEqual(declined, [true, false]);
        const error = errorOf(replay.result);
        assert.deepEqual(
            { name: error.name, path: error.path, expected: error.expected, actual: error.actual },
            { name: 'TimeParadox', path: '0u/0', expected: 'voidHold', actual: 'refund' }
        );
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should narrate an Undo in timeTravel', async () => {
        const t = track();
        const unit = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => Undo(t.ok('b'), () => t.ok('ub'))
        );
        const flow = effectPipe(
            () => Undo(unit(null), () => t.ok('uUnit')),
            () => t.refuses('c')
        );
        const { trace } = await recordEffect(flow(null));
        t.log.length = 0;
        /** @type {string[]} */
        const lines = [];
        await timeTravel(flow, trace, { log: (line) => void lines.push(line.replace(/ in [<\d.]+ms/, '')) });
        const tree = lines.slice(lines.findIndex((l) => l.startsWith('├─ Undo')));
        assert.deepEqual(tree.slice(0, 8), [
            '├─ Undo',
            '│  ├─ step',
            '│  │  ├─ Undo',
            '│  │  │  └─ step: a returned "a"',
            '│  │  └─ Undo',
            '│  │     └─ step: b returned "b"',
            '│  └─ undo: uUnit returned "uUnit"',
            '└─ c returned "c"'
        ]);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should count undo decisions apart from recorded steps in timeTravel', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('c')
        );
        const { trace } = await recordEffect(flow(null));
        t.log.length = 0;
        /** @type {string[]} */
        const lines = [];
        await timeTravel(flow, trace, { log: (line) => void lines.push(line) });
        assert.equal(lines[0], "Replaying 'flow': 3 recorded steps and 1 undo decision");
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });

    /** Records `flow` with a recorder wired by hand, as for a run that rejects, which `recordEffect` keeps no trace of. */
    const recordByHand = async (/** @type {any} */ flow, /** @type {RegExp} */ rejection) => {
        const rec = recorder();
        const wiring = { ...rec.hooks };
        await assert.rejects(runEffect(flow, {}, wiring), rejection);
        return rec.toTrace();
    };

    /** The undo Commands a trace recorded, as `name@path`. */
    const undoStepsOf = (/** @type {any} */ trace) =>
        trace.trace
            .filter((/** @type {any} */ e) => /\du\/\d+$/.test(e.path))
            .map((/** @type {any} */ e) => `${e.command}@${e.path}`);

    /** Installs a layer that notes each undo Command a replay under `hooks: true` asks for, cut or not. */
    const watchUndoSteps = () => {
        /** @type {string[]} */
        const asked = [];
        const remove = configureEffect({
            onStep: async (op, step) => {
                if (step.type === 'Command' && /u\/\d+$/.test(step.path)) asked.push(`${step.name}@${step.path}`);
                return await op();
            }
        });
        return { asked, remove };
    };

    /** Installs a layer that hears each decision to start or refuse an undo. */
    const hearDecisions = () => {
        /** @type {{ path: string, started: boolean }[]} */
        const heard = [];
        const remove = configureEffect({ onUndoStart: (start) => void heard.push(start) });
        return { heard, remove };
    };

    it("should start an undo where the trace says it started, though the replay's scope says otherwise", async () => {
        const t = track();
        // Branch 1's rollback starts ub, and only then does branch 0 throw, which marks the Parallel's scope. A replay
        // marks that scope from the start, since the recorded decision says a branch threw.
        const flow = () => {
            const undone = gate();
            const z = Command(
                async () => {
                    await undone.opened;
                    t.log.push('z');
                    return 'z';
                },
                () => {
                    throw new Error('bug in a step');
                },
                { name: 'z' }
            );
            const ub = Command(async () => (t.log.push('ub'), undone.open(), 'ub'), { name: 'ub' });
            return Parallel([z, Undo(t.refuses('b'), () => ub)]);
        };
        const live = watch();
        const trace = await recordByHand(flow(), /bug in a step/);
        live.remove();
        assert.deepEqual(t.log, ['b', 'ub', 'z']);
        assert.equal(decisionAt(trace, '0p').threw, true);
        assert.equal(decisionAt(trace, '0p1/0s2'), 'started', 'the branch started ub before the throw');
        t.log.length = 0;
        const replayed = watch();
        await assert.rejects(replayEffect(flow(), trace, { hooks: true }), /bug in a step/);
        replayed.remove();
        assert.deepEqual(replayed.log, live.log, 'the replay starts ub in the branch, as the run did');
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it("should replay seed 70097's shape with the same undo steps", async () => {
        // Fuzz seed 70097, cut down to its shape: a Retry attempt in a cancelled branch holds an Undo over a pure step,
        // and a Command beside it. The run undoes attempt 0, and the branch is cancelled before attempt 1. A replay
        // cancels nothing, so it makes attempt 1, whose Undo registers with no step to answer, and is cut at the
        // Command; the trace holds no decision for that undo, so the replay starts none.
        const t = track();
        const flow = () => {
            const failNow = gate();
            /** @type {AbortSignal | undefined} */
            let scope;
            const a = Command(
                async () => {
                    await failNow.opened;
                    t.log.push('a');
                    return 'a';
                },
                () => Failure('a refused'),
                { name: 'a' }
            );
            const c = Command(
                async (/** @type {AbortSignal | undefined} */ signal) => {
                    scope = signal;
                    t.log.push('c');
                    throw new Error('c');
                },
                { name: 'c' }
            );
            const u = Command(
                async () => {
                    t.log.push('u start');
                    failNow.open();
                    await cancelled(scope);
                    t.log.push('u');
                    return 'u';
                },
                { name: 'u' }
            );
            const attempt = effectPipe(
                () => Undo(Success('x'), () => u),
                () => c
            );
            return Parallel([a, Retry(attempt(null), { retries: 1, delay: 0 })]);
        };
        const { result, trace } = await recordEffect(flow());
        assert.deepEqual(result, Failure('a refused'));
        assert.deepEqual(t.log, ['c', 'u start', 'a', 'u'], 'the branch is cancelled before attempt 1');
        assert.deepEqual(undoStepsOf(trace), ['u@0p1/0r0/0u/0']);
        t.log.length = 0;
        const watched = watchUndoSteps();
        const replay = await replayEffect(flow(), trace, { hooks: true });
        watched.remove();
        assert.deepEqual(replay.result, result);
        assert.deepEqual(watched.asked, undoStepsOf(trace), 'the replay asks for the undo steps the run ran');
        assert.deepEqual(replay.unreached, []);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should refuse a trace recorded without onUndoStart', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('c')
        );
        const rec = recorder();
        await runEffect(flow(null), {}, { onStep: rec.hooks.onStep, onUndoFailed: rec.hooks.onUndoFailed });
        const trace = rec.toTrace();
        assert.deepEqual(undoStepsOf(trace), ['ua@0u/0'], 'the trace holds the undo step and no decision');
        for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
            t.log.length = 0;
            await assert.rejects(
                replayEffect(flow(null), trace, { onMissing }),
                (/** @type {any} */ e) => e.name === 'ReplayError' && e.path === '0u/' && /onUndoStart/.test(e.message)
            );
            assert.deepEqual(t.log, [], `a replay under onMissing: '${onMissing}' runs no Command`);
        }
    });
    it('should refuse a trace recorded without onUndoStart at the first undo it holds, however deep', async () => {
        const t = track();
        // The inner undo runs at 0d/0u/, in the outer Undo's step, before the outer undo at 0u/.
        const flow = () =>
            Undo(
                effectPipe(
                    () => Undo(t.ok('a'), () => t.ok('ua')),
                    () => t.refuses('b')
                )(null),
                () => t.ok('uo')
            );
        const rec = recorder();
        await runEffect(flow(), {}, { onStep: rec.hooks.onStep });
        const trace = rec.toTrace();
        assert.deepEqual(undoStepsOf(trace), ['ua@0d/0u/0', 'uo@0u/0']);
        t.log.length = 0;
        await assert.rejects(
            replayEffect(flow(), trace),
            (/** @type {any} */ e) => e.name === 'ReplayError' && e.path === '0d/0u/'
        );
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should start no undo where a decision the trace lacks would refuse live', async () => {
        const t = track();
        /** @type {any[]} */ const seen = [];
        const flow = () =>
            Parallel([t.refuses('a'), Undo(afterCancel(t.log, 'b', true), (v, f) => (seen.push(f), t.ok('ub')))]);
        const { result, trace } = await recordEffect(flow());
        assert.equal(decisionAt(trace, '0p1/0s2'), 'refused');
        // Without the Parallel's decision the replay cancels branch 1 by timing, as the run did, so the branch's own
        // decision, which the trace no longer holds either, refuses live.
        const pruned = { ...trace, trace: trace.trace.filter((e) => e.path !== '0p' && e.path !== '0p1/0s2') };
        seen.length = 0;
        t.log.length = 0;
        const heard = hearDecisions();
        const replay = await replayEffect(flow(), pruned, { hooks: true });
        heard.remove();
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
        assert.deepEqual(heard.heard, [
            { path: '0p1/0s2', started: false },
            { path: '0p1/0s0', started: true }
        ]);
        assert.deepEqual(seen, [undefined], "ub starts only in the run's rollback, as recorded");
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });

    /** A rollback's trace with its decision and the undo's step taken out, as though the run had never undone it. */
    const undecided = async (/** @type {ReturnType<typeof track>} */ t) => {
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('c')
        );
        const { result, trace } = await recordEffect(flow(null));
        const pruned = { ...trace, trace: trace.trace.filter((e) => e.path !== '0s0' && e.path !== '0u/0') };
        t.log.length = 0;
        return { flow, result, pruned };
    };

    it('should stop at a ReplayError where a decision the trace lacks would start live', async () => {
        const t = track();
        const { flow, pruned } = await undecided(t);
        const replay = await replayEffect(flow(null), pruned);
        const error = errorOf(replay.result);
        assert.deepEqual({ name: error.name, path: error.path }, { name: 'ReplayError', path: '0s0' });
        assert.match(error.message, /start the undo at path '0u\/'/);
        assert.match(error.message, /recorded without the recorder's onUndoStart/);
        assert.doesNotMatch(error.message, /Answer it with/, 'a trace gets no advice meant for a Resolver');
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should name a changed flow as the first cause of an undo the trace has no decision for', async () => {
        const t = track();
        const flow = (/** @type {boolean} */ changed) =>
            effectPipe(
                () => Undo(t.ok('a'), () => t.ok('ua')),
                (/** @type {any} */ a) => (changed ? Failure('changed') : Success(a))
            );
        const { result, trace } = await recordEffect(flow(false)(null));
        assert.deepEqual(result, Success('a'));
        t.log.length = 0;
        const replay = await replayEffect(flow(true)(null), trace);
        const error = errorOf(replay.result);
        assert.deepEqual({ name: error.name, path: error.path }, { name: 'ReplayError', path: '0s0' });
        assert.match(error.message, /this replay undoes work where the recorded run did not, as when the flow changed/);
        assert.ok(
            error.message.indexOf('the flow changed') < error.message.indexOf('onUndoStart'),
            'a changed flow is named before the wiring'
        );
        assert.match(error.message, /installing the hooks of a recorder you wire by hand, as recordEffect does/);
        assert.match(error.message, /or pass onMissing: 'execute' to decide it as a live run would\.$/);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it("should decide live under onMissing: 'execute'", async () => {
        const t = track();
        const { flow, result, pruned } = await undecided(t);
        const replay = await replayEffect(flow(null), pruned, { onMissing: 'execute' });
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
        assert.deepEqual(t.log, ['ua'], 'the undo starts, as a live run would, and only its step runs');
    });
    it('should name maxEntries where a capped trace dropped the decision', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('c')
        );
        const { trace } = await recordEffect(flow(null), { maxEntries: 2 });
        assert.equal(trace.dropped, 2, 'the decision and the undo step came after the cap');
        t.log.length = 0;
        const replay = await replayEffect(flow(null), trace);
        const error = errorOf(replay.result);
        assert.deepEqual({ name: error.name, path: error.path }, { name: 'ReplayError', path: '0s0' });
        assert.match(error.message, /dropped 2 entries under maxEntries/);
        assert.doesNotMatch(error.message, /onUndoStart/, 'the recorder was wired in full');
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('should reject the replay with what a Resolver throws when asked about a decision', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('c')
        );
        /** @type {import('../index.js').Resolver} */
        const resolver = (step) => {
            if (step.type === 'UndoStart') throw new Error('storage unreachable');
            return { result: step.name };
        };
        await assert.rejects(replayEffect(flow(null), resolver), /storage unreachable/);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it("should refuse a recorded decision that is neither 'started' nor 'refused'", async () => {
        const t = track();
        const flow = () => Parallel([t.refuses('a'), Undo(afterCancel(t.log, 'b', true), () => t.ok('ub'))]);
        const { trace } = await recordEffect(flow());
        for (const answer of [42, 'start', null]) {
            const changed = {
                ...trace,
                trace: trace.trace.map((e) => (e.path === '0p1/0s2' ? { ...e, result: answer } : e))
            };
            t.log.length = 0;
            const replay = await replayEffect(flow(), changed);
            const error = errorOf(replay.result);
            assert.deepEqual({ name: error.name, path: error.path }, { name: 'ReplayError', path: '0p1/0s2' });
            assert.deepEqual(t.log, [], 'a replay runs no Command');
        }
    });
    it('should follow both recorded decisions for one undo refused in a branch and started outside it', async () => {
        const t = track();
        /** @type {any[]} */ const seen = [];
        const flow = () =>
            Parallel([t.refuses('a'), Undo(afterCancel(t.log, 'b', true), (v, f) => (seen.push(f), t.ok('ub')))]);
        const { result, trace } = await recordEffect(flow());
        assert.equal(decisionAt(trace, '0p1/0s2'), 'refused');
        assert.equal(decisionAt(trace, '0p1/0s0'), 'started');
        seen.length = 0;
        t.log.length = 0;
        const heard = hearDecisions();
        const replay = await replayEffect(flow(), trace, { hooks: true });
        heard.remove();
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
        assert.deepEqual(heard.heard, [
            { path: '0p1/0s2', started: false },
            { path: '0p1/0s0', started: true }
        ]);
        assert.deepEqual(seen, [undefined], "ub starts in the run's rollback, with no failure");
        // Each decision is followed as recorded: one that says the branch started ub starts it there, with the step's
        // failure, and leaves the run's decision unasked.
        const startedInBranch = {
            ...trace,
            trace: trace.trace.map((e) => (e.path === '0p1/0s2' ? { ...e, result: 'started' } : e))
        };
        seen.length = 0;
        const moved = await replayEffect(flow(), startedInBranch);
        assert.deepEqual(seen, [Failure('b refused')]);
        assert.deepEqual(
            moved.unreached?.map((e) => e.path),
            ['0p1/0s0']
        );
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('edge 2, fixed: a Resolver that answers the outer decision but not the inner one still refuses the undo', async () => {
        const t = track();
        // Live, a fails and cancels branch 1, so the inner Parallel's branch refuses uy, which runs in the run's
        // rollback once the outer Parallel has settled.
        const flow = () =>
            Parallel([t.refuses('a'), Parallel([Undo(afterCancel(t.log, 'y', true), () => t.ok('uy'))])]);
        const live = watch();
        const { result, trace } = await recordEffect(flow());
        live.remove();
        assert.deepEqual(result, Failure('a refused'));
        assert.deepEqual(t.log, ['a', 'y', 'uy']);
        assert.ok(live.log.indexOf('0p1/0p0/0u/0') > live.log.indexOf('settled'), "uy runs in the run's rollback");
        // Hand-written: it answers every step by path from the trace except the inner Parallel's decision.
        const byPath = new Map(trace.trace.map((e) => [e.path, e]));
        /** @type {import('../index.js').Resolver} */
        const resolver = (step) => {
            const entry = step.path === '0p1/0p' ? undefined : byPath.get(step.path);
            return entry && { result: entry.result };
        };
        t.log.length = 0;
        const replayed = watch();
        const replay = await replayEffect(flow(), resolver, { hooks: true });
        replayed.remove();
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replayed.log, live.log, 'uy runs after the outer Parallel settles, as in production');
        // One that answers no undo decision stops, rather than starting uy where production refused it.
        const noDecisions = (/** @type {any} */ step) => (step.type === 'UndoStart' ? undefined : resolver(step));
        const stopped = await replayEffect(flow(), noDecisions);
        const error = errorOf(stopped.result);
        assert.deepEqual({ name: error.name, path: error.path }, { name: 'ReplayError', path: '0p1/0p0/0s3' });
        assert.match(error.message, /Answer it with \{ result: 'started' \} or \{ result: 'refused' \}/);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('edge 1, fixed: a replay that runs past a cancellation inside an Undo starts the undos production started', async () => {
        const t = track();
        // Production's cancellation lands at the Ask after b, so the inner Undo is never registered. The replay goes
        // on past the Ask, registers the inner Undo, and is cut at c, which production never reached.
        const unit = effectPipe(
            () => afterCancel(t.log, 'b'),
            (b) => Ask((/** @type {any} */ ctx) => Success(`${b}${ctx.tag}`)),
            () => Undo(Success('x'), () => t.ok('uInner')),
            () => t.ok('c')
        );
        const flow = () => Parallel([t.refuses('a'), Undo(unit(null), () => t.ok('ub'))]);
        const { result, trace } = await recordEffect(flow(), { context: { tag: 'T' } });
        assert.deepEqual(result, Failure('a refused'));
        assert.deepEqual(t.log, ['a', 'b', 'ub'], 'production runs ub and never registers uInner');
        t.log.length = 0;
        const watched = watchUndoSteps();
        const replay = await replayEffect(flow(), trace, { hooks: true });
        watched.remove();
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, [], 'every recorded step and decision is asked for');
        assert.deepEqual(
            watched.asked,
            undoStepsOf(trace),
            'the replay asks for exactly the undo steps production ran'
        );
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it('edge 1, reported: a replay whose Undo step finishes where production was cancelled leaves a decision unreached', async () => {
        const t = track();
        // Production's cancellation lands at the Ask after b: the unit's step fails, and its inner undo ub1 runs in
        // the run's rollback. The replay finishes the step, so the unit succeeds and drops ub1.
        const unit = effectPipe(
            () => Undo(afterCancel(t.log, 'b'), () => t.ok('ub1')),
            (b) => Ask(() => Success(b))
        );
        const flow = () => Parallel([t.refuses('a'), Undo(unit(null), () => t.ok('ub'))]);
        const { result, trace } = await recordEffect(flow());
        assert.deepEqual(t.log, ['a', 'b', 'ub1', 'ub']);
        t.log.length = 0;
        const replay = await replayEffect(flow(), trace);
        assert.deepEqual(replay.result, result);
        const unreached = replay.unreached?.map((e) => `${e.command}@${e.path}`) ?? [];
        assert.ok(unreached.includes('Undo@0p1/0d/0s2'), `a decision is reported unreached: ${unreached.join(', ')}`);
        assert.ok(unreached.includes('ub1@0p1/0d/0u/0'), 'and so is the undo production ran');
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
    it("should answer 'started' outside a Parallel from a trace with no paths", async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('c')
        );
        const { result, trace } = await recordEffect(flow(null));
        // A trace with no paths predates recorded decisions, so it holds none.
        const unpathed = trace.trace.filter((e) => e.command !== 'Undo').map(({ path, ...entry }) => entry);
        assert.deepEqual(
            unpathed.map((e) => e.command),
            ['a', 'c', 'ua']
        );
        t.log.length = 0;
        const replay = await replayEffect(flow(null), { ...trace, trace: unpathed });
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
        assert.deepEqual(t.log, [], 'a replay runs no Command');
    });
});

describe('Undo: failed undos in a trace', function () {
    beforeEach(() => configureEffect());

    const failingUndo = () => {
        const t = track();
        return effectPipe(
            () => Undo(t.ok('a'), () => t.throws('ua')),
            () => t.refuses('b')
        );
    };

    it('should keep a failed undo in the trace, undoFailed', async () => {
        const { result, trace } = await recordEffect(failingUndo()(null));
        assert.deepEqual(result, Failure('b refused'));
        assert.equal(trace.undoFailed?.length, 1);
        const [{ error, ...rest }] = /** @type {any[]} */ (trace.undoFailed);
        assert.deepEqual(rest, { name: 'ua', path: '0u/' });
        assert.equal(error.name, 'Error');
        assert.equal(error.message, 'ua');
    });
    it('should still call the callers own onUndoFailed while recording', async () => {
        /** @type {any[]} */
        const heard = [];
        configureEffect({ onUndoFailed: (failure) => void heard.push(failure.name) });
        const { trace } = await recordEffect(failingUndo()(null));
        assert.deepEqual(heard, ['ua']);
        assert.equal(trace.undoFailed?.length, 1);
    });
    it('should leave undoFailed out of a run with none', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('b')
        );
        const { trace } = await recordEffect(flow(null));
        assert.equal('undoFailed' in trace, false);
    });
    it('should replay a trace that holds undoFailed, which is data only', async () => {
        const flow = failingUndo();
        const { result, trace } = await recordEffect(flow(null));
        const stored = JSON.parse(JSON.stringify(trace));
        assert.equal(stored.undoFailed.length, 1);
        const replay = await replayEffect(flow(null), stored);
        assert.deepEqual(replay.result, result);
        assert.deepEqual(replay.unreached, []);
    });
    it("should keep a bare recorder's failed undos when its onUndoFailed is installed", async () => {
        const rec = recorder();
        await runEffect(failingUndo()(null), undefined, { ...rec.hooks });
        assert.equal(rec.toTrace().undoFailed?.[0]?.name, 'ua');
    });
    it('should hand each toTrace call its own list of failed undos', async () => {
        const rec = recorder();
        await runEffect(failingUndo()(null), undefined, { ...rec.hooks });
        const first = rec.toTrace();
        first.undoFailed?.splice(0);
        assert.equal(rec.toTrace().undoFailed?.length, 1);
    });
});

describe('Undo: recorded start decisions', function () {
    beforeEach(() => configureEffect());

    /** The decision entries of a trace, which are the ones recorded as an `Undo` command. */
    const decisions = (/** @type {any} */ trace) =>
        trace.trace
            .filter((/** @type {any} */ e) => e.command === 'Undo')
            .map((/** @type {any} */ { startedAt, ...entry }) => entry);

    it('should record each undo decision as an entry', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => Undo(t.ok('b'), () => t.ok('ub')),
            () => t.refuses('c')
        );
        const { trace } = await recordEffect(flow(null));
        assert.deepEqual(decisions(trace), [
            { command: 'Undo', path: '1s0', result: 'started' },
            { command: 'Undo', path: '0s0', result: 'started' }
        ]);
        assert.ok(
            trace.trace.every((/** @type {any} */ e) => e.command === 'Undo' || 'durationMs' in e),
            'a Command entry keeps its timing'
        );
    });
    it('should record a refused decision and the outer start of the same undo', async () => {
        const t = track();
        const flow = Parallel([t.refuses('a'), Undo(afterCancel(t.log, 'b', true), () => t.ok('ub'))]);
        const { trace } = await recordEffect(flow);
        assert.deepEqual(decisions(trace), [
            { command: 'Undo', path: '0p1/0s2', result: 'refused' },
            { command: 'Undo', path: '0p1/0s0', result: 'started' }
        ]);
    });
    it('should not pass a decision through redact', async () => {
        const t = track();
        /** @type {string[]} */
        const seen = [];
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('b')
        );
        const { trace } = await recordEffect(flow(null), {
            redact: (value, name, kind) => (seen.push(`${name}:${kind}`), value)
        });
        assert.equal(decisions(trace).length, 1);
        assert.ok(!seen.some((s) => s.startsWith('Undo:')), `redact saw ${seen.join(', ')}`);
    });
    it('should count decisions against maxEntries', async () => {
        const t = track();
        const flow = effectPipe(
            () => Undo(t.ok('a'), () => t.ok('ua')),
            () => t.refuses('b')
        );
        // a, b, then the decision, then the undo's own step: three fit.
        const { trace } = await recordEffect(flow(null), { maxEntries: 2 });
        assert.equal(trace.trace.length, 2);
        assert.ok((trace.dropped ?? 0) >= 1);
        assert.deepEqual(decisions(trace), [], 'the decision came after the cap');
        const wide = await recordEffect(flow(null), { maxEntries: 3 });
        assert.deepEqual(decisions(wide.trace).length, 1);
        assert.equal(wide.trace.trace.length, 3);
    });
    it('should record no decision for a run that succeeds', async () => {
        const t = track();
        const flow = effectPipe(() => Undo(t.ok('a'), () => t.ok('ua')));
        const { trace } = await recordEffect(flow(null));
        assert.deepEqual(decisions(trace), []);
    });
});
