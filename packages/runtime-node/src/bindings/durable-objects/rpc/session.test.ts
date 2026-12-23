import assert from "node:assert/strict";
import test from "node:test";

import { createExecutionContext, runInExecutionContext } from "../../../context.js";
import type { RivetWebSocket } from "../../../internal/rivetkit.js";
import { DurableObject } from "../../../modules/cloudflare-workers/durable-object.js";
import {
	createDurableObjectActorDefinitions,
	type DurableObjectRouteHandlers,
	runningDurableObjectGeneration,
} from "../registry.js";
import {
	disposeRpcValueExternals,
	encodeRpcValue,
} from "./codec.js";
import {
	DurableObjectRpcContinuationStore,
	type DurableObjectRpcContinuation,
} from "./continuations.js";
import {
	DurableObjectRpcHttpTarget,
	handleDurableObjectRpcHttp,
} from "./http.js";
import {
	callDurableObjectRpc,
	DurableObjectRpcSessionTarget,
	type DurableObjectRpcSessionConnector,
} from "./session.js";
import { DurableObjectRpcTarget } from "./target.js";
import { attachDurableObjectRpcSessionWebSocket } from "./websocket.js";
import { createLinkedTestWebSocketPair } from "./test-websocket.js";

class FailingWebSocket implements RivetWebSocket {
	binaryType: "arraybuffer" | "blob" = "blob";
	readonly readyState = 1;

	addEventListener(): void {
		throw new Error("fixture upgrade failure");
	}

	close(): void {}
	removeEventListener(): void {}
	send(): void {}
}

class DisposableTarget extends DurableObjectRpcTarget {
	disposals = 0;

	ping(value: string): string {
		return `pong:${value}`;
	}

	[Symbol.dispose](): void {
		this.disposals += 1;
	}
}

function createConnector(
	handler: (value: unknown) => unknown | Promise<unknown>,
	continuations: DurableObjectRpcContinuationStore,
	onOpen: (continuation: DurableObjectRpcContinuation | undefined) => void,
	onRelease: () => void,
): DurableObjectRpcSessionConnector {
	return {
		async open(continuation) {
			onOpen(continuation);
			const [clientSocket, serverSocket] = createLinkedTestWebSocketPair();
			const target = new DurableObjectRpcSessionTarget(
				handler,
				continuations,
				continuation,
			);
			const attachment = await attachDurableObjectRpcSessionWebSocket(
				serverSocket,
				target,
			);
			return {
				async release(): Promise<void> {
					onRelease();
					await serverSocket.flush();
					await attachment.dispose();
					clientSocket.close(1000, "fixture complete");
					await serverSocket.flush();
				},
				webSocket: clientSocket,
			};
		},
	};
}

function routeFetch(target: DurableObjectRpcHttpTarget): typeof fetch {
	return (input, init) =>
		handleDurableObjectRpcHttp(new Request(input, init), target);
}

function requireObject(value: unknown): object {
	assert.ok(
		(typeof value === "object" && value !== null) ||
			typeof value === "function",
	);
	return value;
}

test("keeps value-only calls on HTTP without opening a WebSocket", async () => {
	const continuations = new DurableObjectRpcContinuationStore();
	const handler = (value: unknown): unknown => ({ value });
	const httpTarget = new DurableObjectRpcHttpTarget(handler, { continuations });
	let opens = 0;
	const connector = createConnector(
		handler,
		continuations,
		() => {
			opens += 1;
		},
		() => undefined,
	);
	const originalFetch = globalThis.fetch;
	globalThis.fetch = routeFetch(httpTarget);
	try {
		const result = await callDurableObjectRpc("hello", {
			connector,
			endpoint: "http://actor/rpc",
		});
		assert.equal(result.transport, "http");
		assert.equal(Reflect.get(requireObject(result.value), "value"), "hello");
		assert.equal(opens, 0);
		await result.dispose();
	} finally {
		globalThis.fetch = originalFetch;
		await continuations.dispose();
	}
});

test("opens a WebSocket immediately for live input externals", async () => {
	const continuations = new DurableObjectRpcContinuationStore();
	let opens = 0;
	let releases = 0;
	const handler = async (value: unknown): Promise<unknown> => {
		const callback = Reflect.get(requireObject(value), "callback");
		assert.equal(typeof callback, "function");
		return await Reflect.apply(callback, undefined, ["server"]);
	};
	const connector = createConnector(
		handler,
		continuations,
		(continuation) => {
			assert.equal(continuation, undefined);
			opens += 1;
		},
		() => {
			releases += 1;
		},
	);
	const result = await callDurableObjectRpc(
		{ callback: (value: string) => `callback:${value}` },
		{ connector, endpoint: "http://unused.invalid/rpc" },
	);
	assert.equal(result.transport, "websocket");
	assert.equal(result.value, "callback:server");
	assert.equal(opens, 1);
	await result.dispose();
	assert.equal(releases, 1);
	await continuations.dispose();
});

for (const outcome of ["returns", "throws"] as const) {
	test(`releases each stub once when the callee keeps one and ${outcome}`, async () => {
		const continuations = new DurableObjectRpcContinuationStore();
		const passed = new DisposableTarget();
		const returned = new DisposableTarget();
		let kept: object | undefined;
		const connector = createConnector(
			(value) => {
				const stub = requireObject(Reflect.get(requireObject(value), "passed"));
				kept = requireObject(Reflect.apply(Reflect.get(stub, "dup"), stub, []));
				if (outcome === "throws") throw new Error("fixture failure");
				return { returned };
			},
			continuations,
			() => undefined,
			() => undefined,
		);
		const event = createExecutionContext({ props: {} });
		await runInExecutionContext(event.context, async () => {
			const call = callDurableObjectRpc({ passed }, { connector, endpoint: "http://unused.invalid/rpc" });
			if (outcome === "throws") await assert.rejects(call, /fixture failure/);
			else await (await call).dispose();
		});
		const ping = requireObject(kept);
		assert.equal(await Reflect.apply(Reflect.get(ping, "ping"), ping, ["kept"]), "pong:kept");
		assert.equal(passed.disposals, 0);
		assert.equal(returned.disposals, outcome === "returns" ? 1 : 0);

		event.end();
		assert.equal(passed.disposals, 1);
		await assert.rejects(async () => Reflect.apply(Reflect.get(ping, "ping"), ping, ["ended"]));
		await continuations.dispose();
	});
}

test("closes a session whose stubs are released in the same read as the result", async () => {
	const continuations = new DurableObjectRpcContinuationStore();
	// Enough release frames that some are still queued when the caller disposes the result.
	const passed = Array.from({ length: 50 }, () => new DisposableTarget());
	let kept: object[] = [];
	const [clientSocket, serverSocket] = createLinkedTestWebSocketPair();
	// Holds the server's frames back, and delivers the result and the releases together.
	const frames: unknown[] = [];
	serverSocket.send = (data) => {
		frames.push(data);
	};
	await attachDurableObjectRpcSessionWebSocket(
		serverSocket,
		new DurableObjectRpcSessionTarget((value) => {
			const stubs: unknown = Reflect.get(requireObject(value), "passed");
			assert.ok(Array.isArray(stubs));
			kept = stubs.map((stub) => stub.dup());
		}, continuations),
	);
	const event = createExecutionContext({ props: {} });
	await runInExecutionContext(event.context, async () => {
		const call = callDurableObjectRpc({ passed }, {
			connector: { open: () => ({ release: () => undefined, webSocket: clientSocket }) },
			endpoint: "http://unused.invalid/rpc",
		}).then((result) => result.dispose());
		while (!frames.some((frame) => String(frame).startsWith('["resolve"'))) await serverSocket.flush();
		for (const stub of kept) Reflect.apply(Reflect.get(stub, Symbol.dispose), stub, []);
		for (const data of frames.splice(0)) clientSocket.emit("message", { data });
		await call;
	});
	await clientSocket.flush();
	assert.equal(clientSocket.readyState, 3);
	assert.ok(passed.every((target) => target.disposals === 1));
	await continuations.dispose();
});

test("closes a session whose result holds no stub, though the caller never disposes it", async () => {
	const continuations = new DurableObjectRpcContinuationStore();
	const returned = new DisposableTarget();
	let releases = 0;
	const connector = createConnector(
		(value) => (Reflect.get(requireObject(value), "stub") === true ? { returned } : { ok: true }),
		continuations,
		() => undefined,
		() => {
			releases += 1;
		},
	);
	const event = createExecutionContext({ props: {} });
	await runInExecutionContext(event.context, async () => {
		const call = (stub: boolean) =>
			callDurableObjectRpc({ callback: () => 1, stub }, { connector, endpoint: "http://unused.invalid/rpc" });
		const plain = await call(false);
		// Lets every frame of the call arrive.
		for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(releases, 1);
		assert.equal(Reflect.get(requireObject(plain.value), "ok"), true);

		// A stub in the result keeps its session open until the caller disposes it.
		const live = await call(true);
		for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(releases, 1);
		const stub = requireObject(Reflect.get(requireObject(live.value), "returned"));
		assert.equal(await Reflect.apply(Reflect.get(stub, "ping"), stub, ["live"]), "pong:live");
		await live.dispose();
		assert.equal(releases, 2);
	});
	await continuations.dispose();
});

test("keeps a session open when the caller disposes the result while the callee's calls arrive", async () => {
	const calls = 40;
	// The dispose runs in a different microtask each time, so it meets a call that is being handled.
	for (let delay = 0; delay < 60; delay += 1) {
		const continuations = new DurableObjectRpcContinuationStore();
		const received: number[] = [];
		const [clientSocket, serverSocket] = createLinkedTestWebSocketPair();
		const frames: unknown[] = [];
		serverSocket.send = (data) => {
			frames.push(data);
		};
		let kept: object | undefined;
		await attachDurableObjectRpcSessionWebSocket(
			serverSocket,
			new DurableObjectRpcSessionTarget((value) => {
				const stub = requireObject(Reflect.get(requireObject(value), "callback"));
				kept = requireObject(Reflect.apply(Reflect.get(stub, "dup"), stub, []));
				return { ok: true };
			}, continuations),
		);
		const event = createExecutionContext({ props: {} });
		await runInExecutionContext(event.context, async () => {
			const call = callDurableObjectRpc({ callback: (index: number) => void received.push(index) }, {
				connector: { open: () => ({ release: () => undefined, webSocket: clientSocket }) },
				endpoint: "http://unused.invalid/rpc",
			}).then(async (result) => {
				for (let turn = 0; turn < delay; turn += 1) await undefined;
				await result.dispose();
			});
			while (!frames.some((frame) => String(frame).startsWith('["resolve"'))) await serverSocket.flush();
			const callback = requireObject(kept);
			assert.ok(typeof callback === "function");
			for (let index = 0; index < calls; index += 1) void callback(index);
			for (const data of frames.splice(0)) clientSocket.emit("message", { data });
			await call;
		});
		await clientSocket.flush();
		assert.equal(received.length, calls, `dispose after ${delay} microtasks`);
		event.end();
		await continuations.dispose();
	}
});

// Cap'n Web drops a stream write once it settles, and the callee sends nothing after it.
test("closes a session when the last write to a passed stream settles after the call", async () => {
	const continuations = new DurableObjectRpcContinuationStore();
	const writing = Promise.withResolvers<void>();
	const written = Promise.withResolvers<void>();
	const passed = new WritableStream<Uint8Array>({
		write: () => {
			writing.resolve();
			return written.promise;
		},
	});
	let releases = 0;
	const connector = createConnector(
		(value) => {
			const writable: unknown = Reflect.get(requireObject(value), "passed");
			assert.ok(writable instanceof WritableStream);
			const writer = writable.getWriter();
			writer.write(new Uint8Array(1)).catch(() => undefined);
			writer.releaseLock();
		},
		continuations,
		() => undefined,
		() => {
			releases += 1;
		},
	);
	const event = createExecutionContext({ props: {} });
	await runInExecutionContext(event.context, async () => {
		const result = await callDurableObjectRpc({ passed }, { connector, endpoint: "http://unused.invalid/rpc" });
		await result.dispose();
	});
	await writing.promise;
	// Lets every frame of the call arrive first.
	for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(releases, 0);
	written.resolve();
	for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(releases, 1);
	await continuations.dispose();
});

test("releases a result that arrives after its call was aborted, while the callee keeps a stub", async () => {
	const continuations = new DurableObjectRpcContinuationStore();
	const passed = new DisposableTarget();
	const returned = new DisposableTarget();
	const running = Promise.withResolvers<object>();
	const reply = Promise.withResolvers<void>();
	const connector = createConnector(
		async (value) => {
			const stub = requireObject(Reflect.get(requireObject(value), "passed"));
			running.resolve(requireObject(Reflect.apply(Reflect.get(stub, "dup"), stub, [])));
			await reply.promise;
			return { returned };
		},
		continuations,
		() => undefined,
		() => undefined,
	);
	const abort = new AbortController();
	const event = createExecutionContext({ props: {} });
	const call = runInExecutionContext(event.context, () =>
		callDurableObjectRpc({ passed }, { connector, endpoint: "http://unused.invalid/rpc", signal: abort.signal }),
	);
	const kept = await running.promise;
	abort.abort(new Error("fixture abort"));
	await assert.rejects(call, /fixture abort/);
	reply.resolve();
	assert.equal(await Reflect.apply(Reflect.get(kept, "ping"), kept, ["kept"]), "pong:kept");
	const deadline = Date.now() + 5_000;
	while (returned.disposals === 0 && Date.now() < deadline) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	assert.equal(returned.disposals, 1);
	assert.equal(passed.disposals, 0);
	event.end();
	await continuations.dispose();
});

// A Worker can return its Response while a call that it did not await still opens its session.
test("closes a session that opened after its event ended, though the callee keeps a stub", async () => {
	const continuations = new DurableObjectRpcContinuationStore();
	const passed = new DisposableTarget();
	const connector = createConnector(
		(value) => {
			const stub = requireObject(Reflect.get(requireObject(value), "passed"));
			Reflect.apply(Reflect.get(stub, "dup"), stub, []);
		},
		continuations,
		() => undefined,
		() => undefined,
	);
	const event = createExecutionContext({ props: {} });
	event.end();
	await runInExecutionContext(event.context, async () => {
		const result = await callDurableObjectRpc({ passed }, { connector, endpoint: "http://unused.invalid/rpc" });
		await result.dispose();
	});
	assert.equal(passed.disposals, 1);
	await continuations.dispose();
});

test("promotes one executed HTTP result and claims it once", async () => {
	const continuations = new DurableObjectRpcContinuationStore();
	const output = new DisposableTarget();
	let handlerCalls = 0;
	let continuationSeen: DurableObjectRpcContinuation | undefined;
	let releases = 0;
	const handler = (): unknown => {
		handlerCalls += 1;
		return output;
	};
	const connector = createConnector(
		handler,
		continuations,
		(continuation) => {
			continuationSeen = continuation;
		},
		() => {
			releases += 1;
		},
	);
	const httpTarget = new DurableObjectRpcHttpTarget(handler, { continuations });
	const originalFetch = globalThis.fetch;
	globalThis.fetch = routeFetch(httpTarget);
	try {
		const result = await callDurableObjectRpc("input", {
			connector,
			endpoint: "http://actor/rpc",
		});
		assert.equal(result.transport, "websocket");
		assert.equal(handlerCalls, 1);
		assert.ok(continuationSeen);
		assert.equal(continuations.size, 0);
		const ping = Reflect.get(requireObject(result.value), "ping");
		assert.equal(typeof ping, "function");
		assert.equal(await Reflect.apply(ping, result.value, ["claimed"]), "pong:claimed");
		await result.dispose();
		assert.equal(releases, 1);
		assert.equal(handlerCalls, 1);
		assert.equal(output.disposals, 1);
	} finally {
		globalThis.fetch = originalFetch;
		await continuations.dispose();
	}
});

test("expires, rejects duplicate claims, and releases retained externals", async () => {
	const continuations = new DurableObjectRpcContinuationStore({ ttlMs: 10 });
	const expiredTarget = new DisposableTarget();
	continuations.retain(encodeRpcValue(expiredTarget));
	// The store releases an expired continuation on its own timer, which runs late on a loaded host.
	const deadline = Date.now() + 5_000;
	while (expiredTarget.disposals === 0 && Date.now() < deadline) {
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
	}
	assert.equal(continuations.size, 0);
	assert.equal(expiredTarget.disposals, 1);

	const claimedTarget = new DisposableTarget();
	const continuation = continuations.retain(encodeRpcValue(claimedTarget));
	const claimed = continuations.claim(continuation.token);
	assert.throws(
		() => continuations.claim(continuation.token),
		/missing, expired, or claimed/,
	);
	assert.equal(claimedTarget.disposals, 0);
	await disposeRpcValueExternals(claimed);
	assert.equal(claimedTarget.disposals, 1);
	await continuations.dispose();
});

test("releases an unclaimed result on disconnect or failed attachment", async () => {
	const disconnectedStore = new DurableObjectRpcContinuationStore();
	const disconnectedTarget = new DisposableTarget();
	const disconnected = disconnectedStore.retain(
		encodeRpcValue(disconnectedTarget),
	);
	const [, serverSocket] = createLinkedTestWebSocketPair();
	const sessionTarget = new DurableObjectRpcSessionTarget(
		(value) => value,
		disconnectedStore,
		disconnected,
	);
	await attachDurableObjectRpcSessionWebSocket(serverSocket, sessionTarget);
	serverSocket.close(1006, "fixture disconnect");
	await serverSocket.flush();
	assert.equal(disconnectedStore.size, 0);
	assert.equal(disconnectedTarget.disposals, 1);

	const failedStore = new DurableObjectRpcContinuationStore();
	const failedTarget = new DisposableTarget();
	const failed = failedStore.retain(encodeRpcValue(failedTarget));
	await assert.rejects(
		attachDurableObjectRpcSessionWebSocket(
			new FailingWebSocket(),
			new DurableObjectRpcSessionTarget(
				(value) => value,
				failedStore,
				failed,
			),
		),
		/fixture upgrade failure/,
	);
	assert.equal(failedStore.size, 0);
	assert.equal(failedTarget.disposals, 1);
	await disconnectedStore.dispose();
	await failedStore.dispose();
});

test("releases a promoted result when the client upgrade fails", async () => {
	const continuations = new DurableObjectRpcContinuationStore();
	const target = new DisposableTarget();
	let handlerCalls = 0;
	const handler = (): unknown => {
		handlerCalls += 1;
		return target;
	};
	const httpTarget = new DurableObjectRpcHttpTarget(handler, { continuations });
	const connector: DurableObjectRpcSessionConnector = {
		open(): never {
			throw new Error("fixture connector failure");
		},
	};
	const originalFetch = globalThis.fetch;
	globalThis.fetch = routeFetch(httpTarget);
	try {
		await assert.rejects(
			callDurableObjectRpc("input", {
				connector,
				endpoint: "http://actor/rpc",
			}),
			/fixture connector failure/,
		);
		assert.equal(handlerCalls, 1);
		assert.equal(continuations.size, 0);
		assert.equal(target.disposals, 1);
	} finally {
		globalThis.fetch = originalFetch;
		await continuations.dispose();
	}
});

test("releases continuations when a Rivet actor generation ends", async () => {
	class FixtureObject extends DurableObject {}
	const routes: DurableObjectRouteHandlers = {
		fetch: () => new Response("not used"),
		rpc: () => new Response("not used"),
		rpcWebSocket: () => undefined,
		webSocket: () => undefined,
	};
	const registrations = createDurableObjectActorDefinitions({
		classes: new Map([["FixtureObject", FixtureObject]]),
		deploymentIdentity: "fixture:development",
		routes,
	});
	const registration = registrations.values().next().value;
	assert.ok(registration);
	const generation = await registration.definition.config.createVars();
	const value = runningDurableObjectGeneration(generation);
	const continuations = Reflect.get(value, "rpcContinuations");
	assert.ok(continuations instanceof DurableObjectRpcContinuationStore);
	const target = new DisposableTarget();
	continuations.retain(encodeRpcValue(target));
	const onSleep = registration.definition.config.onSleep;
	assert.ok(onSleep);
	await onSleep({ vars: generation });
	assert.equal(continuations.size, 0);
	assert.equal(target.disposals, 1);
	const onDestroy = registration.definition.config.onDestroy;
	assert.ok(onDestroy);
	await onDestroy({ vars: generation });

	const destroyedGeneration = await registration.definition.config.createVars();
	const destroyedValue = runningDurableObjectGeneration(destroyedGeneration);
	const destroyedContinuations = Reflect.get(
		destroyedValue,
		"rpcContinuations",
	);
	assert.ok(
		destroyedContinuations instanceof DurableObjectRpcContinuationStore,
	);
	const destroyedTarget = new DisposableTarget();
	destroyedContinuations.retain(encodeRpcValue(destroyedTarget));
	await onDestroy({ vars: destroyedGeneration });
	assert.equal(destroyedContinuations.size, 0);
	assert.equal(destroyedTarget.disposals, 1);
});
