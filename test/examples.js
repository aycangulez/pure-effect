// @ts-check

import { strict as assert } from 'assert';
import {
    Success,
    Failure,
    Command,
    Ask,
    Parallel,
    Undo,
    Retry,
    effectPipe,
    runEffect,
    configureEffect,
    replayEffect,
    timeTravel
} from '../index.js';
import { enableTelemetry, telemetryHooks } from '../examples/opentelemetry-example.js';
import { makeBookings } from '../examples/recovery-job.js';
import { recordingHooks } from '../flight-recorder.js';
import { importCopiedExample, jsTypeErrors, consumerTypeErrors, consumerFilesTypeErrors } from './helpers.js';
import { jsDeclarations } from '../scripts/js-declarations.js';
import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';

describe('The generated declaration files', function () {
    // The examples shipped as JavaScript alone, so a TypeScript project that copied one needed allowJs, which also
    // type-checked the copy under its own settings: the telemetry example's SDK imports failed a project without the
    // SDK installed. In every round of the October 2026 DX experiments a TypeScript reader raised it.
    it('should hold exactly the declarations the generator writes', async function () {
        this.timeout(20000);
        for (const [path, generated] of await jsDeclarations()) {
            assert.ok(
                readFileSync(path, 'utf8') === generated,
                `${path} differs from what scripts/js-declarations.js writes; run npm run generate`
            );
        }
    });

    it('should type the testing helpers for a project without allowJs, narrowing each step they check', function () {
        this.timeout(20000);
        const source = [
            "import { Ask, Command, Failure, Retry, Success, effectPipe, replayEffect } from 'pure-effect';",
            "import { answers, assertCommand, assertReproduced, assertStep, everyRun } from 'pure-effect/testing';",
            "import type { Answer, AnswerResolver, EveryRun } from 'pure-effect/testing';",
            'type User = { id: number };',
            'declare const db: { find(email: string): Promise<User | null>; save(email: string): Promise<User> };',
            'const guard = (email: string) => {',
            '    const cmdFind = () => db.find(email);',
            "    return Command(cmdFind, (found) => (found ? Failure('taken' as const) : Success(email)));",
            '};',
            'const save = (email: string) => {',
            '    const cmdSave = () => db.save(email);',
            '    return Retry(Command(cmdSave));',
            '};',
            'const flow = effectPipe(guard, save);',
            "const found = assertCommand(flow('a@b.c'), 'cmdFind');",
            'const next: Answer = (step) => (step.branches[0] === 0 ? { result: 1 } : undefined);',
            "const answer: AnswerResolver = answers({ cmdFind: { result: null }, cmdSave: [{ error: new Error('x') }, { result: { id: 1 } }], next });",
            "void replayEffect(flow('a@b.c'), answer).then(({ result }) => assertStep(result, 'Success').value.id);",
            "assertStep(found.next(null), 'Retry').effect;",
            'const left: string[] = answer.unused();',
            "declare const recorded: import('pure-effect').TraceLog;",
            "void replayEffect(flow('a@b.c'), recorded).then((replay) => assertReproduced(replay).type);",
            'void left;',
            'const outcomes = { cmdFind: [{ result: null }], cmdSave: [{ result: { id: 1 } }] };',
            "void everyRun(flow('a@b.c'), { outcomes, check: ({ result }) => { if (result.type === 'Success') result.value.id.toFixed(); } });",
            'const rule = ({ asked }: EveryRun<User, unknown>) => { asked[0]?.outcome; };',
            "void everyRun(flow('a@b.c'), { outcomes, check: rule }).then(({ runs }) => runs.toFixed());",
            'const reads = Ask((ctx: { tenant: string; region: string }) => Success(ctx.tenant));',
            "void everyRun(reads, { outcomes: {}, context: { tenant: 'nyc', region: 'us' }, check: () => {} });",
            '// @ts-expect-error a flow that reads a context needs one',
            'void everyRun(reads, { outcomes: {}, check: () => {} });',
            "const partial = { tenant: 'nyc' };",
            '// @ts-expect-error the context lacks a field the flow reads',
            'void everyRun(reads, { outcomes: {}, context: partial, check: () => {} });',
            '// @ts-expect-error a bare outcome is not a list of them',
            "void everyRun(flow('a@b.c'), { outcomes: { cmdFind: { result: null } }, check: () => {} });",
            '// @ts-expect-error a plain value is not an answer',
            'answers({ cmdFind: null });',
            '// @ts-expect-error a Command has no effect to read until assertStep says it is a Retry',
            'found.next(null).effect;'
        ].join('\n');
        assert.deepEqual(consumerFilesTypeErrors({ 'consumer.ts': source }, { allowJs: false, checkJs: false }), []);
    });

    it('should type the flight recorder and the telemetry example for a project without allowJs, naming no package beyond the API', function () {
        this.timeout(20000);
        const source = [
            "import { configureEffect } from 'pure-effect';",
            "import { recordingHooks, enableRecording } from 'pure-effect/flight-recorder';",
            "import { telemetryHooks, enableTelemetry, startTelemetrySdk } from './examples/opentelemetry-example.js';",
            'declare const fromConfig: { cap?: number; build?: string };',
            'configureEffect(',
            '    telemetryHooks({ tracerName: undefined }),',
            '    recordingHooks({ sink: (trace) => void trace.flowName, maxEntries: fromConfig.cap, version: fromConfig.build })',
            ');',
            'const removers: (() => void)[] = [enableRecording(), enableTelemetry()];',
            'void removers;',
            'void startTelemetrySdk({ serviceName: undefined }).then((sdk) => sdk.shutdown());',
            '// @ts-expect-error maxEntries is a number',
            "recordingHooks({ maxEntries: 'many' });"
        ].join('\n');
        assert.deepEqual(consumerFilesTypeErrors({ 'consumer.ts': source }, { allowJs: false, checkJs: false }), []);
        for (const path of ['flight-recorder.d.ts', 'examples/opentelemetry-example.d.ts']) {
            const text = readFileSync(path, 'utf8');
            assert.ok(!/sdk-node|exporter-trace|sdk-trace-base/.test(text), `${path} names an SDK package`);
        }
    });
});

describe('examples/opentelemetry-example.js', function () {
    beforeEach(() => configureEffect());
    afterEach(() => configureEffect());

    it('should run as it is when copied into a project that installs the library', async function () {
        // It imported '../index.js', a path that exists only in this repository, so every copy failed with
        // `Cannot find module` until its import was edited. It imports the library by its package name instead.
        const copied = await importCopiedExample('opentelemetry-example.js');
        assert.equal(typeof copied.telemetryHooks, 'function');
    });

    it('should type-check in a project with exactOptionalPropertyTypes', function () {
        // A failed run's status set `message: undefined` for an error it keeps off the span, which SpanStatus refuses
        // under that flag.
        this.timeout(20000);
        assert.deepEqual(jsTypeErrors('examples/opentelemetry-example.js'), []);
    });

    /** A tracer stub, so the example is testable without standing up an SDK. */
    const fakeTracer = () => {
        /** @type {any[]} */
        const spans = [];
        return {
            spans,
            tracer: /** @type {any} */ ({
                startActiveSpan: (/** @type {string} */ name, /** @type {any} */ fn) => {
                    const span = {
                        name,
                        /** @type {Record<string, any>} */ attributes: {},
                        /** @type {any} */ status: undefined,
                        exceptions: /** @type {any[]} */ ([]),
                        ended: false,
                        setAttribute(/** @type {string} */ k, /** @type {any} */ v) {
                            this.attributes[k] = v;
                        },
                        setStatus(/** @type {any} */ st) {
                            this.status = st;
                        },
                        recordException(/** @type {any} */ e) {
                            this.exceptions.push(e);
                        },
                        end() {
                            this.ended = true;
                        }
                    };
                    spans.push(span);
                    return fn(span);
                }
            })
        };
    };

    const workFlow = (/** @type {any} */ input) =>
        effectPipe((/** @type {any} */ i) =>
            Command(
                function cmdWork() {
                    return 'done';
                },
                (/** @type {any} */ v) => Success(v)
            )
        )(input);

    it('should not let an unserializable input stop the flow', async function () {
        // A request object or database client in the input is ordinary, and both hold cycles.
        // Nothing serializes the input any more, so this guards against reintroducing that.
        /** @type {any} */
        const input = { id: 1 };
        input.self = input;

        const { tracer, spans } = fakeTracer();
        let ran = 0;
        const flow = (/** @type {any} */ i) =>
            effectPipe(() =>
                Command(
                    function cmdWork() {
                        ran++;
                        return 'done';
                    },
                    (/** @type {any} */ v) => Success(v)
                )
            )(i);

        configureEffect(telemetryHooks({ tracer }));
        const result = await runEffect(flow(input));

        assert.equal(result.type, 'Success', 'telemetry must not decide whether the flow runs');
        assert.equal(ran, 1);
        assert.ok(spans.every((/** @type {any} */ sp) => sp.ended));
    });

    it('should never put Command values on spans', async function () {
        const secret = { email: 'user@test.com', password: 'plaintext' };
        const { tracer, spans } = fakeTracer();
        configureEffect(telemetryHooks({ tracer }));
        await runEffect(workFlow(secret), undefined, { flowName: 'register' });

        const attributes = JSON.stringify(spans.map((/** @type {any} */ sp) => sp.attributes));
        assert.ok(!attributes.includes('plaintext'), 'no input values on spans');
        assert.ok(!attributes.includes('user@test.com'), 'not even harmless-looking ones');
        assert.ok(!attributes.includes('done'), 'no Command output on spans');
        assert.deepEqual(Object.keys(spans[0].attributes), ['effect.flow'], 'the root span carries the flow name');
        assert.deepEqual(
            Object.keys(spans[1].attributes),
            ['effect.type', 'effect.path'],
            'and a step span its type and path'
        );
    });

    it('should name the root span after the flow and open a child span per Command', async function () {
        const { tracer, spans } = fakeTracer();
        configureEffect(telemetryHooks({ tracer }));
        await runEffect(workFlow({ id: 1 }), undefined, { flowName: 'checkout' });
        assert.deepEqual(
            spans.map((/** @type {any} */ s) => s.name),
            ['checkout', 'cmdWork']
        );
        assert.equal(spans[1].attributes['effect.type'], 'Command');
    });

    it('should open a span per Parallel, around the Command spans of its branches', async function () {
        const { tracer, spans } = fakeTracer();
        configureEffect(telemetryHooks({ tracer }));
        const load = (/** @type {string} */ name) =>
            Command(
                () => name,
                (/** @type {any} */ v) => Success(v),
                { name }
            );
        const result = await runEffect(Parallel([load('cmdUser'), load('cmdCart')]), undefined, {
            flowName: 'checkout'
        });
        assert.deepEqual(result, Success(['cmdUser', 'cmdCart']));
        assert.deepEqual(
            spans.map((/** @type {any} */ s) => s.name),
            ['checkout', 'Parallel', 'cmdUser', 'cmdCart'],
            'the Parallel span opens before its branches do'
        );
        assert.equal(spans[1].attributes['effect.type'], 'Parallel');
        assert.ok(spans.every((/** @type {any} */ s) => s.ended));
    });

    it("should put each step's path on its span, so Retry attempts and Parallel branches are told apart", async function () {
        const { tracer, spans } = fakeTracer();
        configureEffect(telemetryHooks({ tracer }));
        let calls = 0;
        const flaky = Command(function cmdFlaky() {
            if (++calls === 1) throw new Error('timeout');
            return 'ok';
        });
        const other = Command(function cmdOther() {
            return 'other';
        });
        await runEffect(Parallel([Retry(flaky, { retries: 1, delay: 0 }), other]));
        assert.deepEqual(
            spans.map((/** @type {any} */ s) => [s.name, s.attributes['effect.path']]),
            [
                ['Effect Pipeline', undefined],
                ['Parallel', '0p'],
                ['cmdFlaky', '0p0/0r0/0'],
                ['cmdOther', '0p1/0'],
                ['cmdFlaky', '0p0/0r1/0']
            ]
        );
    });

    it("should mark a cancelled Parallel's span as ERROR, whether a branch failed or threw", async function () {
        // A Parallel's op returns its decision rather than throwing, even when a branch's own code threw, so a
        // span that marked every returned value OK showed the step that failed the run as green.
        const declined = Command(() => Promise.reject(new Error('declined')), undefined, { name: 'cmdCharge' });
        const crashing = effectPipe(
            () => Command(() => ({ lines: [] }), undefined, { name: 'cmdCart' }),
            (/** @type {any} */ cart) => Success(cart.items.length)
        )(null);
        const calm = Command(() => 'ok', undefined, { name: 'cmdOk' });

        const statusOf = async (/** @type {any} */ flow) => {
            const { tracer, spans } = fakeTracer();
            const remove = configureEffect(telemetryHooks({ tracer }));
            await runEffect(flow).catch(() => {});
            remove();
            return spans.find((/** @type {any} */ s) => s.name === 'Parallel').status.code;
        };
        assert.equal(await statusOf(Parallel([declined, calm])), 2, 'a branch failed');
        assert.equal(await statusOf(Parallel([crashing, calm])), 2, "a branch's own code threw");
        assert.equal(await statusOf(Parallel([calm, calm])), 1, 'nothing was cancelled');
    });

    it('should mark a Failure on the root span and record a thrown Command', async function () {
        const { tracer, spans } = fakeTracer();
        configureEffect(telemetryHooks({ tracer }));
        const boom = (/** @type {any} */ input) =>
            effectPipe(() =>
                Command(
                    function cmdBoom() {
                        throw new Error('boom');
                    },
                    (/** @type {any} */ v) => Success(v)
                )
            )(input);
        const result = await runEffect(boom({ id: 1 }));
        assert.equal(result.type, 'Failure');
        assert.equal(spans[1].exceptions.length, 1, 'the step span recorded the exception');
        assert.equal(spans[0].status.code, 2, 'and the root span is ERROR');
        assert.ok(spans.every((/** @type {any} */ s) => s.ended));
    });

    it('should still work through enableTelemetry with no SDK started', async function () {
        enableTelemetry();
        const result = await runEffect(workFlow({ id: 1 }), undefined, { flowName: 'noop-tracer' });
        assert.equal(result.type, 'Success');
    });

    it('should compose with recording in one configureEffect call', async function () {
        const { tracer, spans } = fakeTracer();
        /** @type {any[]} */
        const written = [];
        configureEffect(
            telemetryHooks({ tracer }),
            recordingHooks({ keep: () => true, sink: async (/** @type {any} */ t) => void written.push(t) })
        );
        const result = await runEffect(workFlow({ id: 1 }), undefined, { flowName: 'both' });
        assert.equal(result.type, 'Success');
        assert.deepEqual(
            spans.map((/** @type {any} */ s) => s.name),
            ['both', 'cmdWork']
        );
        assert.deepEqual(
            written[0].trace.map((/** @type {any} */ e) => e.command),
            ['cmdWork']
        );
    });
});

describe('examples/opentelemetry-example.js and a failed undo', function () {
    beforeEach(() => configureEffect());
    afterEach(() => {
        configureEffect();
        context.disable();
    });

    /** A fake tracer whose spans are active for the callback, through a minimal context manager. */
    const contextTracer = () => {
        const storage = new AsyncLocalStorage();
        context.setGlobalContextManager(
            /** @type {any} */ ({
                active: () => storage.getStore() ?? ROOT_CONTEXT,
                with: (
                    /** @type {any} */ ctx,
                    /** @type {any} */ fn,
                    /** @type {any} */ thisArg,
                    /** @type {any[]} */ ...args
                ) => storage.run(ctx, () => fn.call(thisArg, ...args)),
                bind: (/** @type {any} */ ctx, /** @type {any} */ target) => target,
                enable() {
                    return this;
                },
                disable() {
                    return this;
                }
            })
        );
        /** @type {any[]} */
        const spans = [];
        const tracer = /** @type {any} */ ({
            startActiveSpan: (/** @type {string} */ name, /** @type {any} */ fn) => {
                const span = {
                    name,
                    /** @type {Record<string, any>} */ attributes: {},
                    setAttribute(/** @type {string} */ k, /** @type {any} */ v) {
                        this.attributes[k] = v;
                    },
                    setStatus() {},
                    recordException() {},
                    end() {}
                };
                spans.push(span);
                return fn(span);
            }
        });
        return { spans, tracer };
    };

    const named = (/** @type {string} */ name) => Command(() => name, { name });
    const failing = (/** @type {string} */ name) =>
        Command(
            () => {
                throw new Error(name);
            },
            { name }
        );
    const refusing = (/** @type {string} */ name) =>
        Command(
            () => name,
            () => Failure(`${name} refused`),
            { name }
        );

    it('should mark the root span of a run whose undo failed', async function () {
        const { spans, tracer } = contextTracer();
        configureEffect(telemetryHooks({ tracer }));
        const result = await runEffect(
            effectPipe(
                () => Undo(named('a'), () => failing('ua')),
                () => refusing('b')
            )(null),
            {},
            { flowName: 'booking' }
        );
        assert.deepEqual(result, Failure('b refused'));
        assert.equal(spans[0].attributes['pure_effect.undo_failed'], true);
        assert.ok(spans.slice(1).every((s) => !('pure_effect.undo_failed' in s.attributes)));
    });

    it('should open no span for an undo decision', async function () {
        const { spans, tracer } = contextTracer();
        configureEffect(telemetryHooks({ tracer }));
        const result = await runEffect(
            effectPipe(
                () => Undo(named('a'), () => named('ua')),
                () => Parallel([named('c'), named('d')]),
                () => refusing('b')
            )(null),
            {},
            { flowName: 'booking' }
        );
        assert.deepEqual(result, Failure('b refused'));
        assert.deepEqual(
            spans.slice(1).map((s) => s.name),
            ['a', 'Parallel', 'c', 'd', 'b', 'ua']
        );
    });

    it("should mark the run's span when the failed undo's step came before a Parallel", async function () {
        const { spans, tracer } = contextTracer();
        configureEffect(telemetryHooks({ tracer }));
        const result = await runEffect(
            effectPipe(
                () => Undo(named('a'), () => failing('ua')),
                () => Parallel([named('c'), refusing('d')]),
                () => refusing('b')
            )(null),
            {},
            { flowName: 'booking' }
        );
        assert.equal(result.type, 'Failure');
        assert.equal(spans[0].attributes['pure_effect.undo_failed'], true);
        assert.ok(spans.slice(1).every((s) => !('pure_effect.undo_failed' in s.attributes)));
    });

    it("should mark the run's span, not the Parallel's, when an undo fails inside a branch", async function () {
        const { spans, tracer } = contextTracer();
        configureEffect(telemetryHooks({ tracer }));
        const result = await runEffect(
            Parallel([Undo(refusing('a'), () => failing('ua')), named('b')]),
            {},
            {
                flowName: 'booking'
            }
        );
        assert.deepEqual(result, Failure('a refused'));
        assert.equal(spans[0].attributes['pure_effect.undo_failed'], true);
        assert.equal(spans[1].name, 'Parallel');
        assert.ok(spans.slice(1).every((s) => !('pure_effect.undo_failed' in s.attributes)));
    });
});

describe('examples/recovery-job.js', function () {
    beforeEach(() => configureEffect());
    afterEach(() => configureEffect());

    const failsWith = (/** @type {string} */ message, /** @type {string} */ code) =>
        Object.assign(new Error(message), { code });

    /**
     * The example over in-memory services and a clock. A booking's ID says what goes wrong with it, and
     * `refundsToFail` fails that many refunds.
     */
    const setup = () => {
        /** @type {Set<string>} */
        const held = new Set();
        /** @type {Set<string>} */
        const charged = new Set();
        /** @type {Set<string>} */
        const saved = new Set();
        /** @type {Map<string, { status: string, at: number }>} */
        const rows = new Map();
        /** @type {string[]} */
        const pages = [];
        const world = { clock: 0, refundsToFail: 0, held, charged, saved, rows, pages };
        const jobs = makeBookings({
            leaseMs: 60_000,
            pager: { alert: async (message) => pages.push(message) },
            airline: { hold: async (id) => held.add(id), release: async (id) => held.delete(id) },
            payments: {
                charge: async (id) => {
                    if (id === 'bk_declined') throw failsWith('Card declined.', 'card_declined');
                    charged.add(id);
                    if (id === 'bk_timeout') throw failsWith('Gateway timeout.', 'ETIMEDOUT');
                },
                refund: async (id) => {
                    if (world.refundsToFail > 0) {
                        world.refundsToFail -= 1;
                        throw new Error('Gateway unavailable.');
                    }
                    charged.delete(id);
                }
            },
            trips: {
                start: async (id) => rows.set(id, { status: 'started', at: world.clock }),
                finish: async (id, status) => rows.set(id, { status, at: world.clock }),
                findStarted: async (before) =>
                    [...rows].filter(([, row]) => row.status === 'started' && row.at <= before).map(([id]) => id),
                save: async (id) => {
                    saved.add(id);
                    if (id === 'bk_savetimeout') throw failsWith('Database timeout.', 'ETIMEDOUT');
                },
                unsave: async (id) => saved.delete(id),
                isSaved: async (id) => saved.has(id)
            },
            mailer: {
                send: async (id) => {
                    if (id === 'bk_unsent') throw new Error('Mail server down.');
                    // A bug after the save: the next step reads messageId of nothing.
                    return /** @type {any} */ (id === 'bk_bug' ? undefined : { messageId: `m_${id}` });
                }
            }
        });
        const book = (/** @type {string} */ id) => jobs.book({ id, flight: 'TK1', total: 500 });
        /** What stands for a booking: whether its seat is held, its card charged, and its status. */
        const state = (/** @type {string} */ id) => [held.has(id), charged.has(id), rows.get(id)?.status];
        return { world, book, state, recoverBookings: jobs.recoverBookings };
    };

    it('should run as it is when copied into a project that installs the library', async function () {
        const copied = await importCopiedExample('recovery-job.js');
        assert.equal(typeof copied.makeBookings, 'function');
    });

    it('should type-check in a project with exactOptionalPropertyTypes', function () {
        this.timeout(20000);
        assert.deepEqual(jsTypeErrors('examples/recovery-job.js'), []);
    });

    it('should finish a run that ended with nothing left to undo, and leave the job nothing', async function () {
        const { world, book, state, recoverBookings } = setup();
        const booked = await book('bk_ok');
        assert.deepEqual(booked, Success({ bookingId: 'bk_ok', messageId: 'm_bk_ok' }));
        assert.deepEqual(state('bk_ok'), [true, true, 'booked']);
        await book('bk_declined');
        assert.deepEqual(state('bk_declined'), [false, false, 'undone']);
        await recoverBookings(1_000_000);
        assert.deepEqual(state('bk_ok'), [true, true, 'booked']);
        assert.deepEqual(world.pages, []);
    });

    it('should keep a booking a bug rejected after the save, since undoing it would refund a saved one', async function () {
        const { book, state, recoverBookings } = setup();
        await assert.rejects(book('bk_bug'), TypeError);
        assert.deepEqual(state('bk_bug'), [true, true, 'started'], 'a rejected run undoes nothing');
        await recoverBookings(60_000);
        assert.deepEqual(state('bk_bug'), [true, true, 'booked']);
    });

    it('should undo a booking a crash stopped before the save', async function () {
        const { world, state, recoverBookings } = setup();
        world.rows.set('bk_crash', { status: 'started', at: 0 });
        world.held.add('bk_crash');
        world.charged.add('bk_crash');
        await recoverBookings(60_000);
        assert.deepEqual(state('bk_crash'), [false, false, 'undone']);
    });

    it('should page a person for a failed undo, and try again on each pass until it works', async function () {
        // A hook installed at startup hears the failed undo too: the per-call hook runs beside it, not in its place.
        /** @type {[string, string][]} */
        const records = [];
        configureEffect({ onUndoFailed: (failure, context) => void records.push([context.bookingId, failure.name]) });
        const { world, book, state, recoverBookings } = setup();
        world.refundsToFail = 2;
        const timedOut = await book('bk_timeout');
        assert.equal(/** @type {any} */ (timedOut).error.code, 'ETIMEDOUT');
        assert.deepEqual(state('bk_timeout'), [true, true, 'started'], 'the failed refund stops before the release');
        assert.deepEqual(records, [['bk_timeout', 'cmdRefundCard']]);
        assert.deepEqual(world.pages, ['Undo cmdRefundCard failed for booking bk_timeout.']);

        await recoverBookings(60_000);
        assert.deepEqual(state('bk_timeout'), [true, true, 'started']);
        assert.equal(world.pages[1], 'Recovery could not undo booking bk_timeout; the next pass tries again.');

        await recoverBookings(70_000);
        assert.deepEqual(state('bk_timeout'), [false, false, 'undone']);
        assert.equal(world.pages.length, 2);
    });

    it('should leave a booking alone until its lease is over', async function () {
        const { world, state, recoverBookings } = setup();
        world.rows.set('bk_running', { status: 'started', at: 100_000 });
        world.held.add('bk_running');
        await recoverBookings(159_999);
        assert.deepEqual(state('bk_running'), [true, false, 'started']);
        await recoverBookings(160_000);
        assert.deepEqual(state('bk_running'), [false, false, 'undone']);
    });

    it('should keep a booking when a step after the save fails', async function () {
        const { book, state } = setup();
        const unsent = await book('bk_unsent');
        assert.equal(/** @type {any} */ (unsent).error.message, 'Mail server down.');
        assert.deepEqual(state('bk_unsent'), [true, true, 'booked']);
    });

    it('should undo a booking whose save went through and then timed out, the save included', async function () {
        const { world, book, state } = setup();
        const timedOut = await book('bk_savetimeout');
        assert.equal(/** @type {any} */ (timedOut).error.code, 'ETIMEDOUT');
        assert.deepEqual(state('bk_savetimeout'), [false, false, 'undone']);
        assert.equal(world.saved.has('bk_savetimeout'), false);
    });
});
