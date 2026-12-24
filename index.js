// @ts-check

// Contents. Each section is a `#region`, so an editor can fold it.
//
// 1. Types: the JSDoc shapes of the nodes a flow is made of.
// 2. Building flows: the constructors, `Undo` and `Final` among them; the checks, error messages and kinds of failure the later sections
//    share, `checkOptions` and `Retry`'s defaults among them; `effectPipe`, with the `chain` that joins its
//    steps, the stop listeners and `restarts` `chain` keeps for generator flows, and the `flowInputs` it records
//    for `onRun` and `recordEffect`; and `step` and `effectGen`, which build a flow from a generator function.
// 3. Configuration: the hook types and their defaults, `configureEffect` and its layers, `observer`, which builds
//    hooks that only watch, and `chainHooks`, which merges them.
// 4. Running flows: the helpers `Retry`, `Parallel`, `Undo` and Commands run on, `segmentsOf` among them, which reads
//    the paths they write for replay to match; `interpret`, which builds a run's
//    `Runtime`, then `stopAt`, which tells a waiting generator flow its step stopped, `ownRun`, which builds a
//    generator flow again for each execution after its first, `mayStartUndo`, which says whether a branch may start an
//    undo, `decideStart`, which decides it, from the record in a replay, and tells `onUndoStart`, `rollback`, which
//    runs a boundary's undos, `execute` and a function for each kind of node, which each take it; and `runEffect`.
// 5. Recording and replay: the trace format and replay errors, copying values, errors and outcomes into a trace,
//    `recorder` and `recordEffect`, then `fromTrace`, `replayEffect` and `timeTravel`, each followed by the
//    functions it hands its parts to.
//
// A new definition goes in the section it serves, which is usually the one that calls it. DESIGN.md explains why
// each part works the way it does.

// #region Types

/** @typedef {{ type: 'Success', value: any }} SuccessState */
/** @typedef {{ type: 'Failure', error: any }} FailureState */
/**
 * Metadata attached to a Command. A non-empty string `name` is the Command's identity, and any other `name` is
 * ignored; every other key is carried through for `onBeforeCommand`.
 * @typedef {{ name?: string } & Record<string, any>} CommandMeta
 */
/**
 * @typedef {{
 *   type: 'Command',
 *   cmd: (signal?: AbortSignal) => Promise<any>|any,
 *   next: (result: any) => Effect,
 *   meta?: any
 * }} CommandState
 */
/**
 * @typedef {{
 *   type: 'Ask',
 *   next: (context: any) => Effect
 * }} AskState
 */

/**
 * @typedef {{
 *   type: 'Retry',
 *   effect: Effect,
 *   options: Readonly<{
 *     retries?: number,
 *     delay?: number | ((error: any, attempt: number) => number),
 *     backoff?: number,
 *     retryIf?: (error: any, attempt: number) => boolean,
 *     onExhausted?: (error: any) => Effect
 *   }>,
 *   next: (value: any) => Effect
 * }} RetryState
 */

/**
 * @typedef {{
 *   type: 'Undo',
 *   effect: Effect,
 *   undo: (value: any, failure: FailureState | undefined) => Effect,
 *   next: (value: any) => Effect
 * }} UndoState
 */

/**
 * An undo registered with a boundary: what to call, at which path, and what its step did. `value` is the step's
 * success value, and `failure` how it failed; each is `undefined` otherwise.
 * @typedef {{
 *   path: string,
 *   undo: (value: any, failure: FailureState | undefined) => Effect,
 *   value: any,
 *   failure: FailureState | undefined
 * }} UndoEntry
 */

/**
 * What a running undo has done, for naming it if it fails: the last Command it ran forward, and the Commands that
 * failed in it and have not succeeded since, keyed by their path with no attempt numbers, in the order they failed.
 * @typedef {{ last: string, failed: Map<string, string> }} UndoSteps
 */

/**
 * `settled` hands branch outcomes to `next` instead of failing on the first one; `stopIf` says which failure cancels the
 * branches still to finish; `limit` caps how many branches run at once.
 * @typedef {{ limit?: number, settled?: boolean, stopIf?: (error: any, index: number) => boolean }} ParallelOptions
 */

/**
 * @typedef {{
 *   type: 'Parallel',
 *   effects: Effect[],
 *   next: (values: any[]) => Effect,
 *   options?: Readonly<ParallelOptions>
 * }} ParallelState
 */

/**
 * Every node a flow can be made of.
 * @typedef {SuccessState | FailureState | CommandState | AskState | RetryState | ParallelState | UndoState} Effect
 */

// #endregion
// #region Building flows

/**
 * Represents a successful computation
 * @param {any} value - The result value
 * @returns {SuccessState}
 */
const Success = (value) => ({ type: 'Success', value });

/**
 * Represents a failed computation. Stops the pipeline.
 * @param {any} error - The error reason (string, Error object, etc).
 * @returns {FailureState}
 */
const Failure = (error) => ({ type: 'Failure', error });

/**
 * Represents a side effect to be executed later.
 *
 * @param {(signal?: AbortSignal) => Promise<any>|any} cmd - The function that does the I/O. Inside a `Parallel`, a
 *        function that declares a parameter receives an `AbortSignal` that fires when a sibling branch fails. A
 *        parameter with a default value does not count, so `nanoid(size = 21)` keeps its default.
 * @param {((result: any) => Effect) | CommandMeta} [next] - Receives the result of `cmd`. Defaults to
 *        `Success(result)`; `null` counts as omitted. An object in its place is `meta`, for a Command with no `next`.
 * @param {CommandMeta} [meta] - Passed to `onBeforeCommand`. A non-empty string `meta.name` is the Command's identity;
 *        any other `name` is ignored.
 * @returns {CommandState}
 */
const Command = (cmd, next, meta) => {
    // Checked as the flow is built, so a mistake is reported before the I/O it would have run.
    if (typeof cmd !== 'function') {
        throw malformed(
            /** @type {any} */ (cmd) instanceof Promise
                ? 'Command expects a function, got a Promise.'
                : `Command expects the function that does the I/O, got ${describeArgument(cmd)}.`,
            cmd
        );
    }
    // `next` is a function, so an object second can only be `meta`, as in `Command(fn, { name })`.
    const metaSecond = isOptionsObject(next);
    if (metaSecond && meta != null) {
        throw malformed(
            "Command takes meta second or third, not both: Command(fn, { name: 'chargeCard' }) or Command(fn, next, { name: 'chargeCard' }).",
            meta
        );
    }
    if (next != null && !metaSecond && typeof next !== 'function') {
        throw malformed(`Command's next must be a function, got ${describeArgument(next)}.`, next);
    }
    // Cast: a `typeof` check narrows `CommandMeta`, an object type, to `Function` rather than leaving it out.
    const nextFn =
        typeof next === 'function'
            ? /** @type {(result: any) => Effect} */ (next)
            : (/** @type {any} */ result) => Success(result);
    return { type: 'Command', cmd, next: nextFn, meta: metaSecond ? /** @type {CommandMeta} */ (next) : meta };
};

/**
 * The name a Command is known by in traces, replay matching and telemetry: a non-empty string `meta.name`, else
 * `cmd.name`, else 'anonymous'. Exported so a test walking a flow uses the same rule.
 *
 * @param {CommandState} eff
 * @returns {string}
 */
const commandName = (eff) => {
    if (eff?.type !== 'Command') {
        throw malformed(`commandName expects a Command, got ${describeArgument(eff)}.`, eff);
    }
    return ownName(eff) ?? 'anonymous';
};

/**
 * The name a Command was given, as `meta.name` or its function's name, or `undefined` for one `commandName` calls
 * `'anonymous'`, which a replay refuses (`runCommand`).
 * @param {CommandState} eff
 * @returns {string | undefined}
 */
const ownName = (eff) => {
    const meta = eff.meta;
    const named = isObject(meta) ? meta.name : undefined;
    return typeof named === 'string' && named !== '' ? named : eff.cmd.name || undefined;
};

/**
 * Reads the context object from the current `runEffect` call.
 * @param {...((context: any) => Effect)} args - `next`, which receives the context and returns the next Effect. With
 *        no argument, the Ask succeeds with the context itself, as `yield* step(Ask())` reads it.
 * @returns {AskState}
 */
const Ask = (...args) => {
    // Only a call with no argument: an explicit `undefined` is usually a misspelt name.
    if (args.length === 0) return { type: 'Ask', next: (/** @type {any} */ context) => Success(context) };
    const [next] = args;
    if (typeof next !== 'function') {
        throw malformed(`Ask expects a function that receives the context, got ${describeArgument(next)}.`, next);
    }
    return { type: 'Ask', next };
};

/**
 * Runs `effect` again when a Command in it throws.
 *
 * Each attempt runs the **entire** wrapped tree again, including Commands that already succeeded, so wrap the one
 * Command that fails transiently. `Retry(effectPipe(charge, receipt))` charges the customer again every time the
 * receipt step fails.
 *
 * @param {Effect} effect - The inner Effect tree to retry
 * @param {Object} [options] - Merged over the defaults when it runs; an option set to `undefined` keeps its default.
 * @param {number} [options.retries] - Tries after the first, a positive integer
 * @param {number | ((error: any, attempt: number) => number)} [options.delay] - Ms before the first retry, a finite
 *        number of 0 or more; or a function that returns the wait before each retry, from what the last attempt threw
 *        and the number of the attempt about to run, 1 for the first retry. A replay does not wait, so does not call it.
 * @param {number} [options.backoff] - Multiplier applied to the delay on each later retry, a finite number of 0 or
 *        more. Refused beside a delay function, which grows its own wait.
 * @param {(error: any, attempt: number) => boolean} [options.retryIf] - Returns whether to try again, from what the
 *        last attempt threw and the number of the attempt about to run. `false` gives up at once, as running out of
 *        attempts does. A replay calls it with the error as the trace holds it, a copy that is no longer an instance
 *        of its class, so decide on the error's fields.
 * @param {(error: any) => Effect} [options.onExhausted] - Builds a fallback from `{ retryExhausted, lastError,
 *        retries }` once the Retry has given up. Its success feeds `next`; its failure propagates unwrapped.
 * @param {...any} extra - Refused, since nothing reads it
 * @returns {RetryState}
 */
const Retry = (effect, options, ...extra) => {
    if (!isEffect(effect)) throw malformed(`Retry expects the Effect to run, got ${describeValue(effect)}.`, effect);
    if (typeof options === 'number') {
        const got = describeArgument(options);
        throw malformed(
            `Retry's options must be an object, got ${got}: write Retry(effect, { retries: ${options} }).`,
            options
        );
    }
    // Nothing reads a third argument; a function there is usually a next, which Retry does not take.
    if (extra[0] != null) {
        throw malformed(
            typeof extra[0] === 'function'
                ? 'Retry takes no next: continue in the step after the Retry, or give the wrapped Command its next.'
                : `Retry takes the Effect and its options, so its third argument, ${describeArgument(extra[0])}, ` +
                      'would be ignored.',
            extra[0]
        );
    }
    checkOptions(options, 'Retry', retryOptionRules, malformed);
    if (typeof options?.delay === 'function' && options.backoff !== undefined) {
        throw malformed(
            "Retry 'backoff' multiplies a delay given as a number, so it would do nothing beside a delay function. " +
                "Leave it out and grow the wait in the function, which gets the attempt's number.",
            options.backoff
        );
    }
    return { type: 'Retry', effect, options: Object.freeze({ ...options }), next: (value) => Success(value) };
};

/**
 * A step and the step that undoes it: if the run ends in a Failure, at this step or after it, the undo runs.
 *
 * @param {Effect} effect - The step to run
 * @param {(value: any, failure: FailureState | undefined) => Effect} undo - Builds the step that undoes it
 * @param {...any} extra - Refused, since nothing reads it
 * @returns {UndoState}
 */
const Undo = (effect, undo, ...extra) => {
    if (!isEffect(effect)) throw malformed(`Undo expects the Effect to run, got ${describeValue(effect)}.`, effect);
    if (typeof undo !== 'function') {
        throw malformed(
            `Undo takes the step and a function that returns the step that undoes it, got ${describeArgument(undo)}.`,
            undo
        );
    }
    if (extra[0] != null) {
        throw malformed(
            `Undo takes the step and its undo, so its third argument, ${describeArgument(extra[0])}, would be ignored.`,
            extra[0]
        );
    }
    return { type: 'Undo', effect, undo, next: (value) => Success(value) };
};

/** The undo of a unit `Final` makes final, which has nothing to put back. */
const undoNothing = () => Success(null);

/**
 * Makes a unit final where it is used: if it fails, its own undos run, and once it has succeeded, nothing later in the
 * run undoes it. It builds the node `Undo(effect, () => Success(null))` builds, so a walk and a trace see an `Undo`.
 *
 * @param {Effect} effect - The unit to make final
 * @param {...any} extra - Refused, since nothing reads it
 * @returns {UndoState}
 */
const Final = (effect, ...extra) => {
    if (!isEffect(effect))
        throw malformed(`Final expects the Effect to make final, got ${describeValue(effect)}.`, effect);
    if (extra[0] != null) {
        throw malformed(
            `Final takes only the unit to make final, so its second argument, ${describeArgument(extra[0])}, would be ` +
                'ignored. To undo the unit some other way, use Undo.',
            extra[0]
        );
    }
    return Undo(effect, undoNothing);
};

/**
 * Runs Effect trees at the same time. The first branch to fail cancels the others, and its Failure is the result.
 * A cancelled branch starts no further Commands, but one already in flight stops only if its function passes on
 * the `AbortSignal` it receives.
 *
 * `settled: true` runs every branch to completion and hands `next` each outcome as a `Success` or `Failure`. Beside it,
 * `stopIf(error, index)` names the failures that cancel the other branches. `next` still gets every outcome, a cancelled
 * branch's as a `Failure` named `ParallelCancelled`.
 * `limit: n` keeps at most `n` branches in flight. Results and paths follow array order either way.
 *
 * The second argument is `next` or the options, whichever it looks like. `undefined` or `null` there is a skipped
 * `next`, so options passed third still count.
 *
 * @param {Effect[]} effects - Array of Effect trees to run concurrently
 * @param {((values: any[]) => Effect) | ParallelOptions | null} [nextOrOptions] - Receives the success values in
 *        order, and defaults to `Success(values)`; or the options.
 * @param {ParallelOptions} [maybeOptions] - Options, when `next` was given or skipped
 * @param {...any} extra - Refused, since nothing reads it
 * @returns {ParallelState}
 */
const Parallel = (effects, nextOrOptions, maybeOptions, ...extra) => {
    if (!Array.isArray(effects)) {
        throw malformed(`Parallel expects an array of Effects, got ${describeArgument(effects)}.`, effects);
    }
    effects.forEach((branch, i) => {
        if (!isEffect(branch)) throw malformed(`Parallel's branch ${i} is ${describeValue(branch)}.`, branch);
    });
    const hasNext = typeof nextOrOptions === 'function';
    const nextSkipped = nextOrOptions == null;
    const optionsSecond = !hasNext && !nextSkipped;
    if (optionsSecond && !isOptionsObject(nextOrOptions)) {
        const got = describeArgument(nextOrOptions);
        throw malformed(`Parallel's second argument must be next or the options, got ${got}.`, nextOrOptions);
    }
    // Nothing would read a third argument after the options.
    if (optionsSecond && maybeOptions != null) {
        throw malformed(
            typeof maybeOptions === 'function'
                ? "Parallel's next goes second and its options third: Parallel(effects, next, options)."
                : `Parallel takes one options object, and with the options second its third argument, ` +
                      `${describeArgument(maybeOptions)}, would be ignored.`,
            maybeOptions
        );
    }
    if (extra[0] != null) {
        const got = describeArgument(extra[0]);
        throw malformed(
            `Parallel takes effects, next and options, so its fourth argument, ${got}, would be ignored.`,
            extra[0]
        );
    }
    const options = optionsSecond ? nextOrOptions : maybeOptions;
    checkOptions(options, 'Parallel', parallelOptionRules, malformed);
    if (options?.stopIf !== undefined && options.settled !== true) {
        throw malformed(
            "Parallel's stopIf needs settled: true. Without settled, every failure already stops the batch.",
            options.stopIf
        );
    }
    return {
        type: 'Parallel',
        effects,
        next: hasNext ? nextOrOptions : (/** @type {any[]} */ values) => Success(values),
        options: Object.freeze({ ...options })
    };
};

/**
 * Whether a value is an object: not `null`, a primitive, or a function.
 * @param {any} value
 * @returns {boolean}
 */
const isObject = (value) => value !== null && typeof value === 'object';

/**
 * Whether a value can be a run's context: an object, or `null`, which a recorded run may have run with.
 * @param {any} value
 * @returns {boolean}
 */
const isContext = (value) => value === null || isObject(value);

/** The rule for a `context` option, as `recordEffect`, `replayEffect` and `timeTravel` take one. */
const contextOptionRule = /** @type {OptionRule} */ ([isContext, 'an object or null']);

/**
 * @param {any} value
 * @returns {boolean}
 */
const isPositiveInteger = (value) => Number.isInteger(value) && value >= 1;

/**
 * @param {any} value
 * @returns {boolean}
 */
const isFiniteNonNegative = (value) => Number.isFinite(value) && value >= 0;

/**
 * @param {any} value
 * @returns {boolean}
 */
const isBoolean = (value) => typeof value === 'boolean';

/**
 * @param {any} value
 * @returns {boolean}
 */
const isFunction = (value) => typeof value === 'function';

/**
 * @param {any} value
 * @returns {boolean}
 */
const isString = (value) => typeof value === 'string';

/**
 * An object that can hold options or meta: not an array, and not an Effect passed in the wrong place.
 * @param {any} value
 * @returns {boolean}
 */
const isOptionsObject = (value) => isObject(value) && !Array.isArray(value) && !isEffect(value);

/**
 * Refuses an option name the function does not read, such as p-limit's `concurrency` passed to `Parallel`.
 * @param {any} options
 * @param {string} source - The function that takes them, as the message names it
 * @param {string[]} known
 * @param {(message: string, value: any) => Error} [raise] - Builds the error; a constructor's are EffectTypeErrors
 */
const rejectUnknownOptions = (options, source, known, raise = (message) => new TypeError(message)) => {
    const name = isObject(options) ? Object.keys(options).find((key) => !known.includes(key)) : undefined;
    if (name !== undefined) {
        const list = `${known.slice(0, -1).join(', ')} and ${known[known.length - 1]}`;
        throw raise(`${source} has no option named '${name}'; its options are ${list}.`, options);
    }
};

/**
 * An option's rule: a test its value has to pass, the words for what passes, and advice for the message. `null`
 * for an option that takes any value.
 * @typedef {[(value: any) => boolean, string, string?] | null} OptionRule
 */

/**
 * Refuses options that are not an object, an option name the function does not read, and a value it cannot use.
 * `null` is no options, as `undefined` is, and an option set to `undefined` keeps its default.
 * @param {any} options
 * @param {string} source - The function that takes them, as the message names it
 * @param {Record<string, OptionRule>} rules - Every option the function reads, in the order a message lists them
 * @param {(message: string, value: any) => Error} [raise] - Builds the error; a constructor's are EffectTypeErrors
 */
const checkOptions = (options, source, rules, raise = (message) => new TypeError(message)) => {
    if (options == null) return;
    if (!isOptionsObject(options)) {
        throw raise(`${source}'s options must be an object, got ${describeArgument(options)}.`, options);
    }
    rejectUnknownOptions(options, source, Object.keys(rules), raise);
    for (const [name, rule] of Object.entries(rules)) {
        const value = options[name];
        if (rule === null || value === undefined || rule[0](value)) continue;
        const [, takes, advice] = rule;
        const message = `${source} '${name}' must be ${takes}, received ${describeOption(value)}.`;
        throw raise(advice ? `${message} ${advice}` : message, value);
    }
};

/** What `Retry` uses for an option left out or set to `undefined`. */
const defaultRetryOptions = { retries: 3, delay: 100, backoff: 1 };

/**
 * Checked when the Retry is built, which keeps a frozen copy of the options, so they cannot change before it runs.
 * @type {Record<string, OptionRule>}
 */
const retryOptionRules = {
    // Not 0: a Retry that never retries says so with `retryIf`, which names the errors it gives up on.
    retries: [
        isPositiveInteger,
        'a positive integer',
        'To give up on an error without retrying, return false for it from retryIf, and handle it in onExhausted.'
    ],
    delay: [
        (value) => isFiniteNonNegative(value) || isFunction(value),
        'a finite number of 0 or more, or a function that returns one'
    ],
    backoff: [isFiniteNonNegative, 'a finite number of 0 or more'],
    retryIf: [isFunction, 'a function that returns whether to try again'],
    onExhausted: [isFunction, 'a function that returns the fallback']
};

/**
 * Checked when the Parallel is built, which keeps a frozen copy, as a `Retry` does.
 * @type {Record<string, OptionRule>}
 */
const parallelOptionRules = {
    limit: [isPositiveInteger, 'a positive integer'],
    settled: [isBoolean, 'true or false'],
    stopIf: [isFunction, 'a function that returns whether a failure stops the batch']
};

/**
 * Describes a value for an error message, leading with the mistake it most likely is.
 * @param {any} value
 * @returns {string}
 */
const describeValue = (value) => {
    if (value === undefined) return 'undefined, which usually means a missing return';
    if (value === null) return 'null';
    if (value instanceof Promise) return 'a Promise, which usually means an async function';
    if (typeof value === 'function')
        return 'a function, which usually means a flow was passed without being called with its input';
    // `String` for the rest, since JSON prints NaN as null and throws on a BigInt.
    if (typeof value !== 'object') {
        return `the ${typeof value} ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`;
    }
    if (Array.isArray(value)) return 'an array';
    if (typeof value.type === 'string') return `an object with an unrecognised type '${value.type}'`;
    return 'a plain object';
};

/**
 * Describes a constructor's argument for an error message. A missing one is usually a misspelt name rather than a
 * missing return, and an Effect in the wrong place is named by its type.
 * @param {any} value
 * @returns {string}
 */
const describeArgument = (value) =>
    value === undefined ? 'undefined' : isEffect(value) ? `an Effect of type '${value.type}'` : describeValue(value);

/**
 * Describes an option's value for an error message. A function there is a callback in the wrong place, not a flow
 * missing its input.
 * @param {any} value
 * @returns {string}
 */
const describeOption = (value) => (typeof value === 'function' ? 'a function' : describeArgument(value));

/**
 * Marks an error as the harness failing rather than the flow: a malformed flow, or a trace that cannot answer a
 * step. The interpreter rethrows it rather than folding it into a `Failure`, so nothing that handles a domain
 * failure can absorb it. A new kind of harness error gets this mark, not a name to match on. Non-enumerable, so it
 * stays out of a serialized error and a `deepEqual`.
 */
const harnessError = Symbol('pure-effect.harnessError');

/**
 * @param {Error} error
 * @returns {Error}
 */
const asHarnessError = (error) => Object.defineProperty(error, harnessError, { value: true });

/**
 * Whether a thrown value carries one of the library's marks: `harnessError`, `replayCut`, `replayFault` or
 * `recordingEnded`.
 * @param {unknown} e
 * @param {symbol} mark
 * @returns {boolean}
 */
const hasMark = (e, mark) => Boolean(e && /** @type {any} */ (e)[mark]);

/**
 * An I/O fault: a Command's function threw, or a `Retry` ran out of attempts. It is what `Retry` retries, unlike a
 * `Failure` a step returned. Only `execute` and its per-node functions return one, and `asOutcome` turns it into a
 * plain `Failure` before it reaches user code.
 * @typedef {{ type: 'IoFault', error: any }} IoFaultState
 */

/**
 * @param {any} error
 * @returns {IoFaultState}
 */
const IoFault = (error) => ({ type: 'IoFault', error });

/**
 * @param {SuccessState | FailureState | IoFaultState} state
 * @returns {SuccessState | FailureState}
 */
const asOutcome = (state) => (state.type === 'IoFault' ? Failure(state.error) : state);

/**
 * Builds an `EffectTypeError`, the harness error for a malformed flow or a constructor argument it cannot use.
 *
 * @param {string} message
 * @param {any} value - The malformed value
 * @returns {Error}
 */
const malformed = (message, value) => {
    // The error reports the bug, so the rejection must not also crash the process as unhandled. Only a native
    // Promise: calling `then` on a Knex or Mongoose query builder runs the query.
    if (value instanceof Promise) value.catch(() => {});
    return asHarnessError(Object.assign(new Error(message), { name: 'EffectTypeError' }));
};

/**
 * Builds the error for a value that is not an Effect, explaining the likely mistake.
 *
 * @param {any} value
 * @param {string} source - What produced the value, named where it is known
 * @returns {Error}
 */
const effectTypeError = (value, source) =>
    malformed(
        `${source} returned ${describeValue(value)}. Return Success, Failure, Command, Ask, Retry, Parallel, or Undo: ` +
            (value instanceof Promise
                ? 'a step cannot be async, so do the awaited work in a Command and continue in its next.'
                : 'a plain value has to be wrapped, as in Success(value).'),
        value
    );

/**
 * Names the node whose `next` returned a value, for an error message: a Command by its name, any other by its type.
 * @param {Effect} node
 * @returns {string}
 */
const nextOf = (node) =>
    node.type === 'Command'
        ? `The next of Command '${commandName(node)}'`
        : `The next of ${node.type === 'Ask' ? 'an' : 'a'} ${node.type}`;

/**
 * A Success or a Failure: a flow with nothing left to run.
 * @param {any} value
 * @returns {value is SuccessState | FailureState}
 */
const isOutcome = (value) => ['Success', 'Failure'].includes(value?.type);

/**
 * A Command, Ask, Retry, Parallel, or Undo: a flow the interpreter still has work to do on.
 * @param {any} value
 * @returns {value is CommandState | AskState | RetryState | ParallelState | UndoState}
 */
const isPending = (value) => ['Command', 'Ask', 'Retry', 'Parallel', 'Undo'].includes(value?.type);

/**
 * @param {any} value
 * @returns {value is Effect}
 */
const isEffect = (value) => isOutcome(value) || isPending(value);

/**
 * @param {any} value
 * @param {string} source
 * @returns {Effect}
 */
const asEffect = (value, source) => {
    if (isEffect(value)) return value;
    throw effectTypeError(value, source);
};

/**
 * Connects an Effect to the next function in the pipeline: a Success passes its value on, a Failure stops, and
 * every other node gets a `next` that continues into `fn`.
 *
 * @param {Effect} effect - The current Effect object
 * @param {(value: any) => Effect} fn - The next function to run if the current effect is a Success
 * @param {Effect} [from] - The node whose `next` returned `effect`, which an error names
 * @param {StopListener} [onStop] - Set by `effectGen`: told when a Failure passes `fn`, and kept on each copy for
 *        `execute`'s `stopAt`, which calls it when the copy itself stops the flow
 * @returns {Effect} The composed Effect
 */
const chain = (effect, fn, from, onStop) => {
    // Before reading `.type`, so a missing return is named rather than thrown as a bare TypeError.
    if (!isEffect(effect)) throw effectTypeError(effect, from ? nextOf(from) : 'A continuation');
    if (effect.type === 'Success') return asEffect(fn(effect.value), `Step '${fn.name || 'anonymous'}'`);
    if (effect.type === 'Failure') {
        onStop?.(from);
        return effect;
    }
    const next = (/** @type {any} */ value) => chain(effect.next(value), fn, effect, onStop);
    // A Command goes back through its constructor, which checks the function of one built by hand.
    const copy = effect.type === 'Command' ? Command(effect.cmd, next, effect.meta) : { ...effect, next };
    const waiting = stopListeners.get(effect);
    if (onStop) stopListeners.set(copy, [...(waiting ?? []), onStop]);
    else if (waiting) stopListeners.set(copy, waiting);
    const restart = restarts.get(effect);
    if (restart) {
        restarts.set(copy, { built: restart.built, rebuild: () => chain(restart.rebuild(), fn, from, onStop) });
    }
    return copy;
};

/**
 * Told that the flow stopped at `node`, or at a Failure when `node` is undefined, so a generator flow waiting on it
 * runs its `catch` and `finally` blocks.
 * @typedef {(node: Effect | undefined) => void} StopListener
 */

/**
 * The generator flows waiting on each node `chain` copied for them, innermost first. `chain` calls one when a Failure
 * passes the continuation it guards, and `execute`'s `stopAt` calls them all when the node itself stops the flow.
 * @type {WeakMap<Effect, StopListener[]>}
 */
const stopListeners = new WeakMap();

/**
 * The body run a generator flow made as it was built, which the first execution of the flow takes over if nothing
 * has used it. `claimed` is shared by every copy of the flow's root, so only one execution takes it over.
 * @typedef {{ run: BodyRun, position: number, state: BodyRun['state'], claimed: boolean }} BuiltRun
 */

/**
 * How to build each generator flow's root again from its input, and the run it was built with. `effectGen` sets one,
 * `chain` and `copyRoot` keep it on their copies, and `execute`'s `ownRun` builds the flow again for every execution
 * after the first, so a `Retry` or a reused flow value runs the body afresh, as a retried `async` function does.
 * @type {WeakMap<Effect, { built: BuiltRun, rebuild: () => Effect }>}
 */
const restarts = new WeakMap();

/**
 * Copies a flow's root, which `flowInputs` is keyed on, keeping the generator flows waiting on it and how to build it
 * again.
 * @param {Effect} tree
 * @returns {Effect}
 */
const copyRoot = (tree) => {
    const root = { ...tree };
    const waiting = stopListeners.get(tree);
    if (waiting) stopListeners.set(root, waiting);
    const restart = restarts.get(tree);
    if (restart) restarts.set(root, { built: restart.built, rebuild: () => copyRoot(restart.rebuild()) });
    return root;
};

/**
 * The input each flow `effectPipe` or `effectGen` built was called with, keyed on the flow's root, for `interpret` to
 * hand `onRun` and for `recordEffect` to store in its trace. Kept off the flow, so no node or outcome carries it.
 * @type {WeakMap<Effect, any>}
 */
const flowInputs = new WeakMap();

/**
 * Composes a list of functions into a single Effect pipeline.
 * Each function receives the output of the previous one. The steps before the first Command run as the flow is built,
 * so one that changes its input leaves a trace holding the changed input.
 *
 * @param {...(input: any) => Effect} fns - Functions that each return an Effect: Success, Failure, Command, Ask,
 *        Retry, Parallel, or Undo.
 * @returns {(start: any) => Effect} A function that accepts an initial input and returns the final Effect tree.
 */
const effectPipe = (...fns) => {
    // Checked where the pipeline is defined, so a misspelt import is named before any flow is built from it.
    fns.forEach((fn, i) => {
        if (typeof fn !== 'function') {
            const got = describeArgument(fn);
            throw malformed(
                `effectPipe's step ${i + 1} is ${got}; each step is a function that returns an Effect.`,
                fn
            );
        }
    });
    return (start) => {
        const tree = fns.reduce((eff, fn) => chain(eff, fn), /** @type {Effect} */ (Success(start)));
        // Keyed on a copy, since the last step can return an object other flows share, such as a constant Failure.
        const root = copyRoot(tree);
        flowInputs.set(root, start);
        return root;
    };
};

/**
 * Every marker a step's iterator yielded, so `effectGen` can tell one from a value the body yielded itself.
 * @type {WeakSet<StepMarker>}
 */
const stepMarkers = new WeakSet();

/**
 * The markers `effectGen` received, so a step's iterator can tell `yield*` from a spread or a `for...of`.
 * @type {WeakSet<StepMarker>}
 */
const claimedMarkers = new WeakSet();

/**
 * The step wrappers made in the stretch of a body that is running, which `resumeBody` sets and checks, so a step the
 * body never ran with `yield*` is refused rather than skipped. `undefined` outside a body.
 * @type {object[] | undefined}
 */
let madeSteps;

/**
 * The step wrappers whose iterator was taken, as `yield*` takes it.
 * @type {WeakSet<object>}
 */
const iteratedSteps = new WeakSet();

/**
 * The Effect inside each step wrapper, so `effectGen` can name a step yielded or returned without `yield*`.
 * @type {WeakMap<object, Effect>}
 */
const stepEffects = new WeakMap();

/** @typedef {Readonly<{ effect: Effect }>} StepMarker */

/**
 * @param {any} value
 * @returns {boolean}
 */
const isThenable = (value) => isObject(value) && typeof value.then === 'function';

/**
 * Names a step for a message, and for comparing one run of a body with the next.
 * @param {Effect} effect
 * @returns {string}
 */
const describeStep = (effect) =>
    effect.type === 'Command'
        ? `Command '${commandName(effect)}'`
        : `${effect.type === 'Ask' ? 'an' : 'a'} ${effect.type}`;

/**
 * Wraps an Effect for `yield*` inside `effectGen`, which gives back the Effect's value. The wrapper is a proxy that throws
 * when it is used as a value, and its iterator throws unless `effectGen` claimed what it yielded.
 *
 * @param {Effect} effect
 * @returns {any}
 */
const step = (effect) => {
    if (!isEffect(effect)) {
        throw malformed(
            isThenable(effect)
                ? 'step expects an Effect, got a Promise: put the call in a Command, as in ' +
                      'yield* step(Command(() => db.findUser(email))).'
                : `step expects an Effect, got ${describeArgument(effect)}.`,
            effect
        );
    }
    /** @returns {Generator<StepMarker, any, any>} */
    const iterate = function* () {
        const marker = Object.freeze({ effect });
        stepMarkers.add(marker);
        try {
            return yield marker;
        } finally {
            // Only `effectGen` claims a marker, so an unclaimed one means a spread, `Array.from` or a `for...of`.
            if (!claimedMarkers.has(marker)) {
                throw malformed(
                    `step(${describeStep(effect)}) was iterated outside yield*; write yield* step(...).`,
                    effect
                );
            }
        }
    };
    const refuse = () => {
        throw malformed(`step(${describeStep(effect)}) was used as a value; write yield* step(...).`, effect);
    };
    const inspectCustom = Symbol.for('nodejs.util.inspect.custom');
    const hint = () => `[step: ${describeStep(effect)}, use with yield*]`;
    // On the target as well, since Node's inspect reads a proxy's target without running its traps.
    const target = Object.freeze(Object.defineProperty({}, inspectCustom, { value: hint }));
    const wrapper = new Proxy(target, {
        get: (_, key) => {
            if (key === Symbol.iterator) {
                iteratedSteps.add(wrapper);
                return iterate;
            }
            return key === inspectCustom ? hint : refuse();
        },
        has: refuse,
        ownKeys: refuse,
        getOwnPropertyDescriptor: refuse,
        set: refuse,
        defineProperty: refuse,
        deleteProperty: refuse
    });
    stepEffects.set(wrapper, effect);
    madeSteps?.push(wrapper);
    return wrapper;
};

/** What an `async function*` inherits from, which `effectGen` refuses before it builds anything. */
const asyncGeneratorFunction = Object.getPrototypeOf(async function* () {});

/**
 * A generator flow called with its input, which a re-run starts its body from again.
 * @typedef {{ body: (input: any) => any, input: any }} GenFlow
 */

/**
 * One run of a body: its generator, the position of the step it is waiting at, whether it can still resume, and
 * whether an execution took it over (`takeBuiltRun`), which only ever moves it forward.
 * @typedef {{ generator: Generator<any, any, any>, position: number, state: 'suspended' | 'done', owned: boolean }} BodyRun
 */

/**
 * The answers a body was given before a position, newest first, each with the step it answered, so a re-run can feed
 * them again and check the body asks for the same steps. Shared between continuations, never copied.
 * @typedef {{ signature: string, answer: any, earlier: Trail } | null} Trail
 */

/**
 * Where a run an execution owns keeps its earlier answers: nowhere, since running it again builds the flow again from
 * its input, so a long loop holds only the answer it is on. `rerun` refuses a trail that reaches it.
 * @type {NonNullable<Trail>}
 */
const droppedAnswers = Object.freeze({ signature: '', answer: undefined, earlier: null });

/**
 * @typedef {(generator: Generator<any, any, any>) => IteratorResult<any, any>} Resume
 */

/**
 * Starts a body. A function that returns anything but a synchronous generator is refused here, which covers a bundled
 * `async function*` the prototype check in `effectGen` missed.
 * @param {GenFlow} flow
 * @returns {BodyRun}
 */
const startRun = (flow) => {
    const generator = flow.body(flow.input);
    const isGenerator =
        isObject(generator) &&
        ['next', 'throw', 'return'].every((name) => typeof generator[name] === 'function') &&
        generator[Symbol.toStringTag] !== 'AsyncGenerator';
    if (!isGenerator) {
        throw malformed(
            'effectGen expects a generator function, function* (input) { ... }; ' +
                `its function returned ${describeValue(generator)}.`,
            generator
        );
    }
    return { generator, position: 0, state: 'suspended', owned: false };
};

/**
 * Adds a hint to V8's error for `yield*` on a value that is not iterable, keeping the original as `cause`.
 * @param {unknown} e
 * @returns {unknown}
 */
const explainBodyThrow = (e) => {
    // V8's two wordings; the second is not unique to yield*, so the hint is conditional.
    const notIterable = [
        /^yield\* .* is not iterable$/,
        /^object is not iterable \(cannot read property Symbol\(Symbol\.iterator\)\)$/
    ];
    if (!(e instanceof TypeError) || hasMark(e, harnessError) || !notIterable.some((p) => p.test(e.message))) {
        return e;
    }
    const error = malformed(
        `A generator flow threw "${e.message}". If it came from yield* on an Effect, write yield* step(effect).`,
        undefined
    );
    return Object.defineProperty(error, 'cause', { value: e, writable: true, configurable: true });
};

/**
 * @param {BodyRun} run
 * @param {Resume} resume
 * @returns {IteratorResult<any, any>}
 */
const resumeBody = (run, resume) => {
    const enclosing = madeSteps;
    /** @type {object[]} */
    const made = (madeSteps = []);
    let result;
    try {
        result = resume(run.generator);
        if (result.done) run.state = 'done';
    } catch (e) {
        run.state = 'done';
        throw explainBodyThrow(e);
    } finally {
        madeSteps = enclosing;
    }
    // One yielded or returned without the star is left to `claimStep` and `returnedEffect`, which say so.
    const skipped = made.find((wrapper) => !iteratedSteps.has(wrapper) && wrapper !== result.value);
    if (skipped) {
        const effect = /** @type {Effect} */ (stepEffects.get(skipped));
        throw malformed(
            `step(${describeStep(effect)}) was called without yield*, so it never ran; write yield* step(...).`,
            effect
        );
    }
    return result;
};

/**
 * Takes the Effect out of what a body yielded, claiming its marker, or refuses what is not a step.
 * @param {any} value
 * @returns {Effect}
 */
const claimStep = (value) => {
    // First, since reading anything from a step wrapper throws.
    const unstarred = stepEffects.get(value);
    if (unstarred) {
        throw malformed(
            `A generator flow yielded step(${describeStep(unstarred)}) without the star; write yield* step(...).`,
            undefined
        );
    }
    if (stepMarkers.has(value)) {
        claimedMarkers.add(value);
        return value.effect;
    }
    if (isEffect(value)) {
        throw malformed(`A generator flow yielded ${describeArgument(value)}; write yield* step(effect).`, value);
    }
    if (isThenable(value)) {
        throw malformed(
            'A generator flow yielded a Promise; put the call in a Command and yield* step(command).',
            value
        );
    }
    throw malformed(`A generator flow yielded ${describeValue(value)}; it can only yield* step(effect).`, value);
};

/**
 * What a body's `return` means: an Effect runs as it is, a plain value is a `Success`.
 * @param {any} value
 * @returns {Effect}
 */
const returnedEffect = (value) => {
    if (stepEffects.has(value)) {
        throw malformed(
            'A generator flow returned step(...); write return yield* step(...), or return the Effect itself.',
            undefined
        );
    }
    if (isEffect(value)) return value;
    if (isThenable(value)) {
        throw malformed(
            'A generator flow returned a Promise; put the call in a Command and return yield* step(command).',
            value
        );
    }
    return Success(value);
};

/**
 * Runs a body again from the top, feeding it the answers in `trail`, and checks it asks for the same steps. A step it
 * builds again but does not run, since its answer is known, is stopped as a skipped one is (`stopSkipped`), so a
 * generator flow inside it that has already entered its `try` runs its `finally`.
 * @param {GenFlow} flow
 * @param {Trail} trail
 * @param {string} signature - The step the body has to be waiting at once the answers are fed
 * @returns {BodyRun} The new run, waiting at that step
 */
const rerun = (flow, trail, signature) => {
    const run = startRun(flow);
    /** @returns {Effect} The step the body asked for */
    const expect = (/** @type {IteratorResult<any, any>} */ result, /** @type {string} */ wanted) => {
        const effect = result.done ? undefined : claimStep(result.value);
        const asked = effect && describeStep(effect);
        if (!effect || asked !== wanted) {
            const did = asked === undefined ? 'returned' : `asked for ${asked}`;
            throw malformed(
                `A generator flow ${did} where its earlier run asked for ${wanted}. Something in its ` +
                    'body changes between runs, such as Date.now(), Math.random(), or a variable outside the body; ' +
                    "make it a Command, or pass it in the flow's input.",
                undefined
            );
        }
        if (effect.type !== 'Success') stopSkipped(effect, Success(undefined), undefined);
        return effect;
    };
    /** @type {{ signature: string, answer: any }[]} */
    const answers = [];
    for (let cell = trail; cell; cell = cell.earlier) {
        if (cell === droppedAnswers) {
            throw malformed(
                `A step of a generator flow was answered again after a run had gone past it, at ${signature}, and ` +
                    'that run keeps no earlier answers to run the body again with. Walk a flow before running it, ' +
                    'not a step a run handed a hook.',
                undefined
            );
        }
        answers.unshift(cell);
    }
    let result = resumeBody(run, (g) => g.next());
    for (const { signature: asked, answer } of answers) {
        const effect = expect(result, asked);
        run.position++;
        // A pure step's value is the one this run just computed, never an object the earlier run went on to change.
        const value = effect.type === 'Success' ? effect.value : answer;
        result = resumeBody(run, (g) => g.next(value));
    }
    expect(result, signature);
    return run;
};

/**
 * The run waiting at `position`: the live one if it is there, else a new one the earlier answers bring there, as
 * when a test walks a second branch.
 * @param {GenFlow} flow
 * @param {BodyRun} run
 * @param {number} position
 * @param {Trail} trail
 * @param {string} signature
 * @returns {BodyRun}
 */
const runAt = (flow, run, position, trail, signature) =>
    run.state === 'suspended' && run.position === position ? run : rerun(flow, trail, signature);

/**
 * Resumes a body and turns what it does next into an Effect: the step it yields, chained back into the body, or what
 * it returns.
 * @param {GenFlow} flow
 * @param {BodyRun} run
 * @param {Trail} trail - The answers before the position the body resumes at
 * @param {Resume} resume
 * @returns {Effect}
 */
const advance = (flow, run, trail, resume) => {
    for (;;) {
        const result = resumeBody(run, resume);
        if (result.done) return returnedEffect(result.value);
        const effect = claimStep(result.value);
        const position = run.position;
        const signature = describeStep(effect);
        const before = trail;
        if (effect.type === 'Success') {
            // Fed straight back rather than through `chain`, so a long run of pure steps does not grow the stack.
            trail = { signature, answer: effect.value, earlier: before };
            run.position = position + 1;
            resume = (g) => g.next(effect.value);
            continue;
        }
        return chain(
            effect,
            (answer) => continueBody(flow, run, position, before, signature, answer),
            undefined,
            (node) => stopBody(flow, run, position, before, signature, node)
        );
    }
};

/**
 * Hands a step's answer to the body waiting at it.
 * @param {GenFlow} flow
 * @param {BodyRun} run
 * @param {number} position
 * @param {Trail} trail
 * @param {string} signature
 * @param {any} answer
 * @returns {Effect}
 */
const continueBody = (flow, run, position, trail, signature, answer) => {
    const current = runAt(flow, run, position, trail, signature);
    current.position = position + 1;
    const after = current.owned ? droppedAnswers : { signature, answer, earlier: trail };
    return advance(flow, current, after, (g) => g.next(answer));
};

/**
 * Throws a stop into the body waiting at a step that stopped the flow, so its `catch` and `finally` blocks run. Only
 * the stop coming back out is accepted: a body that swallows it, throws something else, or yields while stopping
 * rejects the run.
 * @param {GenFlow} flow
 * @param {BodyRun} run
 * @param {number} position
 * @param {Trail} trail
 * @param {string} signature
 * @param {Effect | undefined} node - The node that stopped the flow; undefined for a Failure
 */
const stopBody = (flow, run, position, trail, signature, node) => {
    const current = runAt(flow, run, position, trail, signature);
    current.state = 'done';
    const where = node && isPending(node) ? describeStep(node) : 'a Failure';
    const advice = "return the error as data inside the Command's function, or use Retry's onExhausted.";
    // Carries neither the error nor what kind of stop it was, so user code cannot branch on either.
    const stop = Object.assign(
        new Error(`The flow stopped ${node ? 'after' : 'at'} ${where}. Nothing can be caught here: ${advice}`),
        {
            name: 'FlowStopped'
        }
    );
    try {
        current.generator.throw(stop);
    } catch (e) {
        if (e === stop) return;
        if (hasMark(e, harnessError)) throw e;
        const error = malformed(
            `A catch in a generator flow threw another error after ${where} stopped it; a catch around yield* ` +
                'cannot recover, so let the stop pass.',
            undefined
        );
        throw Object.defineProperty(error, 'cause', { value: e, writable: true, configurable: true });
    }
    throw malformed(
        `A generator flow kept going after ${where} stopped it: a catch swallowed the stop, or a finally ran a ` +
            `step. Nothing can be caught here: ${advice}`,
        undefined
    );
};

/**
 * Builds a flow function from a generator function, which writes `yield* step(effect)` where `async` code writes
 * `await`. Calling the flow function runs the body up to its first step, and the flow it returns is made of ordinary
 * nodes, so it records, replays and tests as a pipeline does. The first execution of the flow takes over that run of
 * the body, and every later one builds the flow again from its input, as calling an `async` function again does. A
 * body that changes its input before its first Command leaves a trace holding the changed input.
 *
 * @param {(input: any) => Generator<any, any, any>} body
 * @returns {(input: any) => Effect}
 */
const effectGen = (body) => {
    if (typeof body !== 'function') {
        throw malformed(
            `effectGen expects a generator function, function* (input) { ... }, got ${describeArgument(body)}.`,
            body
        );
    }
    if (Object.getPrototypeOf(body) === asyncGeneratorFunction) {
        throw malformed(
            'effectGen expects function*, not async function*: get each result with yield* step(command) instead of await.',
            body
        );
    }
    // Checked on the definition rather than the call, so `list.map(flow)`, which also passes an index, still works.
    if (body.length > 1) {
        throw malformed(
            `effectGen's generator function declares ${body.length} parameters, but a flow takes one input: the ` +
                'first value is recorded and the flow is built again from it alone. Pass several values as one ' +
                'object, as in function* ({ batch, limit }) { ... }.',
            body
        );
    }
    /** @param {any} input */
    const build = (input) => {
        const flow = { body, input };
        const run = startRun(flow);
        // Keyed on a copy, as `effectPipe`'s root is, since a body can return a shared object.
        const root = copyRoot(advance(flow, run, null, (g) => g.next()));
        flowInputs.set(root, input);
        const built = { run, position: run.position, state: run.state, claimed: false };
        restarts.set(root, { built, rebuild: () => build(input) });
        return root;
    };
    return build;
};

// #endregion
// #region Configuration

/**
 * What a step hook is told about its step: its name and type, its path in the Effect tree, the attempt at each Retry
 * and the branch at each Parallel on that path, outermost first, a Command's `meta`, the run's context and `flowName`,
 * and `undo: true` for a step run as part of an undo.
 * @typedef {{
 *   name: string,
 *   type: 'Command' | 'Parallel',
 *   path: string,
 *   attempts: number[],
 *   branches: number[],
 *   meta: any,
 *   context: any,
 *   flowName: string,
 *   undo?: true
 * }} StepInfo
 */
/**
 * Wraps one Command, or one Parallel, whose `op` runs the branches and returns the decision, so a hook must call it.
 * Only a replay passes `op` an argument, the recorded decision. `step` is what `stepInfo` builds.
 * @typedef {(op: function, step: StepInfo) => Promise<any>} StepRunner
 */
/** @type StepRunner */
const defaultStepRunner = async (op) => await op();

/**
 * What a run hook is told about its run: its `flowName`, what the flow was called with when `effectPipe` or
 * `effectGen` built it, and the context `Ask` reads.
 * @typedef {{ flowName: string | undefined, initialInput: any, context: any }} RunInfo
 */
/**
 * Wraps one run.
 * @typedef {(op: function, run: RunInfo) => Promise<any>} RunWrapper
 */
/** @type RunWrapper */
const defaultRunWrapper = async (op) => await op();

/** @typedef {(command: CommandState, step: StepInfo) => Promise<any>} CommandInterceptor */
/** @type CommandInterceptor */
const defaultCommandInterceptor = async (command, step) => {};

/**
 * @typedef {{ name: string, path: string, error: unknown }} UndoFailure
 * @typedef {(failure: UndoFailure, context?: any) => Promise<void> | void} UndoFailureListener
 */

/**
 * Hears each decision to start or refuse an undo, as it is made and before a started undo begins. It only observes:
 * it is not awaited and what it returns is ignored, so it cannot delay or change a start. `path` is the decision's.
 * @typedef {{ path: string, started: boolean }} UndoStart
 * @typedef {(start: UndoStart, context?: any) => void} UndoStartListener
 */

/** The hooks a configuration can set. */
const hookNames = ['onStep', 'onRun', 'onBeforeCommand', 'onUndoFailed', 'onUndoStart'];

/**
 * The hooks called with two arguments, each with what it is called with and where the rest of what it is told sits,
 * so a hook declaring a third parameter, which would always be `undefined`, is refused with the shape to use.
 * @type {Record<string, string>}
 */
const twoArgumentHooks = {
    onStep: '(op, step), and step holds its name, type and path',
    onRun: '(op, run), and run holds its flowName, initialInput and context',
    onBeforeCommand: '(command, step), and step holds the context as step.context'
};

/**
 * Describes what was passed where a configuration belongs. A function there is usually one that builds hooks, as
 * `telemetryHooks` does, passed without calling it.
 * @param {any} value
 * @returns {string}
 */
const describeConfiguration = (value) =>
    typeof value === 'function'
        ? 'a function, which usually means one that builds hooks was passed without being called'
        : describeArgument(value);

/**
 * Refuses a key no hook has, such as a misspelt `onstep`, a hook that is not a function, and a two-argument hook that
 * declares more parameters. Only `undefined` leaves a hook unset.
 * @param {any} config
 * @param {string} source - Where it was passed, as the message names it
 * @param {string} prefix - What precedes a hook's name in the message, as in `configureEffect's onStep`
 * @param {string[]} known - The keys it may hold
 */
const checkConfiguration = (config, source, prefix, known) => {
    rejectUnknownOptions(config, source, known);
    for (const name of hookNames) {
        const hook = config[name];
        if (hook !== undefined && typeof hook !== 'function') {
            throw new TypeError(`${prefix}${name} must be a function, got ${describeArgument(hook)}.`);
        }
        const shape = twoArgumentHooks[name];
        if (shape !== undefined && hook !== undefined && hook.length > 2) {
            throw new TypeError(
                `${prefix}${name} declares ${hook.length} parameters, and it is called with two: ${shape}.`
            );
        }
    }
};

/**
 * @typedef {Object} EffectConfiguration
 * @property {StepRunner} [onStep] - Wraps each Command's execution, and each Parallel's branches.
 * @property {RunWrapper} [onRun] - Wraps a whole run once, and is handed the run's context and the flow's input when
 *           `effectPipe` built it.
 * @property {CommandInterceptor} [onBeforeCommand] - Runs before each Command; a throw vetoes it.
 * @property {UndoFailureListener} [onUndoFailed] - Called once for each undo that ends in a Failure, before the next
 *           undo starts. A throw rejects the run.
 * @property {UndoStartListener} [onUndoStart] - Called with each decision to start or refuse an undo, before a started
 *           undo begins. It must be synchronous, and a throw rejects the run.
 */

/**
 * A per-call configuration. With `inherit: true` (the default) its hooks merge over the installed wiring, global
 * outermost; with `inherit: false` that wiring is ignored. `flowName` names the run for `onRun`, and so in traces and
 * spans.
 *
 * @typedef {EffectConfiguration & { inherit?: boolean, flowName?: string }} CallConfiguration
 */

/** @type {EffectConfiguration[]} */
let layers = [];

/**
 * The installed layers merged into one configuration. A slot no layer defines is absent, and `interpret` picks the
 * library default for it.
 * @type {EffectConfiguration}
 */
let globalConfig = {};

/** Recomputes the effective wiring from the installed layers, earlier layers outermost. */
const applyLayers = () => {
    globalConfig = chainHooks(...layers);
};

/**
 * Adds a layer of global hooks and returns a function that removes it, wherever it sits by then. Layers merge as
 * configurations passed to one call do, so these are the same:
 *
 *     configureEffect(telemetryHooks(), recordingHooks({ sink }));
 *     configureEffect(telemetryHooks()); configureEffect(recordingHooks({ sink }));
 *
 * A call with no arguments removes every layer. A call whose arguments are all `undefined`, as in
 * `configureEffect(flag ? hooks : undefined)`, adds and removes nothing.
 *
 * @param {...(EffectConfiguration | undefined)} configs - Configurations merged into one layer, outermost first
 * @returns {() => void} Removes the layer this call added; a second call does nothing
 */
const configureEffect = (...configs) => {
    if (configs.length === 0) {
        layers = [];
        applyLayers();
        return () => {};
    }
    const present = configs.filter((config) => config !== undefined);
    // Before installing anything, so a refused call leaves the wiring untouched.
    present.forEach((config) => {
        if (!isOptionsObject(config)) {
            throw new TypeError(`configureEffect expects configuration objects, got ${describeConfiguration(config)}.`);
        }
        checkConfiguration(config, 'configureEffect', "configureEffect's ", hookNames);
    });
    if (present.length === 0) return () => {};
    const layer = chainHooks(...present);
    layers = [...layers, layer];
    applyLayers();
    return () => {
        if (!layers.includes(layer)) return;
        layers = layers.filter((l) => l !== layer);
        applyLayers();
    };
};

/**
 * How a step or a run an `observer` watched ended: `result`, or `error` when `threw` is `true`, and how long it took.
 * @typedef {{ threw: false, result: any, durationMs: number } | { threw: true, error: any, durationMs: number }} WatchedEnd
 */

/**
 * @typedef {Object} ObserverListeners
 * @property {(step: StepInfo) => unknown} [onStepStart] - Told of each Command and Parallel just before it runs
 * @property {(step: StepInfo, end: WatchedEnd) => unknown} [onStepEnd] - Told of each Command and Parallel as it ends
 * @property {(run: RunInfo, end: WatchedEnd) => unknown} [onRunEnd] - Told of each run as it ends
 * @property {(failure: UndoFailure, context: any) => unknown} [onUndoFailed] - Told of each undo that failed, and
 *           awaited, so an alert is sent before the run returns
 * @property {(error: unknown, source: { listener: string, context: any }) => unknown} onError - Told what a listener
 *           threw or rejected with
 */

/**
 * Builds hooks for logging, metrics and alerts, for `configureEffect` or one `runEffect` call. They only watch: what
 * a listener throws goes to `onError`, never to the run, where a throw from an `onStep` hook would reject the run and
 * leave its undos unrun.
 *
 * @param {ObserverListeners} listeners
 * @returns {EffectConfiguration}
 */
const observer = (listeners) => {
    checkOptions(listeners, 'observer', {
        onStepStart: [isFunction, 'a function'],
        onStepEnd: [isFunction, 'a function'],
        onRunEnd: [isFunction, 'a function'],
        onUndoFailed: [isFunction, 'a function'],
        onError: [isFunction, 'a function']
    });
    const { onStepStart, onStepEnd, onRunEnd, onUndoFailed, onError } = listeners ?? {};
    if (onError === undefined) {
        throw new TypeError(
            'observer needs onError, a function given what a listener throws, since the run goes on without a sign of it.'
        );
    }
    /** Calls a listener. The promise it returns, if any, never rejects. */
    const tell = (
        /** @type {string} */ listener,
        /** @type {any} */ context,
        /** @type {() => unknown} */ call,
        /** @type {(error: unknown) => unknown} */ failed = (error) =>
            // What `onError` itself throws has nowhere to go.
            tell(
                'onError',
                context,
                () => onError(error, { listener, context }),
                () => {}
            )
    ) => {
        try {
            const returned = call();
            return returned instanceof Promise ? returned.catch(failed) : undefined;
        } catch (error) {
            return failed(error);
        }
    };
    /** Runs what a hook wraps, and says how it ended without waiting for whoever is told. */
    const watched = async (/** @type {function} */ op, /** @type {(end: WatchedEnd) => void} */ ended) => {
        const started = performance.now();
        let result;
        try {
            result = await op();
        } catch (error) {
            ended({ threw: true, error, durationMs: millisecondsSince(started) });
            throw error;
        }
        ended({ threw: false, result, durationMs: millisecondsSince(started) });
        return result;
    };
    return {
        onStep:
            (onStepStart || onStepEnd) &&
            ((op, step) => {
                if (onStepStart) void tell('onStepStart', step.context, () => onStepStart(step));
                if (!onStepEnd) return op();
                return watched(op, (end) => void tell('onStepEnd', step.context, () => onStepEnd(step, end)));
            }),
        onRun:
            onRunEnd &&
            ((op, run) => watched(op, (end) => void tell('onRunEnd', run.context, () => onRunEnd(run, end)))),
        onUndoFailed:
            onUndoFailed &&
            (async (failure, context) => {
                await tell('onUndoFailed', context, () => onUndoFailed(failure, context));
            })
    };
};

/**
 * The time since a `performance.now()`, in milliseconds rounded to microseconds.
 * @param {number} started
 * @returns {number}
 */
const millisecondsSince = (started) => Math.round((performance.now() - started) * 1000) / 1000;

/**
 * Merges configurations into one, the first given outermost. `onStep` and `onRun` nest around `op`, and
 * `onBeforeCommand` interceptors run in order, the first to throw vetoing the Command, `onUndoFailed` listeners
 * run in order, each awaited, and `onUndoStart` listeners run in order, none awaited. A hook no configuration
 * defines is left unset.
 *
 * @param {...(EffectConfiguration | undefined)} configs - Configurations to merge, outermost first
 * @returns {EffectConfiguration}
 */
const chainHooks = (...configs) => {
    const present = (/** @type {string} */ key) =>
        configs
            .filter(Boolean)
            .map((c) => /** @type {any} */ (c)[key])
            .filter(Boolean);

    /** @type {EffectConfiguration} */
    const merged = {};
    const steps = /** @type {StepRunner[]} */ (present('onStep'));
    const runs = /** @type {RunWrapper[]} */ (present('onRun'));
    const interceptors = /** @type {CommandInterceptor[]} */ (present('onBeforeCommand'));

    if (steps.length) {
        merged.onStep = steps.reduceRight((inner, outer) => (op, step) => outer(() => inner(op, step), step));
    }
    if (runs.length) {
        merged.onRun = runs.reduceRight((inner, outer) => (op, run) => outer(() => inner(op, run), run));
    }
    if (interceptors.length) {
        merged.onBeforeCommand = async (command, step) => {
            for (const intercept of interceptors) await intercept(command, step);
        };
    }
    const listeners = /** @type {UndoFailureListener[]} */ (present('onUndoFailed'));
    if (listeners.length) {
        merged.onUndoFailed = async (failure, context) => {
            for (const listen of listeners) await listen(failure, context);
        };
    }
    const startListeners = /** @type {UndoStartListener[]} */ (present('onUndoStart'));
    if (startListeners.length) {
        merged.onUndoStart = (start, context) => {
            for (const listen of startListeners) {
                const returned = /** @type {unknown} */ (listen(start, context));
                // Nothing awaits it, so an async listener's error would be lost as an unhandled rejection.
                if (isThenable(returned)) {
                    if (returned instanceof Promise) returned.catch(() => {});
                    throw new TypeError(
                        `An onUndoStart listener returned ${describeArgument(returned)}. It must be synchronous, ` +
                            'since nothing awaits it.'
                    );
                }
            }
        };
    }
    return merged;
};

// #endregion
// #region Running flows

/**
 * The Failure a cancelled `Parallel` branch stops with, named so it is never mistaken for the failure that
 * triggered the cancellation.
 * @returns {FailureState}
 */
const cancelledBranch = () =>
    Failure(Object.assign(new Error('Parallel branch cancelled.'), { name: 'ParallelCancelled' }));

/**
 * Which branch, if any, cancelled a Parallel, how many branches it had, and whether it was settled; `branch: null`
 * means an enclosing Parallel did. Timing decides it, so it is recorded as the Parallel's own step for a replay to hand
 * back, and the count and `settled` let a replay see a branch added or removed and the option changed. `threw` says a
 * branch threw, which marked the scope, so a replay stops no generator flow there, as production did not once the
 * throw came. `failed` lists, in array order, the branches of a settled Parallel whose Failure `next` gets, so a hook
 * or the flight recorder sees a batch whose items failed; it is absent when none did, and a replay does not check it. `cut`, on a batch `stopIf` stopped, holds the
 * path of each step the stop kept from starting, since `next` gets those branches' outcomes, and one that would have run
 * no Command leaves a trace nothing to tell a replay it was cancelled. `asked` lists the branches `stopIf` was asked
 * about, in the order it was, so a replay asks in that order and one that keeps a count reaches the same answer.
 * @typedef {{ cancelled: false, branches: number, settled?: boolean, failed?: number[], asked?: number[] }
 *   | { cancelled: true, branch: number | null, branches: number, settled?: boolean, threw?: true, failed?: number[], asked?: number[], cut?: string[] }
 * } ParallelDecision
 */

/**
 * What running a Parallel's branches produced: each branch's outcome in array order, the decision, and the first
 * error a branch threw, which the Parallel rethrows once its step has returned the decision.
 * @typedef {{
 *   results: (SuccessState | FailureState | IoFaultState)[],
 *   decision: ParallelDecision,
 *   thrown: { error: unknown } | undefined
 * }} BranchRun
 */

/**
 * @param {any} branch
 * @param {number} count - How many branches the Parallel has
 * @returns {boolean}
 */
const isBranchIndex = (branch, count) => Number.isInteger(branch) && branch >= 0 && branch < count;

/**
 * Names a number of branches, for a message.
 * @param {number} count
 * @returns {string}
 */
const branchCount = (count) => (count === 1 ? '1 branch' : `${count} branches`);

/**
 * Reads a recorded decision, or `undefined` for anything that is not one, which replays the Parallel by timing.
 * @param {any} value
 * @param {number} branches - How many branches the Parallel has, so a stale branch index is refused too
 * @returns {ParallelDecision | undefined}
 */
const asDecision = (value, branches) => {
    if (!isObject(value)) return undefined;
    const { asked, branch } = value;
    const asksKnown = Array.isArray(asked) && asked.every((i) => isBranchIndex(i, branches));
    if (value.cancelled === false) return { cancelled: false, branches, ...(asksKnown && { asked }) };
    if (value.cancelled !== true) return undefined;
    if (branch !== null && !isBranchIndex(branch, branches)) return undefined;
    /** @type {ParallelDecision} */
    const decision = { cancelled: true, branch, branches };
    if (value.threw === true) decision.threw = true;
    if (Array.isArray(value.cut)) decision.cut = value.cut;
    // The branch that stopped the batch is the last one asked about, so a list that ends elsewhere is not one.
    if (asksKnown && asked[asked.length - 1] === branch) decision.asked = asked;
    return decision;
};

/**
 * Marks a step a replay reached that production never ran, in a branch a recorded decision cancelled. Only
 * `resolveByPath` raises it. `runCommand` and `runParallel` catch it and stop the branch there, as production did, and
 * `replayHook`'s `undoDecision` catches it and refuses the undo.
 */
const replayCut = Symbol('pure-effect.replayCut');

/**
 * @param {string} path
 * @returns {Error}
 */
const replayCutError = (path) =>
    Object.defineProperty(
        asHarnessError(new Error(`Replay stopped a cancelled Parallel branch at path '${path}'.`)),
        replayCut,
        { value: true }
    );

/**
 * Cancellation scopes a branch's throw aborted, and the scopes linked under them. Under one, `stopAt` stops no
 * generator flow and `mayStartUndo` starts no undo, since the throw rejects the run.
 * @type {WeakSet<AbortSignal>}
 */
const thrownScopes = new WeakSet();

/**
 * A cancellation scope for one Parallel, linked to the enclosing one so cancellation nests.
 * @param {AbortSignal} [signal] - The enclosing Parallel's signal, if any
 * @returns {{ scope: AbortController, unlink: () => void }}
 */
const linkedScope = (signal) => {
    const scope = new AbortController();
    const inheritThrow = () => {
        if (signal && thrownScopes.has(signal)) thrownScopes.add(scope.signal);
    };
    inheritThrow();
    const relay = () => {
        inheritThrow();
        scope.abort();
    };
    if (signal) {
        if (signal.aborted) relay();
        else signal.addEventListener('abort', relay, { once: true });
    }
    const unlink = () => {
        if (signal) signal.removeEventListener('abort', relay);
    };
    return { scope, unlink };
};

/**
 * Awaits every task, with at most `limit` in flight. Workers pull by index, so results land where the caller put
 * the effect rather than where it finished, which keeps trace paths stable.
 * @param {(() => Promise<void>)[]} tasks
 * @param {number} [limit]
 * @returns {Promise<void>}
 */
const runBounded = async (tasks, limit) => {
    if (!limit || limit >= tasks.length) {
        await Promise.all(tasks.map((task) => task()));
        return;
    }
    let cursor = 0;
    const worker = async () => {
        for (let i = cursor++; i < tasks.length; i = cursor++) await tasks[i]();
    };
    await Promise.all(Array.from({ length: limit }, worker));
};

/**
 * What a segment of a path opened. A path names a step by the positions that lead to it: `0p1/2r0/1` is the step at
 * position 1, in attempt 0 of the Retry at position 2, in branch 1 of the Parallel at position 0. Its last segment is
 * the step itself: a Command's position, a Parallel's decision (`2p`), or an undo's start decision (`2s1`).
 * @typedef {'Command' | 'Branch' | 'Decision' | 'Attempt' | 'Fallback' | 'UndoStep' | 'Undo' | 'UndoStart'} SegmentKind
 */

/**
 * One segment of a path: its text, the prefix before it, the position of its node, which is `at` and `step` together,
 * what it opened, and its number, which is the branch, the attempt or the deciding boundary's depth.
 * @typedef {{
 *   text: string,
 *   at: string,
 *   node: string,
 *   step: number,
 *   kind: SegmentKind,
 *   n: number | undefined
 * }} PathSegment
 */

/**
 * A segment's grammar, the one place it is written: a position, then `p` and a branch (or nothing, for a Parallel's
 * decision), `r` and an attempt, `rf` for a fallback, `d` for an Undo's step, `u` for its undo, or `s` and a depth
 * for an undo's start decision. `execute`, `runRetry`, `runParallel` and `decideStart` write the segments.
 */
const segmentFormat = /^(\d+)(?:p(\d*)|r(\d+)|(rf)|([du])|s(\d+))?$/;

/**
 * Reads a path into its segments. Every reading of a path in this file goes through it, so the format changes in one
 * place. A path not in the format, as a hand-built trace can hold, gives none, so it is never judged by its shape.
 * @param {string} path
 * @returns {PathSegment[]}
 */
const segmentsOf = (path) => {
    /** @type {PathSegment[]} */
    const segments = [];
    let at = '';
    for (const text of path.split('/')) {
        const match = segmentFormat.exec(text);
        if (!match) return [];
        const [, step, branch, attempt, fallback, undo, depth] = match;
        /** @type {SegmentKind} */
        let kind = 'Command';
        if (branch !== undefined) kind = branch ? 'Branch' : 'Decision';
        else if (attempt) kind = 'Attempt';
        else if (fallback) kind = 'Fallback';
        else if (undo) kind = undo === 'd' ? 'UndoStep' : 'Undo';
        else if (depth) kind = 'UndoStart';
        const number = branch || attempt || depth;
        segments.push({
            text,
            at,
            node: `${at}${step}`,
            step: Number(step),
            kind,
            n: number ? Number(number) : undefined
        });
        at += `${text}/`;
    }
    return segments;
};

/**
 * The number of each segment of `kind` along a path, in order: the branches along it, or the attempts. A fallback is
 * not an attempt, so it gives none.
 * @param {string | undefined} path
 * @param {'Branch' | 'Attempt'} kind
 * @returns {number[]}
 */
const numbersAlong = (path, kind) =>
    typeof path === 'string'
        ? segmentsOf(path).flatMap((segment) => (segment.kind === kind ? [/** @type {number} */ (segment.n)] : []))
        : [];

/**
 * The branch taken at each Parallel along a path, outermost first: `2p16/1r0/0` gives `[16]`, and `0p1/3p0/0` gives
 * `[1, 0]`. `runParallel` opens the `p` segments these are read from, as it does for `nodesAlong`.
 * @param {string | undefined} path
 * @returns {number[]}
 */
const branchesOf = (path) => numbersAlong(path, 'Branch');

/**
 * Whether a path runs inside an undo: one of its segments is an undo, which `rollback` opens for each.
 * @param {string} path
 * @returns {boolean}
 */
const insideUndo = (path) => segmentsOf(path).some((segment) => segment.kind === 'Undo');

/**
 * What a step hook is told about the step at `path`: its name and type, the path, the attempt at each Retry along it,
 * outermost first and 0 for a first try, from the `r` segments `runRetry` opens, the branches, the Command's `meta`,
 * the run's context and `flowName`, so a hook can tell which request and flow a step belongs to, and `undo: true` inside
 * an undo (the key is absent otherwise).
 * @param {Runtime} runtime
 * @param {string} name
 * @param {'Command' | 'Parallel'} type
 * @param {string} path
 * @param {any} [meta]
 * @returns {StepInfo}
 */
const stepInfo = ({ context, flowName }, name, type, path, meta) => {
    const info = {
        name,
        type,
        path,
        attempts: numbersAlong(path, 'Attempt'),
        branches: branchesOf(path),
        meta,
        context,
        flowName
    };
    return insideUndo(path) ? { ...info, undo: true } : info;
};

/** The longest wait `setTimeout` can hold, about 24.8 days; a longer one fires at once. */
const longestWait = 2 ** 31 - 1;

/**
 * Sleeps, but stops early when the branch is cancelled. Resolves either way; the caller's abort check turns a
 * cancelled wait into a Failure. A wait longer than `setTimeout` can hold is capped there.
 *
 * @param {number} requested - Milliseconds
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
const delayFor = (requested, signal) =>
    new Promise((resolve) => {
        const ms = Math.min(requested, longestWait);
        if (!signal) {
            callAfter(resolve, ms);
            return;
        }
        // A listener added to an aborted signal never runs, and a Retry often backs off on a signal that has already
        // fired.
        if (signal.aborted) {
            resolve();
            return;
        }
        const onAbort = () => {
            cancel();
            resolve();
        };
        const cancel = callAfter(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });

/**
 * Calls `fn` after `ms`, and returns a function that cancels the call. A wait of 0 ms takes `setImmediate` where the
 * runtime has one, since Node holds a timer of 0 ms for a millisecond, which every retry of a replay would wait. Both
 * let everything already under way run first, so the other branches of a Parallel run on during the wait.
 *
 * @param {() => void} fn
 * @param {number} ms
 * @returns {() => void}
 */
const callAfter = (fn, ms) => {
    if (ms === 0 && typeof setImmediate === 'function') {
        const immediate = setImmediate(fn);
        return () => clearImmediate(immediate);
    }
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
};

/**
 * What every part of the interpreter needs from one run: the context `Ask` reads, whether retries wait, and the two
 * hooks a step calls, resolved from the installed wiring and the call's own configuration. `noContext` and `unnamed` are
 * set only by `replayEffect`: they build the fault an `Ask` raises in a replay with no context, and the one a Command
 * with no name raises in any replay. `undoDecision`, set only by `replayEffect` too, answers each decision to start an
 * undo from the record. `cuts` holds the path of each step a cancellation kept from starting, which `isCut` fills in a
 * live run, and `runBranches` in a replay, from the decision of a batch `stopIf` stopped.
 * @typedef {{
 *   context: any,
 *   flowName: string,
 *   fastRetry: boolean,
 *   noContext: (() => Error) | undefined,
 *   unnamed: ((path: string) => Error) | undefined,
 *   onStep: StepRunner,
 *   onBeforeCommand: CommandInterceptor,
 *   onUndoFailed: UndoFailureListener | undefined,
 *   onUndoStart: UndoStartListener | undefined,
 *   undoDecision: UndoDecision | undefined,
 *   undoSteps: Map<string, UndoSteps>,
 *   cuts: Set<string>
 * }} Runtime
 */

/**
 * The interpreter, which `runEffect` and `replayEffect` share, so a replay cannot drift from a run. Only a replay
 * sets `fastRetry`, which waits no time between retry attempts, `noContext`, `unnamed` and `undoDecision`.
 *
 * @param {Effect} effect
 * @param {any} [context]
 * @param {CallConfiguration} [callConfig]
 * @param {boolean} [fastRetry]
 * @param {() => Error} [noContext]
 * @param {(path: string) => Error} [unnamed]
 * @param {UndoDecision} [undoDecision]
 * @returns {Promise<SuccessState | FailureState>}
 */
const interpret = async (
    effect,
    context = {},
    callConfig = {},
    fastRetry = false,
    noContext = undefined,
    unnamed = undefined,
    undoDecision = undefined
) => {
    if (!isOptionsObject(callConfig)) {
        throw new TypeError(`runEffect's callConfig must be an object, got ${describeConfiguration(callConfig)}.`);
    }
    checkConfiguration(callConfig, "runEffect's callConfig", 'callConfig.', [...hookNames, 'inherit', 'flowName']);
    // An Ask would read its fields off a number or a string as undefined.
    if (!isContext(context)) {
        throw new TypeError(`runEffect's context must be an object, got ${describeArgument(context)}.`);
    }
    const { inherit = true, flowName = '', ...local } = callConfig;
    // Not coerced, so `'false'` cannot inherit everything.
    if (typeof inherit !== 'boolean') {
        throw new TypeError(`callConfig.inherit must be true or false, got ${describeArgument(inherit)}.`);
    }
    if (!isString(flowName)) {
        throw new TypeError(`callConfig.flowName must be a string, got ${describeArgument(flowName)}.`);
    }
    const base = inherit ? globalConfig : {};
    const resolved = Object.keys(local).length ? chainHooks(base, local) : base;
    /** @type {Runtime} */
    const runtime = {
        context,
        flowName,
        fastRetry,
        noContext,
        unnamed,
        onStep: resolved.onStep || defaultStepRunner,
        onBeforeCommand: resolved.onBeforeCommand || defaultCommandInterceptor,
        onUndoFailed: resolved.onUndoFailed,
        onUndoStart: resolved.onUndoStart,
        undoDecision,
        undoSteps: new Map(),
        cuts: new Set()
    };
    const onRun = resolved.onRun || defaultRunWrapper;
    const calls = trackCalls(async () => {
        // The run is the outermost boundary: a run that fails runs the undos left on its list, and one that succeeds
        // drops them. A throw passes straight out, so a rejected run undoes nothing.
        /** @type {UndoEntry[]} */
        const undos = [];
        const result = await execute(runtime, effect, undefined, '', undos);
        if (result.type !== 'Success') await rollback(runtime, undos, undefined, undefined, '');
        // An I/O fault becomes a plain Failure here, where every outcome leaves.
        return asOutcome(result);
    });
    const returned = await onRun(calls.op, { flowName, initialInput: flowInputs.get(effect), context });
    if (isOutcome(returned)) return returned;
    // As with onStep, a hook that returned while the run went on is judged once the run has finished.
    const unwaited = calls.running;
    if (unwaited) await calls.latest;
    throw new TypeError(
        `An onRun hook returned ${describeArgument(returned)}${unwaited ? ' before op had finished' : ''}, ` +
            "not the run's outcome. A hook has to await op() and return what it returns."
    );
};

/**
 * Tells the generator flows waiting on `node` that it stopped the flow, innermost first. The other end of the
 * protocol is `chain`, which keeps the listeners on each node it copies. Returns `result`, for a `return` to pass on.
 * Under a scope a throw cancelled it tells none, since the run is about to reject and a `catch` could hide why.
 *
 * @param {Effect} node
 * @param {SuccessState | FailureState | IoFaultState} result
 * @param {AbortSignal | undefined} signal
 * @returns {SuccessState | FailureState | IoFaultState}
 */
const stopAt = (node, result, signal) => {
    if (signal && thrownScopes.has(signal)) return result;
    stopListeners.get(node)?.forEach((listener) => listener(node));
    return result;
};

/**
 * Whether a cancellation keeps the step at `path` from starting. A live run asks the signal and notes the path; in a
 * replay nothing cancels, so the paths a recorded decision named answer.
 * @param {Runtime} runtime
 * @param {AbortSignal | undefined} signal
 * @param {string} path
 * @returns {boolean}
 */
const isCut = (runtime, signal, path) => {
    if (signal?.aborted) runtime.cuts.add(path);
    return runtime.cuts.has(path);
};

/**
 * `stopAt` for a node a cancellation skipped, which also tells the generator flows built inside a skipped `Retry` or
 * `Parallel`, innermost first, since each body ran up to its first step as it was built.
 *
 * @param {Effect} node
 * @param {SuccessState | FailureState | IoFaultState} result
 * @param {AbortSignal | undefined} signal
 * @returns {SuccessState | FailureState | IoFaultState}
 */
const stopSkipped = (node, result, signal) => {
    // A generator flow another execution took over, or a test walked, is not this one's to stop.
    const restart = restarts.get(node);
    if (restart && !takeBuiltRun(restart.built)) return result;
    if (node.type === 'Retry' || node.type === 'Undo') stopSkipped(node.effect, result, signal);
    if (node.type === 'Parallel') node.effects.forEach((branch) => stopSkipped(branch, result, signal));
    return stopAt(node, result, signal);
};

/**
 * Takes over the run a generator flow made as it was built, if nothing has: no execution took it over, and no test
 * walked it on from where it was built.
 * @param {BuiltRun} built
 * @returns {boolean} Whether the run was free
 */
const takeBuiltRun = (built) => {
    const free = !built.claimed && built.run.position === built.position && built.run.state === built.state;
    built.claimed = true;
    if (free) built.run.owned = true;
    return free;
};

/**
 * The node to run in place of `eff`: `eff` itself, unless it is a generator flow's root whose built run is taken, when
 * it is the flow built again from its input. The other end is `restarts`, which `effectGen` fills.
 * @param {Effect} eff
 * @returns {Effect}
 */
const ownRun = (eff) => {
    const restart = restarts.get(eff);
    return restart && !takeBuiltRun(restart.built) ? restart.rebuild() : eff;
};

/**
 * Whether a boundary under `signal` may start an undo, live. A cancelled branch starts none, and neither does one whose
 * scope a throw marked, since the run is about to reject.
 *
 * @param {AbortSignal | undefined} signal
 * @returns {boolean}
 */
const mayStartUndo = (signal) => !signal || (!signal.aborted && !thrownScopes.has(signal));

/**
 * How a replay decides whether a boundary starts an undo, from its record, given the decision's step, to which it
 * gives its `index`, and the live decision. Synchronous, so nothing runs between the decision and the start.
 * @typedef {(step: Omit<ReplayStep, 'index'>, live: boolean) => boolean} UndoDecision
 */

/**
 * Decides whether the boundary at `boundary` starts the undo of `entry`, and tells `onUndoStart`: live, from the scope,
 * and in a replay from the record (`undoDecision`). The caller starts a started undo in the same synchronous moment, so
 * no cancellation lands between the decision and the start. A refused undo is decided again by each boundary around
 * it, so the decision's path is the Undo's step path with `s` and the deciding boundary's depth, the number of segments
 * in its path: `0p1/0s2` is decided at `0p1/0d/`.
 *
 * @param {Runtime} runtime
 * @param {AbortSignal | undefined} signal
 * @param {UndoEntry} entry
 * @param {string} boundary - The path prefix of the boundary that decides
 * @returns {boolean} Whether the undo starts
 */
const decideStart = (runtime, signal, entry, boundary) => {
    const path = `${entry.path.slice(0, -'u/'.length)}s${boundary.split('/').length - 1}`;
    const live = mayStartUndo(signal);
    const started = runtime.undoDecision
        ? runtime.undoDecision(
              { name: 'Undo', type: 'UndoStart', path, branches: branchesOf(path), live: live ? 'started' : 'refused' },
              live
          )
        : live;
    runtime.onUndoStart?.({ path, started }, runtime.context);
    return started;
};

/**
 * Runs a boundary's undos, latest first, one at a time. Each undo is a boundary of its own: if it fails, the undos
 * inside it run, and the others still run. A throw from an undo's own code, or an undo that returns no Effect, is a
 * bug, so it rejects the run at once and leaves the undos not yet run. An undo `decideStart` refuses goes to
 * `handOn` unrun, placed so the boundary that runs it there keeps the order it would have run in here.
 *
 * @param {Runtime} runtime
 * @param {UndoEntry[]} list - Emptied as it runs
 * @param {AbortSignal | undefined} signal
 * @param {UndoEntry[] | undefined} handOn - Where an entry this boundary may not start goes
 * @param {string} boundary - This boundary's path prefix, whose depth each decision's path carries
 * @param {FailureState} [failure] - An Undo's failed step, rolled back here: `list[0]` is its own entry, handed the
 *        failure only if the first undo starts, so a unit handed on unstarted goes with its `failure` unset
 * @returns {Promise<void>}
 */
const rollback = async (runtime, list, signal, handOn, boundary, failure) => {
    // `handOn` runs latest first, so each refused entry goes in below the ones refused before it.
    const at = handOn?.length ?? 0;
    const unit = failure && list[0];
    let first = true;
    for (let entry = list.pop(); entry; entry = list.pop()) {
        const started = decideStart(runtime, signal, entry, boundary);
        if (unit && first && started) unit.failure = failure;
        first = false;
        if (!started) {
            handOn?.splice(at, 0, entry);
            continue;
        }
        /** @type {UndoEntry[]} */
        const nested = [];
        const undo = asEffect(entry.undo(entry.value, entry.failure), "Undo's undo");
        // `noteUndoStep` records each Command the undo runs forward, so a failed undo is named after the last one that
        // failed in it, or else the last one it ran.
        runtime.undoSteps.set(entry.path, { last: 'undo', failed: new Map() });
        /** @type {string | undefined} */
        let name;
        const done = await execute(runtime, undo, undefined, entry.path, nested).finally(() => {
            const steps = runtime.undoSteps.get(entry.path);
            name = steps && ([...steps.failed.values()].at(-1) ?? steps.last);
            runtime.undoSteps.delete(entry.path);
        });
        if (done.type !== 'Success') {
            /** @type {UndoEntry[]} */
            const refused = [];
            await rollback(runtime, nested, signal, refused, entry.path);
            handOn?.splice(at, 0, ...refused);
            await runtime.onUndoFailed?.(
                { name: name ?? 'undo', path: entry.path, error: /** @type {FailureState} */ (asOutcome(done)).error },
                runtime.context
            );
        }
    }
};

/**
 * Walks a subtree until it reaches a Success, a Failure or an I/O fault. Every node but `Ask` runs in its
 * own function, which returns a Success carrying the value for the node's `next`, or what stops the subtree.
 *
 * @param {Runtime} runtime
 * @param {Effect} eff
 * @param {AbortSignal} [signal] - Cancellation for this subtree, set for `Parallel` branches.
 * @param {string} [path] - This subtree's prefix. Each `Parallel` branch and `Retry` attempt opens its own, so
 *        a path depends only on the tree's shape, never on the order branches finish in.
 * @param {UndoEntry[]} [undos] - The list of the boundary this subtree runs in, which each `Undo` that succeeds joins
 * @returns {Promise<SuccessState | FailureState | IoFaultState>}
 */
const execute = async (runtime, eff, signal, path = '', undos = []) => {
    let step = 0;
    /** @type {Effect | undefined} The node whose `next` returned `eff`, which an error names. */
    let from;
    while (isPending(eff)) {
        // A Command already in flight cannot be stopped, but the next one never starts.
        if (isCut(runtime, signal, `${path}${step}`)) return stopSkipped(eff, cancelledBranch(), signal);
        const own = ownRun(eff);
        if (own !== eff) {
            eff = own;
            continue;
        }
        if (eff.type === 'Ask') {
            // A replay with no context would hand the flow an empty one; `replayEffect` sets `noContext`.
            if (runtime.noContext) throw runtime.noContext();
            from = eff;
            eff = eff.next(runtime.context);
            continue;
        }
        const stepPath = `${path}${step++}`;
        if (eff.type === 'Undo') {
            // The step is a boundary: the Undos inside it register on `own`.
            /** @type {UndoEntry} */
            const entry = { path: `${stepPath}u/`, undo: eff.undo, value: undefined, failure: undefined };
            /** @type {UndoEntry[]} */
            const own = [];
            const done = await execute(runtime, eff.effect, signal, `${stepPath}d/`, own);
            if (done.type === 'Success') {
                // Once the step has succeeded, its own undo stands in for the undos inside it.
                entry.value = done.value;
                undos.push(entry);
                from = eff;
                eff = eff.next(done.value);
                continue;
            }
            const failure = /** @type {FailureState} */ (asOutcome(done));
            // A step that threw is undone too, since the call may have gone through. A cancelled branch starts no
            // undo, so a unit whose first undo is refused goes to `undos` unrun, its `failure` left unset.
            await rollback(runtime, [entry, ...own], signal, undos, `${stepPath}d/`, failure);
            return stopAt(eff, done, signal);
        }
        const outcome =
            eff.type === 'Retry'
                ? await runRetry(runtime, eff, signal, stepPath, undos)
                : eff.type === 'Parallel'
                  ? await runParallel(runtime, eff, signal, stepPath, undos)
                  : await runCommand(runtime, eff, signal, stepPath);
        if (outcome.type !== 'Success') return stopAt(eff, outcome, signal);
        // Outside every catch: `next` and the pure steps it reaches are code, not I/O, so a throw there
        // rejects the run.
        from = eff;
        eff = eff.next(outcome.value);
        // A Command whose `next` refused its answer failed as surely as one that threw.
        if (from.type === 'Command' && eff?.type === 'Failure') {
            noteUndoStep(runtime, stepPath, commandName(from), 'failed');
        }
    }
    if (isOutcome(eff)) return eff;
    throw effectTypeError(eff, from ? nextOf(from) : 'The flow');
};

/**
 * How long a Retry waits before `attempt`: its `delay` grown by `backoff`, or what a `delay` function returns for
 * what the last attempt threw. The function is the caller's code and no I/O, so a throw from it rejects the run, as
 * an answer that is no wait does.
 * @param {{ delay: number | ((error: any, attempt: number) => number), backoff: number }} opts
 * @param {any} lastError
 * @param {number} attempt
 * @returns {number}
 */
const retryWait = ({ delay, backoff }, lastError, attempt) => {
    if (typeof delay !== 'function') return delay * Math.pow(backoff, attempt - 1);
    const wait = delay(lastError, attempt);
    if (isFiniteNonNegative(wait)) return wait;
    throw malformed(
        `Retry's delay function must return a finite number of 0 or more, and it returned ${describeValue(wait)} ` +
            `before attempt ${attempt}.`,
        wait
    );
};

/**
 * Whether a Retry tries again after `lastError`: what its `retryIf` says, and yes without one. The function is the
 * caller's code and no I/O, so a throw from it rejects the run, as an answer that is neither true nor false does: a
 * forgotten `return` would otherwise read as giving up.
 * @param {((error: any, attempt: number) => boolean) | undefined} retryIf
 * @param {any} lastError
 * @param {number} attempt - The attempt about to run
 * @returns {boolean}
 */
const retriesAfter = (retryIf, lastError, attempt) => {
    if (typeof retryIf !== 'function') return true;
    const again = retryIf(lastError, attempt);
    if (typeof again === 'boolean') return again;
    throw malformed(
        `Retry's retryIf must return true or false before attempt ${attempt}, and it returned ${describeValue(again)}.`,
        again
    );
};

/**
 * Whether a settled Parallel stops on a branch's failure: what its `stopIf` says, and no without one. As with
 * `retryIf`, a throw from it rejects the run, as an answer that is neither true nor false does.
 * @param {((error: any, index: number) => boolean) | undefined} stopIf
 * @param {any} error
 * @param {number} index - The branch that failed
 * @returns {boolean}
 */
const stopsBatch = (stopIf, error, index) => {
    if (typeof stopIf !== 'function') return false;
    const stop = stopIf(error, index);
    if (typeof stop === 'boolean') return stop;
    throw malformed(
        `Parallel's stopIf must return true or false for branch ${index}'s failure, and it returned ` +
            `${describeValue(stop)}.`,
        stop
    );
};

/**
 * Runs a Retry's wrapped tree until it succeeds, runs out of attempts or its `retryIf` gives up, then its fallback if
 * it has one.
 * Each attempt opens its own path prefix, and so does the fallback.
 * Each attempt is a boundary with its own undo list: one that fails is undone before the Failure or the Retry's next
 * move, and only a successful one hands its undos to `undos`. The fallback registers straight into `undos`.
 *
 * @param {Runtime} runtime
 * @param {RetryState} retry
 * @param {AbortSignal | undefined} signal
 * @param {string} stepPath
 * @param {UndoEntry[]} undos
 * @returns {Promise<SuccessState | FailureState | IoFaultState>}
 */
const runRetry = async (runtime, retry, signal, stepPath, undos) => {
    const given = Object.entries(retry.options ?? {}).filter(([, value]) => value !== undefined);
    const opts = /** @type {typeof defaultRetryOptions & RetryState['options']} */ ({
        ...defaultRetryOptions,
        ...Object.fromEntries(given)
    });
    const { retries, onExhausted, retryIf } = opts;
    let lastError;
    // How many retries were made: `retries`, unless `retryIf` gave up sooner.
    let made = 0;
    for (let attempt = 0; attempt <= retries; attempt++) {
        // `fastRetry` waits for no time rather than skipping the wait, so branches replayed by timing still
        // interleave.
        // A cancelled branch waits for nothing, so its delay function is not asked.
        if (attempt > 0 && !signal?.aborted) {
            await delayFor(runtime.fastRetry ? 0 : retryWait(opts, lastError, attempt), signal);
        }
        // After the wait, so a branch cancelled mid-backoff makes no further attempt.
        if (isCut(runtime, signal, `${stepPath}r${attempt}/`)) return cancelledBranch();
        // The attempt's number in the path is what `stepInfo` hands a step hook.
        /** @type {UndoEntry[]} */
        const own = [];
        const result = await execute(runtime, retry.effect, signal, `${stepPath}r${attempt}/`, own);
        // Only an I/O fault is retried. An abort passes through unwrapped, after its attempt's undos have run.
        if (result.type === 'Success') {
            undos.push(...own);
            return result;
        }
        if (result.type !== 'IoFault') {
            await rollback(runtime, own, signal, undos, `${stepPath}r${attempt}/`);
            return result;
        }
        lastError = result.error;
        await rollback(runtime, own, signal, undos, `${stepPath}r${attempt}/`);
        made = attempt;
        // A cancelled branch makes no further attempt, so `retryIf` is not asked about one.
        if (attempt === retries || isCut(runtime, signal, `${stepPath}r${attempt + 1}/`)) continue;
        if (!retriesAfter(retryIf, lastError, attempt + 1)) break;
    }
    const exhausted = { retryExhausted: true, lastError, retries: made };
    // A fault too, so an enclosing Retry retries this one.
    if (typeof onExhausted !== 'function') return IoFault(exhausted);
    if (isCut(runtime, signal, `${stepPath}rf/`)) return cancelledBranch();
    // A failing fallback propagates as it is, not wrapped as another exhaustion.
    return execute(
        runtime,
        asEffect(onExhausted(exhausted), "Retry option 'onExhausted'"),
        signal,
        `${stepPath}rf/`,
        undos
    );
};

/**
 * Runs a Parallel as one step, whose `op` runs the branches and returns the decision, so the decision is
 * recorded and a replay can hand it back.
 * Each branch is a boundary with its own undo list. Once the branches have settled, a branch that failed under
 * `settled` is undone, since the flow goes on, and every other branch hands its list to `undos`, in array order
 * either way, so a live run and its replay agree.
 *
 * @param {Runtime} runtime
 * @param {ParallelState} parallel
 * @param {AbortSignal | undefined} signal
 * @param {string} stepPath
 * @param {UndoEntry[]} undos
 * @returns {Promise<SuccessState | FailureState | IoFaultState>}
 */
const runParallel = async (runtime, parallel, signal, stepPath, undos) => {
    // Each branch's path continues with its number, which `nodesAlong` and `branchesOf` read back.
    const branchPath = `${stepPath}p`;
    const options = parallel.options ?? {};
    const { settled } = options;
    // Cast rather than annotated, since only `op` assigns it.
    let branchRun = /** @type {BranchRun | undefined} */ (undefined);
    /** @type {UndoEntry[][]} */
    let branchUndos = [];
    // A replay passes the recorded decision, from `replayHook`'s onStep; a live run passes nothing.
    const op = async (/** @type {any} */ recorded) => {
        branchUndos = parallel.effects.map(() => []);
        branchRun = await runBranches(runtime, parallel.effects, options, signal, branchPath, recorded, branchUndos);
        return branchRun.decision;
    };
    try {
        await runtime.onStep(op, stepInfo(runtime, 'Parallel', 'Parallel', branchPath));
    } catch (e) {
        // A cut from `fromTrace`: production had already stopped the branch this Parallel is in, so it skipped this
        // Parallel, and `stopSkipped` tells the flows built in its branches, as production's cancellation did.
        if (hasMark(e, replayCut)) {
            parallel.effects.forEach((branch) => stopSkipped(branch, cancelledBranch(), signal));
            return cancelledBranch();
        }
        throw e;
    }
    if (!branchRun) {
        throw new TypeError(
            `An onStep hook returned without letting op run the Parallel at path '${branchPath}'. ` +
                'A hook has to call op for a Parallel and pass on what it returns or throws, because op ' +
                'runs its branches.'
        );
    }
    const { results, decision, thrown } = branchRun;
    // Before the rethrow, which then rejects the run, so nothing handed on runs.
    for (const [i, own] of branchUndos.entries()) {
        if (settled && !thrown && results[i].type !== 'Success') {
            await rollback(runtime, own, signal, undos, `${branchPath}${i}/`);
        } else undos.push(...own);
    }
    // Rethrown only now, after the step has returned its decision, so the decision is recorded.
    if (thrown) throw thrown.error;
    if (settled) return Success(results.map(asOutcome));
    const failure =
        decision.cancelled && decision.branch !== null
            ? results[decision.branch]
            : results.find((r) => r.type !== 'Success');
    if (failure) return failure;
    return Success(results.map((r) => /** @type {SuccessState} */ (r).value));
};

/**
 * Runs a Parallel's branches and decides which branch, if any, cancelled the others. Live, timing decides.
 * A recorded cancellation is reproduced rather than recomputed: no branch cancels another, each stops where
 * its recording stops, and the recorded branch's failure is the result.
 *
 * @param {Runtime} runtime
 * @param {Effect[]} effects
 * @param {ParallelOptions} options
 * @param {AbortSignal | undefined} signal - The enclosing Parallel's cancellation, if any
 * @param {string} branchPath
 * @param {any} recorded - The recorded decision, which `replayHook`'s onStep passes to the Parallel's
 *        `op`; undefined in a live run
 * @param {UndoEntry[][]} branchUndos - Each branch's undo list, in array order
 * @returns {Promise<BranchRun>}
 */
const runBranches = async (runtime, effects, options, signal, branchPath, recorded, branchUndos) => {
    const { limit, settled, stopIf } = options;
    // A recorded branch past the end means the flow changed shape. A negative one is not a decision, and
    // replays by timing.
    const recordedBranch = recorded?.cancelled === true ? recorded.branch : undefined;
    const pastTheEnd = Number.isInteger(recordedBranch) && recordedBranch >= effects.length;
    if (pastTheEnd) {
        throw timeParadoxAt(
            `path '${branchPath}'`,
            `the recorded run was cancelled by branch ${recordedBranch}, but this Parallel has ` +
                `${branchCount(effects.length)}.`,
            { path: branchPath, branch: recordedBranch }
        );
    }
    // So does a different number of branches, checked before any branch runs, since a new branch's steps are ones
    // the trace lacks and would run live under onMissing: 'execute'. A decision recorded without a count is not
    // judged by one.
    const recordedBranches = recorded?.branches;
    if (Number.isInteger(recordedBranches) && recordedBranches !== effects.length) {
        throw timeParadoxAt(
            `path '${branchPath}'`,
            `this Parallel has ${branchCount(effects.length)}, and the trace recorded ${recordedBranches}.`,
            { path: branchPath, expected: recordedBranches, actual: effects.length }
        );
    }
    // And a changed settled option, which decides what a failing branch does. A decision recorded without it is not
    // judged by it.
    const recordedSettled = recorded?.settled;
    if (isBoolean(recordedSettled) && recordedSettled !== Boolean(settled)) {
        throw timeParadoxAt(
            `path '${branchPath}'`,
            `this Parallel is ${settled ? '' : 'not '}settled, and the trace recorded one that was` +
                `${recordedSettled ? '' : ' not'}.`,
            { path: branchPath, expected: recordedSettled, actual: Boolean(settled) }
        );
    }
    const forced = asDecision(recorded, effects.length);
    const reproducing = forced !== undefined && forced.cancelled;
    if (reproducing) forced.cut?.forEach((path) => runtime.cuts.add(path));
    // The branches `stopIf` has been asked about, in order.
    /** @type {number[]} */
    const asked = [];
    const stopsOn = (/** @type {any} */ result, /** @type {number} */ i) => {
        asked.push(i);
        return stopsBatch(stopIf, result.error, i);
    };
    // A replay that knows the order the run asked in asks once every branch has settled, since its own differs.
    const asksLater = forced?.asked !== undefined;
    // Live, a throw cancels the others, and so does a failure, under `settled` only one `stopIf` stops on and that a
    // cancellation did not cause. Reproducing, nothing does, since the recording already says where each branch stops.
    const { results, thrown, trigger, cancelled } = await settleBranches(
        runtime,
        effects,
        limit,
        signal,
        branchPath,
        reproducing
            ? () => false
            : (threw, result, i, aborted) =>
                  threw || (result.type !== 'Success' && (!settled || (!asksLater && !aborted && stopsOn(result, i)))),
        reproducing ? forced : undefined,
        branchUndos
    );
    if (reproducing) {
        // A branch that threw has no result to check, and its throw is what is rethrown.
        const recordedTriggerSucceeded = !thrown && forced.branch !== null && results[forced.branch].type === 'Success';
        if (recordedTriggerSucceeded) {
            throw timeParadoxAt(
                `path '${branchPath}'`,
                `the recorded run was cancelled by branch ${forced.branch}, which did not fail in this replay.`,
                { path: branchPath, branch: forced.branch }
            );
        }
        // A settled Parallel cancelled by its own branch with no throw was stopped by `stopIf`, which must still stop.
        const { branch } = forced;
        const recordedStop = settled && !thrown && !forced.threw && branch !== null;
        // A trace that does not say what the run asked is checked on the branch that stopped it alone.
        const stoppedBy = recordedStop
            ? (forced.asked ?? [branch]).find((i) => results[i].type !== 'Success' && stopsOn(results[i], i))
            : undefined;
        if (recordedStop && stoppedBy !== undefined && stoppedBy !== branch) {
            throw timeParadoxAt(
                `path '${branchPath}'`,
                `the recorded run was stopped by branch ${branch}, and this Parallel's stopIf now stops on branch ` +
                    `${stoppedBy}'s failure, which came first.`,
                { path: branchPath, expected: branch, actual: stoppedBy }
            );
        }
        if (recordedStop && stoppedBy === undefined) {
            throw timeParadoxAt(
                `path '${branchPath}'`,
                `the recorded run was stopped by branch ${branch}, whose failure this Parallel's stopIf no longer ` +
                    'stops on.',
                { path: branchPath, expected: branch, actual: null }
            );
        }
        return { results, decision: forced, thrown };
    }
    // And a replay that stops a settled Parallel whose recording collected every failure. A failure the run did not
    // have is asked about last. A throw or an enclosing Parallel cancelled the batch otherwise, and nothing is asked.
    const recordedAsks = cancelled ? undefined : forced?.asked;
    const newlyStopped = recordedAsks
        ? ([...new Set([...recordedAsks, ...results.keys()])].find(
              (i) => results[i].type !== 'Success' && stopsOn(results[i], i)
          ) ?? -1)
        : trigger;
    if (forced !== undefined && settled && !thrown && newlyStopped >= 0) {
        throw timeParadoxAt(
            `path '${branchPath}'`,
            `the recorded run collected every failure, and this Parallel's stopIf now stops on branch ${newlyStopped}'s.`,
            { path: branchPath, expected: null, actual: newlyStopped }
        );
    }
    const branches = effects.length;
    const isSettled = Boolean(settled);
    /** @type {ParallelDecision} */
    const decision =
        trigger >= 0
            ? { cancelled: true, branch: trigger, branches, settled: isSettled }
            : cancelled
              ? { cancelled: true, branch: null, branches, settled: isSettled }
              : { cancelled: false, branches, settled: isSettled };
    // A throw from any branch marked the scope, whichever branch cancelled the others first.
    if (thrown !== undefined && decision.cancelled) decision.threw = true;
    // Where `next` gets the outcomes: a settled Parallel no throw and no enclosing Parallel cancelled.
    const collects = isSettled && !thrown && (!decision.cancelled || decision.branch !== null);
    if (collects) {
        const failed = results.flatMap((result, i) => (result.type === 'Success' ? [] : [i]));
        if (failed.length > 0) decision.failed = failed;
        if (stopIf && asked.length > 0) decision.asked = asked;
        if (decision.cancelled) decision.cut = [...runtime.cuts].filter((path) => path.startsWith(branchPath));
    }
    return { results, decision, thrown };
};

/**
 * Runs every branch to completion, at most `limit` at once, under one cancellation scope linked to the
 * enclosing one. The first branch to settle in a way `cancelsOthers` accepts cancels the rest, and is the
 * trigger.
 *
 * @param {Runtime} runtime
 * @param {Effect[]} effects
 * @param {number | undefined} limit
 * @param {AbortSignal | undefined} signal
 * @param {string} branchPath
 * @param {(threw: boolean, result: any, index: number, aborted: boolean) => boolean} cancelsOthers - Whether a branch
 *        that has settled cancels the others, from whether it threw, its result, its index, and whether the scope was
 *        already cancelled
 * @param {Extract<ParallelDecision, { cancelled: true }> | undefined} reproduced - The recorded cancellation a replay
 *        reproduces: a recorded throw means no generator flow stops
 * @param {UndoEntry[][]} branchUndos - Each branch's undo list, in array order
 * @returns {Promise<{
 *   results: (SuccessState | FailureState | IoFaultState)[],
 *   thrown: { error: unknown } | undefined,
 *   trigger: number,
 *   cancelled: boolean
 * }>}
 */
const settleBranches = async (runtime, effects, limit, signal, branchPath, cancelsOthers, reproduced, branchUndos) => {
    const { scope, unlink } = linkedScope(signal);
    if (reproduced?.threw) thrownScopes.add(scope.signal);
    /** @type {(SuccessState | FailureState | IoFaultState)[]} */
    const results = new Array(effects.length);
    // Held rather than rethrown, so every branch still settles and no `limit` worker stops early.
    /** @type {{ error: unknown }[]} */
    const thrown = new Array(effects.length);
    // Whether each branch cancelled the others itself, rather than being cancelled.
    const triggered = new Array(effects.length).fill(false);
    const settle = async (/** @type {Effect} */ branch, /** @type {number} */ i) => {
        try {
            results[i] = await execute(runtime, branch, scope.signal, `${branchPath}${i}/`, branchUndos[i]);
        } catch (error) {
            thrown[i] = { error };
        }
        let cancels = true;
        try {
            cancels = cancelsOthers(thrown[i] !== undefined, results[i], i, scope.signal.aborted);
        } catch (error) {
            // A throw from `stopIf` is the caller's bug, so it is held as the branch's throw.
            thrown[i] = { error };
        }
        // Read-then-abort is atomic here, so exactly one branch is the trigger.
        if (cancels) {
            if (!scope.signal.aborted) triggered[i] = true;
            if (thrown[i] !== undefined) thrownScopes.add(scope.signal);
            scope.abort();
        }
    };
    try {
        // Awaits every branch, so no cancelled work runs on after the Parallel returns.
        await runBounded(
            effects.map((branch, i) => () => settle(branch, i)),
            limit
        );
    } finally {
        unlink();
    }
    return {
        results,
        // The first by array order, since every branch has settled by now.
        thrown: thrown.find(Boolean),
        trigger: triggered.indexOf(true),
        cancelled: scope.signal.aborted
    };
};

/**
 * A Command's function wrapped as the `op` a hook is handed, with what its calls did, so `runCommand` can tell a hook
 * that lost the result, or did not wait for it, from one that answered without calling `op`. `running` and
 * `succeeded` describe the latest call, which resets them as it starts, and `value` is the last value a call returned.
 * @typedef {{
 *   op: () => Promise<unknown>,
 *   latest: Promise<unknown> | undefined,
 *   running: boolean,
 *   succeeded: boolean,
 *   value: unknown
 * }} TrackedCalls
 */

/**
 * @param {() => unknown} call - Calls the Command's function
 * @returns {TrackedCalls}
 */
const trackCalls = (call) => {
    /** @type {TrackedCalls} */
    const calls = {
        // Async, so a hook always gets a promise, even from a synchronous function.
        op: () => (calls.latest = invoke()),
        latest: undefined,
        running: false,
        succeeded: false,
        value: undefined
    };
    const invoke = async () => {
        calls.succeeded = false;
        calls.running = true;
        try {
            calls.value = await call();
            calls.succeeded = true;
            return calls.value;
        } finally {
            calls.running = false;
        }
    };
    return calls;
};

/**
 * Runs one Command. A throw from an interceptor vetoes the Command, an abort. A throw from the step runner is an I/O
 * fault, unless the function had already succeeded, when it is a bug in a hook and rejects the run. A harness error
 * is rethrown from either. DESIGN.md's "Where a throw comes from" has the rest.
 *
 * @param {Runtime} runtime
 * @param {CommandState} command
 * @param {AbortSignal | undefined} signal
 * @param {string} cmdPath
 * @returns {Promise<SuccessState | FailureState | IoFaultState>}
 */
const runCommand = async (runtime, command, signal, cmdPath) => {
    const { cmd } = command;
    // Only a node built by hand can lack its function: a malformed flow, which a Retry must not take for an I/O fault.
    if (typeof cmd !== 'function') {
        throw malformed(
            `A Command's cmd must be a function, got ${describeArgument(cmd)}: build it with Command(fn).`,
            cmd
        );
    }
    // A replay tells steps apart by name, so two unnamed Commands that traded places would each get the other's answer.
    if (runtime.unnamed && ownName(command) === undefined) throw runtime.unnamed(cmdPath);
    const cmdName = commandName(command);
    // Only inside a Parallel, and only to a function that declares a parameter. A parameter with a default
    // value does not count toward `length`, so `nanoid(size = 21)` keeps its default; a plain first parameter
    // the function treats as optional still takes the signal, a documented sharp edge.
    const takesSignal = signal !== undefined && cmd.length > 0;
    const calls = trackCalls(() => (takesSignal ? cmd(signal) : cmd()));
    noteUndoStep(runtime, cmdPath, cmdName, 'started');
    const step = stepInfo(runtime, cmdName, 'Command', cmdPath, command.meta);
    try {
        await runtime.onBeforeCommand(command, step);
    } catch (e) {
        if (hasMark(e, harnessError)) throw e;
        noteUndoStep(runtime, cmdPath, cmdName, 'failed');
        return Failure(e);
    }
    // Again, since an interceptor can wait (a rate limiter, say) while a sibling fails.
    if (isCut(runtime, signal, cmdPath)) return cancelledBranch();
    try {
        const returned = await runtime.onStep(calls.op, step);
        // A hook that returned without awaiting `op` is judged as though it had awaited it.
        const unwaited = returned === undefined && calls.running;
        if (unwaited) await calls.latest;
        // A hook that dropped the result would hand `next` `undefined`. Only `undefined` is refused, so a hook can
        // return a copy.
        if (returned === undefined && calls.succeeded && calls.value !== undefined) {
            throw new TypeError(
                `An onStep hook called op for '${cmdName}' at path '${cmdPath}' and returned undefined` +
                    `${unwaited ? ' before op had finished' : ''}, although the Command returned a value. ` +
                    'A hook has to await op() and return what it returns.'
            );
        }
        noteUndoStep(runtime, cmdPath, cmdName, 'succeeded');
        return Success(returned);
    } catch (e) {
        // A cut from `fromTrace`: production stopped this branch before this step.
        if (hasMark(e, replayCut)) return cancelledBranch();
        if (hasMark(e, harnessError)) throw e;
        // After the function succeeded, a throw is a bug in a hook, the lost result above included. From a hook that
        // never called `op` it is a fault, which is how replay reports a recorded error.
        if (calls.succeeded) throw e;
        noteUndoStep(runtime, cmdPath, cmdName, 'failed');
        return IoFault(e);
    }
};

/**
 * A Command's path with each `Retry` attempt's number taken out, so every attempt at one Command shares it.
 * @param {string} path
 * @returns {string}
 */
const withoutAttempt = (path) =>
    segmentsOf(path)
        .map((segment) => (segment.kind === 'Attempt' ? `${segment.step}r` : segment.text))
        .join('/');

/**
 * Records a Command in each undo running around it, unless it belongs to a rollback inside that undo: as the last
 * one the undo ran forward when it starts, and as failed when it fails, until an attempt at it succeeds. A failed
 * undo is named from this, so an alert names the Command that failed, not the last to start.
 * @param {Runtime} runtime
 * @param {string} cmdPath
 * @param {string} cmdName
 * @param {'started' | 'succeeded' | 'failed'} what
 */
const noteUndoStep = (runtime, cmdPath, cmdName, what) => {
    for (const [key, steps] of runtime.undoSteps) {
        if (!cmdPath.startsWith(key) || insideUndo(cmdPath.slice(key.length))) continue;
        const attempts = withoutAttempt(cmdPath);
        if (what === 'started') steps.last = cmdName;
        else steps.failed.delete(attempts);
        if (what === 'failed') steps.failed.set(attempts, cmdName);
    }
};

/**
 * Runs a flow: executes its Commands, resolving `Ask` with the context and running `Retry` and `Parallel`. `onRun`
 * fires once per call, around every Retry attempt.
 *
 * @param {Effect} effect - The Effect tree returned by a pipeline
 * @param {any} [context] - Optional context object. Passed to Ask continuations, `onRun` and the Command Interceptor.
 * @param {CallConfiguration} [callConfig] - Per-call configuration, added to the wiring `configureEffect`
 *        installed unless `inherit: false`, which ignores that wiring for this run, and the run's `flowName`.
 * @returns {Promise<SuccessState | FailureState>}
 */
const runEffect = (effect, context, callConfig) => interpret(effect, context, callConfig);

// #endregion
// #region Recording and replay

/**
 * The step a replay is asking about. `path` is its position in the Effect tree, stable across runs; `index` is its
 * position in completion order, which is not stable for a flow with a `Parallel`. A step whose `type` is 'Parallel'
 * asks for the recorded decision and does not advance `index`; an answer that holds no decision replays that
 * Parallel by timing. A step whose `type` is 'UndoStart', named 'Undo', asks whether a boundary started an undo, which
 * `{ result: 'started' }` or `{ result: 'refused' }` answers; it does not advance `index` either, and its `live` is
 * what a live run would decide there, from the replay's own cancellations. `branches` is the branch taken at each
 * Parallel along `path`, outermost first, so a Resolver can answer each branch without reading the path's format.
 * @typedef {{
 *   index: number,
 *   name: string,
 *   type: 'Command' | 'Parallel' | 'UndoStart',
 *   path?: string,
 *   branches: number[],
 *   live?: 'started' | 'refused'
 * }} ReplayStep
 */

/**
 * What production observed for a step. `{ result }` is handed to the Command's `next`; `{ error }` is thrown. A
 * Resolver returning `undefined` means "not recorded". Any other answer, `null` included, or a throw from the
 * Resolver, rejects the replay.
 *
 * @typedef {{ result: any } | { error: any }} ReplayOutcome
 */

/**
 * Whether a Resolver's answer is an outcome: an object holding `result` or `error`.
 * @param {any} value
 * @returns {boolean}
 */
const isReplayOutcome = (value) => isObject(value) && ('result' in value || 'error' in value);

/** @typedef {(step: ReplayStep) => ReplayOutcome | undefined} Resolver */

/**
 * A recorded step: a Command's result or error, or a Parallel's decision, recorded as `command` 'Parallel' at the
 * Parallel's own path. An undo's start decision is recorded as `command` 'Undo' at the decision's path, with `result`
 * 'started' or 'refused' and no timing. `threw` marks a throw, since JSON drops an `error` key whose value is `undefined`.
 * `unrecorded` says why the entry holds no value. `startedAt` is an ISO time, `meta` the Command's own without its
 * `name`, and `durationMs` is rounded to microseconds; a replay reads none of the three.
 * @typedef {{
 *   command: string,
 *   path?: string,
 *   startedAt?: string,
 *   meta?: any,
 *   result?: any,
 *   threw?: true,
 *   error?: any,
 *   unrecorded?: UnrecordedCause,
 *   durationMs?: number
 * }} TraceEntry
 */

/**
 * The reference trace format produced by `recorder`. A convenience, not a contract: `replayEffect` takes a Resolver,
 * so any storage shape works. `inFlight` is there only for a run that never ended, as `unfinishedRuns` rebuilds one, and
 * lists what had started and not ended. `startedAt` is when the run started, and `outcome` how it ended, unless it was recorded with `recordOutcome: false`, and
 * `unrecorded` says why the trace holds no `initialInput`, `context` or `outcome`.
 * @typedef {{
 *   flowName?: string,
 *   version?: string,
 *   startedAt?: string,
 *   initialInput?: any,
 *   context?: any,
 *   outcome?: RecordedOutcome,
 *   unrecorded?: { initialInput?: UnrecordedCause, context?: UnrecordedCause, outcome?: UnrecordedCause },
 *   undoFailed?: RecordedUndoFailure[],
 *   inFlight?: StepInFlight[],
 *   dropped?: number,
 *   trace: TraceEntry[]
 * }} TraceLog
 */

/**
 * A step that had started when its run stopped, which may or may not have taken effect.
 * @typedef {{ command: string, path: string, meta?: any, startedAt?: string }} StepInFlight
 */

/**
 * An undo that ended in a Failure, as a trace holds it: the Command it was running or `'undo'`, its path, and its error
 * after `redact`, or why it holds none. Data only: a replay does not read it.
 * @typedef {{ name: string, path: string, error?: any, unrecorded?: UnrecordedCause }} RecordedUndoFailure
 */

/**
 * How a run ended, as a trace holds it: a Success's value or a Failure's error, copied and redacted.
 * @typedef {{ type: 'Success', value: any } | { type: 'Failure', error: any }} RecordedOutcome
 */

/**
 * Marks a replay fault: the trace cannot answer the flow, or disagrees with it. `replayEffect` turns one into a
 * `Failure` at its own boundary. An `EffectTypeError` has no such mark and keeps propagating, since a malformed flow
 * is a bug in the flow rather than in the trace.
 */
const replayFault = Symbol('pure-effect.replayFault');

/**
 * Marks a replay error that says the trace of a run that never ended goes no further. The flow and the trace agree up
 * to there, so `timeTravel` tells it apart from a replay that went wrong.
 */
const recordingEnded = Symbol('pure-effect.recordingEnded');

/**
 * Creates a replay error, which `replayEffect` turns into a Failure at its own boundary.
 * @param {string} message - Human-readable reason
 * @param {Object} [props] - Extra fields such as `name`, `index`, `expected`, `actual`
 * @returns {Error}
 */
const replayError = (message, props = {}) =>
    Object.defineProperty(
        asHarnessError(Object.assign(new Error(message), { name: 'ReplayError' }, props)),
        replayFault,
        {
            value: true
        }
    );

/**
 * Builds a `TimeParadox`: the flow no longer matches its recording at this point.
 * @param {string} at - Where, as the message names it
 * @param {string} detail - How the flow and the recording disagree
 * @param {Object} props - The fields that locate it, such as `path`
 * @returns {Error}
 */
const timeParadoxAt = (at, detail, props) =>
    replayError(`Time paradox at ${at}: ${detail}`, { name: 'TimeParadox', ...props });

/**
 * Signals that the flow being replayed asked for a different Command than the trace recorded.
 * @param {ReplayStep} step - The step the flow asked for
 * @param {string} recorded - The command name the trace holds at that position
 * @returns {Error}
 */
const timeParadox = (step, recorded) =>
    timeParadoxAt(
        step.path !== undefined ? `path '${step.path}'` : `step ${step.index}`,
        `flow asked for '${step.name}', trace recorded '${recorded}'`,
        { index: step.index, path: step.path, expected: recorded, actual: step.name }
    );

/** The keys `serializeError` carries whatever their enumerability, which a native Error sets as hidden. */
const carriedKeys = ['name', 'message', 'cause'];

/**
 * Converts a thrown value into something JSON can carry, including the non-enumerable `message`, `stack` and
 * `cause` a plain `JSON.stringify` would drop.
 *
 * @param {any} e - The thrown value
 * @param {boolean} [withStack] - Include the stack (off by default: noisy, leaks paths)
 * @param {Set<Error>} [ancestors] - The errors whose `cause` or `errors` led here
 * @returns {any}
 */
const serializeError = (e, withStack, ancestors = new Set()) => {
    if (!(e instanceof Error)) return e;
    /** @type {any} */
    const out = { __error: true, name: e.name, message: e.message };
    // A chain that loops back is cut where it returns, with the name and message only. Only ancestors count, so an
    // error that merely appears twice is carried in full both times.
    if (ancestors.has(e)) return out;
    ancestors.add(e);
    if (withStack) out.stack = e.stack;
    if ('cause' in e) out.cause = serializeError(e.cause, withStack, ancestors);
    // An AggregateError's hidden `errors` goes under its own key, so revival can tell it from an enumerable `errors`,
    // which is data and is copied below as it is.
    const errors = /** @type {any} */ (e).errors;
    const hasHiddenErrors = Array.isArray(errors) && !Object.prototype.propertyIsEnumerable.call(e, 'errors');
    if (hasHiddenErrors) {
        out.__errors = errors.map((x) => serializeError(x, withStack, ancestors));
    }
    ancestors.delete(e);
    // An assigned `name`, `message` or `cause` is enumerable. It is carried above already, so it is only listed, for
    // revival to restore as it was.
    const shown = carriedKeys.filter((k) => Object.prototype.propertyIsEnumerable.call(e, k));
    if (shown.length > 0) out.__enumerable = shown;
    for (const k of Object.keys(e)) if (!carriedKeys.includes(k)) out[k] = /** @type {any} */ (e)[k];
    return out;
};

/**
 * Rebuilds an Error from `serializeError` output. Non-Error values pass through, so a Command that rejected with a
 * string still replays as a string.
 * @param {any} v - A serialized error, or any other recorded value
 * @returns {any}
 */
const reviveError = (v) => {
    if (!isObject(v) || v.__error !== true) return v;
    const e = new Error(v.message);
    // `name`, `message`, `cause` and `errors` get the enumerability the original had, so a revived error deep-equals
    // the one the Command threw.
    const shown = Array.isArray(v.__enumerable) ? v.__enumerable : [];
    const restore = (/** @type {string} */ key, /** @type {any} */ value) =>
        Object.defineProperty(e, key, { enumerable: shown.includes(key), configurable: true, writable: true, value });
    // An object redact rebuilt without a name keeps Error's own, rather than an own `undefined` that hides it.
    if (v.name !== undefined) restore('name', v.name);
    if (shown.includes('message')) restore('message', v.message);
    const alreadyHandled = ['__error', '__enumerable', 'name', 'message'];
    for (const [k, val] of Object.entries(v)) {
        if (alreadyHandled.includes(k)) continue;
        if (k === 'cause') restore('cause', revived(val));
        else if (k === '__errors' && Array.isArray(val)) restore('errors', val.map(revived));
        else /** @type {any} */ (e)[k] = revived(val);
    }
    return e;
};

/**
 * A value read back from a trace, with every Error `snapshot` carried in it revived, wherever it sits. Changes the
 * value in place, so it is given a fresh copy.
 * @param {any} value
 * @returns {any}
 */
const revived = (value) => {
    if (!isObject(value)) return value;
    if (value.__error === true) return reviveError(value);
    for (const key of Object.keys(value)) value[key] = revived(value[key]);
    return value;
};

/**
 * @typedef {Object} RecorderOptions
 * @property {(value: any, name: string, kind: string) => any} [redact] - Scrubs every value a trace holds. `kind` is
 *           `'result'`, `'error'`, `'meta'`, `'initialInput'` or `'context'`, and `name` is the Command's name for the
 *           first three and the kind for the others. It is handed a copy; a value it throws on is left out and marked.
 * @property {number} [maxEntries] - Caps trace length; further steps are counted in `dropped`, not stored.
 * @property {boolean} [stack] - Records stack traces for thrown errors.
 */

/** @type {Record<string, OptionRule>} */
const recorderOptionRules = {
    redact: [isFunction, 'a function'],
    maxEntries: [(value) => value === Infinity || isPositiveInteger(value), 'a positive integer or Infinity'],
    stack: [isBoolean, 'true or false']
};

/**
 * Why the recorder stored nothing for a value: `redact` threw on it or returned `undefined` for a value that was not
 * (an error aside), or copying it threw. It stores nothing rather than a stand-in, since a stand-in would replay as
 * what production saw.
 * @typedef {'redact' | 'copy'} UnrecordedCause
 */

/**
 * What recording a value produced: the value the trace stores, or why it stores none.
 * @typedef {{ value: any } | { unrecorded: UnrecordedCause }} Recorded
 */

/**
 * Runs one of the two parts of recording that can throw, `redact` or the copy, and names the one that threw. Every
 * read of the caller's value, and of what `redact` returns, goes through here. Nothing else in the recorder may
 * throw: a throw while a Command's error was being recorded would replace that error, and `Retry` would retry it.
 * @param {UnrecordedCause} cause
 * @param {() => any} compute
 * @returns {Recorded}
 */
const recordPart = (cause, compute) => {
    try {
        return { value: compute() };
    } catch {
        return { unrecorded: cause };
    }
};

/**
 * @typedef {Object} TraceMeta
 * @property {any} [initialInput] - The value the flow was called with.
 * @property {string} [flowName]
 * @property {any} [context] - Context passed to `runEffect`; required to replay `Ask`.
 * @property {string} [version] - Commit or build id, so a replay can detect a stale trace.
 * @property {SuccessState | FailureState} [outcome] - How the run ended, so a replay can say whether it ends the same
 *           way. Given once the run has ended.
 */

/**
 * Copies a value through JSON, the one form a trace has, on its way into a trace and on its way out in a replay, so a
 * replay from memory hands the flow what one from storage does. An Error anywhere in the value is carried as
 * `serializeError` carries a thrown one, and `revived` turns it back. Throws on a value JSON cannot encode, such as a
 * BigInt; `undefined` and a function come back as `undefined`. Under `finite` it also throws on a NaN or an Infinity,
 * which JSON would turn into `null`.
 *
 * @param {any} value
 * @param {boolean} [finite]
 * @returns {any}
 */
const snapshot = (value, finite = false) => {
    let json;
    try {
        // Tried first, since it is several times quicker. It gives the same text for a value with no loop, the only
        // kind it accepts, unless the value holds an Error, whose fields JSON leaves out, or a number it refuses.
        json = JSON.stringify(value);
        if (json !== undefined && needsReplacer(value, finite)) json = stringifyForTrace(value, finite);
    } catch {
        json = stringifyForTrace(value, finite);
    }
    return json === undefined ? undefined : JSON.parse(json);
};

/**
 * Whether a value is a number JSON has no form for: NaN or an Infinity.
 * @param {any} value
 * @returns {boolean}
 */
const isNotFinite = (value) => typeof value === 'number' && !Number.isFinite(value);

/**
 * Whether a value JSON has just encoded holds what only `stringifyForTrace` handles: an Error or, under `finite`, a
 * NaN or an Infinity. It looks along the keys `JSON.stringify` reads. Called only after that succeeded, so the value
 * has no loop along them, and it stops at an object with its own `toJSON`.
 * @param {any} value
 * @param {boolean} finite
 * @returns {boolean}
 */
const needsReplacer = (value, finite) => {
    if (finite && isNotFinite(value)) return true;
    const pending = isObject(value) ? [value] : [];
    while (pending.length > 0) {
        const item = pending.pop();
        if (item instanceof Error) return true;
        // Indexed loops, and one read of each key: the walk runs on every result a trace stores.
        const children = Array.isArray(item) ? item : typeof item.toJSON === 'function' ? [] : Object.values(item);
        for (let i = 0; i < children.length; i++) {
            if (isObject(children[i])) pending.push(children[i]);
            else if (finite && isNotFinite(children[i])) return true;
        }
    }
    return false;
};

/**
 * `JSON.stringify` that carries each Error as `serializeError` does, without its stack, and cuts a reference back to
 * an enclosing object, so a request and a response that point at each other can still be recorded. An object shared
 * without a loop is kept. Throws on what JSON cannot encode for another reason, as `JSON.stringify` does, and under
 * `finite` on a NaN or an Infinity.
 * @param {any} value
 * @param {boolean} finite
 * @returns {string | undefined}
 */
const stringifyForTrace = (value, finite) => {
    // Each object being encoded, with what it was encoded as: an Error's serialized copy is what holds its fields.
    /** @type {{ original: object, copy: object }[]} */
    const ancestors = [];
    return JSON.stringify(value, function (key, item) {
        if (finite && isNotFinite(item)) throw new TypeError(`JSON has no form for ${item}.`);
        if (!isObject(item)) return item;
        // `this` is the object holding `item`, so popping back to it leaves only `item`'s ancestors.
        while (ancestors.length > 0 && ancestors[ancestors.length - 1].copy !== this) ancestors.pop();
        if (ancestors.some((ancestor) => ancestor.original === item)) return undefined;
        const copy = item instanceof Error ? serializeError(item, false) : item;
        ancestors.push({ original: item, copy });
        return copy;
    });
};

/**
 * The `redact` a recorder or a replay uses when it is given none. `redactCopy` knows it by identity.
 * @param {any} value
 * @returns {any}
 */
const noRedact = (value) => value;

/**
 * A copy as `redact` leaves it, copied again, so what a caller's `redact` returns reads the same from memory as from
 * storage. With no `redact` the copy is in that form already, and is returned as it is.
 * @param {(value: any, name: string, kind: string) => any} redact
 * @param {any} copy - A value `snapshot` returned
 * @param {string} name
 * @param {string} kind
 * @param {boolean} [finite] - As `snapshot` takes it
 * @returns {any}
 */
const redactCopy = (redact, copy, name, kind, finite) =>
    redact === noRedact ? copy : snapshot(redact(copy, name, kind), finite);

/**
 * Builds the hooks that record a run, `onStep` for every Command's result or error and every Parallel's decision and
 * the two undo listeners, and `toTrace`, which packages what they recorded. The hooks come only together, as `hooks`,
 * so wiring cannot leave one out. Give each run its own recorder: one installed for a whole application mixes runs
 * into a trace a replay refuses. pure-effect/flight-recorder does this for an application.
 *
 * @param {RecorderOptions} [options] - Redaction and size limits
 * @returns {{ hooks: { onStep: StepRunner, onUndoFailed: UndoFailureListener, onUndoStart: UndoStartListener }, entries: TraceEntry[], toTrace: (meta?: TraceMeta) => TraceLog }}
 */
const recorder = (options = {}) => {
    checkOptions(options, 'recorder', recorderOptionRules);
    const { redact = noRedact, maxEntries = Infinity, stack = false } = options ?? {};
    /** @type {RecorderSettings} */
    const settings = { redact, stack };
    /** @type {TraceEntry[]} */
    const entries = [];
    let dropped = 0;
    // Each run has its own recorder, so its start is the run's.
    const runStartedAt = isoNow();

    /**
     * Records each step it wraps and changes nothing about it: `op` runs, its result is returned, and its error
     * propagates.
     * @type {StepRunner}
     */
    const onStep = async (op, { name, type, path, meta }) => {
        const startedAt = isoNow();
        const started = performance.now();
        const keep = (/** @type {boolean} */ threw, /** @type {any} */ outcome) => {
            const durationMs = millisecondsSince(started);
            const entry = traceEntry(settings, { name, type, path, meta, startedAt, durationMs }, threw, outcome);
            if (entries.length < maxEntries) entries.push(entry);
            else dropped++;
        };
        try {
            const result = await op();
            keep(false, result);
            return result;
        } catch (error) {
            keep(true, error);
            throw error;
        }
    };

    /** @type {RecordedUndoFailure[]} */
    const undoFailed = [];

    /**
     * Keeps a failed undo, its error copied and redacted as it happens, as an error named after the undo's Command.
     * @type {UndoFailureListener}
     */
    const onUndoFailed = ({ name, path, error }) => {
        const recorded = recordError(settings, error, name);
        undoFailed.push(
            'unrecorded' in recorded
                ? { name, path, unrecorded: recorded.unrecorded }
                : { name, path, error: recorded.value }
        );
    };

    /**
     * Keeps each decision to start or refuse an undo as an entry. It holds a path and a verdict, no user data, so it
     * is not redacted, and it counts against `maxEntries` like any step.
     * @type {UndoStartListener}
     */
    const onUndoStart = ({ path, started }) => {
        if (entries.length < maxEntries)
            entries.push({ command: 'Undo', path, startedAt: isoNow(), result: started ? 'started' : 'refused' });
        else dropped++;
    };

    /** @param {TraceMeta} [meta] */
    const toTrace = (meta = {}) => packTrace(settings, meta, runStartedAt, entries, dropped, undoFailed);
    return { hooks: { onStep, onUndoFailed, onUndoStart }, entries, toTrace };
};

/**
 * What recording a value needs from a recorder's options: the caller's `redact`, and whether a thrown error keeps its
 * stack.
 * @typedef {{ redact: (value: any, name: string, kind: string) => any, stack: boolean }} RecorderSettings
 */

/** The time now as an ISO string, which sorts as text and lines up with a log's. */
const isoNow = () => new Date().toISOString();

/**
 * The trace entry for one step: its result or error, copied and redacted, or why it holds neither. A Parallel's
 * decision holds no user data and must survive intact for a replay, so it is not redacted. A result holding a NaN or
 * an Infinity is not recorded, since a replay would hand the flow `null` in its place.
 * @param {RecorderSettings} settings
 * @param {{ name: string, type: string, path: string | undefined, meta?: any, startedAt: string, durationMs: number }} step
 * @param {boolean} threw
 * @param {any} outcome - What the step returned, or what it threw
 * @returns {TraceEntry}
 */
const traceEntry = (settings, { name, type, path, meta, startedAt, durationMs }, threw, outcome) => {
    const recorded = threw
        ? recordError(settings, outcome, name)
        : type === 'Parallel'
          ? recordPart('copy', () => snapshot(outcome))
          : copyAndRedact(settings, outcome, name, 'result', true);
    /** @type {TraceEntry} */
    const entry = { command: name, path, startedAt };
    const recordedMeta = recordMeta(settings, meta, name);
    if (recordedMeta !== undefined) entry.meta = recordedMeta;
    if (threw) entry.threw = true;
    if ('unrecorded' in recorded) return { ...entry, unrecorded: recorded.unrecorded, durationMs };
    return threw ? { ...entry, error: recorded.value, durationMs } : { ...entry, result: recorded.value, durationMs };
};

/**
 * Copies a value for the trace and redacts the copy, for a step's result or one of the trace's own fields.
 * @param {RecorderSettings} settings
 * @param {any} value
 * @param {string} name
 * @param {string} kind
 * @param {boolean} [finite] - As `snapshot` takes it
 * @returns {Recorded}
 */
const copyAndRedact = (settings, value, name, kind, finite) => {
    const copied = recordPart('copy', () => snapshot(value, finite));
    if ('unrecorded' in copied) return copied;
    const redacted = recordPart('redact', () => redactCopy(settings.redact, copied.value, name, kind, finite));
    return droppedByRedact(copied.value, redacted) ? { unrecorded: 'redact' } : redacted;
};

/**
 * A Command's `meta` as its entry holds it, copied and redacted, without the `name` the entry holds as `command`, or
 * `undefined` for one with nothing else in it. One it cannot record is left out unmarked, since `unrecorded` stops a
 * replay and a replay does not read `meta`.
 * @param {RecorderSettings} settings
 * @param {any} meta - Unchecked, so it may be anything
 * @param {string} name
 * @returns {any}
 */
const recordMeta = (settings, meta, name) => {
    if (!isObject(meta)) return undefined;
    const copied = recordPart('copy', () => {
        const { name: _, ...rest } = meta;
        const copy = snapshot(rest);
        return Object.keys(copy).length > 0 ? copy : undefined;
    });
    if ('unrecorded' in copied || copied.value === undefined) return undefined;
    const redacted = recordPart('redact', () => redactCopy(settings.redact, copied.value, name, 'meta'));
    return 'value' in redacted ? redacted.value : undefined;
};

/**
 * Whether `redact` returned `undefined` for a value that was not, as a branch missing its return does. A replay would
 * hand the flow `undefined` where production had a value, so the value is marked unrecorded, as one redact threw on.
 * Not for an error: an entry that threw replays as a throw without it, which is the verdict production had.
 * @param {any} copy - The value redact was given
 * @param {Recorded} redacted
 * @returns {boolean}
 */
const droppedByRedact = (copy, redacted) => copy !== undefined && 'value' in redacted && redacted.value === undefined;

/**
 * Copies a thrown value's serialized form and redacts the copy. An Error stays marked as one when `redact` returns an
 * object without the mark, so a replay still throws an Error.
 * @param {RecorderSettings} settings
 * @param {any} thrown
 * @param {string} name
 * @returns {Recorded}
 */
const recordError = (settings, thrown, name) => {
    // Read inside the copy, since it reads the caller's value, and before `redact` can change the copy.
    const copied = recordPart('copy', () => {
        const copy = snapshot(serializeError(thrown, settings.stack));
        return { copy, wasError: isErrorCopy(copy) };
    });
    if ('unrecorded' in copied) return copied;
    const { copy: serialized, wasError } = copied.value;
    return recordPart('redact', () => remarked(redactCopy(settings.redact, serialized, name, 'error'), wasError));
};

/**
 * Whether a serialized value is an `Error`'s, which `serializeError` marks.
 * @param {any} copy
 * @returns {boolean}
 */
const isErrorCopy = (copy) => isObject(copy) && copy.__error === true;

/**
 * What `redact` returned for an `Error`'s copy, marked as an Error again if it returned an object without the mark.
 * @param {any} redacted
 * @param {boolean} wasError
 * @returns {any}
 */
const remarked = (redacted, wasError) =>
    wasError && isObject(redacted) && !Array.isArray(redacted) && redacted.__error !== true
        ? { __error: true, ...redacted }
        : redacted;

/**
 * How a run ended, as a trace holds it: a Success's value or a Failure's error, copied and redacted as a result or
 * an error named `'outcome'`, so a `redact` that masks by kind covers it. An error keeps no stack, since a replay's has
 * none to match and a stack holds the recording machine's paths. A replay records its own outcome the same way, in
 * `outcomeChange`, to compare the two.
 * @param {RecorderSettings} settings
 * @param {SuccessState | FailureState} outcome
 * @returns {Recorded}
 */
const recordOutcome = (settings, outcome) => {
    const failed = outcome.type === 'Failure';
    const recorded = failed
        ? recordError({ ...settings, stack: false }, outcome.error, 'outcome')
        : copyAndRedact(settings, outcome.value, 'outcome', 'result');
    if ('unrecorded' in recorded) return recorded;
    return { value: failed ? { type: 'Failure', error: recorded.value } : { type: 'Success', value: recorded.value } };
};

/**
 * A recorder's `toTrace`: its entries as a trace, with `meta.initialInput` and `meta.context` copied and redacted
 * when it is called, so call it before a run that can change them, and again once it ends for `dropped`, `trace`
 * and, when given, `meta.outcome`. A field it cannot record is named in `unrecorded`. It never throws. `undefined` is
 * left alone, so a redact that spreads its argument cannot invent an empty object.
 * @param {RecorderSettings} settings
 * @param {TraceMeta} meta
 * @param {string} startedAt
 * @param {TraceEntry[]} entries
 * @param {number} dropped
 * @param {RecordedUndoFailure[]} undoFailed - The recorder's failed undos, left out of the trace when there are none
 * @returns {TraceLog}
 */
const packTrace = (settings, meta, startedAt, entries, dropped, undoFailed) => {
    const field = (/** @type {any} */ value, /** @type {string} */ kind) =>
        value === undefined ? { value } : copyAndRedact(settings, value, kind, kind);
    const initialInput = field(meta.initialInput, 'initialInput');
    const context = field(meta.context, 'context');
    const outcome = meta.outcome === undefined ? undefined : recordOutcome(settings, meta.outcome);
    /** @type {{ initialInput?: UnrecordedCause, context?: UnrecordedCause, outcome?: UnrecordedCause }} */
    const unrecorded = {};
    if ('unrecorded' in initialInput) unrecorded.initialInput = initialInput.unrecorded;
    if ('unrecorded' in context) unrecorded.context = context.unrecorded;
    if (outcome !== undefined && 'unrecorded' in outcome) unrecorded.outcome = outcome.unrecorded;
    return {
        flowName: meta.flowName,
        version: meta.version,
        startedAt,
        initialInput: 'value' in initialInput ? initialInput.value : undefined,
        context: 'value' in context ? context.value : undefined,
        ...(outcome !== undefined && 'value' in outcome ? { outcome: outcome.value } : {}),
        ...(Object.keys(unrecorded).length > 0 ? { unrecorded } : {}),
        ...(undoFailed.length > 0 ? { undoFailed: undoFailed.slice() } : {}),
        dropped,
        trace: entries.slice()
    };
};

/**
 * Runs a flow for real while recording it, and returns the outcome and a replayable trace. The trace holds the input
 * of a flow `effectPipe` or `effectGen` built, read from `flowInputs`. Convenient in tests and scripts; to record an
 * application, give each run its own recorder, as pure-effect/flight-recorder does.
 *
 * @param {Effect} effect - The flow, called with its input
 * @param {RecorderOptions & { context?: any, flowName?: string, version?: string, recordOutcome?: boolean }} [options]
 *        Recorder options, plus the `context` given to `runEffect` (stored so `Ask` can be replayed), the run's name,
 *        a build id, and whether the trace records how the run ended, which it does unless this is `false`
 * @returns {Promise<{ result: SuccessState | FailureState, trace: TraceLog }>}
 */
const recordEffect = async (effect, options = {}) => {
    // Before the options, so a call written the old way, with the flow function and its input, is named as that.
    asEffect(effect, 'The flow');
    checkOptions(options, 'recordEffect', {
        context: contextOptionRule,
        flowName: [isString, 'a string'],
        version: null,
        recordOutcome: [isBoolean, 'true or false'],
        ...recorderOptionRules
    });
    const { context, flowName, version, recordOutcome: withOutcome = true, ...recorderOptions } = options ?? {};
    const rec = recorder(recorderOptions);
    // Before the run, so a Command that writes to the input or the context cannot rewrite what the trace received.
    const initialInput = flowInputs.get(effect);
    const head = rec.toTrace({ initialInput, flowName, context, version });
    // Merged over the global wiring, so recording inside an instrumented application keeps its spans.
    const result = await runEffect(effect, context, { ...rec.hooks, flowName });
    const tail = rec.toTrace(withOutcome ? { outcome: result } : {});
    return { result, trace: joinTrace(head, tail, context === undefined) };
};

/**
 * A trace from the fields packed as a run started and the entries, and any outcome, packed once it ended: what each
 * could not record, merged. A context nobody passed holds nothing to redact, so it is recorded as the empty one the
 * run got, unredacted.
 * @param {TraceLog} head
 * @param {TraceLog} tail
 * @param {boolean} noContext
 * @returns {TraceLog}
 */
const joinTrace = (head, tail, noContext) => {
    const unrecorded = { ...head.unrecorded, ...tail.unrecorded };
    return {
        ...head,
        ...(noContext && { context: {} }),
        ...('outcome' in tail && { outcome: tail.outcome }),
        ...(Object.keys(unrecorded).length > 0 && { unrecorded }),
        ...('undoFailed' in tail && { undoFailed: tail.undoFailed }),
        dropped: tail.dropped,
        trace: tail.trace
    };
};

/**
 * Whether a recorded entry says its step threw: `threw`, or an `error` key, as older and hand-written traces say it.
 * @param {TraceEntry} entry
 * @returns {boolean}
 */
const entryThrew = (entry) => entry.threw === true || 'error' in entry;

/**
 * Whether a trace entry or a replay step carries a path.
 * @param {{ path?: string }} step
 * @returns {boolean}
 */
const hasPath = (step) => typeof step.path === 'string';

/**
 * Whether a path lies inside a Parallel branch.
 * @param {string | undefined} path
 * @returns {boolean}
 */
const isInsideParallel = (path) =>
    typeof path === 'string' && segmentsOf(path).some((segment) => segment.kind === 'Branch');

/** @typedef {'Command' | 'Retry' | 'Parallel' | 'Undo'} NodeKind */

/**
 * The positions a path passes through, each with the kind of node there. `0p1/2r0/1` passes a Parallel at `0` and a
 * Retry at `0p1/2`, and ends at a Command at `0p1/2r0/1`; an undo's start decision, `0p1/2s1`, ends at an Undo. A path
 * not in the recorder's format gives none, so a hand-built trace is never judged by its shape.
 * @param {string} path
 * @returns {[string, NodeKind][]}
 */
const nodesAlong = (path) => segmentsOf(path).map((segment) => [segment.node, nodeKinds[segment.kind]]);

/** The kind of node each kind of segment belongs to. @type {Record<SegmentKind, NodeKind>} */
const nodeKinds = {
    Command: 'Command',
    Branch: 'Parallel',
    Decision: 'Parallel',
    Attempt: 'Retry',
    Fallback: 'Retry',
    UndoStep: 'Undo',
    Undo: 'Undo',
    UndoStart: 'Undo'
};

/** What `replayEffect` takes in place of a Resolver, as its messages name it. */
const replayEffectTakes = "a Resolver, a trace from recordEffect or a recorder's toTrace, or its array of entries";

/**
 * Refuses a trace a replay cannot read: one with no `trace` array, or an entry that is not an object with a string
 * `command`, as every entry a recorder writes is. Returns the entries.
 * @param {any} traceLog
 * @param {string} source - The function given it, as the message names it
 * @param {string} takes - What that function takes, as the message names it
 * @param {boolean} takesEntries - Whether a bare array of entries will do, as it does for `replayEffect`
 * @returns {TraceEntry[]}
 */
const checkTrace = (traceLog, source, takes, takesEntries) => {
    const bareEntries = Array.isArray(traceLog);
    const entries = bareEntries
        ? takesEntries
            ? traceLog
            : undefined
        : isObject(traceLog)
          ? traceLog.trace
          : undefined;
    if (!Array.isArray(entries)) {
        const got = bareEntries
            ? 'an array of entries, which holds no initialInput to rebuild the flow from; pass the whole trace, or ' +
              'replay the entries with replayEffect'
            : isObject(traceLog)
              ? 'an object with no `trace` array'
              : describeArgument(traceLog);
        throw replayError(`${source} expects ${takes}, got ${got}.`);
    }
    const bad = entries.findIndex((entry) => !isObject(entry) || typeof entry.command !== 'string');
    if (bad >= 0) {
        const what = isObject(entries[bad]) ? 'has no string command' : `is ${describeArgument(entries[bad])}`;
        throw replayError(`${source}'s trace entry ${bad} ${what}; an entry is an object with a string command.`);
    }
    return entries;
};

/**
 * Refuses a flow that is not a function, for the functions that build one from a recorded input.
 * @param {any} flowFn
 * @param {string} source - The function given it, as the message names it
 */
const checkFlowFn = (flowFn, source) => {
    if (typeof flowFn !== 'function') {
        const got = describeArgument(flowFn);
        throw new TypeError(`${source} expects the function that builds the flow from its input, got ${got}.`);
    }
};

/**
 * Turns a recorded entry into the outcome a Resolver returns, copied so a replayed step that mutates its result
 * cannot rewrite the trace, with every error in it revived.
 *
 * @param {TraceEntry} entry
 * @returns {ReplayOutcome}
 */
const entryToOutcome = (entry) =>
    entryThrew(entry) ? { error: revived(snapshot(entry.error)) } : { result: revived(snapshot(entry.result)) };

/**
 * Whether an entry is a Parallel's recorded decision. A decision's path ends in `p`, so a Command named 'Parallel'
 * is never mistaken for one.
 * @param {TraceEntry} entry
 * @returns {boolean}
 */
const isDecisionEntry = (entry) =>
    entry.command === 'Parallel' && typeof entry.path === 'string' && entry.path.endsWith('p');

/**
 * Whether an entry is a boundary's recorded decision to start or refuse an undo. Its path ends in `s` and a depth, so a
 * Command named 'Undo' is never mistaken for one.
 * @param {TraceEntry} entry
 * @returns {boolean}
 */
const isUndoStartEntry = (entry) =>
    entry.command === 'Undo' && typeof entry.path === 'string' && segmentsOf(entry.path).at(-1)?.kind === 'UndoStart';

/**
 * The path of the undo a decision's path is about: `0p1/0s2` decides the undo at `0p1/0u/`.
 * @param {string} path
 * @returns {string}
 */
const undoOfDecision = (path) => `${/** @type {PathSegment} */ (segmentsOf(path).at(-1)).node}u/`;

/**
 * Builds a Resolver for the reference trace format; `replayEffect` is its only caller. A trace whose entries all
 * carry a `path` is matched by path, and one without in order. A step the trace lacks resolves to `undefined`, as
 * from a Resolver, and `missing` describes it for the error.
 *
 * @param {TraceLog | TraceEntry[]} traceLog - A reference-format trace, or a bare array of entries
 * @param {Object} [options]
 * @param {(entry: TraceEntry) => void} [options.onEntry] - Observes each entry as it is handed to a step, which is
 *        how `replayEffect` learns which entries the flow never asked for.
 * @returns {TraceResolver}
 */
const fromTrace = (traceLog, options = {}) => {
    const { onEntry } = options;
    const entries = checkTrace(traceLog, 'replayEffect', replayEffectTakes, true);
    /** @type {AnswerFrom} */
    const answerFrom = (entry, step) => {
        if (onEntry) onEntry(entry);
        return recordedOutcome(entry, step);
    };
    // A run stopped during its first step has no entries, and its `inFlight` holds paths.
    const pathless = entries.length === 0 && !(/** @type {any} */ (traceLog).inFlight);
    if (pathless || !entries.every(hasPath)) return resolveInOrder(entries, answerFrom);
    throwIfUndoUndecided(entries);
    return resolveByPath(indexByPath(entries), answerFrom);
};

/**
 * Refuses a trace that holds a step of an undo and no decision to start it. A recorded run starts no undo without
 * deciding to, so the trace was recorded by a recorder wired without its `onUndoStart`, and a replay would otherwise
 * decide that undo live, which can refuse one the run started.
 * @param {TraceEntry[]} entries - Every one with a path
 */
const throwIfUndoUndecided = (entries) => {
    const decided = new Set(
        entries.filter(isUndoStartEntry).map((e) => undoOfDecision(/** @type {string} */ (e.path)))
    );
    for (const { path } of entries) {
        for (const segment of segmentsOf(/** @type {string} */ (path)).slice(0, -1)) {
            const prefix = `${segment.at}${segment.text}/`;
            if (segment.kind !== 'Undo' || decided.has(prefix)) continue;
            throw replayError(
                `Trace holds steps of the undo at path '${prefix}' and no decision to start it, so it was recorded ` +
                    "without the recorder's onUndoStart. Where you wire a recorder by hand, install its hooks, as " +
                    'recordEffect does, and record the flow again.',
                { path: prefix }
            );
        }
    }
};

/**
 * A Resolver for a reference trace, with the words for a step it holds no entry for.
 * @typedef {{ resolve: Resolver, missing: (step: ReplayStep) => string }} TraceResolver
 */

/**
 * Hands a step the outcome of the entry a resolver matched it to.
 * @typedef {(entry: TraceEntry, step: ReplayStep) => ReplayOutcome} AnswerFrom
 */

/**
 * The outcome a recorded entry hands its step. An entry the recorder could not record stops the replay rather than
 * run live under `onMissing`, since the recorded run ran the step.
 * @param {TraceEntry} entry
 * @param {ReplayStep} step
 * @returns {ReplayOutcome}
 */
const recordedOutcome = (entry, step) => {
    if (entry.unrecorded !== undefined) {
        throw unrecordedError(
            `outcome for '${step.name}' at path '${step.path}'`,
            entry.unrecorded,
            "The recorded run ran the step, so onMissing: 'execute' does not run it again. To replay past it,",
            { command: step.name, index: step.index, path: step.path }
        );
    }
    // Only a hand-built trace can hold a value the copy cannot encode.
    try {
        return entryToOutcome(entry);
    } catch {
        throw replayError(
            `Trace entry for '${step.name}' at path '${step.path}' holds a value JSON cannot encode, such as a ` +
                'BigInt. A recorded trace never does, so write the entry as JSON would store it.',
            { command: step.name, index: step.index, path: step.path }
        );
    }
};

/**
 * A trace's entries indexed for matching by path: each entry by its path, the kind of node the recorded run had at
 * each position its steps passed through, the recorded decisions that cancelled branches, and the last attempt of
 * each Retry that gave up and ran its fallback.
 * @typedef {{
 *   entries: TraceEntry[],
 *   byPath: Map<string | undefined, TraceEntry>,
 *   kinds: Map<string, NodeKind>,
 *   cancellations: TraceEntry[],
 *   gaveUpAfter: Map<string, number>
 * }} PathIndex
 */

/**
 * @param {TraceEntry[]} entries - Every one with a path
 * @returns {PathIndex}
 */
const indexByPath = (entries) => {
    const byPath = new Map(entries.map((e) => [e.path, e]));
    // A recorder never writes a duplicate path, and keeping either entry would hand a branch the wrong result.
    if (byPath.size !== entries.length) {
        throw replayError('Trace has duplicate step paths.');
    }
    return {
        entries,
        byPath,
        kinds: new Map(entries.flatMap((e) => nodesAlong(/** @type {string} */ (e.path)))),
        cancellations: entries.filter(isDecisionEntry).filter((e) => e.result?.cancelled === true),
        gaveUpAfter: lastAttemptsBeforeFallback(entries)
    };
};

/**
 * The last attempt each Retry made before it ran its fallback, by the Retry's position. Only a fallback proves the
 * recorded Retry gave up: a missing attempt can also be one an `onBeforeCommand` hook vetoed.
 * @param {TraceEntry[]} entries
 * @returns {Map<string, number>}
 */
const lastAttemptsBeforeFallback = (entries) => {
    /** @type {Map<string, number>} */
    const lastAttempt = new Map();
    /** @type {Set<string>} */
    const fellBack = new Set();
    for (const { path } of entries) {
        if (typeof path !== 'string') continue;
        for (const { kind, node, n } of segmentsOf(path).slice(0, -1)) {
            if (kind === 'Fallback') fellBack.add(node);
            if (kind === 'Attempt')
                lastAttempt.set(node, Math.max(lastAttempt.get(node) ?? 0, /** @type {number} */ (n)));
        }
    }
    return new Map([...lastAttempt].filter(([at]) => fellBack.has(at)));
};

/**
 * Matches each step to the entry at its path, which tells two `Parallel` branches calling the same Command apart
 * whatever order they finish in. A Parallel's step is named 'Parallel', as its decision's entry is, so one comparison
 * covers a Command and a decision; `replayEffect` hands a decision to the Parallel's `op`, and with none recorded the
 * Parallel replays by timing.
 * @param {PathIndex} recorded
 * @param {AnswerFrom} answerFrom
 * @returns {TraceResolver}
 */
const resolveByPath = (recorded, answerFrom) => {
    /** @type {Resolver} */
    const resolve = (step) => {
        const entry = recorded.byPath.get(step.path);
        if (entry) {
            if (entry.command !== step.name) throw timeParadox(step, entry.command);
            return answerFrom(entry, step);
        }
        throwIfReshaped(recorded, step);
        throwIfRetriedPast(recorded, step);
        if (stoppedInProduction(recorded, step.path)) throw replayCutError(/** @type {string} */ (step.path));
        throwIfAttemptUnrecorded(recorded, step);
        return undefined;
    };
    const missing = (/** @type {ReplayStep} */ step) => `Trace has no step at path '${step.path}' for '${step.name}'`;
    return { resolve, missing };
};

/**
 * Refuses a step the trace lacks when the trace recorded another kind of node along its path, as when a Command was
 * added where a Retry was. That is a change of shape, which reported as missing would run live under 'execute'.
 * @param {PathIndex} recorded
 * @param {ReplayStep} step
 */
const throwIfReshaped = (recorded, step) => {
    const nodes = nodesAlong(/** @type {string} */ (step.path));
    const diverged = nodes.find(([at, kind]) => (recorded.kinds.get(at) ?? kind) !== kind);
    if (!diverged) return;
    const [at, kind] = diverged;
    const recordedKind = /** @type {NodeKind} */ (recorded.kinds.get(at));
    const actual = kind === 'Command' ? step.name : kind;
    const expected =
        recordedKind === 'Command' ? /** @type {TraceEntry} */ (recorded.byPath.get(at)).command : recordedKind;
    const article = (/** @type {NodeKind} */ node) => (node === 'Undo' ? 'an' : 'a');
    const flowHad = kind === 'Command' ? `flow asked for '${actual}'` : `flow has ${article(kind)} ${kind} there`;
    const traceHad =
        recordedKind === 'Command'
            ? `trace recorded '${expected}'`
            : `trace recorded ${article(recordedKind)} ${recordedKind} there` +
              firstStepIn(recorded.entries, at, recordedKind);
    throw timeParadoxAt(`path '${at}'`, `${flowHad}, ${traceHad}`, {
        index: step.index,
        path: at,
        expected,
        actual
    });
};

/**
 * Refuses a step the trace lacks in an attempt past the last one a recorded Retry made before it gave up, as when
 * `retries` was raised. That is a change of shape too, which reported as missing would run live under 'execute'.
 * @param {PathIndex} recorded
 * @param {ReplayStep} step
 */
const throwIfRetriedPast = (recorded, step) => {
    if (typeof step.path !== 'string') return;
    for (const { kind, node: at, n } of segmentsOf(step.path).slice(0, -1)) {
        const attempt = /** @type {number} */ (n);
        const last = recorded.gaveUpAfter.get(at);
        if (kind === 'Attempt' && last !== undefined && attempt > last) {
            throw timeParadoxAt(
                `path '${at}'`,
                `this Retry asks for attempt ${attempt}, and the trace recorded it giving up after attempt ${last}.`,
                { index: step.index, path: at, expected: last, actual: attempt }
            );
        }
    }
};

/**
 * Refuses a step the trace lacks in an attempt of a Retry the trace has nothing for, when it has the attempt before.
 * The recorded Retry stopped there, either because the flow's Retry now makes more attempts or because a hook vetoed
 * this one, and a trace cannot tell which; either way the step must not run live, so it is refused under any
 * `onMissing`. With a recorded fallback, `throwIfRetriedPast` names the change as a TimeParadox first.
 * @param {PathIndex} recorded
 * @param {ReplayStep} step
 */
const throwIfAttemptUnrecorded = (recorded, step) => {
    if (typeof step.path !== 'string') return;
    const recordedUnder = (/** @type {string} */ prefix) => recorded.entries.some((e) => e.path?.startsWith(prefix));
    for (const { kind, node: at, n } of segmentsOf(step.path).slice(0, -1)) {
        const attempt = kind === 'Attempt' ? /** @type {number} */ (n) : 0;
        if (attempt > 0 && !recordedUnder(`${at}r${attempt}/`) && recordedUnder(`${at}r${attempt - 1}/`)) {
            throw replayError(
                `Trace has no step at path '${step.path}' for '${step.name}', which is attempt ${attempt} of the ` +
                    `Retry at path '${at}', and the trace's last attempt there is ${attempt - 1}. Either the Retry ` +
                    'now makes more attempts than the recorded one did, or a hook vetoed this attempt in the recorded ' +
                    'run; replaying it would run the real Command, so the replay stops here under any onMissing.',
                { command: step.name, index: step.index, path: step.path }
            );
        }
    }
};

/**
 * Names the first Command the trace recorded inside the Retry, Parallel or Undo at `at`, for a message.
 * @param {TraceEntry[]} entries
 * @param {string} at
 * @param {NodeKind} kind
 * @returns {string}
 */
const firstStepIn = (entries, at, kind) => {
    const opens = kind === 'Undo' ? [`${at}d/`, `${at}u/`] : [`${at}${kind === 'Retry' ? 'r' : 'p'}`];
    const inside = entries.find(
        (e) => opens.some((o) => e.path?.startsWith(o)) && !isDecisionEntry(e) && !isUndoStartEntry(e)
    );
    return inside ? `, with '${inside.command}' at path '${inside.path}'` : '';
};

/**
 * Whether a step lies in a branch a recorded decision cancelled: any branch but the trigger, or every branch of a
 * Parallel cancelled from outside. Production stopped there, so the step throws a cut, which `runCommand` or
 * `runParallel` catches to stop the branch, and a replay's undo decision reads as a refusal. A step inside an undo in
 * that branch, under a `<n>u/` segment, is no cut: a replay starts an undo only where the record says production did,
 * and production runs a started undo to its end with no signal, so its steps are answered or missing like any other.
 * @param {PathIndex} recorded
 * @param {string | undefined} stepPath
 * @returns {boolean}
 */
const stoppedInProduction = (recorded, stepPath) => {
    if (typeof stepPath !== 'string') return false;
    const segments = segmentsOf(stepPath);
    return recorded.cancellations.some((e) => {
        // The branch of the cancelled Parallel the step lies in, and the steps inside it.
        const i = segments.findIndex((segment) => segment.kind === 'Branch' && `${segment.node}p` === e.path);
        if (i === -1 || segments.slice(i + 1, -1).some((segment) => segment.kind === 'Undo')) return false;
        // A decision that names its cuts has stopped every branch it cut, so a step reached past them ran in production.
        if (e.result.cut !== undefined) return false;
        return e.result.branch === null || segments[i].n !== e.result.branch;
    });
};

/**
 * Matches steps to entries in order, for a trace without paths. That is exact for a sequential flow, but completion
 * order cannot tell `Parallel` branches apart, so a step inside one is refused rather than guessed.
 * @param {TraceEntry[]} entries
 * @param {AnswerFrom} answerFrom
 * @returns {TraceResolver}
 */
const resolveInOrder = (entries, answerFrom) => {
    /** @type {Resolver} */
    const resolve = (step) => {
        // A trace with no paths predates recorded decisions, so a Parallel replays by timing.
        if (step.type === 'Parallel') return undefined;
        if (isInsideParallel(step.path)) {
            throw replayError(
                `Trace carries no paths, so '${step.name}' inside a Parallel cannot be matched positionally.`,
                { command: step.name, path: step.path }
            );
        }
        // It predates undo decisions too, and outside every Parallel nothing is cancelled, so every boundary starts
        // its undos.
        if (step.type === 'UndoStart') return { result: 'started' };
        const entry = entries[step.index];
        if (!entry) return undefined;
        if (entry.command !== step.name) throw timeParadox(step, entry.command);
        return answerFrom(entry, step);
    };
    const missing = (/** @type {ReplayStep} */ step) => `Trace exhausted: no entry #${step.index} for '${step.name}'`;
    return { resolve, missing };
};

/**
 * The error for a step a replay has no outcome for, which it refuses to run live. For a trace it says whether a cap
 * may have dropped the step or the recorded run may never have reached it, since the fix differs. A Resolver is
 * usually a test's answers, so for one it names the step to answer.
 * @param {ReplayStep} step
 * @param {((step: ReplayStep) => string) | undefined} describe - `fromTrace`'s `missing`; a Resolver has none
 * @param {number} droppedEntries - How many entries the trace dropped under `maxEntries`
 * @param {StepInFlight[] | undefined} inFlight - What a run that never ended was in the middle of
 * @returns {Error}
 */
const missingStepError = (step, describe, droppedEntries, inFlight) => {
    if (inFlight?.some((started) => started.path === step.path)) {
        return recordingEndedError(
            step,
            `'${step.name}' at path '${step.path}' was in flight when the recorded run stopped, so it may or may not ` +
                'have taken effect, and the trace holds no answer for it. Ask the service it calls.'
        );
    }
    if (inFlight && droppedEntries === 0) {
        return recordingEndedError(
            step,
            `The recorded run stopped before it started '${step.name}' at path '${step.path}', so the trace holds ` +
                'nothing from there on.'
        );
    }
    const what = describe ? describe(step) : `The Resolver has no answer for '${step.name}' at path '${step.path}'`;
    const lacking = describe ? 'the trace also lacks' : 'the Resolver has no answer for either';
    const runsLive =
        `onMissing: 'execute' runs such a step for real, and every step after it that ${lacking}, so pass it ` +
        'only where every Command the flow can still reach goes to a test double or only reads.';
    const why = !describe
        ? `Give the Resolver an answer for this step. ${runsLive}`
        : droppedEntries > 0
          ? `The trace dropped ${droppedEntries} entries under maxEntries, so the recorded run may have reached ` +
            'this step and the recorder not kept it; record the flow with a higher maxEntries to replay past it.'
          : 'The recorded run may never have reached it: a Command an onBeforeCommand hook vetoed leaves no ' +
            'entry, and neither does a step the flow reaches now that it did not then, such as one added ' +
            `past the end of the recording. ${runsLive}`;
    return replayError(`${what}; refusing to run the real Command. ${why}`, {
        command: step.name,
        index: step.index,
        path: step.path
    });
};

/**
 * The error for a step or a decision past the end of a trace whose run never ended.
 * @param {ReplayStep} step
 * @param {string} message
 * @returns {Error}
 */
const recordingEndedError = (step, message) =>
    Object.defineProperty(
        replayError(message, { command: step.name, index: step.index, path: step.path }),
        recordingEnded,
        { value: true }
    );

/** What each cause the recorder writes means, and what fixes it, for a replay error. */
const unrecordedReasons = new Map([
    [
        'redact',
        [
            'redact threw on it or returned undefined',
            'make redact handle every value it is given, null included, and return a value for each'
        ]
    ],
    [
        'copy',
        [
            'it could not be copied, as when it holds NaN, Infinity, a BigInt or a getter that throws',
            'keep it to plain data'
        ]
    ]
]);

/**
 * The error for a replay that needs a value the recorder could not record.
 * @param {string} what - What the trace lacks, as the message names it
 * @param {unknown} cause - Why, as the trace records it
 * @param {string} lead - What that means for this replay, leading into the fix
 * @param {Object} props - The fields that locate it, such as `path`
 * @returns {Error}
 */
const unrecordedError = (what, cause, lead, props) => {
    // A cause the recorder does not write, as a hand-built trace may hold, is not guessed at.
    const [reason, fix] = unrecordedReasons.get(/** @type {string} */ (cause)) ?? [
        'it could not be recorded',
        'find out what kept it out'
    ];
    return replayError(
        `The trace holds no ${what}: ${reason}, so the recorder left it out. ${lead} ${fix}, and record the flow again.`,
        props
    );
};

/**
 * Why the recorder left one of a trace's own fields out, or `undefined` when it did not.
 * @param {TraceLog | undefined} traceLog
 * @param {'initialInput' | 'context'} field
 * @returns {unknown}
 */
const unrecordedCause = (traceLog, field) => {
    const fields = /** @type {any} */ (traceLog?.unrecorded);
    return isObject(fields) ? fields[field] : undefined;
};

/**
 * @typedef {Object} ReplayOptions
 * @property {any} [context] - Context for `Ask`; defaults to the context a trace recorded.
 * @property {boolean} [fastRetry] - Waits no time between Retry attempts. On by default.
 * @property {boolean} [hooks] - Runs the replay inside the hooks `configureEffect` installed, with the resolver
 *           innermost. Off by default, so a replay cannot reach a telemetry backend or a guardrail that does I/O.
 * @property {'throw' | 'execute'} [onMissing] - What to do with a step the resolver has no recording for. `'throw'`
 *           (default) fails the replay, so no side effect can occur. `'execute'` runs the real Command, so pass it
 *           only where the Commands reach test doubles or only read. A trace that dropped entries refuses it.
 * @property {(step: ReplayStep, outcome: ReplayOutcome | undefined) => void} [onResolved] - Observes each step.
 * @property {(value: any, name: string, kind: string) => any} [redact] - Masks the replay's outcome before it is
 *           compared with the trace's. Needed only where the recorder's `redact` masks a value the flow computed.
 */

/**
 * What a replay returns: the flow's own outcome and, for a trace, the recorded entries the flow never asked for. A
 * flow that stops early mismatches nothing, so `unreached` is the only sign that a step went away. A trace that
 * recorded its outcome also gets `changed`: `null` when the replay ended the same way, else where the two first
 * differ.
 * @typedef {{ result: SuccessState | FailureState, unreached?: TraceEntry[], changed?: OutcomeChange | null }} Replay
 */

/**
 * Where a replay's outcome first differs from the recorded one: a path such as `$.value[0].slot`, and the value each
 * holds there.
 * @typedef {{ path: string, recorded: any, replayed: any }} OutcomeChange
 */

/**
 * Replays a flow, feeding recorded outcomes to its Commands instead of running them. No side effect can occur by
 * default: the interpreter executes a Command only as the `op` it hands `onStep`, and the `onStep` here calls `op`
 * only under `onMissing: 'execute'`. Async, so a malformed trace rejects rather than throwing.
 *
 * @param {Effect} effect - The Effect tree, rebuilt from the recorded initial input
 * @param {Resolver | TraceLog | TraceEntry[]} traceOrResolver - A reference-format trace, or a Resolver supplying
 *        each Command's recorded outcome (`undefined` if it has none) for traces stored in another shape.
 * @param {ReplayOptions} [options]
 * @returns {Promise<Replay>} `{ result, unreached }` for a trace, `{ result }` for a Resolver
 */
const replayEffect = async (effect, traceOrResolver, options = {}) => {
    checkOptions(options, 'replayEffect', {
        context: contextOptionRule,
        fastRetry: [isBoolean, 'true or false'],
        hooks: [isBoolean, 'true or false'],
        onMissing: [(value) => value === 'throw' || value === 'execute', "'throw' or 'execute'"],
        onResolved: [isFunction, 'a function'],
        redact: [isFunction, 'a function']
    });
    const {
        context: givenContext,
        fastRetry = true,
        hooks = false,
        onMissing = 'throw',
        onResolved,
        redact = noRedact
    } = options ?? {};
    const fromResolver = typeof traceOrResolver === 'function';
    /** @type {Set<TraceEntry>} */
    const reached = new Set();
    const { resolve, missing } = fromResolver
        ? { resolve: traceOrResolver, missing: undefined }
        : fromTrace(traceOrResolver, { onEntry: (entry) => void reached.add(entry) });
    // Only a trace log carries metadata; a bare entries array and a Resolver carry none.
    const traceLog = fromResolver || Array.isArray(traceOrResolver) ? undefined : traceOrResolver;
    const context = replayContext(traceLog, givenContext);
    const droppedEntries = droppedEntriesOf(traceLog, onMissing);
    const inFlight = traceLog?.inFlight;
    const hook = replayHook({ resolve, missing, onResolved, onMissing, droppedEntries, inFlight });
    // Raised by `execute` at the first Ask, so a flow that reads no context replays without one.
    const noContext =
        givenContext == null && traceLog?.context === undefined
            ? () =>
                  replayError(
                      'The flow reads the context at an Ask, and this replay has none: ' +
                          `${fromResolver ? 'a Resolver holds no context' : 'the trace recorded none'}, ` +
                          'so pass options.context.',
                      { field: 'context' }
                  )
            : undefined;
    /** @param {string} path */
    const unnamed = (path) =>
        replayError(
            `A replay reached a Command with no name at path '${path}'. A replay tells steps apart by name, so two ` +
                "unnamed Commands that traded places would each be handed the other's recorded result. Name its " +
                'function, as in const cmdLoadUser = () => db.loadUser(id), or set meta.name; to replay a trace ' +
                "recorded while it was unnamed, set meta.name to 'anonymous'.",
            { path, command: 'anonymous' }
        );

    // A replay fault becomes a Failure here, outside the flow, where nothing can absorb it.
    let result;
    try {
        // The recorded name, so an onRun hook a replay runs under `hooks` names the run as production did.
        const recordedName = traceLog?.flowName;
        const flowName = isString(recordedName) ? recordedName : undefined;
        result = await interpret(
            effect,
            context,
            { onStep: hook.onStep, inherit: hooks, flowName },
            fastRetry,
            noContext,
            unnamed,
            hook.undoDecision
        );
    } catch (e) {
        if (hook.failure) throw hook.failure.error;
        if (!hasMark(e, replayFault)) throw e;
        result = Failure(e);
    }
    if (fromResolver) return { result };
    // `fromTrace` has already checked the shape.
    const entries = Array.isArray(traceOrResolver) ? traceOrResolver : traceOrResolver.trace;
    const unreached = entries.filter((entry) => !reached.has(entry));
    const recorded = traceLog?.outcome;
    if (recorded === undefined) return { result, unreached };
    return { result, unreached, changed: outcomeChange(recorded, result, redact) };
};

/**
 * Where a replay's outcome first differs from the one a trace recorded, or `null` when they are the same. The
 * replay's is recorded as `recordOutcome` recorded the trace's, so both are compared as JSON, through the same
 * `redact`. One that cannot be copied differs at the root. A throw from `redact` rejects the replay, as one from
 * `onResolved` does.
 * @param {RecordedOutcome} recorded
 * @param {SuccessState | FailureState} result
 * @param {(value: any, name: string, kind: string) => any} redact
 * @returns {OutcomeChange | null}
 */
const outcomeChange = (recorded, result, redact) => {
    const failed = result.type === 'Failure';
    const copied = recordPart('copy', () => snapshot(failed ? serializeError(result.error, false) : result.value));
    if ('unrecorded' in copied) return { path: '$', recorded, replayed: undefined };
    const redacted = redactCopy(redact, copied.value, 'outcome', failed ? 'error' : 'result');
    const replayed = failed
        ? { type: 'Failure', error: remarked(redacted, isErrorCopy(copied.value)) }
        : { type: 'Success', value: redacted };
    return firstDifference(recorded, replayed, '$') ?? null;
};

/**
 * The first place two JSON values differ, with the value each holds there, or `undefined` when they are equal. A key
 * that is not an identifier is written in brackets, as `$.value["order-id"]`.
 * @param {any} recorded
 * @param {any} replayed
 * @param {string} path
 * @returns {OutcomeChange | undefined}
 */
const firstDifference = (recorded, replayed, path) => {
    if (Array.isArray(recorded) && Array.isArray(replayed)) {
        for (let i = 0; i < Math.max(recorded.length, replayed.length); i++) {
            const found = firstDifference(recorded[i], replayed[i], `${path}[${i}]`);
            if (found) return found;
        }
        return undefined;
    }
    const isRecord = (/** @type {any} */ value) => isObject(value) && !Array.isArray(value);
    if (isRecord(recorded) && isRecord(replayed)) {
        for (const key of new Set([...Object.keys(recorded), ...Object.keys(replayed)])) {
            const at = /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
            const found = firstDifference(recorded[key], replayed[key], at);
            if (found) return found;
        }
        return undefined;
    }
    return recorded === replayed ? undefined : { path, recorded, replayed };
};

/**
 * The context a replay runs with: the one passed in, else the one the trace recorded, else `{}`. Another context can
 * take another branch at an `Ask` with nothing to flag it, so a trace whose context was not recorded needs one passed.
 * @param {TraceLog | undefined} traceLog
 * @param {any} given - `options.context`
 * @returns {any}
 */
const replayContext = (traceLog, given) => {
    const cause = unrecordedCause(traceLog, 'context');
    if (given == null && cause !== undefined) {
        throw unrecordedError(
            'context',
            cause,
            'A replay with an empty one could take another branch at an Ask: pass options.context, or',
            { field: 'context' }
        );
    }
    // A recorded `null` is what production ran with, so only a trace that holds no context gets `{}`.
    const recorded = traceLog?.context === undefined ? {} : traceLog.context;
    return given ?? recorded;
};

/**
 * How many entries a trace dropped under `maxEntries`. A capped trace lacks steps the recorded run ran, so it refuses
 * `onMissing: 'execute'`, which could run one of them again.
 * @param {TraceLog | undefined} traceLog
 * @param {'throw' | 'execute'} onMissing
 * @returns {number}
 */
const droppedEntriesOf = (traceLog, onMissing) => {
    const dropped = Number(traceLog?.dropped) || 0;
    const capped = dropped > 0;
    if (capped && onMissing === 'execute') {
        throw replayError(
            `The trace dropped ${dropped} entries under maxEntries, so a step it lacks may be one ` +
                "the recorded run reached, and onMissing: 'execute' would run it again. Replay without it to stop at the " +
                'first missing step, or record the flow with a higher maxEntries.'
        );
    }
    return dropped;
};

/**
 * The `onStep` a replay runs the flow under, the `undoDecision` it hands `interpret`, and the first error a Resolver or
 * `onResolved` raised, or a Resolver's answer that is not an outcome. The replay rejects with that error rather than
 * letting it count as the Command failing.
 * @typedef {{ onStep: StepRunner, undoDecision: UndoDecision, failure: { error: unknown } | undefined }} ReplayHook
 */

/**
 * Builds the `onStep` that answers each step of a replay from `resolve`: the recorded outcome in place of a Command,
 * the recorded decision for a Parallel, and for a step with no record, a refusal or, under `onMissing: 'execute'`, the
 * real Command. Its `undoDecision` answers each decision to start an undo the same way, outside `onStep`.
 * @param {{
 *   resolve: Resolver,
 *   missing: ((step: ReplayStep) => string) | undefined,
 *   onResolved: ((step: ReplayStep, outcome: ReplayOutcome | undefined) => void) | undefined,
 *   onMissing: 'throw' | 'execute',
 *   droppedEntries: number,
 *   inFlight: StepInFlight[] | undefined
 * }} replay
 * @returns {ReplayHook}
 */
const replayHook = ({ resolve, missing, onResolved, onMissing, droppedEntries, inFlight }) => {
    let index = 0;
    /** Keeps the first callback failure for the replay to reject with, and returns a stand-in nothing in the flow absorbs. */
    const stopWith = (/** @type {unknown} */ error) => {
        hook.failure ??= { error };
        return asHarnessError(new Error('A replay callback failed.'));
    };

    /**
     * Asks for a step's recorded outcome. A replay fault from `fromTrace` passes as it is.
     * @param {ReplayStep} step
     * @returns {ReplayOutcome | undefined}
     */
    const answer = (step) => {
        let outcome;
        try {
            outcome = resolve(step);
        } catch (error) {
            if (hasMark(error, harnessError)) throw error;
            throw stopWith(error);
        }
        if (outcome === undefined || isReplayOutcome(outcome)) return outcome;
        throw stopWith(
            new TypeError(
                'A Resolver answers with { result }, { error }, or undefined for a step it has no record of, and it ' +
                    `answered ${describeValue(outcome)} for '${step.name}' at path '${step.path}'.`
            )
        );
    };

    /** @type {StepRunner} */
    const onStep = async (op, { name, type, path }) => {
        if (type === 'Parallel') {
            // A Parallel's step carries its recorded decision into `op`, where `runBranches` reproduces it. It is not
            // a Command: `index` still counts Commands, and `onResolved` still sees only them.
            const outcome = answer({ index, name, type, path, branches: branchesOf(path) });
            return await op(outcome !== undefined && 'result' in outcome ? outcome.result : undefined);
        }
        const step = { index: index++, name, type, path, branches: branchesOf(path) };
        const outcome = answer(step);
        if (onResolved) {
            try {
                onResolved(step, outcome);
            } catch (error) {
                throw stopWith(error);
            }
        }
        if (outcome === undefined) {
            const started = inFlight?.find((other) => other.path === path);
            if (started && started.command !== name) throw timeParadox(step, started.command);
            if (onMissing !== 'execute') throw missingStepError(step, missing, droppedEntries, inFlight);
            return await op();
        }
        if ('error' in outcome) throw outcome.error;
        return outcome.result;
    };

    /**
     * Answers a boundary's decision to start an undo from `resolve`, synchronously, for `decideStart`, which
     * `interpret` hands it to. A cut is a refusal, since production never decided there. A decision with no record is
     * a missing step where the live decision would start the undo, since a replay starts one only where the run did;
     * a live refusal stands, since it starts nothing and the next boundary decides again.
     * @type {UndoDecision}
     */
    const undoDecision = (asked, live) => {
        /** @type {ReplayStep} */
        const step = { index, ...asked };
        let outcome;
        try {
            outcome = answer(step);
        } catch (error) {
            if (hasMark(error, replayCut)) return false;
            throw error;
        }
        if (outcome === undefined) {
            if (!live || onMissing === 'execute') return live;
            throw undecidedError(step, missing, droppedEntries, inFlight);
        }
        const decision = 'result' in outcome ? outcome.result : undefined;
        if (decision === 'started' || decision === 'refused') return decision === 'started';
        throw replayError(
            `The decision to start the undo at path '${undoOfDecision(String(step.path))}' must be answered ` +
                `{ result: 'started' } or { result: 'refused' }, and the replay was given ${describeValue(outcome)}.`,
            { command: step.name, index: step.index, path: step.path }
        );
    };

    /** @type {ReplayHook} */
    const hook = { onStep, undoDecision, failure: undefined };
    return hook;
};

/**
 * The error for a decision to start an undo that a replay has no record of, where a live run would start it.
 * @param {ReplayStep} step
 * @param {((step: ReplayStep) => string) | undefined} describe - `fromTrace`'s `missing`; a Resolver has none
 * @param {number} droppedEntries - How many entries the trace dropped under `maxEntries`
 * @param {StepInFlight[] | undefined} inFlight - What a run that never ended was in the middle of
 * @returns {Error}
 */
const undecidedError = (step, describe, droppedEntries, inFlight) => {
    if (inFlight && droppedEntries === 0) {
        return recordingEndedError(
            step,
            'The recorded run stopped before it decided whether to start the undo at path ' +
                `'${undoOfDecision(String(step.path))}', so the trace holds nothing from there on.`
        );
    }
    const what = describe ? describe(step) : `The Resolver has no answer for 'Undo' at path '${step.path}'`;
    const why = !describe
        ? "Answer it with { result: 'started' } or { result: 'refused' }, or pass onMissing: 'execute' to decide it " +
          'as a live run would.'
        : droppedEntries > 0
          ? `The trace dropped ${droppedEntries} entries under maxEntries, so the recorded run may have made this ` +
            'decision and the recorder not kept it; record the flow with a higher maxEntries to replay past it.'
          : 'The trace holds no decision for it: either this replay undoes work where the recorded run did not, as ' +
            "when the flow changed, or the run was recorded without the recorder's onUndoStart. Record the flow " +
            'again, installing the hooks of a recorder you wire by hand, as recordEffect does, or pass onMissing: ' +
            "'execute' to decide it as a live run would.";
    return replayError(
        `${what}, the decision to start the undo at path '${undoOfDecision(String(step.path))}', which this replay ` +
            `would start. A replay starts an undo only where the recorded run started it. ${why}`,
        { command: step.name, index: step.index, path: step.path }
    );
};

/**
 * Replays a reference-format trace and narrates each step. Rebuilds the flow from the recorded input, reports the
 * outcome, and names any recorded steps that were never reached.
 *
 * @param {(input: any) => Effect} flowFn - The same flow function that produced the trace
 * @param {TraceLog} traceLog - A trace from `recordEffect` or a `recorder`
 * @param {Object} [options]
 * @param {(...args: any[]) => void} [options.log] - Defaults to `console.log`
 * @param {any} [options.context] - Overrides the context stored on the trace
 * @param {string} [options.version] - Current build id; warns when it differs from the trace's
 * @param {(value: any, name: string, kind: string) => any} [options.redact] - Passed to `replayEffect`
 * @returns {Promise<Replay>} `{ result, unreached }`, and `changed` for a trace that recorded its outcome, as
 *          `replayEffect` returns them
 */
const timeTravel = async (flowFn, traceLog, options = {}) => {
    checkOptions(options, 'timeTravel', {
        log: [isFunction, 'a function'],
        context: contextOptionRule,
        version: null,
        redact: [isFunction, 'a function']
    });
    const { log = console.log, context, version, redact } = options ?? {};
    checkFlowFn(flowFn, 'timeTravel');
    // Checked here, since timeTravel reads the trace's own fields before `replayEffect` checks its shape.
    const trace = checkTrace(traceLog, 'timeTravel', "a trace from recordEffect or a recorder's toTrace", false);
    const { initialInput, flowName } = traceLog;
    const inputCause = unrecordedCause(traceLog, 'initialInput');
    if (inputCause !== undefined) {
        throw unrecordedError('initialInput', inputCause, 'The flow is rebuilt from it, so', { field: 'initialInput' });
    }

    // Built before the warnings, since a root `effectPipe` or `effectGen` built from undefined shows the recorded input
    // was undefined; a throw is held so the warnings still come first.
    /** @type {Effect | undefined} */
    let root;
    /** @type {{ error: unknown } | undefined} */
    let buildFault;
    let inputKept = false;
    try {
        root = flowFn(initialInput);
        inputKept = flowInputs.has(root);
    } catch (error) {
        buildFault = { error };
    }
    for (const warning of traceWarnings(traceLog, trace, version, inputKept)) log(warning);
    const decisions = trace.filter(isDecisionEntry);
    const starts = trace.filter(isUndoStartEntry).length;
    const counts = [
        counted(trace.length - decisions.length - starts, 'recorded step'),
        ...(decisions.length ? [counted(decisions.length, 'Parallel decision')] : []),
        ...(starts ? [counted(starts, 'undo decision')] : [])
    ];
    const listed = counts.length > 1 ? `${counts.slice(0, -1).join(', ')} and ${counts.at(-1)}` : counts[0];
    log(`Replaying '${flowName || 'flow'}': ${listed}`);
    log(`Initial input: ${formatForLog(initialInput)}`);
    const { inFlight } = traceLog;
    const labelled = (/** @type {string} */ name, /** @type {any} */ meta) =>
        meta === undefined ? name : `${name} ${formatForLog(meta, 0)}`;
    if (inFlight) {
        // The Parallel around a Command in flight has not ended either, and says nothing the Command does not.
        const commands = inFlight.filter((started) => !isDecisionEntry(started));
        const names = commands.map((started) => labelled(started.command, started.meta)).join(', ');
        log(
            'The recorded run never ended. ' +
                (names ? `In flight when it stopped: ${names}` : 'No Command was in flight when it stopped.')
        );
    }
    /** @type {NarratedStep[]} */
    const narrated = [];
    const recordedAt = recordedEntries(trace);
    let replay;
    try {
        if (buildFault) throw buildFault.error;
        // `replayEffect` defaults the context to the trace's.
        replay = await replayEffect(/** @type {Effect} */ (root), traceLog, {
            context,
            redact,
            onResolved: (step, outcome) => {
                if (outcome === undefined) {
                    // Any other step the trace does not hold is refused by `replayEffect`, not narrated here.
                    const started = inFlight?.find(({ command, path }) => path === step.path && command === step.name);
                    if (started) narrated.push({ step, line: `${labelled(step.name, started.meta)} was in flight` });
                    return;
                }
                // Written now, before the flow is handed the answer and can change it.
                const recorded = recordedAt(step);
                const label = labelled(step.name, recorded?.meta);
                const line =
                    'error' in outcome
                        ? `${label} threw${timing(recorded)} ${formatForLog(outcome.error, 0)}`
                        : `${label} returned${timing(recorded)} ${formatForLog(outcome.result, 0)}`;
                narrated.push({ step, line });
            }
        });
    } finally {
        // Once the replay has ended, so a step's place in the flow orders it rather than when it finished, and a
        // replay that rejects still shows the steps it reached.
        const decisionAt = new Map(decisions.map((e) => [e.path, e.result]));
        for (const line of narrationTree(narrated, decisionAt)) log(line);
    }
    const { result, unreached = [], changed } = replay;
    if (result.type === 'Failure' && hasMark(result.error, recordingEnded)) {
        log(`The replay stopped where the recording does: ${result.error.message}`);
    } else {
        log(`Replay finished with state: ${result.type}`);
        log(
            result.type === 'Failure' ? `Error: ${formatForLog(result.error)}` : `Result: ${formatForLog(result.value)}`
        );
    }
    const warning = unreachedWarning(result, unreached);
    if (warning !== undefined) log(warning);
    if (changed === undefined) return { result, unreached };
    log(
        changed === null
            ? 'The outcome is the one recorded.'
            : `The outcome differs from the one recorded at ${changed.path}: recorded ` +
                  `${formatForLog(changed.recorded, 0)}, replayed ${formatForLog(changed.replayed, 0)}.`
    );
    return { result, unreached, changed };
};

/**
 * Names a number of things, for a message.
 * @param {number} count
 * @param {string} thing - Singular
 * @returns {string}
 */
const counted = (count, thing) => `${count} ${thing}${count === 1 ? '' : 's'}`;

/**
 * A Command a replay answered, and its line in `timeTravel`'s narration.
 * @typedef {{ step: ReplayStep, line: string }} NarratedStep
 */

/**
 * One position in a sequence of steps, as `timeTravel` draws it: a Command, or a `Parallel`, `Retry` or `Undo`
 * holding a sequence per branch or attempt, keyed by its number, with a fallback last, or an Undo's step and undo.
 * @typedef {{ kind: 'step', narrated: NarratedStep }
 *   | { kind: 'Parallel' | 'Retry' | 'Undo', decisionPath: string, groups: Map<number, StepSequence> }} StepNode
 * @typedef {Map<number, StepNode>} StepSequence
 */

/**
 * Draws the steps a replay answered as the flow they ran in, from their paths: `3p1/0r2/0` is the first step of
 * attempt 2 of the first step of branch 1 of the Parallel at position 3, and `1u/0` the first step of the undo of the
 * Undo at position 1.
 * @param {NarratedStep[]} narrated
 * @param {Map<string | undefined, any>} decisionAt - Each recorded Parallel decision, by its path
 * @returns {string[]}
 */
const narrationTree = (narrated, decisionAt) => {
    /** @type {StepSequence} */
    const root = new Map();
    for (const entry of narrated) {
        const segments = segmentsOf(entry.step.path ?? String(entry.step.index));
        let sequence = root;
        for (const segment of segments.slice(0, -1)) {
            let node = /** @type {Exclude<StepNode, { kind: 'step' }> | undefined} */ (sequence.get(segment.step));
            if (node === undefined) {
                node = {
                    kind: /** @type {'Parallel' | 'Retry' | 'Undo'} */ (nodeKinds[segment.kind]),
                    decisionPath: `${segment.node}p`,
                    groups: new Map()
                };
                sequence.set(segment.step, node);
            }
            // The fallback sorts after every attempt, and an Undo's undo after its step.
            const key =
                segment.kind === 'Fallback'
                    ? Infinity
                    : segment.kind === 'UndoStep' || segment.kind === 'Undo'
                      ? Number(segment.kind === 'Undo')
                      : /** @type {number} */ (segment.n);
            let inner = node.groups.get(key);
            if (inner === undefined) {
                inner = new Map();
                node.groups.set(key, inner);
            }
            sequence = inner;
        }
        sequence.set(/** @type {PathSegment} */ (segments.at(-1)).step, { kind: 'step', narrated: entry });
    }
    const nodeLine = (/** @type {Exclude<StepNode, { kind: 'step' }>} */ node) => {
        if (node.kind !== 'Parallel') return node.kind;
        const decision = decisionAt.get(node.decisionPath);
        const cancelled =
            decision?.cancelled !== true
                ? ''
                : decision.branch === null
                  ? ', cancelled by an enclosing Parallel'
                  : `, cancelled by branch ${decision.branch}`;
        return `Parallel${cancelled}${decision?.settled === true ? ', settled' : ''}`;
    };
    /** @type {string[]} */
    const lines = [];
    /** Draws `[label, node]` pairs under `indent`, each a line, and a node holding more than one step as a subtree. */
    const draw = (/** @type {[string, StepNode | StepSequence][]} */ rows, /** @type {string} */ indent) =>
        rows.forEach(([label, content], i) => {
            const last = i === rows.length - 1;
            const lead = `${indent}${last ? '└─ ' : '├─ '}${label}`;
            const inner = `${indent}${last ? '   ' : '│  '}`;
            if (content instanceof Map) {
                const only = content.size === 1 ? [...content.values()][0] : undefined;
                // A branch or attempt holding one Command reads as one line.
                if (only?.kind === 'step') lines.push(`${lead}: ${only.narrated.line}`);
                else {
                    lines.push(lead);
                    draw(rowsOf(content), inner);
                }
            } else if (content.kind === 'step') lines.push(`${lead}${content.narrated.line}`);
            else {
                lines.push(`${lead}${nodeLine(content)}`);
                // Branches run at the same time, so array order is restored rather than taken from the order each
                // first answered in, which a replay happens to keep.
                const sorted = [...content.groups].sort(([a], [b]) => a - b);
                const label = (/** @type {number} */ key) =>
                    content.kind === 'Undo'
                        ? ['step', 'undo'][key]
                        : key === Infinity
                          ? 'fallback'
                          : `${content.kind === 'Parallel' ? 'branch' : 'attempt'} ${key}`;
                draw(
                    sorted.map(([key, group]) => [label(key), group]),
                    inner
                );
            }
        });
    // A sequence's steps run one after another, so the order they first answered in is already their order.
    const rowsOf = (/** @type {StepSequence} */ sequence) =>
        /** @type {[string, StepNode][]} */ ([...sequence.values()].map((node) => ['', node]));
    draw(rowsOf(root), '');
    return lines;
};

/**
 * The warnings `timeTravel` gives before it replays: a trace recorded at another build, one that holds no initial
 * input for a flow whose trace could not have held one, and steps a replay cannot tell apart.
 * @param {TraceLog} traceLog
 * @param {TraceEntry[]} trace - Its entries, checked
 * @param {string | undefined} version - The build replaying it
 * @param {boolean} inputKept - Whether `effectPipe` or `effectGen` built the flow's root, so a trace keeps its input
 * @returns {string[]}
 */
const traceWarnings = (traceLog, trace, version, inputKept) => {
    const warnings = [];
    if (version && traceLog.version && version !== traceLog.version) {
        warnings.push(`Warning: trace was recorded at ${traceLog.version}, replaying against ${version}.`);
    }
    if (traceLog.initialInput === undefined && !inputKept) {
        warnings.push(
            'Warning: the trace holds no initial input, so the flow is rebuilt from undefined. A trace holds the ' +
                'input only of a flow effectPipe or effectGen built, and this one was built some other way. If the ' +
                'flow takes an input, build its outermost flow with effectPipe or effectGen.'
        );
    }
    const anonymous = trace.filter((e) => e.command === 'anonymous').length;
    if (anonymous > 0) {
        warnings.push(
            `Warning: ${anonymous} of the recorded steps are named 'anonymous', usually inline arrow Commands, so ` +
                'this replay cannot tell them apart and would not notice two of them trading places. Name them with ' +
                'a const or meta.name.'
        );
    }
    return warnings;
};

/**
 * Looks up the entry each step was answered from, for narration: by path, or by position for a trace without paths.
 * @param {TraceEntry[]} trace
 * @returns {(step: ReplayStep) => TraceEntry | undefined}
 */
const recordedEntries = (trace) => {
    const byPath = new Map(trace.filter(hasPath).map((e) => [e.path, e]));
    return (step) => byPath.get(step.path) ?? trace[step.index];
};

/**
 * How long a recorded step took, for narration, to a tenth of a millisecond, since timer jitter swamps the
 * microseconds the trace keeps.
 * @param {TraceEntry | undefined} recorded
 * @returns {string}
 */
const timing = (recorded) => {
    if (typeof recorded?.durationMs !== 'number') return '';
    const shown = recorded.durationMs.toFixed(1);
    return ` in ${shown === '0.0' ? '<0.1' : shown}ms`;
};

/**
 * The warning for recorded steps a replay never reached, or `undefined`. A replay fault already names where the flow
 * diverged, and is told by its mark, since a flow's own error can share its name.
 * @param {SuccessState | FailureState} result
 * @param {TraceEntry[]} unreached
 * @returns {string | undefined}
 */
const unreachedWarning = (result, unreached) => {
    const haltedByReplay = result.type === 'Failure' && hasMark(result.error, replayFault);
    if (unreached.length === 0 || haltedByReplay) return undefined;
    const names = unreached.map((e) => (hasPath(e) ? `${e.command} (path '${e.path}')` : e.command));
    const count = unreached.length === 1 ? '1 recorded step was' : `${unreached.length} recorded steps were`;
    return `Warning: ${count} never reached: ${names.join(', ')}. The flow diverged.`;
};

/**
 * Prints a value for narration. An Error's hidden `name` and `message` are spread in wherever one sits, a Retry's
 * `lastError` included, and a value JSON cannot print falls back to `String`, since narration must not be what fails a
 * replay.
 * @param {any} v
 * @param {number} [indent] - 0 prints it on one line, as a line of `timeTravel`'s tree does
 * @returns {string | undefined}
 */
const formatForLog = (v, indent = 2) => {
    try {
        const withMessages = (/** @type {string} */ key, /** @type {any} */ value) =>
            value instanceof Error ? { ...value, name: value.name, message: value.message } : value;
        return JSON.stringify(v, withMessages, indent);
    } catch {
        return String(v);
    }
};

// #endregion

export {
    Success,
    Failure,
    Command,
    Ask,
    Retry,
    Parallel,
    Undo,
    Final,
    effectPipe,
    runEffect,
    configureEffect,
    observer,
    recorder,
    recordEffect,
    replayEffect,
    timeTravel,
    commandName,
    effectGen,
    step
};
