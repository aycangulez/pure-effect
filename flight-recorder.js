// @ts-check

import { AsyncLocalStorage } from 'node:async_hooks';
import { configureEffect, recorder, Failure } from './index.js';

/** @import { EffectConfiguration, RunWrapper, StepRunner, TraceEntry, TraceLog, SuccessState, FailureState, RecorderOptions, UndoFailureListener, UndoStartListener, ParallelDecision } from "./index.js" */

/**
 * The flight recorder: records every run of an application without touching any call site, one trace per run, and
 * keeps the runs worth replaying. `recordEffect` covers tests and scripts, where one call holds the whole run.
 */

/**
 * @typedef {Object} RecordingOptions
 * @property {((trace: TraceLog, kept: KeptRun) => Promise<void> | void) | undefined} [sink] - Receives each kept trace, to
 *           write to S3 or a database, and why it was kept. Hand slow writes to a queue rather than awaiting them
 *           inside a request.
 * @property {RecorderOptions['redact']} [redact] - Scrubs every value before it enters the
 *           trace: results, serialized errors, and the stored `initialInput` and `context`, told apart by `kind`.
 *           It receives a copy, so changing it in place never reaches the run. A value it throws on is left out of
 *           the trace, which marks where, as is one the recorder cannot copy.
 * @property {number | undefined} [maxEntries] - Caps trace length, 500 by default; the overflow is reported as `dropped`.
 * @property {boolean | undefined} [stack] - Records stack traces for thrown errors.
 * @property {boolean | undefined} [recordOutcome] - Records how each run ended in its trace, through `redact`, so a
 *           replay can say whether it ends the same way. On by default; `false` leaves it out.
 * @property {string | undefined} [version] - Commit or build id, attached to each trace, so `timeTravel` can warn
 *           when it replays a trace against another build.
 * @property {((result: SuccessState<any> | FailureState<any>, run: RecordedRun) => boolean) | undefined} [keep] - Decides
 *           which runs reach the sink, from the outcome and the run: its name, kind, trace entries and failed undos,
 *           in place of `sample`'s defaults, so it keeps no baseline unless it keeps successful runs itself. Return
 *           `true` to keep everything. A run whose own code threw is offered as a Failure carrying the thrown error.
 *           Not given with `sample`.
 * @property {SampleOptions | undefined} [sample] - Keeps a share of each kind of run, and a baseline of successful
 *           runs, with a cap on how many traces a flow stores in a minute, and other shares for the flows `flows`
 *           names. Without `sample` or `keep`, its defaults decide: every run that failed, threw or had a failed
 *           undo, and a successful run of each flow an hour.
 * @property {((event: JournalEvent) => void) | undefined} [journal] - Receives each step of every run as it starts and
 *           as it ends, to append to a file, so a process that is killed leaves behind what its runs were doing. Read
 *           it back with `unfinishedRuns`. It must be synchronous, since a write still pending when the process dies
 *           is lost. Off by default.
 * @property {((error: unknown, run: ReportedRun) => void) | undefined} [onSinkError] - Receives an error thrown by `keep` or
 *           `sink`, and the first `journal` throws in a run, with the run it happened in. Defaults to `console.error`.
 * @property {((failures: UndoFailure[], run: ReportedRun) => Promise<void> | void) | undefined} [onUndoFailed] - Receives the
 *           run's failed undos with their live errors, and the run, once per run that had any, kept or not. Defaults to
 *           `console.error`, which prints the errors as the trace keeps them, after `redact`. A throw from it goes to
 *           `onSinkError`.
 * @property {((message: string, flowName?: string) => void) | undefined} [onWarning] - Receives a warning, once per flow, about a
 *           kept trace that will not replay as recorded: it has no input, `maxEntries` cut it short, some of its values
 *           could not be recorded, its outcome could not be recorded, or some of its steps are named 'anonymous'.
 *           Defaults to `console.warn`.
 */

/**
 * A failed undo as the core reports it, with its live error.
 * @typedef {{ name: string, path: string, error: unknown }} UndoFailure
 */

/**
 * Why the flight recorder kept a trace: the run's kind, and whether it was kept as its flow's baseline of successful
 * runs rather than by a share or by `keep`.
 * @typedef {{ kind: RunKind, baseline: boolean }} KeptRun
 */

/**
 * What `keep` is told about a run beside its outcome: its `flowName`, `''` for a run with none, its kind as `sample`
 * counts it, its trace's entries, and its failed undos, `[]` for none.
 * @typedef {{ flowName: string, kind: RunKind, entries: TraceEntry[], undoFailed: UndoFailure[] }} RecordedRun
 */

/**
 * Which run a report is about: its `flowName`, `''` for a run with none, and the context it ran with, the live object
 * rather than the copy a trace keeps, so it has not been through `redact`.
 * @typedef {{ flowName: string, context: any }} ReportedRun
 */

/**
 * What `journal` is handed, each with the `run` it belongs to, an ID of its own, and the time as an ISO string: a run
 * starting, with its trace so far, a step starting, a step or a decision to undo recorded, one `maxEntries` left out,
 * an undo that failed, and a run that ended, its trace stored if it was kept. All of it has been through `redact`.
 * @typedef {{ run: string, at: string } & (
 *     | { event: 'run', trace: TraceLog }
 *     | { event: 'start', command: string, path: string, meta?: unknown }
 *     | { event: 'entry', entry: TraceEntry }
 *     | { event: 'dropped', path: string }
 *     | { event: 'undoFailed', failure: NonNullable<TraceLog['undoFailed']>[number] }
 *     | { event: 'end' }
 * )} JournalEvent
 */

/**
 * A run the journal holds no end for: its ID, when it started, the trace of what it finished, and the steps that had
 * started and not ended. Such a step may or may not have taken effect.
 * @typedef {{ run: string, startedAt: string, trace: TraceLog, inFlight: { command: string, path: string, meta?: unknown, startedAt: string }[] }} UnfinishedRun
 */

/**
 * The share of each kind of run to keep, from 0 to 1, a baseline of successful runs, and a cap. Every run is one kind: `undoFailed` if an undo in it failed, else
 * `threw` if a Command in it threw or its own code did, whatever it ended in, else `failed` if it ended in a Failure
 * or a settled Parallel in it collected one, else `succeeded`.
 * @typedef {Object} SampleRates
 * @property {number | undefined} [undoFailed] - The share of runs in which an undo failed. 1 by default.
 * @property {number | undefined} [threw] - The share of runs in which something threw. 1 by default.
 * @property {number | undefined} [failed] - The share of runs that ended in a Failure a step returned, or in which a
 *           settled Parallel collected one. 1 by default.
 * @property {number | undefined} [succeeded] - The share of runs that succeeded. 0 by default.
 * @property {number | undefined} [perMinute] - The most traces one flow stores in a minute, of every kind together.
 *           No cap by default.
 * @property {number | false | undefined} [baseline] - Also stores a successful run of each flow every this many
 *           minutes, the first one at once, so a bug that returns wrong data without failing leaves a trace. 60 by
 *           default; `Infinity` stores only the first, and `false` none.
 */

/**
 * The shares for every flow, and under `flows` the ones a flow replaces, by its `flowName`. A flow's entry replaces
 * only the keys it names.
 * @typedef {SampleRates & { flows?: Record<string, SampleRates> | undefined }} SampleOptions
 */

/** @typedef {'undoFailed' | 'threw' | 'failed' | 'succeeded'} RunKind */

/**
 * An event before the run and the time are added, for each kind of event on its own.
 * @template E
 * @typedef {E extends unknown ? Omit<E, 'run' | 'at'> : never} Unstamped
 */

/**
 * What the hooks tell a run's journal.
 * @typedef {Object} RunJournal
 * @property {(event: Unstamped<JournalEvent>) => void} write
 * @property {(command: string, path: string, meta: unknown) => void} started
 * @property {(path: string) => void} deciding
 * @property {(path: string) => void} ended
 */

/** What `sample` keeps when a key is left out, which is what the flight recorder keeps without `sample` or `keep`. */
const defaultRates = { undoFailed: 1, threw: 1, failed: 1, succeeded: 0, perMinute: Infinity, baseline: 60 };

/**
 * Describes a value for an error message.
 * @param {unknown} value
 * @returns {string}
 */
const describe = (value) => {
    if (value === null || value === undefined) return String(value);
    if (Array.isArray(value)) return 'an array';
    if (typeof value === 'object' || typeof value === 'function')
        return `a${typeof value === 'object' ? 'n' : ''} ${typeof value}`;
    return typeof value === 'string' ? JSON.stringify(value) : `the ${typeof value} ${String(value)}`;
};

/** What an option that is a function has to pass, and the words for it. @type {[(value: unknown) => boolean, string]} */
const functionRule = [(value) => typeof value === 'function', 'a function'];
/** @type {[(value: unknown) => boolean, string]} */
const booleanRule = [(value) => typeof value === 'boolean', 'true or false'];

/**
 * Every option `recordingHooks` reads, with the test its value has to pass. `null` for one checked elsewhere or that
 * takes any value.
 * @type {Record<string, [(value: any) => boolean, string] | null>}
 */
const optionRules = {
    sink: functionRule,
    redact: functionRule,
    maxEntries: [
        (value) => value === Infinity || (Number.isInteger(value) && value >= 1),
        'a positive integer or Infinity'
    ],
    stack: booleanRule,
    recordOutcome: booleanRule,
    version: null,
    sample: null,
    keep: functionRule,
    journal: functionRule,
    onSinkError: functionRule,
    onUndoFailed: functionRule,
    onWarning: functionRule
};

/**
 * Refuses options that are not an object, a name `recordingHooks` does not read, and a value it cannot use, since a
 * misspelt `redact` would store every value unmasked. An option set to `undefined` keeps its default. It stands in for
 * the core's `checkOptions`, which `index.js` does not export.
 * @param {any} options
 */
const checkRecordingOptions = (options) => {
    if (typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError(`recordingHooks' options must be an object, got ${describe(options)}.`);
    }
    const known = Object.keys(optionRules);
    const unknown = Object.keys(options).find((name) => !known.includes(name));
    if (unknown !== undefined) {
        const list = `${known.slice(0, -1).join(', ')} and ${known[known.length - 1]}`;
        throw new TypeError(`recordingHooks has no option named '${unknown}'; its options are ${list}.`);
    }
    for (const [name, rule] of Object.entries(optionRules)) {
        const value = options[name];
        if (rule === null || value === undefined || rule[0](value)) continue;
        throw new TypeError(`recordingHooks' ${name} must be ${rule[1]}, got ${describe(value)}.`);
    }
};

/**
 * Refuses rates that are not an object, a key they do not have, a share outside 0 to 1, and a cap that is not a
 * positive integer. A key set to `undefined` keeps its default.
 * @param {any} rates
 * @param {string} source - Where they were given, as the message names it
 * @param {string[]} known - The keys they may hold
 */
const checkRates = (rates, source, known) => {
    if (rates === null || typeof rates !== 'object' || Array.isArray(rates)) {
        throw new TypeError(`${source} must be an object, got ${describe(rates)}.`);
    }
    const unknown = Object.keys(rates).find((key) => !known.includes(key));
    if (unknown !== undefined) {
        throw new TypeError(`${source} has no key named '${unknown}'; its keys are ${known.join(', ')}.`);
    }
    for (const kind of ['undoFailed', 'threw', 'failed', 'succeeded']) {
        const share = rates[kind];
        if (share !== undefined && !(typeof share === 'number' && share >= 0 && share <= 1)) {
            throw new TypeError(`${source}.${kind} must be a number from 0 to 1, got ${describe(share)}.`);
        }
    }
    const { perMinute } = rates;
    if (perMinute !== undefined && !(Number.isInteger(perMinute) && perMinute >= 1)) {
        throw new TypeError(`${source}.perMinute must be a positive integer, got ${describe(perMinute)}.`);
    }
    const { baseline } = rates;
    const minutes = baseline === Infinity || (Number.isInteger(baseline) && baseline >= 1);
    if (baseline !== undefined && baseline !== false && !minutes) {
        throw new TypeError(
            `${source}.baseline must be a whole number of minutes from 1, Infinity or false, got ${describe(baseline)}.`
        );
    }
};

/**
 * Builds the function that decides whether a run of one kind is kept, from `sample`, and whether as its flow's
 * baseline. A share is counted rather than drawn at random: each flow keeps the first run of a kind and then every
 * run that brings the share back up to date, so one in ten is the first, the eleventh and so on. A successful run no
 * share keeps is kept as the baseline when the flow has stored none for `baseline` minutes. The cap comes after
 * both, and counts one flow's kept traces of every kind in a minute that starts with the first of them.
 * @param {SampleOptions} sample
 * @returns {(kind: RunKind, flowName: string) => { baseline: boolean } | undefined}
 */
const sampler = (sample) => {
    const rateNames = Object.keys(defaultRates);
    checkRates(sample, "recordingHooks' sample", [...rateNames, 'flows']);
    const { flows = {}, ...shared } = sample;
    checkRates(flows, "recordingHooks' sample.flows", Object.keys(flows ?? {}));
    for (const [name, rates] of Object.entries(flows))
        checkRates(rates, `recordingHooks' sample.flows.${name}`, rateNames);
    const given = (/** @type {SampleRates} */ rates) =>
        Object.fromEntries(Object.entries(rates).filter(([, value]) => value !== undefined));
    const ratesFor = (/** @type {string} */ flowName) => ({
        ...defaultRates,
        ...given(shared),
        // Own keys only, so a flow named 'constructor' gets no rates from Object.prototype.
        ...(Object.hasOwn(flows, flowName) ? given(flows[flowName]) : {})
    });
    /** How much of its share each kind of each flow is owed, as `kind:flowName`. A run is kept once it reaches 1. */
    const owed = new Map();
    /** @type {Map<string, { started: number, kept: number }>} Each flow's current minute. */
    const minutes = new Map();
    /** @type {Map<string, number>} When each flow last stored a successful run, by any rule. */
    const lastSucceeded = new Map();
    /** Whether a share keeps this run, which counts it toward the share either way. */
    const shareDue = (/** @type {string} */ key, /** @type {number} */ share) => {
        if (share <= 0) return false;
        // Starts one share short of 1, so the first run is kept.
        const credit = (owed.get(key) ?? 1 - share) + share;
        // A little under 1 counts, since ten additions of 0.1 fall just short of it.
        const due = credit >= 1 - 1e-9;
        owed.set(key, due ? credit - 1 : credit);
        return due;
    };
    /** Whether the flow is owed a baseline: it has stored no successful run, or none for `baseline` minutes. */
    const baselineDue = (/** @type {string} */ flowName, /** @type {number | false} */ baseline, now = Date.now()) => {
        if (baseline === false) return false;
        const last = lastSucceeded.get(flowName);
        return last === undefined || now - last >= baseline * 60_000;
    };
    /** Whether the cap leaves room for one more trace of the flow this minute, which it then takes. */
    const withinCap = (/** @type {string} */ flowName, /** @type {number} */ perMinute, now = Date.now()) => {
        if (perMinute === Infinity) return true;
        let minute = minutes.get(flowName);
        if (!minute || now - minute.started >= 60_000) minutes.set(flowName, (minute = { started: now, kept: 0 }));
        if (minute.kept >= perMinute) return false;
        minute.kept++;
        return true;
    };
    return (kind, flowName) => {
        const rates = ratesFor(flowName);
        const byShare = shareDue(`${kind}:${flowName}`, rates[kind]);
        const asBaseline = !byShare && kind === 'succeeded' && baselineDue(flowName, rates.baseline);
        if (!(byShare || asBaseline) || !withinCap(flowName, rates.perMinute)) return undefined;
        if (kind === 'succeeded') lastSucceeded.set(flowName, Date.now());
        return { baseline: asBaseline };
    };
};

/**
 * Builds the three hooks that record each run, without installing them, so the caller decides where recording sits
 * among its other hooks.
 *
 * @param {RecordingOptions} [options]
 * @returns {EffectConfiguration}
 */
export function recordingHooks(options) {
    const given = options ?? {};
    checkRecordingOptions(given);
    const {
        sink = async () => {},
        redact,
        maxEntries = 500,
        stack,
        recordOutcome = true,
        version,
        sample,
        keep,
        journal,
        onSinkError = (error, run) => console.error(`Recording failed for '${run.flowName || 'flow'}':`, error),
        onUndoFailed,
        onWarning = (message) => console.warn(message)
    } = given;
    // `keep` is called with two arguments, so a third parameter, as one written for its older shape declares, would
    // always be undefined.
    if (keep !== undefined && keep.length > 2) {
        throw new TypeError(
            `recordingHooks' keep declares ${keep.length} parameters, and it is called with two: (result, run), and ` +
                'run holds its flowName, kind, entries and undoFailed.'
        );
    }
    if (sample !== undefined && keep !== undefined) {
        throw new TypeError(
            'recordingHooks takes sample or keep, not both: sample keeps a share of each kind of run, and keep ' +
                'decides each run itself.'
        );
    }
    // Without either, `sample`'s defaults decide. A keep written by hand decides alone, and keeps no baseline.
    const decide =
        keep === undefined
            ? sampler(sample === undefined ? {} : sample)
            : (
                  /** @type {RunKind} */ kind,
                  /** @type {string} */ flowName,
                  /** @type {SuccessState<any> | FailureState<any>} */ result,
                  /** @type {TraceEntry[]} */ entries,
                  /** @type {UndoFailure[]} */ undoFailed
              ) => (keep(result, { flowName, kind, entries, undoFailed }) ? { baseline: false } : undefined);
    // One recorder per run, found through async-local scope: a single shared recorder would mix concurrent runs.
    // `head` holds the trace's own fields, packaged as the run starts rather than after it.
    // `collected` notes a settled Parallel that collected a Failure, which the run's outcome does not show.
    // `journal` writes the run to the journal, when there is one.
    /** @type {AsyncLocalStorage<{ rec: ReturnType<typeof recorder>, head: TraceLog, failed: UndoFailure[], collected: boolean, journal: RunJournal | undefined }>} */
    const scope = new AsyncLocalStorage();
    /** Warnings already given, as `kind:flowName`. */
    const warned = new Set();
    /** Warns once per kind of warning and flow. */
    const warnOnce = (/** @type {string} */ kind, /** @type {string} */ flowName, /** @type {string} */ message) => {
        if (warned.has(`${kind}:${flowName}`)) return;
        warned.add(`${kind}:${flowName}`);
        onWarning(`Recording '${flowName || 'flow'}': ${message}`, flowName);
    };

    /**
     * A Command's `meta` as its entry will hold it, for the line written before the entry exists, or `undefined` for
     * one with nothing to say or that cannot be recorded. A recorder of its own packs it, as an input whose `redact`
     * is told it is a `meta`, so the copying and the rule for a `redact` that throws stay the core's.
     * @param {string} command
     * @param {unknown} meta
     */
    const recordedMeta = (command, meta) => {
        if (meta === null || typeof meta !== 'object') return undefined;
        const packed = recorder({
            redact: ({ name, ...rest }) => {
                if (Object.keys(rest).length === 0) return undefined;
                return redact ? redact(rest, command, 'meta') : rest;
            }
        });
        return packed.toTrace({ initialInput: meta }).initialInput;
    };

    /**
     * Writes one run to the journal. A journal that throws changes nothing about the run, and is reported once for it,
     * since a full disk would otherwise report every step.
     * @param {(event: JournalEvent) => void} journal
     * @param {ReturnType<typeof recorder>} rec
     * @param {ReportedRun} reportedRun
     */
    const runJournal = (journal, rec, reportedRun) => {
        const run = crypto.randomUUID();
        let reported = false;
        const report = (/** @type {unknown} */ error) => {
            if (!reported) reportSinkError(error, reportedRun);
            reported = true;
        };
        const write = (/** @type {Unstamped<JournalEvent>} */ event) => {
            try {
                const returned = /** @type {unknown} */ (journal({ run, at: new Date().toISOString(), ...event }));
                if (!(returned instanceof Promise)) return;
                returned.catch(report);
                warnOnce(
                    'journal',
                    reportedRun.flowName,
                    'journal returned a Promise. It must be synchronous, as appendFileSync is, since a write still ' +
                        'pending when the process dies is lost.'
                );
            } catch (error) {
                report(error);
            }
        };
        /** The paths of the steps that have started and have no entry yet. @type {Set<string>} */
        const open = new Set();
        let written = 0;
        /** Writes the entries recorded since the last call. Branches share one list, so some may be another's. */
        const writeEntries = () => {
            for (; written < rec.entries.length; written++) {
                const entry = rec.entries[written];
                open.delete(/** @type {string} */ (entry.path));
                write({ event: 'entry', entry });
            }
        };
        return {
            write,
            started: (/** @type {string} */ command, /** @type {string} */ path, /** @type {unknown} */ meta) => {
                open.add(path);
                const recorded = recordedMeta(command, meta);
                write({ event: 'start', command, path, ...(recorded !== undefined && { meta: recorded }) });
            },
            /** A decision to undo has no start of its own, being made at once. */
            deciding: (/** @type {string} */ path) => void open.add(path),
            /** Called once a step has ended: one still open then is one `maxEntries` left out. */
            ended: (/** @type {string} */ path) => {
                writeEntries();
                if (open.delete(path)) write({ event: 'dropped', path });
            }
        };
    };

    /** @type {RunWrapper} */
    const onRun = async (op, { flowName, initialInput, context }) => {
        const rec = recorder({ redact, maxEntries, stack });
        const reportedRun = { flowName: flowName ?? '', context };
        // Packaged before the run, so a Command that changes its input or context cannot rewrite what the trace says
        // the run received, and a run that stops before its first Command keeps both. `toTrace` never throws, which
        // matters here, where a throw would stop the run before it started: a value it cannot record is left out and
        // named in the trace's `unrecorded`.
        const head = rec.toTrace({ flowName, initialInput, context, version });
        /** @type {UndoFailure[]} The run's failed undos as the core reported them, with their live errors. */
        const failed = [];
        const journalled = journal && runJournal(journal, rec, reportedRun);
        journalled?.write({ event: 'run', trace: head });
        const store = { rec, head, failed, collected: false, journal: journalled };
        return scope.run(store, async () => {
            /** @type {{ result: SuccessState<any> | FailureState<any> } | { error: unknown }} */
            let outcome;
            try {
                outcome = { result: await op() };
            } catch (error) {
                outcome = { error };
            }
            // A run whose own code threw is kept as a Failure: it is the one most worth replaying.
            const result = 'result' in outcome ? outcome.result : Failure(outcome.error);
            // The outcome is packed with the entries, once the run has ended.
            const tail = rec.toTrace(recordOutcome ? { outcome: result } : {});
            // Recording never decides the outcome: a keep or sink that throws is reported, not returned.
            // A throw from the report, like one from `keep`, goes to `onSinkError`, and neither stops the other.
            if (failed.length > 0) {
                try {
                    await reportUndoFailed([...failed], tail.undoFailed ?? [], reportedRun);
                } catch (error) {
                    reportSinkError(error, reportedRun);
                }
            }
            try {
                // Checked for every run, kept or not, since the name decides how runs are counted, not only stored.
                if (!flowName) {
                    warnOnce(
                        'unnamed',
                        '',
                        'the run has no flowName, so its traces, shares, baseline and perMinute cap are pooled with ' +
                            "every other unnamed run. Name each run in runEffect's call configuration, as in " +
                            "runEffect(flow, context, { flowName: 'placeOrder' })."
                    );
                }
                const { dropped = 0, trace } = tail;
                const threw = 'error' in outcome || trace.some((entry) => entry.threw === true);
                const kind =
                    failed.length > 0
                        ? 'undoFailed'
                        : threw
                          ? 'threw'
                          : result.type === 'Failure' || store.collected
                            ? 'failed'
                            : 'succeeded';
                const kept = decide(kind, flowName ?? '', result, trace, [...failed]);
                if (kept) {
                    const unrecordedFields = { ...head.unrecorded, ...tail.unrecorded };
                    const unrecorded =
                        Object.keys(head.unrecorded ?? {}).length +
                        trace.filter((e) => e.unrecorded !== undefined).length;
                    warnAboutReplay(flowName, initialInput, dropped, trace, unrecorded, 'outcome' in unrecordedFields);
                    await sink(
                        {
                            ...head,
                            ...('outcome' in tail && { outcome: tail.outcome }),
                            ...(tail.undoFailed !== undefined && { undoFailed: tail.undoFailed }),
                            ...(Object.keys(unrecordedFields).length > 0 && { unrecorded: unrecordedFields }),
                            dropped,
                            trace
                        },
                        { kind, baseline: kept.baseline }
                    );
                }
            } catch (error) {
                reportSinkError(error, reportedRun);
            }
            // Last, so a process killed while its sink was storing the trace leaves the run in the journal.
            journalled?.write({ event: 'end' });
            if ('error' in outcome) throw outcome.error;
            return outcome.result;
        });
    };

    /**
     * Warns, once per flow, about a kept trace that will not replay as recorded.
     * @param {string} flowName
     * @param {unknown} initialInput
     * @param {number} dropped
     * @param {TraceEntry[]} trace
     * @param {number} unrecorded - How many values the trace leaves out because they could not be recorded
     * @param {boolean} noOutcome - Whether `recordOutcome` could not record how the run ended
     */
    const warnAboutReplay = (flowName, initialInput, dropped, trace, unrecorded, noOutcome) => {
        if (initialInput === undefined) {
            warnOnce(
                'input',
                flowName,
                'the flow carries no input, so its traces hold none and timeTravel rebuilds it from undefined. ' +
                    'If the flow takes an input, build its outermost flow with effectPipe or effectGen and call it with ' +
                    'that input; one wrapped in a Final, Retry or Parallel records none. If it takes no input, ignore ' +
                    'this.'
            );
        }
        if (dropped > 0) {
            warnOnce(
                'capped',
                flowName,
                `a kept trace dropped ${dropped} entries under maxEntries (${maxEntries}), so it replays only up to ` +
                    'the first step it lacks. Raise maxEntries for this flow to replay whole runs.'
            );
        }
        if (unrecorded > 0) {
            warnOnce(
                'unrecorded',
                flowName,
                `${unrecorded} of the values a kept trace holds could not be recorded, because redact threw on them or ` +
                    'returned undefined, or they could not be copied, so it replays only up to the first of them. ' +
                    'Make redact handle every value it is given, null included, and return a value for each, and ' +
                    "keep Commands' results to plain data."
            );
        }
        if (noOutcome) {
            warnOnce(
                'outcome',
                flowName,
                'a kept trace holds no outcome, because redact threw on it or returned undefined, or it could not be ' +
                    'copied, so a replay cannot say whether it ends the same way. Make redact handle the value ' +
                    "named 'outcome', and keep what the flow returns to plain data."
            );
        }
        const anonymous = trace.filter((entry) => entry.command === 'anonymous').length;
        if (anonymous > 0) {
            warnOnce(
                'anonymous',
                flowName,
                `${anonymous} of its steps are named 'anonymous', usually inline arrow Commands, so a replay cannot ` +
                    'tell them apart and would not notice two of them trading places. Name them with a const, as in ' +
                    'const cmdLoadOrder = () => ..., or with meta.name.'
            );
        }
    };

    /**
     * Hands a run's failed undos to the `onUndoFailed` given. By default it prints the copies the trace keeps, passed
     * through `redact`, since a live error can hold what `redact` keeps out of stored traces.
     * @param {UndoFailure[]} failures - As the core reported them
     * @param {NonNullable<TraceLog['undoFailed']>} copies - As the trace keeps them
     * @param {ReportedRun} run
     */
    const reportUndoFailed = async (failures, copies, run) => {
        if (onUndoFailed) return await onUndoFailed(failures, run);
        console.error(
            `Undo failed in '${run.flowName || 'flow'}': ` + copies.map((copy) => copy.path).join(', '),
            ...copies.map((copy) => ('error' in copy ? copy.error : copy))
        );
    };

    /** A reporter that throws does not change the run either. */
    const reportSinkError = (/** @type {unknown} */ error, /** @type {ReportedRun} */ run) => {
        try {
            onSinkError(error, run);
        } catch {}
    };

    /**
     * Outside a recorded run there is no store, so the Command runs untouched. `step` must be passed on: a replay
     * matches steps on its path. A Parallel's `op` returns its decision, whose `failed` marks the run for `sample`.
     * @type {StepRunner}
     */
    const onStep = async (op, step) => {
        const store = scope.getStore();
        if (!store) return await op();
        store.journal?.started(step.name, step.path, step.meta);
        /** @type {unknown} */
        let returned;
        try {
            returned = await store.rec.hooks.onStep(op, step);
        } finally {
            store.journal?.ended(step.path);
        }
        if (step.type === 'Parallel') {
            const decision = /** @type {ParallelDecision} */ (returned);
            if (decision.failed?.length) store.collected = true;
        }
        return returned;
    };

    /**
     * Keeps a failed undo for the run's report and for `keep`, and hands it to the run's recorder, which stores it
     * through `redact`. Outside a recorded run there is no store, so nothing is kept.
     * @type {UndoFailureListener}
     */
    const onUndoFailedHook = (failure, context) => {
        const store = scope.getStore();
        if (!store) return;
        store.failed.push(failure);
        store.rec.hooks.onUndoFailed(failure, context);
        const recorded = store.journal && store.rec.toTrace().undoFailed?.at(-1);
        if (recorded) store.journal?.write({ event: 'undoFailed', failure: recorded });
    };

    /**
     * Hands each undo start decision to the run's recorder. Outside a recorded run there is no store, so nothing is kept.
     * @type {UndoStartListener}
     */
    const onUndoStartHook = (start, context) => {
        const store = scope.getStore();
        if (!store) return;
        store.journal?.deciding(start.path);
        store.rec.hooks.onUndoStart(start, context);
        store.journal?.ended(start.path);
    };

    return { onRun, onStep, onUndoFailed: onUndoFailedHook, onUndoStart: onUndoStartHook };
}

/**
 * Installs recording as its own layer and returns the function that removes it. Call it once per process: layers
 * stack, so a second call records every run twice.
 *
 * @param {RecordingOptions} [options]
 */
export function enableRecording(options) {
    return configureEffect(recordingHooks(options));
}

/**
 * Reads back what `journal` was handed and rebuilds each run that never ended, oldest first: the trace of the steps it
 * finished, and the steps it was in the middle of. A run still going in a live process looks the same as one that died.
 *
 * @param {Iterable<string | JournalEvent>} events - The journal's lines, or the events themselves. A line that is not
 *        a journal event, such as one cut short as the process died, is skipped.
 * @returns {UnfinishedRun[]}
 */
export function unfinishedRuns(events) {
    if (typeof events === 'string') {
        throw new TypeError("unfinishedRuns takes the journal's lines, got one string. Pass text.split('\\n').");
    }
    /** @type {Map<string, UnfinishedRun>} */
    const runs = new Map();
    for (const line of events) {
        const event = typeof line === 'string' ? parseEvent(line) : line;
        if (!event) continue;
        const { run: id, at } = event;
        if (event.event === 'end') {
            runs.delete(id);
            continue;
        }
        let run = runs.get(id);
        if (!run) {
            // Without its first line a run's input and context are unknown, so its trace says so and is not rebuilt
            // from `undefined`.
            const head =
                event.event === 'run' ? event.trace : { unrecorded: { initialInput: 'journal', context: 'journal' } };
            runs.set(id, (run = { run: id, startedAt: at, trace: { ...head, dropped: 0, trace: [] }, inFlight: [] }));
        }
        const { trace } = run;
        const close = (/** @type {string | undefined} */ path) => {
            run.inFlight = run.inFlight.filter((step) => step.path !== path);
        };
        if (event.event === 'start') {
            const { command, path, meta } = event;
            run.inFlight.push({ command, path, ...(meta !== undefined && { meta }), startedAt: at });
        } else if (event.event === 'entry') {
            trace.trace.push(event.entry);
            close(event.entry.path);
        } else if (event.event === 'dropped') {
            trace.dropped = (trace.dropped ?? 0) + 1;
            close(event.path);
        } else if (event.event === 'undoFailed') (trace.undoFailed ??= []).push(event.failure);
    }
    // The trace says it too, so one stored on its own still tells a replay that its run never ended.
    return [...runs.values()].map((run) => ({ ...run, trace: { ...run.trace, inFlight: run.inFlight } }));
}

const eventNames = ['run', 'start', 'entry', 'dropped', 'undoFailed', 'end'];

/**
 * The journal event a line holds, or `undefined` for any other line.
 * @param {string} line
 * @returns {JournalEvent | undefined}
 */
const parseEvent = (line) => {
    try {
        const event = JSON.parse(line);
        return eventNames.includes(event?.event) && typeof event.run === 'string' ? event : undefined;
    } catch {
        return undefined;
    }
};
