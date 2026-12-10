// Rivet traces application code through `@opentelemetry/api`, with an OpenTelemetry SDK that the
// process starts before its RivetKit registry, and an OTLP endpoint turns tracing on. Orange starts
// that SDK when the endpoint is set, so the spans that a Worker or Durable Object opens with the
// `cloudflare:workers` tracing API reach the collector in the same traces as RivetKit's spans.
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/docs/general/content/tracing.mdx#L41-L49
// https://github.com/rivet-dev/rivet/blob/7d2fda3749f785619883c46aed963fb7b48994e6/docs/general/content/tracing.mdx#L65-L92
// The SDK reads the rest from the standard OTEL_* variables, such as the protocol, headers,
// sampler, service name, and OTEL_SDK_DISABLED. It exports in the background and drops spans that
// the collector does not take, so a slow or missing collector never fails or delays a request.

export interface OpenTelemetry {
	/** Exports the spans that have ended and stops the SDK. It never rejects. */
	shutdown(): Promise<void>;
}

/** Starts the OpenTelemetry SDK when an OTLP endpoint is set. Undefined when none is. */
export async function startOpenTelemetry(): Promise<OpenTelemetry | undefined> {
	const endpoint =
		process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
	if (!endpoint) return undefined;
	const { NodeSDK } = await import("@opentelemetry/sdk-node");
	// Traces only: with no readers or processors given, the SDK also exports metrics and logs.
	const sdk = new NodeSDK({ logRecordProcessors: [], metricReaders: [] });
	sdk.start();
	return {
		async shutdown(): Promise<void> {
			try {
				await sdk.shutdown();
			} catch {
				// Spans that the collector did not take are dropped, as during the run.
			}
		},
	};
}
