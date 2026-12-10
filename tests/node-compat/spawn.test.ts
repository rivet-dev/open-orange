import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request as createHttpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { RuntimeDiagnosticMessage } from "../../packages/runtime-node/src/process-protocol.js";
import { bundleWorker } from "../../src/build/bundle-worker.js";
import { spawnTestRuntime } from "../harness/runtime.js";

const workerEntrypoint = new URL(
	"../../src/build/fixtures/basic-worker.ts",
	import.meta.url,
).pathname;

test("runs a Worker in a dedicated HTTP-owning child process", async () => {
	const directory = await mkdtemp(join(tmpdir(), "open-orange-runtime-"));
	let runtime: Awaited<ReturnType<typeof spawnTestRuntime>> | undefined;
	try {
		const bundle = await bundleWorker({
			entrypoint: workerEntrypoint,
			outputPath: join(directory, "worker.mjs"),
		});
		runtime = await spawnTestRuntime({
			bindingConfigurations: [],
			builtAt: new Date("2026-09-04T12:00:00.000Z"),
			bundlePath: bundle.outputPath,
			deploymentIdentity: "runtime-test",
			host: "0.0.0.0",
			normalizedConfiguration: "{}",
			port: 0,
			projectRoot: directory,
			rivetNamespace: "openorange_runtime_test",
			rivetStoragePath: join(directory, "rivetkit"),
		});
		const response = await fetch(
			`http://127.0.0.1:${runtime.port}/from-child`,
		);
		assert.equal(response.status, 200);
		assert.equal(await response.text(), "/from-child");
		assert.deepEqual(await runtime.stop(), {
			code: 0,
			reason: "parent",
			signal: null,
		});
		runtime = undefined;
	} finally {
		await runtime?.stop();
		await rm(directory, { force: true, recursive: true });
	}
});

test("streams request and response bodies across the runtime process", async () => {
	const directory = await mkdtemp(join(tmpdir(), "open-orange-runtime-"));
	let runtime: Awaited<ReturnType<typeof spawnTestRuntime>> | undefined;
	try {
		const bundle = await bundleWorker({
			entrypoint: workerEntrypoint,
			outputPath: join(directory, "worker.mjs"),
		});
		runtime = await spawnTestRuntime({
			bindingConfigurations: [],
			builtAt: new Date("2026-09-04T12:00:00.000Z"),
			bundlePath: bundle.outputPath,
			deploymentIdentity: "runtime-stream-test",
			host: "0.0.0.0",
			normalizedConfiguration: "{}",
			port: 0,
			projectRoot: directory,
			rivetNamespace: "openorange_runtime_stream_test",
			rivetStoragePath: join(directory, "rivetkit"),
		});
		const origin = `http://127.0.0.1:${runtime.port}`;

		const response = await fetch(`${origin}/response-stream`, {
			signal: AbortSignal.timeout(2_000),
		});
		assert.ok(response.body);
		const responseReader = response.body.getReader();
		const firstResponseChunk = await responseReader.read();
		assert.equal(
			new TextDecoder().decode(firstResponseChunk.value),
			"first",
		);
		await responseReader.cancel();

		const echoed = Promise.withResolvers<string>();
		const outgoing = createHttpRequest(
			`${origin}/request-stream`,
			{ method: "POST" },
			(incoming) => {
				const chunks: Uint8Array[] = [];
				incoming.on("data", (chunk: Uint8Array) => chunks.push(chunk));
				incoming.once("end", () => {
					echoed.resolve(Buffer.concat(chunks).toString());
				});
			},
		);
		outgoing.once("error", echoed.reject);
		outgoing.write("request-first");
		const requestTimeout = setTimeout(() => {
			echoed.reject(new Error("Streaming request response timed out"));
		}, 2_000);
		try {
			assert.equal(await echoed.promise, "request-first");
		} finally {
			clearTimeout(requestTimeout);
			outgoing.end();
		}
	} finally {
		await runtime?.stop();
		await rm(directory, { force: true, recursive: true });
	}
});

test("reports request and background errors to the parent", async () => {
	const directory = await mkdtemp(join(tmpdir(), "open-orange-runtime-"));
	let runtime: Awaited<ReturnType<typeof spawnTestRuntime>> | undefined;
	let nextDiagnostic = Promise.withResolvers<RuntimeDiagnosticMessage>();
	try {
		const bundle = await bundleWorker({
			entrypoint: workerEntrypoint,
			outputPath: join(directory, "worker.mjs"),
		});
		runtime = await spawnTestRuntime({
			bindingConfigurations: [],
			builtAt: new Date("2026-09-04T12:00:00.000Z"),
			bundlePath: bundle.outputPath,
			deploymentIdentity: "runtime-test",
			host: "0.0.0.0",
			normalizedConfiguration: "{}",
			onDiagnostic(diagnostic): void {
				nextDiagnostic.resolve(diagnostic);
			},
			port: 0,
			projectRoot: directory,
			rivetNamespace: "openorange_runtime_test",
			rivetStoragePath: join(directory, "rivetkit"),
		});

		const failedResponse = await fetch(
			`http://127.0.0.1:${runtime.port}/error`,
		);
		assert.equal(failedResponse.status, 500);
		assert.deepEqual(
			{
				message: (await nextDiagnostic.promise).message,
				type: (await nextDiagnostic.promise).type,
			},
			{ message: "fixture request failure", type: "request-error" },
		);

		nextDiagnostic = Promise.withResolvers<RuntimeDiagnosticMessage>();
		const backgroundResponse = await fetch(
			`http://127.0.0.1:${runtime.port}/background`,
		);
		assert.equal(backgroundResponse.status, 200);
		assert.deepEqual(
			{
				message: (await nextDiagnostic.promise).message,
				type: (await nextDiagnostic.promise).type,
			},
			{ message: "fixture background failure", type: "background-error" },
		);

		nextDiagnostic = Promise.withResolvers<RuntimeDiagnosticMessage>();
		const unhandledResponse = await fetch(
			`http://127.0.0.1:${runtime.port}/unhandled-rejection`,
		);
		assert.equal(unhandledResponse.status, 200);
		assert.deepEqual(
			{
				message: (await nextDiagnostic.promise).message,
				type: (await nextDiagnostic.promise).type,
			},
			{ message: "fixture unhandled rejection", type: "background-error" },
		);

		nextDiagnostic = Promise.withResolvers<RuntimeDiagnosticMessage>();
		const uncaughtResponse = await fetch(
			`http://127.0.0.1:${runtime.port}/uncaught-exception`,
		);
		assert.equal(uncaughtResponse.status, 200);
		const uncaught = await Promise.race([
			nextDiagnostic.promise,
			runtime.waitForExit(),
		]);
		assert.ok("type" in uncaught, `runtime exited: ${JSON.stringify(uncaught)}`);
		assert.deepEqual(
			{ message: uncaught.message, type: uncaught.type },
			{ message: "fixture uncaught exception", type: "background-error" },
		);
		assert.equal(
			await (
				await fetch(`http://127.0.0.1:${runtime.port}/still-running`)
			).text(),
			"/still-running",
		);
	} finally {
		await runtime?.stop();
		await rm(directory, { force: true, recursive: true });
	}
});

test("reports signal-driven shutdown", async () => {
	const directory = await mkdtemp(join(tmpdir(), "open-orange-runtime-"));
	let runtime: Awaited<ReturnType<typeof spawnTestRuntime>> | undefined;
	try {
		const bundle = await bundleWorker({
			entrypoint: workerEntrypoint,
			outputPath: join(directory, "worker.mjs"),
		});
		runtime = await spawnTestRuntime({
			bindingConfigurations: [],
			builtAt: new Date("2026-09-04T12:00:00.000Z"),
			bundlePath: bundle.outputPath,
			deploymentIdentity: "runtime-test",
			host: "0.0.0.0",
			normalizedConfiguration: "{}",
			port: 0,
			projectRoot: directory,
			rivetNamespace: "openorange_runtime_test",
			rivetStoragePath: join(directory, "rivetkit"),
		});
		assert.equal(runtime.signal("SIGTERM"), true);
		assert.deepEqual(await runtime.waitForExit(), {
			code: 0,
			reason: "SIGTERM",
			signal: null,
		});
		runtime = undefined;
	} finally {
		await runtime?.stop();
		await rm(directory, { force: true, recursive: true });
	}
});

test("reports startup failures before readiness", async () => {
	await assert.rejects(
		spawnTestRuntime({
			bindingConfigurations: [],
			builtAt: new Date("2026-09-04T12:00:00.000Z"),
			bundlePath: "/definitely/missing/open-orange-worker.mjs",
			deploymentIdentity: "runtime-test",
			host: "0.0.0.0",
			normalizedConfiguration: "{}",
			port: 0,
			projectRoot: process.cwd(),
			rivetNamespace: "openorange_runtime_test",
			rivetStoragePath: join(process.cwd(), ".open-orange", "rivetkit-test"),
		}),
		/ENOENT|no such file/i,
	);
});
