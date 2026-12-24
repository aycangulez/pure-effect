import { expectType, expectAssignable } from 'tsd';
import {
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
    recorder,
    recordEffect,
    replayEffect,
    timeTravel,
    commandName,
    effectGen,
    step
} from '../index.js';
import type {
    Step,
    SuccessState,
    FailureState,
    CommandState,
    AskState,
    RetryState,
    ParallelState,
    UndoState,
    UndoFailureListener,
    UndoStart,
    UndoStartListener,
    EffectValue,
    EffectError,
    ParallelOutcomes,
    ParallelOptions,
    ParallelDecision,
    RetryExhaustedError,
    Effect,
    EffectContext,
    EffectConfiguration,
    CallConfiguration,
    StepRunner,
    StepInfo,
    CommandMeta,
    RunWrapper,
    RunInfo,
    CommandInterceptor,
    TraceEntry,
    TraceLog,
    TraceMeta,
    RecorderOptions,
    ReplayStep,
    ReplayOutcome,
    Resolver,
    ReplayOptions,
    Replay,
    ReplayFault,
    TimeTravelOptions,
    RecordedOutcome,
    OutcomeChange
} from '../index.js';

interface User {
    email: string;
    password: string;
}
interface SavedUser {
    id: number;
    email: string;
}

// --- Success ---

const s = Success(42);
expectType<SuccessState<number>>(s);
// @ts-expect-error missing argument
Success();

// --- Failure ---

// A literal keeps its type without `as const`, so an error union stays exact
const f = Failure('oops');
expectType<FailureState<'oops'>>(f);
const objectError = Failure({ code: 'out_of_stock', sku: 'lamp' });
expectType<FailureState<{ readonly code: 'out_of_stock'; readonly sku: 'lamp' }>>(objectError);
const readonlyStillAssignable: { code: string; sku: string } = objectError.error;
// @ts-expect-error an array error is a readonly tuple, which a mutable array does not accept
const arrayErrorAsMutable: string[] = Failure(['a', 'b']).error;
declare const dynamicMessage: string;
expectType<FailureState<string>>(Failure(dynamicMessage));
// @ts-expect-error a Failure carries only its error; onRun is handed the flow's input
Failure('oops', { id: 1 });
// @ts-expect-error nor does one a flow returns
f.initialInput;
const quickStartValidate = (input: User) => {
    if (!input.email.includes('@')) return Failure('invalid_email');
    if (input.password.length < 8) return Failure('weak_password');
    return Success(input);
};
const quickStartResult = await runEffect(effectPipe(quickStartValidate)({ email: 'a@b.c', password: 'secret123' }));
expectType<SuccessState<User> | FailureState<'invalid_email' | 'weak_password' | Error>>(quickStartResult);

// --- Command ---

// next is optional, defaulting to Success
expectType<CommandState<number, number, never>>(Command(() => 42));
// A next that only succeeds cannot fail, so it adds never, as the default next does
expectType<CommandState<number, string, never>>(
    Command(
        () => 42,
        (n: number) => Success(String(n))
    )
);
Command(() => 42, undefined, { name: 'readRow' });
// With no next, meta can come second, and the result passes through as with the default next
expectType<CommandState<number, number, never>>(Command(() => 42, { name: 'readRow' }));
expectType<CommandState<number, number, never>>(Command<number>(() => 42, { name: 'readRow' }));
// A next given with meta third still infers its parameter and its errors
expectType<CommandState<number, number, 'cheap'>>(
    Command(
        () => 42,
        (n) => (n > 10 ? Success(n) : Failure('cheap')),
        { name: 'quote' }
    )
);
const plainNext = (n: number) => n + 1;
// @ts-expect-error a next that returns a plain value is still refused, though next also takes meta
Command(() => 42, plainNext);
// @ts-expect-error missing cmd
Command();

const cmd = Command(
    async () => ({ id: 1, email: 'a@b.com' }) as SavedUser,
    (saved) => {
        expectType<SavedUser>(saved);
        return Success(saved);
    }
);
expectType<CommandState<SavedUser, SavedUser, never>>(cmd);

// A cmd that only throws, or returns Promise.reject, infers R as never. That has to stay assignable
// to Effect under strictFunctionTypes, which is why every state's `next` is a method signature
// (bivariant parameter) rather than a function-typed property (contravariant, so `never` could not
// widen to the `any` in `Effect`'s CommandState member).
const throwing = Command(() => {
    throw new Error('boom');
});
expectAssignable<Effect<never>>(throwing);
expectAssignable<Effect<never>>(Command(() => Promise.reject(new Error('down'))));
expectAssignable<Effect<never>>(Retry(throwing));
expectAssignable<Effect<never>>(effectPipe(() => throwing)(null));

// --- effectPipe type propagation ---

const step1 = (input: User) => Success(input);
const step2 = (user: User) =>
    Command(
        async () => ({ id: 1, ...user }) as SavedUser,
        (s) => Success(s)
    );

const flow = effectPipe(step1, step2);
expectType<Effect<SavedUser, never>>(flow({ email: 'a@b.com', password: 'secret123' }));
// @ts-expect-error missing password
flow({ email: 'a@b.com' });

// --- runEffect return type ---

const result = await runEffect(flow({ email: 'a@b.com', password: 'secret123' }));
expectType<SuccessState<SavedUser> | FailureState<Error>>(result);

// --- discriminated union narrowing ---

if (result.type === 'Success') {
    expectType<SavedUser>(result.value);
} else {
    // No step returns a Failure, so the only error is what a Command's function threw.
    expectType<Error>(result.error);
}

// --- commandName ---

// It takes a Command, as the runtime does, so a walk narrows each step first
expectType<string>(commandName(cmd));
const walked = flow({ email: 'a@b.com', password: 'secret123' });
// @ts-expect-error a flow can start with a Success or a Failure, which has no name
commandName(walked);
if (walked.type === 'Command') expectType<string>(commandName(walked));

// --- Failure error type flows through runEffect ---

const failFlow = effectPipe((input: User): Effect<User, string> => Failure<string>('bad'));
const failResult = await runEffect(failFlow({ email: 'a@b.com', password: 'x' }));
expectType<SuccessState<User> | FailureState<string | Error>>(failResult);

// A result's error includes Error, for what a Command's function threw, so a handler narrows it away before reading a
// domain error's fields, and what remains is the declared union.
type Billing = { type: 'NoSubscription' } | { type: 'CardDeclined'; code: string };
declare const billing: Effect<number, Billing>;
const billed = await runEffect(billing);
if (billed.type === 'Failure') {
    // @ts-expect-error a thrown Error has no type field, so the check for it comes first
    billed.error.type;
    if (billed.error instanceof Error) expectType<Error>(billed.error);
    else expectType<Billing>(billed.error);
}
// A domain error shaped like an Error is not narrowed away with it.
type Conflict = { name: 'Conflict'; message: string };
declare const conflicting: Effect<number, Conflict>;
const conflicted = await runEffect(conflicting);
if (conflicted.type === 'Failure' && !(conflicted.error instanceof Error)) expectType<Conflict>(conflicted.error);

// --- Ask ---

const ask = Ask((ctx) => Success(ctx as User));
expectType<AskState<User, never>>(ask);

// With no argument, Ask succeeds with the context, typed by its one type argument.
expectType<AskState<{ tenant: string }, never, { tenant: string }>>(Ask<{ tenant: string }>());
expectType<AskState<unknown, never, unknown>>(Ask());

const askFlow = effectPipe((input: User) => Ask((_ctx) => Success(input)));
expectType<Effect<User, never>>(askFlow({ email: 'a@b.com', password: 'secret123' }));

// --- Retry ---

const innerCmd = Command(
    async () => 42,
    (n) => Success(n)
);

// Retry with options preserves T. The error type is both of the things a Retry can contribute: an
// abort the wrapped tree returned, which is not retried and leaves unwrapped, and the exhaustion
// failure that follows an I/O fault the loop could not get past.
const retried = Retry(innerCmd, { retries: 3 });
expectType<RetryState<number, RetryExhaustedError>>(retried);

// Retry without options is valid
const retriedNoOpts = Retry(innerCmd);
expectType<RetryState<number, RetryExhaustedError>>(retriedNoOpts);

// A Retry or Parallel keeps a frozen copy of its options, so the types refuse a change that would throw when it runs.
// @ts-expect-error a Retry's options are a frozen copy
retried.options.retries = 0;
const limited = Parallel([innerCmd], { limit: 2 });
// @ts-expect-error a Parallel's options are a frozen copy
limited.options.limit = 0;
// Every constructor keeps its options, so a node's options are always there to read, as a Retry's are
expectType<Readonly<ParallelOptions>>(Parallel([innerCmd]).options);

// Retry in effectPipe preserves type flow
const retryFlow = effectPipe((input: User) =>
    Retry(
        Command(
            async () => ({ id: 1, ...input }) as SavedUser,
            (s) => Success(s)
        ),
        { retries: 2 }
    )
);
expectType<Effect<SavedUser, RetryExhaustedError>>(retryFlow({ email: 'a@b.com', password: 'secret123' }));

// The wrapped tree's error type is an abort, which is never retried, so it leaves as itself and
// cannot be what lastError holds: that is only ever a thrown value, which nothing types.
const retriedTyped = Retry(Success(1) as Effect<number, 'net_down'>);
expectType<RetryState<number, 'net_down' | RetryExhaustedError>>(retriedTyped);

const retryResult = await runEffect(Retry(Success(1) as Effect<number, 'flaky'>, { retries: 1 }));
if (retryResult.type === 'Failure') {
    expectType<'flaky' | RetryExhaustedError | Error>(retryResult.error);
    // An abort arrives as itself and a throw as an Error, so both are narrowed away before `lastError` is there.
    if (typeof retryResult.error === 'object' && !(retryResult.error instanceof Error)) {
        expectType<unknown>(retryResult.error.lastError);
        // @ts-expect-error lastError is what a Command's function threw, never the wrapped tree's abort type
        const abortAsLastError: 'flaky' = retryResult.error.lastError;
    }
}

// onExhausted consumes the exhaustion, so the fallback's error type is what remains
const recovered = Retry(Success(1) as Effect<number, 'flaky'>, {
    retries: 1,
    onExhausted: (err) => {
        expectType<RetryExhaustedError>(err);
        return Success(0) as Effect<number, 'cache_miss'>;
    }
});
// The fallback consumes the exhaustion, and an abort still leaves as itself, so both remain.
expectType<RetryState<number, 'flaky' | 'cache_miss'>>(recovered);

// onExhausted set to undefined keeps its default, as any option does, so it types as no fallback at all
expectType<RetryState<number, 'flaky' | RetryExhaustedError>>(
    Retry(Success(1) as Effect<number, 'flaky'>, { retries: 1, onExhausted: undefined })
);
// A fallback chosen at runtime may be absent, so the exhaustion stays among the errors beside the fallback's own
declare const withFallback: boolean;
const maybeRecovered = Retry(Success(1) as Effect<number, 'flaky'>, {
    retries: 1,
    onExhausted: withFallback ? () => Success(0) as Effect<number, 'cache_miss'> : undefined
});
expectType<RetryState<number, 'flaky' | 'cache_miss' | RetryExhaustedError>>(maybeRecovered);

const recoveredResult = await runEffect(recovered);
if (recoveredResult.type === 'Failure') {
    expectType<'flaky' | 'cache_miss' | Error>(recoveredResult.error);
}

// A Retry that starts a pipeline hands its next what the retried Command returned, not the pipeline's value, so a
// test walking the flow passes that. It was typed as the pipeline's value, which the Retry's next never receives.
const chargeThenReceipt = effectPipe(
    (orderId: string) => Retry(Command(async () => ({ chargeId: orderId }))),
    (charge: { chargeId: string }) => Command(async () => ({ receiptFor: charge.chargeId }))
);
const walkedRetry = chargeThenReceipt('order_1');
if (walkedRetry.type === 'Retry') walkedRetry.next({ chargeId: 'ch_1' });
// @ts-expect-error a Retry built on its own still types what its next receives
Retry(innerCmd).next('not a number');

// A step annotated with its return type can return a retried Command that keeps its default next, which is the
// shape the README recommends. Without a next, Command's value comes from its function, since T defaults to R; it
// was once inferred from the annotation instead, as unknown.
type Seat = { seat: string };
const cmdHoldSeat = async (): Promise<Seat> => ({ seat: '12A' });
const holdSeat = (): Effect<Seat, RetryExhaustedError> => Retry(Command(cmdHoldSeat), { retries: 2 });
const holdSeatOnce = (): Effect<Seat, never> => Command(cmdHoldSeat);

// @ts-expect-error retry options, onExhausted included, are per-use rather than configured
configureEffect({ retry: { retries: 2, onExhausted: () => Success(1) } });

// RetryExhaustedError shape is usable for narrowing exhaustion failures, and its parameter annotates a
// thrown type the caller already knows
const exhaustedErr: RetryExhaustedError<Error> = {
    retryExhausted: true,
    lastError: new Error('boom'),
    retries: 3
};
expectType<true>(exhaustedErr.retryExhausted);
expectType<Error>(exhaustedErr.lastError);
expectType<number>(exhaustedErr.retries);

// --- error channel union across effectPipe steps ---

type ValidationError = 'invalid_email' | 'weak_password';
type DbError = 'db_connection' | 'duplicate_key';

const validateStep = (_input: User): Effect<User, ValidationError> => Failure<ValidationError>('invalid_email');
const saveStep = (_user: User): Effect<SavedUser, DbError> => Failure<DbError>('db_connection');

const typedFlow = effectPipe(validateStep, saveStep);
expectType<Effect<SavedUser, ValidationError | DbError>>(typedFlow({ email: 'a@b.com', password: 'secret123' }));

const typedResult = await runEffect(typedFlow({ email: 'a@b.com', password: 'secret123' }));
expectType<SuccessState<SavedUser> | FailureState<ValidationError | DbError | Error>>(typedResult);

// The union needs no annotations. A step that cannot return a Failure, such as a Command with the default next or a
// pure step that only succeeds, contributes never, where it used to contribute unknown and absorb every other member.
declare const users: { find(email: string): Promise<SavedUser | null>; save(user: User): Promise<SavedUser> };
const validateInferred = (input: User) =>
    input.email.includes('@') ? Success(input) : Failure('invalid_email' as const);
const ensureFree = (input: User) =>
    Command(
        () => users.find(input.email),
        (found) => (found ? Failure('email_taken' as const) : Success(input))
    );
const normalize = (input: User) => Success({ ...input, email: input.email.toLowerCase() });
const saveInferred = (input: User) => Command(() => users.save(input));
const inferredFlow = effectPipe(validateInferred, ensureFree, normalize, saveInferred);
const inferredResult = await runEffect(inferredFlow({ email: 'a@b.com', password: 'secret123' }));
expectType<SuccessState<SavedUser> | FailureState<'invalid_email' | 'email_taken' | Error>>(inferredResult);

// A Retry whose fallback cannot fail declares no error of its own
const savedOrPlaceholder = Retry(
    Command(() => users.save({ email: 'a@b.com', password: 'secret123' })),
    {
        onExhausted: () => Success<SavedUser>({ id: 0, email: 'a@b.com' })
    }
);
expectType<RetryState<SavedUser, never>>(savedOrPlaceholder);

// A next that can only fail adds nothing to the value, as a step that cannot fail adds nothing to the error.
// Command took its function's result as the value, and Ask, Parallel and effectPipe took unknown, so a step
// that either succeeds or compensates and then fails did not compile in a pipeline.
type AppCtxForFailing = { tenant: string };
const onlyFailsCommand = Command(
    () => 42,
    () => Failure('declined' as const)
);
const onlyFailsAsk = Ask((_ctx: AppCtxForFailing) => Failure('declined' as const));
const onlyFailsParallel = Parallel([Success(1)], () => Failure('declined' as const));
const onlyFailsPipe = effectPipe(
    (chargeId: string) => Command(() => `refunded ${chargeId}`),
    () => Failure('declined' as const)
);
expectType<CommandState<number, never, 'declined'>>(onlyFailsCommand);
expectType<AskState<never, 'declined', AppCtxForFailing>>(onlyFailsAsk);
expectType<ParallelState<[number], never, 'declined'>>(onlyFailsParallel);
expectType<Effect<never, 'declined'>>(onlyFailsPipe('ch_1'));
const refundCharge = (chargeId: string) => Command(() => `refunded ${chargeId}`);
declare const inStock: boolean;
const fulfilOrCompensate = effectPipe(
    (id: number) =>
        inStock
            ? Success({ id })
            : Command(
                  () => 'released',
                  () => Failure('declined' as const)
              ),
    (order: { id: number }) => Success(order.id)
);
expectType<(start: number) => Effect<number, 'declined'>>(fulfilOrCompensate);
const compensateInPipeline = effectPipe(
    (id: number) => (inStock ? Success({ id }) : effectPipe(refundCharge, () => Failure('declined' as const))('ch_1')),
    (order: { id: number }) => Success(order.id)
);
expectType<(start: number) => Effect<number, 'declined'>>(compensateInPipeline);

// A function returning Failures of different shapes needs no annotation, wherever a flow takes one. Inferring one
// error parameter from several object errors picks one of them, so a string and an object error did not compile,
// and neither, once `const` kept literals, did two objects told apart by a literal `code`.
type Banned = { readonly code: 'banned'; readonly id: string };
declare const findSaved: () => Promise<SavedUser | null>;
declare const bannedId: string;
const mixedStep = (u: SavedUser) =>
    u.id < 0 ? Failure('invalid_id') : u.id === 0 ? Failure({ code: 'banned', id: u.email }) : Success(u);
expectType<Effect<SavedUser, 'invalid_id' | Banned>>(effectPipe(mixedStep)({ id: 1, email: 'a@b.com' }));
const sameKey = effectPipe((u: SavedUser) =>
    u.id ? Failure({ code: 'missing' }) : Failure({ code: 'banned', id: u.email })
);
expectType<Effect<never, { readonly code: 'missing' } | Banned>>(sameKey({ id: 1, email: 'a@b.com' }));
const mixedNext = Command(findSaved, (u) =>
    !u ? Failure('not_found') : u.id === 0 ? Failure({ code: 'banned', id: u.email }) : Success(u)
);
expectType<CommandState<SavedUser | null, SavedUser, 'not_found' | Banned>>(mixedNext);
const mixedAsk = Ask((ctx: { tenant: string }) =>
    ctx.tenant ? Failure('no_tenant') : Failure({ code: 'banned', id: ctx.tenant })
);
expectType<AskState<never, 'no_tenant' | Banned, { tenant: string }>>(mixedAsk);
const mixedParallel = Parallel([Success(1)], ([n]) =>
    n > 0 ? Failure('too_many') : Failure({ code: 'banned', id: String(n) })
);
expectType<ParallelState<[number], never, 'too_many' | Banned>>(mixedParallel);
const mixedSettled = Parallel(
    [Success(1)],
    ([o]) => (o.type === 'Success' ? Failure('too_many') : Failure({ code: 'banned', id: bannedId })),
    { settled: true }
);
expectType<
    ParallelState<[number], never, 'too_many' | Banned, unknown, [SuccessState<number> | FailureState<Error>], never>
>(mixedSettled);
const mixedFallback = Retry(Command(findSaved), {
    onExhausted: () => (inStock ? Failure('down') : Failure({ code: 'banned', id: bannedId }))
});
expectType<RetryState<SavedUser | null, 'down' | Banned>>(mixedFallback);
// A step's value is joined the same way, from a Success on one branch and a Command on another
const eitherValue = effectPipe((n: number) => (n > 0 ? Success({ big: n }) : Command(async () => ({ small: n }))));
expectType<Effect<{ big: number } | { small: number }, never>>(eitherValue(1));
// An Ask or Retry written inline in a step keeps its own error and context: the step's return is constrained by
// AnyEffect, which has no type parameters, so it gives a call written there nothing to infer from.
const inlineAsk = effectPipe((u: SavedUser) =>
    Ask((ctx: { tenant: string }) => (ctx.tenant ? Success(u) : Failure('no_tenant')))
);
expectType<Effect<SavedUser, 'no_tenant', { tenant: string }>>(inlineAsk({ id: 1, email: 'a@b.com' }));
const inlineRetry = effectPipe((u: SavedUser) => Retry(Command(async () => u)));
expectType<Effect<SavedUser, RetryExhaustedError, unknown>>(inlineRetry({ id: 1, email: 'a@b.com' }));
// A step typed any leaves nothing to infer, so it reads as no value, no error and no context, and runEffect needs
// none; falling back to the constraint made its context never, which runEffect then demanded.
declare const untypedStep: any;
const untyped = effectPipe(untypedStep)(1);
expectType<Effect<never, never, unknown>>(untyped);
await runEffect(untyped);

// Some type arguments given, as to type a JSON response: TypeScript infers none of the rest, so they take their
// defaults. The never defaults refused a next that can fail in such a call, which compiled before them, so Command's
// last overload keeps the defaults it had. Each call is assigned first, so expectType cannot feed its inference.
declare function fetchJson(url: string): Promise<any>;
const typedResponse = Command<SavedUser | null>(
    () => fetchJson('/me'),
    (u) => (u ? Success(u) : Failure('not_found'))
);
expectType<CommandState<SavedUser | null, SavedUser | null, unknown>>(typedResponse);
// Ask and Retry have no such overload, since one more lengthens the error for their commonest mistake, so a step that
// can fail there needs every type argument or none
const mayFail = Command(
    () => fetchJson('/me'),
    (u: SavedUser) => (u.id ? Success(u) : Failure('no_id'))
);
// @ts-expect-error Ask given only its value refuses a callback that can fail
Ask<SavedUser>(() => Failure('not_found'));
// @ts-expect-error so does Retry given only its value
Retry<SavedUser>(mayFail);
// @ts-expect-error and with onExhausted
Retry<SavedUser>(mayFail, { onExhausted: () => Failure('down') });
const fullyTypedAsk = Ask<SavedUser, 'not_found'>(() => Failure('not_found'));
expectType<AskState<SavedUser, 'not_found'>>(fullyTypedAsk);
const toUserId = (u: SavedUser) => Success(u.id);
// @ts-expect-error with only R given, the value defaults to R, so a next that changes it needs every argument or none
Command<SavedUser>(() => fetchJson('/me'), toUserId);
// A next that keeps the value and cannot fail fits those defaults, so it adds never to the union rather than unknown
const typedPassThrough = Command<SavedUser>(
    () => fetchJson('/me'),
    (u) => Success(u)
);
expectType<CommandState<SavedUser, SavedUser, never>>(typedPassThrough);
// Writing the function's result type instead keeps every other type inferred exactly
const typedByReturn = Command(
    (): Promise<SavedUser | null> => fetchJson('/me'),
    (u) => (u ? Success(u) : Failure('not_found'))
);
expectType<CommandState<SavedUser | null, SavedUser, 'not_found'>>(typedByReturn);

// --- long pipelines: typed for up to 20 steps ---

const stepWith =
    <E extends string>(error: E) =>
    (n: number): Effect<number, E, AppCtx> =>
        n < 0 ? Failure(error) : Success(n + 1);

// Nine steps, past the old ceiling of eight. The last step is inline and unannotated, and still typed.
const nineSteps = effectPipe(
    stepWith('e1'),
    stepWith('e2'),
    stepWith('e3'),
    stepWith('e4'),
    stepWith('e5'),
    stepWith('e6'),
    stepWith('e7'),
    stepWith('e8'),
    (n): Effect<string, 'e9', AppCtx> => {
        expectType<number>(n);
        return Success(String(n));
    }
);
expectType<Effect<string, 'e1' | 'e2' | 'e3' | 'e4' | 'e5' | 'e6' | 'e7' | 'e8' | 'e9', AppCtx>>(nineSteps(0));

// Twenty steps: the value, every step's error, and the context all reach the end.
const twentySteps = effectPipe(
    stepWith('e1'),
    stepWith('e2'),
    stepWith('e3'),
    stepWith('e4'),
    stepWith('e5'),
    stepWith('e6'),
    stepWith('e7'),
    stepWith('e8'),
    stepWith('e9'),
    stepWith('e10'),
    stepWith('e11'),
    stepWith('e12'),
    stepWith('e13'),
    stepWith('e14'),
    stepWith('e15'),
    stepWith('e16'),
    stepWith('e17'),
    stepWith('e18'),
    stepWith('e19'),
    (n): Effect<{ total: number }, 'e20', AppCtx> => {
        expectType<number>(n);
        return Success({ total: n });
    }
);
type TwentyErrors =
    | 'e1'
    | 'e2'
    | 'e3'
    | 'e4'
    | 'e5'
    | 'e6'
    | 'e7'
    | 'e8'
    | 'e9'
    | 'e10'
    | 'e11'
    | 'e12'
    | 'e13'
    | 'e14'
    | 'e15'
    | 'e16'
    | 'e17'
    | 'e18'
    | 'e19'
    | 'e20';
expectType<Effect<{ total: number }, TwentyErrors, AppCtx>>(twentySteps(0));

// Twenty-one is past the ceiling. A pipeline is itself a step, so a longer one nests.
const oneStep = stepWith('e');
const eleven = [
    oneStep,
    oneStep,
    oneStep,
    oneStep,
    oneStep,
    oneStep,
    oneStep,
    oneStep,
    oneStep,
    oneStep,
    oneStep
] as const;
const ten = [oneStep, oneStep, oneStep, oneStep, oneStep, oneStep, oneStep, oneStep, oneStep, oneStep] as const;
// @ts-expect-error typed for up to 20 steps; nest pipelines for more
effectPipe(...eleven, ...ten);
const nested = effectPipe(effectPipe(...eleven), effectPipe(...ten));
expectType<Effect<number, 'e', AppCtx>>(nested(0));

// --- Parallel ---

// Values tuple is correctly typed
const par = Parallel([Success(42), Success('hello')], ([n, s]) => {
    expectType<number>(n);
    expectType<string>(s);
    return Success({ n, s });
});
expectType<ParallelState<[number, string], { n: number; s: string }, never>>(par);

// Parallel in effectPipe preserves type flow
const parallelFlow = effectPipe((input: User) =>
    Parallel([Success(input.email), Success(input.password)], ([email, password]) => Success({ email, password }))
);
expectType<Effect<{ email: string; password: string }, never>>(
    parallelFlow({ email: 'a@b.com', password: 'secret123' })
);

// runEffect return type flows through Parallel
const parallelResult = await runEffect(Parallel([Success(1), Success('x')], ([n, s]) => Success({ n, s })));
expectType<SuccessState<{ n: number; s: string }> | FailureState<Error>>(parallelResult);

// With next omitted, the Parallel resolves to the values tuple itself
const parBare = Parallel([Success(42), Success('hello')]);
expectType<ParallelState<[number, string], [number, string], never>>(parBare);
const parBareResult = await runEffect(parBare);
if (parBareResult.type === 'Success') {
    expectType<[number, string]>(parBareResult.value);
}

// Options in the second slot leave the value types alone
const parLimited = Parallel([Success(42), Success('hello')], { limit: 2 });
expectType<ParallelState<[number, string], [number, string], never>>(parLimited);

// Options alongside a next
const parLimitedNext = Parallel([Success(42), Success('hello')], ([n, s]) => Success({ n, s }), { limit: 2 });
expectType<ParallelState<[number, string], { n: number; s: string }, never>>(parLimitedNext);

// Settled hands next the branch outcomes rather than the values
const parSettled = Parallel([Success(42), Success('hello')], { settled: true });
const parSettledResult = await runEffect(parSettled);
if (parSettledResult.type === 'Success') {
    expectType<[SuccessState<number> | FailureState<Error>, SuccessState<string> | FailureState<Error>]>(
        parSettledResult.value
    );
}

const parSettledNext = Parallel(
    [Success(42), Success('hello')],
    ([first, second]) => {
        expectType<SuccessState<number> | FailureState<Error>>(first);
        expectType<SuccessState<string> | FailureState<Error>>(second);
        return Success(first.type === 'Success' ? first.value : 0);
    },
    { settled: true }
);
expectType<
    ParallelState<
        [number, string],
        number,
        never,
        unknown,
        ParallelOutcomes<[SuccessState<number>, SuccessState<string>]>,
        never
    >
>(parSettledNext);

// @ts-expect-error a settled next receives outcomes, so a bare value cannot be used as one
Parallel([Success(42)], ([n]) => Success(n + 1), { settled: true });

// @ts-expect-error limit is a number
Parallel([Success(42)], { limit: 'five' });

// @ts-expect-error settled is a boolean
Parallel([Success(42)], { settled: 'yes' });

// @ts-expect-error the options go in one argument, not two
Parallel([Success(42)], { limit: 1 }, { limit: 2 });

// A settled flag known only as a boolean could be true at runtime, so it matches no overload rather than the
// one that types next as the values
const batchOptions = { limit: 2, settled: true };
// @ts-expect-error settled widened to boolean: write it inline, or add `as const`
Parallel([Success(42)], batchOptions);
// @ts-expect-error the same with a next
Parallel([Success(42)], (values) => Success(values), batchOptions);
declare const optionsFromCaller: ParallelOptions;
// @ts-expect-error a caller's ParallelOptions may carry settled: true
Parallel([Success(42)], optionsFromCaller);
// settled: false, or no settled at all, still types next as the values, and `as const` keeps a shared flag exact
expectType<ParallelState<[number], [number], never>>(Parallel([Success(42)], { limit: 2, settled: false }));
const settledOptions = { limit: 2, settled: true } as const;
const parSettledShared = Parallel([Success(42)], settledOptions);
expectType<
    ParallelState<
        [number],
        ParallelOutcomes<[SuccessState<number>]>,
        never,
        unknown,
        ParallelOutcomes<[SuccessState<number>]>,
        never
    >
>(parSettledShared);

// @ts-expect-error a branch has to be an Effect
Parallel([42]);

// Each branch's error is its own. A Parallel fails with any of them, or with what next returns, which is
// inferred from next alone.
const failsA = Command(
    () => 1,
    (n) => (n ? Success(n) : Failure('a' as const))
);
const failsB = Command(
    () => 'x',
    (s) => (s ? Success(s) : Failure('b' as const))
);
expectType<ParallelState<[number, string], [number, string], 'a' | 'b'>>(Parallel([failsA, failsB]));
const parWithNextError = Parallel([failsA, failsB], ([n, s]) => (n > 1 ? Success(s) : Failure('small' as const)));
expectType<ParallelState<[number, string], string, 'a' | 'b' | 'small'>>(parWithNextError);
// @ts-expect-error an annotation has to cover the branches' errors, not only next's
const tooNarrow = (): Effect<string, 'small'> => Parallel([failsA], () => Failure('small' as const));

// Under settled, each outcome carries its own branch's error, and only next's failure escapes
const settledBatch = Parallel(
    [failsA, failsB],
    ([first, second]) => {
        expectType<SuccessState<number> | FailureState<'a' | Error>>(first);
        expectType<SuccessState<string> | FailureState<'b' | Error>>(second);
        return first.type === 'Failure' && second.type === 'Failure' ? Failure('all_failed' as const) : Success(true);
    },
    { settled: true }
);
const settledBatchResult = await runEffect(settledBatch);
if (settledBatchResult.type === 'Failure') {
    expectType<'all_failed' | Error>(settledBatchResult.error);
}

// stopIf gets any branch's error, or what a Command threw, and a failure it stops on still reaches next as an outcome,
// so the branches' errors stay out of the Parallel's error, with or without a next
const stoppable = Parallel([failsA, failsB], {
    settled: true,
    stopIf: (error, index) => {
        expectType<'a' | 'b' | Error>(error);
        expectType<number>(index);
        return error === 'b';
    }
});
expectType<
    ParallelState<
        [number, string],
        ParallelOutcomes<[typeof failsA, typeof failsB]>,
        never,
        unknown,
        ParallelOutcomes<[typeof failsA, typeof failsB]>,
        'a' | 'b'
    >
>(stoppable);
const stoppableNext = Parallel([failsA, failsB], () => Failure('all_failed' as const), {
    limit: 1,
    settled: true,
    stopIf: (error) => error === 'b'
});
const stoppableResult = await runEffect(stoppableNext);
if (stoppableResult.type === 'Failure') {
    expectType<'all_failed' | Error>(stoppableResult.error);
}
// @ts-expect-error stopIf needs settled: true, since without it every failure stops the batch
Parallel([failsA], { stopIf: () => true });
// @ts-expect-error the same with settled: false
Parallel([failsA], (values) => Success(values), { settled: false, stopIf: () => true });
// @ts-expect-error stopIf returns a boolean
Parallel([failsA], { settled: true, stopIf: () => 'yes' });

// Branches built with map, as the README writes a loop, keep their error, and so does a pipeline holding one
const chargeOne = (id: number) =>
    Command(
        () => id,
        (n) => (n ? Success(n) : Failure('declined' as const))
    );
expectType<ParallelState<number[], number[], 'declined'>>(Parallel([1, 2].map(chargeOne), { limit: 1 }));
const chargeAll = effectPipe(
    (ids: number[]) => (ids.length ? Success(ids) : Failure('no_invoices' as const)),
    (ids: number[]) => Parallel(ids.map(chargeOne), { limit: 1 })
);
const chargeAllResult = await runEffect(chargeAll([1, 2]));
expectType<SuccessState<number[]> | FailureState<'no_invoices' | 'declined' | Error>>(chargeAllResult);

// A Parallel written inside effectPipe's arguments, whose next cannot fail, adds no error. Its next's error
// was once inferred from the pipeline's expected type as well, and came out as any.
const countCharged = effectPipe((ids: number[]) => Parallel(ids.map(chargeOne), (charged) => Success(charged.length)));
expectType<Effect<number, 'declined'>>(countCharged([1]));

// --- Ctx (context type) ---

// a step that returns one of several Effects needs every context any of them reads, a plain Command's none included
const plainCountCmd = (n: number) => Command(async () => n);
const readsTenantCtx = (n: number) => Ask((c: { tenant: string }) => Success(c.tenant + n));
const readsRegionCtx = (n: number) => Ask((c: { region: string }) => Success(c.region + n));
const branchingStep = effectPipe(
    (n: number) => Success(n),
    (n) => (n % 2 ? plainCountCmd(n) : readsTenantCtx(n))
);
expectType<{ tenant: string }>({} as EffectContext<ReturnType<typeof branchingStep>>);
// @ts-expect-error the branch that reads the tenant needs it passed
runEffect(branchingStep(2));
const twoReadsStep = effectPipe(
    (n: number) => Success(n),
    (n) => (n % 2 ? readsRegionCtx(n) : readsTenantCtx(n))
);
// @ts-expect-error either branch can run, so both contexts are needed
runEffect(twoReadsStep(2), { tenant: 't' });
runEffect(twoReadsStep(2), { tenant: 't', region: 'r' });
expectType<unknown>({} as EffectContext<SuccessState<number> | FailureState<'x'>>);
expectType<unknown>({} as EffectContext<never>);

interface AppCtx {
    db: string;
}

// Ask infers Ctx from callback parameter type
const askWithCtx = Ask((ctx: AppCtx) => Success(ctx.db));
expectType<AskState<string, never, AppCtx>>(askWithCtx);

// effectPipe propagates Ctx through steps
const ctxFlow = effectPipe((input: User) => Ask((ctx: AppCtx) => Success({ ...input, conn: ctx.db })));
expectType<Effect<{ email: string; password: string; conn: string }, never, AppCtx>>(
    ctxFlow({ email: 'a@b.com', password: 'secret123' })
);

// runEffect enforces context argument matches Ctx
const ctxResult = await runEffect(ctxFlow({ email: 'a@b.com', password: 'secret123' }), { db: 'conn' });
expectType<SuccessState<{ email: string; password: string; conn: string }> | FailureState<Error>>(ctxResult);

// wrong context shape should error
// @ts-expect-error context does not match Ctx
runEffect(ctxFlow({ email: 'a@b.com', password: 'secret123' }), { wrong: 'thing' });
// @ts-expect-error the flow reads AppCtx, so a context is required
runEffect(ctxFlow({ email: 'a@b.com', password: 'secret123' }));
// a flow that reads no context still needs none
runEffect(Success(1));
// flowName names a run beside its context, in runEffect's call configuration and recordEffect's options
runEffect(ctxFlow({ email: 'a@b.com', password: 'secret123' }), { db: 'conn' }, { flowName: 'signup' });
recordEffect(ctxFlow({ email: 'a@b.c', password: 'x' }), { context: { db: 'conn' }, flowName: 'signup' });
runEffect(Success(1), undefined, { flowName: 'nightly' });
recordEffect(Success(1), { flowName: 'nightly' });
// @ts-expect-error a typed context no longer takes flowName, which names the run in the call configuration
runEffect(ctxFlow({ email: 'a@b.com', password: 'secret123' }), { db: 'conn', flowName: 'signup' });
// @ts-expect-error nor does recordEffect's context
recordEffect(ctxFlow({ email: 'a@b.c', password: 'x' }), { context: { db: 'conn', flowName: 'signup' } });
// @ts-expect-error flowName is a string
runEffect(Success(1), undefined, { flowName: 1 });
// @ts-expect-error a run's name is not a hook, so configureEffect refuses it
configureEffect({ flowName: 'signup' });
// a flow that reads no context takes any, as before, including an undefined one passed on with a call configuration
runEffect(Success(1), { tenant: 'acme' });
runEffect(Success(1), undefined, {});

// The context is checked against what the flow reads, never inferred from: a variable typed with fewer fields once
// widened the flow's context to match, and Ask got undefined for the rest.
interface DbAndTenantCtx {
    db: string;
    tenant: string;
}
const readsDbAndTenant = effectPipe((id: string) => Ask((ctx: DbAndTenantCtx) => Success(ctx.db + ctx.tenant + id)));
const dbOnly: AppCtx = { db: 'conn' };
// @ts-expect-error the variable's type lacks the tenant the flow reads
runEffect(readsDbAndTenant('1'), dbOnly);
// @ts-expect-error recordEffect checks its context the same way
recordEffect(readsDbAndTenant('1'), { context: dbOnly });
// @ts-expect-error so does a replay from a trace
replayEffect(readsDbAndTenant('1'), [], { context: dbOnly });
// @ts-expect-error and timeTravel
timeTravel(readsDbAndTenant, { trace: [] }, { context: dbOnly });
// a variable with more than the flow reads still passes, as any object of a wider type does
const dbTenantAndRegion = { db: 'conn', tenant: 'acme', region: 'eu' };
runEffect(readsDbAndTenant('1'), dbTenantAndRegion);
recordEffect(readsDbAndTenant('1'), { context: dbTenantAndRegion });
// A Resolver holds no context, so a replay from one needs it passed, as runEffect does; a trace carries its own.
const answersNothing: Resolver = () => undefined;
// @ts-expect-error the flow reads a context, and a Resolver has none to give it
replayEffect(readsDbAndTenant('1'), answersNothing);
replayEffect(readsDbAndTenant('1'), answersNothing, { context: dbTenantAndRegion });
replayEffect(readsDbAndTenant('1'), { trace: [] });
// a flow that reads none still replays from a Resolver alone
replayEffect(Success(1), answersNothing);

// each step contributes its own context, so a step that reads none does not erase a later step's
const parseConnId = (raw: string): Effect<string, 'bad_id'> => (raw ? Success(raw) : Failure('bad_id'));
const findConn = (id: string): Effect<string, 'not_found', AppCtx> =>
    Ask<string, 'not_found', AppCtx>((ctx) => Success(ctx.db + id));
const validateThenLookup = effectPipe(parseConnId, findConn);
expectType<(start: string) => Effect<string, 'bad_id' | 'not_found', AppCtx>>(validateThenLookup);
// @ts-expect-error the lookup reads AppCtx, whichever step comes first
runEffect(validateThenLookup('p1'), { wrong: 'thing' });
// and a pipeline needs every context its steps read
interface TenantCtx {
    tenant: string;
}
const findTenant = (conn: string): Effect<string, never, TenantCtx> =>
    Ask<string, never, TenantCtx>((ctx) => Success(conn + ctx.tenant));
const needsBoth = effectPipe(findConn, findTenant);
expectType<(start: string) => Effect<string, 'not_found', AppCtx & TenantCtx>>(needsBoth);
// @ts-expect-error the tenant is missing
runEffect(needsBoth('p1'), { db: 'conn' });

// A Parallel needs every context its branches read, as a pipeline needs its steps'. The branches were once
// typed with one shared context that nothing inferred, so a Parallel read as needing none.
const readsDb = Ask((ctx: AppCtx) => Success(ctx.db));
const readsTenant = Ask((ctx: TenantCtx) => Success(ctx.tenant));
const dbBeside = Parallel([readsDb, Command(() => 1)]);
expectType<ParallelState<[string, number], [string, number], never, AppCtx>>(dbBeside);
// @ts-expect-error a branch reads AppCtx, so a context is required
runEffect(dbBeside);
// @ts-expect-error the branches read AppCtx and TenantCtx, and the tenant is missing
runEffect(Parallel([readsDb, readsTenant]), { db: 'conn' });
runEffect(Parallel([readsDb, readsTenant]), { db: 'conn', tenant: 't1' });
// @ts-expect-error settled branches read the context the same way
runEffect(Parallel([readsDb], { settled: true }));
// @ts-expect-error so do branches built with map
runEffect(Parallel(['a', 'b'].map(() => readsDb)));
// @ts-expect-error and a Parallel inside a pipeline
runEffect(effectPipe((id: string) => Parallel([readsDb, Command(() => id)]))('u1'));
// @ts-expect-error next's context counts too
runEffect(Parallel([Success(1)], ([n]) => Ask((ctx: AppCtx) => Success(ctx.db + n))));
// A branch written inside the array infers its own error and context, where the parameter's type once gave
// it any for both
const inlineBranches = Parallel([Ask((ctx: AppCtx) => Success(ctx.db)), Retry(Command(() => 1))]);
expectType<ParallelState<[string, number], [string, number], RetryExhaustedError, AppCtx>>(inlineBranches);

// --- configureEffect / EffectConfiguration ---

// accepts full configuration
configureEffect({
    onStep: async (op, _step) => op(),
    onRun: async (op, _run) => op(),
    onBeforeCommand: async (_cmd, _step) => {}
});

// accepts partial configuration
configureEffect({ onRun: async (op) => op() });
configureEffect({});

// rejects invalid shapes
// @ts-expect-error onStep must be a function
configureEffect({ onStep: 'not-a-function' });

// --- runEffect callConfig: `inherit` ---
runEffect(flow({ email: 'a@b.com', password: 'secret123' }), {}, { inherit: true });
runEffect(flow({ email: 'a@b.com', password: 'secret123' }), {}, { inherit: false });
// @ts-expect-error retry options are per-use, never per-call
runEffect(flow({ email: 'a@b.com', password: 'secret123' }), {}, { retry: { retries: 1 } });
// @ts-expect-error a boolean, not the old three-way string
runEffect(flow({ email: 'a@b.com', password: 'secret123' }), {}, { inherit: 'all' });
// @ts-expect-error `inherit` is a per-call option; the global wiring has nothing to inherit from
configureEffect({ inherit: true });

// hook types are correctly shaped
const myStep: StepRunner = async (op, step) => {
    expectType<string>(step.name);
    expectType<'Command' | 'Parallel'>(step.type);
    return op();
};
// A hook that declares the step's type a plain string still fits, as one written before it was narrowed does
const wideStep: StepRunner = async (op, step: { name: string; type: string }) => op();
// @ts-expect-error a hook written for the positional arguments, name first, no longer fits
const positionalStep: StepRunner = async (name: string, type: string, op: () => Promise<unknown>) => op();

const myRun: RunWrapper = async (op, run) => {
    expectType<RunInfo>(run);
    expectType<string>(run.flowName);
    expectType<unknown>(run.initialInput);
    expectType<any>(run.context);
    return op();
};

const myInterceptor: CommandInterceptor = async (cmd, _step) => {
    expectType<CommandState<unknown, unknown>>(cmd);
};

// the runtime always passes a path, so a hook reads it without a check
const pathStep: StepRunner = async (op, step) => {
    const path: string = step.path;
    return op();
};
// an interceptor reads whether the step is part of an undo from its step
const undoAware: CommandInterceptor = (cmd, step) => {
    const u: true | undefined = step.undo;
};
// a guard that throws to abort needs no async
const syncGuard: CommandInterceptor = (cmd, step) => {
    if (!step.context) throw new Error('no context');
};
// @ts-expect-error a wrapper has to pass path on, or its trace cannot replay a Parallel
const forgetsPath: StepRunner = async (op, { path, ...rest }) => myStep(op, rest);
// the runtime always passes what it knows of the step, so a hook reads it without a check
const infoStep: StepRunner = async (op, step) => {
    expectType<StepInfo>(step);
    expectType<string>(step.name);
    expectType<'Command' | 'Parallel'>(step.type);
    expectType<string>(step.path);
    expectType<readonly number[]>(step.attempts);
    expectType<readonly number[]>(step.branches);
    expectType<CommandMeta | undefined>(step.meta);
    // the context is any, as onRun and onBeforeCommand get it, since hooks are installed for every flow
    const requestId: string = step.context.requestId;
    return myStep(op, step);
};
// @ts-expect-error a wrapper has to pass step on, or the hook inside it reads its name off undefined
const forgetsStep: StepRunner = async (op, step) => myStep(op);
// @ts-expect-error a wrapper has to pass run on, or a recorder inside it stores no input
const forgetsRun: RunWrapper = async (op, run) => myRun(op);
// @ts-expect-error a wrapper has to pass the context on, or a recorder inside it stores none
const forgetsContext: RunWrapper = async (op, { context, ...rest }) => myRun(op, rest);

// EffectConfiguration is a usable type
const config: EffectConfiguration = { onStep: myStep, onRun: myRun, onBeforeCommand: myInterceptor };
expectType<EffectConfiguration>(config);

// replayEffect returns the flow's outcome beside the unreached entries for a trace, and no unreached for a Resolver
const traceLog: TraceLog = { trace: [{ command: 'cmdRead', path: '0', result: 1 }] };
const readRow = Command(() => 42);
const replayOptions: ReplayOptions = {
    onResolved: (step, outcome) => {
        expectType<string>(step.name);
        expectType<number>(step.index);
    }
};
expectType<Promise<Replay<number, never>>>(replayEffect(readRow, traceLog, replayOptions));
expectType<Promise<Replay<number, never>>>(replayEffect(readRow, traceLog.trace));
(async () => {
    const { result, unreached } = await replayEffect(readRow, traceLog);
    expectType<SuccessState<number> | FailureState<Error>>(result);
    expectType<TraceEntry[]>(unreached);
    const fromResolver = await replayEffect(readRow, () => ({ result: 42 }));
    expectType<SuccessState<number> | FailureState<Error>>(fromResolver.result);
    // @ts-expect-error a Resolver cannot know what was left unreached
    fromResolver.unreached;
})();
// A source typed as the union (a wrapper forwarding whatever it was handed) still type-checks, with unreached optional
declare const traceOrResolver: TraceLog | TraceEntry[] | Resolver;
(async () => {
    const forwarded = await replayEffect(readRow, traceOrResolver);
    expectType<SuccessState<number> | FailureState<Error>>(forwarded.result);
    expectType<TraceEntry[] | undefined>(forwarded.unreached);
})();
// A trace that recorded its outcome says whether the replay ended the same way, under the recorder's redact if given
(async () => {
    const { changed } = await replayEffect(readRow, traceLog, { redact: (value) => value });
    expectType<OutcomeChange | null | undefined>(changed);
    if (changed) expectType<string>(changed.path);
    expectType<RecordedOutcome | undefined>(traceLog.outcome);
})();
// @ts-expect-error strict was removed: paths make it unnecessary
replayEffect(readRow, traceLog, { strict: false });
// @ts-expect-error unreached is returned, not observed
replayEffect(readRow, traceLog, { onUnreached: () => {} });

// --- recorder / recordEffect / timeTravel ---

// recorder returns its hooks, the live entries, and a trace packager
const rec = recorder({ redact: (value, name, kind) => value, maxEntries: 100, stack: true });
expectType<StepRunner>(rec.hooks.onStep);
// @ts-expect-error the hooks are installed together, so the recorder holds them only under hooks
rec.onStep;
expectType<TraceEntry[]>(rec.entries);
expectType<TraceLog>(rec.toTrace());
// toTrace keeps the types of the input and context it is given
const packaged = rec.toTrace({ initialInput: 1, flowName: 'f', context: { tenant: 't' }, version: 'v' });
expectType<TraceLog<number, { tenant: string }>>(packaged);
const typedHead: TraceLog<{ id: string }> = rec.toTrace({ initialInput: { id: 'a' } });
expectAssignable<EffectConfiguration>({ onStep: rec.hooks.onStep });
// hooks installs every hook a recorder has, alone or beside a run's name
expectAssignable<EffectConfiguration>(rec.hooks);
expectAssignable<CallConfiguration>({ ...rec.hooks, flowName: 'f' });
expectAssignable<TraceMeta>({ version: 'abc' });
// toTrace records how a run ended when given it, and recordEffect does when asked
expectType<TraceLog>(rec.toTrace({ outcome: Success(1) }));
recordEffect(readRow, { recordOutcome: true });
// @ts-expect-error recordOutcome is true or false
recordEffect(readRow, { recordOutcome: 'yes' });

// an entry for a step that threw says so, and one without the flag, as older traces have, is still an entry
expectType<boolean | undefined>(rec.entries[0].threw);
expectAssignable<TraceEntry>({ command: 'cmdCharge', path: '0', threw: true, durationMs: 1 });
expectAssignable<TraceEntry>({ command: 'cmdCharge', path: '0', error: 'card_declined' });
// A trace imported as a JSON module has `threw: boolean`, since JSON imports widen `true`, and it has to replay:
// `threw: true` once refused every fixture with a failed step, which is how an incident becomes a regression test
declare const importedFixture: {
    initialInput: { email: string; password: string };
    trace: {
        command: string;
        path: string;
        threw: boolean;
        error: { name: string; message: string };
        durationMs: number;
    }[];
};
expectAssignable<TraceLog>(importedFixture);
replayEffect(typedFlow(importedFixture.initialInput), importedFixture);
// A value the recorder could not record is marked rather than stored, and declared as JSON imports widen it, as `threw` is
expectType<string | undefined>(rec.entries[0].unrecorded);
expectType<string | undefined>(rec.entries[0].startedAt);
expectType<unknown>(rec.entries[0].meta);
expectType<string | undefined>(rec.toTrace().startedAt);
expectType<{ initialInput?: string; context?: string; outcome?: string } | undefined>(rec.toTrace().unrecorded);
// A fixture imported as JSON widens its outcome's type to a string, and still replays
declare const fixtureWithOutcome: { trace: []; outcome: { type: string; value: { id: number } } };
expectAssignable<TraceLog>(fixtureWithOutcome);
declare const unrecordedFixture: {
    unrecorded: { context: string };
    trace: { command: string; path: string; unrecorded: string; durationMs: number }[];
};
expectAssignable<TraceLog>(unrecordedFixture);

// redact sees every kind of value a trace holds, and only those kinds
const redactor: RecorderOptions['redact'] = (value, name, kind) => {
    expectType<any>(value);
    expectType<string>(name);
    expectType<'result' | 'error' | 'meta' | 'initialInput' | 'context'>(kind);
    return value;
};
// @ts-expect-error 'argument' is not a kind a trace records
const narrowRedactor: RecorderOptions['redact'] = (value, name, kind: 'argument') => value;
// the README's redact spreads the value it is given
recorder({ redact: (value, name, kind) => (kind === 'initialInput' ? { ...value, password: '[redacted]' } : value) });

// recordEffect returns the typed outcome beside the trace, and types its context. A flow's type holds no input, so
// the trace's input is unknown, as it is in a trace read back from storage.
(async () => {
    const input: User = { email: 'a@b.c', password: 'x' };
    const recorded = await recordEffect(typedFlow(input), { version: 'v1' });
    expectType<SuccessState<SavedUser> | FailureState<ValidationError | DbError | Error>>(recorded.result);
    expectType<TraceLog<unknown, unknown>>(recorded.trace);
    const replayedFromMemory = await replayEffect(typedFlow(input), recorded.trace);
    expectType<SuccessState<SavedUser> | FailureState<ValidationError | DbError | Error>>(replayedFromMemory.result);
    const withCtx = await recordEffect(ctxFlow({ email: 'a@b.c', password: 'x' }), { context: { db: 'conn' } });
    expectType<SuccessState<{ email: string; password: string; conn: string }> | FailureState<Error>>(withCtx.result);
    expectType<AppCtx | undefined>(withCtx.trace.context);
    // A trace read back from storage is untyped until the caller says otherwise
    const stored: TraceLog = JSON.parse(JSON.stringify(recorded.trace));
    expectType<unknown>(stored.initialInput);
})();
// @ts-expect-error context does not match the flow's Ctx
recordEffect(ctxFlow({ email: 'a@b.c', password: 'x' }), { context: { db: 42 } });
// @ts-expect-error the flow reads AppCtx, so recording it needs a context
recordEffect(ctxFlow({ email: 'a@b.c', password: 'x' }));
// @ts-expect-error a flow function is called with its input first
recordEffect(typedFlow, { version: 'v1' });

// a Resolver answers with a wrapped outcome or undefined for an unrecorded step
const resolver: Resolver = (step) => {
    expectType<ReplayStep>(step);
    expectType<string>(step.name);
    expectType<'Command' | 'Parallel' | 'UndoStart'>(step.type);
    expectType<string>(step.path);
    expectType<readonly number[]>(step.branches);
    // an undo's start carries what a live run would decide, so a Resolver can answer with it
    if (step.type === 'UndoStart') return { result: step.live };
    expectType<'started' | 'refused' | undefined>(step.live);
    return step.index === 0 ? { result: 1 } : undefined;
};
expectAssignable<ReplayOutcome>({ error: new Error('x') });

// @ts-expect-error a bare value is not an outcome; the wrapper is what distinguishes undefined from unrecorded
const bareResolver: Resolver = () => 42;

// a replay's fault is a declared type, so a test reads its fields without casting through unknown
const replayed = await replayEffect(
    Command(() => 1),
    { trace: [] }
);
const fault = (replayed.result as FailureState<unknown>).error as ReplayFault;
expectType<'ReplayError' | 'TimeParadox'>(fault.name);
expectType<string | undefined>(fault.path);
expectAssignable<Error>(fault);
// A result's error includes Error, which a ReplayFault is, so it casts directly even when the flow's errors are objects.
declare const objectErrors: Effect<number, { type: 'zero' }>;
const replayedObjects = await replayEffect(objectErrors, { trace: [] });
if (replayedObjects.result.type === 'Failure') expectType<ReplayFault>(replayedObjects.result.error as ReplayFault);
// `name` tells the two apart, and each declares only the fields the runtime sets on it
if (fault.name === 'TimeParadox') {
    expectType<unknown>(fault.expected);
    expectType<number | undefined>(fault.branch);
    // @ts-expect-error a TimeParadox names the steps in expected and actual, and has no command
    void fault.command;
} else {
    expectType<string | undefined>(fault.command);
    expectType<'initialInput' | 'context' | undefined>(fault.field);
    // @ts-expect-error a ReplayError compares nothing, so it has no expected
    void fault.expected;
}

// a Parallel's step records its decision, and a Resolver can supply one from another storage format
expectAssignable<ParallelDecision>({ cancelled: false });
expectAssignable<ParallelDecision>({ cancelled: true, branch: 0 });
expectAssignable<ParallelDecision>({ cancelled: true, branch: null });
expectAssignable<ParallelDecision>({ cancelled: false, branches: 2, settled: true });
// @ts-expect-error a cancelled decision names the branch that cancelled it, or null for an enclosing Parallel
const unnamedBranch: ParallelDecision = { cancelled: true };
const decisionResolver: Resolver = (step) =>
    step.type === 'Parallel' ? { result: { cancelled: true, branch: 0 } } : undefined;
// op takes an argument only when a replay passes it the recorded decision
const passesDecision: StepRunner = async (op, step) => (step.type === 'Parallel' ? op({ cancelled: false }) : op());

// timeTravel returns what replayEffect returns for a trace, and takes the trace's own type
expectType<Promise<Replay<SavedUser, ValidationError | DbError>>>(
    timeTravel(typedFlow, traceLog, { log: () => {}, version: 'v1' })
);
// timeTravel's options are a named type, as replayEffect's are, and check the context against the flow's
const narration: TimeTravelOptions<AppCtx> = { log: () => {}, context: { db: 'conn' }, version: 'v1' };
timeTravel(ctxFlow, traceLog, narration);
// @ts-expect-error the context has to be what the flow reads
const misnarrated: TimeTravelOptions<AppCtx> = { context: { db: 42 } };
// @ts-expect-error a bare entries array is replayEffect's shape, not timeTravel's
timeTravel(typedFlow, traceLog.trace);

// --- an option or hook set to undefined keeps its default ---

// tsd runs with exactOptionalPropertyTypes (package.json), which refuses a value typed `T | undefined`, as one read
// from configuration is, where the declaration says only `T`. The runtime treats undefined as left out everywhere.
declare const fromConfig: { count?: number; flag?: boolean; name?: string; hook?: StepRunner };
const configured = Command(() => 1);
Retry(configured, { retries: fromConfig.count, delay: fromConfig.count, backoff: fromConfig.count });
// a delay function gets what the last attempt threw, unknown as any thrown value is, and the attempt about to run
Retry(configured, {
    delay: (error, attempt) => {
        expectType<unknown>(error);
        expectType<number>(attempt);
        return attempt * 100;
    }
});
// @ts-expect-error a delay function returns the wait in milliseconds
Retry(configured, { delay: () => '1s' });
// retryIf gets what the last attempt threw, unknown as any thrown value is, and the attempt about to run
Retry(configured, {
    retryIf: (error, attempt) => {
        expectType<unknown>(error);
        expectType<number>(attempt);
        return attempt < 3;
    }
});
// an absent config key arrives as undefined, and keeps meaning every error is tried again
Retry(configured, { retryIf: undefined });
// @ts-expect-error retryIf returns whether to try again, not the errors to retry
Retry(configured, { retryIf: () => [503] });
expectType<ParallelState<[number], [number], never>>(
    Parallel([Success(42)], { limit: fromConfig.count, settled: undefined })
);
expectType<ParallelState<[number], number, never>>(
    Parallel([Success(42)], ([n]) => Success(n), { limit: fromConfig.count, settled: undefined })
);
// @ts-expect-error a settled flag that may be true still matches no overload
Parallel([Success(42)], { settled: fromConfig.flag });
configureEffect({ onStep: fromConfig.hook, onRun: undefined, onBeforeCommand: undefined, onUndoFailed: undefined });
runEffect(configured, undefined, { onStep: fromConfig.hook, inherit: fromConfig.flag, flowName: fromConfig.name });
const configuredRecorder = recorder({ redact: undefined, maxEntries: fromConfig.count, stack: fromConfig.flag });
configuredRecorder.toTrace({ flowName: fromConfig.name, version: fromConfig.name });
recordEffect(Success(1), {
    context: undefined,
    flowName: fromConfig.name,
    version: fromConfig.name,
    stack: fromConfig.flag
});
replayEffect(configured, traceLog, {
    context: undefined,
    fastRetry: fromConfig.flag,
    hooks: fromConfig.flag,
    onMissing: undefined,
    onResolved: undefined
});
timeTravel(typedFlow, traceLog, { log: undefined, context: undefined, version: fromConfig.name });

// --- step ---

expectType<Step<CommandState<number, number, never, unknown>>>(step(Command(() => 1)));
// @ts-expect-error step takes an Effect, not a Promise
step(Promise.resolve(1));

// --- effectGen ---

type GenUser = { id: number; email: string };
declare const findGenUser: (email: string) => Effect<GenUser | null, 'DB_DOWN', unknown>;
declare const saveGenUser: (input: { email: string }) => Effect<GenUser, 'SAVE_FAILED', unknown>;
declare const readTenant: Effect<string, never, { tenant: string }>;
declare const readRequest: Effect<string, never, { requestId: string }>;

// Each yield* is typed by its own step, the error union collects every step's and every returned Failure's, and the
// context intersects what each step reads.
const registerGen = effectGen(function* (input: { email: string }) {
    const found = yield* step(findGenUser(input.email));
    expectType<GenUser | null>(found);
    if (found) return Failure('EMAIL_TAKEN');
    const tenant = yield* step(readTenant);
    const requestId = yield* step(readRequest);
    const user = yield* step(saveGenUser(input));
    return { user, tenant, requestId };
});
expectType<
    Effect<
        { user: GenUser; tenant: string; requestId: string },
        'DB_DOWN' | 'SAVE_FAILED' | 'EMAIL_TAKEN',
        { tenant: string } & { requestId: string }
    >
>(registerGen({ email: 'a@b.c' }));

// A flow that reads no context needs none, and a step that reads none does not erase another's requirement.
const noContext = effectGen(function* () {
    return yield* step(Success(1));
});
expectType<Effect<number, never, unknown>>(noContext(undefined));
const oneContext = effectGen(function* () {
    yield* step(Success(1));
    return yield* step(readTenant);
});
expectType<Effect<string, never, { tenant: string }>>(oneContext(undefined));

// Returning an Effect runs it, and its value and error are the flow's.
const returnsEffect = effectGen(function* (email: string) {
    return findGenUser(email);
});
expectType<Effect<GenUser | null, 'DB_DOWN', unknown>>(returnsEffect('a@b.c'));

// Retry, Parallel, Ask() and a nested effectGen flow all type through step; Retry adds its exhaustion to the errors.
const composed = effectGen(function* (email: string) {
    const retried = yield* step(Retry(findGenUser(email)));
    expectType<GenUser | null>(retried);
    const [a, b] = yield* step(Parallel([findGenUser(email), Success(2)]));
    expectType<GenUser | null>(a);
    expectType<number>(b);
    const ctx = yield* step(Ask<{ tenant: string }>());
    expectType<{ tenant: string }>(ctx);
    const nested = yield* step(registerGen({ email }));
    expectType<{ user: GenUser; tenant: string; requestId: string }>(nested);
    return nested.user.id;
});
expectType<
    Effect<
        number,
        'DB_DOWN' | 'SAVE_FAILED' | 'EMAIL_TAKEN' | RetryExhaustedError,
        { tenant: string } & { requestId: string }
    >
>(composed('a@b.c'));

// An effectGen flow is a step function, so it composes in effectPipe.
effectPipe((email: string) => Success(email), returnsEffect);

effectGen(function* () {
    // @ts-expect-error yield* needs a step: a plain Effect is not iterable
    yield* findGenUser('a');
});
// @ts-expect-error a plain yield of an Effect is not a step
effectGen(function* () {
    yield findGenUser('a');
});
effectGen(function* () {
    // @ts-expect-error a step used as a value has no properties
    return step(findGenUser('a')).id;
});
// @ts-expect-error an async generator is not a flow body
effectGen(async function* () {
    yield* step(findGenUser('a'));
});

// A body that returns an untyped value, such as a parsed row, keeps the errors of its steps; the returned value is any.
declare const untypedRow: any;
const returnsAny = effectGen(function* (email: string) {
    yield* step(findGenUser(email));
    return untypedRow;
});
expectType<Effect<any, 'DB_DOWN', unknown>>(returnsAny('a@b.c'));

// Returning a step or a Promise compiles, since a type check that refuses them also refuses generic helpers; the
// runtime refuses both with an EffectTypeError.

// The helpers behind effectGen's types are internal, as is CheckedContext.
// @ts-expect-error GenValue is not exported
import type { GenValue } from '../index.js';
// @ts-expect-error CheckedContext is not exported
import type { CheckedContext } from '../index.js';
import { answers } from '../testing.js';

// Two steps whose types differ only in how much context they read: TypeScript merges such members of a generator's
// yield type, and the flow must still require the wider context.
const readTenantOnly = Ask((c: { tenant: string }) => Success(c.tenant));
const readTenantAndRequest = Ask((c: { tenant: string; requestId: string }) => Success(c.requestId));
const bothContexts = effectGen(function* () {
    const tenant = yield* step(readTenantOnly);
    const requestId = yield* step(readTenantAndRequest);
    return tenant + requestId;
});
runEffect(bothContexts(undefined), { tenant: 'acme', requestId: 'r1' });
// @ts-expect-error the second step reads requestId
runEffect(bothContexts(undefined), { tenant: 'acme' });

// A context that is itself a union stays a union, rather than becoming the intersection of its members.
type ModeEnv = { mode: 'test' } | { mode: 'prod'; apiKey: string };
declare const modeEnv: ModeEnv;
const readMode = effectGen(function* () {
    return (yield* step(Ask<ModeEnv>())).mode;
});
expectType<Effect<'test' | 'prod', never, ModeEnv>>(readMode(undefined));
runEffect(readMode(undefined), modeEnv);

// Generic helpers that wrap a step or return a value of a type parameter compile, and type once instantiated.
const timedStep = <T, E, C>(effect: Effect<T, E, C>) =>
    effectGen(function* () {
        return yield* step(effect);
    });
expectType<Effect<GenUser | null, 'DB_DOWN', unknown>>(timedStep(findGenUser('a@b.c'))(undefined));
const auditThen = <T>(value: T) =>
    effectGen(function* () {
        yield* step(Command(() => Promise.resolve('logged')));
        return value;
    });
expectType<Effect<number, never, unknown>>(auditThen(42)(undefined));

// --- Undo ---

const holdSeatCmd = Command(
    () => Promise.resolve('seat'),
    (seat) => (seat === 'seat' ? Success(seat) : Failure('gone' as const))
);
const releaseSeatCmd = Command(() => Promise.resolve(1));
const undoNode = Undo(holdSeatCmd, (v, f) => {
    expectType<string | undefined>(v);
    expectType<FailureState<'gone' | Error> | undefined>(f);
    return releaseSeatCmd;
});
expectAssignable<Effect<string, 'gone', {}>>(undoNode);
expectType<string>(null as unknown as EffectValue<typeof undoNode>);
// The undo's own return type is kept, so a walk calls it with no cast.
expectType<typeof releaseSeatCmd>(undoNode.undo(undefined, undefined));
// EffectError reads an Undo as the step it wraps: an undo's own failure never reaches the result.
expectType<'gone'>(null as unknown as EffectError<typeof undoNode>);
// EffectContext reads an Undo as its step's context and the undo's, as Retry adds onExhausted's.
const releaseInDb = Ask((ctx: { db: string }) => releaseSeatCmd);
const undoReadingDb = Undo(
    Ask((ctx: { tenant: string }) => holdSeatCmd),
    () => releaseInDb
);
expectType<{ tenant: string } & { db: string }>(null as unknown as EffectContext<typeof undoReadingDb>);
runEffect(undoReadingDb, { tenant: 't', db: 'conn' });
// @ts-expect-error the undo reads a db, so the run's context needs one
runEffect(Undo(holdSeatCmd, () => releaseInDb));

// Final builds the node Undo(effect, () => Success(null)) builds, and reads as the unit it wraps.
const finalNode = Final(holdSeatCmd);
expectType<typeof finalNode>(Undo(holdSeatCmd, () => Success(null)));
expectType<string>(null as unknown as EffectValue<typeof finalNode>);
expectType<'gone'>(null as unknown as EffectError<typeof finalNode>);
const finalReadingTenant = Final(Ask((ctx: { tenant: string }) => holdSeatCmd));
runEffect(finalReadingTenant, { tenant: 't' });
// @ts-expect-error the unit reads a tenant, so the run's context needs one
runEffect(finalReadingTenant);
// @ts-expect-error Final takes only the unit; an undo goes to Undo
Final(holdSeatCmd, () => releaseSeatCmd);

// onBeforeCommand is called with the step, so a kill switch reads step.undo without a check.
const killSwitch: CommandInterceptor = (command, step) => {
    if (command.meta?.payment && !step.undo) throw new Error('payments are off');
};
const releaseStep = { name: 'cmdRelease', type: 'Command', path: '0' } as const;
killSwitch(releaseSeatCmd, {
    ...releaseStep,
    attempts: [],
    branches: [],
    meta: undefined,
    context: { tenant: 't' },
    flowName: ''
});
// @ts-expect-error a test that builds the step itself names it and gives its type and path, as the runtime does
killSwitch(releaseSeatCmd, { attempts: [], branches: [], meta: undefined, context: {}, flowName: '' });
// @ts-expect-error code that calls a hook itself passes step on, or a veto would stop every undo
killSwitch(releaseSeatCmd);

// onUndoFailed is typed from its failure, and undefined is accepted under exactOptionalPropertyTypes.
configureEffect({
    onUndoFailed: (f) => {
        const n: string = f.name;
    }
});
runEffect(Success(1), undefined, {
    onUndoFailed: async (f) => {
        const n: string = f.name;
        const p: string = f.path;
    }
});
configureEffect({ onUndoFailed: undefined });

// A failed undo is kept in the trace as data
expectType<string | undefined>(rec.toTrace().undoFailed?.[0]?.name);
expectType<UndoFailureListener>(rec.hooks.onUndoFailed);

// onUndoStart hears each decision as a path and whether the undo started, and undefined is accepted under
// exactOptionalPropertyTypes.
configureEffect({
    onUndoStart: (start) => {
        expectType<UndoStart>(start);
        expectType<string>(start.path);
        expectType<boolean>(start.started);
    }
});
runEffect(Success(1), undefined, { onUndoStart: (start, context) => void [start.path, context] });
configureEffect({ onUndoStart: undefined });
runEffect(Success(1), undefined, { onUndoStart: undefined });
expectAssignable<UndoStartListener>((start: UndoStart) => void start.started);
// @ts-expect-error a decision's path is a string, not the undo's step number
const numberedStart: UndoStart = { path: 0, started: true };

// names() gives the names asked() lists, as strings
expectType<string[]>(answers({ a: { result: 1 } }).names());

// The flight recorder hands its sink why it kept each trace, and a sink written for one argument still fits.
import { enableRecording } from '../flight-recorder.js';
import type {
    KeptRun,
    RecordedRun,
    RecordingOptions,
    ReportedRun,
    UndoFailure as RecordedFailure
} from '../flight-recorder.js';
enableRecording({
    sink: (trace, kept) => {
        expectType<KeptRun>(kept);
        expectType<'undoFailed' | 'threw' | 'failed' | 'succeeded'>(kept.kind);
        expectType<boolean>(kept.baseline);
        expectType<string | undefined>(trace.flowName);
    },
    sample: { baseline: 10, flows: { report: { baseline: Infinity }, search: { baseline: false } } }
});
expectAssignable<RecordingOptions>({ sink: (trace: TraceLog) => void trace });
// keep gets the outcome and the run, whose kind is the one sample counts
enableRecording({
    keep: (result, run) => {
        expectType<RecordedRun>(run);
        expectType<'undoFailed' | 'threw' | 'failed' | 'succeeded'>(run.kind);
        expectType<string>(run.flowName);
        expectType<TraceEntry[]>(run.entries);
        return result.type === 'Failure' || run.kind !== 'succeeded';
    }
});
// @ts-expect-error keep takes the outcome and the run, so a third parameter has nothing to receive
enableRecording({ keep: (result, entries, flowName: string) => true });
// a report says which run it is about, by name and context
enableRecording({
    onUndoFailed: (failures, run) => {
        expectType<RecordedFailure[]>(failures);
        expectType<ReportedRun>(run);
        expectType<string>(run.flowName);
        expectType<any>(run.context);
    },
    onSinkError: (error, run) => expectType<ReportedRun>(run)
});
// @ts-expect-error a report's second argument is the run, no longer its name
enableRecording({ onUndoFailed: (failures, flowName: string) => {} });
// @ts-expect-error a report's second argument is the run, no longer its name
enableRecording({ onSinkError: (error, flowName: string) => {} });
// a settled Parallel's decision lists the branches that collected a Failure
const settledDecision: ParallelDecision = { cancelled: false, branches: 3, settled: true, failed: [0, 2] };
expectType<readonly number[] | undefined>(settledDecision.cancelled === false ? settledDecision.failed : undefined);
// @ts-expect-error: a baseline is minutes, Infinity or false, never true
enableRecording({ sample: { baseline: true } });
// journal gets one event at a time, told apart by `event`, and unfinishedRuns takes its lines or the events
import { unfinishedRuns } from '../flight-recorder.js';
import type { JournalEvent, UnfinishedRun } from '../flight-recorder.js';
enableRecording({
    journal: (event) => {
        expectType<JournalEvent>(event);
        expectType<string>(event.run);
        if (event.event === 'entry') expectType<TraceEntry>(event.entry);
        if (event.event === 'start') expectType<string>(event.command);
        if (event.event === 'start') expectType<unknown>(event.meta);
    }
});
enableRecording({ journal: undefined });
expectType<UnfinishedRun[]>(unfinishedRuns(['{}']));
expectType<TraceLog>(unfinishedRuns([] as JournalEvent[])[0].trace);
expectType<unknown>(unfinishedRuns([])[0].inFlight[0].meta);
// @ts-expect-error a journal is a function, not a file's path
enableRecording({ journal: './journal.log' });

// observer's listeners are typed from what they watch, and `threw` tells a result from an error
import { observer } from '../index.js';
import type { WatchedEnd } from '../index.js';
expectType<EffectConfiguration>(
    observer({
        onStepStart: async (step) => {
            expectType<StepInfo>(step);
            expectType<string>(step.flowName);
        },
        onStepEnd: (step, { threw, result, error, durationMs }) => {
            expectType<StepInfo>(step);
            expectType<number>(durationMs);
            expectType<unknown>(threw ? error : result);
        },
        onRunEnd: async (run, end) => {
            expectType<RunInfo>(run);
            if (!end.threw) expectType<SuccessState<unknown> | FailureState<unknown>>(end.result);
        },
        onUndoFailed: undefined,
        onError: (error, source) => {
            expectType<unknown>(error);
            expectType<'onStepStart' | 'onStepEnd' | 'onRunEnd' | 'onUndoFailed'>(source.listener);
        }
    })
);
expectAssignable<WatchedEnd>({ threw: false, result: 1, durationMs: 2 });
// @ts-expect-error onError is required, since nothing else says a listener threw
observer({ onStepEnd: () => {} });
