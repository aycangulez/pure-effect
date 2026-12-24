// Rules for writing a correct flow, and a task index: RULES.md in this package.

export type SuccessState<T> = {
    type: 'Success';
    value: T;
};

export type FailureState<E = unknown> = {
    type: 'Failure';
    error: E;
};

/**
 * Metadata for a Command. `name` is its name in traces, replays and spans; other keys reach `onBeforeCommand` as they
 * are.
 */
/** Any keys a hook needs. A non-empty string `name` names the Command; any other `name` is ignored. */
export type CommandMeta = { name?: string } & Record<string, unknown>;

export type CommandState<R, T, E = unknown, Ctx = unknown> = {
    type: 'Command';
    /**
     * Makes the call. Inside a `Parallel` it gets an `AbortSignal` that fires when a sibling branch fails; pass it on
     * to cancel the work.
     */
    cmd: (signal?: AbortSignal) => Promise<R> | R;
    // A method rather than a function property, so a `cmd` that only throws still fits `Effect`.
    /** Receives `cmd`'s result and returns the next step. */
    next(result: R): Effect<T, E, Ctx>;
    meta?: CommandMeta;
};

export type AskState<T, E = unknown, Ctx = unknown> = {
    type: 'Ask';
    next(context: Ctx): Effect<T, E, Ctx>;
};

// Every optional option and hook takes `undefined`, which keeps its default, under `exactOptionalPropertyTypes` too.
export type RetryOptions = {
    /** Tries after the first, so `2` makes at most 3 calls. A positive integer, 3 by default. */
    retries?: number | undefined;
    /**
     * Milliseconds before the first retry, 100 by default. Or a function that returns the wait before each retry, from
     * what the last attempt threw and the number of the attempt about to run, 1 for the first retry.
     */
    delay?: number | ((error: unknown, attempt: number) => number) | undefined;
    /**
     * Multiplies the wait before each later retry, so `2` doubles it. 1 by default, the same wait each time. Leave it
     * out beside a `delay` function.
     */
    backoff?: number | undefined;
    /**
     * Whether to try again, from what the last attempt threw and the number of the attempt about to run. `false` gives up
     * at once, as running out of attempts does. Decide on the error's fields: a replay passes a copy, not an instance.
     */
    retryIf?: ((error: unknown, attempt: number) => boolean) | undefined;
};

/**
 * `E` is what the Retry can fail with: an abort from the steps it wraps, or the exhaustion after its last attempt. `R`
 * is what the retried steps succeed with, which `next` receives; it differs from `T` once a pipeline continues past it.
 */
export type RetryState<T, E = unknown, Ctx = unknown, R = T> = {
    type: 'Retry';
    effect: Effect<R, any, Ctx>;
    /** A frozen copy of the options the `Retry` was built with. */
    options: Readonly<RetryOptions & { onExhausted?: (error: RetryExhaustedError) => Effect<R, any, Ctx> }>;
    next(value: R): Effect<T, E, Ctx>;
};

/** The error a `Retry` fails with once it gives up. `lastError` is what the last attempt threw. */
export type RetryExhaustedError<Thrown = unknown> = {
    retryExhausted: true;
    lastError: Thrown;
    /**
     * How many retries were made, so the retried steps ran one more time than this: the `retries` option, or fewer when
     * `retryIf` gave up sooner.
     */
    retries: number;
};

// `U` is the undo's own return, so a test walking the node calls `undo` with no cast.
/**
 * A step and the step that undoes it. `E` is what the step can fail with, and `undo` gets how it failed, or `undefined`.
 */
export type UndoState<T, E = unknown, Ctx = unknown, U extends AnyEffect = AnyEffect> = {
    type: 'Undo';
    effect: Effect<T, E, Ctx>;
    undo(value: T | undefined, failure: FailureState<E | Error> | undefined): U;
    next(value: T): Effect<T, E, Ctx>;
};

export type ParallelOptions = {
    /** Most branches in flight at once. Results and paths stay in array order regardless. */
    limit?: number | undefined;
    /** Hand every branch's outcome to `next` instead of failing on the first one. */
    settled?: boolean | undefined;
    /** Beside `settled: true`, whether a branch's failure cancels the rest. `next` gets them as `ParallelCancelled` Failures. */
    stopIf?: ((error: any, index: number) => boolean) | undefined;
};

/** `V` is what `next` receives: the branch values, or their outcomes under `settled`. `BranchError` types `effects`. */
export type ParallelState<
    T extends readonly unknown[],
    R,
    E = unknown,
    Ctx = unknown,
    V extends readonly unknown[] = T,
    BranchError = E
> = {
    type: 'Parallel';
    effects: { [K in keyof T]: Effect<T[K], BranchError, Ctx> };
    next(values: [...V]): Effect<R, E, Ctx>;
    /** A frozen copy of the options the `Parallel` was built with. */
    options: Readonly<ParallelOptions>;
};

export type Effect<T, E = unknown, Ctx = unknown> =
    | SuccessState<T>
    | FailureState<E>
    | CommandState<any, T, E, Ctx>
    | AskState<T, E, Ctx>
    | RetryState<T, E, Ctx, any>
    | UndoState<T, E, Ctx, any>
    | ParallelState<any, T, E, Ctx, any, any>;

// No type parameters, so as the constraint on a callback's return it gives a call written inline there nothing to infer.
/** Any Effect: a `Success`, `Failure`, `Command`, `Ask`, `Retry`, `Parallel` or `Undo`. */
export type AnyEffect = { readonly type: 'Success' | 'Failure' | 'Command' | 'Ask' | 'Retry' | 'Parallel' | 'Undo' };

/** The value an Effect succeeds with. */
export type EffectValue<X> =
    X extends SuccessState<infer T>
        ? T
        : X extends CommandState<any, infer T, any, any>
          ? T
          : X extends AskState<infer T, any, any>
            ? T
            : X extends RetryState<infer T, any, any, any>
              ? T
              : X extends ParallelState<any, infer T, any, any, any, any>
                ? T
                : X extends UndoState<infer T, any, any, any>
                  ? T
                  : never;

/** The error an Effect can fail with: what it returns as a `Failure`, not what a Command's function throws. */
export type EffectError<X> =
    X extends FailureState<infer E>
        ? E
        : X extends CommandState<any, any, infer E, any>
          ? E
          : X extends AskState<any, infer E, any>
            ? E
            : X extends RetryState<any, infer E, any, any>
              ? E
              : X extends ParallelState<any, any, infer E, any, any, any>
                ? E
                : X extends UndoState<any, infer E, any, any>
                  ? E
                  : never;

type NodeContext<X> =
    X extends CommandState<any, any, any, infer C>
        ? C
        : X extends AskState<any, any, infer C>
          ? C
          : X extends RetryState<any, any, infer C, any>
            ? C
            : X extends ParallelState<any, any, any, infer C, any, any>
              ? C
              : X extends UndoState<any, any, infer C, any>
                ? C
                : unknown;
// A node that reads no context gives `unknown`, which would erase the others in an intersection, so it is dropped. Each
// context is boxed, so one that is itself a union is intersected whole rather than member by member.
type ContextNeeds<X> = X extends unknown
    ? unknown extends NodeContext<X>
        ? never
        : { context: NodeContext<X> }
    : never;
type Intersection<U> = (U extends any ? (u: U) => void : never) extends (i: infer I) => void ? I : never;
type IsAny<X> = 0 extends 1 & X ? true : false;
/**
 * The context an Effect reads: for one of several Effects, as a step that branches returns, every context any of them
 * reads. `unknown` for a `Success` or `Failure`, since they read none.
 */
export type EffectContext<X> =
    IsAny<X> extends true
        ? unknown
        : [ContextNeeds<X>] extends [never]
          ? unknown
          : Intersection<ContextNeeds<X>> extends { context: infer C }
            ? C
            : unknown;

// Checked by a conditional, not a constraint: a constraint types an inline Ask's or Retry's error as any.
/** The branches `Parallel` accepts: each one an Effect. */
export type ParallelBranches<B> = B &
    (B extends readonly Effect<any, any, any>[] ? unknown : readonly Effect<any, any, any>[]);

/** The value of each branch, in array order: what `next` receives. */
export type ParallelValues<B extends readonly unknown[]> = { -readonly [K in keyof B]: EffectValue<B[K]> };

/** What a settled `Parallel` hands to `next`: one outcome per branch, in array order, with that branch's error. */
export type ParallelOutcomes<B extends readonly unknown[]> = {
    -readonly [K in keyof B]: SuccessState<EffectValue<B[K]>> | FailureState<EffectError<B[K]> | Error>;
};

/** Every branch's context together, which is what `runEffect` needs for a `Parallel`. */
export type ParallelContext<B extends readonly unknown[]> = {
    [K in keyof B]: (context: EffectContext<B[K]>) => void;
}[number] extends (context: infer Ctx) => void
    ? Ctx
    : unknown;

/**
 * Wraps a value for the next step. A string in an object widens to `string`, as in any object literal; write
 * `Success<T>(...)` where a later step tells values apart by it.
 */
export declare function Success<T>(value: T): SuccessState<T>;

/** Stops the pipeline with `error`. A literal keeps its exact type, and an object or array error is readonly. */
export declare function Failure<const E = unknown>(error: E): FailureState<E>;

// `N` is what `next` returns, whole, so Failures of different shapes join; given explicitly, `T`, `E` and `Ctx` build it.
// Without `next`, `N` takes its default, so `T = R` types the value the result passes through as.
/**
 * Defers a side effect: `cmd` makes the call and `next` decides what follows; without `next` the result passes through.
 * `meta.name` names it, else `cmd.name`. With no `next`, `meta` can come second: `Command(cmd, { name })`.
 */
// `next` also takes `CommandMeta`, rather than a third overload, so a mistake in `next` reports two overloads, not three.
export declare function Command<R, T = R, E = never, Ctx = unknown, N extends AnyEffect = Effect<T, E, Ctx>>(
    cmd: (signal?: AbortSignal) => Promise<R> | R,
    next?: ((result: R) => N) | CommandMeta,
    meta?: CommandMeta
): CommandState<R, EffectValue<N>, EffectError<N>, EffectContext<N>>;

/** For `Command<User | null>(fetchJson, next)`: given some type arguments, TypeScript infers none of the rest. */
export declare function Command<R, T = R, E = unknown, Ctx = unknown>(
    cmd: (signal?: AbortSignal) => Promise<R> | R,
    next?: ((result: R) => Effect<T, E, Ctx>) | CommandMeta,
    meta?: CommandMeta
): CommandState<R, T, E, Ctx>;

/** The name a Command is known by in traces, replays and spans: `meta.name`, else `cmd.name`, else `'anonymous'`. */
export declare function commandName(command: CommandState<any, any, any, any>): string;

/** Reads the context passed to `runEffect`. With no argument it succeeds with the context; name its type as `Ask<AppCtx>()`. */
export declare function Ask<Ctx = unknown>(): AskState<Ctx, never, Ctx>;

/**
 * Reads the context passed to `runEffect`. The first type argument is the value, not the context: annotate `ctx`, as in
 * `Ask((ctx: AppCtx) => ...)`, or give the value, error and context types.
 */
export declare function Ask<T = never, E = never, Ctx = unknown, N extends AnyEffect = Effect<T, E, Ctx>>(
    next: (context: Ctx) => N
): AskState<EffectValue<N>, EffectError<N>, Ctx & EffectContext<N>>;

/**
 * Runs `effect` again when a Command in it throws, then runs `onExhausted` once the attempts run out. Give every type
 * argument or none.
 */
export declare function Retry<T, E = never, E2 = never, Ctx = unknown, N extends AnyEffect = Effect<T, E2, Ctx>>(
    effect: Effect<T, E, Ctx>,
    options: RetryOptions & { onExhausted: (error: RetryExhaustedError) => N }
): RetryState<T | EffectValue<N>, E | EffectError<N>, Ctx & EffectContext<N>>;

/**
 * Runs `effect` again when a Command in it throws, and fails with `RetryExhaustedError` once the attempts run out, unless
 * an `onExhausted` given here runs instead. Give every type argument or none.
 */
// `onExhausted` may be left out or `undefined`, as any option may, so a fallback chosen at runtime compiles too; the
// exhaustion then stays among the errors. `N` comes after `Ctx`, so a caller giving `<T, E, Ctx>` keeps their meaning.
export declare function Retry<T, E = never, Ctx = unknown, N extends AnyEffect = Effect<T, never, Ctx>>(
    effect: Effect<T, E, Ctx>,
    options?: RetryOptions & { onExhausted?: ((error: RetryExhaustedError) => N) | undefined }
): RetryState<T | EffectValue<N>, E | EffectError<N> | RetryExhaustedError, Ctx & EffectContext<N>>;

/**
 * Runs `effect`, then passes its value on. `undo` builds the step that undoes it.
 */
export declare function Undo<N extends AnyEffect, U extends AnyEffect>(
    effect: N,
    undo: (value: EffectValue<N> | undefined, failure: FailureState<EffectError<N> | Error> | undefined) => U
): UndoState<EffectValue<N>, EffectError<N>, EffectContext<N> & EffectContext<U>, U>;

/**
 * Makes `effect` final where it is used: if it fails, its own undos run, and once it has succeeded, nothing later in the
 * run undoes it. The same node as `Undo(effect, () => Success(null))`.
 */
export declare function Final<N extends AnyEffect>(
    effect: N
): UndoState<EffectValue<N>, EffectError<N>, EffectContext<N> & EffectContext<SuccessState<null>>, SuccessState<null>>;

/** A settled `Parallel`'s options, whose `stopIf` gets a branch's error or what its Command threw. */
type SettledOptions<B extends readonly unknown[]> = {
    limit?: number | undefined;
    settled: true;
    stopIf?: ((error: EffectError<B[number]> | Error, index: number) => boolean) | undefined;
};

// `settled?: false | undefined` keeps a `settled` typed boolean from matching; `| []` infers tuples on TypeScript 5.1.
// `N` defaults to an Effect rather than `never`, so a call no overload matches reports its options, not `next`.
/**
 * Runs the branches at the same time and hands `next` their values in order. The first to fail cancels the rest, unless
 * `settled`, which hands `next` every outcome. Write `settled` as `true` or `false`; to choose at runtime, branch.
 * Beside `settled: true`, `stopIf` names the failures that cancel the rest; `next` still gets every outcome.
 */
export declare function Parallel<B extends readonly unknown[] | []>(
    effects: ParallelBranches<B>,
    options: SettledOptions<B>
): ParallelState<
    ParallelValues<B>,
    ParallelOutcomes<B>,
    never,
    ParallelContext<B>,
    ParallelOutcomes<B>,
    EffectError<B[number]>
>;

export declare function Parallel<B extends readonly unknown[] | [], N extends AnyEffect = Effect<any, never, unknown>>(
    effects: ParallelBranches<B>,
    next: (outcomes: ParallelOutcomes<B>) => N,
    options: SettledOptions<B>
): ParallelState<
    ParallelValues<B>,
    EffectValue<N>,
    EffectError<N>,
    ParallelContext<B> & EffectContext<N>,
    ParallelOutcomes<B>,
    EffectError<B[number]>
>;

export declare function Parallel<B extends readonly unknown[] | []>(
    effects: ParallelBranches<B>,
    options?: ParallelOptions & { settled?: false | undefined; stopIf?: undefined }
): ParallelState<ParallelValues<B>, ParallelValues<B>, EffectError<B[number]>, ParallelContext<B>>;

export declare function Parallel<B extends readonly unknown[] | [], N extends AnyEffect = Effect<any, never, unknown>>(
    effects: ParallelBranches<B>,
    next: (values: ParallelValues<B>) => N,
    options?: ParallelOptions & { settled?: false | undefined; stopIf?: undefined }
): ParallelState<
    ParallelValues<B>,
    EffectValue<N>,
    EffectError<B[number]> | EffectError<N>,
    ParallelContext<B> & EffectContext<N>
>;

// Accepts only calls the overloads above accept, so it types none. Some compilers report only the last overload a call
// fails; a second argument that may be `next` or the options names a two-argument call's mistake, and taking no third
// leaves a three-argument call reported against the overloads above.
export declare function Parallel<
    B extends readonly unknown[] | [],
    S extends
        | ((values: ParallelValues<B>) => AnyEffect)
        | (ParallelOptions & { settled?: false | undefined; stopIf?: undefined })
>(
    effects: ParallelBranches<B>,
    nextOrOptions: S
): ParallelState<ParallelValues<B>, unknown, unknown, ParallelContext<B>>;

// BEGIN effectPipe overloads, generated by scripts/effect-pipe-overloads.js: edit it, then npm run generate.
/**
 * Composes steps into a pipeline: each step gets the previous step's value, and a `Failure` stops it.
 * Typed for up to 20 steps; nest pipelines for more.
 */
export declare function effectPipe<T0, R1 extends AnyEffect = never>(
    f1: (value: T0) => R1
): (start: T0) => Effect<EffectValue<R1>, EffectError<R1>, EffectContext<R1>>;

export declare function effectPipe<T0, R1 extends AnyEffect = never, R2 extends AnyEffect = never>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2
): (start: T0) => Effect<EffectValue<R2>, EffectError<R1> | EffectError<R2>, EffectContext<R1> & EffectContext<R2>>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3
): (
    start: T0
) => Effect<
    EffectValue<R3>,
    EffectError<R1> | EffectError<R2> | EffectError<R3>,
    EffectContext<R1> & EffectContext<R2> & EffectContext<R3>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4
): (
    start: T0
) => Effect<
    EffectValue<R4>,
    EffectError<R1> | EffectError<R2> | EffectError<R3> | EffectError<R4>,
    EffectContext<R1> & EffectContext<R2> & EffectContext<R3> & EffectContext<R4>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5
): (
    start: T0
) => Effect<
    EffectValue<R5>,
    EffectError<R1> | EffectError<R2> | EffectError<R3> | EffectError<R4> | EffectError<R5>,
    EffectContext<R1> & EffectContext<R2> & EffectContext<R3> & EffectContext<R4> & EffectContext<R5>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6
): (
    start: T0
) => Effect<
    EffectValue<R6>,
    EffectError<R1> | EffectError<R2> | EffectError<R3> | EffectError<R4> | EffectError<R5> | EffectError<R6>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7
): (
    start: T0
) => Effect<
    EffectValue<R7>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8
): (
    start: T0
) => Effect<
    EffectValue<R8>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9
): (
    start: T0
) => Effect<
    EffectValue<R9>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10
): (
    start: T0
) => Effect<
    EffectValue<R10>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11
): (
    start: T0
) => Effect<
    EffectValue<R11>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never,
    R12 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11,
    f12: (value: EffectValue<R11>) => R12
): (
    start: T0
) => Effect<
    EffectValue<R12>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>
    | EffectError<R12>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11> &
        EffectContext<R12>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never,
    R12 extends AnyEffect = never,
    R13 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11,
    f12: (value: EffectValue<R11>) => R12,
    f13: (value: EffectValue<R12>) => R13
): (
    start: T0
) => Effect<
    EffectValue<R13>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>
    | EffectError<R12>
    | EffectError<R13>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11> &
        EffectContext<R12> &
        EffectContext<R13>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never,
    R12 extends AnyEffect = never,
    R13 extends AnyEffect = never,
    R14 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11,
    f12: (value: EffectValue<R11>) => R12,
    f13: (value: EffectValue<R12>) => R13,
    f14: (value: EffectValue<R13>) => R14
): (
    start: T0
) => Effect<
    EffectValue<R14>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>
    | EffectError<R12>
    | EffectError<R13>
    | EffectError<R14>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11> &
        EffectContext<R12> &
        EffectContext<R13> &
        EffectContext<R14>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never,
    R12 extends AnyEffect = never,
    R13 extends AnyEffect = never,
    R14 extends AnyEffect = never,
    R15 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11,
    f12: (value: EffectValue<R11>) => R12,
    f13: (value: EffectValue<R12>) => R13,
    f14: (value: EffectValue<R13>) => R14,
    f15: (value: EffectValue<R14>) => R15
): (
    start: T0
) => Effect<
    EffectValue<R15>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>
    | EffectError<R12>
    | EffectError<R13>
    | EffectError<R14>
    | EffectError<R15>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11> &
        EffectContext<R12> &
        EffectContext<R13> &
        EffectContext<R14> &
        EffectContext<R15>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never,
    R12 extends AnyEffect = never,
    R13 extends AnyEffect = never,
    R14 extends AnyEffect = never,
    R15 extends AnyEffect = never,
    R16 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11,
    f12: (value: EffectValue<R11>) => R12,
    f13: (value: EffectValue<R12>) => R13,
    f14: (value: EffectValue<R13>) => R14,
    f15: (value: EffectValue<R14>) => R15,
    f16: (value: EffectValue<R15>) => R16
): (
    start: T0
) => Effect<
    EffectValue<R16>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>
    | EffectError<R12>
    | EffectError<R13>
    | EffectError<R14>
    | EffectError<R15>
    | EffectError<R16>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11> &
        EffectContext<R12> &
        EffectContext<R13> &
        EffectContext<R14> &
        EffectContext<R15> &
        EffectContext<R16>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never,
    R12 extends AnyEffect = never,
    R13 extends AnyEffect = never,
    R14 extends AnyEffect = never,
    R15 extends AnyEffect = never,
    R16 extends AnyEffect = never,
    R17 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11,
    f12: (value: EffectValue<R11>) => R12,
    f13: (value: EffectValue<R12>) => R13,
    f14: (value: EffectValue<R13>) => R14,
    f15: (value: EffectValue<R14>) => R15,
    f16: (value: EffectValue<R15>) => R16,
    f17: (value: EffectValue<R16>) => R17
): (
    start: T0
) => Effect<
    EffectValue<R17>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>
    | EffectError<R12>
    | EffectError<R13>
    | EffectError<R14>
    | EffectError<R15>
    | EffectError<R16>
    | EffectError<R17>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11> &
        EffectContext<R12> &
        EffectContext<R13> &
        EffectContext<R14> &
        EffectContext<R15> &
        EffectContext<R16> &
        EffectContext<R17>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never,
    R12 extends AnyEffect = never,
    R13 extends AnyEffect = never,
    R14 extends AnyEffect = never,
    R15 extends AnyEffect = never,
    R16 extends AnyEffect = never,
    R17 extends AnyEffect = never,
    R18 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11,
    f12: (value: EffectValue<R11>) => R12,
    f13: (value: EffectValue<R12>) => R13,
    f14: (value: EffectValue<R13>) => R14,
    f15: (value: EffectValue<R14>) => R15,
    f16: (value: EffectValue<R15>) => R16,
    f17: (value: EffectValue<R16>) => R17,
    f18: (value: EffectValue<R17>) => R18
): (
    start: T0
) => Effect<
    EffectValue<R18>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>
    | EffectError<R12>
    | EffectError<R13>
    | EffectError<R14>
    | EffectError<R15>
    | EffectError<R16>
    | EffectError<R17>
    | EffectError<R18>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11> &
        EffectContext<R12> &
        EffectContext<R13> &
        EffectContext<R14> &
        EffectContext<R15> &
        EffectContext<R16> &
        EffectContext<R17> &
        EffectContext<R18>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never,
    R12 extends AnyEffect = never,
    R13 extends AnyEffect = never,
    R14 extends AnyEffect = never,
    R15 extends AnyEffect = never,
    R16 extends AnyEffect = never,
    R17 extends AnyEffect = never,
    R18 extends AnyEffect = never,
    R19 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11,
    f12: (value: EffectValue<R11>) => R12,
    f13: (value: EffectValue<R12>) => R13,
    f14: (value: EffectValue<R13>) => R14,
    f15: (value: EffectValue<R14>) => R15,
    f16: (value: EffectValue<R15>) => R16,
    f17: (value: EffectValue<R16>) => R17,
    f18: (value: EffectValue<R17>) => R18,
    f19: (value: EffectValue<R18>) => R19
): (
    start: T0
) => Effect<
    EffectValue<R19>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>
    | EffectError<R12>
    | EffectError<R13>
    | EffectError<R14>
    | EffectError<R15>
    | EffectError<R16>
    | EffectError<R17>
    | EffectError<R18>
    | EffectError<R19>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11> &
        EffectContext<R12> &
        EffectContext<R13> &
        EffectContext<R14> &
        EffectContext<R15> &
        EffectContext<R16> &
        EffectContext<R17> &
        EffectContext<R18> &
        EffectContext<R19>
>;

export declare function effectPipe<
    T0,
    R1 extends AnyEffect = never,
    R2 extends AnyEffect = never,
    R3 extends AnyEffect = never,
    R4 extends AnyEffect = never,
    R5 extends AnyEffect = never,
    R6 extends AnyEffect = never,
    R7 extends AnyEffect = never,
    R8 extends AnyEffect = never,
    R9 extends AnyEffect = never,
    R10 extends AnyEffect = never,
    R11 extends AnyEffect = never,
    R12 extends AnyEffect = never,
    R13 extends AnyEffect = never,
    R14 extends AnyEffect = never,
    R15 extends AnyEffect = never,
    R16 extends AnyEffect = never,
    R17 extends AnyEffect = never,
    R18 extends AnyEffect = never,
    R19 extends AnyEffect = never,
    R20 extends AnyEffect = never
>(
    f1: (value: T0) => R1,
    f2: (value: EffectValue<R1>) => R2,
    f3: (value: EffectValue<R2>) => R3,
    f4: (value: EffectValue<R3>) => R4,
    f5: (value: EffectValue<R4>) => R5,
    f6: (value: EffectValue<R5>) => R6,
    f7: (value: EffectValue<R6>) => R7,
    f8: (value: EffectValue<R7>) => R8,
    f9: (value: EffectValue<R8>) => R9,
    f10: (value: EffectValue<R9>) => R10,
    f11: (value: EffectValue<R10>) => R11,
    f12: (value: EffectValue<R11>) => R12,
    f13: (value: EffectValue<R12>) => R13,
    f14: (value: EffectValue<R13>) => R14,
    f15: (value: EffectValue<R14>) => R15,
    f16: (value: EffectValue<R15>) => R16,
    f17: (value: EffectValue<R16>) => R17,
    f18: (value: EffectValue<R17>) => R18,
    f19: (value: EffectValue<R18>) => R19,
    f20: (value: EffectValue<R19>) => R20
): (
    start: T0
) => Effect<
    EffectValue<R20>,
    | EffectError<R1>
    | EffectError<R2>
    | EffectError<R3>
    | EffectError<R4>
    | EffectError<R5>
    | EffectError<R6>
    | EffectError<R7>
    | EffectError<R8>
    | EffectError<R9>
    | EffectError<R10>
    | EffectError<R11>
    | EffectError<R12>
    | EffectError<R13>
    | EffectError<R14>
    | EffectError<R15>
    | EffectError<R16>
    | EffectError<R17>
    | EffectError<R18>
    | EffectError<R19>
    | EffectError<R20>,
    EffectContext<R1> &
        EffectContext<R2> &
        EffectContext<R3> &
        EffectContext<R4> &
        EffectContext<R5> &
        EffectContext<R6> &
        EffectContext<R7> &
        EffectContext<R8> &
        EffectContext<R9> &
        EffectContext<R10> &
        EffectContext<R11> &
        EffectContext<R12> &
        EffectContext<R13> &
        EffectContext<R14> &
        EffectContext<R15> &
        EffectContext<R16> &
        EffectContext<R17> &
        EffectContext<R18> &
        EffectContext<R19> &
        EffectContext<R20>
>;
// END effectPipe overloads.

// The symbol and the iterator's yield type exist only in the declarations, never at runtime: together they are how
// `effectGen` reads each step's Effect type out of the body's yield type.
declare const stepEffect: unique symbol;
declare const stepContext: unique symbol;

/** A step for `yield*` inside `effectGen`, which gives back the Effect's value. Using it any other way throws. */
// The context is also a function parameter, which TypeScript compares the opposite way to the Effect, so of two steps
// it merges in a generator's yield type it can only drop the one that reads less context.
export type Step<X extends AnyEffect, C = EffectContext<X>> = {
    readonly [stepEffect]?: X;
    readonly [stepContext]?: (context: C) => void;
    [Symbol.iterator](): Generator<Step<X, C>, EffectValue<X>, unknown>;
};

/** Wraps an Effect for `yield*` inside `effectGen`: `const user = yield* step(findUser(email))`. */
export declare function step<X extends AnyEffect>(effect: X): Step<X>;

// The property names the fix, since TypeScript ends the error for a bare `yield effect` by saying it is missing.
type YieldStarStep = { 'write yield* step(effect)': true };
type StepEffectOf<Y> = Y extends Step<infer X, any> ? X : never;
// An `any` return would match both branches and turn the error union into `any`, so it counts as a plain value.
type ReturnedEffect<R> = IsAny<R> extends true ? never : R extends AnyEffect ? R : never;
type GenValue<R> = IsAny<R> extends true ? any : R extends AnyEffect ? EffectValue<R> : R;
type GenContext<Y, R> = EffectContext<StepEffectOf<Y> | ReturnedEffect<R>>;

// What a body yields is checked against `YieldStarStep` rather than constrained to a `Step`, so a bare `yield effect`
// fails with an error that names the fix. The error union is written out, since hovers would show an alias unexpanded.
/**
 * Builds a flow function from a generator function, written with `yield* step(effect)` where `async` code writes
 * `await`. A plain return value is a `Success`; return a `Failure` to stop.
 */
export declare function effectGen<I, Y, R>(
    body: (input: I) => Generator<Y extends Step<any, any> ? Y : YieldStarStep, R, unknown>
): (input: I) => Effect<GenValue<R>, EffectError<StepEffectOf<Y>> | EffectError<ReturnedEffect<R>>, GenContext<Y, R>>;

/** What an `onStep` or `onBeforeCommand` hook is told about its step. */
export type StepInfo = {
    /** The Command's name, as `commandName` gives it, or `'Parallel'`. */
    name: string;
    type: 'Command' | 'Parallel';
    /** The step's position in the flow, such as `0p1/0r2/0`, which a replay matches steps on. */
    path: string;
    /** The attempt at each `Retry` on the path, outermost first: 0 is a first try, and `[]` is a step under no `Retry`. */
    attempts: readonly number[];
    /** The branch taken at each `Parallel` on the path, outermost first: `[2]` is the third effect given to one `Parallel`. */
    branches: readonly number[];
    /** The Command's `meta`, and `undefined` for one that has none and for a `Parallel`. */
    meta: CommandMeta | undefined;
    /** The run's context, as `Ask` reads it and `{}` for a run given none, so a hook can tell which request a step is in. */
    context: any;
    /** The run's `flowName`, or `''` when it has none. */
    flowName: string;
    /** `true` for a step run as part of an undo, and absent for every other step. */
    undo?: true | undefined;
};

/**
 * Wraps each Command, and each `Parallel`. Call `op` and return its result; a hook that calls another passes `step`
 * on.
 */
export type StepRunner = (op: (decision?: ParallelDecision) => Promise<unknown>, step: StepInfo) => Promise<unknown>;

/**
 * Which branch, if any, cancelled a `Parallel`, whether it threw, how many branches it had, and whether it was settled;
 * `branch: null` means an enclosing one did. A replay refuses a `Parallel` whose count or `settled` differs, and a
 * decision without one is not checked by it.
 */
export type ParallelDecision =
    | {
          cancelled: false;
          branches?: number | undefined;
          settled?: boolean | undefined;
          /** The branches of a settled `Parallel` that collected a `Failure`, in array order; absent when none did. */
          failed?: readonly number[] | undefined;
          /** The branches `stopIf` was asked about, in the order it was; a replay asks in that order too. */
          asked?: readonly number[] | undefined;
      }
    | {
          cancelled: true;
          branch: number | null;
          branches?: number | undefined;
          settled?: boolean | undefined;
          threw?: true | undefined;
          /** The branches of a batch `stopIf` stopped that ended in a `Failure`, cancelled ones included. */
          failed?: readonly number[] | undefined;
          /** The branches `stopIf` was asked about, in the order it was; a replay asks in that order too. */
          asked?: readonly number[] | undefined;
          /** The path of each step that stop kept from starting, which a replay stops at too. */
          cut?: readonly string[] | undefined;
      };

/** What an `onRun` hook is told about its run. */
export type RunInfo = {
    /** The run's `flowName`, or `''` when it has none. */
    flowName: string;
    /** What the flow was called with when `effectPipe` or `effectGen` built it, and `undefined` otherwise. */
    initialInput: unknown;
    /** What `Ask` reads, `{}` when the run was given none. */
    context: any;
};

/** Wraps each run. Call `op` and return its result; a hook that calls another passes `run` on. */
export type RunWrapper = (
    op: () => Promise<SuccessState<unknown> | FailureState<unknown>>,
    run: RunInfo
) => Promise<SuccessState<unknown> | FailureState<unknown>>;

// A union, so a JSDoc `@type` on an async function fits it too.
/**
 * Runs before each Command; throw to stop it. It need not be async. `step` is what `onStep` is told about the same
 * Command, so a hook reads the run's context as `step.context` and lets an undo through by checking `step.undo`. A
 * hook that calls another passes `step` on.
 */
export type CommandInterceptor =
    | ((command: CommandState<unknown, unknown>, step: StepInfo) => Promise<void>)
    | ((command: CommandState<unknown, unknown>, step: StepInfo) => void);

/** An undo that ended in a Failure: the Command that failed in it (else the last it ran, else `'undo'`), its path, and its error. */
export type UndoFailure = { name: string; path: string; error: unknown };

/** Called once for each undo that ends in a Failure; it need not be async. */
export type UndoFailureListener =
    ((failure: UndoFailure, context?: any) => Promise<void>) | ((failure: UndoFailure, context?: any) => void);

/** A decision to start or refuse an undo: the decision's path, `<n>s<depth>`, and whether the undo started. */
export type UndoStart = { path: string; started: boolean };

/**
 * Called with each decision to start or refuse an undo, before a started undo begins. It must be synchronous: what it
 * returns is ignored, a returned promise rejects the run, and so does a throw.
 */
export type UndoStartListener = (start: UndoStart, context?: any) => void;

export interface EffectConfiguration {
    onStep?: StepRunner | undefined;
    onRun?: RunWrapper | undefined;
    onBeforeCommand?: CommandInterceptor | undefined;
    onUndoFailed?: UndoFailureListener | undefined;
    onUndoStart?: UndoStartListener | undefined;
}

/** Adds a layer of hooks and returns a function that removes it. With no arguments, removes every layer. */
export declare function configureEffect(...configs: (EffectConfiguration | undefined)[]): () => void;

/** How a step or a run ended: its `result`, or, when `threw` is `true`, its `error`; and how long it took. */
export type WatchedEnd<R = unknown> =
    | { threw: false; result: R; error?: undefined; durationMs: number }
    | { threw: true; error: unknown; result?: undefined; durationMs: number };

export interface ObserverListeners {
    /** Told of each Command and each `Parallel` just before it runs. Not awaited. */
    onStepStart?: ((step: StepInfo) => unknown) | undefined;
    /** Told of each Command and each `Parallel` as it ends. Not awaited. */
    onStepEnd?: ((step: StepInfo, end: WatchedEnd) => unknown) | undefined;
    /** Told of each run as it ends. `threw` means it rejected; a `Failure` is a `result`. Not awaited. */
    onRunEnd?: ((run: RunInfo, end: WatchedEnd<SuccessState<unknown> | FailureState<unknown>>) => unknown) | undefined;
    /** Told of each undo that ended in a Failure, and awaited, so an alert is sent before the run returns. */
    onUndoFailed?: ((failure: UndoFailure, context: any) => unknown) | undefined;
    /** Told what another listener threw or rejected with, which one, and the run's context. */
    onError: (
        error: unknown,
        source: { listener: 'onStepStart' | 'onStepEnd' | 'onRunEnd' | 'onUndoFailed'; context: any }
    ) => unknown;
}

/**
 * Builds hooks for logging, metrics and alerts, to pass to `configureEffect`. They cannot change a run: what a listener
 * throws goes to `onError`, where a throw from an `onStep` hook would reject the run and leave its undos unrun.
 */
export declare function observer(listeners: ObserverListeners): EffectConfiguration;

/**
 * Hooks for one `runEffect` call, inside the installed ones; `inherit: false` leaves those out. `flowName` names the run
 * in traces and spans.
 */
export type CallConfiguration = EffectConfiguration & {
    inherit?: boolean | undefined;
    flowName?: string | undefined;
};

// TypeScript 5.1's stand-in for NoInfer: it defers this indexed access, so it infers nothing from it.
/** A context checked against the one the flow reads, and never inferred from. */
type CheckedContext<T> = [T][T extends any ? 0 : never];

/**
 * Runs a flow and returns its `Success` or `Failure`, whose error includes `Error` for what a Command's function threw.
 * A flow that reads a context requires one, so "Expected 2-3 arguments" here means the context was left out.
 */
export declare function runEffect<T, E = unknown, Ctx = unknown>(
    effect: Effect<T, E, Ctx>,
    ...args: unknown extends Ctx
        ? [context?: CheckedContext<Ctx>, callConfig?: CallConfiguration]
        : [context: CheckedContext<Ctx>, callConfig?: CallConfiguration]
): Promise<SuccessState<T> | FailureState<E | Error>>;

export type ReplayStep = {
    /** Position in completion order, which varies with a `Parallel`; prefer `path`. */
    index: number;
    /** `meta.name`, `cmd.name`, or 'anonymous'; 'Parallel' for a `Parallel`'s step, 'Undo' for an undo's start. */
    name: string;
    /**
     * `'Command'`, `'Parallel'` for a `Parallel`'s decision, or `'UndoStart'` for whether an undo started, answered
     * `{ result: 'started' }` or `{ result: 'refused' }`.
     */
    type: 'Command' | 'Parallel' | 'UndoStart';
    /** The step's position in the flow, the same in every run; a Resolver should key off it. */
    path: string;
    /** The branch taken at each `Parallel` on the path, outermost first: `[2]` is the third effect given to one `Parallel`. */
    branches: readonly number[];
    /** For an `'UndoStart'` step, what a live run would decide there: `'refused'` in a branch already cancelled. */
    live?: 'started' | 'refused' | undefined;
};

/**
 * What production got for a step: `{ result }` or `{ error }`. A Resolver returns `undefined` for a step it has no
 * record of.
 */
export type ReplayOutcome = { result: unknown } | { error: unknown };

/** Answers a step from a recording. Any other answer than an outcome or `undefined`, or a throw, rejects the replay. */
export type Resolver = (step: ReplayStep) => ReplayOutcome | undefined;

/** One recorded step: a Command's result or error, a `Parallel`'s decision, or an undo's start decision (`command: 'Undo'`, `result: 'started' | 'refused'`). */
export type TraceEntry = {
    command: string;
    /** The step's position in the flow, which a replay matches on. */
    path?: string;
    /** When the step started, as an ISO time. A replay ignores it. */
    startedAt?: string;
    /** The Command's `meta` without its `name`, after `redact`. A replay ignores it, and `timeTravel` prints it. */
    meta?: unknown;
    result?: unknown;
    /** Marks a step that threw; `false` is the same as leaving it out. */
    threw?: boolean;
    error?: unknown;
    /** Why the entry holds no value: `'redact'` threw on it, or copying it threw (`'copy'`). A replay stops there. */
    unrecorded?: string;
    /** How long the Command took in production, rounded to microseconds. */
    durationMs?: number;
};

/** The reference trace format; for any other, write a Resolver. `I` and `C` are the input and context types. */
export type TraceLog<I = unknown, C = unknown> = {
    flowName?: string;
    version?: string;
    /** When the run started, as an ISO time. */
    startedAt?: string;
    initialInput?: I;
    context?: C;
    /** How the run ended, unless it was recorded with `recordOutcome: false`. */
    outcome?: RecordedOutcome;
    /** Why the trace holds no `initialInput`, `context` or `outcome`, as an entry's `unrecorded` says it for a step. */
    unrecorded?: { initialInput?: string; context?: string; outcome?: string };
    /** Each undo that ended in a Failure: its Command's name or `'undo'`, its path, and its error after `redact`. Data only; a replay ignores it. */
    undoFailed?: { name: string; path: string; error?: unknown; unrecorded?: string }[] | undefined;
    /** Only on a run that never ended, as `unfinishedRuns` rebuilds one: the steps it had started and not finished. */
    inFlight?: { command: string; path: string; meta?: unknown; startedAt?: string }[] | undefined;
    dropped?: number;
    trace: TraceEntry[];
};

// `type` is a string, as a JSON import widens it, so a fixture imported as a JSON module still replays.
/**
 * How a run ended, as a trace holds it: `{ type: 'Success', value }` or `{ type: 'Failure', error }`, after `redact`.
 */
export type RecordedOutcome = { type: string; value?: unknown; error?: unknown };

export interface RecorderOptions {
    /**
     * Scrubs each value before it enters a trace; `kind` says which. It gets a copy, so editing it in place is safe.
     * How the run ended comes as a result or an error named `'outcome'`. Return `undefined` for a `'meta'` to leave it out.
     */
    redact?:
        | ((value: any, name: string, kind: 'result' | 'error' | 'meta' | 'initialInput' | 'context') => unknown)
        | undefined;
    /** Cap trace length; further steps are counted in `dropped`, not stored. */
    maxEntries?: number | undefined;
    /** Record stack traces for thrown errors. Off by default. */
    stack?: boolean | undefined;
}

/** The trace's own fields, as `toTrace` takes them; the returned trace keeps the input's and context's types. */
export interface TraceMeta<I = unknown, C = unknown> {
    initialInput?: I;
    flowName?: string | undefined;
    context?: C;
    /** Accepts `undefined`, so `process.env.BUILD_ID` passes under `exactOptionalPropertyTypes`. */
    version?: string | undefined;
    /** How the run ended, given once it has, so the trace records it. */
    outcome?: SuccessState<unknown> | FailureState<unknown> | undefined;
}

/** The hooks that record a run, and `toTrace` to package the recording as a trace. */
export declare function recorder(options?: RecorderOptions): {
    /** The three hooks, for `configureEffect` or `runEffect`'s call configuration; install them together. */
    hooks: { onStep: StepRunner; onUndoFailed: UndoFailureListener; onUndoStart: UndoStartListener };
    entries: TraceEntry[];
    toTrace<I = unknown, C = unknown>(meta?: TraceMeta<I, C>): TraceLog<I, C>;
};

/** `recordEffect`'s options: recorder options, plus the context the run gets, the run's name and a build id. */
export type RecordOptions<Ctx = unknown> = RecorderOptions & {
    context?: Ctx | undefined;
    /** Names the run in the trace, and in spans an installed hook makes. */
    flowName?: string | undefined;
    version?: string | undefined;
    /** Records how the run ended in the trace, through `redact`, so a replay can say whether it ends the same way. On by default. */
    recordOutcome?: boolean | undefined;
};

/**
 * Runs a flow for real and returns its outcome with a trace. The trace holds the flow's input when `effectPipe` or
 * `effectGen` built it. A flow that reads a context requires `options.context`, so "Expected 2 arguments" here means
 * it was left out.
 */
export declare function recordEffect<T, E = unknown, Ctx = unknown>(
    effect: Effect<T, E, Ctx>,
    ...options: unknown extends Ctx
        ? [options?: RecordOptions<CheckedContext<Ctx>>]
        : [options: RecordOptions<CheckedContext<Ctx>> & { context: CheckedContext<Ctx> }]
): Promise<{ result: SuccessState<T> | FailureState<E | Error>; trace: TraceLog<unknown, Ctx> }>;

export interface ReplayOptions<Ctx = unknown> {
    /** Context for `Ask`; defaults to the one the trace recorded. */
    context?: Ctx | undefined;
    /** Strip `Retry` delays so a replay does not wait out production backoff (default `true`). */
    fastRetry?: boolean | undefined;
    /** Runs the replay inside the installed hooks, so they see it. Off by default. */
    hooks?: boolean | undefined;
    /**
     * `'throw'` (default) fails on a step the trace lacks. `'execute'` runs it for real: use it only against test
     * doubles.
     */
    onMissing?: 'throw' | 'execute' | undefined;
    onResolved?: ((step: ReplayStep, outcome: ReplayOutcome | undefined) => void) | undefined;
    /** Masks the replay's outcome before it is compared with the trace's; needed only where `redact` masks a value the flow computed. */
    redact?: RecorderOptions['redact'];
}

/**
 * The replay's outcome and, for a trace, the recorded steps the flow never asked for. A trace that recorded its outcome
 * also gets `changed`: `null` when the replay ended the same way, else where the two first differ.
 */
export interface Replay<T, E = unknown> {
    result: SuccessState<T> | FailureState<E | Error>;
    unreached: TraceEntry[];
    changed?: OutcomeChange | null;
}

/** Where a replay's outcome first differs from the recorded one, such as `$.value[0].slot`, and the value each holds there. */
export interface OutcomeChange {
    path: string;
    recorded: unknown;
    replayed: unknown;
}

/**
 * The error a replay stops with, in its result's `Failure`: a `TimeParadox` when the flow asked for a different step,
 * else a `ReplayError`. Each is an `Error`, which a result's error includes, so cast it directly.
 */
export type ReplayFault =
    | (Error & {
          name: 'TimeParadox';
          /** Where the flow and the trace part. */
          path?: string | undefined;
          index?: number | undefined;
          /** What the trace recorded at `path`: a Command's name, a kind of node, a branch count or `settled`. */
          expected?: unknown;
          /** What the flow asked for there. */
          actual?: unknown;
          /** The recorded branch that cancelled a `Parallel`. */
          branch?: number | undefined;
      })
    | (Error & {
          name: 'ReplayError';
          /** Where the replay stopped. */
          path?: string | undefined;
          /** The Command the replay had no answer for, or `'anonymous'` for one with no name. */
          command?: string | undefined;
          index?: number | undefined;
          /** The trace field a replay needed and lacked. */
          field?: 'initialInput' | 'context' | undefined;
      });

/**
 * Replays a flow from a trace, or from a Resolver for other storage, with no I/O. A Resolver holds no context, so a
 * flow that reads one needs `context` passed.
 */
export declare function replayEffect<T, E = unknown, Ctx = unknown>(
    effect: Effect<T, E, Ctx>,
    trace: TraceLog | TraceEntry[],
    options?: ReplayOptions<CheckedContext<Ctx>>
): Promise<Replay<T, E>>;
export declare function replayEffect<T, E = unknown, Ctx = unknown>(
    effect: Effect<T, E, Ctx>,
    resolver: Resolver,
    ...options: unknown extends Ctx
        ? [options?: ReplayOptions<CheckedContext<Ctx>>]
        : [options: ReplayOptions<CheckedContext<Ctx>> & { context: CheckedContext<Ctx> }]
): Promise<Omit<Replay<T, E>, 'unreached'>>;
export declare function replayEffect<T, E = unknown, Ctx = unknown>(
    effect: Effect<T, E, Ctx>,
    traceOrResolver: Resolver | TraceLog | TraceEntry[],
    ...options: unknown extends Ctx
        ? [options?: ReplayOptions<CheckedContext<Ctx>>]
        : [options: ReplayOptions<CheckedContext<Ctx>> & { context: CheckedContext<Ctx> }]
): Promise<Omit<Replay<T, E>, 'unreached'> & { unreached?: TraceEntry[] }>;

export interface TimeTravelOptions<Ctx = unknown> {
    /** Receives each narrated line; `console.log` by default. */
    log?: ((...args: any[]) => void) | undefined;
    /** Context for `Ask`; defaults to the one the trace recorded. */
    context?: Ctx | undefined;
    /** The build replaying the trace; a trace recorded at another build gets a warning. */
    version?: string | undefined;
    /** Passed to `replayEffect`, to mask the replay's outcome before it is compared. */
    redact?: RecorderOptions['redact'];
}

/**
 * Replays a trace and logs each step with its recorded timing, warning about what will not replay as recorded. Returns
 * what `replayEffect` returns for a trace.
 */
export declare function timeTravel<T, E = unknown, Ctx = unknown>(
    flowFn: (input: any) => Effect<T, E, Ctx>,
    traceLog: TraceLog,
    options?: TimeTravelOptions<CheckedContext<Ctx>>
): Promise<Replay<T, E>>;

// Only the declarations marked `export` are public; without this, a declaration file exports every top-level one.
export {};
