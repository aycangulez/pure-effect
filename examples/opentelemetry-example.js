// @ts-check

import { trace, context, createContextKey, SpanStatusCode } from '@opentelemetry/api';
import { configureEffect } from 'pure-effect';

/** @import { Span, Tracer } from "@opentelemetry/api" */
/** @import { EffectConfiguration, ParallelDecision, RunWrapper, StepRunner, UndoFailureListener } from "pure-effect" */

/**
 * Reference wiring for OpenTelemetry spans
 *
 * `onRun` opens one span per `runEffect` call and `onStep` opens a child span per Command,
 * which is the whole integration: the hooks already sit exactly where spans want to start
 * and end.
 *
 * Importing this file does nothing on its own. Call `startTelemetrySdk()` to stand up an
 * exporter, and `enableTelemetry()` to install the hooks, or `telemetryHooks()` to get them
 * as a configuration you can merge with others.
 *
 * No Command input or output is put on a span, deliberately. Spans carry names, timings, and
 * status; values belong in a trace, where `recorder`'s `redact` strips them before they leave the
 * process and what remains can be replayed. Copying values onto spans would duplicate them into
 * the one place they cannot be redacted after the fact, and an initial input routinely holds a
 * password, a token, or a card number.
 *
 * A span has to wrap `op`: `startActiveSpan` is what makes each Command span a child of the run's
 * span. Anything these hooks throw reaches the flow. A throw after `op` succeeded rejects the run
 * without running the Command again, one before `op` is called counts as the Command failing, and
 * one from `onRun` rejects the run. An integration that only watches, such as metrics or logging,
 * should build its hooks with `observer`, so it cannot change a run's outcome.
 */

/**
 * @typedef {Object} TelemetryOptions
 * @property {string | undefined} [tracerName] - Defaults to `'pure-effect'`.
 * @property {Tracer | undefined} [tracer] - Supply a tracer directly instead of resolving one by name. Useful in tests.
 */

/**
 * A span status message, without putting a Command's data on the span.
 *
 * Only a string error or an Error's message is used. A structured error object can hold the very
 * values this file keeps off spans, and `String(someObject)` would say nothing useful anyway.
 *
 * @param {any} error
 * @returns {string | undefined}
 */
const statusMessage = (error) =>
    error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;

/**
 * Builds the tracing hooks without installing them.
 *
 * Returning a configuration leaves the caller in charge of where tracing sits relative to recording:
 * passed to one `configureEffect` call together, or installed as separate layers, the two merge the
 * same way, and the caller holds the function that removes each.
 *
 * @param {TelemetryOptions} [options]
 * @returns {EffectConfiguration}
 */
export function telemetryHooks(options = {}) {
    const { tracerName = 'pure-effect', tracer = trace.getTracer(tracerName) } = options;

    /** Holds the run's root span in OpenTelemetry's context, for a listener that has no span of its own to mark. */
    const runSpanKey = createContextKey('pure-effect run span');

    /**
     * The root span is named after the flow, so traces are distinguishable in a UI. Every span
     * ends in a `finally`, so a thrown Command cannot leak one.
     * @type {RunWrapper}
     */
    const onRun = (op, { flowName }) =>
        tracer.startActiveSpan(flowName || 'Effect Pipeline', async (rootSpan) => {
            rootSpan.setAttribute('effect.flow', flowName || '');
            try {
                const result = await context.with(context.active().setValue(runSpanKey, rootSpan), op);
                if (result.type === 'Failure') {
                    // Left out rather than set to undefined, which a project with exactOptionalPropertyTypes refuses.
                    const message = statusMessage(result.error);
                    rootSpan.setStatus(
                        message === undefined ? { code: SpanStatusCode.ERROR } : { code: SpanStatusCode.ERROR, message }
                    );
                } else {
                    rootSpan.setStatus({ code: SpanStatusCode.OK });
                }
                return result;
            } catch (/** @type any */ err) {
                rootSpan.recordException(err);
                rootSpan.setStatus({ code: SpanStatusCode.ERROR, message: err?.message });
                throw err;
            } finally {
                rootSpan.end();
            }
        });

    /**
     * `op` has to be awaited and its result returned. Returning a value without calling `op` is how
     * replay suppresses I/O, so a hook that forgot to call it would silently stop every Command.
     * A Parallel's `op` returns its decision rather than throwing, even when a branch's own code threw,
     * so a cancelled one is marked from the decision.
     *
     * `effect.path` is the step's position in the flow, such as `3p2/0r1/0`, so a span tells one `Retry`
     * attempt or `Parallel` branch from another, and matches the trace entry at the same path. A path
     * comes from the flow's shape, never from its data.
     * @type {StepRunner}
     */
    const onStep = (op, { name, type, path }) =>
        tracer.startActiveSpan(name, async (span) => {
            span.setAttribute('effect.type', type);
            span.setAttribute('effect.path', path);
            try {
                const result = await op();
                const decision = type === 'Parallel' ? /** @type {ParallelDecision} */ (result) : undefined;
                if (decision?.cancelled) {
                    const by = decision.branch === null ? 'an enclosing Parallel' : `branch ${decision.branch}`;
                    span.setStatus({ code: SpanStatusCode.ERROR, message: `Cancelled by ${by}` });
                } else span.setStatus({ code: SpanStatusCode.OK });
                return result;
            } catch (/** @type any */ err) {
                span.recordException(err);
                span.setStatus({ code: SpanStatusCode.ERROR, message: err?.message });
                throw err;
            } finally {
                span.end();
            }
        });

    /**
     * An undo that fails leaves the run's own result alone, so the root span is marked, with no value on it.
     * @type {UndoFailureListener}
     */
    const onUndoFailed = () => {
        const span = /** @type {Span | undefined} */ (context.active().getValue(runSpanKey));
        span?.setAttribute('pure_effect.undo_failed', true);
    };

    return { onRun, onStep, onUndoFailed };
}

/**
 * Installs tracing as its own layer on top of whatever is configured, and returns the function that
 * removes it again. Call it once per process: layers stack, so a second call opens a second span per
 * run and per Command. A setup path that can run again (a reloading dev server, a per-suite
 * bootstrap) should hold the remover and call it before installing a fresh layer.
 *
 * @param {TelemetryOptions} [options]
 */
export function enableTelemetry(options) {
    return configureEffect(telemetryHooks(options));
}

/**
 * Starts a Node SDK exporting over OTLP, and returns it so a caller can shut it down.
 *
 * Kept out of module scope on purpose: importing a reference file should not open exporters, spawn
 * background work, or register process handlers. The SDK is imported dynamically so the hooks above
 * stay usable wherever `@opentelemetry/api` runs, without pulling the Node SDK in behind them.
 *
 * @param {Object} [options]
 * @param {string | undefined} [options.serviceName]
 * @param {string | undefined} [options.url] - OTLP HTTP endpoint.
 * @param {boolean | undefined} [options.handleSigterm] - Flush and exit on SIGTERM. Off by default, since
 *          installing a process handler is the application's decision, not a library's.
 * @returns {Promise<{ shutdown(): Promise<void> }>} The SDK, typed by what a caller uses, so a project that never
 *          starts it needs no SDK types.
 */
export async function startTelemetrySdk(options = {}) {
    const { serviceName = 'pure-effect', url = 'http://localhost:4318/v1/traces', handleSigterm = false } = options;
    const [{ NodeSDK }, { OTLPTraceExporter }, { SimpleSpanProcessor }] = await Promise.all([
        import('@opentelemetry/sdk-node'),
        import('@opentelemetry/exporter-trace-otlp-proto'),
        import('@opentelemetry/sdk-trace-base')
    ]);

    const traceExporter = new OTLPTraceExporter({ url });
    // `spanProcessors` replaced the deprecated singular `spanProcessor`, and passing an exporter
    // alongside a processor that already wraps it was redundant.
    const sdk = new NodeSDK({
        serviceName,
        spanProcessors: [new SimpleSpanProcessor(traceExporter)],
        instrumentations: []
    });

    sdk.start();

    if (handleSigterm) {
        process.on('SIGTERM', () => {
            sdk.shutdown()
                .then(() => console.log('Tracing terminated'))
                .catch((error) => console.log('Error terminating tracing', error))
                .finally(() => process.exit(0));
        });
    }

    return sdk;
}
