import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import {
	openWebSocket,
	repositoryRoot,
	waitFor,
	withOrangeDev,
} from "../harness/orange-dev.js";
import {
	socketUrl,
	ask,
	hibernations,
	logs,
} from "./accepted-websockets-helpers.js";

// RivetKit opens one gateway socket for each Durable Object WebSocket. Without its `ws` loader, it
// opens them with the global WebSocket, which is Orange's. Those sockets are not the Worker's.
test("when RivetKit cannot use `ws`, Orange warns once, and RivetKit's own sockets don't count as the object's WebSockets", { timeout: 120_000 }, async () => {
	const preload = join(repositoryRoot, "tests", "fixtures", "rivetkit-without-ws", "preload.cjs");
	await withOrangeDev("accepted-websockets", async (dev) => {
		const socket = await openWebSocket(socketUrl(dev, "stub-socket", "ann"));
		await ask(socket, "open-stub-socket");
		const heldLines = (): string[] =>
			dev
				.output()
				.split("\n")
				.filter((line) => line.includes("event=held") && line.includes("outbound-websocket"));
		await waitFor("the held report", () => heldLines().length > 0);
		const output = dev.output();
		const held = heldLines().map((line) => /idle_ms=\d+ (.*)$/.exec(line)?.[1]);
		assert.deepEqual(held, ["held_by=outbound-websocket:1"], output);
		const warnings = output.split("RivetKit opens Durable Object WebSockets with the built-in WebSocket").length - 1;
		assert.equal(warnings, 1, output);
		await ask(socket, "close-stub-socket");
		socket.terminate();
	}, {
		...logs,
		environment: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${preload}` },
	});
});

test("with info logs, an object that stays awake past its idle timeout names what holds it, with counts", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const timer = await openWebSocket(socketUrl(dev, "held-timer", "ann"));
		const background = await openWebSocket(socketUrl(dev, "held-wait-until", "ann"));
		const accepted = await openWebSocket(socketUrl(dev, "held-standard", "ann"));
		const standard = await openWebSocket(`${dev.origin}/socket?room=held-standard&mode=standard`);
		const quiet = await openWebSocket(socketUrl(dev, "held-nothing", "ann"));
		await Promise.all([
			ask(timer, "arm-timer"),
			ask(background, "hold-wait-until"),
			ask(accepted, "hello"),
			ask(quiet, "hello"),
		]);
		// Each held object reports at the 10 second idle timeout, before the 14 second timer runs, and
		// the quiet object hibernates.
		const heldReports = (): number => dev.output().split("event=held").length - 1;
		await waitFor("the held reports", () => heldReports() >= 3 && hibernations(dev) >= 1);
		const held = dev
			.output()
			.split("\n")
			.filter((line) => line.includes("event=held"))
			.map((line) => /class=Room idle_ms=\d+ (.*)$/.exec(line)?.[1])
			.sort();
		assert.deepEqual(
			held,
			["held_by=standard-websocket:1", "held_by=timer:1 timers=setTimeout(14000ms):1", "held_by=wait-until:1"],
			dev.output(),
		);
		// Unfinished background work would hold the runtime's stop.
		await ask(background, "release-wait-until");
		for (const socket of [timer, background, accepted, standard, quiet]) socket.terminate();
	}, logs);
});

// The `held` line comes 10 seconds after the idle time reaches 10 seconds, then 20, 40, and so on.
// An event starts that sequence again, and a handler that still runs counts from its own start.
test("with info logs, an event restarts an awake object's held reports, and a long handler counts its idle time from its start", { timeout: 120_000 }, async () => {
	await withOrangeDev("accepted-websockets", async (dev) => {
		const heldLines = (): string[] => dev.output().split("\n").filter((line) => line.includes("event=held"));
		const waitForHeld = async (count: number, deadlineMs: number, what: string): Promise<string> => {
			const deadline = Date.now() + deadlineMs;
			while (heldLines().length < count) {
				assert.ok(Date.now() < deadline, `${what}:\n${heldLines().join("\n")}`);
				await delay(100);
			}
			return heldLines()[count - 1] ?? "";
		};
		const socket = await openWebSocket(socketUrl(dev, "held-restart", "ann"));
		await ask(socket, "arm-interval");
		// The interval holds the object, so the lines come at 10 and 20 seconds, and the next at 40.
		await waitForHeld(2, 30_000, "the object did not report its interval twice");
		const replied = ask(socket, "slow-event");
		const third = await waitForHeld(3, 12_500, "the event did not restart the reports");
		const idle = Number(/idle_ms=(\d+)/.exec(third)?.[1]);
		assert.ok(idle >= 10_000 && idle < 11_500, `the report during the handler counts ${idle} ms: ${third}`);
		assert.match(third, /held_by=(\S*,)?event:1[ ,]/);
		await replied;
		await ask(socket, "clear-interval");
		socket.terminate();
	}, logs);
});
