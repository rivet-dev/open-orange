import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { waitFor } from "../harness/orange-dev.js";
import {
	startOrangeDev,
	roomState,
	post,
	preparedSource,
	destinationProject,
	startSlowExportProxy,
} from "./orange-migrate-helpers.js";

test("a copy far longer than the idle limit serves its first request, and a crash mid-copy starts over cleanly", { timeout: 600_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	// 20 seconds or more per object: past both Orange's 10-second idle limit and the Engine's 15-second start limit.
	const proxy = await startSlowExportProxy(source.origin, () => 2_500);
	const destination = await destinationProject(proxy.origin);
	try {
		await post(source.origin, "/rooms/big/seed?rows=24&bytes=1000000");
		await post(source.origin, "/rooms/crash/seed?rows=24&bytes=1000000");
		const big = await roomState(source.origin, "/rooms/big");
		const crash = await roomState(source.origin, "/rooms/crash");

		const firstDev = await startOrangeDev(destination.directory);
		let firstDevKilled = false;
		try {
			assert.deepEqual(await roomState(firstDev.origin, "/rooms/big"), big);

			// Orange dies with part of the copy written. The object has not left Cloudflare yet.
			const exportsBefore = proxy.exportRequests();
			void fetch(`${firstDev.origin}/rooms/crash/state`).catch(() => undefined);
			await waitFor("three export pages of the crash object", () => proxy.exportRequests() >= exportsBefore + 3, 60_000);
			await firstDev.kill();
			firstDevKilled = true;
			assert.equal((await fetch(`${source.origin}/rooms/crash/state`)).status, 200);
		} finally {
			if (!firstDevKilled) await firstDev.close();
		}

		const secondDev = await startOrangeDev(destination.directory);
		try {
			assert.deepEqual(await roomState(secondDev.origin, "/rooms/crash"), crash);
		} finally {
			await secondDev.close();
		}
	} finally {
		await proxy.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("an unfinished copy with the migration turned off fails its calls and returns no partial rows, until the migration resumes", { timeout: 600_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const proxy = await startSlowExportProxy(source.origin, () => 2_500);
	const destination = await destinationProject(proxy.origin);
	const devVars = await readFile(join(destination.directory, ".dev.vars"), "utf8");
	try {
		await post(source.origin, "/rooms/big/seed?rows=24&bytes=1000000");
		const before = await roomState(source.origin, "/rooms/big");

		// Orange dies with some pages of the copy written.
		const copying = await startOrangeDev(destination.directory);
		void fetch(`${copying.origin}/rooms/big/state`).catch(() => undefined);
		await waitFor("three export pages of the big object", () => proxy.exportRequests() >= 3, 60_000);
		await copying.kill();

		await rm(join(destination.directory, ".dev.vars"));
		const off = await startOrangeDev(destination.directory);
		try {
			for (const attempt of [1, 2]) {
				const response = await fetch(`${off.origin}/rooms/big/state`);
				const text = await response.text();
				assert.notEqual(response.status, 200, `attempt ${attempt}: ${text.slice(0, 200)}`);
				assert.ok(!text.includes("seed-"), `attempt ${attempt}: ${text.slice(0, 200)}`);
			}
			assert.match(off.output(), /has an unfinished copy from Cloudflare/);
		} finally {
			await off.close();
		}

		await writeFile(join(destination.directory, ".dev.vars"), devVars);
		const resumed = await startOrangeDev(destination.directory);
		try {
			assert.deepEqual(await roomState(resumed.origin, "/rooms/big"), before);
		} finally {
			await resumed.close();
		}
	} finally {
		await proxy.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});
