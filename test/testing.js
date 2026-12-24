// @ts-check

import { strict as assert } from 'assert';
import {
    Success,
    Failure,
    Command,
    Retry,
    Parallel,
    Undo,
    Final,
    Ask,
    effectPipe,
    effectGen,
    step,
    configureEffect,
    recordEffect,
    replayEffect
} from '../index.js';
import { answers, assertCommand, assertReproduced, assertStep, everyRun } from '../testing.js';
import { registerUserFlow, valueOf, errorOf } from './helpers.js';

/** @import { User } from "./helpers.js" */

const input = { email: 'test@test.com', password: 'password123' };
const saved = { id: 1, ...input };

/** A Command that must never run: every test here answers it. */
const unreachable = (/** @type {string} */ name) => () => {
    throw new Error(`${name} ran for real`);
};

/** One Parallel branch per zone, each fetching and storing a forecast under the same Command names. */
const forecastFlow = effectPipe(
    () => Command(unreachable('cmdLoadZones'), { name: 'cmdLoadZones' }),
    (/** @type {string[]} */ zones) =>
        Parallel(
            zones.map((zone) =>
                effectPipe(
                    () =>
                        Retry(Command(unreachable('cmdFetchForecast'), { name: 'cmdFetchForecast' }), { delay: 1000 }),
                    (/** @type {number[]} */ hours) =>
                        Command(unreachable('cmdStoreForecast'), () => Success({ zone, hours: hours.length }), {
                            name: 'cmdStoreForecast'
                        })
                )(zone)
            ),
            { limit: 2, settled: true }
        )
);

describe('pure-effect/testing', function () {
    beforeEach(() => configureEffect());

    describe('assertStep and assertCommand', function () {
        it('should return the step they checked, so a walk continues from it', function () {
            const found = assertCommand(registerUserFlow(input), 'cmdFindUser');
            const saving = assertCommand(found.next(null), 'cmdSaveUser');
            assert.deepEqual(assertStep(saving.next(saved), 'Success'), Success(saved));
        });

        it("should throw an error shaped like node:assert's, naming the Failure a walk stopped at", function () {
            const found = assertCommand(registerUserFlow(input), 'cmdFindUser');
            assert.throws(() => assertCommand(found.next({ id: 9 }), 'cmdSaveUser'), {
                name: 'AssertionError',
                message: `Expected Command 'cmdSaveUser', got Failure("Email already in use.").`,
                actual: 'Failure("Email already in use.")',
                expected: "Command 'cmdSaveUser'",
                operator: 'strictEqual'
            });
        });

        it('should name a Command by its name and an Error by its message', function () {
            assert.throws(() => assertCommand(registerUserFlow(input), 'cmdSaveUser'), {
                message: "Expected Command 'cmdSaveUser', got Command 'cmdFindUser'."
            });
            assert.throws(
                () => assertStep(/** @type {{ type: string }} */ (Failure(new TypeError('bad row'))), 'Success'),
                {
                    message: 'Expected a Success, got Failure(TypeError: bad row).'
                }
            );
            assert.throws(() => assertStep(undefined, 'Command'), { message: 'Expected a Command, got undefined.' });
            const retry = Retry(Command(unreachable('cmdSaveUser'), { name: 'cmdSaveUser' }));
            assert.throws(() => assertCommand(retry, 'cmdSaveUser'), {
                message: "Expected Command 'cmdSaveUser', got Retry."
            });
            assertCommand(assertStep(retry, 'Retry').effect, 'cmdSaveUser');
        });

        it("should refuse a Failure that holds a stopped replay, so it is not taken for the flow's own", async function () {
            // The table has no answer for cmdSaveUser, so the replay stops there with a ReplayError.
            const { result } = await replayEffect(registerUserFlow(input), answers({ cmdFindUser: { result: null } }));
            assert.equal(errorOf(result).name, 'ReplayError');
            assert.throws(() => assertStep(result, 'Failure'), {
                name: 'AssertionError',
                message: /^Expected the flow's own Failure, but the replay stopped first: ReplayError: /
            });
            // The flow's own Failure passes, and so does one holding nothing.
            const taken = await replayEffect(registerUserFlow(input), answers({ cmdFindUser: { result: { id: 9 } } }));
            assert.deepEqual(assertStep(taken.result, 'Failure'), Failure('Email already in use.'));
            assert.deepEqual(assertStep(Failure(null), 'Failure'), Failure(null));
            assert.deepEqual(assertStep(Failure(undefined), 'Failure'), Failure(undefined));
        });

        it('should refuse a Failure that holds a TimeParadox, a replay of a flow that changed shape', async function () {
            const cmdOne = () => 1;
            const cmdTwo = () => 2;
            const { trace } = await recordEffect(effectPipe(() => Command(cmdOne))(null));
            const { result } = await replayEffect(effectPipe(() => Command(cmdTwo))(null), trace);
            assert.equal(errorOf(result).name, 'TimeParadox');
            assert.throws(() => assertStep(result, 'Failure'), {
                message: /^Expected the flow's own Failure, but the replay stopped first: TimeParadox: /
            });
        });
    });

    describe('answers', function () {
        it('should answer each Command by name, an outcome every time and a list in turn', async function () {
            const answer = answers({
                cmdFindUser: { result: null },
                cmdSaveUser: [{ error: new Error('connection reset') }, { result: saved }]
            });
            const saveWithRetry = (/** @type {User} */ user) =>
                effectPipe(
                    () => Command(unreachable('cmdFindUser'), { name: 'cmdFindUser' }),
                    () => Retry(Command(unreachable('cmdSaveUser'), { name: 'cmdSaveUser' }), { delay: 1000 })
                )(user);
            const started = Date.now();
            const { result } = await replayEffect(saveWithRetry(input), answer);
            assert.deepEqual(result, Success(saved));
            assert.ok(Date.now() - started < 500, 'a replay from answers waits for no retry');
            assert.deepEqual(answer.unused(), []);
        });

        it('should hand a function entry the step, with the branch it is in at each Parallel', async function () {
            const zones = ['nyc-1', 'nyc-2', 'nyc-3'];
            const e503 = { error: new Error('HTTP 503') };
            /** @type {({ result: number[] } | { error: Error })[][]} */
            const forecasts = [[{ result: [1, 2, 3] }], [e503, e503, e503, e503], [e503, { result: [4, 5] }]];
            /** @type {(readonly number[])[]} */
            const seen = [];
            const answer = answers({
                cmdLoadZones: { result: zones },
                cmdFetchForecast: (asked) => {
                    seen.push(asked.branches);
                    return forecasts[asked.branches[0]].shift();
                },
                cmdStoreForecast: { result: undefined }
            });
            const { result } = await replayEffect(forecastFlow(undefined), answer);
            const outcomes = valueOf(result);
            assert.deepEqual(outcomes[0], Success({ zone: 'nyc-1', hours: 3 }));
            assert.equal(errorOf(outcomes[1]).lastError.message, 'HTTP 503');
            assert.deepEqual(outcomes[2], Success({ zone: 'nyc-3', hours: 2 }));
            assert.equal(seen.length, 1 + 4 + 2);
            assert.deepEqual(answer.unused(), []);
        });

        it('should leave a Command it does not name to the replay, which stops with a ReplayError', async function () {
            const { result } = await replayEffect(registerUserFlow(input), answers({ cmdFindUser: { result: null } }));
            assert.equal(errorOf(result).name, 'ReplayError');
            assert.match(errorOf(result).message, /no answer for 'cmdSaveUser'/);
        });

        it('should copy the table, so a list used up in one replay is whole in the next', async function () {
            const table = { cmdFindUser: { result: null }, cmdSaveUser: [{ result: saved }] };
            for (let run = 0; run < 2; run++) {
                const { result } = await replayEffect(registerUserFlow(input), answers(table));
                assert.deepEqual(result, Success(saved));
            }
            assert.equal(table.cmdSaveUser.length, 1);
        });

        it('should refuse an entry of any other shape as the table is built, naming it', function () {
            assert.throws(() => answers({ cmdFindUser: /** @type {any} */ (null) }), {
                name: 'TypeError',
                message:
                    /answers: 'cmdFindUser' must be \{ result \}, \{ error \}.*got null\. Wrap a plain value as \{ result: value \}\./
            });
            for (const entry of [{ id: 1 }, { result: 1, error: 2 }, [], [{ result: 1 }, 2], 'saved', 'r', 7]) {
                assert.throws(
                    () => answers({ cmdSaveUser: /** @type {any} */ (entry) }),
                    /answers: 'cmdSaveUser' must be/
                );
            }
            for (const table of [null, [], 'cmdFindUser']) {
                assert.throws(
                    () => answers(/** @type {any} */ (table)),
                    /answers takes an object keyed by Command name/
                );
            }
        });

        it('should report what the replay never asked for, or did not use up', async function () {
            const answer = answers({
                cmdFindUser: { result: { id: 9 } },
                cmdSaveUser: [{ error: new Error('connection reset') }, { result: saved }],
                cmdNeverAsked: () => ({ result: 1 })
            });
            const { result } = await replayEffect(registerUserFlow(input), answer);
            assert.deepEqual(result, Failure('Email already in use.'));
            assert.deepEqual(answer.unused(), ['cmdSaveUser: never asked for', 'cmdNeverAsked: never asked for']);

            const leftover = answers({
                cmdFindUser: { result: null },
                cmdSaveUser: [{ result: saved }, { result: saved }]
            });
            await replayEffect(registerUserFlow(input), leftover);
            assert.deepEqual(leftover.unused(), ['cmdSaveUser: 1 of 2 answers left']);
        });

        it('should list every Command a replay asked for, undo steps included', async function () {
            const booking = effectPipe(
                () =>
                    Undo(Command(unreachable('holdSeat'), { name: 'holdSeat' }), () =>
                        Command(unreachable('releaseSeat'), { name: 'releaseSeat' })
                    ),
                () => Command(unreachable('charge'), { name: 'charge' })
            );
            const answer = answers({
                holdSeat: { result: 'seat-1' },
                charge: { error: new Error('card declined') },
                releaseSeat: { result: undefined }
            });
            const { result } = await replayEffect(booking(undefined), answer);
            assert.equal(errorOf(result).message, 'card declined');
            const expected = [
                { name: 'holdSeat', path: '0d/0' },
                { name: 'charge', path: '1' },
                { name: 'releaseSeat', path: '0u/0' }
            ];
            const asked = answer.asked();
            assert.deepEqual(asked, expected);
            asked.pop();
            asked[0].name = 'changed';
            assert.deepEqual(answer.asked(), expected, 'each call returns a fresh copy');
        });

        it('should return the asked names in order from names(), as a fresh array', async function () {
            const booking = effectPipe(
                () =>
                    Undo(Command(unreachable('holdSeat'), { name: 'holdSeat' }), () =>
                        Command(unreachable('releaseSeat'), { name: 'releaseSeat' })
                    ),
                () => Command(unreachable('charge'), { name: 'charge' })
            );
            const answer = answers({
                holdSeat: { result: 'seat' },
                charge: { error: new Error('card declined') },
                releaseSeat: { result: undefined }
            });
            await replayEffect(booking(undefined), answer);
            const expected = answer.asked().map((s) => s.name);
            assert.deepEqual(answer.names(), expected);
            assert.deepEqual(expected, ['holdSeat', 'charge', 'releaseSeat'], 'the undo step is included');
            const names = answer.names();
            names.pop();
            names[0] = 'changed';
            assert.deepEqual(answer.names(), expected);
        });

        it('should start an undo outside a Parallel by default, and leave the decision out of asked() and unused()', async function () {
            const booking = effectPipe(
                () =>
                    Undo(Command(unreachable('holdSeat'), { name: 'holdSeat' }), () =>
                        Command(unreachable('releaseSeat'), { name: 'releaseSeat' })
                    ),
                () => Command(unreachable('charge'), { name: 'charge' })
            );
            /** @type {string[]} */
            const decisions = [];
            const answer = answers({
                holdSeat: { result: 'seat-1' },
                charge: { error: new Error('card declined') },
                releaseSeat: { result: undefined }
            });
            const { result } = await replayEffect(booking(undefined), (step) => {
                if (step.type === 'UndoStart') decisions.push(String(step.path));
                return answer(step);
            });
            assert.equal(errorOf(result).message, 'card declined');
            assert.deepEqual(decisions, ['0s0'], 'the table names no Undo, and the undo starts');
            assert.deepEqual(
                answer.asked().map((asked) => asked.name),
                ['holdSeat', 'charge', 'releaseSeat']
            );
            assert.deepEqual(answer.unused(), []);
        });

        it("should answer an undo's start outside a Parallel from the table when it names 'Undo'", async function () {
            const booking = effectPipe(
                () =>
                    Undo(Command(unreachable('holdSeat'), { name: 'holdSeat' }), () =>
                        Command(unreachable('releaseSeat'), { name: 'releaseSeat' })
                    ),
                () => Command(unreachable('charge'), { name: 'charge' })
            );
            const answer = answers({
                holdSeat: { result: 'seat-1' },
                charge: { error: new Error('card declined') },
                Undo: { result: 'refused' }
            });
            const { result } = await replayEffect(booking(undefined), answer);
            assert.equal(errorOf(result).message, 'card declined');
            assert.deepEqual(answer.names(), ['holdSeat', 'charge'], 'the table refused the undo, so it never ran');
            assert.deepEqual(answer.unused(), []);
        });

        it("should decide an undo's start inside a Parallel as a live run would, when the table does not name 'Undo'", async function () {
            // Branch 0 fails first and cancels branch 1, whose Undo then fails, so the branch refuses ub and the run
            // starts it.
            const flow = () =>
                Parallel([
                    Command(unreachable('a'), () => Failure('a refused'), { name: 'a' }),
                    Undo(
                        Command(unreachable('b'), () => Failure('b refused'), { name: 'b' }),
                        () => Command(unreachable('ub'), { name: 'ub' })
                    )
                ]);
            const table = { a: { result: 'a' }, b: { result: 'b' }, ub: { result: 'ub' } };
            const answer = answers(table);
            /** @type {[string, string | undefined][]} */
            const decisions = [];
            const { result } = await replayEffect(flow(), (step) => {
                if (step.type === 'UndoStart') decisions.push([String(step.path), step.live]);
                return answer(step);
            });
            assert.deepEqual(result, Failure('a refused'));
            assert.deepEqual(
                decisions,
                [
                    ['0p1/0s2', 'refused'],
                    ['0p1/0s0', 'started']
                ],
                'the cancelled branch refuses, as a live run does, and the run starts the undo'
            );
            assert.deepEqual(
                answer.asked().filter((asked) => asked.name === 'ub'),
                [{ name: 'ub', path: '0p1/0u/0' }]
            );
            assert.deepEqual(answer.unused(), []);
        });

        it("should answer an undo's start inside a Parallel from the table when it names 'Undo'", async function () {
            const flow = () =>
                Parallel([
                    Command(unreachable('a'), () => Failure('a refused'), { name: 'a' }),
                    Undo(
                        Command(unreachable('b'), () => Failure('b refused'), { name: 'b' }),
                        () => Command(unreachable('ub'), { name: 'ub' })
                    )
                ]);
            const answer = answers({
                a: { result: 'a' },
                b: { result: 'b' },
                ub: { result: 'ub' },
                Undo: { result: 'refused' }
            });
            const { result } = await replayEffect(flow(), answer);
            assert.deepEqual(result, Failure('a refused'));
            assert.deepEqual(answer.names(), ['a', 'b'], 'the table refused every start, so ub never ran');
        });

        it('should roll back every branch of a failed Parallel from a table that names no Undo', async function () {
            // A reading list: each entry added in its own branch, one at a time, and the third refused.
            const named = (/** @type {string} */ name) => Command(unreachable(name), { name });
            const curate = effectPipe(
                () => Undo(named('cmdCreateList'), () => named('cmdDeleteList')),
                (/** @type {unknown} */ list) =>
                    Parallel(
                        ['a', 'b', 'c'].map(() => Undo(named('cmdAddEntry'), () => named('cmdRemoveEntry'))),
                        { limit: 1 }
                    )
            );
            const answer = answers({
                cmdCreateList: { result: 'L1' },
                cmdAddEntry: [{ result: 'a' }, { result: 'b' }, { error: new Error('unknown work') }],
                cmdRemoveEntry: { result: 1 },
                cmdDeleteList: { result: 1 }
            });
            const { result } = await replayEffect(curate(undefined), answer);
            assert.equal(errorOf(result).message, 'unknown work');
            assert.deepEqual(answer.names(), [
                'cmdCreateList',
                'cmdAddEntry',
                'cmdAddEntry',
                'cmdAddEntry',
                'cmdRemoveEntry',
                'cmdRemoveEntry',
                'cmdRemoveEntry',
                'cmdDeleteList'
            ]);
            assert.deepEqual(answer.unused(), []);
        });

        it("should leave a Parallel's own step out of asked(), which lists Commands only", async function () {
            const answer = answers({
                cmdLoadZones: { result: ['north'] },
                cmdFetchForecast: { result: [1, 2] },
                cmdStoreForecast: { result: undefined }
            });
            await replayEffect(forecastFlow(undefined), answer);
            assert.deepEqual(
                answer.asked().map((asked) => asked.name),
                ['cmdLoadZones', 'cmdFetchForecast', 'cmdStoreForecast']
            );
        });

        it('should answer a generator flow, whose for loop leaves branches empty', async function () {
            const each = effectGen(function* (/** @type {string[]} */ names) {
                /** @type {string[]} */
                const greeted = [];
                for (const name of names) {
                    greeted.push(yield* step(Command(unreachable('cmdGreet'), { name: 'cmdGreet' })));
                }
                return greeted;
            });
            /** @type {(readonly number[])[]} */
            const seen = [];
            const replies = ['hi a', 'hi b'];
            const answer = answers({
                cmdGreet: (asked) => {
                    seen.push(asked.branches);
                    return { result: replies.shift() };
                }
            });
            const { result } = await replayEffect(each(['a', 'b']), answer);
            assert.deepEqual(result, Success(['hi a', 'hi b']));
            assert.deepEqual(seen, [[], []]);
        });
    });

    describe('assertReproduced', function () {
        /** A flow that decides a discount from a recorded order, and returns the decision. */
        const discount = (/** @type {number} */ percent) =>
            effectPipe((/** @type {string} */ id) =>
                Command(
                    function cmdLoadOrder() {
                        return { id, total: 200 };
                    },
                    (/** @type {any} */ order) => Success({ id: order.id, off: (order.total * percent) / 100 })
                )
            );

        it('should return the result of a replay that did what the run did', async function () {
            const { trace } = await recordEffect(discount(10)('o-1'));
            const result = assertReproduced(
                await replayEffect(discount(10)(/** @type {string} */ (trace.initialInput)), trace)
            );
            assert.deepEqual(result, Success({ id: 'o-1', off: 20 }));
        });

        it('should name where the outcome differs, with the values a test runner diffs', async function () {
            const { trace } = await recordEffect(discount(10)('o-1'));
            const replay = await replayEffect(discount(15)(/** @type {string} */ (trace.initialInput)), trace);
            assert.throws(() => assertReproduced(replay), {
                name: 'AssertionError',
                message:
                    'Expected the replay to end as the run did, but it differs at $.value.off: recorded 20, replayed 30.',
                actual: 30,
                expected: 20
            });
        });

        it('should fail a trace that recorded no outcome, rather than pass it unchecked', async function () {
            const { trace } = await recordEffect(discount(10)('o-1'), { recordOutcome: false });
            const replay = await replayEffect(discount(10)(/** @type {string} */ (trace.initialInput)), trace);
            assert.throws(() => assertReproduced(replay), {
                name: 'AssertionError',
                message: /the trace holds no outcome to compare with: it was recorded with recordOutcome: false/
            });
        });

        it('should name a replay fault before anything it left behind', async function () {
            const { trace } = await recordEffect(registerUserFlow(input));
            const reshaped = effectPipe(() => Command(function cmdAudit() {}));
            const replay = await replayEffect(reshaped(input), trace);
            assert.throws(() => assertReproduced(replay), {
                name: 'AssertionError',
                message: /^Expected the replay to reproduce the run, but it stopped: TimeParadox: /
            });
        });

        it('should name the recorded steps a replay never asked for', async function () {
            // A new email, so the recorded run went on to save the user.
            const signup = { email: 'early@test.com', password: 'password123' };
            const { trace } = await recordEffect(registerUserFlow(signup));
            const stopsEarly = effectPipe(() => Command(function cmdFindUser() {}));
            const replay = await replayEffect(stopsEarly(signup), trace);
            assert.throws(() => assertReproduced(replay), {
                name: 'AssertionError',
                message: 'Expected the replay to reproduce the run, but it never asked for recorded steps: cmdSaveUser.'
            });
        });

        it('should refuse what a replay from a Resolver returns, which has nothing recorded to compare', async function () {
            const fromResolver = await replayEffect(Success(1), () => undefined);
            assert.throws(() => assertReproduced(/** @type {any} */ (10n)), { name: 'TypeError', message: /got 10\./ });
            assert.throws(() => assertReproduced(/** @type {any} */ (fromResolver)), {
                name: 'TypeError',
                message: /^assertReproduced takes what replayEffect returns for a trace, got \{"result"/
            });
        });
    });

    describe('everyRun', function () {
        /** A Command that never runs, which hands on what the trip needs whatever its answer was. */
        const call = (/** @type {string} */ name) => Command(unreachable(name), () => Success('trip'), { name });
        const refund = () => call('cmdRefund');
        const hold = () => Undo(call('cmdHold'), () => call('cmdRelease'));
        const charge = () => Undo(call('cmdCharge'), refund);
        const save = () => call('cmdSave');
        const send = () => call('cmdSend');

        const done = { result: {} };
        const timedOut = { error: new Error('timeout') };
        const declined = { error: Object.assign(new Error('declined'), { code: 'card_declined' }) };
        const outcomes = {
            cmdHold: [done, timedOut],
            cmdCharge: [done, timedOut, declined],
            cmdSave: [done, timedOut],
            cmdRefund: [done, timedOut],
            cmdRelease: [done, timedOut]
        };

        /** A failed run refunds a charge that may have been made, unless it was saved, which nothing may undo. */
        const refunds = (/** @type {import('../testing.js').EveryRun<any, any>} */ { result, asked }) => {
            const saved = asked.some(({ name, outcome }) => name === 'cmdSave' && 'result' in outcome);
            const charged = asked.some(({ name, outcome }) => name === 'cmdCharge' && outcome !== declined);
            const refunded = asked.some(({ name }) => name === 'cmdRefund');
            if (saved) assert.ok(!refunded, 'refunded a saved trip');
            else if (result.type === 'Failure' && charged) assert.ok(refunded, 'charged, not refunded');
        };

        it('should check every combination of the outcomes, undo steps included, once each', async function () {
            /** @type {string[]} */
            const seen = [];
            const { runs } = await everyRun(effectPipe(charge, save)('trip'), {
                outcomes: { cmdCharge: [done, timedOut], cmdSave: [done, timedOut], cmdRefund: [done, timedOut] },
                check: ({ result, asked }) => {
                    const steps = asked.map(({ name, outcome }) => name + ('error' in outcome ? '!' : ''));
                    seen.push(`${steps.join(' ')} ${result.type}`);
                }
            });
            // Fewest departures from the first outcome listed come first.
            assert.deepEqual(seen, [
                'cmdCharge cmdSave Success',
                'cmdCharge! cmdRefund Failure',
                'cmdCharge cmdSave! cmdRefund Failure',
                'cmdCharge! cmdRefund! Failure',
                'cmdCharge cmdSave! cmdRefund! Failure'
            ]);
            assert.equal(runs, 5);
        });

        it('should pass a flow that keeps its rule, a Final unit and its later step included', async function () {
            const trip = effectPipe(hold, charge, save);
            assert.deepEqual(await everyRun(trip('trip'), { outcomes, check: refunds }), { runs: 15 });
            const final = effectPipe(() => Final(trip('trip')), send)('trip');
            const withSend = { ...outcomes, cmdSend: [done, timedOut] };
            assert.deepEqual(await everyRun(final, { outcomes: withSend, check: refunds }), { runs: 16 });
        });

        it('should name the run that broke the rule, with the error the check threw', async function () {
            const noUndo = effectPipe(() => call('cmdCharge'), save)('trip');
            const { cmdCharge, cmdSave } = outcomes;
            await assert.rejects(everyRun(noUndo, { outcomes: { cmdCharge, cmdSave }, check: refunds }), (error) => {
                const { name, message, cause, actual, expected } = /** @type {any} */ (error);
                assert.equal(name, 'AssertionError');
                assert.equal(
                    message,
                    'charged, not refunded\nIn run 2: cmdCharge threw Error: timeout. It ended in Failure(Error: timeout).'
                );
                assert.equal(cause.message, 'charged, not refunded');
                assert.deepEqual([actual, expected], [false, true]);
                return true;
            });
        });

        it('should catch an undo skipped, a missing Final, and a refund skipped on the last error alone', async function () {
            const skips = () =>
                Undo(call('cmdCharge'), (value) => (value === undefined ? Success('trip') : call('cmdRefund')));
            const { cmdCharge, cmdSave, cmdRefund } = outcomes;
            const listed = { cmdCharge, cmdSave, cmdRefund };
            const skipped = everyRun(effectPipe(skips, save)('trip'), { outcomes: listed, check: refunds });
            await assert.rejects(skipped, /^AssertionError: charged, not refunded/);

            const sent = everyRun(effectPipe(charge, save, send)('trip'), {
                outcomes: { ...listed, cmdSend: [done, timedOut] },
                check: refunds
            });
            await assert.rejects(sent, /^AssertionError: refunded a saved trip/);

            const lastOnly = () =>
                Undo(
                    Retry(call('cmdCharge'), {
                        retries: 1,
                        retryIf: (/** @type {any} */ error) => error.code !== 'card_declined'
                    }),
                    (_, failure) =>
                        /** @type {any} */ (failure)?.error.lastError?.code === 'card_declined'
                            ? Success('trip')
                            : refund()
                );
            const declinedLater = everyRun(effectPipe(lastOnly, save)('trip'), { outcomes: listed, check: refunds });
            await assert.rejects(declinedLater, /: cmdCharge threw Error: timeout > cmdCharge threw Error: declined\./);
        });

        it('should say which result a Command returned where it lists several', async function () {
            const flow = Command(
                unreachable('cmdReserve'),
                (/** @type {any} */ r) => (r.ok ? Success(r) : Failure('out')),
                {
                    name: 'cmdReserve'
                }
            );
            const long = { result: { ok: false, note: 'x'.repeat(200) } };
            const run = (/** @type {any} */ refused) =>
                everyRun(flow, {
                    outcomes: { cmdReserve: [{ result: { ok: true } }, refused] },
                    check: ({ result }) => assert.equal(result.type, 'Success')
                });
            await assert.rejects(
                run({ result: { ok: false } }),
                /In run 2: cmdReserve returned \{"ok":false\}\. It ended/
            );
            await assert.rejects(
                run(long),
                /In run 2: cmdReserve returned \{"ok":false,"note":"x{40,60}\.\.\.\. It ended/
            );
        });

        it('should fail a run that rejects, naming what it asked', async function () {
            const readsValue = () =>
                Undo(call('cmdCharge'), (/** @type {any} */ value) => (value.length ? refund() : refund()));
            const { cmdCharge, cmdRefund, cmdSave } = outcomes;
            const rejected = everyRun(effectPipe(readsValue, save)('trip'), {
                outcomes: { cmdCharge, cmdRefund, cmdSave },
                check: () => {}
            });
            await assert.rejects(rejected, (error) => {
                const { name, message, cause } = /** @type {any} */ (error);
                assert.equal(name, 'AssertionError');
                assert.match(message, /^A run rejected: TypeError: .*\nIn run 2: cmdCharge threw/);
                assert.ok(cause instanceof TypeError);
                return true;
            });
        });

        it('should fail a run that needs an answer or a context it was not given', async function () {
            const check = () => assert.fail('a stopped run reached the check');
            const unlisted = everyRun(save(), { outcomes: {}, check });
            await assert.rejects(unlisted, /^AssertionError: A run stopped: ReplayError: .*cmdSave/);
            const reads = Ask((/** @type {{ tenant: string }} */ { tenant }) => Success(tenant));
            await assert.rejects(
                everyRun(reads, /** @type {any} */ ({ outcomes: {}, check })),
                /A run stopped: ReplayError: .*context/
            );
            const given = { outcomes: {}, context: { tenant: 'nyc' }, check: () => {} };
            assert.deepEqual(await everyRun(reads, given), { runs: 1 });
        });

        it('should fail when no run asked for a Command the table names', async function () {
            const table = { cmdSave: [done], cmdSvae: [done, timedOut], toString: [done] };
            await assert.rejects(everyRun(save(), { outcomes: table, check: () => {} }), {
                name: 'AssertionError',
                message: 'everyRun: no run asked for cmdSvae, toString. Fix the name, or take it out of outcomes.'
            });
        });

        it('should fail, not pass a part, when there are more than maxRuns runs', async function () {
            const flow = effectPipe(charge, save)('trip');
            const listed = { cmdCharge: [done, timedOut], cmdSave: [done, timedOut], cmdRefund: [done, timedOut] };
            const check = () => {};
            assert.deepEqual(await everyRun(flow, { outcomes: listed, check, maxRuns: 5 }), { runs: 5 });
            await assert.rejects(everyRun(flow, { outcomes: listed, check, maxRuns: 4 }), {
                name: 'AssertionError',
                message: /^everyRun: the flow has more than 4 runs\. List fewer outcomes, test a smaller part/
            });
        });

        it('should stop at maxRuns a loop its first outcome never ends', async function () {
            const poll = effectGen(function* () {
                while (!(yield* step(Command(() => false, { name: 'cmdPoll' }))));
                return Success('ready');
            });
            const polling = { cmdPoll: [{ result: false }, { result: true }] };
            await assert.rejects(everyRun(poll(null), { outcomes: polling, check: () => {} }), /more than 10000 runs/);
        });

        it('should refuse a flow that asks for something else in a later run', async function () {
            let calls = 0;
            const flow = effectPipe(
                () => call('cmdHold'),
                () => call(calls++ === 0 ? 'cmdSave' : 'cmdSend')
            )('trip');
            const both = { cmdHold: [done], cmdSave: [done, timedOut], cmdSend: [done, timedOut] };
            await assert.rejects(everyRun(flow, { outcomes: both, check: () => {} }), {
                name: 'AssertionError',
                message:
                    /^everyRun: given the same answers, the flow asked for cmdSave at path '1' in one run and cmdSend at path '1' in another/
            });
        });

        it('should refuse a flow that asks for the same Command elsewhere in a later run', async function () {
            let calls = 0;
            const flow = effectPipe(
                () => call('cmdHold'),
                () => (calls++ === 0 ? save() : Retry(save(), { retries: 1 }))
            )('trip');
            const both = { cmdHold: [done], cmdSave: [done, timedOut] };
            await assert.rejects(
                everyRun(flow, { outcomes: both, check: () => {} }),
                /asked for cmdSave at path '1' in one run and cmdSave at path '1r0\/0' in another/
            );
        });

        it('should describe a run by names alone where a Command had one outcome, whatever the check threw', async function () {
            const once = { outcomes: { cmdSave: [done] }, maxRuns: 1 };
            await assert.rejects(everyRun(save(), { ...once, check: () => Promise.reject(undefined) }), {
                name: 'AssertionError',
                message: 'undefined\nIn run 1: cmdSave. It ended in Success.'
            });
            await assert.rejects(everyRun(Success(1), { outcomes: {}, check: () => assert.fail('no') }), {
                message: 'no\nIn run 1: no Command was asked for. It ended in Success.'
            });
        });

        it('should run Parallel branches, starting undos as a live run would', async function () {
            const unit = (/** @type {string} */ name) => () => Undo(call(name), () => call(`${name}Undo`));
            const flow = Parallel([unit('cmdA')(), unit('cmdB')()]);
            const listed = {
                cmdA: [done, timedOut],
                cmdB: [done, timedOut],
                cmdAUndo: [done],
                cmdBUndo: [done]
            };
            const { runs } = await everyRun(flow, {
                outcomes: listed,
                check: ({ result, asked }) => {
                    if (result.type === 'Success') return;
                    const names = asked.map(({ name }) => name);
                    for (const name of ['cmdA', 'cmdB']) {
                        assert.equal(names.includes(`${name}Undo`), names.includes(name), name);
                    }
                }
            });
            assert.equal(runs, 4);
        });

        it('should hand check a copy, so one that changes what it got leaves the later runs whole', async function () {
            const listed = { cmdCharge: [done, timedOut], cmdSave: [done, timedOut], cmdRefund: [done, timedOut] };
            const check = (/** @type {import('../testing.js').EveryRun<any, any>} */ { asked }) => {
                for (const step of asked) step.name = 'changed';
                asked.reverse();
            };
            const flow = effectPipe(charge, save)('trip');
            assert.deepEqual(await everyRun(flow, { outcomes: listed, check }), { runs: 5 });
        });

        it('should wait for an async check, and refuse one that returns true or false', async function () {
            const listed = { outcomes: { cmdSave: [done] } };
            const late = everyRun(save(), { ...listed, check: async () => assert.fail('late') });
            await assert.rejects(late, /^AssertionError: late/);
            for (const answer of [true, false]) {
                await assert.rejects(everyRun(save(), { ...listed, check: /** @type {any} */ (() => answer) }), {
                    name: 'TypeError',
                    message: `everyRun: check returned ${answer}, which is ignored. Have it throw when the rule is broken, as assert.ok(...) does.`
                });
            }
        });

        it('should refuse malformed options before any run', async function () {
            const check = () => assert.fail('ran');
            const good = { outcomes: { cmdSave: [done] }, check };
            /** @type {[any, RegExp][]} */
            const bad = [
                [undefined, /everyRun takes a flow and its options, .*got undefined/],
                [null, /got null/],
                [{ check }, /outcomes must be an object keyed by Command name, got undefined/],
                [{ ...good, outcomes: [] }, /outcomes must be an object/],
                [{ ...good, outcomes: null }, /outcomes must be an object/],
                [{ ...good, outcomes: { cmdSave: done } }, /'cmdSave' must be a non-empty list of/],
                [{ ...good, outcomes: { cmdSave: [] } }, /'cmdSave' must be a non-empty list of/],
                [{ ...good, outcomes: { cmdSave: [done, 1] } }, /'cmdSave' must be a non-empty list of/],
                [{ outcomes: {} }, /check must be a function, got undefined/],
                [{ ...good, maxRuns: 0 }, /maxRuns must be a whole number of at least 1, got 0/],
                [{ ...good, maxRuns: 1.5 }, /maxRuns must be a whole number of at least 1, got 1\.5/],
                [{ ...good, maxRun: 5 }, /does not take 'maxRun'/]
            ];
            for (const [options, message] of bad) {
                await assert.rejects(everyRun(save(), options), { name: 'TypeError', message });
            }
        });

        it('should check a retried generator flow in every run', async function () {
            const flow = effectGen(function* () {
                yield* step(Retry(call('cmdHold'), { retries: 1, delay: 1000 }));
                yield* step(save());
                return Success('ok');
            });
            const { runs } = await everyRun(flow('trip'), {
                outcomes: { cmdHold: [done, timedOut], cmdSave: [done, timedOut] },
                check: () => {}
            });
            // Hold at once or on the retry, each with two saves, or never.
            assert.equal(runs, 5);
        });
    });
});
