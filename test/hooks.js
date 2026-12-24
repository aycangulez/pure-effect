// @ts-check

import { strict as assert } from 'assert';
import {
    Success,
    Failure,
    Command,
    Retry,
    Parallel,
    Undo,
    commandName,
    effectPipe,
    runEffect,
    configureEffect,
    observer,
    recorder,
    recordEffect,
    replayEffect
} from '../index.js';
import { valueOf } from './helpers.js';

describe('configureEffect merging', function () {
    beforeEach(() => configureEffect());

    /** A Command whose thunk is named, so hooks can be asserted by name. */
    const work = (/** @type {any} */ value = 'ok') =>
        Command(
            function cmdWork() {
                return value;
            },
            (/** @type {any} */ v) => Success(v)
        );

    it("should call every layer's onUndoFailed, earliest first, and the per-call one last", async function () {
        /** @type {string[]} */
        const order = [];
        configureEffect({ onUndoFailed: () => void order.push('outer') });
        configureEffect({ onUndoFailed: async () => void order.push('inner') });
        const flow = effectPipe(
            () => Undo(work(), () => Failure('nope')),
            () => Failure('stop')
        );
        await runEffect(flow(null), {}, { onUndoFailed: () => void order.push('call') });
        assert.deepEqual(order, ['outer', 'inner', 'call']);
    });
    it('should leave out the global onUndoFailed under inherit: false', async function () {
        /** @type {string[]} */
        const order = [];
        configureEffect({ onUndoFailed: () => void order.push('global') });
        const flow = effectPipe(
            () => Undo(work(), () => Failure('nope')),
            () => Failure('stop')
        );
        await runEffect(flow(null), {}, { inherit: false });
        assert.deepEqual(order, []);
    });
    it('should nest onStep wrappers with the first config outermost', async function () {
        /** @type {string[]} */
        const order = [];
        const outer = async (/** @type {any} */ op) => {
            order.push('outer:in');
            const r = await op();
            order.push('outer:out');
            return r;
        };
        const inner = async (/** @type {any} */ op) => {
            order.push('inner:in');
            const r = await op();
            order.push('inner:out');
            return r;
        };
        configureEffect({ onStep: outer }, { onStep: inner });
        const result = await runEffect(work('ok'));
        assert.equal(result.type, 'Success');
        assert.deepEqual(order, ['outer:in', 'inner:in', 'inner:out', 'outer:out']);
    });

    it('should let recording and telemetry share the single onStep slot', async function () {
        /** @type {string[]} */
        const spans = [];
        const telemetry = async (/** @type {any} */ op, /** @type {any} */ step) => {
            spans.push(step.name);
            return await op();
        };
        const rec = recorder();
        configureEffect({ onStep: telemetry }, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart });
        const result = await runEffect(work('ok'));
        assert.equal(valueOf(result), 'ok');
        assert.deepEqual(spans, ['cmdWork']);
        assert.deepEqual(
            rec.entries.map(({ command, result }) => ({ command, result })),
            [{ command: 'cmdWork', result: 'ok' }]
        );
    });

    it('should propagate a thrown Command through every wrapper', async function () {
        /** @type {string[]} */
        const saw = [];
        const watcher = (/** @type {string} */ label) => async (/** @type {any} */ op) => {
            try {
                return await op();
            } catch (e) {
                saw.push(label);
                throw e;
            }
        };
        const rec = recorder();
        configureEffect(
            { onStep: watcher('a') },
            { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart },
            { onStep: watcher('b') }
        );
        const result = await runEffect(
            Command(
                function cmdBoom() {
                    throw new Error('boom');
                },
                (/** @type {any} */ v) => Success(v)
            )
        );
        assert.equal(result.type, 'Failure');
        assert.deepEqual(saw, ['b', 'a'], 'the error unwinds from innermost to outermost');
        assert.equal(rec.entries.length, 1, 'the recorder still captured the failing step');
        assert.ok('error' in rec.entries[0]);
    });

    it('should nest onRun wrappers and hand each the flowName, initialInput and context, and the result', async function () {
        /** @type {any[]} */
        const seen = [];
        const wrap = (/** @type {string} */ label) => async (/** @type {any} */ op, /** @type {any} */ run) => {
            seen.push([label, run.flowName, run.initialInput, run.context]);
            return await op();
        };
        configureEffect({ onRun: wrap('a') }, { onRun: wrap('b') });
        const context = { tenant: 'acme' };
        const flow = effectPipe((/** @type {string} */ input) => work(input));
        const result = await runEffect(flow('ok'), context, { flowName: 'checkout' });
        assert.equal(valueOf(result), 'ok');
        assert.deepEqual(seen, [
            ['a', 'checkout', 'ok', context],
            ['b', 'checkout', 'ok', context]
        ]);
        assert.equal(seen[1][3], context, 'the object the run was given, passed on by the outer layer');
    });

    it('should pass onRun an empty flowName when the run names none, whatever the context holds', async function () {
        // The name moved out of the context, so a context's own flowName field is data the flow reads, not the name.
        /** @type {any[]} */
        const seen = [];
        configureEffect({
            onRun: async (/** @type {any} */ op, /** @type {any} */ run) => {
                seen.push(run.flowName);
                return await op();
            }
        });
        await runEffect(work('ok'));
        await runEffect(work('ok'), {});
        await runEffect(work('ok'), { flowName: 'data' });
        assert.deepEqual(seen, ['', '', '']);
    });

    it('should refuse a flowName that is not a string, and one given to configureEffect', function () {
        assert.throws(() => configureEffect(/** @type {any} */ ({ flowName: 'checkout' })), TypeError);
        return Promise.all(
            [1, null, ['checkout']].map((name) =>
                assert.rejects(
                    runEffect(work('ok'), undefined, /** @type {any} */ ({ flowName: name })),
                    /^TypeError: callConfig\.flowName must be a string/
                )
            )
        );
    });

    it('should refuse an onStep, onRun or onBeforeCommand that declares more than two parameters', async function () {
        // Each is called with two arguments, so a third parameter, as a hook written for the older positional shape
        // declares, would always be undefined.
        const cases = /** @type {[string, any, string][]} */ ([
            [
                'onStep',
                async (
                    /** @type {any} */ n,
                    /** @type {any} */ t,
                    /** @type {any} */ op,
                    /** @type {any} */ p,
                    /** @type {any} */ s
                ) => await op(),
                '5 parameters, and it is called with two: (op, step), and step holds its name, type and path.'
            ],
            [
                'onRun',
                async (/** @type {any} */ op, /** @type {any} */ flowName, /** @type {any} */ input) => await op(),
                '3 parameters, and it is called with two: (op, run), and run holds its flowName, initialInput and context.'
            ],
            [
                'onBeforeCommand',
                (/** @type {any} */ command, /** @type {any} */ context, /** @type {any} */ step) => {},
                '3 parameters, and it is called with two: (command, step), and step holds the context as step.context.'
            ]
        ]);
        for (const [name, hook, rest] of cases) {
            assert.throws(
                () => configureEffect({ [name]: hook }),
                (/** @type {any} */ e) =>
                    e instanceof TypeError && e.message === `configureEffect's ${name} declares ${rest}`
                        ? true
                        : assert.fail(e.message)
            );
            await assert.rejects(runEffect(work('ok'), {}, { [name]: hook }), (/** @type {any} */ e) =>
                e instanceof TypeError && e.message === `callConfig.${name} declares ${rest}`
                    ? true
                    : assert.fail(e.message)
            );
        }
        // Two parameters, or fewer, pass.
        configureEffect({
            onStep: async (/** @type {any} */ op, /** @type {any} */ step) => await op(),
            onRun: async (/** @type {any} */ op) => await op(),
            onBeforeCommand: () => {}
        });
        assert.equal(valueOf(await runEffect(work('ok'))), 'ok');
    });

    it('should not count the parameters of an onUndoFailed or onUndoStart listener', async function () {
        // Only the three wrapping hooks changed shape; a listener declaring a spare parameter is left alone.
        const spare = /** @type {any} */ (
            (/** @type {any} */ event, /** @type {any} */ context, /** @type {any} */ extra) => {}
        );
        configureEffect({ onUndoFailed: spare, onUndoStart: spare });
        assert.equal(valueOf(await runEffect(work('ok'), {}, { onUndoFailed: spare, onUndoStart: spare })), 'ok');
    });

    it('should run every onBeforeCommand interceptor in order', async function () {
        /** @type {string[]} */
        const calls = [];
        configureEffect(
            { onBeforeCommand: async (/** @type {any} */ c) => void calls.push(`a:${c.cmd.name}`) },
            { onBeforeCommand: async (/** @type {any} */ c) => void calls.push(`b:${c.cmd.name}`) }
        );
        await runEffect(work('ok'));
        assert.deepEqual(calls, ['a:cmdWork', 'b:cmdWork']);
    });

    it('should leave slots no layer defines at their defaults, and tolerate gaps', async function () {
        /** @type {string[]} */
        const intercepted = [];
        configureEffect({ onBeforeCommand: async (/** @type {any} */ c) => void intercepted.push(c.cmd.name) });

        // A second layer naming only onStep adds to the first rather than displacing it, the undefined
        // and empty configurations are ignored, and onRun, which no layer names, stays at its default.
        configureEffect({ onStep: async (/** @type {any} */ op) => await op() }, undefined, {});
        assert.equal(valueOf(await runEffect(work('ok'))), 'ok');
        assert.deepEqual(intercepted, ['cmdWork'], 'the earlier layer still runs');
    });

    it('should stack a second call on top of the first, and remove only that layer', async function () {
        // Each call adds a layer. Under the old one-slot rule the second call displaced the first and the
        // returned function restored a snapshot, which needed a guard against interleaved installs.
        /** @type {string[]} */
        const order = [];
        configureEffect({
            onStep: async (/** @type {any} */ op) => (order.push('first'), await op())
        });
        const remove = configureEffect({
            onStep: async (/** @type {any} */ op) => (order.push('second'), await op())
        });
        await runEffect(work('ok'));
        assert.deepEqual(order, ['first', 'second'], 'both ran, the earlier layer outermost');

        order.length = 0;
        remove();
        await runEffect(work('ok'));
        assert.deepEqual(order, ['first'], 'removing the second layer left the first in place');
    });

    it('should stack separate calls exactly as one call with several configurations', async function () {
        /** @type {string[]} */
        const viaOne = [];
        /** @type {string[]} */
        const viaTwo = [];
        /** @param {string[]} log @param {string} label */
        const tag = (log, label) => ({
            onStep: async (/** @type {any} */ op) => {
                log.push(`${label}>`);
                const r = await op();
                log.push(`<${label}`);
                return r;
            },
            onBeforeCommand: async () => {
                log.push(`${label}!`);
            }
        });
        configureEffect(tag(viaOne, 'a'), tag(viaOne, 'b'));
        await runEffect(work('ok'));
        configureEffect();
        configureEffect(tag(viaTwo, 'a'));
        configureEffect(tag(viaTwo, 'b'));
        await runEffect(work('ok'));
        assert.deepEqual(viaTwo, viaOne);
        assert.deepEqual(viaOne, ['a!', 'b!', 'a>', 'b>', '<b', '<a']);
    });

    it('should make removing a layer idempotent', async function () {
        /** @type {string[]} */
        const seen = [];
        const removeA = configureEffect({
            onStep: async (/** @type {any} */ op) => (seen.push('a'), await op())
        });
        configureEffect({
            onStep: async (/** @type {any} */ op) => (seen.push('b'), await op())
        });
        removeA();
        removeA();
        await runEffect(work('ok'));
        assert.deepEqual(seen, ['b'], 'a second removal took nothing else with it');
    });

    it('should remove the only layer back to no hooks', async function () {
        /** @type {string[]} */
        const seen = [];
        const remove = configureEffect({
            onStep: async (/** @type {any} */ op, /** @type {any} */ step) => (seen.push(step.name), await op())
        });
        await runEffect(work('ok'));
        remove();
        await runEffect(work('ok'));
        assert.deepEqual(seen, ['cmdWork'], 'the second run had no hooks at all');
    });

    it('should leave a newer layer in place when an older one is removed', async function () {
        /** @type {string[]} */
        const a = [];
        /** @type {string[]} */
        const b = [];
        const removeA = configureEffect({
            onStep: async (/** @type {any} */ op, /** @type {any} */ step) => (a.push(step.name), await op())
        });
        configureEffect({
            onStep: async (/** @type {any} */ op, /** @type {any} */ step) => (b.push(step.name), await op())
        });

        removeA();
        await runEffect(work('ok'));
        assert.deepEqual(b, ['cmdWork'], "B's layer survived A's removal");
        assert.deepEqual(a, [], 'and A is gone');
    });

    it('should remove every layer when called with nothing', async function () {
        /** @type {string[]} */
        const seen = [];
        configureEffect({
            onStep: async (/** @type {any} */ op, /** @type {any} */ step) => (seen.push(step.name), await op())
        });
        await runEffect(work('ok'));
        configureEffect();
        await runEffect(work('ok'));
        assert.deepEqual(seen, ['cmdWork'], 'the second run ran with no hooks at all');
    });

    it('should install nothing and remove nothing when every argument is absent', async function () {
        // `configureEffect(flag ? hooks : undefined)` is a conditional install, not a reset. Only a call
        // with no arguments at all removes every layer; a call whose arguments are all absent adds no
        // layer, leaves the host's wiring alone, and hands back a remover that has nothing to remove.
        /** @type {string[]} */
        const seen = [];
        configureEffect({
            onStep: async (/** @type {any} */ op, /** @type {any} */ step) => (seen.push(step.name), await op())
        });
        const remove = configureEffect(undefined);
        await runEffect(work('ok'));
        assert.deepEqual(seen, ['cmdWork'], 'the host layer survived configureEffect(undefined)');
        remove();
        configureEffect(undefined, undefined);
        await runEffect(work('ok'));
        assert.deepEqual(seen, ['cmdWork', 'cmdWork'], 'still installed after removing the empty call');
    });
});

describe('What onStep is told about a step', function () {
    beforeEach(() => configureEffect());

    /** Collects each step a hook is told about, keyed by its name and path. */
    const watch = () => {
        /** @type {Record<string, any>} */
        const steps = {};
        /** @type {import('../index.js').StepRunner} */
        const onStep = async (op, step) => {
            steps[`${step.name}@${step.path}`] = step;
            return await op();
        };
        return { steps, onStep };
    };

    it('should hand a Command its attempts, its branches and its meta', async function () {
        let calls = 0;
        const flaky = Command(
            function cmdFlaky() {
                calls++;
                return calls < 3 ? Promise.reject(new Error('down')) : Promise.resolve('up');
            },
            { name: 'cmdFlaky', external: true }
        );
        const plain = Command(function cmdPlain() {
            return Promise.resolve(1);
        });
        const { steps, onStep } = watch();
        const result = await runEffect(Parallel([plain, Retry(flaky, { retries: 2, delay: 0 })]), {}, { onStep });
        assert.deepEqual(result, Success([1, 'up']));
        const flakyMeta = { name: 'cmdFlaky', external: true };
        assert.deepEqual(steps, {
            'Parallel@0p': {
                name: 'Parallel',
                type: 'Parallel',
                path: '0p',
                attempts: [],
                branches: [],
                meta: undefined,
                context: {},
                flowName: ''
            },
            'cmdPlain@0p0/0': {
                name: 'cmdPlain',
                type: 'Command',
                path: '0p0/0',
                attempts: [],
                branches: [0],
                meta: undefined,
                context: {},
                flowName: ''
            },
            'cmdFlaky@0p1/0r0/0': {
                name: 'cmdFlaky',
                type: 'Command',
                path: '0p1/0r0/0',
                attempts: [0],
                branches: [1],
                meta: flakyMeta,
                context: {},
                flowName: ''
            },
            'cmdFlaky@0p1/0r1/0': {
                name: 'cmdFlaky',
                type: 'Command',
                path: '0p1/0r1/0',
                attempts: [1],
                branches: [1],
                meta: flakyMeta,
                context: {},
                flowName: ''
            },
            'cmdFlaky@0p1/0r2/0': {
                name: 'cmdFlaky',
                type: 'Command',
                path: '0p1/0r2/0',
                attempts: [2],
                branches: [1],
                meta: flakyMeta,
                context: {},
                flowName: ''
            }
        });
    });

    it('should list the attempt at each Retry outermost first, and none for a fallback', async function () {
        let calls = 0;
        const down = Command(function cmdDown() {
            calls++;
            return Promise.reject(new Error('down'));
        });
        const cached = Command(function cmdCached() {
            return Promise.resolve('cached');
        });
        const inner = Retry(down, { retries: 1, delay: 0 });
        const flow = Retry(inner, { retries: 1, delay: 0, onExhausted: () => cached });
        const { steps, onStep } = watch();
        const result = await runEffect(flow, {}, { onStep });
        assert.deepEqual(result, Success('cached'));
        assert.equal(calls, 4);
        assert.deepEqual(
            Object.entries(steps).map(([key, step]) => [key, step.attempts]),
            [
                ['cmdDown@0r0/0r0/0', [0, 0]],
                ['cmdDown@0r0/0r1/0', [0, 1]],
                ['cmdDown@0r1/0r0/0', [1, 0]],
                ['cmdDown@0r1/0r1/0', [1, 1]],
                ['cmdCached@0rf/0', []]
            ]
        );
    });

    it('should mark a step run as part of an undo with undo: true', async function () {
        const named = (/** @type {string} */ name) => Command(() => Promise.resolve(name), { name });
        /** @type {Record<string, any>} */
        const steps = {};
        const flow = effectPipe(
            () => Undo(named('hold'), () => named('release')),
            () =>
                Command(
                    () => Promise.resolve('charge'),
                    () => Failure('refused'),
                    { name: 'charge' }
                )
        );
        await runEffect(
            flow(null),
            {},
            {
                onStep: async (op, step) => {
                    steps[step.path] = step;
                    return await op();
                }
            }
        );
        assert.equal(steps['0u/0']?.undo, true);
        assert.ok(!('undo' in steps['0d/0']));
        assert.ok(!('undo' in steps['1']));
    });

    it('should hand onBeforeCommand the same step as onStep', async function () {
        const named = (/** @type {string} */ name) => Command(() => Promise.resolve(name), { name });
        /** @type {any[]} */
        const before = [];
        /** @type {any[]} */
        const during = [];
        await runEffect(
            Parallel([named('x'), Retry(named('y'), { retries: 1, delay: 0 })]),
            {},
            {
                onBeforeCommand: (cmd, step) => {
                    before.push([commandName(cmd), step]);
                },
                onStep: async (op, step) => {
                    if (step.type === 'Command') during.push([step.name, step]);
                    return await op();
                }
            }
        );
        assert.equal(before.length, 2);
        assert.deepEqual(before, during);
        assert.deepEqual(before[1][1], {
            name: 'y',
            type: 'Command',
            path: '0p1/0r0/0',
            attempts: [0],
            branches: [1],
            meta: { name: 'y' },
            context: {},
            flowName: ''
        });
    });

    it('should hand every layer and a per-call hook the same step', async function () {
        /** @type {any[]} */
        const seen = [];
        /** @type {import('../index.js').StepRunner} */
        const onStep = async (op, step) => {
            seen.push(step);
            return await op();
        };
        configureEffect({ onStep });
        configureEffect({ onStep });
        const tagged = Command(
            function cmdTagged() {
                return Promise.resolve('ok');
            },
            { tenant: 't1' }
        );
        await runEffect(tagged, {}, { onStep });
        assert.equal(seen.length, 3);
        for (const step of seen)
            assert.deepEqual(step, {
                name: 'cmdTagged',
                type: 'Command',
                path: '0',
                attempts: [],
                branches: [],
                meta: { tenant: 't1' },
                context: {},
                flowName: ''
            });
    });

    it("should hand every step, veto check and Parallel the run's flowName, and a replay's the trace's", async function () {
        const named = (/** @type {string} */ name) => Command(() => Promise.resolve(name), { name });
        const flow = effectPipe(
            () => Undo(Parallel([named('hold')]), () => named('release')),
            () => Failure('refused')
        );
        /** @type {string[]} */
        const seen = [];
        configureEffect({
            onStep: async (op, step) => (seen.push(`step ${step.name} ${step.flowName}`), await op()),
            onBeforeCommand: (command, step) => void seen.push(`before ${step.name} ${step.flowName}`)
        });
        const expected = [
            'step Parallel book',
            'before hold book',
            'step hold book',
            'before release book',
            'step release book'
        ];
        const { trace } = await recordEffect(flow(1), { flowName: 'book' });
        assert.deepEqual(seen, expected);
        seen.length = 0;
        await replayEffect(flow(1), trace, { hooks: true });
        assert.deepEqual(seen, expected);
    });

    it("should hand every step the run's own context, in a branch, a retry and an undo", async function () {
        const named = (/** @type {string} */ name) => Command(() => Promise.resolve(name), { name });
        let charges = 0;
        const charge = Command(
            () => (++charges < 2 ? Promise.reject(new Error('timeout')) : Promise.resolve('charged')),
            () => Failure('refused'),
            { name: 'charge' }
        );
        const flow = effectPipe(
            () => Undo(Parallel([named('hold'), named('price')]), () => named('release')),
            () => Retry(charge, { retries: 1, delay: 0 })
        );
        const context = { requestId: 'req-7' };
        const { steps, onStep } = watch();
        const result = await runEffect(flow(null), context, { onStep });
        assert.deepEqual(result, Failure('refused'));
        assert.deepEqual(Object.keys(steps), [
            'Parallel@0d/0p',
            'hold@0d/0p0/0',
            'price@0d/0p1/0',
            'charge@1r0/0',
            'charge@1r1/0',
            'release@0u/0'
        ]);
        // The object the run was given, not a copy, as onRun and onBeforeCommand get it.
        for (const step of Object.values(steps)) assert.equal(step.context, context);
    });

    it("should hand onBeforeCommand the run's own context as step.context, and {} for a run given none", async function () {
        /** @type {any[]} */
        const contexts = [];
        const one = () =>
            Command(function cmdOne() {
                return Promise.resolve(1);
            });
        /** @type {import('../index.js').CommandInterceptor} */
        const onBeforeCommand = (cmd, step) => void contexts.push(step.context);
        const context = { tenant: 'acme' };
        await runEffect(one(), context, { onBeforeCommand });
        await runEffect(one(), undefined, { onBeforeCommand });
        assert.equal(contexts.length, 2);
        assert.equal(contexts[0], context, 'the object the run was given, not a copy');
        assert.deepEqual(contexts[1], {});
    });

    it("should hand a replay's steps the context the replay runs with", async function () {
        const cmdLoad = () => Promise.resolve('loaded');
        const flow = () => effectPipe(() => Command(cmdLoad))(null);
        const { trace } = await recordEffect(flow(), { context: { requestId: 'req-live' } });
        /** @type {any[]} */
        const seen = [];
        configureEffect({
            onStep: async (op, step) => {
                seen.push(step.context);
                return await op();
            }
        });
        await replayEffect(flow(), trace, { hooks: true });
        await replayEffect(flow(), trace, { hooks: true, context: { requestId: 'req-local' } });
        assert.deepEqual(seen, [{ requestId: 'req-live' }, { requestId: 'req-local' }]);
    });
});

describe('Per-call inherit', function () {
    beforeEach(() => configureEffect());
    afterEach(() => configureEffect());

    /** @param {string} name */
    const cmd = (name) =>
        Command(
            () => name,
            (/** @type {any} */ r) => Success(r),
            { name }
        );

    /** @param {string[]} log @param {string} label */
    const tagStep = (log, label) => async (/** @type {any} */ op) => {
        log.push(`${label}:before`);
        try {
            return await op();
        } finally {
            log.push(`${label}:after`);
        }
    };

    /** @param {string[]} log */
    const globalWiring = (log) => ({
        onStep: tagStep(log, 'global'),
        onRun: async (/** @type {any} */ op) => (log.push('run'), await op()),
        onBeforeCommand: async () => {
            log.push('global-intercept');
        }
    });

    it('should nest per-call hooks inside the global ones by default', async function () {
        // Adding, not replacing: a per-call hook used to switch the global one off for that run, which
        // is how recordEffect inside an instrumented application silently produced runs with no spans.
        /** @type {string[]} */
        const log = [];
        configureEffect(globalWiring(log));
        const result = await runEffect(
            cmd('a'),
            {},
            {
                onStep: tagStep(log, 'local'),
                onBeforeCommand: async () => {
                    log.push('local-intercept');
                }
            }
        );
        assert.equal(result.type, 'Success');
        assert.deepEqual(log, [
            'run',
            'global-intercept',
            'local-intercept',
            'global:before',
            'local:before',
            'local:after',
            'global:after'
        ]);
    });

    it('should behave the same with inherit: true spelled out', async function () {
        /** @type {string[]} */
        const log = [];
        configureEffect(globalWiring(log));
        await runEffect(cmd('a'), {}, { inherit: true, onStep: tagStep(log, 'local') });
        assert.deepEqual(log, [
            'run',
            'global-intercept',
            'global:before',
            'local:before',
            'local:after',
            'global:after'
        ]);
    });

    it('should consult nothing global under inherit: false, falling back to library defaults', async function () {
        /** @type {string[]} */
        const log = [];
        let calls = 0;
        const flaky = Command(() => {
            calls++;
            throw new Error('down');
        });
        configureEffect(globalWiring(log));
        const result = await runEffect(Retry(flaky, { delay: 0 }), {}, { inherit: false });
        assert.equal(result.type, 'Failure');
        assert.deepEqual(log, [], 'no global hook fired');
        assert.equal(calls, 4, 'the library retry defaults applied, as they do under any inherit');
    });

    it('should still apply per-call hooks under inherit: false', async function () {
        /** @type {string[]} */
        const log = [];
        configureEffect(globalWiring(log));
        await runEffect(cmd('a'), {}, { inherit: false, onStep: tagStep(log, 'local') });
        assert.deepEqual(log, ['local:before', 'local:after']);
    });

    it('should reject a non-boolean rather than guessing', async function () {
        await assert.rejects(
            runEffect(cmd('a'), {}, /** @type {any} */ ({ inherit: 'all' })),
            (/** @type {any} */ e) =>
                e instanceof TypeError && /true or false/.test(e.message) && /"all"/.test(e.message)
        );
    });

    it('should record under the global onStep with recordEffect', async function () {
        /** @type {string[]} */
        const log = [];
        configureEffect({ onStep: tagStep(log, 'global') });
        const { result, trace } = await recordEffect(cmd('a'));
        assert.equal(result.type, 'Success');
        assert.deepEqual(log, ['global:before', 'global:after'], 'tracing kept running');
        assert.equal(trace.trace.length, 1, 'and the run was recorded');
    });

    it('should keep a default replay away from every global hook', async function () {
        /** @type {string[]} */
        const log = [];
        let ran = 0;
        const flow = () =>
            Command(
                () => ++ran,
                (/** @type {any} */ r) => Success(r),
                { name: 'cmdA' }
            );
        const { trace } = await recordEffect(flow());
        configureEffect(globalWiring(log));
        const { result } = await replayEffect(flow(), trace);
        assert.equal(result.type, 'Success');
        assert.deepEqual(log, []);
        assert.equal(ran, 1, 'the recording ran it once; the replay not at all');
    });

    it('should let a replay with hooks run under the global hooks without executing Commands', async function () {
        /** @type {string[]} */
        const log = [];
        let ran = 0;
        const flow = () =>
            Command(
                () => ++ran,
                (/** @type {any} */ r) => Success(r),
                { name: 'cmdA' }
            );
        const { trace } = await recordEffect(flow());
        configureEffect(globalWiring(log));
        const { result } = await replayEffect(flow(), trace, { hooks: true });
        assert.equal(result.type, 'Success');
        assert.deepEqual(log, ['run', 'global-intercept', 'global:before', 'global:after']);
        assert.equal(ran, 1, 'the global onStep observed the replayed step, and the Command still did not run');
    });

    it('should name what an inherit that is not a boolean holds', async function () {
        // The message printed it with JSON.stringify, which gives undefined for a function or a symbol and throws its
        // own TypeError for a BigInt, so the message said nothing, or the wrong thing.
        const cases = /** @type {[any, RegExp][]} */ ([
            ['false', /got the string "false"\.$/],
            [Symbol('on'), /got the symbol Symbol\(on\)\.$/],
            [1n, /got the bigint 1\.$/],
            [() => true, /got a function/]
        ]);
        for (const [inherit, named] of cases) {
            await assert.rejects(runEffect(cmd('a'), {}, { inherit }), (/** @type {any} */ e) =>
                e instanceof TypeError && /^callConfig\.inherit must be true or false, got /.test(e.message)
                    ? named.test(e.message) || assert.fail(e.message)
                    : assert.fail(e.message)
            );
        }
    });
});

describe('Where a throw comes from', function () {
    beforeEach(function () {
        configureEffect();
    });

    // A throw is an I/O fault only when the Command's function threw it. The interpreter's catch used to
    // wrap the interceptor and the Command's `next` as well, so a guardrail's veto and a bug in pure
    // code were both reported as "the I/O broke": `Retry` re-ran a Command that had succeeded because a
    // TypeError followed it, and retried a guardrail the docs say aborts.

    it('should treat a throwing onBeforeCommand as an abort, not retried', async function () {
        let calls = 0;
        let vetoes = 0;
        configureEffect({
            onBeforeCommand: async () => {
                vetoes++;
                throw new Error('tenant not allowed');
            }
        });
        const result = await runEffect(
            Retry(
                Command(function cmdWork() {
                    calls++;
                    return 'ok';
                }),
                { retries: 3, delay: 0, onExhausted: () => Success('fallback') }
            ),
            {}
        );
        assert.equal(result.type, 'Failure');
        assert.equal(/** @type {any} */ (result).error.message, 'tenant not allowed', 'an abort arrives unwrapped');
        assert.equal(vetoes, 1, 'the veto is not asked again');
        assert.equal(calls, 0, 'the vetoed Command never runs');
    });

    it('should reject when a Command next throws, and not run the I/O again', async function () {
        let calls = 0;
        const bug = new TypeError('bug in next');
        const flow = Retry(
            Command(
                function cmdWork() {
                    calls++;
                    return 'ok';
                },
                () => {
                    throw bug;
                }
            ),
            { retries: 2, delay: 0 }
        );
        await assert.rejects(runEffect(flow), (e) => e === bug);
        assert.equal(calls, 1, 'the I/O succeeded, so it is not repeated for a bug that followed it');
    });

    it('should reject when a pure step after a Command throws', async function () {
        const flow = effectPipe(
            () =>
                Command(function cmdLoad() {
                    return { items: null };
                }),
            (/** @type {any} */ order) => Success(order.items.length)
        )(null);
        await assert.rejects(runEffect(flow), TypeError);
    });

    it('should reject with a non-Error value thrown from next', async function () {
        const flow = Command(
            function cmdWork() {
                return 'ok';
            },
            () => {
                throw 'plain string';
            }
        );
        await assert.rejects(runEffect(flow), (e) => e === 'plain string');
    });

    it('should cancel the siblings of a branch whose next throws, and wait for them', async function () {
        const bug = new TypeError('bug in branch');
        let secondStarted = false;
        let firstSettled = false;
        const slow = Command(
            async function cmdSlow() {
                await new Promise((r) => setTimeout(r, 30));
                firstSettled = true;
                return 'slow';
            },
            () =>
                Command(function cmdAfter() {
                    secondStarted = true;
                    return 'after';
                })
        );
        const broken = Command(
            function cmdBroken() {
                return 'ok';
            },
            () => {
                throw bug;
            }
        );
        for (const options of [undefined, { settled: true }, { limit: 1 }]) {
            secondStarted = false;
            firstSettled = false;
            // Cast: the loop makes `settled` a plain boolean, which the declarations refuse on purpose.
            await assert.rejects(runEffect(Parallel([broken, slow], /** @type {any} */ (options))), (e) => e === bug);
            assert.equal(firstSettled, options?.limit ? false : true, 'a started sibling is awaited');
            assert.equal(secondStarted, false, 'a cancelled sibling starts no further Commands');
        }
    });

    it('should reject a replay whose next throws rather than returning a Failure', async function () {
        let broken = false;
        const flow = () =>
            Command(
                function cmdWork() {
                    return 'ok';
                },
                (/** @type {any} */ v) => {
                    if (broken) throw new TypeError('regression');
                    return Success(v);
                }
            );
        const { trace } = await recordEffect(flow());
        broken = true;
        await assert.rejects(replayEffect(flow(), trace), TypeError);
    });

    it('should still fold a throwing Command function into a retried I/O fault', async function () {
        let calls = 0;
        const result = await runEffect(
            Retry(
                Command(function cmdFlaky() {
                    calls++;
                    throw new Error('socket reset');
                }),
                { retries: 2, delay: 0 }
            )
        );
        assert.equal(/** @type {any} */ (result).error.retryExhausted, true);
        assert.equal(calls, 3);
    });

    it('should reject when an onStep hook throws after the Command succeeded, and not run it again', async function () {
        // A telemetry hook whose exporter fails once the Command has returned. The work is done, so this
        // is a bug in the hook, and retrying it charged the card once per attempt.
        let charges = 0;
        const exporterFull = new Error('exporter queue full');
        configureEffect({
            onStep: async (op) => {
                await op();
                throw exporterFull;
            }
        });
        const flow = Retry(
            Command(function cmdCharge() {
                charges++;
                return { charged: true };
            }),
            { retries: 2, delay: 0, onExhausted: () => Success({ charged: false }) }
        );
        await assert.rejects(runEffect(flow), (e) => e === exporterFull);
        assert.equal(charges, 1, 'a Command that succeeded is not repeated for a hook that failed after it');
    });

    it('should reject when an onStep hook calls op and returns nothing, rather than hand next undefined', async function () {
        // A metrics hook that awaited op and forgot the return turned "email taken" into undefined, so the flow
        // saved a duplicate account while a recorder inside the hook kept the real answer.
        let saves = 0;
        configureEffect({
            onStep: async (op) => {
                await op();
            }
        });
        const flow = effectPipe(
            () =>
                Command(
                    function cmdFindUser() {
                        return { id: 1 };
                    },
                    (found) => (found ? Failure('Email already in use.') : Success('free'))
                ),
            () =>
                Command(function cmdSaveUser() {
                    saves++;
                    return { id: 2 };
                })
        )({ email: 'taken@x.com' });
        // Matched up to "although", since a hook that did not wait for op is told so in the same place.
        await assert.rejects(
            runEffect(flow),
            (e) =>
                e instanceof TypeError && /'cmdFindUser' at path '0' and returned undefined, although/.test(e.message)
        );
        assert.equal(saves, 0, 'the flow must not continue as though no user was found');
    });

    it('should reject when an onStep hook calls op without waiting for it, rather than hand next undefined', async function () {
        // The same hook without its await. The check ran when the hook returned, while a Command that took any
        // time was still running, so the found user still became undefined and the duplicate was saved.
        let saves = 0;
        configureEffect({
            onStep: async (op) => {
                op();
            }
        });
        const flow = effectPipe(
            () =>
                Command(
                    async function cmdFindUser() {
                        await new Promise((r) => setTimeout(r, 5));
                        return { id: 1 };
                    },
                    (found) => (found ? Failure('Email already in use.') : Success('free'))
                ),
            () =>
                Command(async function cmdSaveUser() {
                    await new Promise((r) => setTimeout(r, 5));
                    saves++;
                    return { id: 2 };
                })
        )({ email: 'taken@x.com' });
        await assert.rejects(
            runEffect(flow),
            (e) => e instanceof TypeError && /'cmdFindUser'.*before op had finished/.test(e.message)
        );
        assert.equal(saves, 0, 'the flow must not continue as though no user was found');
    });

    it('should reject when an onRun hook returns something other than an outcome', async function () {
        // runEffect resolved with whatever the hook returned, so a hook that dropped op's result handed the caller 5,
        // and `result.type` read undefined.
        configureEffect({ onRun: async () => /** @type {any} */ (5) });
        await assert.rejects(
            runEffect(Success(1)),
            (e) =>
                e instanceof TypeError && /An onRun hook returned the number 5, not the run's outcome/.test(e.message)
        );
        // An outcome of the hook's own stays allowed, as a hook that answers without running the flow returns one.
        configureEffect();
        configureEffect({ onRun: async () => Failure('Maintenance window.') });
        assert.deepEqual(await runEffect(Success(1)), Failure('Maintenance window.'));
    });

    it('should wait for the run before rejecting an onRun hook that called op without waiting for it', async function () {
        let finished = false;
        configureEffect({
            // The types refuse this hook, as they should; plain JavaScript does not.
            onRun: /** @type {any} */ (
                async (/** @type {() => Promise<unknown>} */ op) => {
                    op();
                }
            )
        });
        const flow = Command(async function cmdSlow() {
            await new Promise((resolve) => setTimeout(resolve, 10));
            finished = true;
            return 'done';
        });
        await assert.rejects(
            runEffect(flow),
            (e) => e instanceof TypeError && /onRun hook returned undefined before op had finished/.test(e.message)
        );
        assert.ok(finished, 'the run must not go on after runEffect has rejected');
    });

    it('should treat a throw from an op the hook did not wait for as an I/O fault', async function () {
        // Judged as though the hook had awaited op, which a hook missing only its return does. The throw was
        // otherwise left unobserved, so the step passed as a success and the rejection went unhandled.
        let calls = 0;
        configureEffect({
            onStep: async (op) => {
                op();
            }
        });
        const result = await runEffect(
            Retry(
                Command(async function cmdFlaky() {
                    calls++;
                    await new Promise((r) => setTimeout(r, 5));
                    throw new Error('socket reset');
                }),
                { retries: 1, delay: 0 }
            )
        );
        assert.equal(/** @type {any} */ (result).error.retryExhausted, true);
        assert.equal(/** @type {any} */ (result).error.lastError.message, 'socket reset');
        assert.equal(calls, 2);
    });

    it('should not hold up a hook that returns its own value without waiting for op', async function () {
        // Only a hook that returns undefined is waited for. One that answers for itself while the Command is still
        // running, as a timeout with a fallback does, has decided the step.
        let release = () => {};
        const slow = Command(function cmdSlowLookup() {
            return new Promise((resolve) => {
                release = () => resolve('late');
            });
        });
        configureEffect({
            onStep: async (op) => {
                op();
                return 'fallback';
            }
        });
        const heldUp = new Promise((resolve) => setTimeout(() => resolve('held up'), 100));
        const outcome = await Promise.race([runEffect(slow), heldUp]);
        release();
        assert.deepEqual(outcome, Success('fallback'));
    });

    it('should let a hook return undefined when there was no result to lose', async function () {
        // Replay answers without calling op, a Command can return undefined itself, and a Parallel's op returns
        // its decision, which the interpreter takes from op rather than from the hook.
        const one = () =>
            Command(function cmdOne() {
                return 1;
            });
        assert.deepEqual(await runEffect(one(), {}, { onStep: async () => undefined }), Success(undefined));

        const nothing = Command(function cmdNothing() {
            return undefined;
        });
        const forgetful = {
            onStep: /** @type {import('../index.js').StepRunner} */ (async (op) => void (await op()))
        };
        assert.deepEqual(await runEffect(nothing, {}, forgetful), Success(undefined));

        const slowNothing = Command(async function cmdSlowNothing() {
            await new Promise((r) => setTimeout(r, 5));
            return undefined;
        });
        const unwaiting = { onStep: /** @type {import('../index.js').StepRunner} */ (async (op) => void op()) };
        assert.deepEqual(await runEffect(slowNothing, {}, unwaiting), Success(undefined));

        /** @type {import('../index.js').StepRunner} */
        const dropsOnlyParallel = async (op, step) => {
            const result = await op();
            return step.type === 'Parallel' ? undefined : result;
        };
        assert.deepEqual(await runEffect(Parallel([one()]), {}, { onStep: dropsOnlyParallel }), Success([1]));
    });

    it('should still retry an onStep hook that throws without calling op', async function () {
        // How replay reports a recorded error, and how a circuit breaker written as a hook refuses a call.
        let refusals = 0;
        let calls = 0;
        configureEffect({
            onStep: async () => {
                refusals++;
                throw new Error('circuit open');
            }
        });
        const result = await runEffect(
            Retry(
                Command(function cmdWork() {
                    calls++;
                    return 'ok';
                }),
                { retries: 2, delay: 0 }
            )
        );
        assert.equal(/** @type {any} */ (result).error.retryExhausted, true);
        assert.equal(refusals, 3);
        assert.equal(calls, 0);
    });

    it('should still retry when a hook rethrows the Command error as a different error', async function () {
        let calls = 0;
        configureEffect({
            onStep: async (op, step) => {
                try {
                    return await op();
                } catch (e) {
                    throw new Error(`${step.name} failed`, { cause: e });
                }
            }
        });
        const result = await runEffect(
            Retry(
                Command(function cmdFlaky() {
                    calls++;
                    throw new Error('socket reset');
                }),
                { retries: 2, delay: 0 }
            )
        );
        assert.equal(calls, 3, 'the Command failed, so the wrapped error is still an I/O fault');
        assert.equal(/** @type {any} */ (result).error.lastError.message, 'cmdFlaky failed');
    });

    it('should hand a hook a promise from op, even for a synchronous Command', async function () {
        // The declared type and the README's "must await op()" both say op returns a promise. It used to hand
        // back a synchronous function's value as it was, so a hook written as op().then(...) compiled and then
        // rejected every run with a synchronous Command, such as the Date.now() the README says to wrap.
        configureEffect({
            onStep: (op) => op().then((/** @type {any} */ value) => value)
        });
        const result = await runEffect(
            Command(function cmdNow() {
                return 42;
            })
        );
        assert.deepEqual(result, Success(42));

        let calls = 0;
        const thrown = await runEffect(
            Retry(
                Command(function cmdSyncThrow() {
                    calls++;
                    throw new Error('sync');
                }),
                { retries: 1, delay: 0 }
            )
        );
        assert.equal(
            /** @type {any} */ (thrown).error.retryExhausted,
            true,
            'a synchronous throw is still an I/O fault'
        );
        assert.equal(calls, 2);
    });
});

describe('observer', function () {
    beforeEach(() => configureEffect());
    afterEach(() => configureEffect());

    /**
     * Charges with an undo, then saves, and lists the Commands that ran.
     * @param {() => any} [save]
     */
    const checkout = (save = () => 'saved') => {
        /** @type {string[]} */
        const ran = [];
        const cmd = (/** @type {string} */ name, /** @type {() => any} */ fn) =>
            Command(async () => (ran.push(name), fn()), undefined, { name });
        const flow = effectPipe(
            () =>
                Undo(
                    cmd('charge', () => 'charged'),
                    () => cmd('refund', () => 'refunded')
                ),
            () => cmd('save', save)
        );
        return { flow, ran };
    };
    const boom = () => {
        throw new Error('disk full');
    };
    const down = () => {
        throw new Error('db down');
    };
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    it('should tell onStepEnd of each step, with its result or error and how long it took', async function () {
        /** @type {any[]} */
        const heard = [];
        configureEffect(observer({ onStepEnd: (step, end) => void heard.push([step, end]), onError: boom }));
        const pause = () => new Promise((resolve) => setTimeout(() => resolve('a'), 15));
        const flow = effectPipe(
            () => Command(pause, undefined, { name: 'slow', key: 'k' }),
            () => Parallel([Command(down, undefined, { name: 'fails' })], { settled: true })
        );
        await runEffect(flow(1), { requestId: 'r1' });
        assert.deepEqual(
            heard.map(([step, { durationMs, ...end }]) => [step.name, step.path, end]),
            [
                ['slow', '0', { threw: false, result: 'a' }],
                ['fails', '1p0/0', { threw: true, error: new Error('db down') }],
                [
                    'Parallel',
                    '1p',
                    { threw: false, result: { cancelled: false, branches: 1, settled: true, failed: [0] } }
                ]
            ]
        );
        const [[slow, end]] = heard;
        assert.deepEqual([slow.context, slow.meta.key], [{ requestId: 'r1' }, 'k']);
        assert.ok(end.durationMs >= 10 && end.durationMs < 1000, `took ${end.durationMs}ms`);
    });

    it('should tell onStepStart of each step before it runs, though not of one a hook vetoed', async function () {
        /** @type {string[]} */
        const log = [];
        configureEffect(
            observer({
                onStepStart: (step) => void log.push(`start ${step.name} ${step.path} ${step.context.requestId}`),
                onStepEnd: (step) => void log.push(`end ${step.name}`),
                onError: boom
            }),
            {
                onBeforeCommand: ({ meta }) => {
                    if (meta?.name === 'b') throw new Error('no');
                }
            }
        );
        const cmd = (/** @type {string} */ name) => Command(() => void log.push(`run ${name}`), undefined, { name });
        const flow = Parallel([cmd('a'), cmd('b')], { limit: 1, settled: true });
        await runEffect(flow, { requestId: 'r1' });
        assert.deepEqual(log, ['start Parallel 0p r1', 'start a 0p0/0 r1', 'run a', 'end a', 'end Parallel']);
    });

    it('should run the step, and tell onError, when onStepStart throws or rejects', async function () {
        for (const onStepStart of [boom, async () => boom()]) {
            /** @type {any[]} */
            const heard = [];
            configureEffect();
            configureEffect(observer({ onStepStart, onError: (error, source) => void heard.push([error, source]) }));
            const { flow, ran } = checkout();
            assert.deepEqual(await runEffect(flow(1), { requestId: 'r1' }), Success('saved'));
            await settle();
            assert.deepEqual(ran, ['charge', 'save']);
            const source = { listener: 'onStepStart', context: { requestId: 'r1' } };
            assert.deepEqual(heard, [
                [new Error('disk full'), source],
                [new Error('disk full'), source]
            ]);
        }
    });

    it('should tell onRunEnd how each run ended, one that rejected included', async function () {
        /** @type {any[]} */
        const heard = [];
        configureEffect(observer({ onRunEnd: (run, end) => void heard.push([run, end]), onError: boom }));
        const { flow } = checkout(down);
        const failed = await runEffect(flow(7), { requestId: 'r1' }, { flowName: 'checkout' });
        const bug = effectPipe(() => Command(() => 1, boom));
        await assert.rejects(runEffect(bug(8)), /disk full/);
        assert.deepEqual(
            heard.map(([run, { durationMs, ...end }]) => [run, end, typeof durationMs]),
            [
                [
                    { flowName: 'checkout', initialInput: 7, context: { requestId: 'r1' } },
                    { threw: false, result: failed },
                    'number'
                ],
                [
                    { flowName: '', initialInput: 8, context: {} },
                    { threw: true, error: new Error('disk full') },
                    'number'
                ]
            ]
        );
    });

    it('should leave a run as it would be without it when every listener throws', async function () {
        for (const save of [undefined, down]) {
            const bare = checkout(save);
            const expected = await runEffect(bare.flow(1));
            for (const listener of [boom, async () => boom()]) {
                /** @type {any[]} */
                const errors = [];
                const watched = checkout(save);
                const remove = configureEffect(
                    observer({
                        onStepEnd: listener,
                        onRunEnd: listener,
                        onUndoFailed: listener,
                        onError: (error, { listener, context }) =>
                            void errors.push([/** @type {Error} */ (error).message, listener, context])
                    })
                );
                assert.deepEqual(await runEffect(watched.flow(1), { requestId: 'r1' }), expected);
                await settle();
                remove();
                assert.deepEqual(watched.ran, bare.ran);
                assert.deepEqual(errors, [
                    ...watched.ran.map(() => ['disk full', 'onStepEnd', { requestId: 'r1' }]),
                    ['disk full', 'onRunEnd', { requestId: 'r1' }]
                ]);
            }
        }
    });

    it('should keep a Command from running again under Retry when its listener throws', async function () {
        configureEffect(observer({ onStepEnd: boom, onError: () => {} }));
        let calls = 0;
        const flow = effectPipe(() =>
            Retry(
                Command(() => ++calls, undefined, { name: 'once' }),
                { delay: 0 }
            )
        );
        assert.deepEqual(await runEffect(flow(1)), Success(1));
        assert.equal(calls, 1);
    });

    it('should wait for onUndoFailed, and report what it throws instead of rejecting the run', async function () {
        const flow = effectPipe(
            () =>
                Undo(
                    Command(() => 1, undefined, { name: 'charge' }),
                    () => Command(down, undefined, { name: 'refund' })
                ),
            () => Failure('refused')
        );
        /** @type {any[]} */
        const heard = [];
        const remove = configureEffect(
            observer({
                onUndoFailed: async (failure, context) => {
                    await settle();
                    heard.push([failure.name, context]);
                },
                onError: boom
            })
        );
        assert.deepEqual(await runEffect(flow(1), { id: 1 }), Failure('refused'));
        assert.deepEqual(heard, [['refund', { id: 1 }]], 'an alert is sent before the run returns');
        remove();

        for (const listener of [boom, async () => boom()]) {
            /** @type {any[]} */
            const errors = [];
            const off = configureEffect(
                observer({ onUndoFailed: listener, onError: (_, source) => void errors.push(source) })
            );
            assert.deepEqual(await runEffect(flow(1), { id: 1 }), Failure('refused'));
            assert.deepEqual(errors, [{ listener: 'onUndoFailed', context: { id: 1 } }]);
            off();
        }
    });

    it('should not wait for onStepEnd or onRunEnd', async function () {
        const never = () => /** @type {Promise<void>} */ (new Promise(() => {}));
        configureEffect(observer({ onStepEnd: never, onRunEnd: never, onError: boom }));
        assert.deepEqual(await runEffect(checkout().flow(1)), Success('saved'));
    });

    it('should leave a run alone when onError throws or rejects too', async function () {
        for (const onError of [boom, async () => boom()]) {
            const remove = configureEffect(observer({ onStepEnd: boom, onRunEnd: boom, onError }));
            assert.deepEqual(await runEffect(checkout().flow(1)), Success('saved'));
            await settle();
            remove();
        }
    });

    it('should install only the hooks its listeners need', function () {
        const installed = (/** @type {any} */ hooks) => Object.keys(hooks).filter((key) => hooks[key] !== undefined);
        const onError = () => {};
        assert.deepEqual(installed(observer({ onError })), []);
        assert.deepEqual(installed(observer({ onStepEnd: () => {}, onError })), ['onStep']);
        assert.deepEqual(installed(observer({ onRunEnd: () => {}, onError })), ['onRun']);
        assert.deepEqual(installed(observer({ onUndoFailed: () => {}, onError })), ['onUndoFailed']);
    });

    it('should refuse to be built without onError, or with a listener it does not have', function () {
        const build = /** @type {any} */ (observer);
        for (const listeners of [undefined, null, {}, { onStepEnd: () => {} }]) {
            assert.throws(() => build(listeners), /^TypeError: observer needs onError, /);
        }
        assert.throws(() => build({ onStep: () => {}, onError: () => {} }), /observer has no option named 'onStep'/);
        assert.throws(() => build({ onStepEnd: 1, onError: () => {} }), /observer 'onStepEnd' must be a function/);
        assert.throws(() => build({ onError: 'log' }), /observer 'onError' must be a function/);
    });
});
