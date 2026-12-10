import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import {
	collectMessages,
	openWebSocket,
	waitFor,
	withDeadline,
	withOrangeDev,
	type ClientWebSocket,
} from "../harness/orange-dev.js";
import {
	socketUrl,
	ask,
	sleeps,
	hibernations,
	waitForHibernations,
	closeOf,
	logs,
} from "./accepted-websockets-helpers.js";

// Workerd drops an idle object after 10 seconds and keeps its accepted sockets. The next message
// constructs a new instance, which sees the sockets with their tags and attachments.
test("an idle object hibernates under an open accepted WebSocket, and its next message builds a new instance", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const socket = await openWebSocket(socketUrl(dev, "idle", "ann"));
		let closed = false;
		socket.once("close", () => {
			closed = true;
		});
		const first = await ask(socket, "one");
		await delay(2_000);
		const soon = await ask(socket, "two");
		assert.equal(soon.boot, first.boot, "the object hibernated before its idle timeout");
		assert.equal(soon.messages, 2);
		const sleepsBefore = sleeps(dev);
		await waitForHibernations(dev, hibernations(dev));
		assert.equal(closed, false, dev.output());

		const woken = await ask(socket, "three");
		assert.notEqual(woken.boot, first.boot, "the idle object did not hibernate");
		assert.equal(woken.messages, 1, "the new instance kept the old instance's memory");
		assert.equal(woken.constructedWith, 1, "the constructor did not see the open socket");
		assert.equal(woken.count, 3, "storage did not survive the hibernation");
		assert.equal(woken.attachment, "ann");
		assert.deepEqual(woken.tags, ["ann", "everyone"]);
		assert.equal(woken.everyone, 1);
		assert.equal(sleeps(dev), sleepsBefore, "the actor slept and closed its sockets");

		const pong = collectMessages(socket, 1);
		socket.send("ping");
		assert.deepEqual(await withDeadline(pong, "auto-response"), ["pong"]);
		const after = await ask(socket, "four");
		assert.equal(after.count, 4, "the auto-response reached the handler");
		assert.equal(after.boot, woken.boot);
	}, logs);
});

// Workerd answers an auto-response in its hibernation manager. It doesn't wake a hibernated
// object, and it doesn't restart the idle timer of an awake one.
test("auto-responses don't keep an object awake or wake a hibernated one", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const socket = await openWebSocket(socketUrl(dev, "pings", "ann"));
		const first = await ask(socket, "one");
		const ping = async (): Promise<number> => {
			const pong = collectMessages(socket, 1);
			const sentAt = Date.now();
			socket.send("ping");
			assert.deepEqual(await withDeadline(pong, "auto-response"), ["pong"]);
			return sentAt;
		};
		// A ping every 2 seconds, for longer than the 10 second idle timeout.
		let lastPing = 0;
		for (let index = 0; index < 8; index++) {
			await delay(2_000);
			lastPing = await ping();
		}
		// Time for a wake by the last ping to build an instance before the next message.
		await delay(1_500);
		const askedAt = Date.now();
		const woken = await ask(socket, "two");
		assert.notEqual(woken.boot, first.boot, "the pings kept the object awake");
		assert.ok(woken.bornAt >= askedAt, "a ping woke the hibernated object");
		assert.equal(woken.count, 2, "a ping reached the handler");
		assert.ok(woken.autoResponseAt !== null, "the new instance lost the auto-response timestamp");
		assert.ok(
			woken.autoResponseAt >= lastPing && woken.autoResponseAt <= askedAt,
			`the auto-response timestamp ${woken.autoResponseAt} is not the last ping's (${lastPing})`,
		);

		// While the object is awake, a ping still answers and updates the timestamp.
		const awakePing = await ping();
		const awake = await ask(socket, "three");
		assert.equal(awake.boot, woken.boot);
		assert.ok(awake.autoResponseAt !== null && awake.autoResponseAt >= awakePing);
	}, logs);
});

// Workerd sends an auto-response only while the socket's outgoing half is open.
// https://github.com/cloudflare/workerd/blob/80c80a712532b012cbeaef4d08ff6ab15407e960/src/workerd/io/legacy-hibernation-manager.c%2B%2B#L347-L368
test("no auto-response answers a ping after the object closed its socket", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const socket = await openWebSocket(socketUrl(dev, "closed-ping", "ann"));
		await ask(socket, "hello");
		const received: string[] = [];
		socket.on("message", (data: unknown) => received.push(String(data)));
		const closed = closeOf(socket);
		// The object closes the socket as soon as it gets "close-me". The ping arrives after that.
		socket.send("close-me");
		socket.send("ping");
		assert.equal((await withDeadline(closed, "the close")).code, 4001);
		await delay(1_000);
		assert.deepEqual(received, [], "a ping got an answer after the object closed its socket");
	}, logs);
});

test("overlapping accepted WebSockets on one object see only their own attachment and tags", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const names = ["ann", "bob", "cid", "dee"];
		const sockets = await Promise.all(names.map((name) => openWebSocket(socketUrl(dev, "overlap", name))));
		const check = async (open: number): Promise<void> => {
			const replies = await Promise.all(sockets.slice(0, open).map((socket, index) => ask(socket, names[index]!)));
			for (const [index, reply] of replies.entries()) {
				assert.equal(reply.attachment, names[index]);
				assert.deepEqual(reply.tags, [names[index], "everyone"]);
				assert.equal(reply.sameName, 1);
				assert.equal(reply.everyone, open);
			}
		};
		const before = await ask(sockets[0]!, "boot");
		await check(4);
		await waitForHibernations(dev, hibernations(dev));
		// Four messages arrive at the hibernated object at once. One new instance serves them all.
		const woken = await Promise.all(sockets.map((socket, index) => ask(socket, names[index]!)));
		assert.equal(new Set(woken.map((reply) => reply.boot)).size, 1, "a wake built more than one instance");
		assert.notEqual(woken[0]!.boot, before.boot, "the idle object did not hibernate");
		assert.deepEqual(woken.map((reply) => reply.constructedWith), [4, 4, 4, 4]);
		await check(4);
		const closed = closeOf(sockets[3]!);
		sockets[3]!.close(1000, "done");
		await closed;
		await waitFor(
			"the closed socket leaving getWebSockets()",
			async () => (await ask(sockets[0]!, "count")).everyone === 3,
			20_000,
		);
		await check(3);
	}, logs);
});

// Measured with 1,000 rooms: 84 KB of heap for each room with Node.js's built-in WebSocket on the
// connection from the Worker to the object, and 52 KB with the `ws` package.
test("each connected, hibernated room holds less than 65 KB of runtime heap", { timeout: 180_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const sockets: ClientWebSocket[] = [];
		const openRooms = async (from: number, count: number): Promise<void> => {
			for (let index = from; index < from + count; index += 50) {
				sockets.push(
					...(await Promise.all(
						Array.from({ length: Math.min(50, from + count - index) }, (_, offset) =>
							openWebSocket(socketUrl(dev, `heap-${index + offset}`, "ann")),
						),
					)),
				);
			}
		};
		try {
			// The first rooms pay for what the runtime loads once.
			await openRooms(0, 50);
			await waitForHibernations(dev, 0, 50);
			const before = await dev.runtimeHeapUsed();
			await openRooms(50, 300);
			await waitForHibernations(dev, 50, 300);
			const perRoom = ((await dev.runtimeHeapUsed()) - before) / 300;
			assert.equal(sockets.filter((socket) => socket.readyState === 1).length, 350);
			assert.ok(perRoom < 65 * 1024, `each room holds ${Math.round(perRoom / 1024)} KB of heap`);
		} finally {
			for (const socket of sockets) socket.terminate();
		}
	}, {
		...logs,
		environment: { NODE_OPTIONS: "--inspect-port=0" },
	});
});
