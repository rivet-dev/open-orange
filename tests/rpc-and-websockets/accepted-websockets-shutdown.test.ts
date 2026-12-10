import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import {
	openWebSocket,
	startOrangeDev,
	withDeadline,
	withOrangeDev,
	type ClientWebSocket,
} from "../harness/orange-dev.js";
import {
	pastSleepTimeoutMs,
	socketUrl,
	ask,
	closeOf,
	withProject,
	logs,
} from "./accepted-websockets-helpers.js";

// Each client reconnects when its socket closes. Spread closes keep them from all reconnecting at once.
test("a stopping runtime closes accepted WebSockets with 1012, spread over a window", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const sockets: ClientWebSocket[] = [];
		for (let batch = 0; batch < 15; batch++) {
			sockets.push(
				...(await Promise.all(
					Array.from({ length: 20 }, (_, index) =>
						openWebSocket(socketUrl(dev, `drain-${batch % 10}`, `s${batch}-${index}`)),
					),
				)),
			);
		}
		const closes = sockets.map((socket) =>
			closeOf(socket).then((close) => ({ ...close, at: Date.now() })),
		);
		await dev.close();
		const results = await withDeadline(Promise.all(closes), "the closes", 30_000);
		assert.deepEqual(
			[...new Set(results.map((close) => `${close.code} ${close.reason}`))],
			["1012 Service Restart"],
		);
		const times = results.map((close) => close.at).sort((left, right) => left - right);
		const spread = times.at(-1)! - times[0]!;
		// 300 sockets drain over a 3 second window.
		assert.ok(spread >= 1_500, `all 300 sockets closed within ${spread} ms`);
	}, logs);
});

// The drain covers only sockets from ctx.acceptWebSocket(). Standard sockets close at once.
test("a stopping runtime with only standard WebSockets closes them at once", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const sockets: ClientWebSocket[] = [];
		for (let batch = 0; batch < 15; batch++) {
			sockets.push(
				...(await Promise.all(
					Array.from({ length: 20 }, (_, index) =>
						openWebSocket(`${socketUrl(dev, `standard-${batch % 10}`, `s${batch}-${index}`)}&mode=standard`),
					),
				)),
			);
		}
		const closes = sockets.map((socket) =>
			closeOf(socket).then((close) => ({ ...close, at: Date.now() })),
		);
		const stopping = Date.now();
		await dev.close();
		const stopMs = Date.now() - stopping;
		const results = await withDeadline(Promise.all(closes), "the closes", 30_000);
		assert.deepEqual(
			[...new Set(results.map((close) => `${close.code} ${close.reason}`))],
			["1012 Service Restart"],
		);
		const times = results.map((close) => close.at).sort((left, right) => left - right);
		const spread = times.at(-1)! - times[0]!;
		assert.ok(spread < 1_000, `300 standard sockets closed over ${spread} ms, so the stop waited on a drain`);
		assert.ok(times[0]! - stopping < 1_000, `the first standard socket closed ${times[0]! - stopping} ms after the stop began (stop took ${stopMs} ms)`);
	}, logs);
});

test("a runner restart closes an accepted WebSocket, and a reconnect finds the object's storage", { timeout: 180_000 }, async () => {
	await withProject(async (project) => {
		let dev = await startOrangeDev(project.directory, "wrangler.jsonc", logs);
		try {
			const socket = await openWebSocket(socketUrl(dev, "restart", "ann"));
			const first = await ask(socket, "before");
			await delay(pastSleepTimeoutMs);
			let closedEarly = false;
			const closed = closeOf(socket).then((close) => {
				closedEarly = true;
				return close;
			});
			assert.equal((await ask(socket, "still open")).count, 2);
			assert.equal(closedEarly, false);

			await dev.kill();
			const close = await withDeadline(closed, "the client's close after a crash", 60_000);
			assert.notEqual(close.code, 1000, `a crash reported a clean close: ${close.code}`);

			dev = await startOrangeDev(project.directory, "wrangler.jsonc", logs);
			const again = await openWebSocket(socketUrl(dev, "restart", "ann"));
			const reply = await ask(again, "after");
			assert.notEqual(reply.boot, first.boot);
			assert.equal(reply.count, 3, "storage did not survive the restart");
			assert.equal(reply.everyone, 1, "the dead socket came back");
		} finally {
			await dev.close();
		}
	});
});
