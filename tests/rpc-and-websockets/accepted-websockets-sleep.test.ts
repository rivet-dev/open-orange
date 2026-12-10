import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { openWebSocket, withDeadline, withOrangeDev } from "../harness/orange-dev.js";
import {
	pastSleepTimeoutMs,
	socketUrl,
	ask,
	sleeps,
	waitForSleep,
	closeOf,
	logs,
	boot,
} from "./accepted-websockets-helpers.js";

test("an object sleeps after a client closes its last accepted WebSocket", { timeout: 180_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const one = await openWebSocket(socketUrl(dev, "client-closes", "one"));
		const two = await openWebSocket(socketUrl(dev, "client-closes", "two"));
		const before = await ask(one, "hello");
		const closedOne = closeOf(one);
		one.close(1000, "done");
		await closedOne;
		const sleepsBefore = sleeps(dev);
		await delay(pastSleepTimeoutMs);
		assert.equal(sleeps(dev), sleepsBefore, "the actor slept with a socket open");
		assert.equal((await ask(two, "still here")).count, 2);

		const sleepsAtClose = sleeps(dev);
		const closedTwo = closeOf(two);
		two.close(1000, "done");
		await closedTwo;
		await waitForSleep(dev, sleepsAtClose);
		// webSocketClose runs for each socket with the client's code and reason.
		assert.deepEqual(await dev.json("/closed?room=client-closes"), [
			{ code: 1000, name: "one", reason: "done" },
			{ code: 1000, name: "two", reason: "done" },
		]);
		assert.notEqual(await boot(dev, "client-closes"), before.boot);
	}, logs);
});

// A separate project: this test must have no other object awake, because any object's sleep ends the wait.
test("an object sleeps after it closes its last accepted WebSocket", { timeout: 180_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const socket = await openWebSocket(socketUrl(dev, "object-closes", "three"));
		const opened = await ask(socket, "hello");
		const closedByObject = closeOf(socket);
		const sleepsAtObjectClose = sleeps(dev);
		await fetch(`${dev.origin}/close-all?room=object-closes`);
		assert.equal((await withDeadline(closedByObject, "the close")).code, 4000);
		await waitForSleep(dev, sleepsAtObjectClose);
		assert.notEqual(await boot(dev, "object-closes"), opened.boot);
		const closes = (await dev.json("/closed?room=object-closes")) as { name: string }[];
		assert.deepEqual(closes.map((close) => close.name), ["three"]);
	}, logs);
});

test("after the object closes its sockets, a slow close handler finishes and a throwing one doesn't stop its sleep", { timeout: 180_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const slow = await openWebSocket(socketUrl(dev, "handlers", "slow"));
		const throws = await openWebSocket(socketUrl(dev, "handlers", "throws"));
		const opened = await ask(slow, "hello");
		const closed = Promise.all([closeOf(slow), closeOf(throws)]);
		const sleepsAtClose = sleeps(dev);
		await fetch(`${dev.origin}/close-all?room=handlers`);
		await withDeadline(closed, "the closes");
		await waitForSleep(dev, sleepsAtClose);
		assert.notEqual(await boot(dev, "handlers"), opened.boot);
		const closes = (await dev.json("/closed?room=handlers")) as { name: string }[];
		assert.deepEqual(closes.map((close) => close.name), ["slow"]);
	}, logs);
});
