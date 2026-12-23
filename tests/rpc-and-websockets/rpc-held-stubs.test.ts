import assert from "node:assert/strict";
import test from "node:test";

import { waitFor, withOrangeDev, type RunningOrangeDev } from "../harness/orange-dev.js";

// The expected values are the output of workerd 1.20261127.1 for the same fixture.
async function text(dev: RunningOrangeDev, path: string): Promise<string> {
	const response = await fetch(new URL(path, dev.origin));
	const body = await response.text();
	assert.equal(response.status, 200, `${body}\n${dev.output()}`);
	return body;
}

function sleptActors(output: string): Set<string | undefined> {
	return new Set(
		[...output.matchAll(/actor_id=(\S+) old=SleepFinalize new=Terminated/g)].map((match) => match[1]),
	);
}

test("a stub that an object kept from another object's call works until the caller stops", { timeout: 120_000 }, async () => {
	await withOrangeDev("rpc-held-stubs", async (dev) => {
		for (const method of ["hold", "holdFunction", "holdThenThrow"]) {
			assert.equal(await text(dev, `/object-gives?name=${method}&method=${method}`), "pong:during", method);
			assert.equal(await text(dev, `/ping?name=${method}`), "pong:later", method);
		}
		assert.equal(await text(dev, "/facet-gives?name=facet"), "pong:during");
		assert.equal(await text(dev, "/ping-facet?name=facet"), "pong:later");

		// The caller keeps a stub that the callee passed back.
		assert.equal(await text(dev, "/object-keeps?name=callback"), "pong:later");

		// The caller resets, so the stub fails and does not hang.
		assert.equal(await text(dev, "/root-stops?name=hold"), "rejected");
		assert.equal(await text(dev, "/ping?name=hold"), "rejected");

		// The same while the callee is still in the call.
		await text(dev, "/object-gives?name=stops&method=stopCaller");
		await waitFor(
			"the callee's calls to fail",
			async () => (await text(dev, "/after-stop?name=stops")) === '["rejected","rejected"]',
			20_000,
		);
	});
});

test("a stub that an object kept from a Worker's call ends with the Worker's event", { timeout: 180_000 }, async () => {
	await withOrangeDev("rpc-held-stubs", async (dev) => {
		// Both objects are idle from here on, and they stay awake while the stub is held.
		assert.equal(await text(dev, "/object-gives?name=object&method=hold"), "pong:during");

		const holders = Array.from({ length: 20 }, (_, index) => `worker-${index}`);
		await Promise.all(holders.map(async (name) => {
			assert.equal(await text(dev, `/worker-gives?name=${name}`), "pong:during");
			assert.equal(await text(dev, `/ping?name=${name}`), "rejected");
		}));

		// Neither object holds a stub here: the callee did not await its calls, the caller kept only
		// results without stubs, or the caller reset.
		assert.equal(await text(dev, "/object-drops?name=drops"), "dropped");
		assert.equal(await text(dev, "/object-keeps-results?name=results"), String(1024 * 1024));
		assert.equal(await text(dev, "/root-stops-writing?name=stops"), "rejected");

		// A session that stays open keeps its objects awake.
		await waitFor(
			"every object without a held stub to sleep",
			() => sleptActors(dev.output()).size === holders.length + 6,
			60_000,
		);
		assert.equal(await text(dev, "/ping?name=object"), "pong:later");
	}, { actorLifecycleLogs: true });
});
