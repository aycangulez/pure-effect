// @ts-check

// Random flows, each built twice from one seeded spec: once as pipelines only, and once with generator flows mixed in.
// The two must do the same thing, and every generator body must close as the README says. Timing comes from chains of
// setImmediate calls, so a run is the same every time and a failure reproduces from its seed:
// FUZZ_SEED=<seed> FUZZ_N=1 npx mocha test/fuzz.js. FUZZ_SCALE multiplies the number of flows; CI's fuzz job sets it.
// FUZZ_ALL=1 runs every seed and lists each failing one with its problems, rather than stopping at the first.
// A Retry's wait of 0 ms takes setImmediate too (`callAfter` in index.js), and the two must stay in one queue: with
// the hops on timers, the pipeline run and the generator run of one flow order their Commands differently.
// The undo mode builds Undo nodes into the flows and holds every run to the undo laws, read from what an onStep saw,
// and every replay to the undo steps its run recorded.

import { strict as assert } from 'assert';
import { isDeepStrictEqual, inspect } from 'node:util';
import {
    Success,
    Failure,
    Command,
    Ask,
    Retry,
    Parallel,
    effectPipe,
    runEffect,
    configureEffect,
    recorder,
    recordEffect,
    replayEffect,
    effectGen,
    step,
    Undo
} from '../index.js';

/** @import { Effect, CallConfiguration, StepRunner } from "../index.js" */

/**
 * One node of a random flow. A `cmd` answers each call in turn from `outcomes`; `ok` is a pure step that builds an
 * object the next step changes, so a body that runs again and reuses the earlier object gives a different value. A
 * `seq` written as a generator body rethrows from its catch, or breaks a rule on purpose: it swallows the stop, or its
 * finally runs a cleanup Command, which is allowed when the body ends normally and refused when a step stopped it.
 * @typedef {{ kind: 'cmd', id: number, outcomes: string[], ticks: number[], honors: boolean, veto: boolean }} CmdSpec
 * @typedef {CmdSpec | { kind: 'ok', id: number } | { kind: 'fail', id: number } | { kind: 'ask', id: number }
 *   | { kind: 'seq', id: number, children: Spec[], useGen: boolean, ending: 'vals' | 'returnLast' | 'retFail',
 *       body: 'rethrow' | 'swallow' | 'cleanup', cleanup?: CmdSpec }
 *   | { kind: 'retry', id: number, child: Spec, retries: number, fallback: Spec | null, marked?: true }
 *   | { kind: 'par', id: number, children: Spec[], settled: boolean, limit: number | undefined, marked?: true,
 *       stopIf?: true }
 *   | { kind: 'undo', id: number, child: Spec, outcomes: ('ok' | 'throw' | 'fail')[] }} Spec
 */

/**
 * What an undo-mode run's onStep and Commands saw, in order: a Command step, with the start token and whether the
 * step it undoes succeeded for an undo's Command; an undo starting; a Parallel's scope aborting, and its step
 * returning, with whether it is settled; and a Command whose `next` is about to throw.
 * @typedef {{ at: 'cmd', name: string, path: string, token: number | undefined, succeeded: boolean, failed: boolean }
 *   | { at: 'start', token: number } | { at: 'abort', scope: string }
 *   | { at: 'settled', scope: string, isSettled: boolean }
 *   | { at: 'throw', path: string }} TrailEvent
 */

/**
 * What one run did: the Commands it called, in order, and what each generator body did. A watched log also keeps the
 * trail the undo laws read, which needs every Command to take its Parallel's signal, used only by those that honour it.
 * @typedef {{ counts: Map<number, number>, calls: string[], events: [number, number, string][], anomalies: string[],
 *   bodyRun: number, inflight: Map<number, number>, watch: boolean, trail: TrailEvent[], tokens: number,
 *   current: string, scopes: WeakSet<AbortSignal> }} RunLog
 */

const scale = Number(process.env.FUZZ_SCALE ?? 1);
const onlySeed = process.env.FUZZ_SEED === undefined ? undefined : Number(process.env.FUZZ_SEED);
const onlyCount = process.env.FUZZ_N === undefined ? undefined : Number(process.env.FUZZ_N);
const listAll = process.env.FUZZ_ALL === '1';

/**
 * A small seeded generator, so a seed always builds the same flow.
 * @param {number} seed
 * @returns {() => number}
 */
const seeded = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * @param {() => number} rand
 * @param {{ harness: boolean, veto: boolean, unsafe: boolean, undo?: boolean }} mode
 * @returns {Spec}
 */
const randomSpec = (rand, mode) => {
    let nextId = 0;
    const int = (/** @type {number} */ lo, /** @type {number} */ hi) => lo + Math.floor(rand() * (hi - lo + 1));
    /** @returns {CmdSpec} */
    const command = (/** @type {number} */ id) => {
        const calls = int(1, 4);
        const outcomes = Array.from({ length: calls }, () => {
            const x = rand();
            // The undo mode throws more often, so enough runs reject to hold the rule that a rejected run undoes nothing.
            if (mode.harness && x < (mode.undo ? 0.08 : 0.03)) return 'nextThrows';
            return x < 0.6 ? 'ok' : x < 0.85 ? 'throw' : 'fail';
        });
        const ticks = Array.from({ length: calls }, () => int(0, 5));
        return { kind: 'cmd', id, outcomes, ticks, honors: rand() < 0.4, veto: mode.veto && rand() < 0.08 };
    };
    /** @returns {Spec} */
    const leaf = () => {
        const r = rand();
        const id = nextId++;
        if (r < 0.7) return command(id);
        // A replay finds where a cancelled branch stopped only by its Commands, so it carries a body past an Ask, or
        // a Retry or Parallel with no Command in it, where production stopped it (Documented sharp edges). The mode that
        // holds a replay of a crash to its recording makes every leaf a Command.
        if (mode.harness && mode.unsafe) {
            const outcome = r >= 0.8 && r < 0.87 ? 'fail' : 'ok';
            return { kind: 'cmd', id, outcomes: [outcome], ticks: [0], honors: false, veto: false };
        }
        if (r < 0.8) return { kind: 'ok', id };
        if (r < 0.87) return { kind: 'fail', id };
        return { kind: 'ask', id };
    };
    /**
     * An Undo around a random step, whose undo fails now and then, by a throw or a returned Failure.
     * @returns {Spec}
     */
    const undoNode = (/** @type {number} */ depth) => {
        const id = nextId++;
        const outcomes = Array.from({ length: int(1, 3) }, () => {
            const x = rand();
            return x < 0.15 ? 'throw' : x < 0.23 ? 'fail' : 'ok';
        });
        return { kind: 'undo', id, child: node(depth + 1), outcomes };
    };
    /**
     * A Retry around a pipeline with an Undo in it and a step after it, so a later failure in an attempt sets the undo
     * off before the next attempt. A broken attempt rollback once showed only at ten times the default scale.
     * @returns {Spec}
     */
    const retryAroundUndo = (/** @type {number} */ depth) => {
        const id = nextId++;
        const n = int(2, 3);
        const at = int(0, n - 2);
        const children = Array.from({ length: n }, (_, i) => (i === at ? undoNode(depth + 2) : node(depth + 2)));
        /** @type {Spec} */
        const pipeline = { kind: 'seq', id: nextId++, children, useGen: false, ending: 'vals', body: 'rethrow' };
        const fallback = rand() < 0.4 ? node(depth + 1) : null;
        return { kind: 'retry', id, child: pipeline, retries: int(1, 3), fallback, marked: true };
    };
    /** @returns {Spec} */
    const node = (/** @type {number} */ depth) => {
        // Drawn only in this mode, so the other modes keep the flows their seeds always built.
        if (mode.undo && depth < 5) {
            const u = rand();
            if (u < 0.12) return retryAroundUndo(depth);
            if (u < 0.4) return undoNode(depth);
        }
        if (depth >= 4 || rand() < 0.25 + depth * 0.1) return leaf();
        const id = nextId++;
        const r = rand();
        if (r < 0.45) {
            const children = Array.from({ length: int(1, 4) }, () => node(depth + 1));
            const end = rand();
            /** @type {'vals' | 'returnLast' | 'retFail'} */
            let ending = end < 0.15 ? 'returnLast' : end < 0.22 ? 'retFail' : 'vals';
            const useGen = rand() < 0.75;
            if (!mode.unsafe) return { kind: 'seq', id, children, useGen, ending, body: 'rethrow' };
            // Drawn only in this mode, so the other modes keep the flows their seeds always built.
            const b = rand();
            const body = b < 0.6 ? 'rethrow' : b < 0.8 ? 'swallow' : 'cleanup';
            if (body !== 'cleanup') return { kind: 'seq', id, children, useGen, ending, body };
            // A cleanup step runs before what the body returns, which a returned Effect would make hard to mirror.
            if (ending === 'returnLast') ending = 'vals';
            /** @type {CmdSpec} */
            const cleanup = {
                kind: 'cmd',
                id: nextId++,
                outcomes: ['ok'],
                ticks: [int(0, 3)],
                honors: false,
                veto: false
            };
            return { kind: 'seq', id, children, useGen, ending, body, cleanup };
        }
        if (r < 0.7) {
            const child = node(depth + 1);
            const fallback = rand() < 0.4 ? node(depth + 1) : null;
            return { kind: 'retry', id, child, retries: int(1, 3), fallback, ...(mode.undo && { marked: true }) };
        }
        const children = Array.from({ length: int(1, 4) }, () => node(depth + 1));
        const settled = rand() < 0.35;
        const limit = rand() < 0.35 ? int(1, 3) : undefined;
        // Every other settled Parallel stops on a returned Failure, chosen by id so the seeds build the flows they did.
        return {
            kind: 'par',
            id,
            children,
            settled,
            limit,
            ...(mode.undo && settled && { marked: true }),
            ...(settled && id % 2 === 0 && { stopIf: /** @type {const} */ (true) })
        };
    };
    const flow = node(0);
    if (!(mode.harness && mode.unsafe)) return flow;
    // Around the random flow, a body that would swallow its stop, still waiting on a slow step when a later branch
    // throws: production stops no generator, and a replay that let the cut body swallow its stop would report that
    // body's error, since a Parallel rethrows the first throw by array order.
    const slow = { kind: 'cmd', id: nextId++, outcomes: ['ok'], ticks: [5], honors: false, veto: false };
    const after = leaf();
    const swallowing = {
        kind: 'seq',
        id: nextId++,
        children: [slow, after],
        useGen: true,
        ending: 'vals',
        body: 'swallow'
    };
    const thrower = {
        kind: 'cmd',
        id: nextId++,
        outcomes: ['nextThrows'],
        ticks: [int(0, 2)],
        honors: false,
        veto: false
    };
    return /** @type {Spec} */ ({
        kind: 'par',
        id: nextId++,
        children: [swallowing, flow, thrower],
        settled: rand() < 0.3,
        limit: undefined
    });
};

/** @returns {RunLog} */
const newLog = (watch = false) => ({
    counts: new Map(),
    calls: [],
    events: [],
    anomalies: [],
    bodyRun: 0,
    inflight: new Map(),
    watch,
    trail: [],
    tokens: 0,
    current: '',
    scopes: new WeakSet()
});

/**
 * The cancellation scopes around a path, outermost first, each named by its Parallel's own path, as `0r1/3p`.
 * @param {string} path
 * @returns {string[]}
 */
const scopesOf = (path) => [...path.matchAll(/(\d+p)\d+\//g)].map((m) => path.slice(0, m.index + m[1].length));

/**
 * Notes when the Parallel scope a Command runs in aborts. The step hook sets `current` just before it calls `op`,
 * which calls the Command's function at once, so the path read here is this Command's.
 * @param {RunLog} log
 * @param {AbortSignal | undefined} signal
 */
const watchScope = (log, signal) => {
    if (!log.watch || !signal || log.scopes.has(signal)) return;
    log.scopes.add(signal);
    const scope = scopesOf(log.current).at(-1);
    if (scope !== undefined) signal.addEventListener('abort', () => log.trail.push({ at: 'abort', scope }));
};

/**
 * Waits `hops` setImmediate calls, ending early when a Command that honours its signal is cancelled.
 * @param {number} hops
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
const wait = (hops, signal) =>
    new Promise((resolve, reject) => {
        /** @type {ReturnType<typeof setImmediate> | undefined} */
        let pending;
        const onAbort = () => {
            clearImmediate(pending);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        };
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        const hop = () => {
            if (hops-- <= 0) {
                signal?.removeEventListener('abort', onAbort);
                return resolve();
            }
            pending = setImmediate(hop);
        };
        hop();
    });

/**
 * @param {Extract<Spec, { kind: 'cmd' }>} spec
 * @param {RunLog} log
 * @param {number} [owner] - The generator body whose step this is, so its catch can be checked against it
 * @returns {Effect<any, any, any>}
 */
const makeCommand = (spec, log, owner) => {
    const call = async (/** @type {AbortSignal | undefined} */ signal) => {
        watchScope(log, signal);
        const c = log.counts.get(spec.id) ?? 0;
        log.counts.set(spec.id, c + 1);
        const i = Math.min(c, spec.outcomes.length - 1);
        log.calls.push(`c${spec.id}.${c}`);
        if (owner !== undefined) log.inflight.set(owner, (log.inflight.get(owner) ?? 0) + 1);
        try {
            await wait(spec.ticks[i], spec.honors ? signal : undefined);
        } finally {
            if (owner !== undefined) log.inflight.set(owner, (log.inflight.get(owner) ?? 1) - 1);
        }
        if (spec.outcomes[i] === 'throw') throw new Error(`E${spec.id}.${c}`);
        return { v: `v${spec.id}.${c}`, o: spec.outcomes[i] };
    };
    // A function that declares a parameter gets the Parallel's signal; one that does not, none. A watched log's
    // Commands all take it, to see their scope abort, and only those that honour it stop early.
    const cmd =
        spec.honors || log.watch
            ? (/** @type {AbortSignal | undefined} */ signal) => call(signal)
            : () => call(undefined);
    return Command(
        cmd,
        (/** @type {{ v: string, o: string }} */ r) => {
            if (r.o === 'fail') return Failure(`F${r.v}`);
            if (r.o === 'nextThrows') throw new Error(`H${r.v}`);
            return Success(r.v);
        },
        { name: `c${spec.id}`, veto: spec.veto }
    );
};

/**
 * A pure step that builds an object, then a step that changes it, as a pipeline.
 * @param {number} id
 * @returns {Effect<string, never, unknown>}
 */
const freshObject = (id) =>
    effectPipe(
        () => Success({ n: 0 }),
        (/** @type {{ n: number }} */ o) => {
            o.n++;
            return Success(`P${id}:${o.n}`);
        }
    )(undefined);

/**
 * @param {Extract<Spec, { kind: 'retry' }>} spec
 * @param {(spec: Spec, log: RunLog) => Effect<any, any, any>} build
 * @param {RunLog} log
 */
const fallbackOf = (spec, build, log) => {
    const fallback = spec.fallback;
    if (!fallback) return undefined;
    return (/** @type {any} */ err) =>
        effectPipe(
            () => build(fallback, log),
            (/** @type {any} */ v) => Success(['fb', v, err.retries, err.lastError?.message ?? String(err.lastError)])
        )(undefined);
};

/**
 * A step followed, once it has succeeded, by a Command that only marks it. In undo mode each Retry attempt and each
 * settled Parallel's branch ends with one, so the undo laws can tell one that succeeded and handed its undos on from
 * one that failed and ran them, even when what follows it runs no Command.
 * @param {Effect<any, any, any>} effect
 * @param {number} id - The Retry's or Parallel's spec id
 * @param {RunLog} log
 * @returns {Effect<any, any, any>}
 */
const marked = (effect, id, log) =>
    effectPipe(
        () => effect,
        (/** @type {any} */ value) =>
            Command(
                () => {
                    log.calls.push(`m${id}`);
                },
                () => Success(value),
                { name: `m${id}` }
            )
    )(undefined);

/**
 * @param {Extract<Spec, { kind: 'retry' }>} spec
 * @param {(spec: Spec, log: RunLog) => Effect<any, any, any>} build
 * @param {RunLog} log
 * @returns {Effect<any, any, any>}
 */
const retryOf = (spec, build, log) =>
    // Typed loosely, since the fallback is optional and Retry's overloads tell a fallback from none by its presence.
    Retry(
        spec.marked ? marked(build(spec.child, log), spec.id, log) : build(spec.child, log),
        /** @type {any} */ ({ retries: spec.retries, delay: 0, onExhausted: fallbackOf(spec, build, log) })
    );

/**
 * @param {Extract<Spec, { kind: 'par' }>} spec
 * @param {(spec: Spec, log: RunLog) => Effect<any, any, any>} build
 * @param {RunLog} log
 * @returns {Effect<any, any, any>}
 */
const parallelOf = (spec, build, log) =>
    // Typed loosely, since Parallel's overloads tell settled from not by a literal true or false.
    Parallel(
        spec.children.map((child) => (spec.marked ? marked(build(child, log), spec.id, log) : build(child, log))),
        parallelNext(spec),
        /** @type {any} */ ({
            settled: spec.settled,
            limit: spec.limit,
            stopIf: spec.stopIf ? stopsOnReturned : undefined
        })
    );

/** A settled Parallel's `stopIf`: it stops on a Failure a step returned, and collects what a Command threw. */
const stopsOnReturned = (/** @type {unknown} */ error) => typeof error === 'string';

/** @param {Extract<Spec, { kind: 'par' }>} spec */
const parallelNext = (spec) => (/** @type {any[]} */ xs) =>
    Success(spec.settled ? xs.map((o) => (o.type === 'Success' ? o.value : ['ERR', normal(o.error)])) : xs);

/**
 * An Undo around a built child, whose undo is a Command that logs itself, then succeeds, throws or returns a Failure
 * as its outcomes say. Its meta carries a token for the start the undo function logged, and whether the step it
 * undoes succeeded or failed (neither, when a cancellation stopped it), which the undo laws read through onStep.
 * @param {Extract<Spec, { kind: 'undo' }>} spec
 * @param {(spec: Spec, log: RunLog) => Effect<any, any, any>} build
 * @param {RunLog} log
 * @returns {Effect<any, any, any>}
 */
const undoOf = (spec, build, log) =>
    Undo(build(spec.child, log), (/** @type {any} */ value, /** @type {any} */ failure) => {
        const token = log.tokens++;
        log.trail.push({ at: 'start', token });
        return Command(
            async () => {
                const c = log.counts.get(-spec.id - 1) ?? 0;
                log.counts.set(-spec.id - 1, c + 1);
                log.calls.push(`u${spec.id}.${c}`);
                await wait(1, undefined);
                const outcome = spec.outcomes[Math.min(c, spec.outcomes.length - 1)];
                if (outcome === 'throw') throw new Error(`U${spec.id}.${c}`);
                return outcome;
            },
            (/** @type {string} */ outcome) =>
                outcome === 'fail' ? Failure(`UF${spec.id}`) : Success(`undone${spec.id}`),
            { name: `u${spec.id}`, token, succeeded: value !== undefined, failed: failure !== undefined }
        );
    });

/**
 * The flow as pipelines only.
 * @param {Spec} spec
 * @param {RunLog} log
 * @returns {Effect<any, any, any>}
 */
const buildPipe = (spec, log) => {
    switch (spec.kind) {
        case 'cmd':
            return makeCommand(spec, log);
        case 'ok':
            return freshObject(spec.id);
        case 'fail':
            return Failure(`PF${spec.id}`);
        case 'ask':
            return Ask((/** @type {{ tag: string }} */ ctx) => Success(ctx.tag));
        case 'seq': {
            const n = spec.children.length;
            /** @type {((acc: any) => Effect<any, any, any>)[]} */
            const steps = spec.children.map((child, i) =>
                spec.ending === 'returnLast' && i === n - 1
                    ? () => buildPipe(child, log)
                    : (/** @type {any[]} */ acc) =>
                          effectPipe(
                              () => buildPipe(child, log),
                              (/** @type {any} */ v) => Success([...acc, v])
                          )(undefined)
            );
            const cleanup = spec.useGen && spec.body === 'cleanup' ? spec.cleanup : undefined;
            if (cleanup) {
                steps.push((/** @type {any[]} */ acc) =>
                    effectPipe(
                        () => makeCommand(cleanup, log),
                        () => Success(acc)
                    )(undefined)
                );
            }
            if (spec.ending === 'retFail') steps.push(() => Failure(`RF${spec.id}`));
            return /** @type {any} */ (effectPipe)(...steps)([]);
        }
        case 'retry':
            return retryOf(spec, buildPipe, log);
        case 'undo':
            return undoOf(spec, buildPipe, log);
        case 'par':
            return parallelOf(spec, buildPipe, log);
    }
};

/**
 * The same flow with generator flows mixed in: most sequences become a body with try/catch/finally that records
 * what it did and rethrows.
 * @param {Spec} spec
 * @param {RunLog} log
 * @returns {Effect<any, any, any>}
 */
const buildGen = (spec, log) => {
    if (spec.kind === 'retry') {
        return retryOf(spec, buildGen, log);
    }
    if (spec.kind === 'par') {
        return parallelOf(spec, buildGen, log);
    }
    if (spec.kind === 'undo') return undoOf(spec, buildGen, log);
    if (spec.kind !== 'seq') return buildPipe(spec, log);
    if (!spec.useGen) {
        const n = spec.children.length;
        /** @type {((acc: any) => Effect<any, any, any>)[]} */
        const steps = spec.children.map((child, i) =>
            spec.ending === 'returnLast' && i === n - 1
                ? () => buildGen(child, log)
                : (/** @type {any[]} */ acc) =>
                      effectPipe(
                          () => buildGen(child, log),
                          (/** @type {any} */ v) => Success([...acc, v])
                      )(undefined)
        );
        if (spec.ending === 'retFail') steps.push(() => Failure(`RF${spec.id}`));
        return /** @type {any} */ (effectPipe)(...steps)([]);
    }
    const body = effectGen(function* () {
        const me = ++log.bodyRun;
        log.events.push([me, spec.id, 'enter']);
        try {
            /** @type {any[]} */
            const vals = [];
            const n = spec.children.length;
            for (let i = 0; i < n; i++) {
                const child = spec.children[i];
                if (spec.ending === 'returnLast' && i === n - 1) {
                    log.events.push([me, spec.id, 'complete']);
                    return child.kind === 'cmd' ? makeCommand(child, log, me) : buildGen(child, log);
                }
                if (child.kind === 'ask') {
                    vals.push(/** @type {{ tag: string }} */ (yield* step(Ask())).tag);
                } else if (child.kind === 'ok') {
                    const o = yield* step(Success({ n: 0 }));
                    o.n++;
                    vals.push(`P${child.id}:${o.n}`);
                } else if (child.kind === 'cmd') {
                    vals.push(yield* step(makeCommand(child, log, me)));
                } else {
                    vals.push(yield* step(buildGen(child, log)));
                }
                log.events.push([me, spec.id, `after${i}`]);
            }
            log.events.push([me, spec.id, 'complete']);
            if (spec.ending === 'retFail') return Failure(`RF${spec.id}`);
            return vals;
        } catch (e) {
            const name = /** @type {Error} */ (e)?.name;
            log.events.push([me, spec.id, 'catch']);
            if (name !== 'FlowStopped') log.anomalies.push(`body ${me} caught ${name}, not FlowStopped`);
            if ((log.inflight.get(me) ?? 0) > 0) log.anomalies.push(`body ${me} caught while its Command ran`);
            // Swallows only the stop: a JavaScript catch also catches an error thrown inside its try, such as a nested
            // flow's refusal as it is built, and that is the language, not the library.
            if (spec.body === 'swallow' && name === 'FlowStopped') return `swallowed${spec.id}`;
            throw e;
        } finally {
            log.events.push([me, spec.id, 'finally']);
            if (spec.body === 'cleanup' && spec.cleanup) yield* step(makeCommand(spec.cleanup, log, me));
        }
    });
    return body(undefined);
};

/**
 * Errors as plain data, so two runs' outcomes compare by value.
 * @param {any} x
 * @returns {any}
 */
const normal = (x) => {
    if (x instanceof Error) return { name: x.name, message: x.message };
    if (x && typeof x === 'object' && x.retryExhausted) return { ...x, lastError: normal(x.lastError) };
    if (Array.isArray(x)) return x.map(normal);
    return x;
};

/** @param {any} outcome */
const normalOutcome = (outcome) =>
    outcome.type === 'Success'
        ? { type: 'Success', value: normal(outcome.value) }
        : { type: 'Failure', error: normal(outcome.error) };

/**
 * Runs a flow to its outcome or its rejection, failing on a run that does not finish.
 * @param {() => Promise<any>} run
 * @returns {Promise<{ ok?: any, err?: any }>}
 */
const settle = async (run) => {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('the run did not finish in 10 s')), 10000);
    });
    try {
        // Called inside the chain, so a flow that throws as it is built counts as a rejection too.
        return await Promise.race([
            Promise.resolve()
                .then(run)
                .then(
                    (ok) => ({ ok }),
                    (err) => ({ err })
                ),
            timeout
        ]);
    } finally {
        clearTimeout(timer);
    }
};

/**
 * Every body a run entered ran its finally exactly once, last, and caught at most once, never after completing.
 * @param {RunLog} log
 * @param {string} label
 * @param {string[]} problems
 */
const checkBodies = (log, label, problems) => {
    /** @type {Map<number, string[]>} */
    const byBody = new Map();
    for (const [body, , event] of log.events) byBody.set(body, [...(byBody.get(body) ?? []), event]);
    for (const [body, events] of byBody) {
        const count = (/** @type {string} */ e) => events.filter((x) => x === e).length;
        if (count('enter') !== 1) problems.push(`${label}: body ${body} entered ${count('enter')} times`);
        if (count('finally') !== 1) problems.push(`${label}: body ${body} ran finally ${count('finally')} times`);
        if (count('catch') > 1 || (count('catch') && count('complete'))) {
            problems.push(`${label}: body ${body} did ${events.join(', ')}`);
        }
        if (events.includes('finally') && events[events.length - 1] !== 'finally') {
            problems.push(`${label}: body ${body} went on after its finally: ${events.join(', ')}`);
        }
    }
    problems.push(...log.anomalies.map((a) => `${label}: ${a}`));
};

/**
 * The ids of the generator bodies in a flow that break a rule on purpose, with how.
 * @param {Spec} spec
 * @param {Map<number, 'swallow' | 'cleanup'>} [ids]
 * @returns {Map<number, 'swallow' | 'cleanup'>}
 */
const ruleBreakers = (spec, ids = new Map()) => {
    if (spec.kind === 'seq' && spec.useGen && spec.body !== 'rethrow') ids.set(spec.id, spec.body);
    if (spec.kind === 'seq' || spec.kind === 'par') spec.children.forEach((child) => ruleBreakers(child, ids));
    if (spec.kind === 'retry') {
        ruleBreakers(spec.child, ids);
        if (spec.fallback) ruleBreakers(spec.fallback, ids);
    }
    if (spec.kind === 'undo') ruleBreakers(spec.child, ids);
    return ids;
};

/**
 * A step hook that keeps a watched log's trail: each Command step as it starts, each Parallel's step as it returns,
 * and each Command whose `next` is about to throw, since its function returned 'nextThrows'.
 * @param {RunLog} log
 * @returns {StepRunner}
 */
const watchSteps = (log) => async (op, step) => {
    const { name, path } = step;
    if (step.type === 'Parallel') {
        const decision =
            /** @type {{ settled?: boolean, cancelled: boolean, branch?: number | null, threw?: true }} */ (await op());
        // A settled Parallel its stopIf stopped hands its undos on, as one that is not settled does.
        const stopped = decision.cancelled && decision.branch !== null && decision.threw !== true;
        log.trail.push({ at: 'settled', scope: path, isSettled: decision.settled === true && !stopped });
        return decision;
    }
    const { token, succeeded, failed } = step.meta ?? {};
    log.trail.push({
        at: 'cmd',
        name,
        path,
        token: /** @type {number | undefined} */ (token),
        succeeded: succeeded === true,
        failed: failed === true
    });
    log.current = path;
    const result = await op();
    if (/** @type {{ o?: string } | undefined} */ (result)?.o === 'nextThrows') log.trail.push({ at: 'throw', path });
    return result;
};

/**
 * Compares two Undo paths in the order a run's list holds them, segment by segment: by step, then by attempt or branch,
 * a fallback after every attempt.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
const comparePaths = (a, b) => {
    const key = (/** @type {string} */ segment) => {
        const [, n, sub] = /^(\d+)[rpdu]?(\d+|f)?$/.exec(segment) ?? [];
        return [Number(n), sub === undefined ? -1 : sub === 'f' ? Infinity : Number(sub)];
    };
    const as = a.split('/');
    const bs = b.split('/');
    for (let i = 0; i < Math.min(as.length, bs.length); i++) {
        const [x, y] = [key(as[i]), key(bs[i])];
        if (x[0] !== y[0]) return x[0] - y[0];
        if (x[1] !== y[1]) return x[1] - y[1];
    }
    return as.length - bs.length;
};

/**
 * Holds one run to the undo laws (the Undo design's Tests section), read from its trail. An Undo is named by its
 * step's path, as `0p1/2`: its step's Commands run under `0p1/2d/` and its undo's under `0p1/2u/`. The run's own Undos
 * are the ones on its list, which only the run undoes (see `onRunList`).
 * @param {RunLog} log
 * @param {{ ok?: any, err?: any }} outcome
 * @param {string} label
 * @param {string[]} problems
 */
const checkUndoLaws = (log, outcome, label, problems) => {
    const broke = (/** @type {number | string} */ law, /** @type {string} */ message) =>
        problems.push(`${label}: law ${law}: ${message}`);
    const { trail } = log;
    /** @type {Map<number, number>} */
    const startedAt = new Map();
    trail.forEach((event, i) => {
        if (event.at === 'start') startedAt.set(event.token, i);
    });
    /** Every Undo whose step started: one with a Command under its `d/`, or one that was undone. */
    const started = new Set();
    /** @type {{ at: string, index: number, succeeded: boolean, failed: boolean }[]} Each undo that ran, by start. */
    const undone = [];
    for (const event of trail) {
        if (event.at !== 'cmd') continue;
        const segments = event.path.split('/');
        segments.forEach((segment, k) => {
            const d = /^(\d+)d$/.exec(segment);
            if (d) started.add([...segments.slice(0, k), d[1]].join('/'));
        });
        if (event.token === undefined) continue;
        const index = startedAt.get(event.token);
        if (index === undefined || !event.path.endsWith('u/0')) {
            problems.push(`${label}: an undo's Command at ${event.path} had no start`);
            continue;
        }
        undone.push({
            at: event.path.slice(0, -'u/0'.length),
            index,
            succeeded: event.succeeded,
            failed: event.failed
        });
    }
    undone.sort((a, b) => a.index - b.index);
    for (const { at } of undone) started.add(at);
    /** The attempts and settled branches that succeeded, by prefix, as `0r1/`: their marker Command ran. */
    const succeededPrefixes = new Set(
        trail.flatMap((e) =>
            e.at === 'cmd' && /^m\d+$/.test(e.name) ? [e.path.slice(0, e.path.lastIndexOf('/') + 1)] : []
        )
    );
    const settledScopes = new Set(trail.flatMap((e) => (e.at === 'settled' && e.isSettled ? [e.scope] : [])));
    /**
     * Whether an undone Undo was on the run's list, so that only the run could undo it. Its step did not fail, which
     * would have undone it at once, and every boundary around it handed its undos on: it is inside no Undo's step or
     * undo, each Retry attempt around it succeeded, and so did each branch of a settled Parallel around it. A fallback
     * and a branch of any other Parallel hand theirs on whatever happens.
     */
    const onRunList = (/** @type {{ at: string, failed: boolean }} */ u) => {
        if (u.failed) return false;
        const segments = u.at.split('/').slice(0, -1);
        return segments.every((segment, k) => {
            const prefix = `${segments.slice(0, k + 1).join('/')}/`;
            if (/^\d+[du]$/.test(segment)) return false;
            if (/^\d+r\d+$/.test(segment)) return succeededPrefixes.has(prefix);
            if (/^\d+p\d+$/.test(segment) && settledScopes.has(prefix.replace(/\d+\/$/, ''))) {
                return succeededPrefixes.has(prefix);
            }
            return true;
        });
    };
    const own = undone.filter(onRunList);
    const ownList = own.map(({ at }) => at).join(', ');
    /** Whether the Undo at `inner` is inside the step of the one at `outer`. */
    const insideStep = (/** @type {string} */ inner, /** @type {string} */ outer) => inner.startsWith(`${outer}d/`);
    /** Whether the Undo at `at` is undone, itself or by an enclosing Undo whose step succeeded, before `before`. */
    const covered = (/** @type {string} */ at, within = '', before = Infinity) =>
        undone.some(
            (u) => u.index < before && u.at.startsWith(within) && (u.at === at || (insideStep(at, u.at) && u.succeeded))
        );

    // 1. An Undo's undo runs at most once for each time its step started: each Undo has its own path, and starts once.
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const { at } of undone) counts.set(at, (counts.get(at) ?? 0) + 1);
    for (const [at, n] of counts) if (n > 1) broke(1, `the undo of the Undo at ${at} ran ${n} times`);

    const rejected = outcome.err !== undefined;
    const failed = !rejected && outcome.ok?.type !== 'Success';
    // 2. When the run ends in a Failure, every Undo whose step started was undone: itself, or by an enclosing Undo whose
    // step succeeded.
    if (failed) {
        for (const at of started) if (!covered(at)) broke(2, `the run failed, and the Undo at ${at} was never undone`);
    }
    // 3. When the run succeeds, none of the run's own Undos was undone.
    if (!rejected && !failed && own.length) broke(3, `the run succeeded, and its own Undos at ${ownList} were undone`);
    // 4. When the run rejects, no undo started in a scope after a throw marked it, and the run's own undos did not run.
    // A throw marks every scope it passes out of, and a scope it marks starts no undo once it has aborted, whatever
    // aborted it first, since what it hands on never leaves it. A scope is seen to abort only when a Command in it ran.
    if (rejected) {
        if (own.length) broke(4, `the run rejected, and its own Undos at ${ownList} were undone`);
        for (const event of trail) {
            if (event.at !== 'throw') continue;
            for (const scope of scopesOf(event.path)) {
                const abortAt = trail.findIndex((e) => e.at === 'abort' && e.scope === scope);
                if (abortAt < 0) continue;
                for (const u of undone) {
                    if (u.index > abortAt && scopesOf(u.at).includes(scope)) {
                        broke(
                            4,
                            `the undo of the Undo at ${u.at} started after a throw at ${event.path} marked ${scope}`
                        );
                    }
                }
            }
        }
    }
    // A cancelled branch starts no undo, so no boundary inside a scope starts one between its abort and its Parallel's
    // step returning. What it hands on runs outside, later.
    trail.forEach((event, abortAt) => {
        if (event.at !== 'abort') return;
        const end = trail.findIndex((e, i) => i > abortAt && e.at === 'settled' && e.scope === event.scope);
        for (const u of undone) {
            if (u.index > abortAt && (end < 0 || u.index < end) && scopesOf(u.at).includes(event.scope)) {
                problems.push(
                    `${label}: the undo of the Undo at ${u.at} started in ${event.scope} after it was cancelled`
                );
            }
        }
    });
    // 5. The run's own undos ran latest first. The run's list is in path order: by step, then by attempt or branch,
    // with a fallback after its attempts, since each boundary hands its list on in that order.
    if (own.some((u, i) => i > 0 && comparePaths(u.at, own[i - 1].at) >= 0)) {
        broke(5, `the run's own undos ran in the order ${ownList}, not latest first`);
    }
    // 6. An Undo whose step succeeded and one inside it are never both undone, unless a Retry attempt or Parallel
    // branch between them undid the inner one on its own.
    for (const outer of undone) {
        if (!outer.succeeded) continue;
        for (const inner of undone) {
            if (!insideStep(inner.at, outer.at)) continue;
            if (!/(^|\/)\d+[rp]\d+\//.test(inner.at.slice(outer.at.length + 2))) {
                broke(
                    6,
                    `the Undo at ${outer.at} succeeded, and both it and the Undo inside it at ${inner.at} were undone`
                );
            }
        }
    }
    // 7. A Retry attempt followed by another attempt or the fallback undid everything it started, before what followed.
    const commands = trail.flatMap((event, i) => (event.at === 'cmd' ? [{ path: event.path, i }] : []));
    for (const at of started) {
        for (const m of at.matchAll(/(\d+)r(\d+)\//g)) {
            const retry = at.slice(0, /** @type {number} */ (m.index) + m[1].length + 1);
            const attempt = Number(m[2]);
            const next = commands.find(({ path }) => {
                const later = path.startsWith(retry) && /^(\d+|f)\//.exec(path.slice(retry.length));
                return later && (later[1] === 'f' || Number(later[1]) > attempt);
            });
            if (next && !covered(at, `${retry}${attempt}/`, next.i)) {
                broke(7, `attempt ${attempt} of the Retry at ${retry.slice(0, -1)} left the Undo at ${at} in place`);
            }
        }
    }
};

/** Whether a path is inside an undo: an Undo's undo runs its Commands under `<n>u/`. */
const inUndo = (/** @type {string | undefined} */ path) => /(^|\/)\d+u\//.test(path ?? '');

/**
 * Replays a trace and checks it asks for the undo Commands the run recorded, no more and no fewer. An outer onStep
 * layer notes each undo Command the replay asks for, cut or not, so a replay that starts an undo the run did not, or
 * skips one the run started, is caught even where a cut hides it from the outcome and from `unreached`.
 * @param {any} trace - The trace, as JSON gives it back
 * @param {() => Promise<unknown>} replay - Replays it under `hooks: true`, so the layer sees each step
 * @param {string[]} problems
 */
const sameUndoSteps = async (trace, replay, problems) => {
    /** @type {string[]} */
    const asked = [];
    const remove = configureEffect({
        onStep: async (op, { name, type, path }) => {
            if (type === 'Command' && inUndo(path)) asked.push(`${name}@${path}`);
            return await op();
        }
    });
    try {
        await replay();
    } catch {
        // The caller checks how a replay of this trace ends; this check reads only what it asked for.
    } finally {
        remove();
    }
    // A decision about an undo is not a Command; the recorded undo Commands are every other entry inside an undo.
    const recorded = trace.trace
        .filter((/** @type {any} */ e) => e.command !== 'Undo' && inUndo(e.path))
        .map((/** @type {any} */ e) => `${e.command}@${e.path}`)
        .sort();
    asked.sort();
    if (!isDeepStrictEqual(recorded, asked)) {
        problems.push(
            `the replay asked for other undo steps:\n  recorded ${recorded.join(' ')}\n  replayed ${asked.join(' ')}`
        );
    }
};

/**
 * Builds and runs `count` flows from consecutive seeds, and fails with the first seed's problems, or with every
 * failing seed's under FUZZ_ALL.
 * @param {{ name: string, firstSeed: number, count: number, harness?: boolean, veto?: boolean, replay?: boolean,
 *   unsafe?: boolean, undo?: boolean }} options
 */
const fuzz = async ({
    name,
    firstSeed,
    count,
    harness = false,
    veto = false,
    replay = false,
    unsafe = false,
    undo = false
}) => {
    /** @type {CallConfiguration} */
    const callConfig = veto
        ? {
              onBeforeCommand: async (command) => {
                  await new Promise((resolve) => setImmediate(resolve));
                  if (command.meta?.veto) throw new Error(`veto ${command.meta.name}`);
              }
          }
        : {};
    const context = { tag: 'T' };
    const seeds =
        onlySeed !== undefined
            ? [onlySeed]
            : Array.from({ length: onlyCount ?? count * scale }, (_, i) => firstSeed + i);
    /** @type {string[]} */
    const failing = [];
    for (const seed of seeds) {
        const spec = randomSpec(seeded(seed), { harness, veto, unsafe, undo });
        const pipeLog = newLog(undo);
        const genLog = newLog(undo);
        const watched = (/** @type {RunLog} */ log) => (undo ? { ...callConfig, onStep: watchSteps(log) } : callConfig);
        const piped = await settle(() => runEffect(buildPipe(spec, pipeLog), context, watched(pipeLog)));
        const generated = await settle(() => runEffect(buildGen(spec, genLog), context, watched(genLog)));
        /** @type {string[]} */
        const problems = [];
        const breakers = ruleBreakers(spec);
        const caughtIn = (/** @type {RunLog} */ log, /** @type {'swallow' | 'cleanup'} */ body) =>
            log.events.some(([, id, event]) => event === 'catch' && breakers.get(id) === body);
        const caught = (/** @type {'swallow' | 'cleanup'} */ body) => caughtIn(genLog, body);
        const realBug = /^Hv/.test(generated.err?.message ?? '');
        if (undo) {
            checkUndoLaws(pipeLog, piped, 'pipeline', problems);
            checkUndoLaws(genLog, generated, 'generator flow', problems);
        }
        if (caught('cleanup')) {
            // A step in a body's finally is unsupported: an error passing through can be lost when a cancellation
            // skips that step (Documented sharp edges), but the run never succeeds.
            if (generated.ok?.type === 'Success')
                problems.push('a body with a step in its finally was stopped, and the run succeeded');
        } else if (caught('swallow')) {
            // A stop reached a body that swallows it or runs a step in its finally, which rejects the run. A throw
            // in another branch can come first in array order and be the one rethrown.
            if (!/kept going after/.test(generated.err?.message ?? '') && !realBug) {
                problems.push(
                    `a rule-breaking body was stopped, and the run ended with ${generated.err?.message ?? 'no rejection'}`
                );
            }
        } else {
            if (piped.ok && generated.ok && !isDeepStrictEqual(normalOutcome(piped.ok), normalOutcome(generated.ok))) {
                problems.push('the outcomes differ');
            }
            if (Boolean(piped.err) !== Boolean(generated.err)) problems.push('only one of the two runs rejected');
            if (piped.err && generated.err && piped.err.message !== generated.err.message) {
                problems.push(`they rejected differently: ${piped.err.message} / ${generated.err.message}`);
            }
            if (!isDeepStrictEqual(pipeLog.calls, genLog.calls)) {
                problems.push(`the Commands differ:\n  ${pipeLog.calls.join(' ')}\n  ${genLog.calls.join(' ')}`);
            }
            // A rejected run leaves bodies open by design: a throw stops no generator flow.
            if (!generated.err) checkBodies(genLog, 'run', problems);
        }
        if (replay && generated.ok) {
            const replayLog = newLog();
            // Recorded without the veto, which leaves no trace entry to replay.
            const recorded = await recordEffect(buildGen(spec, newLog()), { context });
            const traceJson = () => JSON.parse(JSON.stringify(recorded.trace));
            const replayed = await settle(() => replayEffect(buildGen(spec, replayLog), traceJson()));
            if (replayed.err) problems.push(`the replay rejected: ${replayed.err.message}`);
            else {
                if (!isDeepStrictEqual(normalOutcome(recorded.result), normalOutcome(replayed.ok.result))) {
                    problems.push('the replay ended differently');
                }
                if (replayed.ok.unreached?.length) {
                    const unreached = replayed.ok.unreached.map((/** @type {any} */ e) => `${e.command}@${e.path}`);
                    problems.push(`the replay left recorded steps unreached: ${unreached.join(' ')}`);
                }
                if (replayLog.calls.length) problems.push(`the replay made I/O: ${replayLog.calls.join(' ')}`);
                checkBodies(replayLog, 'replay', problems);
            }
            if (undo) {
                const json = traceJson();
                await sameUndoSteps(
                    json,
                    () => replayEffect(buildGen(spec, newLog()), json, { hooks: true }),
                    problems
                );
            }
        }
        if (harness && realBug) {
            // A run rejected by a throw replays to the same rejection, and no sibling's catch replaces it. The trace
            // comes from a second run, whose recorder shifts the timing, so the replay is held to that run.
            const trace = recorder();
            const recordedLog = newLog();
            const recordedRun = await settle(() =>
                runEffect(buildGen(spec, recordedLog), context, {
                    onStep: trace.hooks.onStep,
                    onUndoStart: trace.hooks.onUndoStart
                })
            );
            const recordedBug = /^Hv/.test(recordedRun.err?.message ?? '');
            if (recordedBug && !caughtIn(recordedLog, 'cleanup')) {
                const replayLog = newLog();
                const traceJson = () => JSON.parse(JSON.stringify(trace.toTrace({ context })));
                const again = await settle(() => replayEffect(buildGen(spec, replayLog), traceJson()));
                if (again.err?.message !== recordedRun.err.message) {
                    const events = (/** @type {RunLog} */ log) => log.events.map((e) => e.join(':')).join(' ');
                    problems.push(
                        `the replay of a rejected run ended with ${again.err?.message ?? 'no rejection'}\n` +
                            `recorded run's bodies: ${events(recordedLog)}\nreplay's bodies: ${events(replayLog)}`
                    );
                }
                if (undo) {
                    const json = traceJson();
                    await sameUndoSteps(
                        json,
                        () => replayEffect(buildGen(spec, newLog()), json, { hooks: true }),
                        problems
                    );
                }
            }
        }
        if (problems.length && listAll) {
            failing.push(`${seed}: ${problems.map((problem) => problem.replace(/\n\s*/g, ' | ')).join(' || ')}`);
            continue;
        }
        if (problems.length) {
            const rerun = `FUZZ_SEED=${seed} npx mocha test/fuzz.js --grep "${name}"`;
            const outcome = generated.err ? `rejected: ${generated.err.message}` : inspect(generated.ok, { depth: 6 });
            const events = genLog.events.map((e) => e.join(':')).join(' ');
            assert.fail(
                `seed ${seed} (${rerun}):\n${problems.join('\n')}\ngenerator run: ${outcome}\nbody events: ${events}\n` +
                    `${genLog.anomalies.join('\n')}\n${inspect(spec, { depth: 20 })}`
            );
        }
    }
    if (listAll) {
        console.log(`${name}: ${seeds.length} seeds, ${failing.length} failing`);
        for (const line of failing) console.log(`  ${line}`);
        assert.equal(failing.length, 0, `${failing.length} of ${seeds.length} seeds failed`);
    }
};

describe('Generator flows against pipelines, at random', function () {
    this.timeout(120000 * scale);
    beforeEach(() => configureEffect());

    it('should run every random flow as its pipelines do, closing every body', async function () {
        await fuzz({ name: 'closing every body', firstSeed: 1, count: 120 });
    });

    it('should record and replay every random flow that succeeded, with no I/O', async function () {
        await fuzz({ name: 'that succeeded, with no I/O', firstSeed: 10001, count: 60, replay: true });
    });

    it('should reject as the pipelines do when a step throws, and replay to the same rejection', async function () {
        await fuzz({ name: 'when a step throws', firstSeed: 20001, count: 60, harness: true });
    });

    it('should stop as the pipelines do when onBeforeCommand vetoes, and replay the same', async function () {
        await fuzz({ name: 'onBeforeCommand vetoes', firstSeed: 30001, count: 40, veto: true, replay: true });
    });

    it('should reject a run whenever a stop reaches a body that swallows it or runs a step in its finally', async function () {
        await fuzz({ name: 'swallows it or runs a step', firstSeed: 40001, count: 120, unsafe: true });
    });

    it('should replay a successful run with rule-breaking bodies, none of them stopped', async function () {
        await fuzz({ name: 'rule-breaking bodies, none', firstSeed: 50001, count: 60, unsafe: true, replay: true });
    });

    it('should replay a throw to the same error when a sibling body would swallow its stop', async function () {
        await fuzz({ name: 'sibling body would swallow', firstSeed: 60001, count: 100, unsafe: true, harness: true });
    });

    it('should keep the undo laws in every random flow with Undos', async function () {
        await fuzz({ name: 'every random flow with Undos', firstSeed: 70001, count: 300, undo: true, replay: true });
    });

    it('should keep the undo laws when a step throws, and replay to the same rejection', async function () {
        await fuzz({ name: 'undo laws when a step throws', firstSeed: 90001, count: 300, undo: true, harness: true });
    });

    it('should keep the undo laws when onBeforeCommand vetoes', async function () {
        await fuzz({
            name: 'undo laws when onBeforeCommand',
            firstSeed: 100001,
            count: 120,
            undo: true,
            veto: true,
            replay: true
        });
    });
});
