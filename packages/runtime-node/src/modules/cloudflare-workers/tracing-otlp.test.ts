import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";

import { createDurableObjectNamespace } from "../../bindings/durable-objects/namespace.js";
import {
	createDurableObjectActorDefinitions,
	runningDurableObjectGeneration,
} from "../../bindings/durable-objects/registry.js";
import { disposeDurableObjectGeneration } from "../../bindings/durable-objects/state.js";
import {
	fakeRivetActorHandle,
	rivetActionNotFoundError,
	runtimeActorAction,
	runtimeActorRequest,
} from "../../bindings/durable-objects/test-actor-handle.js";
import { createExecutionContext, runInExecutionContext } from "../../context.js";
import { startOpenTelemetry } from "../../internal/opentelemetry.js";
import { DurableObject, tracing } from "./index.js";

interface OtlpAttribute {
	key: string;
	value: { boolValue?: boolean; doubleValue?: number; intValue?: number | string; stringValue?: string };
}

interface OtlpSpan {
	attributes?: OtlpAttribute[];
	events?: { attributes?: OtlpAttribute[]; name: string }[];
	name: string;
	parentSpanId?: string;
	spanId: string;
	status?: { code?: number };
	traceId: string;
}

// An OTLP/HTTP JSON collector in this process. It keeps every request body and span it accepts.
class Collector {
	readonly bodies: string[] = [];
	readonly spans: OtlpSpan[] = [];
	refuse = false;
	refusals = 0;
	readonly #changes = new Set<() => void>();
	readonly server = createServer((incoming, outgoing) => {
		const chunks: Buffer[] = [];
		incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
		incoming.on("end", () => {
			if (this.refuse) {
				this.refusals += 1;
				outgoing.writeHead(500).end();
			} else {
				const body = Buffer.concat(chunks).toString("utf8");
				this.bodies.push(body);
				const request = JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };
				for (const resourceSpans of request.resourceSpans) {
					for (const scopeSpans of resourceSpans.scopeSpans) this.spans.push(...scopeSpans.spans);
				}
				outgoing.writeHead(200, { "content-type": "application/json" }).end("{}");
			}
			for (const change of this.#changes) change();
		});
	});

	// Resolves once `check` returns a value, checking again after each export request.
	async waitFor<Value>(check: () => Value | undefined): Promise<Value> {
		const done = check();
		if (done !== undefined) return done;
		return await new Promise<Value>((resolve) => {
			const change = (): void => {
				const value = check();
				if (value === undefined) return;
				this.#changes.delete(change);
				resolve(value);
			};
			this.#changes.add(change);
		});
	}

	async span(name: string, traceId?: string): Promise<OtlpSpan> {
		return await this.waitFor(() =>
			this.spans.find((span) => span.name === name && (traceId === undefined || span.traceId === traceId)),
		);
	}
}

function attribute(attributes: OtlpAttribute[] | undefined, key: string): OtlpAttribute["value"] | undefined {
	return attributes?.find((entry) => entry.key === key)?.value;
}

const collector = new Collector();
await new Promise<void>((resolve) => collector.server.listen(0, "127.0.0.1", resolve));
const { port } = collector.server.address() as AddressInfo;
process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `http://127.0.0.1:${port}/v1/traces`;
process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = "http/json";
process.env.OTEL_SERVICE_NAME = "tracing-test";
// Each span goes out as soon as it ends, so a test waits for the collector, not for the batch timer.
process.env.OTEL_BSP_SCHEDULE_DELAY = "1";
const openTelemetry = await startOpenTelemetry();
assert.ok(openTelemetry, "an OTLP endpoint starts the SDK");
// A call to a Durable Object reaches it through Rivet, in an async context of its own. This
// resource was made outside every span, so code that it runs has no active span.
const rivetHop = new AsyncResource("TestRivetHop");

after(async () => {
	await openTelemetry.shutdown();
	collector.server.close();
});

test("an event's spans reach the collector with their attributes, status, and parent", async () => {
	const { context } = createExecutionContext({ props: undefined });
	let agentSpan: InstanceType<typeof tracing.Span> | undefined;
	const answer = await runInExecutionContext(context, async () =>
		await context.tracing.enterSpan("invoke_agent", async (span) => {
			agentSpan = span;
			assert.equal(span.isTraced, true);
			span.setAttributes({ "gen_ai.request.model": "test-model", "gen_ai.usage.input_tokens": 12 });
			await Promise.resolve();
			context.tracing.enterSpan("execute_tool", (tool) => {
				tool.recordException(new TypeError("the user's secret prompt"));
				tool.setStatus({ code: "error" });
			});
			return "answer";
		}),
	);
	assert.equal(answer, "answer");
	assert.ok(agentSpan);
	assert.equal(agentSpan.isTraced, false, "enterSpan ends its span when the callback settles");

	const agent = await collector.span("invoke_agent");
	const tool = await collector.span("execute_tool", agent.traceId);
	assert.equal(agent.spanId, agentSpan.spanContext().spanId);
	assert.equal(agent.traceId, agentSpan.spanContext().traceId);
	assert.ok(!agent.parentSpanId, "a span outside any other span starts a trace");
	assert.equal(tool.parentSpanId, agent.spanId);
	assert.deepEqual(attribute(agent.attributes, "gen_ai.request.model"), { stringValue: "test-model" });
	assert.equal(Number(attribute(agent.attributes, "gen_ai.usage.input_tokens")?.intValue), 12);
	assert.equal(tool.status?.code, 2);
	assert.deepEqual(
		tool.events?.map((event) => [event.name, attribute(event.attributes, "exception.type")]),
		[["exception", { stringValue: "TypeError" }]],
	);
	assert.ok(
		collector.bodies.every((body) => !body.includes("secret prompt")),
		"an exception's message does not leave the process",
	);
	assert.ok(collector.bodies.some((body) => body.includes('"stringValue":"tracing-test"')), "OTEL_SERVICE_NAME names the service");
});

class TracedObject extends DurableObject {
	async work(spanName: string): Promise<string> {
		return await tracing.enterSpan(spanName, async () => "done");
	}

	async fetch(request: Request): Promise<Response> {
		return await tracing.enterSpan(new URL(request.url).pathname.slice(1), async () => new Response("ok"));
	}
}

for (const transport of ["action", "batch"] as const) {
	test(`a Durable Object's spans join the caller's trace, with an RPC call sent ${transport === "action" ? "as an action" : "in a batch"} and a fetch`, async () => {
		const registration = createDurableObjectActorDefinitions({
			classes: new Map([["TracedObject", TracedObject]]),
			deploymentIdentity: "fixture:development",
		}).values().next().value;
		assert.ok(registration);
		const { config } = registration.definition;
		const generation = runningDurableObjectGeneration(await config.createVars());
		const handle = fakeRivetActorHandle({
			action: async ({ args, name }) => {
				if (transport === "batch") throw rivetActionNotFoundError(name);
				return await rivetHop.runInAsyncScope(() => runtimeActorAction(config, generation, name, args));
			},
			fetch: async (request) => await rivetHop.runInAsyncScope(() => runtimeActorRequest(config, generation, request)),
		});
		const stub = createDurableObjectNamespace<TracedObject>({
			className: "TracedObject",
			deploymentIdentity: "fixture:development",
			resolveActor: () => handle,
		}).getByName("traced");

		const { context } = createExecutionContext({ props: undefined });
		const callerContext = await runInExecutionContext(context, async () =>
			await context.tracing.enterSpan("caller", async (span) => {
				assert.equal(await stub.work(`work-${transport}`), "done");
				assert.equal(await (await stub.fetch(`http://object/fetch-${transport}`)).text(), "ok");
				return span.spanContext();
			}),
		);

		for (const name of [`work-${transport}`, `fetch-${transport}`]) {
			const span = await collector.span(name);
			assert.equal(span.traceId, callerContext.traceId, `${name} is in the caller's trace`);
			assert.equal(span.parentSpanId, callerContext.spanId, `${name} is the caller span's child`);
		}
		await disposeDurableObjectGeneration(generation);
	});
}

test("spans that the collector refuses are dropped, and the code that made them runs as before", async () => {
	collector.refuse = true;
	const refusals = collector.refusals;
	const value = await tracing.enterSpan("refused", async () => "still runs");
	assert.equal(value, "still runs");
	await collector.waitFor(() => (collector.refusals > refusals ? true : undefined));

	collector.refuse = false;
	assert.equal(tracing.enterSpan("accepted", () => "runs"), "runs");
	await collector.span("accepted");
	assert.equal(collector.spans.some((span) => span.name === "refused"), false);
});
