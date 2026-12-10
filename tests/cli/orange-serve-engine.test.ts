import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { copyProject, repositoryRoot, withDeadline } from "../harness/orange-dev.js";
import { freePort } from "../harness/free-port.js";
import {
	adminToken,
	createNamespace,
	exited,
	startServe,
	startStandaloneEngine,
	type RunningServe,
	type StandaloneEngine,
} from "../harness/orange-serve.js";
import {
	greet,
	engineOutageFixture,
	getJson,
	stopChild,
} from "./orange-serve-helpers.js";

// One Engine serves the file's tests, and each test runs in a Rivet namespace of its own. A test
// that stops or restarts the Engine, or needs the `default` namespace, starts an Engine of its own.
let engine: StandaloneEngine;
before(async () => {
	engine = await startStandaloneEngine();
});
after(async () => {
	await engine?.stop();
});

test("orange serve keeps Durable Object state in the external Engine across a runner restart on an empty disk", async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	const running: ChildProcess[] = [];
	try {
		const firstPort = await freePort();
		const first = await startServe(project.directory, namespace.endpoint, firstPort);
		running.push(first.child);
		assert.deepEqual(await greet(first, firstPort, "alice"), { greeting: "Hello, alice!", visits: 1 });
		assert.deepEqual(await greet(first, firstPort, "alice"), { greeting: "Hello, alice!", visits: 2 });

		// The runner crashes and a new instance starts on another port with none of
		// the first instance's local files.
		const firstExit = exited(first.child);
		first.child.kill("SIGKILL");
		await firstExit;
		await rm(join(project.directory, ".open-orange"), { force: true, recursive: true });
		const secondPort = await freePort();
		const second = await startServe(project.directory, namespace.endpoint, secondPort);
		running.push(second.child);
		assert.deepEqual(await greet(second, secondPort, "alice"), { greeting: "Hello, alice!", visits: 3 });
	} finally {
		for (const child of running) {
			if (child.exitCode === null && child.signalCode === null) {
				const exit = exited(child);
				child.kill("SIGTERM");
				await withDeadline(exit, "orange serve stop", 15_000).catch(() => child.kill("SIGKILL"));
			}
		}
		await project.dispose();
	}
});

// The tests of this file share an Engine, so their isolation rests on namespaces, as two
// deployments on one Rivet cluster do.
test("two orange serve deployments in different namespaces of one Engine never see each other's Durable Object state", async () => {
	const [first, second] = [await createNamespace(engine), await createNamespace(engine)];
	// Each deployment builds into its own directory, as on two hosts.
	const projects = [
		await copyProject(join(repositoryRoot, "examples", "hello-durable-object")),
		await copyProject(join(repositoryRoot, "examples", "hello-durable-object")),
	];
	const running: ChildProcess[] = [];
	try {
		const [firstPort, secondPort] = [await freePort(), await freePort()];
		const firstServe = await startServe(projects[0]!.directory, first.endpoint, firstPort);
		running.push(firstServe.child);
		const secondServe = await startServe(projects[1]!.directory, second.endpoint, secondPort);
		running.push(secondServe.child);
		assert.deepEqual(await greet(firstServe, firstPort, "alice"), { greeting: "Hello, alice!", visits: 1 });
		assert.deepEqual(await greet(firstServe, firstPort, "alice"), { greeting: "Hello, alice!", visits: 2 });
		assert.deepEqual(await greet(secondServe, secondPort, "alice"), { greeting: "Hello, alice!", visits: 1 });
		assert.deepEqual(await greet(firstServe, firstPort, "alice"), { greeting: "Hello, alice!", visits: 3 });
	} finally {
		for (const child of running) {
			if (child.exitCode === null && child.signalCode === null) {
				const exit = exited(child);
				child.kill("SIGTERM");
				await withDeadline(exit, "orange serve stop", 15_000).catch(() => child.kill("SIGKILL"));
			}
		}
		for (const project of projects) await project.dispose();
	}
});

// Cloudflare retries a call that never reached its Durable Object, so a short outage does not
// fail requests. A call that the Engine refused never ran, so it runs once, and a fetch() with a
// stream body sends the whole body. The fixture's stub retries for up to 60 s, so the test does
// not depend on how fast the Engine restarts. A call whose retries run out fails with
// `retryable`, and so does a later call to the same object that is still retrying, which the
// object would hold behind the failed one forever.
// https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/
test("Durable Object calls made while the Rivet Engine restarts succeed once the Engine is back, and run once", { timeout: 180_000 }, async () => {
	const engine = await startStandaloneEngine();
	const project = await copyProject(engineOutageFixture);
	let child: ChildProcess | undefined;
	try {
		const port = await freePort();
		const serve = await startServe(project.directory, engine.endpoint, port);
		child = serve.child;
		const url = (path: string): string => `http://127.0.0.1:${port}${path}`;
		assert.deepEqual(await getJson(serve, port, "/visit/alice"), { visits: 1 });
		assert.deepEqual(await getJson(serve, port, "/visit/bob"), { visits: 1 });

		await engine.kill();
		const during = fetch(url("/visit/alice"));
		const echo = fetch(url("/echo/alice"), { body: "hello", method: "POST" });
		const givesUp = fetch(url("/give-up/bob"));
		// The calls must fail at least once before the Engine is back.
		await delay(1_000);
		await engine.restart();
		const gaveUp = await withDeadline(givesUp, "the calls that give up", 90_000);
		assert.deepEqual(await gaveUp.json(), [{ retryable: true }, { retryable: true }], serve.output());
		const response = await withDeadline(during, "the call made while the Engine was down", 90_000);
		assert.equal(response.status, 200, `${await response.clone().text()}\n${serve.output()}`);
		assert.deepEqual(await response.json(), { visits: 2 });
		const echoed = await withDeadline(echo, "the fetch() made while the Engine was down", 90_000);
		assert.equal(await echoed.text(), "echo 1: hello", serve.output());
		assert.deepEqual(await getJson(serve, port, "/visit/alice"), { visits: 3 });
		assert.deepEqual(await getJson(serve, port, "/visit/bob"), { visits: 2 });
	} finally {
		await stopChild(child);
		await project.dispose();
		await engine.stop();
	}
});

// A 503 from the object's own fetch() reached the object, so Orange never resends it.
test("a Durable Object whose fetch() answers 503 runs that fetch() once, and the caller gets the 503", { timeout: 180_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(engineOutageFixture);
	let child: ChildProcess | undefined;
	try {
		const port = await freePort();
		const serve = await startServe(project.directory, namespace.endpoint, port);
		child = serve.child;
		const response = await fetch(`http://127.0.0.1:${port}/unavailable/bob`);
		assert.equal(response.status, 503, serve.output());
		assert.equal(await response.text(), "busy after 1 fetches");
		assert.deepEqual(await getJson(serve, port, "/fetches/bob"), { fetches: 1 });
	} finally {
		await stopChild(child);
		await project.dispose();
	}
});

test("a D1 query reports the real failure when the database's actor can't be reached", { timeout: 180_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "d1-actor-failure"));
	// The runner reaches the Engine through this proxy, which can stop carrying data on the runner's
	// WebSocket. The Engine then has no runner to start actors on, and answers with a Rivet error.
	const webSockets = new Set<{ silent: boolean }>();
	const upstream = new URL(namespace.endpoint);
	const proxy = createServer((client) => {
		const server = connect(Number(upstream.port), upstream.hostname);
		const socket = { silent: false };
		client.once("data", (data) => {
			if (/upgrade: websocket/i.test(data.toString("latin1"))) webSockets.add(socket);
		});
		client.on("data", (data) => socket.silent || server.write(data));
		server.on("data", (data) => socket.silent || client.write(data));
		for (const side of [client, server]) {
			side.on("error", () => undefined);
			side.on("close", () => {
				client.destroy();
				server.destroy();
			});
		}
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	const proxyPort = (proxy.address() as AddressInfo).port;
	let serve: RunningServe | undefined;
	try {
		const port = await freePort();
		serve = await startServe(project.directory, `http://127.0.0.1:${proxyPort}`, port, { RIVET_NAMESPACE: namespace.name, RIVET_TOKEN: adminToken });
		assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "1");

		assert.notEqual(webSockets.size, 0);
		for (const socket of webSockets) socket.silent = true;
		const failure = await (await fetch(`http://127.0.0.1:${port}/`)).text();
		// Which Rivet error arrives depends on timing, so this checks that one is named.
		assert.match(failure, /^D1_ERROR: The D1 database could not answer \(status \d+\): [a-z_]+\.[a-z_]+: /);
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGKILL");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => undefined);
		}
		proxy.close();
		await project.dispose();
	}
});

test("orange serve keeps Durable Objects in RIVET_NAMESPACE when the endpoint names no namespace", async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	let serve: RunningServe | undefined;
	try {
		const host = new URL(namespace.endpoint).host;
		const authorization = `Bearer ${adminToken}`;
		const port = await freePort();
		serve = await startServe(project.directory, `http://${host}`, port, {
			RIVET_NAMESPACE: namespace.name,
			RIVET_TOKEN: adminToken,
		});
		assert.deepEqual(await greet(serve, port, "carol"), { greeting: "Hello, carol!", visits: 1 });

		const actorNames = async (namespace: string): Promise<string[]> => {
			const response = await fetch(`http://${host}/actors/names?namespace=${namespace}`, {
				headers: { authorization },
			});
			assert.equal(response.status, 200, await response.clone().text());
			return Object.keys(((await response.json()) as { names: Record<string, unknown> }).names);
		};
		const greeter = (await actorNames(namespace.name)).filter((name) => !name.startsWith("openorange:"));
		assert.notEqual(greeter.length, 0, "the Durable Object actor is in RIVET_NAMESPACE");
		for (const name of greeter) assert.ok(!(await actorNames("default")).includes(name), `${name} leaked into default`);
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve?.child.kill("SIGKILL"));
		}
		await project.dispose();
	}
});
