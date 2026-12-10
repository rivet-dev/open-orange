import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import {
	openWebSocket,
	waitFor,
	withDeadline,
	withOrangeDev,
} from "../harness/orange-dev.js";
import {
	socketUrl,
	ask,
	sleeps,
	waitForSleep,
	hibernations,
	waitForHibernations,
	closeOf,
	logs,
} from "./accepted-websockets-helpers.js";

// Cloudflare hibernates an object only when no setTimeout() or setInterval() callback is pending.
// https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/
test("a pending timer keeps an idle object from hibernating until the timer runs", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const socket = await openWebSocket(socketUrl(dev, "timer", "ann"));
		// The object arms a 14 second timer, which writes the instance's boot ID to storage.
		const armed = await ask(socket, "arm-timer");
		// Past the 14 second timer, and so past the 10 second idle timeout.
		await delay(17_000);
		const afterTimer = await ask(socket, "check");
		assert.equal(afterTimer.boot, armed.boot, "the object hibernated with a timer pending");
		assert.equal(afterTimer.timerFiredBy, armed.boot, "the timer did not run in the live instance");

		await waitForHibernations(dev, hibernations(dev));
		const woken = await ask(socket, "after");
		assert.notEqual(woken.boot, armed.boot, "the object did not hibernate after its timer ran");
	}, logs);
});

// Measured on `wrangler dev` 4.129: an object with no WebSocket and a 25 second setTimeout() ran
// the timer in the same instance, and was gone 15 seconds later.
test("a pending timer of an object with no WebSocket runs in the instance that set it", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const text = async (path: string): Promise<string> => await (await fetch(`${dev.origin}${path}?room=no-socket`)).text();
		const armed = await text("/arm-timer");
		// Past the 14 second timer, and so past the 10 second idle timeout.
		await delay(17_000);
		assert.equal(await text("/timer-fired-by"), armed, "the timer did not run in the instance that set it");
		assert.equal(await text("/boot"), armed, "the object was replaced while its timer was pending");
		const sleepsBefore = sleeps(dev);

		// With no accepted socket, the idle object sleeps with its actor.
		await waitForSleep(dev, sleepsBefore);
		assert.notEqual(await text("/boot"), armed, "the object did not sleep after its timer ran");
	}, logs);
});

// In workerd, node:timers and node:timers/promises run on the global timers, so their timers keep
// an object awake too.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/node/internal/internal_timers.ts#L30-L52
test("a pending node:timers or node:timers/promises timer of an object with no WebSocket runs in the instance that set it", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const kinds = ["callback", "promise", "interval"];
		const text = async (kind: string, path: string): Promise<string> =>
			await (await fetch(`${dev.origin}${path}?room=node-${kind}&kind=${kind}`)).text();
		const armed = await Promise.all(kinds.map((kind) => text(kind, "/arm-node-timer")));
		// Past the 14 second timers, and so past the 10 second idle timeout.
		await delay(17_000);
		for (const [index, kind] of kinds.entries()) {
			assert.equal(await text(kind, "/timer-fired-by"), armed[index], `the ${kind} timer did not run in the instance that set it`);
			assert.equal(await text(kind, "/boot"), armed[index], `the object was replaced while its ${kind} timer was pending`);
		}
	}, logs);
});

// Workerd cancels the timers of an object that ctx.abort() reset, so they never run against it.
// https://github.com/cloudflare/workerd/blob/b73ce3ae105c35bafaaad864095079524573a465/src/workerd/io/io-context.c%2B%2B#L344-L361
test("after ctx.abort() resets an object, the old instance's setInterval() stops", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const socket = await openWebSocket(socketUrl(dev, "reset-interval", "ann"));
		const armed = await ask(socket, "log-ticks");
		const ticks = (): number => dev.output().split(`tick from ${armed.boot}`).length - 1;
		await waitFor("the interval's first tick", () => ticks() > 0);
		const closed = closeOf(socket);
		socket.send("abort");
		await withDeadline(closed, "the reset's close");
		const afterReset = ticks();
		// Ten periods of the 200 ms interval.
		await delay(2_000);
		assert.equal(ticks(), afterReset, "the reset object's interval still runs");
	}, logs);
});

// Workerd's unref() does not let an object hibernate. `wrangler dev` 4.129 kept an object with an
// unref()'d 60 second timer alive, and ran the timer in the same instance.
test("an unref()'d timer of the Worker keeps an idle object from hibernating until the timer runs", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const socket = await openWebSocket(socketUrl(dev, "unref-timer", "ann"));
		const armed = await ask(socket, "arm-unref-timer");
		// Past the 14 second timer, and so past the 10 second idle timeout.
		await delay(17_000);
		const afterTimer = await ask(socket, "check");
		assert.equal(afterTimer.boot, armed.boot, "the object hibernated with an unref()'d timer pending");
		assert.equal(afterTimer.timerFiredBy, armed.boot, "the timer did not run in the live instance");

		await waitForHibernations(dev, hibernations(dev));
		const woken = await ask(socket, "after");
		assert.notEqual(woken.boot, armed.boot, "the object did not hibernate after its timer ran");
	}, logs);
});

// Measured on `wrangler dev` 4.129: an object with an open outbound WebSocket did not hibernate in
// 45 seconds, and one with a 25 second request that nothing awaited hibernated only after the
// response.
test("an open outbound WebSocket or a fetch() in flight keeps an idle object from hibernating", { timeout: 120_000 }, async () => {
	const peer = createServer((_request, response) => {
		// Longer than the 10 second idle timeout.
		setTimeout(() => response.end("slow"), 14_000);
	});
	await new Promise<void>((resolveListen) => peer.listen(0, "127.0.0.1", resolveListen));
	const address = peer.address();
	assert.ok(address !== null && typeof address !== "string");
	try {
		await withOrangeDev("accepted-websockets", async (dev) => {
			const connected = await openWebSocket(socketUrl(dev, "outbound-socket", "ann"));
			const requesting = await openWebSocket(socketUrl(dev, "outbound-fetch", "ann"));
			const [opened, requested] = await Promise.all([
				// The peer is a standard WebSocket of another object.
				ask(connected, `open-outbound ${dev.origin.replace("http", "ws")}/socket?room=outbound-peer&mode=standard`),
				ask(requesting, `fetch-unawaited http://127.0.0.1:${address.port}/slow`),
			]);
			// Past the 10 second idle timeout, and before the peer's 14 second response.
			await delay(12_500);
			assert.equal((await ask(connected, "check")).boot, opened.boot, "the object hibernated with an outbound WebSocket open");
			assert.equal((await ask(requesting, "check")).boot, requested.boot, "the object hibernated with a request in flight");

			// The object closes its outbound WebSocket, and the response arrives.
			const hibernationsBefore = hibernations(dev);
			await ask(connected, "close-outbound");
			await waitForHibernations(dev, hibernationsBefore, 2);
			assert.notEqual((await ask(connected, "after")).boot, opened.boot, "the object did not hibernate after its outbound WebSocket closed");
			const afterResponse = await ask(requesting, "after");
			assert.notEqual(afterResponse.boot, requested.boot, "the object did not hibernate after the response");
			assert.equal(afterResponse.fetchDoneBy, requested.boot, "the response did not reach the live instance");
		}, logs);
	} finally {
		await new Promise((resolveClose) => peer.close(resolveClose));
	}
});
