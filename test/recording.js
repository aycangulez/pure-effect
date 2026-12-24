// @ts-check

import { strict as assert } from 'assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    Success,
    Failure,
    Command,
    Ask,
    Undo,
    Retry,
    Parallel,
    effectPipe,
    runEffect,
    configureEffect,
    recorder,
    recordEffect,
    replayEffect,
    timeTravel
} from '../index.js';
import { valueOf, errorOf, makeFlow, jsTypeErrors, importInProject, consumerFilesTypeErrors } from './helpers.js';
import { enableRecording, recordingHooks, unfinishedRuns } from '../flight-recorder.js';
import ts from 'typescript';

describe('Recording', function () {
    beforeEach(() => configureEffect());

    it('should carry an error cause through a trace and back', async function () {
        const flow = (/** @type {any} */ input) =>
            Command(function cmdCharge() {
                return Promise.reject(new Error('charge declined', { cause: new Error('card expired') }));
            });

        const { result, trace } = await recordEffect(flow({ id: 'cause' }));
        assert.equal(result.type, 'Failure');

        // The trace must survive JSON, which is where a non-enumerable cause would silently vanish.
        const stored = JSON.parse(JSON.stringify(trace));
        const { result: replayed } = await replayEffect(flow(stored.initialInput), stored);
        assert.equal(replayed.type, 'Failure');
        const error = /** @type {any} */ (errorOf(replayed));
        assert.equal(error.message, 'charge declined');
        assert.ok(error.cause instanceof Error, 'the revived error must keep its cause');
        assert.equal(error.cause.message, 'card expired');
    });

    it('should carry a nested cause chain and a non-Error cause', async function () {
        const flow = (/** @type {any} */ input) =>
            Command(function cmdFetch() {
                return Promise.reject(
                    new Error('fetch failed', { cause: new Error('socket closed', { cause: 'ECONNRESET' }) })
                );
            });

        const { trace } = await recordEffect(flow({ id: 'chain' }));
        const stored = JSON.parse(JSON.stringify(trace));
        const { result: replayed } = await replayEffect(flow(stored.initialInput), stored);
        const error = /** @type {any} */ (errorOf(replayed));
        assert.equal(error.cause.message, 'socket closed');
        assert.equal(error.cause.cause, 'ECONNRESET', 'a non-Error cause must pass through unchanged');
    });

    it('should record an error whose cause chain loops back, cutting the loop where it returns', async function () {
        // Serializing followed the cause forever, and the stack overflow was dropped with the recorder's other
        // failures, so the step vanished from the trace and its replay reported a missing entry.
        const inner = new Error('socket hang up');
        const outer = new Error('request failed', { cause: inner });
        inner.cause = outer;
        const flow = (/** @type {any} */ input) =>
            Command(function cmdRequest() {
                return Promise.reject(outer);
            });
        const { trace } = await recordEffect(flow({ id: 'loop' }));
        assert.equal(trace.trace.length, 1, 'the step is recorded');
        const { result: replayed } = await replayEffect(flow({ id: 'loop' }), JSON.parse(JSON.stringify(trace)));
        const error = /** @type {any} */ (errorOf(replayed));
        assert.equal(error.message, 'request failed');
        assert.equal(error.cause.message, 'socket hang up');
        assert.equal(error.cause.cause.message, 'request failed');
        assert.equal(error.cause.cause.cause, undefined, 'the loop is cut where it comes back');
    });

    it('should carry an error that appears twice without a loop in full both times', async function () {
        // Only an error's own ancestors cut the chain, so an error shared by two branches of an AggregateError
        // keeps its cause in each.
        const shared = new Error('shared', { cause: new Error('root') });
        const flow = (/** @type {any} */ input) =>
            Command(function cmdBoth() {
                return Promise.reject(new AggregateError([shared, shared], 'both failed'));
            });
        const { trace } = await recordEffect(flow({ id: 'twice' }));
        const { result: replayed } = await replayEffect(flow({ id: 'twice' }), JSON.parse(JSON.stringify(trace)));
        const errors = /** @type {any} */ (errorOf(replayed)).errors;
        assert.deepEqual(
            errors.map((/** @type {any} */ e) => e.cause.message),
            ['root', 'root']
        );
    });

    it('should replay a thrown plain object as the same plain object', async function () {
        // Some clients reject with a plain object. It is not an Error, so it is stored and revived as it is.
        const flow = () =>
            Command(function cmdCall() {
                return Promise.reject({ code: 'E_TIMEOUT', retryable: true });
            });
        const { result, trace } = await recordEffect(flow());
        for (const stored of [trace, JSON.parse(JSON.stringify(trace))]) {
            const { result: replayed } = await replayEffect(flow(), stored);
            assert.ok(!(errorOf(replayed) instanceof Error), 'not turned into an Error');
            assert.deepEqual(replayed, result);
        }
    });

    it('should replay a Command that rejected with no reason as a failure, from JSON too', async function () {
        // An entry said it threw by having an `error` key, and JSON drops a key whose value is undefined, so
        // `reject()` with no argument, which callback wrappers often do, came back from storage as a step that
        // returned undefined. The replay reported Success, and with onMissing: 'execute' ran the next step live.
        let shipped = 0;
        const flow = (/** @type {boolean} */ live) =>
            effectPipe(
                () =>
                    Command(function cmdCharge() {
                        return live ? Promise.reject() : undefined;
                    }),
                () =>
                    Command(function cmdShip() {
                        shipped++;
                        return 'shipped';
                    })
            );
        const { result, trace } = await recordEffect(flow(true)({ orderId: 1 }));
        assert.deepEqual(result, Failure(undefined));
        shipped = 0;
        for (const stored of [trace, JSON.parse(JSON.stringify(trace))]) {
            const { result: replayed } = await replayEffect(flow(false)(stored.initialInput), stored, {
                onMissing: 'execute'
            });
            assert.deepEqual(replayed, result);
        }
        assert.equal(shipped, 0, 'the step production never reached is not run live');
    });

    it('should replay a Retry that ran out of attempts on rejections with no reason', async function () {
        const flow = () =>
            Retry(
                Command(function cmdFlaky() {
                    return Promise.reject();
                }),
                { retries: 2, delay: 0 }
            );
        const { result, trace } = await recordEffect(flow());
        const { result: replayed, unreached } = await replayEffect(flow(), JSON.parse(JSON.stringify(trace)));
        assert.deepEqual(replayed, result);
        assert.deepEqual(/** @type {any} */ (replayed).error, {
            retryExhausted: true,
            lastError: undefined,
            retries: 2
        });
        assert.deepEqual(unreached, [], 'every recorded attempt was replayed');
    });

    it('should replay a failure whose error redact removed as a failure, from JSON', async function () {
        // Unlike a result, an error redact returns undefined for is kept as a throw with nothing to show, since the
        // throw is the verdict the flow acts on.
        const flow = () =>
            Command(function cmdVerifyIdentity() {
                return Promise.reject(new Error('SSN does not match'));
            });
        const { trace } = await recordEffect(flow(), {
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
                kind === 'error' ? undefined : value
        });
        const { result } = await replayEffect(flow(), JSON.parse(JSON.stringify(trace)));
        assert.deepEqual(result, Failure(undefined), 'a failure with nothing to show, rather than a success');
    });

    it('should still replay an error entry recorded before entries said they threw', async function () {
        // What 0.13 recorded, and what a trace written by hand looks like: an `error` and no `threw`.
        const flow = () =>
            Command(function cmdCharge() {
                return 'never called';
            });
        const legacy = { trace: [{ command: 'cmdCharge', path: '0', error: 'card_declined' }] };
        const { result } = await replayEffect(flow(), legacy);
        assert.deepEqual(result, Failure('card_declined'));
    });

    it('should carry the errors of an AggregateError through a trace and back', async function () {
        // What Node rejects with when nothing listens on localhost: an empty message, and one entry per
        // address it tried. `errors` is non-enumerable, like `cause`, so JSON alone would drop it.
        const refused = (/** @type {string} */ address) =>
            Object.assign(new Error(`connect ECONNREFUSED ${address}:5432`), { code: 'ECONNREFUSED', address });
        const flow = (/** @type {any} */ input) =>
            Command(function cmdConnectDb() {
                return Promise.reject(
                    Object.assign(new AggregateError([refused('::1'), refused('127.0.0.1'), 'timeout'], ''), {
                        code: 'ECONNREFUSED'
                    })
                );
            });

        const { result, trace } = await recordEffect(flow({ id: 'agg' }));
        const stored = JSON.parse(JSON.stringify(trace));
        const { result: replayed } = await replayEffect(flow(stored.initialInput), stored);
        const error = /** @type {any} */ (errorOf(replayed));
        assert.equal(error.name, 'AggregateError');
        assert.equal(error.errors.length, 3);
        assert.ok(error.errors[0] instanceof Error, 'each entry is revived as an error');
        assert.equal(error.errors[1].message, 'connect ECONNREFUSED 127.0.0.1:5432');
        assert.equal(error.errors[1].code, 'ECONNREFUSED');
        assert.equal(error.errors[2], 'timeout', 'a non-Error entry passes through unchanged');
        assert.deepEqual(Object.keys(error), ['code'], 'errors stays non-enumerable, as on a native AggregateError');
        // Not deep-equal to the original: like any error class, it revives as a plain Error with its name.
        assert.deepEqual(error.errors, /** @type {any} */ (result).error.errors);
    });

    it('should carry an error a Command returns inside its result through a trace and back', async function () {
        // A Command that catches its own error and returns it as data, so `next` decides. JSON alone stores the
        // error as {}, and the replay then takes the other branch.
        const flow = (/** @type {any} */ input) =>
            Command(
                function cmdCharge() {
                    return { ok: false, error: new Error('card declined', { cause: new Error('card expired') }) };
                },
                (/** @type {any} */ charge) =>
                    charge.error instanceof Error ? Failure(`declined: ${charge.error.cause.message}`) : Success(charge)
            );

        const { result, trace } = await recordEffect(flow({ id: 'returned' }));
        assert.deepEqual(result, Failure('declined: card expired'));
        const stored = JSON.parse(JSON.stringify(trace));
        assert.equal(stored.trace[0].result.error.message, 'card declined');
        const { result: replayed, changed } = await replayEffect(flow(stored.initialInput), stored);
        assert.deepEqual(replayed, result);
        assert.equal(changed, null);
    });

    it('should carry an error held in a property of a thrown error through a trace and back', async function () {
        const flow = (/** @type {any} */ input) =>
            Command(function cmdFetch() {
                return Promise.reject(
                    Object.assign(new Error('request failed'), {
                        response: { status: 502, errors: [new Error('upstream down')] }
                    })
                );
            });

        const { trace } = await recordEffect(flow({ id: 'held' }));
        const stored = JSON.parse(JSON.stringify(trace));
        const { result: replayed } = await replayEffect(flow(stored.initialInput), stored);
        const error = /** @type {any} */ (errorOf(replayed));
        assert.equal(error.response.status, 502);
        assert.ok(error.response.errors[0] instanceof Error, 'the held error is revived as an error');
        assert.equal(error.response.errors[0].message, 'upstream down');
    });

    it('should carry an error in a result that also loops back on itself', async function () {
        /** @type {any} */
        const request = { url: '/charge' };
        const response = { request, status: 502, error: new Error('bad gateway') };
        request.response = response;
        const flow = (/** @type {any} */ input) => Command(() => response, { name: 'cmdSend' });

        const { trace } = await recordEffect(flow({ id: 'loop' }));
        const stored = JSON.parse(JSON.stringify(trace));
        assert.deepEqual(stored.trace[0].result.request, { url: '/charge' }, 'the loop is cut where it returns');
        assert.equal(stored.trace[0].result.error.message, 'bad gateway');
        const { result: replayed } = await replayEffect(flow(stored.initialInput), stored);
        assert.ok(/** @type {any} */ (valueOf(replayed)).error instanceof Error);
    });

    it('should leave an enumerable errors property as it is', async function () {
        // A validation library's error carries its own `errors`, visible like any custom property: an object
        // keyed by field, or an array of problems, which is the shape an AggregateError's hidden one has.
        for (const errors of [{ email: 'is invalid' }, [{ field: 'email', message: 'is invalid' }]]) {
            const flow = (/** @type {any} */ input) =>
                Command(function cmdSave() {
                    return Promise.reject(Object.assign(new Error('validation failed'), { errors }));
                });
            const { result, trace } = await recordEffect(flow({ id: 'val' }));
            const stored = JSON.parse(JSON.stringify(trace));
            const { result: replayed } = await replayEffect(flow(stored.initialInput), stored);
            const error = /** @type {any} */ (errorOf(replayed));
            assert.deepEqual(error.errors, errors);
            assert.deepEqual(Object.keys(error), ['errors'], 'still an own enumerable key');
            assert.deepEqual(replayed, result);
        }
    });

    it('should revive an error that compares deep-equal to the one the Command threw', async function () {
        // The README's determinism check is `assert.deepEqual(replayed, result)`, so it has to hold for a
        // Failure too. `name` and `cause` are non-enumerable on a native Error; a revived error that carried
        // them as own enumerable keys would never compare equal, whatever its message said.
        const flow = (/** @type {any} */ input) =>
            Command(function cmdCharge() {
                const e = Object.assign(new Error('declined', { cause: new Error('expired') }), {
                    code: 'card_declined'
                });
                return Promise.reject(e);
            });

        const { result, trace } = await recordEffect(flow({ id: 'deq' }));
        const stored = JSON.parse(JSON.stringify(trace));
        const { result: replayed } = await replayEffect(flow({ id: 'deq' }), stored);
        assert.deepEqual(replayed, result);

        const error = /** @type {any} */ (errorOf(replayed));
        assert.deepEqual(Object.keys(error), ['code'], 'only the custom property is an own enumerable key');
        assert.equal(error.name, 'Error');
        assert.equal(error.cause.message, 'expired');
    });

    it('should keep a custom error name readable after revival', async function () {
        const flow = (/** @type {any} */ input) =>
            Command(function cmdCharge() {
                return Promise.reject(Object.assign(new Error('nope'), { name: 'GatewayError' }));
            });
        const { trace } = await recordEffect(flow({ id: 'named' }));
        const { result: replayed } = await replayEffect(flow({ id: 'named' }), JSON.parse(JSON.stringify(trace)));
        const error = /** @type {any} */ (errorOf(replayed));
        assert.equal(error.name, 'GatewayError');
        assert.match(String(error), /^GatewayError: nope/);
        // Object.assign made the original's name an own enumerable property, so the revived one is too.
        assert.deepEqual(Object.keys(error), ['name']);
    });

    it('should revive a name or cause set as a property so the replay deep-equals the run', async function () {
        // `e.name = 'TimeoutError'`, and `e.cause = inner` from before the cause option, make own enumerable
        // properties. Revival made the name non-enumerable, so the README's deepEqual check failed on a plain
        // Error, and the cause was copied as the raw Error, which JSON stored as {}.
        const flow = (/** @type {any} */ input) =>
            Command(function cmdUpstream() {
                const e = new Error('upstream timed out');
                e.name = 'TimeoutError';
                e.cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
                return Promise.reject(e);
            });
        const { result, trace } = await recordEffect(flow({ id: 'assigned' }));
        const { result: replayed } = await replayEffect(flow({ id: 'assigned' }), JSON.parse(JSON.stringify(trace)));
        assert.deepEqual(replayed, result);

        const error = /** @type {any} */ (errorOf(replayed));
        assert.deepEqual(Object.keys(error).sort(), Object.keys(/** @type {any} */ (errorOf(result))).sort());
        assert.equal(error.cause.message, 'socket hang up');
        assert.equal(error.cause.code, 'ECONNRESET');
    });

    it('should revive an assigned message as enumerable, and list nothing for a plain Error', async function () {
        // `Object.assign(new Error(), { message })` makes the message an own enumerable property. A plain Error
        // has none, so its stored form carries no list of them.
        const thrown = [Object.assign(new Error(), { message: 'Not found', status: 404 }), new Error('plain')];
        const flow = (/** @type {any} */ input) =>
            Command(function cmdLookup() {
                return Promise.reject(thrown[input.i]);
            });
        for (const i of [0, 1]) {
            const { result, trace } = await recordEffect(flow({ i }));
            const stored = JSON.parse(JSON.stringify(trace));
            const { result: replayed } = await replayEffect(flow({ i }), stored);
            assert.deepEqual(replayed, result);
            const keys = (/** @type {any} */ outcome) => Object.keys(errorOf(outcome)).sort();
            assert.deepEqual(keys(replayed), keys(result));
            assert.equal('__enumerable' in stored.trace[0].error, i === 0);
        }
    });

    it('should not let a throwing redact fail the run or corrupt the trace', async function () {
        const rec = recorder({
            redact: () => {
                throw new Error('redact blew up');
            }
        });
        const result = await runEffect(
            Command(
                function cmdWork() {
                    return 'ok';
                },
                (/** @type {any} */ v) => Success(v)
            ),
            {},
            { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }
        );
        assert.equal(result.type, 'Success', "a redaction bug is not the flow's problem");
        assert.equal(valueOf(result), 'ok');
        // Nothing is stored for the value, and the entry says why.
        const [{ durationMs, startedAt, ...entry }] = rec.entries;
        assert.deepEqual(entry, { command: 'cmdWork', path: '0', unrecorded: 'redact' });
    });

    describe('a failed undo in the trace', function () {
        /** A flow whose undo of `a` fails with `error`, then a step that fails so the undo runs. */
        const failingUndo = (/** @type {() => any} */ error) =>
            effectPipe(
                () =>
                    Undo(
                        Command(async () => 'a', { name: 'a' }),
                        () =>
                            Command(
                                async () => {
                                    throw error();
                                },
                                { name: 'ua' }
                            )
                    ),
                () =>
                    Command(
                        async () => 'b',
                        () => Failure('b refused'),
                        { name: 'b' }
                    )
            )(null);

        it('should record a run that undid work, for a replay, when only its hooks are installed', async function () {
            const rec = recorder();
            assert.deepEqual(Object.keys(rec.hooks).sort(), ['onStep', 'onUndoFailed', 'onUndoStart']);
            const result = await runEffect(
                failingUndo(() => new Error('ua')),
                undefined,
                rec.hooks
            );
            const trace = rec.toTrace({ initialInput: null });
            assert.deepEqual(
                /** @type {any[]} */ (trace.undoFailed).map((f) => f.name),
                ['ua']
            );
            const { result: replayed } = await replayEffect(
                failingUndo(() => new Error('ua')),
                trace
            );
            assert.deepEqual(replayed, result);
        });
        it("should pass a failed undo's error through redact, as an error named after its Command", async function () {
            const { trace } = await recordEffect(
                failingUndo(() => new Error('ua')),
                {
                    redact: (value, name, kind) =>
                        kind === 'error' && name === 'ua' ? { __error: true, message: 'hidden' } : value
                }
            );
            assert.equal(/** @type {any} */ (trace.undoFailed)[0].error.message, 'hidden');
        });
        it('should mark a failed undo unrecorded when redact throws on it', async function () {
            const { trace } = await recordEffect(
                failingUndo(() => new Error('ua')),
                {
                    redact: (value, name) => {
                        if (name === 'ua') throw new Error('redact');
                        return value;
                    }
                }
            );
            assert.deepEqual(trace.undoFailed, [{ name: 'ua', path: '0u/', unrecorded: 'redact' }]);
        });
        it('should mark a failed undo unrecorded when its error cannot be copied', async function () {
            const { trace } = await recordEffect(
                failingUndo(() =>
                    Object.defineProperty(new Error('ua'), 'cause', {
                        get() {
                            throw new Error('getter');
                        }
                    })
                )
            );
            assert.deepEqual(trace.undoFailed, [{ name: 'ua', path: '0u/', unrecorded: 'copy' }]);
        });
    });

    it('should stop a replay at a step redact threw on, rather than hand the flow a stand-in', async function () {
        // The recorder stored '[redaction failed]' as the step's result, and a replay handed that string to the flow
        // as what the Command returned: a lookup that found nothing replayed as one that found a user.
        let lookups = 0;
        const signup = (/** @type {string} */ email) =>
            effectPipe(() =>
                Command(
                    function cmdFindUser() {
                        lookups++;
                        return null;
                    },
                    (found) => (found ? Failure('taken') : Success('created'))
                )
            )(email);
        // The README's warning: reading a field of a lookup that found nothing.
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
            kind === 'result' ? { ...value, email: value.email.toLowerCase() } : value;
        const { result, trace } = await recordEffect(signup('a@b.c'), { redact });
        assert.deepEqual(result, Success('created'));
        assert.equal(lookups, 1);
        const [{ durationMs, startedAt, ...entry }] = trace.trace;
        assert.deepEqual(entry, { command: 'cmdFindUser', path: '0', unrecorded: 'redact' });

        for (const stored of [trace, JSON.parse(JSON.stringify(trace))]) {
            for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
                const { result: replayed, unreached } = await replayEffect(signup('a@b.c'), stored, { onMissing });
                const error = /** @type {any} */ (errorOf(replayed));
                assert.equal(error.name, 'ReplayError');
                assert.match(error.message, /no outcome for 'cmdFindUser' at path '0'/);
                assert.match(
                    error.message,
                    /: redact threw on it or returned undefined, so the recorder left it out\./
                );
                assert.match(error.message, /make redact handle every value it is given, null included/);
                assert.doesNotMatch(error.message, /production/i);
                assert.equal(error.path, '0');
                assert.deepEqual(unreached, []);
            }
        }
        assert.equal(lookups, 1, 'the step production ran is not run again, even under execute');

        // A trace without paths, matched by position, stops there too.
        const legacy = { trace: [{ command: 'cmdFindUser', unrecorded: 'redact' }] };
        const { result: positional } = await replayEffect(signup('a@b.c'), legacy);
        assert.match(/** @type {any} */ (errorOf(positional)).message, /no outcome for 'cmdFindUser' at path '0':/);

        // A cause the library does not write, as a hand-built trace may hold, still stops, and is not guessed at.
        const handBuilt = { trace: [{ command: 'cmdFindUser', path: '0', unrecorded: /** @type {any} */ (true) }] };
        const { result: unknown } = await replayEffect(signup('a@b.c'), handBuilt);
        assert.match(/** @type {any} */ (errorOf(unknown)).message, /: it could not be recorded, so the recorder/);
    });

    it('should mark a value redact returned undefined for as unrecorded, as one it threw on', async function () {
        // A redact with a branch missing its return stored the entry with no result and no mark, so a replay handed the
        // flow undefined where production had a user, and a step reading it threw a TypeError.
        const flow = effectPipe(() =>
            Command(
                function cmdFindUser() {
                    return { id: 7 };
                },
                (/** @type {any} */ user) => Success(user.id)
            )
        );
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
            if (kind !== 'result') return value;
        };
        const { result, trace } = await recordEffect(flow('a@b.c'), { redact });
        assert.deepEqual(result, Success(7));
        const [{ durationMs, startedAt, ...entry }] = trace.trace;
        assert.deepEqual(entry, { command: 'cmdFindUser', path: '0', unrecorded: 'redact' });
        const { result: replayed } = await replayEffect(flow('a@b.c'), trace);
        const error = /** @type {any} */ (errorOf(replayed));
        assert.equal(error.name, 'ReplayError');
        assert.match(error.message, /: redact threw on it or returned undefined, so the recorder left it out\./);
        assert.match(error.message, /null included, and return a value for each/);

        // A Command that returned undefined is still recorded as one, whatever redact returns for it.
        const quiet = effectPipe(() => Command(function cmdNotify() {}));
        const { trace: quietTrace } = await recordEffect(quiet('a@b.c'), {
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
                kind === 'result' ? undefined : value
        });
        assert.equal(quietTrace.trace[0].unrecorded, undefined);
        assert.deepEqual((await replayEffect(quiet('a@b.c'), quietTrace)).result, Success(undefined));
    });

    it('should mark a thrown error redact threw on as a throw that holds no error', async function () {
        const flow = () =>
            Command(function cmdCharge() {
                throw Object.assign(new Error('declined'), { card: '4111111111111111' });
            });
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
            if (kind === 'error') throw new Error('redact bug');
            return value;
        };
        const { trace } = await recordEffect(flow(), { redact });
        const [{ durationMs, startedAt, ...entry }] = trace.trace;
        assert.deepEqual(entry, { command: 'cmdCharge', path: '0', threw: true, unrecorded: 'redact' });
        assert.ok(!JSON.stringify(trace).includes('4111'));
        const { result } = await replayEffect(flow(), trace);
        assert.match(/** @type {any} */ (errorOf(result)).message, /no outcome for 'cmdCharge'/);

        // What redact returns is its own: one the recorder cannot read while keeping it an Error is blamed on redact.
        const unreadable = new Proxy(
            {},
            {
                ownKeys() {
                    throw new Error('cannot list keys');
                }
            }
        );
        const { trace: rebuilt } = await recordEffect(flow(), {
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
                kind === 'error' ? unreadable : value
        });
        assert.equal(rebuilt.trace[0].unrecorded, 'redact');
    });

    it('should mark a step whose value the recorder cannot copy, rather than drop it', async function () {
        // A thrown error whose `cause` getter throws made the recorder's own copy throw, and the observer swallowed that
        // along with the entry: the trace held nothing for two attempts that charged a card, `dropped` stayed 0, and a
        // replay under onMissing: 'execute' charged the card twice more.
        const unreadable = () =>
            Object.defineProperty(new Error('declined'), 'cause', {
                get() {
                    throw new Error('getter');
                }
            });
        let charges = 0;
        const flow = () =>
            Retry(
                Command(function cmdCharge() {
                    charges++;
                    throw unreadable();
                }),
                { retries: 1, delay: 0 }
            );
        const { result, trace } = await recordEffect(flow());
        assert.equal(result.type, 'Failure', 'the run keeps its own outcome');
        assert.equal(charges, 2);
        assert.deepEqual(
            trace.trace.map(({ durationMs, startedAt, ...entry }) => entry),
            [
                { command: 'cmdCharge', path: '0r0/0', threw: true, unrecorded: 'copy' },
                { command: 'cmdCharge', path: '0r1/0', threw: true, unrecorded: 'copy' }
            ]
        );
        const { result: replayed } = await replayEffect(flow(), trace, { onMissing: 'execute' });
        assert.match(
            /** @type {any} */ (errorOf(replayed)).message,
            /no outcome for 'cmdCharge' at path '0r0\/0': it could not be copied, as when it holds NaN, Infinity, a BigInt or a getter that throws/
        );
        assert.equal(charges, 2, 'the replay charged nothing');

        // A result it cannot copy is marked the same way.
        const unlisted = new Proxy(
            { id: 1 },
            {
                ownKeys() {
                    throw new Error('cannot list keys');
                }
            }
        );
        const { result: loaded, trace: loadedTrace } = await recordEffect(
            Command(function cmdLoad() {
                return unlisted;
            })
        );
        assert.equal(loaded.type, 'Success');
        const [{ durationMs, startedAt, ...entry }] = loadedTrace.trace;
        assert.deepEqual(entry, { command: 'cmdLoad', path: '0', unrecorded: 'copy' });
    });

    it('should leave out a result holding NaN or Infinity, which JSON turns into null', async function () {
        const loop = /** @type {any} */ ({ score: NaN });
        loop.self = loop;
        for (const value of [NaN, Infinity, -Infinity, { rows: [{ score: Infinity }] }, loop]) {
            let calls = 0;
            const flow = () =>
                Command(
                    function cmdScore() {
                        calls++;
                        return value;
                    },
                    (score) => Success(score > 10 ? 'big' : 'small')
                );
            const { trace } = await recordEffect(flow());
            assert.equal(trace.trace[0].unrecorded, 'copy');
            assert.ok(!('result' in trace.trace[0]));
            const { result } = await replayEffect(flow(), JSON.parse(JSON.stringify(trace)), { onMissing: 'execute' });
            assert.match(
                /** @type {any} */ (errorOf(result)).message,
                /could not be copied, as when it holds NaN, Infinity/
            );
            assert.equal(calls, 1, 'the replay ran nothing');
        }
    });

    it('should record a null, and NaN or Infinity anywhere but in a result', async function () {
        const { trace } = await recordEffect(
            effectPipe(
                () => Command(() => ({ note: null, rows: [null, 0] }), { name: 'cmdLoad', limit: Infinity }),
                () =>
                    Command(
                        () => {
                            throw Object.assign(new Error('timed out'), { config: { maxBodyLength: Infinity } });
                        },
                        { name: 'cmdSend' }
                    )
            )({ limit: Infinity }),
            { context: { timeout: Infinity } }
        );
        const [load, send] = trace.trace;
        assert.deepEqual(load.result, { note: null, rows: [null, 0] });
        assert.deepEqual(load.meta, { limit: null });
        assert.equal(/** @type {any} */ (send.error).message, 'timed out');
        assert.deepEqual(trace.initialInput, { limit: null });
        assert.deepEqual(trace.context, { timeout: null });
        assert.equal(trace.unrecorded, undefined);
    });

    it('should mark a result redact turns into NaN, since a replay would get null', async function () {
        const { trace } = await recordEffect(
            Command(() => 5, { name: 'cmdScore' }),
            { redact: (value, name, kind) => (kind === 'result' && name === 'cmdScore' ? NaN : value) }
        );
        assert.equal(trace.trace[0].unrecorded, 'redact');
    });

    it('should never let recording a thrown value replace it or lose its entry', async function () {
        // The recorder read a property of the thrown value's copy outside the part that catches, and the copy of an
        // instance it could not clone was the live value, so a getter that throws there escaped the recorder: the
        // trace lost both attempts, and the recorder's error replaced the Command's own, retried as an I/O fault.
        const proxied = new Proxy(new (class Thrown {})(), {
            get(target, key) {
                if (key === '__error') throw new Error('getter');
                return Reflect.get(target, key);
            }
        });
        // The copy keeps a getter that throws as it is, so reading the copy runs it.
        const withGetter = {
            get __error() {
                throw new Error('getter');
            }
        };
        for (const hostile of [proxied, withGetter]) {
            let calls = 0;
            const flow = () =>
                Retry(
                    Command(function cmdCharge() {
                        calls++;
                        throw hostile;
                    }),
                    { retries: 1, delay: 0 }
                );
            const { result, trace } = await recordEffect(flow());
            assert.equal(/** @type {any} */ (errorOf(result)).lastError, hostile, "the Command's own error");
            assert.equal(calls, 2);
            assert.deepEqual(
                trace.trace.map((e) => e.path),
                ['0r0/0', '0r1/0'],
                'both attempts are recorded'
            );
        }
    });

    it('should mark an input or context the recorder cannot copy, and still run the flow', async function () {
        // `toTrace` threw, so `recordEffect` rejected before the flow ran.
        const unlisted = new Proxy(
            { id: 1 },
            {
                ownKeys() {
                    throw new Error('cannot list keys');
                }
            }
        );
        let calls = 0;
        const flow = (/** @type {any} */ input) =>
            effectPipe((/** @type {any} */ i) =>
                Command(function cmdLoad() {
                    calls++;
                    return i.id;
                })
            )(input);
        const { result, trace } = await recordEffect(flow(unlisted), { context: unlisted });
        assert.deepEqual(result, Success(1));
        assert.equal(calls, 1);
        assert.equal(trace.initialInput, undefined);
        assert.equal(trace.context, undefined);
        assert.deepEqual(trace.unrecorded, { initialInput: 'copy', context: 'copy' });
    });

    it('should record the empty context of a run given none without passing it to redact', async function () {
        // recordEffect passed redact the {} a run without a context gets, so a redact that threw on it marked the
        // context unrecorded, and the replay of a flow that never read one was refused for want of it.
        const flow = effectPipe(() =>
            Command(function cmdLoad() {
                return { id: 1 };
            })
        );
        /** @type {string[]} */
        const kinds = [];
        const redact = (/** @type {any} */ value, /** @type {any} */ name, /** @type {string} */ kind) => {
            kinds.push(kind);
            if (kind === 'context') throw new Error('redact bug');
            return value;
        };
        const { trace } = await recordEffect(flow('in'), { redact });
        assert.deepEqual(trace.context, {});
        assert.equal(trace.unrecorded, undefined);
        assert.ok(!kinds.includes('context'), 'redact is not handed a context nobody passed');
        assert.deepEqual((await replayEffect(flow('in'), trace)).result, Success({ id: 1 }));
        // A context the caller passed still goes through redact.
        const { trace: given } = await recordEffect(flow('in'), { context: { tenant: 'acme' }, redact });
        assert.deepEqual(given.unrecorded, { context: 'redact' });
    });

    it('should leave out an input or context redact threw on, and refuse a replay that needs it', async function () {
        // Both were stored as '[redaction failed]', so timeTravel rebuilt the flow from that string, and an Ask read
        // it as the context.
        const flow = (/** @type {any} */ input) =>
            effectPipe((/** @type {any} */ i) =>
                Ask((/** @type {any} */ ctx) =>
                    Command(
                        function cmdLoad() {
                            return { id: i.id };
                        },
                        (/** @type {any} */ row) => Success({ ...row, tenant: ctx.tenant })
                    )
                )
            )(input);
        const throwsOn =
            (/** @type {string[]} */ kinds) =>
            (/** @type {any} */ value, /** @type {any} */ name, /** @type {string} */ kind) => {
                if (kinds.includes(kind)) throw new Error('redact bug');
                return value;
            };
        const context = { tenant: 'acme' };
        const { result, trace } = await recordEffect(flow({ id: 1 }), {
            context,
            redact: throwsOn(['initialInput', 'context'])
        });
        assert.deepEqual(result, Success({ id: 1, tenant: 'acme' }));
        assert.equal(trace.initialInput, undefined);
        assert.equal(trace.context, undefined);
        assert.deepEqual(trace.unrecorded, { initialInput: 'redact', context: 'redact' });
        const stored = JSON.parse(JSON.stringify(trace));

        await assert.rejects(timeTravel(flow, stored, { log: () => {} }), (/** @type {any} */ e) => {
            assert.equal(e.name, 'ReplayError');
            assert.match(
                e.message,
                /holds no initialInput: redact threw on it or returned undefined, so the recorder left it out/
            );
            assert.equal(e.field, 'initialInput');
            return true;
        });
        await assert.rejects(replayEffect(flow({ id: 1 }), stored), (/** @type {any} */ e) => {
            assert.equal(e.name, 'ReplayError');
            assert.match(
                e.message,
                /holds no context: redact threw on it or returned undefined, so the recorder left it out/
            );
            assert.match(e.message, /pass options\.context/);
            assert.equal(e.field, 'context');
            return true;
        });
        const { result: replayed } = await replayEffect(flow({ id: 1 }), stored, { context });
        assert.deepEqual(replayed, result, 'a context passed in replays it');

        // A trace whose redact succeeded carries no such field.
        const { trace: clean } = await recordEffect(flow({ id: 1 }), { context });
        assert.equal('unrecorded' in clean, false);
    });

    it('should keep redacted values out of the trace', async function () {
        const flow = () =>
            Command(
                function cmdLoadUser() {
                    return { id: 7, email: 'ada@example.com', card: '4111111111111111' };
                },
                (/** @type {any} */ u) => Success(u)
            );

        // The flow returns the user, and the outcome reaches redact named 'outcome', so a redact that masks by name
        // masks both.
        const { trace } = await recordEffect(flow(), {
            redact: (result, name) =>
                name === 'cmdLoadUser' || name === 'outcome'
                    ? { .../** @type {any} */ (result), email: '[redacted]', card: '[redacted]' }
                    : result
        });
        assert.deepEqual(trace.trace[0].result, { id: 7, email: '[redacted]', card: '[redacted]' });
        assert.ok(!JSON.stringify(trace).includes('4111111111111111'));
    });

    it('should offer redact every value a trace holds', async function () {
        /** @type {any[]} */
        const seen = [];
        const flow = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) =>
                    Command(
                        function cmdRead() {
                            return { id: 1, email: i.email };
                        },
                        (/** @type {any} */ r) => Success({ ...i, ...r })
                    ),
                (/** @type {any} */ i) =>
                    Command(
                        function cmdSave() {
                            throw Object.assign(new Error('duplicate'), { attempted: { password: i.password } });
                        },
                        (/** @type {any} */ r) => Success(r)
                    )
            )(input);

        const { trace } = await recordEffect(flow({ email: 'user@test.com', password: 'hunter2' }), {
            context: { authToken: 'bearer-abc123' },
            flowName: 'register',
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
                seen.push([kind, name]);
                if (kind === 'initialInput') return { ...value, password: '[redacted]' };
                if (kind === 'context') return { ...value, authToken: '[redacted]' };
                if (kind === 'error') return { ...value, attempted: '[redacted]' };
                return value;
            }
        });

        assert.deepEqual(
            seen,
            [
                ['initialInput', 'initialInput'],
                ['context', 'context'],
                ['result', 'cmdRead'],
                ['error', 'cmdSave'],
                ['error', 'outcome']
            ],
            'every value a trace holds passes through redact, each as it enters the trace: the input and context ' +
                'before the run, and how it ended after'
        );
        const json = JSON.stringify(trace);
        assert.ok(!json.includes('hunter2'), 'no password anywhere in the trace');
        assert.ok(!json.includes('bearer-abc123'), 'no token anywhere in the trace');
    });

    it('should replay an error redact rebuilt as an Error', async function () {
        // A redact that built a fresh object for an error dropped the marker that told replay it was an Error, so
        // production handed the flow an Error and the replay a plain object, and nothing warned.
        const flow = (/** @type {any} */ input) =>
            effectPipe(() =>
                Command(function cmdCharge() {
                    throw Object.assign(new Error('bad gateway'), { status: 502, token: 'tok_secret' });
                })
            )(input);
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
            kind === 'error' ? { name: value.name, message: value.message, status: value.status } : value;
        const { result, trace } = await recordEffect(flow('in'), { redact });
        assert.ok(!JSON.stringify(trace).includes('tok_secret'), 'what redact removed stays out');
        for (const stored of [trace, JSON.parse(JSON.stringify(trace))]) {
            const { result: replayed } = await replayEffect(flow('in'), stored);
            const error = /** @type {any} */ (errorOf(replayed));
            assert.equal(error instanceof Error, true, 'an Error, as in production');
            assert.equal(error.message, 'bad gateway');
            assert.equal(error.status, 502);
            assert.equal(error.token, undefined);
        }
        assert.ok(/** @type {any} */ (result).error instanceof Error);
    });

    it('should replay an error redact rebuilt without its name as an Error named Error, not undefined', async function () {
        // The name was restored even when redact had left it out, as an own property holding undefined, which hid
        // Error.prototype.name, so a flow branching on error.name read undefined in the replay.
        const flow = (/** @type {any} */ input) =>
            effectPipe(() =>
                Command(function cmdPost() {
                    throw new TypeError('boom');
                })
            )(input);
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
            kind === 'error' ? { message: value.message } : value;
        const { trace } = await recordEffect(flow('in'), { redact });
        for (const stored of [trace, JSON.parse(JSON.stringify(trace))]) {
            const error = /** @type {any} */ (errorOf((await replayEffect(flow('in'), stored)).result));
            assert.ok(error instanceof Error);
            assert.equal(error.name, 'Error');
            assert.ok(!Object.hasOwn(error, 'name'), 'no own name hides the inherited one');
            assert.equal(error.message, 'boom');
        }
    });

    it('should replay an error redact rebuilt the same from memory as from JSON', async function () {
        // Picking fields the error did not have, as `{ status: value.status }` does, left `status: undefined` on the
        // error replayed from memory, which JSON drops, so the two replays and production disagreed.
        const flow = (/** @type {any} */ input) =>
            effectPipe(() =>
                Command(function cmdCall() {
                    throw new Error('down');
                })
            )(input);
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
            kind === 'error' ? { name: value.name, message: value.message, status: value.status } : value;
        const { result, trace } = await recordEffect(flow('in'), { redact });
        const { result: fromMemory } = await replayEffect(flow('in'), trace);
        const { result: fromJson } = await replayEffect(flow('in'), JSON.parse(JSON.stringify(trace)));
        assert.deepEqual(fromMemory, result);
        assert.deepEqual(fromJson, result);
    });

    it('should drop an undefined field on an error as storage does, so memory and storage replay alike', async function () {
        const flow = (/** @type {any} */ input) =>
            effectPipe(() =>
                Command(function cmdCall() {
                    throw Object.assign(new Error('down'), { code: undefined });
                })
            )(input);
        const { trace } = await recordEffect(flow('in'));
        const { result: fromMemory } = await replayEffect(flow('in'), trace);
        const { result: fromJson } = await replayEffect(flow('in'), JSON.parse(JSON.stringify(trace)));
        assert.deepEqual(fromMemory, fromJson);
        assert.ok(!Object.hasOwn(/** @type {any} */ (errorOf(fromMemory)), 'code'));
    });

    it('should leave an error redact replaced with a value that is not an object as that value', async function () {
        const flow = (/** @type {any} */ input) =>
            effectPipe(() =>
                Command(function cmdCharge() {
                    throw new Error('card 4242 declined');
                })
            )(input);
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
            kind === 'error' ? '[redacted]' : value;
        const { trace } = await recordEffect(flow('in'), { redact });
        const { result: replayed } = await replayEffect(flow('in'), JSON.parse(JSON.stringify(trace)));
        assert.equal(errorOf(replayed), '[redacted]');
    });

    it('should leave out a context whose getter throws, and still run the flow', async function () {
        // JSON cannot read the getter, so the copy fails before redact runs, and the whole context is left out.
        const context = {
            tenant: 'acme',
            services: {
                get client() {
                    throw new Error('client not connected');
                }
            }
        };
        const packaged = recorder().toTrace({ context });
        assert.equal(packaged.context, undefined);
        assert.deepEqual(packaged.unrecorded, { context: 'copy' });
        let calls = 0;
        const flow = effectPipe(() =>
            Command(function cmdCharge() {
                calls++;
                return 'ch_1';
            })
        );
        const { result, trace } = await recordEffect(flow('in'), {
            context,
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
                kind === 'context' ? { tenant: value.tenant } : value
        });
        assert.deepEqual(result, Success('ch_1'));
        assert.equal(calls, 1);
        assert.deepEqual(trace.unrecorded, { context: 'copy' }, 'a redact that would drop the client cannot rescue it');
    });

    it('should leave an absent initialInput or context undefined rather than redacting nothing into an object', function () {
        const rec = recorder({ redact: (/** @type {any} */ value) => ({ ...value, added: true }) });
        const trace = rec.toTrace({ flowName: 'bare' });
        assert.equal(trace.initialInput, undefined);
        assert.equal(trace.context, undefined);
    });

    it('should still replay after initialInput is redacted, when no step branches on the redacted field', async function () {
        // Replay feeds recorded results rather than running Commands, so stripping a field only matters
        // if the flow's control flow reads it.
        const flow = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) => (i.email ? Success(i) : Failure('no_email')),
                (/** @type {any} */ i) =>
                    Command(
                        function cmdHash() {
                            return { hash: `hashed_${i.password}` };
                        },
                        (/** @type {any} */ r) => Success(r)
                    )
            )(input);

        const { result, trace } = await recordEffect(flow({ email: 'a@b.c', password: 'hunter2' }), {
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
                kind === 'initialInput' ? { ...value, password: '[redacted]' } : value
        });
        assert.equal(result.type, 'Success');
        assert.equal(/** @type {any} */ (trace.initialInput).password, '[redacted]');

        const { result: replayed } = await replayEffect(flow(trace.initialInput), trace);
        assert.equal(replayed.type, 'Success', 'the redacted input still rebuilds a matching flow');
        assert.deepEqual(valueOf(replayed), valueOf(result), 'and the recorded hash comes back intact');
    });

    it('should record a stack only when asked to', async function () {
        const flow = () =>
            Command(function cmdBoom() {
                return Promise.reject(new Error('boom'));
            });
        const plain = await recordEffect(flow());
        const withStack = await recordEffect(flow(), { stack: true });
        assert.equal(/** @type {any} */ (plain.trace.trace[0].error).stack, undefined, 'off by default');
        assert.match(/** @type {any} */ (withStack.trace.trace[0].error).stack, /Error: boom/);
    });

    it('should cap a runaway trace and report how many steps were dropped', async function () {
        const { flow } = makeFlow();
        const rec = recorder({ maxEntries: 1 });
        await runEffect(flow({ id: 'x' }), {}, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart });
        const trace = rec.toTrace({ initialInput: { id: 'x' } });
        assert.equal(trace.trace.length, 1);
        assert.equal(trace.dropped, 1);
    });

    it('should give each recorder its own independent trace', async function () {
        const { flow } = makeFlow();
        const first = recorder();
        const second = recorder();
        await Promise.all([
            runEffect(flow({ id: 'a' }), {}, { onStep: first.hooks.onStep, onUndoStart: first.hooks.onUndoStart }),
            runEffect(flow({ id: 'b' }), {}, { onStep: second.hooks.onStep, onUndoStart: second.hooks.onUndoStart })
        ]);
        assert.equal(first.entries.length, 2);
        assert.equal(second.entries.length, 2);
        assert.equal(/** @type {any} */ (first.entries[0].result).row, 'a');
        assert.equal(/** @type {any} */ (second.entries[0].result).row, 'b');
    });

    it('should mark a result JSON cannot encode, and cut a loop in one it can', async function () {
        const flow = (/** @type {any} */ input) =>
            effectPipe(
                () =>
                    Command(function cmdFindOrder() {
                        return { id: 9007199254740993n, total: 100 };
                    }),
                (/** @type {any} */ order) =>
                    Command(
                        function cmdLoadGraph() {
                            /** @type {any} */
                            const node = { total: order.total };
                            node.self = node;
                            return node;
                        },
                        (/** @type {any} */ node) => Success(node.total)
                    )
            )(input);
        const { result, trace } = await recordEffect(flow(null));
        assert.deepEqual(result, Success(100), 'recording does not change the run');
        assert.equal(trace.trace[0].unrecorded, 'copy', 'a BigInt cannot be stored');
        assert.deepEqual(trace.trace[1].result, { total: 100 }, 'the loop back is cut');
        const { result: replayed } = await replayEffect(flow(null), trace);
        assert.equal(/** @type {any} */ (errorOf(replayed)).name, 'ReplayError');
    });
});

describe('Recording how a run ended', function () {
    beforeEach(() => configureEffect());

    /** A flow that reads a user and returns what it decided. */
    const flow = (/** @type {any} */ input) =>
        effectPipe((/** @type {any} */ i) =>
            Command(
                function cmdLoadUser() {
                    return { id: i.id, email: 'ada@example.com' };
                },
                (/** @type {any} */ user) => (user.id > 0 ? Success({ user, plan: 'pro' }) : Failure('no_user'))
            )
        )(input);

    it('should keep the last error of a Retry that gave up in the recorded outcome', async function () {
        const giveUp = (/** @type {any} */ input) =>
            Retry(
                Command(function cmdFetch() {
                    return Promise.reject(Object.assign(new Error('HTTP 503'), { status: 503 }));
                }),
                { retries: 1, delay: 0 }
            );

        const { trace } = await recordEffect(giveUp({ id: 1 }));
        const stored = JSON.parse(JSON.stringify(trace));
        assert.equal(stored.outcome.error.lastError.message, 'HTTP 503');
        assert.equal(stored.outcome.error.lastError.status, 503);
        assert.equal((await replayEffect(giveUp(stored.initialInput), stored)).changed, null);
    });

    it('should record the outcome by default, and none under recordOutcome: false, which redact then never meets', async function () {
        assert.deepEqual((await recordEffect(flow({ id: 1 }))).trace.outcome?.type, 'Success');
        /** @type {string[]} */
        const names = [];
        const { trace } = await recordEffect(flow({ id: 1 }), {
            recordOutcome: false,
            redact: (value, name) => (names.push(name), value)
        });
        assert.equal('outcome' in trace, false);
        assert.ok(!names.includes('outcome'));
    });

    it("should record a Success's value through redact as a result named 'outcome'", async function () {
        /** @type {any[]} */
        const seen = [];
        const { result, trace } = await recordEffect(flow({ id: 1 }), {
            redact: (/** @type {any} */ value, name, kind) => {
                if (name !== 'outcome') return value;
                seen.push([kind, value]);
                return { ...value, user: { ...value.user, email: '[redacted]' } };
            }
        });
        assert.deepEqual(seen, [['result', { user: { id: 1, email: 'ada@example.com' }, plan: 'pro' }]]);
        assert.deepEqual(trace.outcome, {
            type: 'Success',
            value: { user: { id: 1, email: '[redacted]' }, plan: 'pro' }
        });
        assert.deepEqual(
            result,
            Success({ user: { id: 1, email: 'ada@example.com' }, plan: 'pro' }),
            'the run is untouched'
        );
    });

    it("should record a Failure's error as an error named 'outcome', and an Error with no stack", async function () {
        const domain = await recordEffect(flow({ id: 0 }));
        assert.deepEqual(domain.trace.outcome, { type: 'Failure', error: 'no_user' });

        const throwing = effectPipe(() =>
            Command(function cmdCharge() {
                throw Object.assign(new Error('declined'), { code: 'card_declined' });
            })
        );
        /** @type {any[]} */
        const named = [];
        const { trace } = await recordEffect(throwing(1), {
            stack: true,
            // A fresh object loses the mark that says it was an Error, and the trace marks it again.
            redact: (/** @type {any} */ value, name, kind) => {
                if (kind === 'error') named.push(name);
                return name === 'outcome' ? { name: value.name, message: value.message } : value;
            }
        });
        assert.deepEqual(named, ['cmdCharge', 'outcome']);
        assert.deepEqual(trace.outcome, {
            type: 'Failure',
            error: { __error: true, name: 'Error', message: 'declined' }
        });
        assert.equal(typeof (/** @type {any} */ (trace.trace[0].error).stack), 'string', 'the step keeps its stack');
    });

    it('should mark an outcome it could not record, and leave it out', async function () {
        const thrown = await recordEffect(flow({ id: 1 }), {
            redact: (value, name) => {
                if (name === 'outcome') throw new Error('redact bug');
                return value;
            }
        });
        assert.equal('outcome' in thrown.trace, false);
        assert.deepEqual(thrown.trace.unrecorded, { outcome: 'redact' });
        const dropped = await recordEffect(flow({ id: 1 }), {
            redact: (value, name) => (name === 'outcome' ? undefined : value)
        });
        assert.deepEqual(dropped.trace.unrecorded, { outcome: 'redact' });
        const big = effectPipe(() =>
            Command(
                function cmdCount() {
                    return 1;
                },
                () => Success(10n)
            )
        );
        const uncopied = await recordEffect(big(1));
        assert.deepEqual(uncopied.trace.unrecorded, { outcome: 'copy' });
        assert.deepEqual(uncopied.result, Success(10n), 'the run keeps its own outcome');
    });

    it("should keep what the input and context could not record beside the outcome's", async function () {
        const { trace } = await recordEffect(flow({ id: 1 }), {
            context: { tenant: 't' },
            redact: (value, name, kind) => {
                if (kind === 'context' || name === 'outcome') throw new Error('no');
                return value;
            }
        });
        assert.deepEqual(trace.unrecorded, { context: 'redact', outcome: 'redact' });
    });

    it("should record the outcome a recorder's toTrace is given", async function () {
        const rec = recorder();
        const result = await runEffect(flow({ id: 1 }), undefined, {
            onStep: rec.hooks.onStep,
            onUndoStart: rec.hooks.onUndoStart
        });
        assert.deepEqual(rec.toTrace({ outcome: result }).outcome, { type: 'Success', value: valueOf(result) });
        assert.equal('outcome' in rec.toTrace(), false);
    });
});

describe('Recorded values are snapshots', function () {
    beforeEach(() => configureEffect());

    it('should record a result holding an object whose own toJSON hides fields that loop back', async function () {
        // JSON reads only what toJSON returns, so the search for an Error must not walk the fields behind it.
        /** @type {any} */
        const connection = { toJSON: () => 'connection to db' };
        connection.pool = { owner: connection };
        const rec = recorder();
        await runEffect(
            Command(() => ({ rows: 2, connection }), { name: 'cmdQuery' }),
            undefined,
            rec.hooks
        );
        assert.deepEqual(rec.entries[0].result, { rows: 2, connection: 'connection to db' });
    });

    it('should not let a later mutation rewrite what an earlier step returned', async function () {
        const shared = { total: 100 };
        const flow = (/** @type {any} */ input) =>
            effectPipe(
                () =>
                    Command(
                        function cmdRead() {
                            return shared;
                        },
                        (/** @type {any} */ r) => Success(r)
                    ),
                (/** @type {any} */ r) =>
                    Command(
                        function cmdApplyDiscount() {
                            r.total = 0;
                            return { applied: true };
                        },
                        (/** @type {any} */ v) => Success(v)
                    )
            )(input);

        const { trace } = await recordEffect(flow({ cartId: 1 }));
        assert.deepEqual(trace.trace[0].result, { total: 100 }, 'the trace holds what production saw');
        assert.equal(shared.total, 0, 'while the live object was still mutated by the flow');
    });

    it('should keep the trace stable when the caller mutates the value afterwards', async function () {
        const row = { id: 1, tags: ['a'] };
        const rec = recorder();
        await runEffect(
            Command(
                function cmdRead() {
                    return row;
                },
                (/** @type {any} */ r) => Success(r)
            ),
            {},
            { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }
        );
        row.tags.push('b');
        row.id = 99;
        assert.deepEqual(rec.entries[0].result, { id: 1, tags: ['a'] }, 'nested values are snapshotted too');
    });

    it('should copy a value as storage holds it', async function () {
        const callback = () => 'not cloneable';
        const logger = new (class Logger {
            write = () => {};
        })();
        const options = Object.assign(Object.create(null), { retries: 1, onRetry: () => {} });
        const row = {
            ok: true,
            tags: ['a'],
            handlers: ['a', callback],
            when: new Date('2026-01-01T00:00:00Z'),
            logger,
            options,
            callback
        };
        const rec = recorder();
        const result = await runEffect(
            Command(
                function cmdWithFunction() {
                    return row;
                },
                (/** @type {any} */ r) => Success(r)
            ),
            {},
            { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }
        );
        assert.equal(result.type, 'Success', 'an uncloneable result must not fail the run');
        row.ok = false;
        row.tags.push('b');
        options.retries = 2;
        assert.deepEqual(rec.entries[0].result, {
            ok: true,
            tags: ['a'],
            handlers: ['a', null],
            when: '2026-01-01T00:00:00.000Z',
            logger: {},
            options: { retries: 1 }
        });
    });

    it('should copy an object it cannot clone, so an in-place redact never reaches the run', async function () {
        // A class with an arrow-function field cannot be cloned, and the copy fell back to the live object. So redact
        // was handed the object the run held, and one that deleted the password in place changed what next received:
        // the run returned undefined where it returned the password without recording, the incident DESIGN.md records
        // as fixed for values that can be cloned. The trace held the live object too, so a later change rewrote it.
        class User {
            email = 'a@b.c';
            password = 'secret';
            save = () => {};
        }
        const user = new User();
        const flow = () =>
            Command(
                function cmdLoadUser() {
                    return user;
                },
                (/** @type {any} */ u) => Success(u.password)
            );
        const { result, trace } = await recordEffect(flow(), {
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
                if (kind === 'result') delete value.password;
                return value;
            }
        });
        assert.deepEqual(result, Success('secret'), 'the run is what it is without recording');
        assert.equal(user.password, 'secret');
        const recorded = /** @type {any} */ (trace.trace[0].result);
        assert.notEqual(recorded, user);
        assert.equal(recorded.password, undefined, 'the trace holds the redacted copy');
        user.email = 'changed@later.io';
        assert.equal(recorded.email, 'a@b.c', 'a later change does not rewrite it');

        // A replay from memory hands the flow a copy as well.
        const { result: replayed } = await replayEffect(
            Command(
                function cmdLoadUser() {
                    return user;
                },
                (/** @type {any} */ u) => {
                    u.email = 'replayed';
                    return Success(u.email);
                }
            ),
            trace
        );
        assert.deepEqual(replayed, Success('replayed'));
        assert.equal(recorded.email, 'a@b.c', 'the replay did not rewrite the trace');
    });

    it('should cut a reference back to an enclosing object, and keep one shared without a loop', async function () {
        // An HTTP client's request and response point at each other. JSON refuses the loop, so the copy cuts it where
        // it returns, as serializeError cuts an error chain, and keeps a value that merely appears twice in full.
        const headers = { accept: 'json' };
        /** @type {any} */
        const request = { method: 'POST', transform: () => {}, headers };
        request.response = { status: 502, request, headers };
        const rec = recorder();
        await runEffect(
            Command(
                function cmdCallGateway() {
                    return request;
                },
                (/** @type {any} */ r) => Success(r.response.status)
            ),
            {},
            { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }
        );
        assert.deepEqual(rec.entries[0].result, {
            method: 'POST',
            headers: { accept: 'json' },
            response: { status: 502, headers: { accept: 'json' } }
        });
    });

    it('should record the same trace with no redact as with one that returns what it is given', async function () {
        // With no redact a value is copied once, and a caller's redact has its return copied again. Both leave the
        // form JSON stores, for a value with a loop and for one without.
        /** @type {any} */
        const order = { id: 7, placedAt: new Date(0), seen: new Map([[1, 2]]), lines: [undefined, 1] };
        order.self = order;
        const flow = (/** @type {any} */ input) =>
            effectPipe(
                () =>
                    Command(function cmdLoadOrder() {
                        return order;
                    }),
                () =>
                    Command(function cmdCharge() {
                        throw Object.assign(new Error('declined'), { order: { id: 7 } });
                    })
            )(input);
        const entriesOf = async (/** @type {any} */ options) => {
            const { trace } = await recordEffect(flow({ cart: 'c1' }), options);
            return {
                ...trace,
                startedAt: undefined,
                trace: trace.trace.map(({ durationMs, startedAt, ...entry }) => entry)
            };
        };
        const plain = await entriesOf({});
        const returned = await entriesOf({ redact: (/** @type {any} */ value) => value });
        assert.deepEqual(plain, returned);
        assert.deepEqual(plain.trace[0].result, {
            id: 7,
            placedAt: '1970-01-01T00:00:00.000Z',
            seen: {},
            lines: [null, 1]
        });
        assert.notEqual(plain.trace[0].result, order, 'the trace holds a copy, not the value the flow got');
        assert.deepEqual(plain.outcome, {
            type: 'Failure',
            error: { __error: true, name: 'Error', message: 'declined', order: { id: 7 } }
        });
    });

    it("should let redact trim an HTTP client's error, whose request and response point at each other", async function () {
        // A plain JSON copy failed on the loop before redact ran, so a redact written to trim the error never could,
        // and the step was left out of the trace.
        const flow = (/** @type {any} */ input) =>
            effectPipe(() =>
                Command(function cmdCharge() {
                    /** @type {any} */
                    const request = { method: 'POST', transform: () => {} };
                    request.response = { status: 502, request };
                    throw Object.assign(new Error('Request failed with status code 502'), {
                        request,
                        response: request.response
                    });
                })
            )(input);
        const redact = (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) =>
            kind === 'error' ? { name: value.name, message: value.message, status: value.response.status } : value;
        const { trace } = await recordEffect(flow('in'), { redact });
        const { result } = await replayEffect(flow('in'), JSON.parse(JSON.stringify(trace)));
        assert.ok(errorOf(result) instanceof Error);
        const error = /** @type {any} */ (errorOf(result));
        assert.equal(error.message, 'Request failed with status code 502');
        assert.equal(error.status, 502);
    });

    it('should not let a replayed flow rewrite an uncloneable recorded result', async function () {
        const flow = () =>
            Command(
                function cmdLoadCart() {
                    return { items: ['a'], total: () => 1 };
                },
                (/** @type {any} */ cart) => {
                    cart.items.push('b');
                    return Success(cart.items.length);
                }
            );
        const { trace } = await recordEffect(flow());
        const first = await replayEffect(flow(), trace);
        const second = await replayEffect(flow(), trace);
        assert.deepEqual(first.result, Success(2));
        assert.deepEqual(second.result, Success(2), 'a second replay sees what production saw');
    });

    it('should hand redact a copy of a result, so an in-place redact cannot change what next receives', async function () {
        // redact was handed the live result before next ran, so `delete value.passwordHash` in a redact removed
        // the hash from the object the login check was about to read, and recording turned a correct password
        // into a failed login.
        const login = (/** @type {any} */ input) =>
            effectPipe((/** @type {any} */ i) =>
                Command(
                    function cmdFetchUser() {
                        return { id: 1, passwordHash: 'h:secret123' };
                    },
                    (/** @type {any} */ user) =>
                        user.passwordHash === `h:${i.password}` ? Success({ id: user.id }) : Failure('Bad credentials.')
                )
            )(input);
        const { result, trace } = await recordEffect(login({ password: 'secret123' }), {
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
                if (kind === 'result') delete value.passwordHash;
                return value;
            }
        });
        assert.deepEqual(result, Success({ id: 1 }), 'the flow saw the hash');
        assert.deepEqual(trace.trace[0].result, { id: 1 }, 'while the trace did not');
    });

    it('should hand redact a copy of a thrown error, so the caller keeps the whole error', async function () {
        const flow = () =>
            Command(function cmdCallGateway() {
                return Promise.reject(
                    Object.assign(new Error('401'), { response: { headers: { authorization: 'Bearer tok' } } })
                );
            });
        const { result, trace } = await recordEffect(flow(), {
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
                if (kind === 'error') delete value.response.headers.authorization;
                return value;
            }
        });
        assert.equal(/** @type {any} */ (result).error.response.headers.authorization, 'Bearer tok');
        assert.deepEqual(/** @type {any} */ (trace.trace[0].error).response.headers, {});
    });

    it('should hand redact a copy of the input and of a context holding a function', async function () {
        // The input is the object the flow's Commands close over, and the context is the one Ask hands them, so
        // an in-place redact of either reached the run itself. A context holding a logger cannot be cloned, and
        // the copy used to fall back to the live object there, so it needs copying around the function.
        /** @type {any[]} */
        const saved = [];
        /** @type {any[]} */
        const tokens = [];
        const log = () => {};
        const register = (/** @type {any} */ input) =>
            effectPipe((/** @type {any} */ i) =>
                Ask((/** @type {any} */ ctx) =>
                    Command(function cmdSaveUser() {
                        tokens.push(ctx.apiToken);
                        saved.push({ ...i });
                        return { id: 2 };
                    })
                )
            )(input);
        const { trace } = await recordEffect(register({ email: 'new@x.io', password: 'secret123' }), {
            context: { apiToken: 'tok_live', log },
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
                if (kind === 'initialInput') delete value.password;
                if (kind === 'context') delete value.apiToken;
                return value;
            }
        });
        assert.deepEqual(saved, [{ email: 'new@x.io', password: 'secret123' }], 'the database got the password');
        assert.deepEqual(tokens, ['tok_live'], 'and the Command got the token');
        assert.deepEqual(trace.initialInput, { email: 'new@x.io' });
        assert.equal(/** @type {any} */ (trace.context).apiToken, undefined);
        assert.equal(
            /** @type {any} */ (trace.context).log,
            undefined,
            'the function is left out, as storage leaves it'
        );
    });

    it('should replay a Date and a Map from memory as storage does', async function () {
        const flow = () =>
            Command(function cmdLoad() {
                return { when: new Date('2026-01-01T00:00:00Z'), seen: new Map([['a', 1]]) };
            });
        const { trace } = await recordEffect(flow());
        const { result: replayed } = await replayEffect(flow(), trace);
        assert.deepEqual(replayed, Success({ when: '2026-01-01T00:00:00.000Z', seen: {} }));
    });

    it('should not let a replayed flow rewrite the trace it replays', async function () {
        const flow = () =>
            Command(
                function cmdFetchCart() {
                    return { items: ['a', 'b'] };
                },
                (/** @type {any} */ cart) => {
                    cart.items.push('c');
                    return Success(cart.items.length);
                }
            );
        const { trace } = await recordEffect(flow());
        assert.deepEqual(trace.trace[0].result, { items: ['a', 'b'] }, 'recording snapshots the result');

        const first = await replayEffect(flow(), trace);
        const second = await replayEffect(flow(), trace);
        assert.deepEqual(first.result, Success(3));
        assert.deepEqual(second.result, Success(3), 'a second replay sees what production saw');
        assert.deepEqual(trace.trace[0].result, { items: ['a', 'b'] }, 'and the trace is unchanged');
    });

    it('should not let a caller rewrite a recorded error through a replayed Failure', async function () {
        const flow = () =>
            Command(function cmdCallGateway() {
                return Promise.reject(Object.assign(new Error('503'), { response: { status: 503 } }));
            });
        const { trace } = await recordEffect(flow());

        const first = await replayEffect(flow(), trace);
        /** @type {any} */ (first.result).error.response.status = 200;
        const second = await replayEffect(flow(), trace);
        assert.equal(/** @type {any} */ (second.result).error.response.status, 503);
    });

    it('should record the input a run was called with, even when a Command changes it', async function () {
        // An ORM save assigns the new id to the object it is handed, as TypeORM and Mongoose do. The input was
        // copied when the trace was packaged after the run, so the trace claimed production received an id,
        // and the unchanged flow replayed down the update branch as a TimeParadox.
        const orm = {
            async save(/** @type {any} */ entity) {
                entity.id ??= 'u_1';
                return entity;
            }
        };
        // Built with effectPipe, which is what records a flow's input.
        const upsert = effectPipe((/** @type {any} */ user) =>
            user.id
                ? Command(function cmdUpdateUser() {
                      return orm.save(user);
                  })
                : Command(
                      function cmdInsertUser() {
                          return orm.save(user);
                      },
                      (/** @type {any} */ saved) => Success(saved.id)
                  )
        );
        const { result, trace } = await recordEffect(upsert({ email: 'a@b.com' }));
        assert.deepEqual(trace.initialInput, { email: 'a@b.com' }, 'the trace holds what production received');
        const { result: replayed } = await replayEffect(upsert(trace.initialInput), trace);
        assert.deepEqual(replayed, result);
    });

    it('should record the context a run was given, even when a Command changes it', async function () {
        // Ask read the context before the sign-in Command wrote to it. A copy taken after the run held what the
        // Command wrote, so the replay took the other branch and reported a Failure with no warning.
        const flow = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) =>
                    Ask((/** @type {any} */ ctx) => (ctx.user ? Failure('already signed in') : Success(i))),
                () =>
                    Ask((/** @type {any} */ ctx) =>
                        Command(function cmdSignIn() {
                            ctx.user = { id: 7 };
                            return ctx.user;
                        })
                    )
            )(input);
        const { result, trace } = await recordEffect(flow({ email: 'a@b.com' }), { context: {} });
        assert.deepEqual(trace.context, {}, 'the trace holds the context Ask saw');
        const replayed = await timeTravel(flow, trace, { log: () => {} });
        assert.deepEqual(replayed, { result, unreached: [], changed: null });
    });
});

describe('Recorded step timings', function () {
    beforeEach(() => configureEffect());

    const slow = (/** @type {number} */ ms) =>
        Command(
            function cmdSlow() {
                return new Promise((r) => setTimeout(() => r('done'), ms));
            },
            (/** @type {any} */ v) => Success(v)
        );

    it('should record how long each Command took', async function () {
        const rec = recorder();
        const started = performance.now();
        await runEffect(slow(15), {}, { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart });
        const wall = performance.now() - started;
        assert.equal(rec.entries.length, 1);
        const { durationMs } = rec.entries[0];
        assert.equal(typeof durationMs, 'number');
        assert.ok(/** @type {number} */ (durationMs) >= 10, `expected at least 10ms, got ${durationMs}`);
        assert.ok(
            /** @type {number} */ (durationMs) <= wall + 1,
            `no longer than the run (${wall}ms), got ${durationMs}`
        );
        assert.equal(
            durationMs,
            Math.round(/** @type {number} */ (durationMs) * 1000) / 1000,
            'rounded to microseconds'
        );
    });

    it('should record a duration for a Command that threw', async function () {
        const rec = recorder();
        const started = performance.now();
        const result = await runEffect(
            Command(
                function cmdBoom() {
                    throw new Error('boom');
                },
                (/** @type {any} */ v) => Success(v)
            ),
            {},
            { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }
        );
        const wall = performance.now() - started;
        assert.equal(result.type, 'Failure');
        assert.ok('error' in rec.entries[0]);
        const { durationMs } = rec.entries[0];
        assert.equal(typeof durationMs, 'number');
        assert.ok(
            /** @type {number} */ (durationMs) <= wall + 1,
            `no longer than the run (${wall}ms), got ${durationMs}`
        );
    });

    it('should keep timings out of the way of replay', async function () {
        const flow = (/** @type {any} */ input) => effectPipe(() => slow(5))(input);
        const { result, trace } = await recordEffect(flow({ id: 1 }));
        assert.equal(typeof trace.trace[0].durationMs, 'number');
        const { result: replayed } = await replayEffect(flow({ id: 1 }), trace);
        assert.equal(replayed.type, 'Success');
        assert.deepEqual(valueOf(replayed), valueOf(result));
    });

    it('should not let an observation failure change the outcome', async function () {
        // What the recorder's two catches are for: a redact that throws marks its value and leaves the run alone.
        let ran = 0;
        const rec = recorder({
            redact: () => {
                throw new Error('redact blew up');
            }
        });
        const result = await runEffect(
            Command(
                function cmdWork() {
                    ran++;
                    return 'ok';
                },
                (/** @type {any} */ v) => Success(v)
            ),
            {},
            { onStep: rec.hooks.onStep, onUndoStart: rec.hooks.onUndoStart }
        );
        assert.equal(result.type, 'Success');
        assert.equal(valueOf(result), 'ok');
        assert.equal(ran, 1);
    });
});

/**
 * Keeps the default `onWarning`'s warning about a run with no `flowName` out of the test output, for a suite whose tests
 * leave their runs unnamed. Every other warning still prints.
 */
const quietUnnamedRuns = () => {
    const warn = console.warn;
    beforeEach(() => {
        console.warn = (/** @type {unknown} */ message, /** @type {unknown[]} */ ...rest) => {
            if (!String(message).includes('the run has no flowName')) warn(message, ...rest);
        };
    });
    afterEach(() => {
        console.warn = warn;
    });
};

describe('pure-effect/flight-recorder', function () {
    beforeEach(() => configureEffect());
    afterEach(() => configureEffect());
    quietUnnamedRuns();

    it('should load through the package exports and record into the core the application imports', async function () {
        // An application imports the core as 'pure-effect', so enableRecording must install into that same instance.
        const main = await importInProject(
            [
                "import { enableRecording } from 'pure-effect/flight-recorder';",
                "import { Command, Success, effectPipe, runEffect } from 'pure-effect';",
                'export const written = [];',
                'export const remove = enableRecording({ keep: () => true, sink: (t) => void written.push(t) });',
                'const flow = effectPipe(() => Command(function cmdOne() { return 1; }, (r) => Success(r)));',
                "export const result = await runEffect(flow(1), undefined, { flowName: 'installed' });"
            ].join('\n')
        );
        main.remove();
        assert.deepEqual(main.result, Success(1));
        assert.equal(main.written.length, 1, 'enableRecording installed into the same configureEffect as pure-effect');
        assert.equal(main.written[0].flowName, 'installed');
    });

    it('should load through require, sharing the core that require gives', async function () {
        const main = await importInProject(
            [
                "import { createRequire } from 'node:module';",
                'const require = createRequire(import.meta.url);',
                "export const core = require('pure-effect');",
                "export const recording = require('pure-effect/flight-recorder');"
            ].join('\n')
        );
        assert.equal(typeof main.recording.enableRecording, 'function');
        assert.equal(main.core.configureEffect, configureEffect, 'one instance of the core');
    });

    it('should type-check in a project with exactOptionalPropertyTypes', function () {
        // It passes `redact` and `stack` on as it got them, possibly undefined, which RecorderOptions refused under
        // that flag, so a TypeScript project failed to compile until the types took it.
        this.timeout(20000);
        assert.deepEqual(jsTypeErrors('flight-recorder.js'), []);
    });

    it('should type its import for nodenext and bundler projects, exporting only its API', function () {
        // Its redact once declared kind as any string, so a redact typed as recorder declares it could not be passed.
        this.timeout(20000);
        const source = [
            "import { recordingHooks, enableRecording, type RecordingOptions } from 'pure-effect/flight-recorder';",
            "type Kind = 'result' | 'error' | 'meta' | 'initialInput' | 'context';",
            "const redact = (value: unknown, name: string, kind: Kind) => (kind === 'initialInput' ? null : value);",
            'const options: RecordingOptions = { redact };',
            'recordingHooks(options);',
            'enableRecording()();',
            '// @ts-expect-error RecordingStore is internal',
            "import type { RecordingStore } from 'pure-effect/flight-recorder';"
        ].join('\n');
        const files = { 'consumer.ts': source };
        assert.deepEqual(consumerFilesTypeErrors(files, { allowJs: false, checkJs: false }), []);
        const bundler = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
        assert.deepEqual(consumerFilesTypeErrors(files, { allowJs: false, checkJs: false, ...bundler }), []);
    });

    const failing = (/** @type {any} */ input) =>
        effectPipe(
            (/** @type {any} */ i) =>
                Command(
                    function cmdRead() {
                        return { row: i.id };
                    },
                    (/** @type {any} */ r) => Success(r)
                ),
            () =>
                Command(
                    function cmdWrite() {
                        throw new Error('write failed');
                    },
                    (/** @type {any} */ r) => Success(r)
                )
        )(input);

    it('should send a trace to the sink when a flow fails', async function () {
        /** @type {any[]} */
        const written = [];
        enableRecording({ sink: async (/** @type {any} */ trace) => void written.push(trace) });
        const result = await runEffect(failing({ id: 1 }), { tenant: 'acme' }, { flowName: 'writer' });
        assert.equal(result.type, 'Failure');
        assert.equal(written.length, 1);
        assert.deepEqual(
            written[0].trace.map((/** @type {any} */ e) => e.command),
            ['cmdRead', 'cmdWrite']
        );
        assert.equal(written[0].flowName, 'writer');
        assert.deepEqual(written[0].context, { tenant: 'acme' }, 'context captured for Ask replay');
        assert.deepEqual(written[0].initialInput, { id: 1 });
    });

    it('should attach the version to each trace, so timeTravel can warn about a trace from another build', async function () {
        // The README told readers to record each run with a version, but the example took none, so a production trace
        // carried no version and timeTravel's check against the current build never fired.
        /** @type {any[]} */
        const written = [];
        enableRecording({ version: 'build-41', sink: (t) => void written.push(t) });
        await runEffect(failing({ id: 1 }), undefined, { flowName: 'writer' });
        assert.equal(written[0].version, 'build-41');
        /** @type {string[]} */
        const lines = [];
        await timeTravel(failing, written[0], { version: 'build-42', log: (line) => void lines.push(line) });
        assert.ok(lines.includes('Warning: trace was recorded at build-41, replaying against build-42.'));
    });

    it('should store the input of a run that fails before its first Command', async function () {
        // A failed validation stops at the flow's root, and it is a run `keep` keeps by default. Its trace needs the
        // input as much as any, or a replay rebuilds the flow from undefined.
        /** @type {any[]} */
        const written = [];
        /** @type {string[]} */
        const warnings = [];
        enableRecording({ sink: (t) => void written.push(t), onWarning: (message) => void warnings.push(message) });
        const register = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) => (i.email.includes('@') ? Success(i) : Failure('Invalid email.')),
                (/** @type {any} */ i) =>
                    Command(function cmdSaveUser() {
                        return i;
                    })
            )(input);
        const result = await runEffect(register({ email: 'bad' }), undefined, { flowName: 'register' });
        assert.deepEqual(result, Failure('Invalid email.'));
        assert.deepEqual(written[0].initialInput, { email: 'bad' });
        assert.deepEqual(warnings, [], 'the flow carries its input, so there is nothing to warn about');
        const { result: replayed } = await replayEffect(register(written[0].initialInput), written[0]);
        assert.deepEqual(replayed, result);
    });

    it('should store the context of a run refused before its first Command, so it replays', async function () {
        // The context was copied at the first Command, so a run a permission check refused, reading the context with
        // Ask before any write as the README advises, kept no context, and its replay stopped asking for one.
        /** @type {any[]} */
        const written = [];
        enableRecording({ sink: (t) => void written.push(t) });
        const provision = (/** @type {any} */ input) =>
            effectPipe(
                (/** @type {any} */ i) =>
                    Ask((/** @type {any} */ ctx) => (ctx.role === 'admin' ? Success(i) : Failure('Forbidden.'))),
                (/** @type {any} */ i) =>
                    Command(function cmdCreateTenant() {
                        return i;
                    })
            )(input);
        const result = await runEffect(provision({ name: 'acme' }), { role: 'intern' }, { flowName: 'provision' });
        assert.deepEqual(result, Failure('Forbidden.'));
        assert.deepEqual(written[0].context, { role: 'intern' });
        const { result: replayed } = await replayEffect(provision(written[0].initialInput), written[0]);
        assert.deepEqual(replayed, result);
    });

    it('should not let an input or a context it cannot copy decide the run, and mark it on the trace', async function () {
        // The wiring copied the context in `onBeforeCommand`, where a throw vetoes the Command, so a context that
        // could not be copied stopped the charge and failed the run, and `onSinkError` never heard of it. The input
        // was copied in `onRun` ahead of the run, where a throw rejected the run before it started. Caught and reported,
        // such a field was then left out with nothing on the trace to say so, and a replay ran with an empty context.
        // The recorder now marks it, as it marks a value redact throws on.
        const uncopyable = (/** @type {object} */ target) =>
            new Proxy(target, {
                ownKeys() {
                    throw new Error('cannot list keys');
                }
            });
        /** @type {unknown[]} */
        const errors = [];
        /** @type {string[]} */
        const warnings = [];
        /** @type {any[]} */
        const written = [];
        enableRecording({
            keep: () => true,
            sink: (/** @type {any} */ t) => void written.push(t),
            onSinkError: (error) => void errors.push(error),
            onWarning: (message) => void warnings.push(message)
        });
        let calls = 0;
        const charge = (/** @type {any} */ input) =>
            effectPipe((/** @type {any} */ i) =>
                Command(function cmdCharge() {
                    calls++;
                    return i.amount;
                })
            )(input);

        const withContext = await runEffect(charge({ amount: 5 }), uncopyable({ tenant: 'acme' }), {
            flowName: 'charge'
        });
        assert.deepEqual(withContext, Success(5));
        assert.equal(calls, 1, 'the Command ran');
        assert.equal(written.length, 1, 'the trace was still kept');
        assert.equal(written[0].context, undefined);
        assert.deepEqual(written[0].unrecorded, { context: 'copy' });

        const withInput = await runEffect(
            charge(uncopyable({ amount: 7 })),
            { tenant: 'acme' },
            { flowName: 'charge' }
        );
        assert.deepEqual(withInput, Success(7));
        assert.equal(calls, 2, 'the run started');
        assert.equal(written.length, 2);
        assert.equal(written[1].initialInput, undefined);
        assert.deepEqual(written[1].unrecorded, { initialInput: 'copy' });
        assert.deepEqual(errors, [], 'nothing failed: the trace says what it lacks');
        assert.equal(warnings.length, 1, 'the flow is warned about once');
        assert.match(warnings[0], /could not be recorded/);
    });

    it('should send the trace of a run whose own code throws, and still reject', async function () {
        // Since a throw in a pure step rejects the run, the wiring awaited the run outside its try block, and a
        // rejection skipped keep and the sink. That is the run most worth replaying: the payment provider renamed
        // a field and the step after the charge crashed, and the recorded charge reproduces it offline.
        /** @type {any[]} */
        const written = [];
        /** @type {any[]} */
        const offered = [];
        enableRecording({
            keep: (/** @type {any} */ result) => (offered.push(result), result.type === 'Failure'),
            sink: (/** @type {any} */ t) => void written.push(t)
        });
        const checkout = (/** @type {any} */ order) =>
            effectPipe(
                () =>
                    Command(function cmdCharge() {
                        return { id: 'ch_1', amount_cents: order.total * 100 };
                    }),
                (/** @type {any} */ charge) => Success(`Charged ${charge.amount.toFixed(2)}`)
            )(order);

        await assert.rejects(runEffect(checkout({ total: 12 })), TypeError, 'the run still rejects with its own error');
        assert.equal(offered.length, 1, 'keep is offered the run that crashed');
        assert.equal(offered[0].type, 'Failure', 'as a Failure');
        assert.ok(offered[0].error instanceof TypeError);
        assert.equal(written.length, 1, 'and the default keep sends it to the sink');
        assert.deepEqual(
            written[0].trace.map((/** @type {any} */ e) => e.command),
            ['cmdCharge']
        );
        configureEffect();
        await assert.rejects(replayEffect(checkout(written[0].initialInput), written[0]), TypeError);
    });

    it('should send the input and context as the run received them', async function () {
        // Both were held by reference and copied only when the trace was packaged, so a Command that wrote to
        // either rewrote what the trace said production received.
        /** @type {any[]} */
        const written = [];
        enableRecording({ keep: () => true, sink: (/** @type {any} */ t) => void written.push(t) });
        const flow = (/** @type {any} */ input) =>
            effectPipe((/** @type {any} */ i) =>
                Ask((/** @type {any} */ ctx) =>
                    Command(function cmdSave() {
                        i.id = 'u_1';
                        ctx.user = { id: 7 };
                        return i.id;
                    })
                )
            )(input);
        await runEffect(flow({ email: 'a@b.com' }), { tenant: 'acme' });
        assert.deepEqual(written[0].initialInput, { email: 'a@b.com' });
        assert.deepEqual(written[0].context, { tenant: 'acme' });
    });

    it('should not let an in-place redact change the run it records', async function () {
        // The wiring redacts the input and the context as the run starts, before any Command reads them, so a redact that deleted fields in place saved a user with no password and called
        // the API with no token, but only while recording was installed.
        /** @type {any[]} */
        const written = [];
        /** @type {any[]} */
        const seen = [];
        enableRecording({
            keep: () => true,
            sink: (/** @type {any} */ t) => void written.push(t),
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
                if (kind === 'initialInput') delete value.password;
                if (kind === 'context') delete value.apiToken;
                return value;
            }
        });
        const register = (/** @type {any} */ input) =>
            effectPipe((/** @type {any} */ i) =>
                Ask((/** @type {any} */ ctx) =>
                    Command(function cmdSaveUser() {
                        seen.push([i.password, ctx.apiToken]);
                        return { id: 2 };
                    })
                )
            )(input);
        const result = await runEffect(register({ email: 'new@x.io', password: 'secret123' }), {
            apiToken: 'tok_live'
        });
        assert.equal(result.type, 'Success');
        assert.deepEqual(seen, [['secret123', 'tok_live']], 'the Command saw what the caller passed');
        assert.deepEqual(written[0].initialInput, { email: 'new@x.io' });
        assert.deepEqual(written[0].context, {});
    });

    it('should leave out an input or context redact throws on, and name both on the trace', async function () {
        // Both are packaged as the run starts, and each one redact throws on is named on the trace.
        /** @type {any[]} */
        const written = [];
        /** @type {[string, string | undefined][]} */
        const warnings = [];
        enableRecording({
            keep: () => true,
            sink: (/** @type {any} */ t) => void written.push(t),
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
                if (kind === 'initialInput' || kind === 'context') throw new Error('redact bug');
                return value;
            },
            onWarning: (message, flowName) => void warnings.push([message, flowName])
        });
        const result = await runEffect(failing({ id: 5 }), { tenant: 'acme' }, { flowName: 'writer' });
        assert.equal(result.type, 'Failure', 'the run keeps its own outcome');
        assert.equal(written[0].initialInput, undefined);
        assert.equal(written[0].context, undefined);
        assert.deepEqual(written[0].unrecorded, { initialInput: 'redact', context: 'redact' });
        assert.equal(warnings.length, 1, 'one warning for the flow');
        assert.match(warnings[0][0], /^Recording 'writer': 2 of the values a kept trace holds could not be recorded/);
        assert.equal(warnings[0][1], 'writer');
    });

    it('should not let a failing sink change the outcome, and report the failure', async function () {
        // The README's sink calls JSON.stringify, which throws on a circular value such as an HTTP client's
        // error. The sink was awaited inside onRun, so that throw replaced the run's own outcome.
        /** @type {any[]} */
        const reported = [];
        const circular = () => {
            throw new TypeError('Converting circular structure to JSON');
        };
        const remove = enableRecording({
            sink: circular,
            onSinkError: (/** @type {any} */ error, /** @type {any} */ run) => void reported.push([error.message, run])
        });
        const result = await runEffect(failing({ id: 1 }), { requestId: 'r1' }, { flowName: 'checkout' });
        assert.equal(/** @type {any} */ (result).error.message, 'write failed', 'the run keeps its own outcome');
        assert.deepEqual(reported, [
            ['Converting circular structure to JSON', { flowName: 'checkout', context: { requestId: 'r1' } }]
        ]);
        remove();

        // Reporting is the caller's code too, so a reporter that throws changes nothing either.
        enableRecording({
            sink: circular,
            onSinkError: () => {
                throw new Error('reporter failed');
            }
        });
        const again = await runEffect(failing({ id: 1 }), undefined, { flowName: 'checkout' });
        assert.equal(/** @type {any} */ (again).error.message, 'write failed');
    });

    it('should report a failing keep or sink to console.error by default', async function () {
        const errorLog = console.error;
        /** @type {any[][]} */
        const logged = [];
        console.error = (/** @type {any[]} */ ...args) => void logged.push(args);
        try {
            enableRecording({
                keep: () => {
                    throw new Error('keep failed');
                }
            });
            const result = await runEffect(failing({ id: 1 }), undefined, { flowName: 'checkout' });
            assert.equal(result.type, 'Failure');
            assert.equal(logged.length, 1);
            assert.match(String(logged[0][0]), /Recording failed for 'checkout'/);
            assert.equal(logged[0][1].message, 'keep failed');
        } finally {
            console.error = errorLog;
        }
    });

    it('should keep only a baseline of successful runs by default: the first of each flow, then one an hour', async function () {
        // A bug that returns wrong data ends every run in a Success, so a default that kept none left nothing to
        // debug it from.
        /** @type {any[]} */
        const written = [];
        const realNow = Date.now;
        let now = 1_000_000;
        Date.now = () => now;
        try {
            enableRecording({ sink: (t, kept) => void written.push([t.flowName, t.initialInput, kept]) });
            const ok = (/** @type {any} */ input) =>
                effectPipe(() =>
                    Command(function cmdOk() {
                        return input;
                    })
                )(input);
            for (const flowName of ['checkout', 'checkout', 'search', 'checkout', 'search'])
                await runEffect(ok(flowName), {}, { flowName });
            const baseline = { kind: 'succeeded', baseline: true };
            assert.deepEqual(written, [
                ['checkout', 'checkout', baseline],
                ['search', 'search', baseline]
            ]);
            now += 3_599_999;
            await runEffect(ok('early'), {}, { flowName: 'checkout' });
            assert.equal(written.length, 2, 'not yet an hour since the last');
            now += 1;
            await runEffect(ok('due'), {}, { flowName: 'checkout' });
            assert.deepEqual(written[2], ['checkout', 'due', baseline]);
        } finally {
            Date.now = realNow;
        }
    });

    it('should keep by default a run that succeeded after a Command threw', async function () {
        // The default kept only runs that ended in a Failure, so a delivery that went to its dead-letter fallback, or
        // a charge that went through on its third attempt, ended in a Success and was never recorded.
        /** @type {any[]} */
        const written = [];
        enableRecording({ sink: async (/** @type {any} */ t) => void written.push(t) });
        let calls = 0;
        const flaky = Retry(
            Command(function cmdCharge() {
                if (++calls < 2) throw new Error('503');
                return 'charged';
            }),
            { retries: 2, delay: 0 }
        );
        const deadLettered = Retry(
            Command(function cmdDeliver() {
                throw new Error('503');
            }),
            {
                retries: 1,
                delay: 0,
                onExhausted: () =>
                    Command(function cmdDeadLetter() {
                        return 'parked';
                    })
            }
        );
        assert.deepEqual(await runEffect(effectPipe(() => flaky)('a')), Success('charged'));
        assert.deepEqual(await runEffect(effectPipe(() => deadLettered)('b')), Success('parked'));
        assert.deepEqual(
            written.map((t) => t.initialInput),
            ['a', 'b']
        );
    });

    it('should count a Command whose result looks like a decision as succeeded, since only a Parallel has one', async function () {
        /** @type {string[]} */
        const kinds = [];
        enableRecording({
            sink: async (/** @type {any} */ t, /** @type {any} */ kept) => void kinds.push(kept.kind),
            sample: { succeeded: 1, baseline: false }
        });
        const lookalike = Command(() => ({ cancelled: false, failed: [0] }), { name: 'cmdLookalike' });
        await runEffect(lookalike, {}, { flowName: 'lookalike' });
        assert.deepEqual(kinds, ['succeeded']);
    });

    it('should run a step untouched when its onStep runs outside a recorded run', async function () {
        // Without its onRun there is no recorder for the run, so the step runs as if nothing were installed.
        const { onStep } = recordingHooks({ keep: () => true });
        const read = Command(() => 'value', { name: 'cmdRead' });
        assert.deepEqual(await runEffect(read, {}, { onStep }), Success('value'));
    });

    it('should count a run whose settled batch stopped as failed, though next carried on', async function () {
        /** @type {string[]} */
        const kinds = [];
        enableRecording({ sink: (_trace, { kind }) => void kinds.push(kind) });
        const refuses = Command(
            () => 1,
            () => Failure('down'),
            { name: 'cmdRefuses' }
        );
        const batch = Parallel([refuses, Success(1)], () => Success('report'), { settled: true, stopIf: () => true });
        assert.deepEqual(await runEffect(batch, {}, { flowName: 'sweep' }), Success('report'));
        assert.deepEqual(kinds, ['failed']);
    });

    it('should count a run whose settled batch collected a Failure as failed, and tell keep so', async function () {
        // A settled Parallel's failures reach next as outcomes, so the run succeeds and no Command threw. Its decision
        // lists the branches that failed, so the flight recorder counts the run as failed.
        /** @type {any[]} */
        const written = [];
        /** @type {any[]} */
        const seen = [];
        const item = (/** @type {boolean} */ ok) =>
            Command(
                function cmdImport() {
                    return ok;
                },
                (/** @type {boolean} */ fine) => (fine ? Success('ok') : Failure('bad row'))
            );
        const batch = (/** @type {boolean[]} */ rows) =>
            effectPipe(
                () => Parallel(rows.map(item), { settled: true }),
                (/** @type {any[]} */ outcomes) =>
                    Success({ failed: outcomes.filter((o) => o.type === 'Failure').length })
            );
        enableRecording({
            sink: async (/** @type {any} */ t, /** @type {any} */ kept) => void written.push([t, kept.kind]),
            sample: { baseline: false }
        });
        await runEffect(batch([true, false])('by-default'), {}, { flowName: 'import' });
        await runEffect(batch([true, true])('all-fine'), {}, { flowName: 'import' });
        assert.deepEqual(
            written.map(([t, kind]) => [t.initialInput, kind]),
            [['by-default', 'failed']],
            'the batch whose item failed is kept, and the one with none is not'
        );
        const decision = written[0][0].trace.find((/** @type {any} */ e) => e.command === 'Parallel');
        assert.deepEqual(decision.result, { cancelled: false, branches: 2, settled: true, failed: [1] });
        configureEffect();
        enableRecording({
            sink: async (/** @type {any} */ t) => void written.push(t),
            keep: (result, run) => (seen.push([run.kind, run.entries.map((e) => e.command)]), false)
        });
        await runEffect(batch([false, true])('to-keep'), {}, { flowName: 'import' });
        await runEffect(batch([true, true])('to-keep'), {}, { flowName: 'import' });
        assert.deepEqual(seen, [
            ['failed', ['cmdImport', 'cmdImport', 'Parallel']],
            ['succeeded', ['cmdImport', 'cmdImport', 'Parallel']]
        ]);
    });

    it('should warn once per flow when it keeps a trace whose flow carried no input', async function () {
        // Only effectPipe puts the input on a flow, so a bare Command's traces hold none and timeTravel would
        // rebuild the flow from undefined. Warning at the first kept trace says so before an incident needs it.
        /** @type {[string, string | undefined][]} */
        const warnings = [];
        enableRecording({
            keep: () => true,
            onWarning: (message, flowName) => void warnings.push([message, flowName])
        });
        const read = () =>
            Command(function cmdRead() {
                return 1;
            });
        await runEffect(read(), undefined, { flowName: 'bare' });
        await runEffect(read(), undefined, { flowName: 'bare' });
        await runEffect(effectPipe(read)({ id: 1 }), undefined, { flowName: 'piped' });
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0][1], 'bare');
        assert.match(
            warnings[0][0],
            /If the flow takes an input, build its outermost flow with effectPipe or effectGen/
        );
    });

    it('should warn once per flow when it keeps a trace maxEntries cut short', async function () {
        // A capped trace lacks steps production ran, so it replays only up to the first of them. The default
        // cap is 500, so a long batch run is cut short without anyone having chosen to.
        /** @type {[string, string | undefined][]} */
        const warnings = [];
        /** @type {any[]} */
        const written = [];
        enableRecording({
            keep: () => true,
            maxEntries: 2,
            sink: (/** @type {any} */ t) => void written.push(t),
            onWarning: (message, flowName) => void warnings.push([message, flowName])
        });
        const read = (/** @type {number} */ n) =>
            Command(function cmdRead() {
                return n;
            });
        const long = effectPipe(
            () => read(1),
            () => read(2),
            () => read(3)
        );
        const short = effectPipe(() => read(1));
        await runEffect(long({ id: 1 }), undefined, { flowName: 'long' });
        await runEffect(long({ id: 2 }), undefined, { flowName: 'long' });
        await runEffect(short({ id: 3 }), undefined, { flowName: 'short' });
        assert.deepEqual(
            written.map((t) => t.dropped),
            [1, 1, 0],
            'every capped trace still reaches the sink'
        );
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0][1], 'long');
        assert.match(warnings[0][0], /dropped 1 entries under maxEntries \(2\)/);
    });

    it('should warn once per flow when it keeps a trace redact left values out of', async function () {
        // A value redact throws on is left out of the trace, which replays only up to it. Nothing else says so until
        // someone replays an incident.
        /** @type {[string, string | undefined][]} */
        const warnings = [];
        enableRecording({
            keep: () => true,
            sink: () => {},
            redact: (/** @type {any} */ value, /** @type {string} */ name, /** @type {string} */ kind) => {
                if (kind === 'context' || name === 'cmdRead') throw new Error('redact bug');
                return value;
            },
            onWarning: (message, flowName) => void warnings.push([message, flowName])
        });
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
        await runEffect(flow({ id: 1 }), undefined, { flowName: 'writer' });
        await runEffect(flow({ id: 2 }), undefined, { flowName: 'writer' });
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0][1], 'writer');
        assert.match(warnings[0][0], /2 of the values a kept trace holds could not be recorded/);
        assert.match(warnings[0][0], /replays only up to the first of them/);
    });

    it('should warn once per flow when it keeps a trace with anonymous steps', async function () {
        // A replay tells steps apart by name, and inline arrow Commands are all 'anonymous', so a refactor that swapped
        // two of them replayed as a Success with each handed the other's recorded result, and nothing flagged it.
        /** @type {[string, string | undefined][]} */
        const warnings = [];
        enableRecording({
            keep: () => true,
            onWarning: (message, flowName) => void warnings.push([message, flowName])
        });
        const inline = effectPipe(
            () => Command(() => 1),
            () => Command(() => 2)
        );
        const named = effectPipe(() =>
            Command(function cmdNamed() {
                return 1;
            })
        );
        await runEffect(inline({ id: 1 }), undefined, { flowName: 'inline' });
        await runEffect(inline({ id: 2 }), undefined, { flowName: 'inline' });
        await runEffect(named({ id: 3 }), undefined, { flowName: 'named' });
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0][1], 'inline');
        assert.match(warnings[0][0], /2 of its steps are named 'anonymous'/);
        assert.match(warnings[0][0], /meta\.name/);
    });

    it('should warn once when it records a run with no flowName, kept or not', async function () {
        // Unnamed runs share one name, so their traces, shares, baseline and perMinute cap are pooled across flows. In
        // a December 2026 DX round an agent found that only by reading its trace filenames.
        /** @type {[string, string | undefined][]} */
        const warnings = [];
        /** @type {any[]} */
        const written = [];
        enableRecording({
            keep: () => false,
            sink: (/** @type {any} */ t) => void written.push(t),
            onWarning: (message, flowName) => void warnings.push([message, flowName])
        });
        const flow = effectPipe(() =>
            Command(function cmdRead() {
                return 1;
            })
        );
        await runEffect(flow({ id: 1 }), undefined, { flowName: 'named' });
        assert.deepEqual(warnings, []);
        await runEffect(flow({ id: 2 }));
        await runEffect(flow({ id: 3 }), undefined, { flowName: '' });
        assert.deepEqual(written, [], 'no trace was kept');
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0][1], '');
        assert.match(
            warnings[0][0],
            /^Recording 'flow': the run has no flowName, so its traces, shares, baseline and perMinute cap are pooled with every other unnamed run\. Name each run in runEffect's call configuration, as in runEffect\(flow, context, \{ flowName: 'placeOrder' \}\)\.$/
        );
    });

    it('should give concurrent runs separate traces', async function () {
        /** @type {any[]} */
        const written = [];
        enableRecording({ sink: async (/** @type {any} */ t) => void written.push(t) });
        const slowFail = (/** @type {any} */ label) => (/** @type {any} */ input) =>
            effectPipe(
                () =>
                    Command(
                        function cmdSlow() {
                            return new Promise((r) => setTimeout(() => r(label), label === 'A' ? 20 : 5));
                        },
                        (/** @type {any} */ v) => Success(v)
                    ),
                () =>
                    Command(
                        function cmdFail() {
                            throw new Error(`${label} failed`);
                        },
                        (/** @type {any} */ v) => Success(v)
                    )
            )(input);
        await Promise.all([
            runEffect(slowFail('A')({ id: 'A' }), undefined, { flowName: 'A' }),
            runEffect(slowFail('B')({ id: 'B' }), undefined, { flowName: 'B' })
        ]);
        assert.equal(written.length, 2);
        for (const trace of written) {
            assert.deepEqual(
                trace.trace.map((/** @type {any} */ e) => e.command),
                ['cmdSlow', 'cmdFail'],
                'each trace holds only its own run'
            );
            assert.equal(trace.trace[0].result, trace.flowName);
        }
    });

    it('should compose with a telemetry hook in one configureEffect call', async function () {
        /** @type {string[]} */
        const spans = [];
        /** @type {any[]} */
        const written = [];
        configureEffect(
            {
                /** @type {import('../index.js').StepRunner} */
                onStep: async (op, step) => (spans.push(step.name), await op())
            },
            recordingHooks({ sink: async (/** @type {any} */ t) => void written.push(t) })
        );
        const result = await runEffect(failing({ id: 3 }), undefined, { flowName: 'both' });
        assert.equal(result.type, 'Failure');
        assert.deepEqual(spans, ['cmdRead', 'cmdWrite'], 'telemetry still saw every step');
        assert.equal(written.length, 1, 'and the trace was still written');
    });

    it('should redact recorded results before they reach the sink', async function () {
        /** @type {any[]} */
        const written = [];
        enableRecording({
            sink: async (/** @type {any} */ t) => void written.push(t),
            redact: (/** @type {any} */ result) => (result && result.row ? { row: '[redacted]' } : result)
        });
        await runEffect(failing({ id: 4 }));
        assert.deepEqual(written[0].trace[0].result, { row: '[redacted]' });
    });

    it('should record paths so a Parallel flow replays from the trace it ships', async function () {
        // A hand-rolled `onStep` wrapper that calls the inner hook without passing `step` on drops the step's
        // `path`, and the trace it ships carries none. Such a trace replays positionally, which cannot
        // tell Parallel branches apart, so the positional resolver refuses it. This is the hazard the
        // hook contract in CLAUDE.md names, and the reference wiring is the first place it has to be right.
        /** @type {any[]} */
        const written = [];
        const calls = { a: 0, b: 0 };
        enableRecording({ sink: async (/** @type {any} */ t) => void written.push(t), keep: () => true });
        const flow = (/** @type {any} */ input) =>
            effectPipe((/** @type {any} */ x) =>
                Parallel([
                    Command(function cmdA() {
                        calls.a++;
                        return x + 1;
                    }),
                    Command(function cmdB() {
                        calls.b++;
                        return x + 2;
                    })
                ])
            )(input);
        const result = await runEffect(flow(1), undefined, { flowName: 'fanout' });
        assert.deepEqual(result, Success([2, 3]));
        assert.equal(written.length, 1);
        assert.deepEqual(
            written[0].trace.map((/** @type {any} */ e) => e.path).sort(),
            ['0p', '0p0/0', '0p1/0'],
            'every entry carries its path, the Parallel decision included'
        );
        configureEffect();
        const replayed = await replayEffect(flow(1), written[0]);
        assert.deepEqual(replayed.result, Success([2, 3]));
        assert.deepEqual(replayed.unreached, []);
        assert.deepEqual(calls, { a: 1, b: 1 }, 'the replay executed nothing');
    });

    it('should store how each run ended unless recordOutcome is false, a run that threw as a Failure', async function () {
        const flow = effectPipe((/** @type {number} */ n) =>
            Command(
                function cmdDouble() {
                    if (n < 0) throw new Error('negative');
                    return n * 2;
                },
                (/** @type {number} */ doubled) => Success({ doubled })
            )
        );
        /** @type {any[]} */
        const stored = [];
        const off = enableRecording({ keep: () => true, sink: (t) => void stored.push(t) });
        await runEffect(flow(2));
        await runEffect(flow(-1));
        off();
        assert.deepEqual(stored[0].outcome, { type: 'Success', value: { doubled: 4 } });
        assert.equal('unrecorded' in stored[0], false, 'nothing went unrecorded');
        assert.equal(stored[1].outcome.type, 'Failure');
        assert.equal(stored[1].outcome.error.message, 'negative');
        assert.equal('stack' in stored[1].outcome.error, false);
        const replay = await replayEffect(flow(stored[0].initialInput), stored[0]);
        assert.equal(replay.changed, null);

        const offAgain = enableRecording({ keep: () => true, recordOutcome: false, sink: (t) => void stored.push(t) });
        await runEffect(flow(2));
        offAgain();
        assert.equal('outcome' in stored[2], false);
    });

    it('should warn once per flow when a kept trace could not record its outcome, and still store the trace', async function () {
        /** @type {string[]} */
        const warnings = [];
        /** @type {any[]} */
        const stored = [];
        const flow = effectPipe((/** @type {number} */ n) =>
            Command(function cmdRead() {
                return n;
            })
        );
        const off = enableRecording({
            keep: () => true,
            redact: (value, name) => (name === 'outcome' ? undefined : value),
            sink: (t) => void stored.push(t),
            onWarning: (message) => void warnings.push(message)
        });
        await runEffect(flow(1), undefined, { flowName: 'reads' });
        await runEffect(flow(2), undefined, { flowName: 'reads' });
        off();
        assert.equal(stored.length, 2);
        assert.deepEqual(stored[0].unrecorded, { outcome: 'redact' });
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /^Recording 'reads': a kept trace holds no outcome/);
    });

    /**
     * Three flows for the sampling tests: one that succeeds, one a step fails, and one whose Command throws.
     * @param {any} input
     */
    const sampledOk = (input) =>
        effectPipe(() =>
            Command(function cmdOk() {
                return input;
            })
        )(input);
    /** @param {any} input */
    const sampledRejected = (input) =>
        effectPipe(() =>
            Command(
                function cmdCheck() {
                    return false;
                },
                () => Failure('rejected')
            )
        )(input);
    /** @param {any} input */
    const sampledBroken = (input) =>
        effectPipe(() =>
            Command(function cmdCall() {
                throw new Error('timeout');
            })
        )(input);

    /**
     * Runs a flow `times` times under one name, with the run's number as its input.
     * @param {(input: any) => any} flow
     * @param {number} times
     * @param {string} flowName
     */
    const runTimes = async (flow, times, flowName) => {
        for (let i = 0; i < times; i++) await runEffect(flow(i), {}, { flowName });
    };

    it('should keep a counted share of each kind of run under sample, starting with the first', async function () {
        /** @type {any[]} */
        const written = [];
        enableRecording({
            sink: (t) => void written.push(t),
            sample: { failed: 0.1, succeeded: 0.25 }
        });
        await runTimes(sampledRejected, 25, 'signup');
        await runTimes(sampledOk, 9, 'signup');
        await runTimes(sampledBroken, 3, 'signup');
        const inputsOf = (/** @type {string} */ command) =>
            written.filter((t) => t.trace[0].command === command).map((t) => t.initialInput);
        assert.deepEqual(inputsOf('cmdCheck'), [0, 10, 20], 'one returned Failure in ten');
        assert.deepEqual(inputsOf('cmdOk'), [0, 4, 8], 'one success in four');
        assert.deepEqual(inputsOf('cmdCall'), [0, 1, 2], 'every run in which a Command threw, by default');
    });

    it('should keep under sample what the flight recorder keeps by default when no key is given', async function () {
        /** @type {any[]} */
        const written = [];
        enableRecording({ sink: (t) => void written.push(t), sample: {} });
        await runTimes(sampledOk, 3, 'signup');
        await runTimes(sampledRejected, 3, 'signup');
        await runTimes(sampledBroken, 3, 'signup');
        assert.deepEqual(
            written.map((t) => t.trace[0].command),
            ['cmdOk', 'cmdCheck', 'cmdCheck', 'cmdCheck', 'cmdCall', 'cmdCall', 'cmdCall'],
            'every failure, and the first success as the baseline'
        );
    });

    it('should count a run as one that threw when a Retry rescued it or its own code threw', async function () {
        /** @type {any[]} */
        const written = [];
        enableRecording({
            sink: (t) => void written.push(t),
            sample: { threw: 1, failed: 0, succeeded: 0, baseline: false }
        });
        let calls = 0;
        const rescued = (/** @type {any} */ input) =>
            effectPipe(() =>
                Retry(
                    Command(function cmdCharge() {
                        if (++calls % 2 === 1) throw new Error('503');
                        return 'charged';
                    }),
                    { retries: 1, delay: 0 }
                )
            )(input);
        const crashes = (/** @type {any} */ input) =>
            effectPipe(() =>
                Command(
                    function cmdFetch() {
                        return {};
                    },
                    (/** @type {any} */ r) => Success(r.items.length)
                )
            )(input);
        assert.deepEqual(await runEffect(rescued('rescued')), Success('charged'));
        await assert.rejects(runEffect(crashes('crashed')), TypeError);
        await runEffect(sampledRejected('rejected'));
        await runEffect(sampledOk('fine'));
        assert.deepEqual(
            written.map((t) => t.initialInput),
            ['rescued', 'crashed']
        );
    });

    it("should let a flow's entry under sample.flows replace only the keys it names", async function () {
        /** @type {any[]} */
        const written = [];
        enableRecording({
            sink: (t) => void written.push(t),
            sample: {
                failed: 0.5,
                succeeded: 0,
                baseline: false,
                // `undefined` keeps the share every flow has, as an option set to undefined keeps its default.
                flows: { checkout: { succeeded: 1, failed: undefined }, search: { failed: 0 } }
            }
        });
        for (const flowName of ['checkout', 'search', 'signup', 'constructor']) {
            await runTimes(sampledRejected, 4, flowName);
            await runTimes(sampledOk, 2, flowName);
        }
        const kept = (/** @type {string} */ flowName, /** @type {string} */ command) =>
            written.filter((t) => t.flowName === flowName && t.trace[0].command === command).length;
        assert.deepEqual([kept('checkout', 'cmdCheck'), kept('checkout', 'cmdOk')], [2, 2]);
        assert.deepEqual([kept('search', 'cmdCheck'), kept('search', 'cmdOk')], [0, 0]);
        assert.deepEqual([kept('signup', 'cmdCheck'), kept('signup', 'cmdOk')], [2, 0]);
        assert.deepEqual(
            [kept('constructor', 'cmdCheck'), kept('constructor', 'cmdOk')],
            [2, 0],
            'a flow named as a property every object has gets the shares every flow has'
        );
    });

    it('should store at most perMinute traces of a flow in a minute, whatever their kind', async function () {
        /** @type {any[]} */
        const written = [];
        const realNow = Date.now;
        let now = 1_000_000;
        Date.now = () => now;
        try {
            enableRecording({
                sink: (t) => void written.push(t),
                sample: { succeeded: 1, perMinute: 3, flows: { search: { perMinute: 1 } } }
            });
            await runTimes(sampledBroken, 2, 'checkout');
            await runTimes(sampledRejected, 2, 'checkout');
            await runTimes(sampledOk, 2, 'checkout');
            await runTimes(sampledBroken, 2, 'search');
            const inputsOf = (/** @type {string} */ flowName) =>
                written.filter((t) => t.flowName === flowName).map((t) => `${t.trace[0].command}:${t.initialInput}`);
            assert.deepEqual(inputsOf('checkout'), ['cmdCall:0', 'cmdCall:1', 'cmdCheck:0'], 'the first three');
            assert.deepEqual(inputsOf('search'), ['cmdCall:0'], 'a flow has its own cap and its own count');
            now += 59_999;
            await runEffect(sampledBroken('late'), {}, { flowName: 'checkout' });
            assert.equal(inputsOf('checkout').length, 3, 'still inside the minute the first trace opened');
            now += 1;
            await runTimes(sampledBroken, 4, 'checkout');
            assert.deepEqual(
                inputsOf('checkout').slice(3),
                ['cmdCall:0', 'cmdCall:1', 'cmdCall:2'],
                'a new minute stores three more'
            );
        } finally {
            Date.now = realNow;
        }
    });

    it('should take baseline in minutes, per flow, with Infinity for the first run only and false for none', async function () {
        /** @type {any[]} */
        const written = [];
        const realNow = Date.now;
        let now = 1_000_000;
        Date.now = () => now;
        try {
            enableRecording({
                sink: (t) => void written.push(t),
                sample: { baseline: 10, flows: { report: { baseline: Infinity }, search: { baseline: false } } }
            });
            const runAll = () =>
                Promise.all(['checkout', 'report', 'search'].map((name) => runTimes(sampledOk, 2, name)));
            await runAll();
            now += 600_000;
            await runAll();
            assert.deepEqual(
                written.map((t) => t.flowName),
                ['checkout', 'report', 'checkout']
            );
        } finally {
            Date.now = realNow;
        }
    });

    it('should count a successful run a share stored as the baseline, and tell the sink why it kept each trace', async function () {
        /** @type {any[]} */
        const kept = [];
        enableRecording({
            sink: (t, why) => void kept.push([t.trace[0].command, t.initialInput, why]),
            sample: { succeeded: 0.5 }
        });
        await runTimes(sampledOk, 3, 'checkout');
        await runTimes(sampledRejected, 1, 'checkout');
        await runTimes(sampledBroken, 1, 'checkout');
        assert.deepEqual(kept, [
            ['cmdOk', 0, { kind: 'succeeded', baseline: false }],
            ['cmdOk', 2, { kind: 'succeeded', baseline: false }],
            ['cmdCheck', 0, { kind: 'failed', baseline: false }],
            ['cmdCall', 0, { kind: 'threw', baseline: false }]
        ]);

        // A keep written by hand decides alone, so it keeps no baseline, and the sink still learns the kind.
        configureEffect();
        /** @type {any[]} */
        const keptByHand = [];
        enableRecording({
            sink: (t, why) => void keptByHand.push([t.trace[0].command, t.initialInput, why]),
            keep: () => true
        });
        await runTimes(sampledOk, 1, 'checkout');
        assert.deepEqual(keptByHand, [['cmdOk', 0, { kind: 'succeeded', baseline: false }]]);
    });

    it('should leave the baseline due when the perMinute cap refused it', async function () {
        /** @type {any[]} */
        const written = [];
        const realNow = Date.now;
        let now = 1_000_000;
        Date.now = () => now;
        try {
            enableRecording({ sink: (t) => void written.push(t), sample: { perMinute: 1 } });
            await runTimes(sampledRejected, 1, 'checkout');
            await runTimes(sampledOk, 1, 'checkout');
            assert.equal(written.length, 1, 'the cap took the failure, so the baseline waits');
            now += 60_000;
            await runTimes(sampledOk, 1, 'checkout');
            assert.equal(written[1].trace[0].command, 'cmdOk', 'the next minute stores it');
        } finally {
            Date.now = realNow;
        }
    });

    it('should refuse an option it does not read or cannot use as the hooks are built', function () {
        // A misspelt redact was ignored, so every trace stored its values unmasked and nothing said so.
        const refused = (/** @type {any} */ options, /** @type {RegExp} */ message) => {
            assert.throws(() => recordingHooks(options), { name: 'TypeError', message });
            assert.throws(() => enableRecording(options), { name: 'TypeError', message });
        };
        refused(
            { redcat: () => '***' },
            /^recordingHooks has no option named 'redcat'; its options are sink, redact, maxEntries, stack, recordOutcome, version, sample, keep, journal, onSinkError, onUndoFailed and onWarning\.$/
        );
        refused(() => {}, /^recordingHooks' options must be an object, got a function\.$/);
        refused([], /^recordingHooks' options must be an object, got an array\.$/);
        for (const name of ['sink', 'redact', 'keep', 'journal', 'onSinkError', 'onUndoFailed', 'onWarning']) {
            refused({ [name]: 'x' }, new RegExp(`^recordingHooks' ${name} must be a function, got "x"\\.$`));
            refused({ [name]: null }, new RegExp(`^recordingHooks' ${name} must be a function, got null\\.$`));
        }
        for (const maxEntries of [0, 1.5, NaN, '500', null]) {
            refused({ maxEntries }, /^recordingHooks' maxEntries must be a positive integer or Infinity, got /);
        }
        for (const name of ['stack', 'recordOutcome']) {
            refused({ [name]: 'no' }, new RegExp(`^recordingHooks' ${name} must be true or false, got "no"\\.$`));
        }
    });

    it('should take null for no options, and undefined for an option left out', function () {
        const names = ['sink', 'redact', 'maxEntries', 'stack', 'recordOutcome', 'version', 'sample', 'keep'];
        const unset = Object.fromEntries(
            [...names, 'journal', 'onSinkError', 'onUndoFailed', 'onWarning'].map((name) => [name, undefined])
        );
        for (const options of /** @type {any[]} */ ([undefined, null, {}, unset, { maxEntries: Infinity }])) {
            assert.doesNotThrow(() => recordingHooks(options));
        }
    });

    it('should refuse a sample it cannot use as the hooks are built, naming the key', function () {
        const refused = (/** @type {any} */ options, /** @type {RegExp} */ message) =>
            assert.throws(() => recordingHooks(options), { name: 'TypeError', message });
        refused({ sample: 0.1 }, /sample must be an object, got the number 0\.1\./);
        refused({ sample: { failed: 10 } }, /sample\.failed must be a number from 0 to 1, got the number 10\./);
        refused({ sample: { succeeded: '0.5' } }, /sample\.succeeded must be a number from 0 to 1, got "0\.5"\./);
        refused({ sample: { threw: NaN } }, /sample\.threw must be a number from 0 to 1/);
        refused({ sample: { perMinute: 0 } }, /sample\.perMinute must be a positive integer, got the number 0\./);
        refused(
            { sample: { success: 1 } },
            /sample has no key named 'success'; its keys are undoFailed, threw, failed, succeeded, perMinute, baseline, flows\./
        );
        refused({ sample: { flows: [] } }, /sample\.flows must be an object, got an array\./);
        refused(
            { sample: { flows: { checkout: 1 } } },
            /sample\.flows\.checkout must be an object, got the number 1\./
        );
        refused(
            { sample: { flows: { checkout: { failed: -1 } } } },
            /sample\.flows\.checkout\.failed must be a number from 0 to 1/
        );
        refused({ sample: { flows: { checkout: { flows: {} } } } }, /sample\.flows\.checkout has no key named 'flows'/);
        refused({ sample: null }, /sample must be an object, got null\./);
        refused({ sample: { flows: null } }, /sample\.flows must be an object, got null\./);
        refused({ sample: { failed: {} } }, /sample\.failed must be a number from 0 to 1, got an object\./);
        refused({ sample: { perMinute: () => 1 } }, /sample\.perMinute must be a positive integer, got a function\./);
        for (const baseline of [0, 1.5, -60, true, '60', NaN]) {
            refused(
                { sample: { baseline } },
                /sample\.baseline must be a whole number of minutes from 1, Infinity or false/
            );
        }
        refused({ sample: { flows: { search: { baseline: null } } } }, /sample\.flows\.search\.baseline must be/);
        for (const baseline of /** @type {(number | false | undefined)[]} */ ([1, 1440, Infinity, false, undefined])) {
            assert.doesNotThrow(() => recordingHooks({ sample: { baseline } }));
        }
        refused({ sample: {}, keep: () => true }, /takes sample or keep, not both/);
        // keep is called with two arguments, so one declaring more, as one written for its older shape does, is refused.
        refused(
            {
                keep: /** @type {any} */ (
                    (/** @type {any} */ result, /** @type {any} */ entries, /** @type {any} */ flowName) => true
                )
            },
            /^recordingHooks' keep declares 3 parameters, and it is called with two: \(result, run\), and run holds its flowName, kind, entries and undoFailed\.$/
        );
        // `undefined` is a key left out, so a sample read from configuration can sit beside no keep.
        assert.doesNotThrow(() => recordingHooks({ sample: undefined, keep: () => true }));
        assert.doesNotThrow(() =>
            recordingHooks({ sample: { failed: undefined, perMinute: undefined }, keep: undefined })
        );
    });

    it("should hand keep the run's name, so a keep written by hand can vary by flow", async function () {
        /** @type {any[]} */
        const written = [];
        /** @type {any[]} */
        const names = [];
        enableRecording({
            sink: (t) => void written.push(t),
            keep: (result, { flowName }) => {
                names.push(flowName);
                return flowName === 'checkout';
            }
        });
        await runEffect(sampledOk('a'), {}, { flowName: 'checkout' });
        await runEffect(sampledOk('b'), {}, { flowName: 'search' });
        await runEffect(sampledOk('c'));
        assert.deepEqual(names, ['checkout', 'search', '']);
        assert.deepEqual(
            written.map((t) => t.initialInput),
            ['a']
        );
    });

    describe('failed undos', function () {
        /** A run that succeeds on its second attempt, after the first attempt's undo of `a` fails. */
        const undoFailsThenSucceeds = () => {
            let tries = 0;
            return Retry(
                Undo(
                    Command(
                        async () => 'a',
                        () =>
                            Command(
                                async () => {
                                    if (tries++ === 0) throw new Error('b');
                                    return 'b';
                                },
                                { name: 'b' }
                            ),
                        { name: 'a' }
                    ),
                    () =>
                        Command(
                            async () => {
                                throw new Error('ua');
                            },
                            { name: 'ua' }
                        )
                ),
                { retries: 2, delay: 0 }
            );
        };
        const quiet = { onUndoFailed: () => {}, onWarning: () => {} };

        it("should keep a run that succeeded after an attempt's undo failed, with the default keep and sample", async function () {
            for (const extra of [{}, { sample: {} }]) {
                /** @type {any[]} */
                const written = [];
                const off = enableRecording({ ...quiet, ...extra, sink: (t) => void written.push(t) });
                const result = await runEffect(undoFailsThenSucceeds(), undefined, { flowName: 'attempt' });
                off();
                assert.equal(result.type, 'Success');
                assert.equal(written.length, 1, `kept with ${JSON.stringify(extra)}`);
                assert.equal(written[0].undoFailed[0].name, 'ua');
            }
        });

        it("should hand keep the run's failed undos as run.undoFailed", async function () {
            /** @type {any[]} */
            const seen = [];
            const off = enableRecording({
                ...quiet,
                keep: (result, { flowName, undoFailed }) => (seen.push([flowName, undoFailed]), false)
            });
            await runEffect(undoFailsThenSucceeds(), undefined, { flowName: 'attempt' });
            await runEffect(
                Command(async () => 1, { name: 'plain' }),
                undefined,
                { flowName: 'plain' }
            );
            off();
            assert.equal(seen[0][0], 'attempt');
            assert.equal(seen[0][1].length, 1);
            assert.equal(seen[0][1][0].name, 'ua');
            assert.equal(seen[0][1][0].error.message, 'ua', 'the live error, not a trace copy');
            assert.deepEqual(seen[1], ['plain', []]);
        });

        it('should let sample.undoFailed: 0 drop such a run, and refuse sample.undoFailed: 2', async function () {
            /** @type {any[]} */
            const written = [];
            const off = enableRecording({
                ...quiet,
                sample: { undoFailed: 0 },
                sink: (t) => void written.push(t)
            });
            await runEffect(undoFailsThenSucceeds());
            off();
            assert.equal(written.length, 0);
            assert.throws(() => recordingHooks({ sample: { undoFailed: 2 } }), {
                name: 'TypeError',
                message: /sample\.undoFailed must be a number from 0 to 1/
            });
        });

        it('should report failed undos to onUndoFailed once per run, kept or not', async function () {
            /** @type {any[]} */
            const reports = [];
            const off = enableRecording({
                keep: () => false,
                onWarning: () => {},
                onUndoFailed: (failures, run) => void reports.push([run, failures])
            });
            await runEffect(undoFailsThenSucceeds(), { requestId: 'r1' }, { flowName: 'attempt' });
            await runEffect(
                Command(async () => 1, { name: 'plain' }),
                undefined,
                { flowName: 'plain' }
            );
            off();
            assert.equal(reports.length, 1, 'a run with no failed undo reports nothing');
            assert.deepEqual(reports[0][0], { flowName: 'attempt', context: { requestId: 'r1' } });
            assert.deepEqual(
                reports[0][1].map((/** @type {any} */ f) => [f.name, f.path, f.error.message]),
                [['ua', '0r0/0u/', 'ua']]
            );
        });

        it("should send a throw from onUndoFailed to onSinkError and leave the run's result alone", async function () {
            /** @type {any[]} */
            const errors = [];
            /** @type {any[]} */
            const written = [];
            const off = enableRecording({
                onWarning: () => {},
                onUndoFailed: () => {
                    throw new Error('report broke');
                },
                onSinkError: (error, run) => void errors.push([run, /** @type {Error} */ (error).message]),
                sink: (t) => void written.push(t)
            });
            const result = await runEffect(undoFailsThenSucceeds(), { requestId: 'r1' }, { flowName: 'attempt' });
            off();
            assert.equal(result.type, 'Success');
            assert.deepEqual(errors, [[{ flowName: 'attempt', context: { requestId: 'r1' } }, 'report broke']]);
            assert.equal(written.length, 1, 'the trace was still stored');
        });

        it("should store the trace's undoFailed through redact", async function () {
            /** @type {any[]} */
            const written = [];
            const off = enableRecording({
                ...quiet,
                redact: (value, name, kind) =>
                    kind === 'error' && name === 'ua' ? { __error: true, message: 'hidden' } : value,
                sink: (t) => void written.push(t)
            });
            await runEffect(undoFailsThenSucceeds());
            off();
            assert.equal(written[0].undoFailed[0].error.message, 'hidden');
        });

        it('should keep a run that succeeded with an undo that failed and nothing thrown, by default', async function () {
            // The settled branch's step returns a Failure, and its undo returns one too, so no entry is `threw`.
            const flow = Parallel(
                [
                    Undo(
                        Command(
                            async () => 'a',
                            () => Failure('a refused'),
                            { name: 'a' }
                        ),
                        () => Failure('cannot undo a')
                    ),
                    Command(async () => 'b', { name: 'b' })
                ],
                { settled: true }
            );
            for (const extra of [{}, { sample: {} }]) {
                /** @type {any[]} */
                const written = [];
                const off = enableRecording({ ...quiet, ...extra, sink: (t) => void written.push(t) });
                const result = await runEffect(flow);
                off();
                assert.equal(result.type, 'Success');
                assert.equal(written.length, 1, `kept with ${JSON.stringify(extra)}`);
                assert.equal(
                    written[0].trace.some((/** @type {any} */ e) => e.threw === true),
                    false
                );
                assert.equal(written[0].undoFailed[0].name, 'undo');
            }
        });

        it('should report failed undos to console.error by default, naming the flow and each path', async function () {
            const errorLog = console.error;
            /** @type {any[][]} */
            const logged = [];
            console.error = (/** @type {any[]} */ ...args) => void logged.push(args);
            try {
                const off = enableRecording({ keep: () => false, onWarning: () => {} });
                await runEffect(undoFailsThenSucceeds(), undefined, { flowName: 'attempt' });
                await runEffect(undoFailsThenSucceeds());
                off();
            } finally {
                console.error = errorLog;
            }
            assert.equal(logged.length, 2);
            assert.equal(logged[0][0], "Undo failed in 'attempt': 0r0/0u/");
            assert.equal(logged[0][1].message, 'ua');
            assert.equal(logged[1][0], "Undo failed in 'flow': 0r0/0u/");
        });

        it('should report by default the copies redact returned, never the live errors', async function () {
            const errorLog = console.error;
            /** @type {any[][]} */
            const logged = [];
            console.error = (/** @type {any[]} */ ...args) => void logged.push(args);
            try {
                const off = enableRecording({
                    keep: () => false,
                    onWarning: () => {},
                    redact: (value, name, kind) => (kind === 'error' && name === 'ua' ? { message: 'hidden' } : value)
                });
                await runEffect(undoFailsThenSucceeds());
                off();
            } finally {
                console.error = errorLog;
            }
            assert.equal(logged.length, 1);
            assert.deepEqual(logged[0].slice(1), [{ __error: true, message: 'hidden' }]);
        });

        it('should report by default a failed undo whose error redact refused, marked unrecorded', async function () {
            const errorLog = console.error;
            /** @type {any[][]} */
            const logged = [];
            console.error = (/** @type {any[]} */ ...args) => void logged.push(args);
            try {
                const off = enableRecording({
                    keep: () => false,
                    onWarning: () => {},
                    redact: (value, name, kind) => {
                        if (kind === 'error' && name === 'ua') throw new Error('redact');
                        return value;
                    }
                });
                await runEffect(undoFailsThenSucceeds());
                off();
            } finally {
                console.error = errorLog;
            }
            assert.equal(logged.length, 1);
            assert.deepEqual(logged[0].slice(1), [{ name: 'ua', path: '0r0/0u/', unrecorded: 'redact' }]);
        });

        it('should leave undoFailed out of a stored trace with none', async function () {
            /** @type {any[]} */
            const written = [];
            const off = enableRecording({ ...quiet, keep: () => true, sink: (t) => void written.push(t) });
            await runEffect(Command(async () => 1, { name: 'plain' }));
            off();
            assert.equal(written.length, 1);
            assert.equal('undoFailed' in written[0], false);
        });

        it('should leave a run alone when its onUndoFailed is called outside a recorded run', async function () {
            // Installed without its onRun, the hook finds no run to keep the failure for.
            const { onUndoFailed } = recordingHooks(quiet);
            configureEffect({ onUndoFailed });
            const flow = effectPipe(
                () =>
                    Undo(
                        Command(async () => 'a', { name: 'a' }),
                        () =>
                            Command(
                                async () => 'ua',
                                () => Failure('ua failed'),
                                { name: 'ua' }
                            )
                    ),
                () =>
                    Command(
                        async () => 'b',
                        () => Failure('b refused'),
                        { name: 'b' }
                    )
            );
            assert.deepEqual(await runEffect(flow(null)), Failure('b refused'));
        });
    });
});

describe('pure-effect/flight-recorder: undo decisions', function () {
    beforeEach(() => configureEffect());
    afterEach(() => configureEffect());
    quietUnnamedRuns();

    it("should keep a run's undo decisions in its trace", async function () {
        /** @type {any[]} */
        const written = [];
        enableRecording({ keep: () => true, sink: (/** @type {any} */ t) => void written.push(t) });
        let io = 0;
        const ok = (/** @type {string} */ name) =>
            Command(
                async () => {
                    io++;
                    return name;
                },
                undefined,
                { name }
            );
        const flow = effectPipe(
            () => Undo(ok('a'), () => ok('ua')),
            () =>
                Command(
                    async () => {
                        io++;
                        return 'b';
                    },
                    () => Failure('b refused'),
                    { name: 'b' }
                )
        );
        const outcome = await runEffect(flow(null));
        assert.deepEqual(
            written[0].trace
                .filter((/** @type {any} */ e) => e.command === 'Undo')
                .map((/** @type {any} */ { startedAt, ...entry }) => entry),
            [{ command: 'Undo', path: '0s0', result: 'started' }]
        );
        io = 0;
        const { result, unreached } = await replayEffect(flow(null), JSON.parse(JSON.stringify(written[0])));
        assert.deepEqual(result, outcome);
        assert.deepEqual(unreached, []);
        assert.equal(io, 0);
    });

    it('should leave a run alone when its onUndoStart is called outside a recorded run', async function () {
        // Installed without its onRun, the listener finds no run to keep the decision for.
        const { onUndoStart } = recordingHooks({ onWarning: () => {} });
        configureEffect({ onUndoStart });
        /** @type {string[]} */
        const ran = [];
        const ok = (/** @type {string} */ name) => Command(async () => (ran.push(name), name), undefined, { name });
        const flow = effectPipe(
            () => Undo(ok('a'), () => ok('ua')),
            () =>
                Command(
                    async () => 'b',
                    () => Failure('b refused'),
                    { name: 'b' }
                )
        );
        assert.deepEqual(await runEffect(flow(null)), Failure('b refused'));
        assert.deepEqual(ran, ['a', 'ua'], 'the undo started as it would with no listener');
    });
});

describe('pure-effect/flight-recorder: journal', function () {
    /** @import { JournalEvent, RecordingOptions } from '../flight-recorder.js' */
    beforeEach(() => configureEffect());
    afterEach(() => configureEffect());

    const cmd = (/** @type {string} */ name, /** @type {() => any} */ fn = () => name) =>
        Command(async () => fn(), undefined, { name });
    const hang = () => new Promise(() => {});
    const boom = () => {
        throw new Error('down');
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    const named = { flowName: 'order' };

    /**
     * Installs a flight recorder that journals to a list of lines, as an application writes them to a file.
     * @param {RecordingOptions} [options]
     */
    const journalled = (options = {}) => {
        /** @type {string[]} */
        const lines = [];
        enableRecording({ journal: (event) => void lines.push(JSON.stringify(event)), ...options });
        const events = () => lines.map((line) => /** @type {JournalEvent} */ (JSON.parse(line)));
        return { lines, events };
    };
    const inFlight = (/** @type {{ inFlight: { command: string, path: string }[] }} */ run) =>
        run.inFlight.map(({ command, path }) => `${command}@${path}`);
    const commands = (/** @type {{ trace: { trace: { command: string }[] } }} */ run) =>
        run.trace.trace.map((entry) => entry.command);

    it('should write each step before it starts and as soon as it ends', async function () {
        /** @type {unknown[]} */
        const reported = [];
        const { events } = journalled({ onSinkError: (error) => void reported.push(error) });
        /** @type {string[]} */
        let seenByCharge = [];
        const flow = effectPipe(
            () => cmd('hold'),
            () => cmd('charge', () => void (seenByCharge = events().map((e) => e.event)))
        );
        await runEffect(flow({ id: 1 }), {}, named);
        assert.deepEqual(seenByCharge, ['run', 'start', 'entry', 'start'], 'hold was written before charge ran');
        assert.deepEqual(
            events().map((e) => e.event),
            ['run', 'start', 'entry', 'start', 'entry', 'end']
        );
        assert.equal(new Set(events().map((e) => e.run)).size, 1);
        for (const { at } of events()) assert.equal(new Date(at).toISOString(), at);
        assert.deepEqual(unfinishedRuns(events()), []);
        assert.deepEqual(reported, [], 'a journal that works reports nothing');
    });

    it('should write the entries the stored trace holds, through redact', async function () {
        /** @type {any[]} */
        const kept = [];
        const { lines, events } = journalled({
            keep: () => true,
            sink: (trace) => void kept.push(trace),
            redact: (value) => (value?.card ? { ...value, card: '***' } : value)
        });
        const flow = effectPipe(
            () => cmd('hold', () => ({ card: 'card-4111' })),
            () => cmd('charge', boom)
        );
        await runEffect(flow({ card: 'card-4111' }), { card: 'card-4111' }, named);
        const entries = events().flatMap((e) => (e.event === 'entry' ? [e.entry] : []));
        assert.equal(entries.length, 2);
        assert.deepEqual(entries, kept[0].trace);
        assert.ok(!lines.join().includes('card-4111'), 'nothing redact masks reaches the journal');
    });

    it('should rebuild a trace that replays up to the step in flight', async function () {
        const { lines, events } = journalled({ version: 'v1' });
        let io = 0;
        const flow = effectPipe(
            () => cmd('hold', () => (io++, 'seat')),
            () =>
                Retry(
                    cmd('rates', () => (io++ === 1 ? boom() : 2)),
                    { delay: 0 }
                ),
            () => cmd('charge', hang)
        );
        void runEffect(flow({ id: 7 }), { tenant: 't' }, named);
        await settle();
        const [run, ...others] = unfinishedRuns(lines);
        assert.deepEqual(others, []);
        assert.deepEqual(unfinishedRuns(events()), [run], 'the events read the same as their lines');
        assert.deepEqual(commands(run), ['hold', 'rates', 'rates']);
        assert.deepEqual(inFlight(run), ['charge@2']);
        assert.equal(run.trace.flowName, 'order');
        assert.equal(run.trace.version, 'v1');
        assert.deepEqual(run.trace.initialInput, { id: 7 });
        assert.deepEqual(run.trace.context, { tenant: 't' });
        assert.ok(run.startedAt <= run.inFlight[0].startedAt);
        assert.equal(new Date(run.startedAt).toISOString(), run.startedAt);

        io = 0;
        const { result, unreached } = await replayEffect(flow(run.trace.initialInput), run.trace);
        const error = /** @type {any} */ (errorOf(result));
        assert.equal(error.name, 'ReplayError');
        assert.equal(error.path, '2', 'the replay stops at the step in flight');
        assert.deepEqual(unreached, []);
        assert.equal(io, 0);
    });

    describe('replaying a run that never ended', function () {
        /** Runs a flow that hangs, and returns what its journal rebuilds, as storage would hand it back. */
        const killed = async (/** @type {any} */ flow, /** @type {RecordingOptions} */ options = {}) => {
            const { lines } = journalled({ onWarning: () => {}, ...options });
            void runEffect(flow('o1'), {}, named);
            await settle();
            configureEffect();
            return /** @type {any} */ (JSON.parse(JSON.stringify(unfinishedRuns(lines)[0])));
        };
        const narrated = async (/** @type {any} */ flow, /** @type {any} */ trace) => {
            /** @type {string[]} */
            const lines = [];
            const replay = await timeTravel(flow, trace, { log: (line) => void lines.push(line) });
            return { ...replay, text: lines.join('\n') };
        };
        const charge = Command(hang, undefined, { name: 'charge', orderId: 'o1' });
        const order = effectPipe(
            () => cmd('hold'),
            () => charge,
            () => cmd('save')
        );

        it('should say the step was in flight, not that a hook may have vetoed it', async function () {
            const { trace, inFlight } = await killed(order);
            assert.deepEqual(trace.inFlight, inFlight, 'the trace says so itself, so it still does once stored alone');
            const { result, unreached } = await replayEffect(order('o1'), trace);
            const error = /** @type {any} */ (errorOf(result));
            assert.equal(error.name, 'ReplayError');
            assert.deepEqual([error.command, error.path], ['charge', '1']);
            assert.match(error.message, /'charge' at path '1' was in flight when the recorded run stopped/);
            assert.match(error.message, /may or may not have taken effect/);
            assert.doesNotMatch(error.message, /onBeforeCommand|onMissing/);
            assert.deepEqual(unreached, []);
        });

        it('should narrate what was in flight, and where the recording stops', async function () {
            const { trace } = await killed(order);
            const { text } = await narrated(order, trace);
            assert.match(text, /^The recorded run never ended\. In flight when it stopped: charge {"orderId":"o1"}$/m);
            assert.match(text, /^└─ charge {"orderId":"o1"} was in flight$/m);
            assert.match(text, /^The replay stopped where the recording does: 'charge' at path '1' was in flight/m);
            assert.doesNotMatch(text, /finished with state|^Error:/m);
        });

        it('should name every Command in flight and not the Parallel around them', async function () {
            const flow = effectPipe(() => Parallel([cmd('a'), cmd('b', hang), cmd('c', hang)]));
            const { trace } = await killed(flow);
            const { text } = await narrated(flow, trace);
            assert.match(text, /^The recorded run never ended\. In flight when it stopped: b, c$/m);
            assert.match(text, /branch 1: b was in flight$/m);
        });

        it('should say a step the run never reached was not started', async function () {
            const { trace } = await killed(order);
            // Killed between two steps: the charge had ended, and the save had not started.
            const between = {
                ...trace,
                inFlight: [],
                trace: [...trace.trace, { command: 'charge', path: '1', result: 1 }]
            };
            const { result, text } = await narrated(order, between);
            assert.match(text, /^The recorded run never ended\. No Command was in flight when it stopped\.$/m);
            const { message } = /** @type {any} */ (errorOf(result));
            assert.match(message, /The recorded run stopped before it started 'save' at path '2'/);
            assert.doesNotMatch(message, /onBeforeCommand|onMissing/);
            assert.match(text, /^The replay stopped where the recording does: /m);
        });

        it('should match a step in flight by its path when several share a name', async function () {
            const send = (/** @type {number} */ to) => Command(hang, undefined, { name: 'send', to });
            const flow = effectPipe(() => Parallel([send(1), send(2)]));
            const { trace } = await killed(flow);
            const { text } = await narrated(flow, trace);
            assert.match(text, /branch 0: send {"to":1} was in flight$/m);
            assert.match(text, /branch 1: send {"to":2} was in flight$/m);

            // The charge had not started, though a Command elsewhere, and one of its own name, had.
            const { trace: other } = await killed(order);
            const elsewhere = ['audit', 'charge'].map((command, i) => ({ command, path: `9p${i}/0` }));
            const { text: before } = await narrated(order, { ...other, inFlight: elsewhere });
            assert.match(before, /where the recording does: The recorded run stopped before it started 'charge'/);
            assert.doesNotMatch(before, /charge was in flight/);
        });

        it('should call a flow that asks for another Command there a TimeParadox', async function () {
            const { trace } = await killed(order);
            const changed = effectPipe(
                () => cmd('hold'),
                () => cmd('pay')
            );
            for (const onMissing of /** @type {const} */ (['throw', 'execute'])) {
                const { result } = await replayEffect(changed('o1'), trace, { onMissing });
                const error = /** @type {any} */ (errorOf(result));
                assert.deepEqual([error.name, error.expected, error.actual], ['TimeParadox', 'charge', 'pay']);
            }
            const { text } = await narrated(changed, trace);
            assert.doesNotMatch(text, /was in flight/);
            assert.match(text, /^Replay finished with state: Failure$/m, 'a changed flow is not the recording ending');
        });

        it('should still blame maxEntries for a step it left out', async function () {
            const { trace } = await killed(order, { maxEntries: 1 });
            const dropped = { ...trace, dropped: 1, inFlight: [] };
            const { result } = await replayEffect(order('o1'), dropped);
            assert.match(/** @type {any} */ (errorOf(result)).message, /dropped 1 entries under maxEntries/);
        });

        it('should say an undo it had not decided was not reached', async function () {
            const flow = effectPipe(
                () => Undo(cmd('hold'), () => cmd('release')),
                () => cmd('check'),
                () => Failure('refused')
            );
            const { trace } = await killed(
                effectPipe(
                    () => Undo(cmd('hold'), () => cmd('release')),
                    () => cmd('check', hang)
                )
            );
            const between = {
                ...trace,
                inFlight: [],
                trace: [...trace.trace, { command: 'check', path: '1', result: 1 }]
            };
            const { result, text } = await narrated(flow, between);
            const { message } = /** @type {any} */ (errorOf(result));
            assert.match(
                message,
                /The recorded run stopped before it decided whether to start the undo at path '0u\/'/
            );
            const capped = await replayEffect(flow('o1'), { ...between, dropped: 1 });
            assert.match(/** @type {any} */ (errorOf(capped.result)).message, /dropped 1 entries under maxEntries/);
            assert.match(text, /^The replay stopped where the recording does: /m);
        });

        it('should replay a run killed while its trace was being stored to the end', async function () {
            const { lines } = journalled({ keep: () => true, sink: () => hang() });
            const flow = effectPipe(() => cmd('hold'));
            void runEffect(flow('o1'), {}, named);
            await settle();
            configureEffect();
            const { result, text } = await narrated(flow, unfinishedRuns(lines)[0].trace);
            assert.deepEqual(result, Success('hold'));
            assert.match(text, /^The recorded run never ended\. No Command was in flight when it stopped\.$/m);
            assert.match(text, /^Replay finished with state: Success$/m);
        });
    });

    it('should name every branch in flight, and the Parallel', async function () {
        const { lines } = journalled();
        const flow = effectPipe((/** @type {number[]} */ list) =>
            Parallel(
                list.map((i) => cmd(`send${i}`, i > 1 ? hang : undefined)),
                (outcomes) => Success(outcomes.length),
                { settled: true }
            )
        );
        void runEffect(flow([0, 1, 2, 3]), {}, named);
        await settle();
        const [run] = unfinishedRuns(lines);
        assert.deepEqual(commands(run).sort(), ['send0', 'send1']);
        assert.deepEqual(inFlight(run), ['Parallel@0p', 'send2@0p2/0', 'send3@0p3/0']);
    });

    it('should close a Parallel that ended', async function () {
        const { lines } = journalled();
        const flow = effectPipe(
            () => Parallel([cmd('a'), cmd('b')]),
            () => cmd('charge', hang)
        );
        void runEffect(flow(1), {}, named);
        await settle();
        assert.deepEqual(inFlight(unfinishedRuns(lines)[0]), ['charge@1']);
    });

    it('should keep the decision to undo and the undos that failed', async function () {
        const { lines } = journalled({
            onUndoFailed: () => {},
            redact: (v) => (v?.message ? { ...v, message: 'x' } : v)
        });
        const flow = effectPipe(
            () => Undo(cmd('hold'), () => cmd('release', hang)),
            () => Undo(cmd('charge'), () => cmd('refund', boom)),
            () => cmd('save', boom)
        );
        void runEffect(flow(1), {}, named);
        await settle();
        const [run] = unfinishedRuns(lines);
        assert.deepEqual(commands(run), ['hold', 'charge', 'save', 'Undo', 'refund', 'Undo']);
        assert.deepEqual(inFlight(run), ['release@0u/0']);
        assert.equal(run.trace.undoFailed?.length, 1);
        assert.equal(run.trace.undoFailed?.[0].name, 'refund');
        assert.equal(/** @type {any} */ (run.trace.undoFailed?.[0].error).message, 'x', 'through redact');
        const { result } = await replayEffect(flow(1), run.trace);
        assert.equal(/** @type {any} */ (errorOf(result)).path, '0u/0');
    });

    it('should count a step past maxEntries as dropped, not in flight', async function () {
        const { lines } = journalled({ maxEntries: 1, onUndoFailed: () => {} });
        const flow = effectPipe(
            () => Undo(cmd('hold'), () => cmd('release', hang)),
            () => cmd('save', boom)
        );
        void runEffect(flow(1), {}, named);
        await settle();
        const [run] = unfinishedRuns(lines);
        assert.deepEqual(commands(run), ['hold']);
        assert.equal(run.trace.dropped, 2, 'the save and the decision to undo');
        assert.deepEqual(inFlight(run), ['release@0u/0']);
    });

    it('should keep concurrent runs apart, and end each whatever it ended in', async function () {
        const { lines, events } = journalled({ onSinkError: () => {} });
        const flow = effectPipe(
            (/** @type {string} */ how) =>
                cmd(`a-${how}`, how === 'throws' ? boom : how === 'hangs' ? hang : undefined),
            (/** @type {string} */ value) => {
                if (value === 'a-rejects') throw new TypeError('bug');
                return Success(value);
            }
        );
        void runEffect(flow('hangs'), {}, named);
        await Promise.allSettled(['ok', 'throws', 'rejects'].map((how) => runEffect(flow(how), {}, named)));
        assert.equal(events().filter((e) => e.event === 'end').length, 3);
        const runs = unfinishedRuns(lines);
        assert.deepEqual(runs.map(inFlight), [['a-hangs@0']]);
        assert.equal(runs[0].trace.initialInput, 'hangs');
    });

    it('should end a run only once its trace has reached the sink', async function () {
        /** @type {(value?: any) => void} */
        let stored = () => {};
        const { events } = journalled({
            keep: () => true,
            sink: () => new Promise((resolve) => void (stored = resolve))
        });
        const run = runEffect(effectPipe(() => cmd('a'))(1), {}, named);
        await settle();
        assert.equal(events().at(-1)?.event, 'entry', 'a process killed here still leaves the run in the journal');
        stored();
        await run;
        assert.equal(events().at(-1)?.event, 'end');
    });

    it('should leave a run alone when the journal throws, and report it once per run', async function () {
        /** @type {any[]} */
        const reported = [];
        enableRecording({
            journal: () => {
                throw new Error('disk full');
            },
            onSinkError: (error, run) => void reported.push([/** @type {Error} */ (error).message, run])
        });
        const flow = effectPipe(
            () => cmd('a'),
            () => cmd('b')
        );
        assert.deepEqual(await runEffect(flow(1), {}, named), Success('b'));
        assert.deepEqual(reported, [['disk full', { flowName: 'order', context: {} }]]);
        await runEffect(flow(1), {}, named);
        assert.equal(reported.length, 2);
    });

    it("should report a run with no flowName as ''", async function () {
        /** @type {any[]} */
        const reported = [];
        enableRecording({
            journal: boom,
            onWarning: () => {},
            onSinkError: (_, run) => void reported.push(run)
        });
        await runEffect(effectPipe(() => cmd('a'))(1), { id: 7 });
        assert.deepEqual(reported, [{ flowName: '', context: { id: 7 } }]);
    });

    it('should warn about a journal that returns a Promise, and report one that rejects', async function () {
        /** @type {string[]} */
        const warnings = [];
        /** @type {any[]} */
        const reported = [];
        enableRecording({
            journal: async () => boom(),
            onWarning: (message) => void warnings.push(message),
            onSinkError: (error) => void reported.push(/** @type {Error} */ (error).message)
        });
        assert.deepEqual(await runEffect(effectPipe(() => cmd('a'))(1), {}, named), Success('a'));
        await settle();
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /journal returned a Promise.*synchronous/);
        assert.deepEqual(reported, ['down'], 'not an unhandled rejection');
    });

    describe("a started step's meta", function () {
        const tagged = (/** @type {any} */ meta) => Command(hang, undefined, meta);
        const started = async (/** @type {any} */ meta, /** @type {RecordingOptions} */ options = {}) => {
            const { lines, events } = journalled(options);
            void runEffect(effectPipe(() => tagged(meta))(1), {}, named);
            await settle();
            const start = events().find((event) => event.event === 'start');
            const [run] = unfinishedRuns(lines);
            return { start: /** @type {any} */ (start), step: run.inFlight[0] };
        };

        it('should say what a step in flight was about, without the name the event already holds', async function () {
            const { start, step } = await started({ name: 'charge', orderId: 'o1' });
            assert.deepEqual([start.command, start.meta], ['charge', { orderId: 'o1' }]);
            assert.deepEqual([step.command, step.meta], ['charge', { orderId: 'o1' }]);
        });

        it("should hand it to redact as a 'meta' named after the Command, and keep a copy", async function () {
            const meta = { name: 'charge', orderId: 'o1', card: '4242' };
            /** @type {any[]} */
            const seen = [];
            const { start } = await started(meta, {
                redact: (value, name, kind) => {
                    if (kind !== 'meta') return value;
                    seen.push([name, { ...value }]);
                    value.card = '***';
                    return value;
                }
            });
            assert.deepEqual(seen, [['charge', { orderId: 'o1', card: '4242' }]]);
            assert.deepEqual(start.meta, { orderId: 'o1', card: '***' });
            assert.equal(meta.card, '4242');
        });

        it('should leave it out where there is nothing to say or it cannot be recorded', async function () {
            const throwing = (/** @type {any} */ value, /** @type {string} */ _, /** @type {string} */ kind) => {
                if (kind === 'meta') throw new Error('redact bug');
                return value;
            };
            const dropping = (/** @type {any} */ value, /** @type {string} */ _, /** @type {string} */ kind) =>
                kind === 'meta' ? undefined : value;
            const spreading = (/** @type {any} */ value, /** @type {string} */ _, /** @type {string} */ kind) =>
                kind === 'meta' ? { ...value } : value;
            for (const [meta, options] of /** @type {[any, RecordingOptions][]} */ ([
                [undefined, {}],
                ['a string', {}],
                [{ name: 'charge' }, {}],
                [{ name: 'charge' }, { redact: spreading }],
                [{ name: 'charge', big: 1n }, {}],
                [{ name: 'charge', orderId: 'o1' }, { redact: throwing }],
                [{ name: 'charge', orderId: 'o1' }, { redact: dropping }]
            ])) {
                configureEffect();
                /** @type {unknown[]} */
                const reported = [];
                const { start, step } = await started(meta, { ...options, onSinkError: (e) => void reported.push(e) });
                assert.ok(start && !('meta' in start) && !('meta' in step));
                assert.deepEqual(reported, []);
            }
        });
    });

    it('should refuse a journal that is not a function', function () {
        assert.throws(
            () => recordingHooks({ journal: /** @type {any} */ ('./journal.log') }),
            /^TypeError: recordingHooks' journal must be a function, got "\.\/journal\.log"\.$/
        );
        assert.doesNotThrow(() => recordingHooks({ journal: undefined }));
    });

    it('should skip a line cut short and lines that are not its own', async function () {
        const { lines } = journalled();
        void runEffect(effectPipe(() => cmd('charge', hang))(1), {}, named);
        await settle();
        const cut = lines[1].slice(0, 20);
        const other = [
            '',
            'null',
            '7',
            '"text"',
            '{"level":"info"}',
            '{"event":"other","run":"r1"}',
            '{"event":"start"}'
        ];
        const [run, ...others] = unfinishedRuns([...other, ...lines, cut]);
        assert.deepEqual(others, []);
        assert.deepEqual(inFlight(run), ['charge@0']);
        assert.throws(() => unfinishedRuns(/** @type {any} */ (lines.join('\n'))), /TypeError: .*split\('\\n'\)/);
    });

    it('should still show a run whose first line is missing, and refuse to rebuild its flow', async function () {
        const { lines } = journalled();
        const flow = effectPipe(
            () => cmd('hold'),
            () => cmd('charge', hang)
        );
        void runEffect(flow(1), {}, named);
        await settle();
        const [run] = unfinishedRuns(lines.slice(1));
        assert.deepEqual(commands(run), ['hold']);
        assert.deepEqual(inFlight(run), ['charge@1']);
        await assert.rejects(timeTravel(flow, run.trace, { log: () => {} }), /holds no initialInput/);
    });

    it('should outlive a process killed in the middle of a step', function () {
        const folder = mkdtempSync(join(tmpdir(), 'journal-'));
        try {
            const file = join(folder, 'runs.ndjson');
            const program = [
                "import { appendFileSync } from 'node:fs';",
                "import { Command, effectPipe, runEffect } from './index.js';",
                "import { enableRecording } from './flight-recorder.js';",
                `const file = ${JSON.stringify(file)};`,
                "enableRecording({ journal: (event) => appendFileSync(file, JSON.stringify(event) + '\\n') });",
                'const cmdHold = async () => ({ seat: 4 });',
                "const cmdCharge = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };",
                'const flow = effectPipe(() => Command(cmdHold), () => Command(cmdCharge));',
                "await runEffect(flow({ id: 1 }), {}, { flowName: 'order' });"
            ].join('\n');
            const { signal } = spawnSync(process.execPath, ['--input-type=module', '-e', program]);
            assert.equal(signal, 'SIGKILL');
            const [run] = unfinishedRuns(readFileSync(file, 'utf8').split('\n'));
            assert.deepEqual(run.trace.trace[0].result, { seat: 4 });
            assert.deepEqual(inFlight(run), ['cmdCharge@1']);
        } finally {
            rmSync(folder, { recursive: true });
        }
    });
});

describe('what a trace says about each step', function () {
    beforeEach(() => configureEffect());
    afterEach(() => configureEffect());

    const read = (/** @type {any} */ meta, /** @type {() => any} */ fn = () => 1) => {
        const cmdReadCache = async () => fn();
        return Command(cmdReadCache, undefined, meta);
    };
    const lookUp = effectPipe(
        (/** @type {string} */ id) => read({ key: `user:${id}` }),
        () => read({ name: 'readPrice', key: 'price' })
    );
    const isoTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

    it('should record when the run, each step and each undo decision started', async function () {
        const pause = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const flow = effectPipe(
            () =>
                Undo(
                    read({ name: 'hold' }, () => pause(20)),
                    () => read({ name: 'release' })
                ),
            () => Parallel([read({ name: 'a' })]),
            () => Failure('refused')
        );
        const before = Date.now();
        const { trace } = await recordEffect(flow(null));
        const after = Date.now();
        const byName = Object.fromEntries(trace.trace.map((e) => [e.command, e.startedAt]));
        assert.deepEqual(Object.keys(byName).sort(), ['Parallel', 'Undo', 'a', 'hold', 'release']);
        for (const at of [trace.startedAt, ...Object.values(byName)]) {
            assert.match(String(at), isoTime);
            assert.ok(Date.parse(String(at)) >= before && Date.parse(String(at)) <= after, `${at} is inside the run`);
        }
        const ms = (/** @type {string} */ name) => Date.parse(String(byName[name]));
        assert.ok(ms('hold') - Date.parse(String(trace.startedAt)) < 15, 'the start of the step, not its end');
        assert.ok(ms('a') - ms('hold') >= 15, 'the second step started after the first ended');
    });

    it("should record a Command's meta without the name the entry already holds", async function () {
        const { trace } = await recordEffect(lookUp('u1'));
        assert.deepEqual(
            trace.trace.map((e) => [e.command, e.meta]),
            [
                ['cmdReadCache', { key: 'user:u1' }],
                ['readPrice', { key: 'price' }]
            ]
        );
    });

    it('should leave meta out where there is nothing to say', async function () {
        const flow = effectPipe(
            () => read(undefined),
            () => read({ name: 'named' }),
            () => read('a string'),
            () => read(null),
            () => Parallel([read({})])
        );
        const { result, trace } = await recordEffect(flow(null));
        assert.equal(result.type, 'Success');
        assert.equal(trace.trace.length, 6);
        for (const entry of trace.trace) assert.ok(!('meta' in entry), `${entry.command} holds a meta`);

        // A redact that spreads its argument would make an empty object of nothing.
        /** @type {string[]} */
        const kinds = [];
        const spread = await recordEffect(flow(null), {
            redact: (value, name, kind) => (kinds.push(kind), kind === 'meta' ? { ...value } : value)
        });
        assert.ok(kinds.length > 0 && !kinds.includes('meta'), 'redact is not asked about a meta that is not there');
        for (const entry of spread.trace.trace) assert.ok(!('meta' in entry));
    });

    it('should record the meta of a Command that threw, or whose result could not be recorded', async function () {
        const down = () => {
            throw new Error('down');
        };
        const threw = await recordEffect(effectPipe(() => read({ key: 'k' }, down))(null));
        assert.deepEqual([threw.trace.trace[0].threw, threw.trace.trace[0].meta], [true, { key: 'k' }]);
        const uncopied = await recordEffect(effectPipe(() => read({ key: 'k' }, () => 1n))(null));
        assert.deepEqual([uncopied.trace.trace[0].unrecorded, uncopied.trace.trace[0].meta], ['copy', { key: 'k' }]);
    });

    it("should hand meta to redact as a 'meta' named after the Command, and keep a copy", async function () {
        const meta = { key: 'k', card: '4242' };
        /** @type {any[]} */
        const seen = [];
        const { trace } = await recordEffect(effectPipe(() => read(meta))(null), {
            redact: (value, name, kind) => {
                if (kind !== 'meta') return value;
                seen.push([name, { ...value }]);
                value.card = '***';
                return value;
            }
        });
        assert.deepEqual(seen, [['cmdReadCache', { key: 'k', card: '4242' }]]);
        assert.deepEqual(trace.trace[0].meta, { key: 'k', card: '***' });
        assert.equal(meta.card, '4242', 'redact edits a copy');
    });

    it('should leave out a meta it cannot record, and still replay', async function () {
        const unreadable = Object.defineProperty({}, 'key', {
            enumerable: true,
            get: () => {
                throw new Error('no');
            }
        });
        const throwing = (/** @type {any} */ value, /** @type {string} */ _, /** @type {string} */ kind) => {
            if (kind === 'meta') throw new Error('redact bug');
            return value;
        };
        const dropping = (/** @type {any} */ value, /** @type {string} */ _, /** @type {string} */ kind) =>
            kind === 'meta' ? undefined : value;
        for (const [meta, options] of /** @type {[any, any][]} */ ([
            [{ big: 1n }, {}],
            [{ toJSON: () => undefined }, {}],
            [unreadable, {}],
            [{ key: 'k' }, { redact: throwing }],
            [{ key: 'k' }, { redact: dropping }]
        ])) {
            let io = 0;
            const flow = effectPipe(() => read(meta, () => ++io));
            const { result, trace } = await recordEffect(flow(null), options);
            assert.deepEqual(result, Success(1));
            assert.ok(!('meta' in trace.trace[0]) && !('unrecorded' in trace.trace[0]));
            const replay = await replayEffect(flow(null), JSON.parse(JSON.stringify(trace)));
            assert.deepEqual([replay.result, replay.unreached, replay.changed, io], [Success(1), [], null, 1]);
        }
    });

    it('should ignore a changed start time and meta in a replay', async function () {
        const { trace } = await recordEffect(lookUp('u1'));
        for (const entry of trace.trace) Object.assign(entry, { startedAt: 'never', meta: { key: 'other' } });
        const { result, changed } = await replayEffect(lookUp('u1'), trace);
        assert.deepEqual([result, changed], [Success(1), null]);
    });

    it("should show each Command's recorded meta in timeTravel", async function () {
        const { trace } = await recordEffect(lookUp('u1'));
        /** @type {string[]} */
        const lines = [];
        const untimed = { ...trace, trace: trace.trace.map(({ durationMs, startedAt, ...entry }) => entry) };
        await timeTravel(lookUp, untimed, { log: (line) => void lines.push(line) });
        assert.ok(lines.includes('├─ cmdReadCache {"key":"user:u1"} returned 1'), lines.join('\n'));
        assert.ok(lines.includes('└─ readPrice {"key":"price"} returned 1'), lines.join('\n'));
    });

    it('should show the meta of the step it narrates when branches finished out of order', async function () {
        const after = (/** @type {number} */ ms) => () => new Promise((resolve) => setTimeout(() => resolve(ms), ms));
        const both = effectPipe(() => Parallel([read({ key: 'slow' }, after(20)), read({ key: 'fast' }, after(1))]));
        const { trace } = await recordEffect(both(null));
        assert.deepEqual(trace.trace[0].meta, { key: 'fast' }, 'the second branch finished first');
        /** @type {string[]} */
        const lines = [];
        const log = (/** @type {string} */ line) => void lines.push(line);
        await timeTravel(both, trace, { log });
        assert.match(lines.join('\n'), /branch 0: cmdReadCache {"key":"slow"} returned in \S+ 20\n/);
        assert.match(lines.join('\n'), /branch 1: cmdReadCache {"key":"fast"} returned in \S+ 1\n/);

        // A trace without paths is matched by position.
        const { trace: ordered } = await recordEffect(lookUp('u1'));
        lines.length = 0;
        await timeTravel(lookUp, { ...ordered, trace: ordered.trace.map(({ path, ...entry }) => entry) }, { log });
        assert.match(lines.join('\n'), /cmdReadCache {"key":"user:u1"} returned/);
        assert.match(lines.join('\n'), /readPrice {"key":"price"} returned/);
    });

    it('should keep start times and meta in what the flight recorder stores and journals', async function () {
        /** @type {any[]} */
        const written = [];
        /** @type {string[]} */
        const lines = [];
        enableRecording({
            keep: () => true,
            sink: (trace) => void written.push(trace),
            journal: (event) => void lines.push(JSON.stringify(event))
        });
        await runEffect(lookUp('u1'), {}, { flowName: 'lookUp' });
        assert.match(written[0].startedAt, isoTime);
        assert.deepEqual(written[0].trace[0].meta, { key: 'user:u1' });
        const [run] = unfinishedRuns(lines.filter((line) => !line.includes('"event":"end"')));
        assert.equal(run.trace.startedAt, written[0].startedAt);
        assert.deepEqual(run.trace.trace, written[0].trace);
    });
});
