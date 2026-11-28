// @ts-check

import { strict as assert } from 'assert';
import {
    Success,
    Failure,
    Command,
    Undo,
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
