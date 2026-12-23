import {
	currentExecutionContext,
	isExecutionContextRunning,
	onExecutionContextRelease,
} from "../../../context.js";
import { currentDurableObject } from "../../../internal/durable-object-event.js";
import { startOutboundWork } from "../../../internal/outbound-work.js";
import type { RivetWebSocket } from "../../../internal/rivetkit.js";
import {
	openCapnWebHeldClientSession,
	type CapnWebStub,
} from "./capnweb.js";
import {
	decodeRpcValue,
	disposeRpcValueExternals,
	encodeRpcValue,
	prepareThrownRpcError,
	restoreThrownRpcError,
	type RpcValueEnvelope,
} from "./codec.js";
import type {
	DurableObjectRpcContinuation,
	DurableObjectRpcContinuationStore,
} from "./continuations.js";
import {
	beginDurableObjectRpcHttpEnvelope,
	releaseDurableObjectRpcHttpContinuation,
	type DurableObjectRpcHttpCallOptions,
	type DurableObjectRpcHttpHandler,
} from "./http.js";
import { DurableObjectRpcTarget } from "./target.js";

export class DurableObjectRpcSessionTarget extends DurableObjectRpcTarget {
	readonly #continuation: DurableObjectRpcContinuation | undefined;
	readonly #continuations: DurableObjectRpcContinuationStore;
	readonly #handler: DurableObjectRpcHttpHandler;
	#claimed = false;

	constructor(
		handler: DurableObjectRpcHttpHandler,
		continuations: DurableObjectRpcContinuationStore,
		continuation?: DurableObjectRpcContinuation,
	) {
		super();
		this.#continuation = continuation;
		this.#continuations = continuations;
		this.#handler = handler;
	}

	async exchange(envelope: unknown): Promise<unknown> {
		try {
			return encodeRpcValue(await this.#handler(decodeRpcValue(envelope)));
		} catch (error) {
			throw prepareThrownRpcError(error);
		}
	}

	claim(): unknown {
		if (this.#continuation === undefined) {
			throw new Error("Durable Object RPC session has no continuation to claim");
		}
		const envelope = this.#continuations.claim(this.#continuation.token);
		this.#claimed = true;
		return envelope;
	}

	async releaseUnclaimed(): Promise<void> {
		if (this.#continuation !== undefined && !this.#claimed) {
			await this.#continuations.release(this.#continuation.token);
		}
	}
}

// The Worker event or Durable Object instance that made the call owns the session. The session closes
// when its owner ends, or when the result arrived and neither side holds a stub of the other. As on
// workerd, a stub works after the call returned and fails once its caller's IoContext ended, and a
// result without stubs holds nothing, also when the caller never disposes it.
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/worker-rpc.c%2B%2B#L2164-L2169
// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/api/worker-rpc.c%2B%2B#L328-L336
export class DurableObjectRpcWebSocketClient {
	readonly #endWork: (() => void) | undefined;
	readonly #held: () => number;
	readonly #opened: DurableObjectRpcOpenedSession;
	readonly #session: CapnWebStub;
	readonly #stopOwning: () => void;
	#closed = false;
	#disposed = false;
	#eventEnded: boolean;
	#received = false;
	// Cap'n Web's disposer of a result releases every stub in it.
	#result: Partial<Disposable> | undefined;

	constructor(opened: DurableObjectRpcOpenedSession) {
		this.#opened = opened;
		const { held, main } = openCapnWebHeldClientSession(opened.webSocket, () => this.#closeIfUnused());
		this.#held = held;
		this.#session = main;
		// workerd keeps the calling object awake too, for as long as either side holds a stub.
		// https://github.com/cloudflare/workerd/blob/9eeb52b0c7f86c7020508db45072ad6e8dd7320d/src/workerd/io/io-context.h#L933-L934
		this.#endWork = startOutboundWork("rpc-session");
		// The socket of a calling object closes when the object stops. An event's call that is still in
		// flight runs on, and its result is disposed on arrival.
		const context = currentExecutionContext();
		this.#eventEnded = currentDurableObject() === undefined && !isExecutionContextRunning(context);
		this.#stopOwning = onExecutionContextRelease(context, () => {
			this.#eventEnded = true;
			this.#closeIfUnused();
		});
		void main.onRpcBroken(() => this.#close());
	}

	async exchange(value: unknown): Promise<unknown> {
		return this.exchangeEnvelope(encodeRpcValue(value));
	}

	async exchangeEnvelope(envelope: RpcValueEnvelope): Promise<unknown> {
		this.#requireOpen();
		return this.#receive(await this.#session.exchange(envelope));
	}

	async claim(): Promise<unknown> {
		this.#requireOpen();
		return this.#receive(await this.#session.claim());
	}

	/** Releases the stubs in the result. The session stays open while either side holds another stub. */
	dispose(): void {
		this.#disposed = true;
		this.#closeIfUnused();
	}

	#receive(result: unknown): unknown {
		this.#received = true;
		if (typeof result === "object" && result !== null) this.#result = result;
		return decodeRpcValue(result);
	}

	#closeIfUnused(): void {
		if (this.#closed) return;
		if (this.#disposed) this.#result?.[Symbol.dispose]?.();
		else if (!this.#received) return;
		if ((this.#disposed && this.#eventEnded) || this.#held() === 0) this.#close();
	}

	#close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#disposed = true;
		this.#stopOwning();
		this.#endWork?.();
		this.#session[Symbol.dispose]();
		this.#opened.release();
	}

	#requireOpen(): void {
		if (this.#disposed) {
			throw new Error("Durable Object RPC WebSocket session is disposed");
		}
	}
}

export interface DurableObjectRpcOpenedSession {
	release(): void;
	readonly webSocket: RivetWebSocket;
}

export interface DurableObjectRpcSessionConnector {
	open(
		continuation?: DurableObjectRpcContinuation,
	): DurableObjectRpcOpenedSession | Promise<DurableObjectRpcOpenedSession>;
}

export interface DurableObjectRpcCallOptions
	extends DurableObjectRpcHttpCallOptions {
	readonly connector: DurableObjectRpcSessionConnector;
	// Stamped on errors that the Durable Object throws back to the caller.
	readonly durableObjectId?: string;
	readonly endpoint: string;
}

export interface DurableObjectRpcCallResult {
	dispose(): Promise<void>;
	readonly transport: "http" | "websocket";
	readonly value: unknown;
}

async function openSessionResult(
	connector: DurableObjectRpcSessionConnector,
	continuation: DurableObjectRpcContinuation | undefined,
	operation: (client: DurableObjectRpcWebSocketClient) => Promise<unknown>,
	signal: AbortSignal | undefined,
	onFailure: () => Promise<void>,
): Promise<DurableObjectRpcCallResult> {
	let client: DurableObjectRpcWebSocketClient | undefined;
	let removeAbortListener = (): void => undefined;
	try {
		signal?.throwIfAborted();
		const opened = await connector.open(continuation);
		try {
			client = new DurableObjectRpcWebSocketClient(opened);
		} catch (error) {
			opened.release();
			throw error;
		}
		signal?.throwIfAborted();
		const operationPromise = operation(client);
		const value = await (signal === undefined
			? operationPromise
			: Promise.race([
					operationPromise,
					new Promise<never>((_resolve, reject) => {
						const abort = (): void => reject(signal.reason);
						if (signal.aborted) abort();
						else {
							signal.addEventListener("abort", abort, { once: true });
							removeAbortListener = () =>
								signal.removeEventListener("abort", abort);
						}
					}),
				]));
		const session = client;
		return {
			dispose: async () => session.dispose(),
			transport: "websocket",
			value,
		};
	} catch (error) {
		client?.dispose();
		await onFailure();
		throw error;
	} finally {
		removeAbortListener();
	}
}

// An error that crossed RPC carries `remote: true`, and one from a Durable
// Object also carries the object's ID.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/api/tests/js-rpc-test.js#L1899-L1921
function markRemoteError(error: unknown, durableObjectId: string | undefined): void {
	if (!(error instanceof Error)) return;
	restoreThrownRpcError(error);
	Reflect.set(error, "remote", true);
	if (durableObjectId !== undefined) Reflect.set(error, "durableObjectId", durableObjectId);
}

export async function callDurableObjectRpc(
	value: unknown,
	options: DurableObjectRpcCallOptions,
): Promise<DurableObjectRpcCallResult> {
	return await callEncodedDurableObjectRpc(encodeRpcValue(value), options);
}

/** Sends a value that the caller already encoded with `encodeRpcValue`. */
export async function callEncodedDurableObjectRpc(
	encoded: RpcValueEnvelope,
	options: DurableObjectRpcCallOptions,
): Promise<DurableObjectRpcCallResult> {
	try {
		return await callDurableObjectRpcEnvelope(encoded, options);
	} catch (error) {
		// An abort is the caller's own reason, not an error from the object.
		if (options.signal === undefined || error !== options.signal.reason) {
			markRemoteError(error, options.durableObjectId);
		}
		throw error;
	}
}

async function callDurableObjectRpcEnvelope(
	encoded: RpcValueEnvelope,
	options: DurableObjectRpcCallOptions,
): Promise<DurableObjectRpcCallResult> {
	if (encoded.externals.length !== 0) {
		// Once the call is sent, Cap'n Web releases the externals when the callee does.
		let sent = false;
		return openSessionResult(
			options.connector,
			undefined,
			(client) => {
				sent = true;
				return client.exchangeEnvelope(encoded);
			},
			options.signal,
			async () => {
				if (!sent) await disposeRpcValueExternals(encoded);
			},
		);
	}
	const result = await beginDurableObjectRpcHttpEnvelope(
		options.endpoint,
		encoded,
		{
			...(options.sendWithoutBatch === undefined ? {} : { sendWithoutBatch: options.sendWithoutBatch }),
			fetch: options.fetch,
			signal: options.signal,
		},
	);
	if (result.kind === "session") {
		return openSessionResult(
			options.connector,
			result.continuation,
			(client) => client.claim(),
			options.signal,
			async () => {
				try {
					await releaseDurableObjectRpcHttpContinuation(
						options.endpoint,
						result.continuation,
						{ fetch: options.fetch },
					);
				} catch {
					// Expiry remains the final cleanup path if the actor is unreachable.
				}
			},
		);
	}
	return {
		dispose: async () => undefined,
		transport: "http",
		value: result.value,
	};
}
