import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { waitFor, withDeadline } from "../harness/orange-dev.js";
import { type CloudflareSource, startCloudflareSource } from "../harness/migrate-source.js";
import {
	startOrange,
	orange,
	RoomState,
	startOrangeDev,
	roomState,
	post,
	preparedSource,
	destinationProject,
	startCloudflareApi,
	cloudflareIdOf,
	backfillEnvironment,
	startFailingWakes,
	roomActorKeys,
	startFrontDoor,
} from "./orange-migrate-helpers.js";

test("a backfill killed halfway resumes at its saved place, and a repeat run changes nothing", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	const names = ["room-0", "room-1", "room-2", "room-3", "room-4"];
	const before = new Map<string, RoomState>();
	const ids: string[] = [];
	for (const name of names) {
		await post(source.origin, `/rooms/${name}/seed?rows=4`);
		before.set(name, await roomState(source.origin, `/rooms/${name}`));
		ids.push(await cloudflareIdOf(source, name));
	}
	const unique = await (await fetch(`${source.origin}/new`)).text();
	await post(source.origin, `/ids/${unique}/seed?rows=2`);
	const uniqueBefore = await roomState(source.origin, `/ids/${unique}`);
	ids.push(unique);
	const api = await startCloudflareApi(() => ids, 2);
	const orangeDev = await startOrangeDev(destination.directory);
	const environment = backfillEnvironment(api, source);
	const backfill = ["migrate", "backfill", "--url", orangeDev.origin];
	try {
		const held = api.holdPage("4");
		const first = startOrange(backfill, destination.directory, environment);
		await withDeadline(held.reached, "the first two pages of the backfill", 120_000);
		first.kill();
		await first.exited;
		// Nothing past the saved place moved, so the last page still serves on Cloudflare.
		assert.equal((await fetch(`${source.origin}/rooms/room-4/state`)).status, 200);
		held.release();

		api.listCursors.length = 0;
		const resumed = await orange(backfill, destination.directory, environment);
		assert.equal(resumed.code, 0, resumed.output);
		assert.deepEqual(api.listCursors, ["4"]);
		assert.match(resumed.output, /Room: 2 moved, 0 failed/);
		assert.match(resumed.output, /Run this command once more in a few minutes/);

		for (const name of names) {
			assert.deepEqual(await roomState(orangeDev.origin, `/rooms/${name}`), before.get(name));
			assert.equal((await fetch(`${source.origin}/rooms/${name}/state`)).status, 503);
		}
		assert.deepEqual(await roomState(orangeDev.origin, `/ids/${unique}`), uniqueBefore);

		await post(orangeDev.origin, "/rooms/room-0/write", "after the move");
		const repeat = await orange(backfill, destination.directory, environment);
		assert.equal(repeat.code, 0, repeat.output);
		assert.match(repeat.output, /^Room: 0 moved, 0 failed, already moved: 6\.$/m);
		assert.doesNotMatch(repeat.output, /Run this command once more/);
		const room0 = await roomState(orangeDev.origin, "/rooms/room-0");
		assert.equal(room0.messages.at(-1)?.body, "after the move");
		assert.equal(room0.messages.length, 5);
	} finally {
		await orangeDev.close();
		await api.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("a backfill dry run counts each class's objects on Cloudflare and moves none of them", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	const ids: string[] = [];
	for (const name of ["one", "two"]) {
		await post(source.origin, `/rooms/${name}/seed?rows=2`);
		ids.push(await cloudflareIdOf(source, name));
	}
	const api = await startCloudflareApi(() => ids, 1);
	try {
		const { CLOUDFLARE_API_TOKEN: _, ...withoutToken } = backfillEnvironment(api, source);
		const refused = await orange(["migrate", "backfill", "--dry-run"], destination.directory, withoutToken);
		assert.equal(refused.code, 1, refused.output);
		assert.match(refused.output, /needs CLOUDFLARE_API_TOKEN/);

		// No --url and no Orange: a dry run only reads Cloudflare's list.
		const counted = await orange(["migrate", "backfill", "--dry-run"], destination.directory, backfillEnvironment(api, source));
		assert.equal(counted.code, 0, counted.output);
		assert.match(counted.output, /^Room: 2 objects on Cloudflare, including any that already moved to Orange\. Dry run: nothing moved\.$/m);
		for (const name of ["one", "two"]) assert.equal((await fetch(`${source.origin}/rooms/${name}/state`)).status, 200);
		assert.ok(!(await readdir(destination.directory)).includes(".open-orange"));
	} finally {
		await api.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("a backfill that cannot reach Cloudflare reports each object, fails, and a later run moves them", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	let restarted: CloudflareSource | undefined;
	await post(source.origin, "/rooms/lobby/seed?rows=3");
	const before = await roomState(source.origin, "/rooms/lobby");
	const ids = [await cloudflareIdOf(source, "lobby")];
	const api = await startCloudflareApi(() => ids, 2);
	const orangeDev = await startOrangeDev(destination.directory);
	const environment = backfillEnvironment(api, source);
	const backfill = ["migrate", "backfill", "--url", orangeDev.origin];
	try {
		const wrongDestination = await orange(["migrate", "backfill", "--url", api.origin], destination.directory, environment);
		assert.equal(wrongDestination.code, 1, wrongDestination.output);
		assert.match(wrongDestination.output, /did not answer as an Orange Worker that is migrating/);

		const { port } = new URL(source.origin);
		await source.close();
		const failed = await orange(backfill, destination.directory, environment);
		assert.equal(failed.code, 1, failed.output);
		assert.match(failed.output, /Room: 0 moved, 1 failed/);
		assert.ok(failed.output.includes(ids[0] ?? ""), failed.output);
		// Objects to retry are the backfill's result, not a bug in Orange.
		assert.doesNotMatch(failed.output, /Looks like a bug/);

		restarted = await startCloudflareSource(sourceProject.directory, Number(port));
		const retried = await orange(backfill, destination.directory, environment);
		assert.equal(retried.code, 0, retried.output);
		assert.match(retried.output, /Room: 1 moved, 0 failed/);
		assert.deepEqual(await roomState(orangeDev.origin, "/rooms/lobby"), before);
	} finally {
		await orangeDev.close();
		await api.close();
		await restarted?.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("a backfill whose copy fails inside Orange offers a bug report, and names the reason last", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	await post(source.origin, "/rooms/lobby/seed?rows=1");
	await post(source.origin, "/rooms/lobby/math-table");
	const ids = [await cloudflareIdOf(source, "lobby")];
	const api = await startCloudflareApi(() => ids, 10);
	const orangeDev = await startOrangeDev(destination.directory);
	try {
		const failed = await orange(["migrate", "backfill", "--url", orangeDev.origin], destination.directory, backfillEnvironment(api, source));
		assert.equal(failed.code, 1, failed.output);
		assert.match(failed.output, /Room: 0 moved, 1 failed/);
		assert.match(failed.output, /^Orange failed on its own side: .*sqrt/m);
		assert.match(failed.output, /Looks like a bug\? Report it: .*title=orange\+migrate%3A\+Orange\+failed\+on\+its\+own\+side/);
	} finally {
		await orangeDev.close();
		await api.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("a backfill whose wakes fail leaves objects of more than one export page serving on Cloudflare, and a later run moves every object", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	// Objects by ID have no saved name, so backfill reads the first page of each export first.
	const [large, small] = [await (await fetch(`${source.origin}/new`)).text(), await (await fetch(`${source.origin}/new`)).text()];
	// About 6 MB of export, so two pages of about 4 MB.
	await post(source.origin, `/ids/${large}/seed?rows=1500&bytes=2048`);
	await post(source.origin, `/ids/${small}/seed?rows=2`);
	const largeBefore = await roomState(source.origin, `/ids/${large}`);
	const smallBefore = await roomState(source.origin, `/ids/${small}`);
	const api = await startCloudflareApi(() => [large, small], 10);
	const orangeDev = await startOrangeDev(destination.directory);
	const failingWakes = await startFailingWakes(orangeDev.origin);
	const environment = backfillEnvironment(api, source);
	try {
		const failed = await orange(["migrate", "backfill", "--url", failingWakes.origin], destination.directory, environment);
		assert.equal(failed.code, 1, failed.output);
		assert.match(failed.output, /Room: 0 moved, 2 failed/);
		assert.equal((await fetch(`${source.origin}/ids/${large}/state`)).status, 200, "the first page finished a longer export");
		// A one-page export finishes when backfill reads it, so the object refuses app traffic there.
		assert.equal((await fetch(`${source.origin}/ids/${small}/state`)).status, 503);

		const retried = await orange(["migrate", "backfill", "--url", orangeDev.origin], destination.directory, environment);
		assert.equal(retried.code, 0, retried.output);
		assert.match(retried.output, /Room: 2 moved, 0 failed/);
		assert.deepEqual(await roomState(orangeDev.origin, `/ids/${large}`), largeBefore);
		assert.deepEqual(await roomState(orangeDev.origin, `/ids/${small}`), smallBefore);
	} finally {
		await failingWakes.close();
		await orangeDev.close();
		await api.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("a backfill after the objects moved by name reports them as already moved, adds no actors, and reaches 0 moved", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	await post(source.origin, "/rooms/lobby/seed?rows=3");
	const lobbyBefore = await roomState(source.origin, "/rooms/lobby");
	const api = await startCloudflareApi(() => ids, 10);
	const ids: string[] = [];
	const orangeDev = await startOrangeDev(destination.directory);
	const environment = backfillEnvironment(api, source);
	const backfill = ["migrate", "backfill", "--url", orangeDev.origin];
	try {
		// After cutover the app reaches each object by name on Orange. "ghost" never existed on
		// Cloudflare: its copy is empty, but the export still marks it moved there.
		assert.deepEqual(await roomState(orangeDev.origin, "/rooms/lobby"), lobbyBefore);
		assert.deepEqual((await roomState(orangeDev.origin, "/rooms/ghost")).messages, []);
		assert.equal((await fetch(`${source.origin}/rooms/ghost/state`)).status, 503);
		// Cloudflare now lists both, because both have stored data there.
		ids.push(await cloudflareIdOf(source, "lobby"), await cloudflareIdOf(source, "ghost"));
		const actorsBefore = await roomActorKeys(destination.directory);

		for (const run of [1, 2]) {
			const result = await orange(backfill, destination.directory, environment);
			assert.equal(result.code, 0, `run ${run}: ${result.output}`);
			assert.match(result.output, /^Room: 0 moved, 0 failed, already moved: 1, no data on Cloudflare: 1\.$/m);
			assert.deepEqual(await roomActorKeys(destination.directory), actorsBefore, `run ${run}`);
		}
		assert.deepEqual(await roomState(orangeDev.origin, "/rooms/lobby"), lobbyBefore);
	} finally {
		await orangeDev.close();
		await api.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("cutover moves a live app with no failed request and no lost write, and the old copy stops taking writes", { timeout: 600_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	const door = await startFrontDoor(source.origin);
	const quietNames = Array.from({ length: 12 }, (_, index) => `quiet-${index}`);
	const before = new Map<string, RoomState>();
	const ids: string[] = [];
	try {
		// Rows of 1 MB, so the export takes several pages and writes can land during it.
		await post(source.origin, "/rooms/lobby/seed?rows=24&bytes=1000000");
		await post(source.origin, "/rooms/calm/seed?rows=10");
		for (const name of quietNames) {
			await post(source.origin, `/rooms/${name}/seed?rows=20`);
			before.set(name, await roomState(source.origin, `/rooms/${name}`));
		}
		for (const name of ["lobby", "calm", ...quietNames]) ids.push(await cloudflareIdOf(source, name));
		const unique = await (await fetch(`${source.origin}/new`)).text();
		await post(source.origin, `/ids/${unique}/seed?rows=5`);
		const uniqueBefore = await roomState(source.origin, `/ids/${unique}`);
		ids.push(unique);
		const lobbySeed = (await roomState(source.origin, "/rooms/lobby")).messages;
		assert.equal(lobbySeed.length, 24);

		const api = await startCloudflareApi(() => ids, 5);
		// Orange is deployed but gets no traffic until cutover.
		const orangeDev = await startOrangeDev(destination.directory);
		try {
			const failures: string[] = [];
			const acknowledged: string[] = [];
			let running = true;

			// A client on the domain. It sees one service through cutover and backfill.
			const liveWriter = (async () => {
				for (let index = 0; running; index += 1) {
					const body = `live-${index}`;
					const response = await fetch(`${door.origin}/rooms/lobby/write`, { body, method: "POST" });
					if (response.ok) acknowledged.push(body);
					else failures.push(`write ${response.status}: ${await response.text()}`);
					await delay(20);
				}
			})();
			// An object nobody writes to keeps answering, including while it moves.
			const liveReader = (async () => {
				while (running) {
					const response = await fetch(`${door.origin}/rooms/calm/state`);
					if (response.ok) {
						if (((await response.json()) as RoomState).messages.length !== 10) failures.push("calm lost rows");
					} else {
						failures.push(`read ${response.status}: ${await response.text()}`);
					}
					await delay(20);
				}
			})();
			await waitFor("a live write through Cloudflare before cutover", () => acknowledged.length + failures.length > 0);

			door.pointAt(orangeDev.origin);
			const cutoverAt = Date.now();

			// A client with stale DNS still writes to Cloudflare during the export.
			let staleAfterCutover = 0;
			const staleWriter = (async () => {
				for (let index = 0; Date.now() - cutoverAt < 1_500; index += 1) {
					const body = `stale-${index}`;
					const response = await fetch(`${source.origin}/rooms/lobby/write`, { body, method: "POST" });
					if (!response.ok) return;
					acknowledged.push(body);
					staleAfterCutover += 1;
				}
			})();

			// Backfill runs while the app serves, then once more to confirm.
			const environment = backfillEnvironment(api, source);
			const backfill = ["migrate", "backfill", "--url", orangeDev.origin];
			const firstPass = await orange(backfill, destination.directory, environment);
			assert.equal(firstPass.code, 0, firstPass.output);
			// The app's own requests may have moved lobby and calm first.
			const counts = /^Room: (\d+) moved, 0 failed, already moved: (\d+)\.$/m.exec(firstPass.output);
			assert.ok(counts !== null, firstPass.output);
			assert.equal(Number(counts[1]) + Number(counts[2]), ids.length, firstPass.output);
			const confirmPass = await orange(backfill, destination.directory, environment);
			assert.equal(confirmPass.code, 0, confirmPass.output);
			assert.match(confirmPass.output, new RegExp(`^Room: 0 moved, 0 failed, already moved: ${ids.length}\\.$`, "m"));

			await staleWriter;
			const attemptsBeforeStop = acknowledged.length + failures.length;
			await waitFor("a live write after the backfill", () => acknowledged.length + failures.length > attemptsBeforeStop);
			running = false;
			await Promise.all([liveWriter, liveReader]);

			assert.deepEqual(failures, []);
			assert.ok(staleAfterCutover > 0, "the stale client must write during the export for this test to mean anything");

			const lobby = await roomState(orangeDev.origin, "/rooms/lobby");
			assert.deepEqual(lobby.messages.slice(0, 24), lobbySeed);
			const bodies = lobby.messages.slice(24).map(({ body }) => body);
			assert.deepEqual([...bodies].sort(), [...acknowledged].sort());
			assert.equal(new Set(bodies).size, bodies.length);
			assert.equal(lobby.kv.plain !== undefined, true);

			for (const name of quietNames) assert.deepEqual(await roomState(orangeDev.origin, `/rooms/${name}`), before.get(name));
			assert.deepEqual(await roomState(orangeDev.origin, `/ids/${unique}`), uniqueBefore);

			// Every object left Cloudflare, so a late write is never acknowledged and never arrives.
			// The answer is usually 503 migrator.moved. `wrangler dev` can also answer `Network connection
			// lost` or drop the connection. See `tests/harness/migrate-source.ts`.
			for (const path of ["/rooms/lobby", "/rooms/calm", `/rooms/${quietNames[0]}`, `/ids/${unique}`]) {
				const refused = await fetch(`${source.origin}${path}/write`, { body: "too late", method: "POST" }).catch(() => undefined);
				assert.ok(refused === undefined || !refused.ok, path);
				const moved = await roomState(orangeDev.origin, path);
				assert.ok(!moved.messages.some(({ body }) => body === "too late"), path);
			}
		} finally {
			await orangeDev.close();
			await api.close();
		}
	} finally {
		await door.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("rollback serves every object on Cloudflare again, from its state at the move, with its alarm back", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	const alarm = Date.now() + 3_600_000;
	let rolledBack: CloudflareSource | undefined;
	try {
		await post(source.origin, "/rooms/lobby/seed?rows=3");
		await post(source.origin, `/rooms/lobby/alarm?at=${alarm}`);
		const before = await roomState(source.origin, "/rooms/lobby");
		const orangeDev = await startOrangeDev(destination.directory);
		try {
			assert.deepEqual(await roomState(orangeDev.origin, "/rooms/lobby"), before);
			await post(orangeDev.origin, "/rooms/lobby/write", "only on Orange");
		} finally {
			await orangeDev.close();
		}
		assert.equal((await fetch(`${source.origin}/rooms/lobby/state`)).status, 503);

		const { port } = new URL(source.origin);
		await source.close();
		rolledBack = await startCloudflareSource(sourceProject.directory, Number(port), { MIGRATOR_DISABLED: "true" });
		assert.deepEqual(await roomState(rolledBack.origin, "/rooms/lobby"), before);
		await post(rolledBack.origin, "/rooms/lobby/write", "back on Cloudflare");
		assert.equal((await roomState(rolledBack.origin, "/rooms/lobby")).messages.at(-1)?.body, "back on Cloudflare");
	} finally {
		await rolledBack?.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});
