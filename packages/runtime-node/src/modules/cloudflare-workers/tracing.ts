// The user tracing API behind `ctx.tracing` and `cloudflare:workers`. Its spans are
// OpenTelemetry spans from the process's global tracer provider, which is how Rivet traces
// application code, so a span opened inside a Durable Object nests under RivetKit's span for
// the request or RPC call. Orange registers a provider when an OTLP endpoint is set (see
// internal/opentelemetry.ts).
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/docs/general/content/tracing.mdx#L65-L92
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/rivetkit-typescript/packages/rivetkit/src/common/otel-context.ts#L63-L79
// Without a provider every request is untraced, and workerd hands out no-op spans: callbacks
// still run and return their result, and attributes, exceptions, names, statuses, and links
// are dropped.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tracing.c%2B%2B#L176-L198
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tracing.c%2B%2B#L320-L359
import { AsyncLocalStorage } from "node:async_hooks";
import { isPromise } from "node:util/types";

import {
	type Attributes,
	context as otelContext,
	isSpanContextValid,
	type Link,
	type Span as OtelSpan,
	type SpanContext,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";

import { currentExecutionContext, type ExecutionContext } from "../../context.js";
import { markAsRuntimeClass } from "../../globals/runtime-class.js";

// OpenTelemetry's attribute values: a primitive, or an array of one primitive type.
type SpanAttributeValue =
	| boolean
	| number
	| string
	| (boolean | null | undefined)[]
	| (number | null | undefined)[]
	| (string | null | undefined)[];

export interface TracingSpanContext {
	traceId: string;
	spanId: string;
	traceFlags: number;
}

export interface TracingSpanLink {
	context: TracingSpanContext;
	attributes?: Record<string, SpanAttributeValue | undefined>;
	droppedAttributesCount?: number;
}

export interface TracingSpanStatus {
	code: "unset" | "ok" | "error";
	message?: string;
}

const spanToken = Symbol("OpenOrangeSpan");
const tracer = trace.getTracer("open-orange");
// The OpenTelemetry span behind each Span. The event's own span has none.
const otelSpans = new WeakMap<Span, OtelSpan>();

function recording(span: Span): OtelSpan | undefined {
	const otelSpan = otelSpans.get(span);
	return otelSpan?.isRecording() === true ? otelSpan : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

// A link needs a valid trace ID, span ID, and flags. Its attributes keep only primitive values.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tracing.c%2B%2B#L206-L278
function spanLink(link: unknown): Link | undefined {
	if (!isRecord(link) || !isRecord(link.context)) return undefined;
	const { spanId, traceFlags, traceId } = link.context;
	if (typeof traceId !== "string" || typeof spanId !== "string") return undefined;
	if (typeof traceFlags !== "number" || !Number.isInteger(traceFlags) || traceFlags < 0 || traceFlags > 255) {
		return undefined;
	}
	const context: SpanContext = { spanId, traceFlags, traceId };
	if (!isSpanContextValid(context)) return undefined;
	const attributes: Attributes = {};
	if (isRecord(link.attributes)) {
		for (const [key, value] of Object.entries(link.attributes)) {
			if (key !== "" && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) {
				attributes[key] = value;
			}
		}
	}
	return { attributes, context };
}

export class Span {
	constructor(token?: symbol, otelSpan?: OtelSpan) {
		// Workerd gives Span no JavaScript constructor.
		if (token !== spanToken) throw new TypeError("Illegal constructor");
		if (otelSpan !== undefined) otelSpans.set(this, otelSpan);
	}

	// A span is traced from its start until it ends.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tracing.h#L152-L156
	get isTraced(): boolean {
		return recording(this) !== undefined;
	}

	// An undefined value leaves the attribute unset.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tracing.h#L161-L169
	setAttribute(key: string, value?: SpanAttributeValue): this {
		if (value !== undefined && value !== null) recording(this)?.setAttribute(String(key), value);
		return this;
	}

	setAttributes(
		attributes: Record<string, SpanAttributeValue | undefined>,
	): this {
		if (recording(this) === undefined || !isRecord(attributes)) return this;
		for (const [key, value] of Object.entries(attributes)) this.setAttribute(key, value);
		return this;
	}

	// An untraced span has the null trace and span IDs. A span keeps its IDs after it ends.
	// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/tracing.c%2B%2B#L54-L74
	spanContext(): TracingSpanContext {
		const context = otelSpans.get(this)?.spanContext();
		if (context === undefined || !isSpanContextValid(context)) {
			return { traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 0 };
		}
		return { traceId: context.traceId, spanId: context.spanId, traceFlags: context.traceFlags };
	}

	// Workerd takes a message string, or an object with a code, name, or message. Orange records
	// only the exception's type: a message or stack can hold user data, and every trace leaves
	// the process.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tracing.c%2B%2B#L693-L744
	recordException(exception: unknown): void {
		const otelSpan = recording(this);
		if (otelSpan === undefined) return;
		if (typeof exception === "string") {
			otelSpan.addEvent("exception");
			return;
		}
		if (!isRecord(exception)) return;
		const { code, message, name } = exception;
		if (code === undefined && name === undefined && message === undefined) return;
		otelSpan.addEvent(
			"exception",
			typeof name === "string" && name !== "" ? { "exception.type": name } : {},
		);
	}

	updateName(name: string): this {
		recording(this)?.updateName(String(name));
		return this;
	}

	// Workerd checks the status code even when the span is not traced, and keeps a message only
	// for an error.
	// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tracing.c%2B%2B#L807-L838
	setStatus(status: TracingSpanStatus): this {
		const code: unknown = status?.code;
		if (code !== "unset" && code !== "ok" && code !== "error") {
			throw new TypeError("Span status code must be 'unset', 'ok', or 'error'.");
		}
		const otelSpan = recording(this);
		if (otelSpan === undefined) return this;
		if (code !== "error") {
			otelSpan.setStatus({ code: code === "ok" ? SpanStatusCode.OK : SpanStatusCode.UNSET });
			return this;
		}
		const message: unknown = status.message;
		otelSpan.setStatus({
			code: SpanStatusCode.ERROR,
			...(message === undefined ? {} : { message: String(message) }),
		});
		return this;
	}

	// An untraced span drops links before it reads them.
	// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/tracing.c%2B%2B#L599-L625
	addLink(link: TracingSpanLink): this {
		const otelSpan = recording(this);
		if (otelSpan === undefined) return this;
		const value = spanLink(link);
		if (value !== undefined) otelSpan.addLink(value);
		return this;
	}

	addLinks(links: readonly TracingSpanLink[]): this {
		if (recording(this) === undefined || !Array.isArray(links)) return this;
		for (const link of links) {
			if (!this.isTraced) break;
			this.addLink(link);
		}
		return this;
	}

	end(): void {
		recording(this)?.end();
	}
}

// The span that enterSpan(), startActiveSpan(), or withActiveSpan() made active for the code
// they run, and the span of each event that has no such span.
const activeSpan = new AsyncLocalStorage<Span>();
const invocationSpans = new WeakMap<ExecutionContext, Span>();

// A child of the active OpenTelemetry span, or the root of a new trace.
function startSpan(name: unknown): Span {
	return new Span(spanToken, tracer.startSpan(String(name)));
}

// Runs callback with `span` active. A span with no OpenTelemetry span, such as the event's own
// span, has nothing for new spans to attach to, so the current parent stays.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tracing.c%2B%2B#L1064-L1081
function runWithActiveSpan<Result>(span: Span, callback: () => Result): Result {
	const otelSpan = otelSpans.get(span);
	if (otelSpan === undefined) return activeSpan.run(span, callback);
	return activeSpan.run(span, () =>
		otelContext.with(trace.setSpan(otelContext.active(), otelSpan), callback),
	);
}

// Workerd calls the callback with the span followed by the extra arguments. enterSpan() ends
// the span when the callback returns or throws, or when the promise it returns settles.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tracing.c%2B%2B#L376-L400
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/tracing.c%2B%2B#L974-L1037
function runSpan<Result, Args extends unknown[]>(
	method: string,
	name: string,
	callback: (span: Span, ...args: Args) => Result,
	args: Args,
	endWithCallback: boolean,
): Result {
	if (typeof callback !== "function") {
		throw new TypeError(
			`Failed to execute '${method}' on 'Tracing': parameter 2 is not of type 'Function'.`,
		);
	}
	const span = startSpan(name);
	const run = (): Result =>
		runWithActiveSpan(span, () => Reflect.apply(callback, globalThis, [span, ...args]));
	if (!endWithCallback) return run();
	let result: Result;
	try {
		result = run();
	} catch (error: unknown) {
		span.end();
		throw error;
	}
	if (!isPromise(result)) {
		span.end();
		return result;
	}
	return result.then(
		(value) => {
			span.end();
			return value;
		},
		(error: unknown) => {
			span.end();
			throw error;
		},
	) as Result;
}

export class Tracing {
	get Span(): typeof Span {
		return Span;
	}

	enterSpan<Result, Args extends unknown[]>(
		name: string,
		callback: (span: Span, ...args: Args) => Result,
		...args: Args
	): Result {
		return runSpan("enterSpan", name, callback, args, true);
	}

	startActiveSpan<Result, Args extends unknown[]>(
		name: string,
		callback: (span: Span, ...args: Args) => Result,
		...args: Args
	): Result {
		return runSpan("startActiveSpan", name, callback, args, false);
	}

	startSpan(name: string): Span {
		return startSpan(name);
	}

	// The active span, else the event's own span, which stays the same object for the whole
	// event. Outside an event there is none.
	// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/tracing.c%2B%2B#L920-L980
	getActiveSpan(): Span | undefined {
		const active = activeSpan.getStore();
		if (active !== undefined) return active;
		const context = currentExecutionContext();
		if (context === undefined) return undefined;
		let span = invocationSpans.get(context);
		if (span === undefined) {
			span = new Span(spanToken);
			invocationSpans.set(context, span);
		}
		return span;
	}

	// Runs callback(...args) with `span` active. It neither ends the span nor awaits the result.
	// https://github.com/cloudflare/workerd/blob/4756b99d9697dab382c60cafe52447135d6cef98/src/workerd/api/tracing.c%2B%2B#L901-L918
	withActiveSpan<Result, Args extends unknown[]>(
		span: Span,
		callback: (...args: Args) => Result,
		...args: Args
	): Result {
		if (!(span instanceof Span)) {
			throw new TypeError(
				"Failed to execute 'withActiveSpan' on 'Tracing': parameter 1 is not of type 'Span'.",
			);
		}
		if (typeof callback !== "function") {
			throw new TypeError(
				"Failed to execute 'withActiveSpan' on 'Tracing': parameter 2 is not of type 'Function'.",
			);
		}
		return runWithActiveSpan(span, () => Reflect.apply(callback, globalThis, args));
	}
}

// ctx.tracing is a JSG resource type in workerd, tagged with its class name.
markAsRuntimeClass(Tracing.prototype, "Tracing");

export const tracing = new Tracing();

const traceParentPattern = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/**
 * The active span as a W3C `traceparent`, which a Durable Object fetch or RPC call carries to the
 * object inside Orange's own call envelope. Undefined when no span is active.
 */
export function activeTraceParent(): string | undefined {
	const context = trace.getSpanContext(otelContext.active());
	if (context === undefined || !isSpanContextValid(context)) return undefined;
	return `00-${context.traceId}-${context.spanId}-${(context.traceFlags & 0xff).toString(16).padStart(2, "0")}`;
}

/**
 * Runs callback with the caller's span, from activeTraceParent(), as the parent of the spans that
 * it starts. RivetKit's span for the call stays the parent when it is in the caller's trace.
 */
export function runWithTraceParent<Result>(traceParent: unknown, callback: () => Result): Result {
	const match = typeof traceParent === "string" ? traceParentPattern.exec(traceParent) : null;
	if (match === null) return callback();
	const parent: SpanContext = {
		isRemote: true,
		spanId: match[2]!,
		traceFlags: Number.parseInt(match[3]!, 16),
		traceId: match[1]!,
	};
	if (!isSpanContextValid(parent)) return callback();
	const active = trace.getSpanContext(otelContext.active());
	if (active !== undefined && isSpanContextValid(active) && active.traceId === parent.traceId) {
		return callback();
	}
	return otelContext.with(trace.setSpanContext(otelContext.active(), parent), callback);
}
