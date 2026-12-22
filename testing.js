// @ts-check

import { commandName, replayEffect } from './index.js';

/** @import { Effect, Replay, ReplayOutcome, ReplayStep, Resolver } from "./index.js" */

/**
 * Helpers for testing flows with any test runner: `assertStep` and `assertCommand` walk a flow one step at a time,
 * `answers` builds the Resolver that runs a whole flow under `replayEffect` with no I/O, `everyRun` checks a rule
 * over every way a flow can go, and `assertReproduced` checks that a replay of a recorded run did what the run did.
 */

/**
 * An answer in an `answers` table: an outcome given every time the Command is asked, a list of outcomes given in
 * turn, or a function that gets the step and returns an outcome, or `undefined` for one it has no answer for.
 * @typedef {ReplayOutcome | ReplayOutcome[] | ((step: ReplayStep) => ReplayOutcome | undefined)} Answer
 */

/**
 * The Resolver `answers` returns, which also reports the answers a replay never asked for, and lists every Command
 * it was asked about, in order, undo steps included. Inside a Parallel that order is the order steps finished in, so
 * check membership or paths there. `names` gives just the names of `asked`, in its order.
 * @typedef {Resolver & { unused: () => string[], asked: () => { name: string, path: string }[], names: () => string[] }} AnswerResolver
 */

/**
 * Whether a value is exactly one outcome, `{ result }` or `{ error }`. An object holding both, or anything else,
 * is a mistake in the table rather than an answer.
 * @param {unknown} value
 * @returns {boolean}
 */
const isOutcome = (value) =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    ('result' in value || 'error' in value);

/**
 * Describes a step, or whatever was found in its place, for an assertion message. A Failure shows its error,
 * since why a flow stopped is usually the answer to a failing walk.
 * @param {any} step
 * @returns {string}
 */
const describeStep = (step) => {
    if (step?.type === 'Failure') {
        const { error } = step;
        return `Failure(${error instanceof Error ? `${error.name}: ${error.message}` : JSON.stringify(error)})`;
    }
    if (step?.type === 'Command') return `Command '${commandName(step)}'`;
    if (typeof step?.type === 'string') return step.type;
    return String(step);
};

/**
 * An error shaped like `node:assert`'s, built without importing it, so the helpers run anywhere and every test
 * runner shows `expected` and `actual`.
 * @param {string} message
 * @param {unknown} actual
 * @param {unknown} expected
 * @returns {Error}
 */
const assertionError = (message, actual, expected) =>
    Object.assign(new Error(message), { name: 'AssertionError', actual, expected, operator: 'strictEqual' });

/**
 * Whether a Failure's error is a replay that stopped, rather than the flow's own: `assertReproduced` reads the same
 * two names.
 * @param {any} error
 * @returns {boolean}
 */
const isStoppedReplay = (error) => error?.name === 'ReplayError' || error?.name === 'TimeParadox';

/**
 * Checks that a step is of the given type and returns it, typed as that kind of step. Otherwise throws an
 * `AssertionError` naming what it found. A Failure that holds a replay that stopped, a `ReplayError` or a
 * `TimeParadox`, is not the flow's own, so asking for a `Failure` throws for it too.
 * @template {{ type: string }} S
 * @template {S['type']} K
 * @param {S | undefined} step
 * @param {K} type
 * @returns {Extract<S, { type: K }>}
 */
export function assertStep(step, type) {
    if (step?.type !== type) {
        throw assertionError(`Expected a ${type}, got ${describeStep(step)}.`, describeStep(step), type);
    }
    // Of the steps a type can match, only a Failure has an error.
    if (isStoppedReplay(/** @type {any} */ (step).error)) {
        throw assertionError(
            `Expected the flow's own Failure, but the replay stopped first: ${describeStep(step).slice('Failure('.length, -1)}`,
            describeStep(step),
            type
        );
    }
    return /** @type {Extract<S, { type: K }>} */ (step);
}

/**
 * Checks that a step is the Command with the given name and returns it, typed as a Command. Otherwise throws an
 * `AssertionError` naming what it found.
 * @template {{ type: string }} S
 * @param {S | undefined} step
 * @param {string} name
 * @returns {Extract<S, { type: 'Command' }>}
 */
export function assertCommand(step, name) {
    // Only a Command is described as one, so comparing descriptions checks the type and the name at once.
    const expected = `Command '${name}'`;
    const actual = describeStep(step);
    if (actual !== expected) throw assertionError(`Expected ${expected}, got ${actual}.`, actual, expected);
    return /** @type {Extract<S, { type: 'Command' }>} */ (step);
}

/**
 * Shows a value in an assertion message, on one line.
 * @param {unknown} value
 * @returns {string}
 */
const shown = (value) => {
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
};

/**
 * Checks that a replay of a trace reproduced the recorded run, and returns its result: it stopped at no
 * `TimeParadox` or `ReplayError`, asked for every recorded step, and ended as the trace recorded. A trace recorded
 * without `recordOutcome` fails it, since nothing says how the run ended. Otherwise throws an `AssertionError`
 * naming the first thing that differs.
 * @template T, E
 * @param {Replay<T, E>} replay - What `replayEffect` or `timeTravel` returned for a trace
 * @returns {Replay<T, E>['result']}
 */
export function assertReproduced(replay) {
    const { result, unreached, changed } = replay ?? {};
    if (!Array.isArray(unreached)) {
        throw new TypeError(
            `assertReproduced takes what replayEffect returns for a trace, got ${shown(replay)}. A replay from a ` +
                'Resolver has nothing recorded to compare with.'
        );
    }
    const fault = result?.type === 'Failure' && result.error instanceof Error ? result.error : undefined;
    if (fault?.name === 'TimeParadox' || fault?.name === 'ReplayError') {
        const message = `Expected the replay to reproduce the run, but it stopped: ${fault.name}: ${fault.message}`;
        throw assertionError(message, fault.name, 'no replay fault');
    }
    if (unreached.length > 0) {
        const names = unreached.map((entry) => entry.command).join(', ');
        const message = `Expected the replay to reproduce the run, but it never asked for recorded steps: ${names}.`;
        throw assertionError(message, names, 'none');
    }
    if (changed === undefined) {
        throw assertionError(
            'Expected the replay to reproduce the run, but the trace holds no outcome to compare with: it was ' +
                'recorded with recordOutcome: false, or its outcome could not be recorded.',
            undefined,
            'a recorded outcome'
        );
    }
    if (changed !== null) {
        const { path, recorded, replayed } = changed;
        const message =
            `Expected the replay to end as the run did, but it differs at ${path}: recorded ${shown(recorded)}, ` +
            `replayed ${shown(replayed)}.`;
        throw assertionError(message, replayed, recorded);
    }
    return /** @type {Replay<T, E>['result']} */ (result);
}

/**
 * Builds a Resolver for `replayEffect` from a table keyed by Command name. A Command the table does not name gets
 * `undefined`, which ends the replay with a `ReplayError`. A Parallel asks about its decision under the name
 * 'Parallel', which a table leaves out, so its branches run as written. A boundary asks whether it starts an undo under
 * the name 'Undo', and a table that does not name it decides as a live run would: it starts the undo, except in a
 * branch already cancelled, which refuses it and leaves it to the boundary around it. The table is copied, so a list used
 * up in one test is whole in the next, and an entry of any other shape throws a `TypeError` here rather than
 * surfacing later as a confusing replay.
 * @param {Readonly<Record<string, Answer>>} table
 * @returns {AnswerResolver}
 */
export function answers(table) {
    if (table === null || typeof table !== 'object' || Array.isArray(table)) {
        throw new TypeError(`answers takes an object keyed by Command name, got ${describeStep(table)}.`);
    }
    /** @type {Map<string, Answer>} */
    const entries = new Map();
    for (const [name, entry] of Object.entries(table)) {
        const valid =
            typeof entry === 'function' ||
            isOutcome(entry) ||
            (Array.isArray(entry) && entry.length > 0 && entry.every(isOutcome));
        if (!valid) {
            throw new TypeError(
                `answers: '${name}' must be { result }, { error }, a non-empty list of them, or a function; got ` +
                    `${JSON.stringify(entry)}. Wrap a plain value as { result: value }.`
            );
        }
        entries.set(name, Array.isArray(entry) ? [...entry] : entry);
    }
    /** The names a replay asked for, so `unused` can report the rest. */
    const askedNames = new Set();
    /** Every Command step a replay asked about, answered or not, for `asked`. @type {{ name: string, path: string }[]} */
    const steps = [];
    /** @type {Resolver} */
    const resolve = (step) => {
        if (step.type === 'UndoStart' && !entries.has('Undo')) return { result: step.live };
        askedNames.add(step.name);
        if (step.type === 'Command') steps.push({ name: step.name, path: String(step.path) });
        const entry = entries.get(step.name);
        if (typeof entry === 'function') return entry(step);
        if (Array.isArray(entry)) return entry.shift();
        return entry;
    };
    /** Each answer the replay never asked for: an entry never reached, or a list not used up. */
    const unused = () =>
        [...entries].flatMap(([name, entry]) => {
            if (!askedNames.has(name)) return [`${name}: never asked for`];
            if (!Array.isArray(entry) || entry.length === 0) return [];
            return [`${name}: ${entry.length} of ${/** @type {unknown[]} */ (table[name]).length} answers left`];
        });
    /** A fresh copy each time, so a test that changes what it got leaves the next call whole. */
    const asked = () => steps.map((step) => ({ ...step }));
    const names = () => steps.map((step) => step.name);
    return Object.assign(resolve, { unused, asked, names });
}

/**
 * One run `everyRun` made: how it ended, and every Command it asked for with the outcome each was given, in order,
 * undo steps included. Inside a Parallel that order is the order steps finished in.
 * @template T, E
 * @typedef {{ result: Replay<T, E>['result'], asked: { name: string, path: string, outcome: ReplayOutcome }[] }} EveryRun
 */

/**
 * A context checked against the one the flow reads, and never inferred from, as `index.d.ts` declares its own.
 * @template T
 * @typedef {[T][T extends any ? 0 : never]} CheckedContext
 */

/**
 * What `everyRun` takes: each Command's outcomes, and the rule every run must keep.
 * @template T, E, Ctx
 * @typedef {Object} EveryRunOptions
 * @property {Readonly<Record<string, readonly ReplayOutcome[]>>} outcomes - Each Command's possible outcomes, by name.
 *           A list means any of these, where a list given to `answers` means these in turn.
 * @property {(run: EveryRun<T, E>) => void | Promise<void>} check - Throws when a run breaks the rule.
 * @property {Ctx | undefined} [context] - Context for `Ask`.
 * @property {number | undefined} [maxRuns] - Fails a flow that has more runs than this. 10000 by default.
 */

/**
 * An error by its name and message, or whatever else was thrown.
 * @param {unknown} error
 * @returns {string}
 */
const named = (error) => (error instanceof Error ? `${error.name}: ${error.message}` : shown(error));

/** The longest result a run's description shows whole. */
const SHOWN_LENGTH = 60;

/**
 * The options as `everyRun` uses them, or a `TypeError` naming the one that is wrong.
 * @param {any} options
 * @returns {{ entries: Map<string, ReplayOutcome[]>, check: (run: EveryRun<any, any>) => unknown, context: any, maxRuns: number }}
 */
const everyRunOptions = (options) => {
    /** @param {string} message */
    const refuse = (message) => new TypeError(`everyRun: ${message}`);
    if (options === null || typeof options !== 'object') {
        throw new TypeError(`everyRun takes a flow and its options, { outcomes, check }, got ${shown(options)}.`);
    }
    const { outcomes, check, context, maxRuns = 10000, ...others } = options;
    for (const key of Object.keys(others)) {
        throw refuse(`it does not take '${key}'. Its options are outcomes, check, context and maxRuns.`);
    }
    if (outcomes === null || typeof outcomes !== 'object' || Array.isArray(outcomes)) {
        throw refuse(`outcomes must be an object keyed by Command name, got ${shown(outcomes)}.`);
    }
    /** @type {Map<string, ReplayOutcome[]>} */
    const entries = new Map();
    for (const [name, list] of Object.entries(outcomes)) {
        if (!Array.isArray(list) || list.length === 0 || !list.every(isOutcome)) {
            throw refuse(`'${name}' must be a non-empty list of { result } and { error }, got ${shown(list)}.`);
        }
        entries.set(name, [...list]);
    }
    if (typeof check !== 'function') throw refuse(`check must be a function, got ${shown(check)}.`);
    if (!Number.isInteger(maxRuns) || maxRuns < 1) {
        throw refuse(`maxRuns must be a whole number of at least 1, got ${shown(maxRuns)}.`);
    }
    return { entries, check, context, maxRuns };
};

/**
 * Replays a flow once for every combination of the outcomes its Commands can have, with no I/O, and calls `check`
 * with each run. Runs come in order of how many outcomes differ from the first one listed, so the first to break the
 * rule is a simple one. Throws an `AssertionError` naming the steps of a run whose check threw, that rejected, or that
 * needed an answer or a context it was not given; for a flow with more than `maxRuns` runs; and for a Command in
 * `outcomes` no run asked for. It tries the outcomes listed, not the orders a Parallel's branches can finish in.
 * @template T, E, Ctx
 * @param {Effect<T, E, Ctx>} effect
 * @param {EveryRunOptions<T, E, CheckedContext<Ctx>> & (unknown extends Ctx ? {} : { context: CheckedContext<Ctx> })} options
 * @returns {Promise<{ runs: number }>} How many runs were checked
 */
export async function everyRun(effect, options) {
    const { entries, check, context, maxRuns } = everyRunOptions(options);
    /** @typedef {EveryRun<T, E>['asked']} Asked */
    /**
     * The runs to make. Each gives its first Commands the outcomes at `picks`, and every later one its first outcome.
     * `before` is what the run it branched from asked for, which this one must ask for too.
     * @type {{ picks: number[], before: Asked }[]}
     */
    const queue = [{ picks: [], before: [] }];
    /** @type {Set<string>} */
    const askedNames = new Set();

    for (let run = 0; run < queue.length; run++) {
        const { picks, before } = queue[run];
        /** @type {Asked} */
        const asked = [];
        /** @type {number[]} */
        const picked = [];
        /** A fault of the test rather than the flow, thrown as it is. @type {Error | undefined} */
        let fault;

        /** @type {Resolver} */
        const resolve = (step) => {
            if (step.type === 'UndoStart') return { result: step.live };
            if (step.type !== 'Command') return undefined;
            const { name } = step;
            const path = String(step.path);
            const at = asked.length;
            const earlier = at < picks.length ? before[at] : undefined;
            if (earlier && (earlier.name !== name || earlier.path !== path)) {
                fault = assertionError(
                    `everyRun: given the same answers, the flow asked for ${earlier.name} at path '${earlier.path}' in ` +
                        `one run and ${name} at path '${path}' in another. Have it decide only from its input, its ` +
                        'context and its answers, not from a clock, a random value or a variable it changes.',
                    `${name} at ${path}`,
                    `${earlier.name} at ${earlier.path}`
                );
                throw fault;
            }
            const list = entries.get(name);
            if (!list) return undefined;
            askedNames.add(name);
            if (at >= picks.length) {
                for (let other = 1; other < list.length; other++) {
                    queue.push({ picks: [...picked, other], before: asked });
                }
                // Checked here, not once the run ends, since a loop its first outcome never ends would not end it.
                if (queue.length > maxRuns) {
                    fault = assertionError(
                        `everyRun: the flow has more than ${maxRuns} runs. List fewer outcomes, test a smaller part of ` +
                            'it, or give a loop or a Parallel fewer items; or raise maxRuns.',
                        queue.length,
                        maxRuns
                    );
                    throw fault;
                }
            }
            const pick = picks[at] ?? 0;
            picked.push(pick);
            asked.push({ name, path, outcome: list[pick] });
            return list[pick];
        };

        /** The run's steps, saying what each did where that is not the only thing it could do. */
        const steps = () => {
            const described = asked.map(({ name, outcome }) => {
                if ('error' in outcome) return `${name} threw ${named(outcome.error)}`;
                if (entries.get(name)?.length === 1) return name;
                const result = shown(outcome.result);
                const short = result.length > SHOWN_LENGTH ? `${result.slice(0, SHOWN_LENGTH)}...` : result;
                return `${name} returned ${short}`;
            });
            return `In run ${run + 1}: ${described.join(' > ') || 'no Command was asked for'}.`;
        };
        /**
         * The failure of this run, holding what was thrown as its cause.
         * @param {string} message
         * @param {any} cause
         */
        const failed = (message, cause) =>
            Object.assign(assertionError(message, cause?.actual, cause?.expected), { cause });

        let result;
        try {
            ({ result } = await replayEffect(/** @type {Effect<T, E, any>} */ (effect), resolve, { context }));
        } catch (error) {
            throw fault ?? failed(`A run rejected: ${named(error)}\n${steps()}`, error);
        }
        const { error } = /** @type {any} */ (result);
        if (isStoppedReplay(error)) throw failed(`A run stopped: ${named(error)}\n${steps()}`, error);

        let returned;
        try {
            returned = await check({ result, asked: asked.map((step) => ({ ...step })) });
        } catch (error) {
            const message = error instanceof Error ? error.message : shown(error);
            throw failed(`${message}\n${steps()} It ended in ${describeStep(result)}.`, error);
        }
        if (typeof returned === 'boolean') {
            throw new TypeError(
                `everyRun: check returned ${returned}, which is ignored. Have it throw when the rule is broken, as ` +
                    'assert.ok(...) does.'
            );
        }
    }

    const unasked = [...entries.keys()].filter((name) => !askedNames.has(name));
    if (unasked.length > 0) {
        throw assertionError(
            `everyRun: no run asked for ${unasked.join(', ')}. Fix the name, or take it out of outcomes.`,
            unasked,
            []
        );
    }
    return { runs: queue.length };
}
