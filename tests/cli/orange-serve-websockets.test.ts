import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
	connect,
	createServer,
	type AddressInfo,
	type Socket,
} from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
	collectMessages,
	copyProject,
	openWebSocket,
	repositoryRoot,
	withDeadline,
	type ClientWebSocket,
} from "../harness/orange-dev.js";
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

// One Engine serves the file's tests, and each test runs in a Rivet namespace of its own. A test
// that stops or restarts the Engine, or needs the `default` namespace, starts an Engine of its own.
let engine: StandaloneEngine;
before(async () => {
	engine = await startStandaloneEngine();
});
after(async () => {
	await engine?.stop();
});

test("orange serve pings an idle WebSocket, and the pings neither reach its object nor keep it awake", { timeout: 180_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "accepted-websockets"));
	let child: ChildProcess | undefined;
	try {
		const port = await freePort();
		const serve = await startServe(project.directory, namespace.endpoint, port);
		child = serve.child;
		const origin = `http://127.0.0.1:${port}`;
		const socket = await openWebSocket(`${origin}/socket?room=idle&name=idle`);
		const closed = new Promise<void>((resolveClose) => socket.once("close", () => resolveClose()));
		await withDeadline(
			new Promise<void>((resolvePing) => socket.once("ping", () => resolvePing())),
			"a ping from orange serve",
			45_000,
		);

		// The fixture counts each webSocketMessage, so a ping or its pong would raise the count.
		const replies = collectMessages(socket, 1);
		socket.send("first");
		const [reply] = await withDeadline(replies, "the reply");
		const { boot, count } = JSON.parse(String(reply)) as { boot: string; count: number };
		assert.equal(count, 1, serve.output());

		socket.close(1000, "done");
		await withDeadline(closed, "the close");
		// Past Orange's 10 second sleep timeout, with a margin.
		await delay(16_000);
		const bootAfter = await (await fetch(`${origin}/boot?room=idle`)).text();
		assert.notEqual(bootAfter, boot, "the object stayed awake after its last socket closed");
	} finally {
		if (child !== undefined) {
			const exit = exited(child);
			child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => child?.kill("SIGKILL"));
		}
		await project.dispose();
	}
});

test("orange serve delivers 1006 for a client that is gone, and its object sleeps, while a live client stays connected", { timeout: 240_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "accepted-websockets"));
	let child: ChildProcess | undefined;
	try {
		const port = await freePort();
		const serve = await startServe(project.directory, namespace.endpoint, port);
		child = serve.child;
		const origin = `http://127.0.0.1:${port}`;
		const boot = async (room: string) => await (await fetch(`${origin}/boot?room=${room}`)).text();
		const closedIn = async (room: string) =>
			(await (await fetch(`${origin}/closed?room=${room}`)).json()) as { code: number; reason: string }[];
		const abnormal = [{ code: 1006, name: "client", reason: "WebSocket disconnected without sending Close frame." }];
		// Reading a room counts as activity, so these stop as soon as the close is there.
		const waitForClose = async (room: string, within: number) => {
			const deadline = Date.now() + within;
			while ((await closedIn(room)).length === 0) {
				assert.ok(Date.now() < deadline, `${room} got no webSocketClose\n${serve.output()}`);
				await delay(1_000);
			}
			return await closedIn(room);
		};

		const live = await openWebSocket(`${origin}/socket?room=live&name=client`);
		const liveBoot = await boot("live");

		// The connection ends with no close frame, as when a client process dies.
		const killed = await openWebSocket(`${origin}/socket?room=killed&name=client`);
		const killedBoot = await boot("killed");
		const killedClosed = new Promise<void>((resolveClose) => killed.once("close", () => resolveClose()));
		killed.terminate();
		await withDeadline(killedClosed, "the local close");
		assert.deepEqual(await waitForClose("killed", 15_000), abnormal);

		// The connection stays up, but nothing answers: a client that lost the network.
		const WebSocketClient = createRequire(import.meta.url)("ws") as new (
			url: string,
			options: { autoPong: boolean },
		) => ClientWebSocket;
		const silent = new WebSocketClient(`ws://127.0.0.1:${port}/socket?room=silent&name=client`, { autoPong: false });
		await withDeadline(new Promise<void>((resolveOpen) => silent.once("open", () => resolveOpen())), "the silent open");
		const silentBoot = await boot("silent");
		assert.deepEqual(await waitForClose("silent", 120_000), abnormal);

		// Past Orange's 10 second sleep timeout, with a margin. Neither room has been read since its close.
		await delay(16_000);
		assert.notEqual(await boot("killed"), killedBoot, "the object stayed awake after its killed client");
		assert.notEqual(await boot("silent"), silentBoot, "the object stayed awake after its silent client");

		// The live client answered every ping, so it kept its socket. Its idle object hibernated, as on
		// Cloudflare, so the message reaches a new instance.
		const replies = collectMessages(live, 1);
		live.send("still here");
		const [reply] = await withDeadline(replies, "the live reply");
		assert.notEqual((JSON.parse(String(reply)) as { boot: string }).boot, liveBoot);
		assert.deepEqual(await closedIn("live"), []);
		silent.terminate();
		live.close(1000, "done");
	} finally {
		if (child !== undefined) {
			const exit = exited(child);
			child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => child?.kill("SIGKILL"));
		}
		await project.dispose();
	}
});

// A deploy stops the old runner with SIGTERM while the Engine stays up.
test("a deploy closes an accepted WebSocket, and a reconnect through the new runner finds the object's storage", { timeout: 180_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "accepted-websockets"));
	const running: ChildProcess[] = [];
	let silent: Socket | undefined;
	const ask = async (socket: ClientWebSocket, message: string): Promise<{ boot: string; count: number; everyone: number }> => {
		const replies = collectMessages(socket, 1);
		socket.send(message);
		const [reply] = await withDeadline(replies, `reply to ${message}`);
		return JSON.parse(String(reply)) as { boot: string; count: number; everyone: number };
	};
	try {
		const firstPort = await freePort();
		const first = await startServe(project.directory, namespace.endpoint, firstPort);
		running.push(first.child);
		const socket = await openWebSocket(`http://127.0.0.1:${firstPort}/socket?room=deploy&name=ann`);
		const before = await ask(socket, "before");
		const closed = new Promise<{ code: number; reason: string }>((resolveClose) => {
			socket.once("close", (code: unknown, reason: unknown) => resolveClose({ code: Number(code), reason: String(reason) }));
		});
		// A client that never answers the close can't hold up the old runner's exit.
		silent = await new Promise<Socket>((resolveUpgrade, rejectUpgrade) => {
			const raw = connect(firstPort, "127.0.0.1", () => {
				raw.write(
					`GET /socket?room=deploy&name=silent HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
						`Sec-WebSocket-Key: ${Buffer.alloc(16, 1).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
				);
			});
			raw.once("data", (data: Buffer) => {
				if (data.toString().startsWith("HTTP/1.1 101")) resolveUpgrade(raw);
				else rejectUpgrade(new Error(data.toString()));
			});
			raw.once("error", rejectUpgrade);
		});
		const firstExit = exited(first.child);
		first.child.kill("SIGTERM");
		const close = await withDeadline(closed, "the client's close after a deploy", 60_000);
		assert.equal(close.code, 1012, `the client did not get a clean close: ${close.code} ${close.reason}`);
		// The object waits for the silent client for at most Rivet's sleep grace period, 15 s.
		await withDeadline(firstExit, "the old runner's exit", 30_000);

		const secondPort = await freePort();
		const second = await startServe(project.directory, namespace.endpoint, secondPort);
		running.push(second.child);
		const again = await openWebSocket(`http://127.0.0.1:${secondPort}/socket?room=deploy&name=ann`);
		const reply = await ask(again, "after");
		assert.notEqual(reply.boot, before.boot);
		assert.equal(reply.count, 2, "storage did not survive the deploy");
		assert.equal(reply.everyone, 1, "the dead socket came back");
	} finally {
		silent?.destroy();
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

// Rivet's gateway closes the socket with 1011 and a Rivet error, such as `ups.consumer_closed#<ray>`,
// when the Engine stops or the object's runner crashes.
test("when the Rivet Engine goes away, a Durable Object WebSocket closes with 1012 and no Rivet error", { timeout: 180_000 }, async () => {
	const engine = await startStandaloneEngine();
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "accepted-websockets"));
	let child: ChildProcess | undefined;
	try {
		const port = await freePort();
		const serve = await startServe(project.directory, engine.endpoint, port);
		child = serve.child;
		const closeOf = (socket: ClientWebSocket): Promise<{ code: number; reason: string }> =>
			new Promise((resolveClose) => {
				socket.once("close", (code: unknown, reason: unknown) => resolveClose({ code: Number(code), reason: String(reason) }));
			});
		const accepted = await openWebSocket(`http://127.0.0.1:${port}/socket?room=engine&name=ann`);
		const standard = await openWebSocket(`http://127.0.0.1:${port}/socket?room=engine&mode=standard`);
		const closes = Promise.all([closeOf(accepted), closeOf(standard)]);
		const replies = collectMessages(accepted, 1);
		accepted.send("hello");
		await withDeadline(replies, "the reply");

		await engine.stop();
		const restart = { code: 1012, reason: "Service Restart" };
		assert.deepEqual(await withDeadline(closes, "the clients' closes", 30_000), [restart, restart], serve.output());
	} finally {
		if (child !== undefined && child.exitCode === null && child.signalCode === null) {
			const exit = exited(child);
			child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => child?.kill("SIGKILL"));
		}
		await project.dispose();
		await engine.stop();
	}
});

// Rivet's gateway refuses a WebSocket by accepting it and closing it with 1011 and the Rivet error,
// such as `actor.not_found#<ray>`. Only an error that means the runner or the Engine went away is a
// restart. A client must not reconnect forever on any other error, and the ray ID finds the Engine's
// log line.
// https://github.com/rivet-dev/rivet/blob/cf8679c670bc1e0e22252a6daf0523b9a1771ed6/engine/packages/pegboard-gateway/src/routes.rs#L654-L690
test("a Rivet close reaches the Durable Object WebSocket client as 1012 when the Engine goes away, and unchanged with its ray ID otherwise", { timeout: 180_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "accepted-websockets"));
	const refusal = { code: 1011, reason: "actor.not_found#p2acxk5577tuk4vbe5ixduhevucl00" };
	const restart = { code: 1012, reason: "Service Restart" };
	const cases = [
		{ expected: refusal, sent: refusal },
		// An Engine that stops sends 1001 before 3.1.4, and 1012 since.
		{ expected: restart, sent: { code: 1001, reason: "ws.going_away" } },
		{ expected: restart, sent: { code: 1012, reason: "ws.going_away" } },
	];
	let sent = refusal;
	// The runtime reaches the Engine through this proxy, which closes each Durable Object WebSocket
	// as the gateway does. Other traffic passes through.
	const upstream = new URL(namespace.endpoint);
	const proxy = createServer((client) => {
		client.on("error", () => undefined);
		let head = Buffer.alloc(0);
		const readHead = (data: Buffer): void => {
			head = Buffer.concat([head, data]);
			const text = head.toString("latin1");
			if (!text.includes("\r\n\r\n")) return;
			client.off("data", readHead);
			if (/upgrade: websocket/i.test(text) && text.split("\r\n", 1)[0]?.includes("/__open-orange/durable-object/websocket")) {
				const key = /sec-websocket-key: *(\S+)/i.exec(text)?.[1] ?? "";
				const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
				const payload = Buffer.concat([Buffer.from([sent.code >> 8, sent.code & 0xff]), Buffer.from(sent.reason)]);
				// The gateway selects the first requested protocol that carries no token.
				const protocol = (/sec-websocket-protocol: *([^\r]*)/i.exec(text)?.[1] ?? "")
					.split(",")
					.map((entry) => entry.trim())
					.find((entry) => entry !== "" && !entry.startsWith("rivet_token."));
				client.write(
					"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
						`Sec-WebSocket-Accept: ${accept}\r\n${protocol === undefined ? "" : `Sec-WebSocket-Protocol: ${protocol}\r\n`}\r\n`,
				);
				client.write(Buffer.concat([Buffer.from([0x88, payload.length]), payload]));
				client.end();
				return;
			}
			const server = connect(Number(upstream.port), upstream.hostname);
			server.on("error", () => client.destroy());
			client.on("close", () => server.destroy());
			server.on("close", () => client.destroy());
			server.write(head);
			client.pipe(server);
			server.pipe(client);
		};
		client.on("data", readHead);
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	const proxyPort = (proxy.address() as AddressInfo).port;
	let serve: RunningServe | undefined;
	try {
		const port = await freePort();
		serve = await startServe(project.directory, `http://127.0.0.1:${proxyPort}`, port, { RIVET_NAMESPACE: namespace.name, RIVET_TOKEN: adminToken });
		for (const { expected, sent: close } of cases) {
			sent = close;
			const socket = await openWebSocket(`http://127.0.0.1:${port}/socket?room=refused&name=ann`);
			const closed = new Promise<{ code: number; reason: string }>((resolveClose) => {
				socket.once("close", (code: unknown, reason: unknown) => resolveClose({ code: Number(code), reason: String(reason) }));
			});
			assert.deepEqual(await withDeadline(closed, "the client's close", 30_000), expected, serve.output());
		}
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve?.child.kill("SIGKILL"));
		}
		proxy.close();
		await project.dispose();
	}
});
