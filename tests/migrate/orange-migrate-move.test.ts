import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
	closeWebSocket,
	collectMessages,
	copyProject,
	openWebSocket,
	type TemporaryProject,
	withDeadline,
} from "../harness/orange-dev.js";
import { type CloudflareSource, migratorToken, startCloudflareSource } from "../harness/migrate-source.js";
import {
	fixture,
	orange,
	serveStaticAssets,
	RoomState,
	startOrangeDev,
	roomState,
	post,
	restartRoom,
	preparedSource,
	destinationProject,
	engineHeaders,
	engineEndpoint,
	roomActors,
} from "./orange-migrate-helpers.js";

test("an object moves on its first request, with its rows, KV values, alarm, and IDs, and stays moved", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	const alarm = Date.now() + 3_600_000;
	try {
		await post(source.origin, "/rooms/lobby/seed?rows=1200&bytes=64");
		await post(source.origin, "/rooms/lobby/write", "last on Cloudflare");
		await post(source.origin, `/rooms/lobby/alarm?at=${alarm}`);
		const unique = await (await fetch(`${source.origin}/new`)).text();
		await post(source.origin, `/ids/${unique}/seed?rows=3`);
		await post(source.origin, "/rooms/quiet/seed?rows=2");
		await post(source.origin, "/rooms/rpc-first/seed?rows=7");
		const lobbyBefore = await roomState(source.origin, "/rooms/lobby");
		const uniqueBefore = await roomState(source.origin, `/ids/${unique}`);
		assert.equal(lobbyBefore.messages.length, 1201);
		assert.equal(lobbyBefore.alarm, alarm);

		const orangeDev = await startOrangeDev(destination.directory);
		try {
			assert.deepEqual(await roomState(orangeDev.origin, "/rooms/lobby"), lobbyBefore);
			assert.deepEqual(await roomState(orangeDev.origin, `/ids/${unique}`), uniqueBefore);
			// An RPC call as the first call to an object also waits for the copy.
			assert.equal(await orangeDev.json("/rpc/rpc-first"), 7);

			// The old copy refuses app traffic, so a late write cannot land there.
			const refused = await fetch(`${source.origin}/rooms/lobby/state`);
			assert.equal(refused.status, 503, await refused.clone().text());
			assert.match(await refused.text(), /migrator\.moved/);

			// A restart does not import again over newer writes.
			await post(orangeDev.origin, "/rooms/lobby/write", "first on Orange");
			const afterRestart = await restartRoom(orangeDev.origin, "/rooms/lobby");
			const newest = afterRestart.messages.at(-1);
			assert.equal(newest?.body, "first on Orange");
			// AUTOINCREMENT continues from Cloudflare's counter.
			assert.equal(newest?.id, lobbyBefore.nextId + 1);

			// deleteAll() stays deleted, even though Cloudflare still has the data.
			await post(orangeDev.origin, "/rooms/lobby/delete-all");
			assert.deepEqual((await restartRoom(orangeDev.origin, "/rooms/lobby")).messages, []);

			// A wake moves an object that gets no traffic, and only with the token.
			const denied = await fetch(`${orangeDev.origin}/__migrate/ROOMS/wake?name=quiet`, { method: "POST" });
			assert.equal(denied.status, 401);
			const woken = await fetch(`${orangeDev.origin}/__migrate/ROOMS/wake?name=quiet`, {
				headers: { authorization: `Bearer ${migratorToken}` },
				method: "POST",
			});
			assert.equal(woken.status, 200, await woken.clone().text());
			assert.equal((await fetch(`${source.origin}/rooms/quiet/state`)).status, 503);

			// With Cloudflare gone, moved objects and objects that Orange creates keep working.
			await source.close();
			assert.equal((await roomState(orangeDev.origin, "/rooms/quiet")).messages.length, 2);
			const created = await (await fetch(`${orangeDev.origin}/new`)).text();
			assert.deepEqual((await roomState(orangeDev.origin, `/ids/${created}`)).messages, []);
		} finally {
			await orangeDev.close();
		}
	} finally {
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("an object that still runs code without the migrator fails its copy with a message that says so, and a later try moves it", { timeout: 300_000 }, async () => {
	const project = await copyProject(fixture);
	const destination = await destinationProject(undefined);
	let source: CloudflareSource | undefined;
	try {
		const prepared = await orange(["migrate", "prepare"], project.directory);
		assert.equal(prepared.code, 0, prepared.output);
		// The Worker is the wrapped one, but the class is not, as for an object that kept its old code
		// through open WebSockets after the wrapped deploy.
		const generated = join(project.directory, ".open-orange", "migrate", "worker.mjs");
		const wrapped = await readFile(generated, "utf8");
		await writeFile(generated, wrapped.replace("export const Room = migratable(app.Room);", "export const Room = app.Room;"));
		source = await startCloudflareSource(project.directory);
		await post(source.origin, "/rooms/lobby/seed?rows=3");
		const { port } = new URL(source.origin);
		await writeFile(join(destination.directory, ".dev.vars"), `ORANGE_MIGRATE_WORKER_URL=${source.origin}\nWORKER_MIGRATOR_TOKEN=${migratorToken}\n`);
		const orangeDev = await startOrangeDev(destination.directory);
		try {
			const wake = (): Promise<Response> =>
				fetch(`${orangeDev.origin}/__migrate/ROOMS/wake?name=lobby`, { headers: { authorization: `Bearer ${migratorToken}` }, method: "POST" });
			const refused = await wake();
			assert.equal(refused.status, 502);
			const message = await refused.text();
			assert.match(message, /The Worker on Cloudflare answered, but the object did not answer as a migrator/);
			assert.match(message, /Try again after its old connections close/);
			assert.doesNotMatch(message, /workerUrl must still reach Cloudflare/);

			// The object restarts with the wrapped class, and the next try copies it.
			await source.close();
			await writeFile(generated, wrapped);
			source = await startCloudflareSource(project.directory, Number(port));
			const before = await roomState(source.origin, "/rooms/lobby");
			const moved = await wake();
			assert.equal(moved.status, 200, await moved.clone().text());
			assert.deepEqual(await roomState(orangeDev.origin, "/rooms/lobby"), before);
		} finally {
			await orangeDev.close();
		}
	} finally {
		await source?.close();
		await destination.dispose();
		await project.dispose();
	}
});

test("an app that serves static assets moves its objects, and a Worker prepared without the migrator's routes fails with a message that says so", { timeout: 300_000 }, async () => {
	const project = await copyProject(fixture);
	const destination = await copyProject(fixture);
	let source: CloudflareSource | undefined;
	try {
		await serveStaticAssets(project.directory);
		await serveStaticAssets(destination.directory);
		const prepare = async (): Promise<void> => {
			const prepared = await orange(["migrate", "prepare"], project.directory);
			assert.equal(prepared.code, 0, prepared.output);
		};
		// As an Orange before this fix prepared it: the app's run_worker_first only.
		await prepare();
		const generatedConfig = join(project.directory, "wrangler.migrate.jsonc");
		const prepared = await readFile(generatedConfig, "utf8");
		await writeFile(generatedConfig, prepared.replace(/"run_worker_first": \[[^\]]*\]/, `"run_worker_first": ["/rooms/*"]`));
		source = await startCloudflareSource(project.directory);
		await post(source.origin, "/rooms/lobby/seed?rows=3");
		const { port } = new URL(source.origin);
		await writeFile(join(destination.directory, ".dev.vars"), `ORANGE_MIGRATE_WORKER_URL=${source.origin}\nWORKER_MIGRATOR_TOKEN=${migratorToken}\n`);
		const orangeDev = await startOrangeDev(destination.directory);
		try {
			const wake = (): Promise<Response> =>
				fetch(`${orangeDev.origin}/__migrate/ROOMS/wake?name=lobby`, { headers: { authorization: `Bearer ${migratorToken}` }, method: "POST" });
			const refused = await wake();
			assert.equal(refused.status, 502);
			const message = await refused.text();
			assert.match(message, /the Worker on Cloudflare did not answer as a migrator \(HTTP 200\)/);
			assert.match(message, /`assets\.run_worker_first` in wrangler\.migrate\.jsonc must list `\/__migrate\/\*`/);
			assert.doesNotMatch(message, /old connections/);

			// The prepare that the message asks for routes the migrator to the Worker, and the app's
			// pages still come from its assets.
			await source.close();
			await prepare();
			source = await startCloudflareSource(project.directory, Number(port));
			assert.match(await (await fetch(`${source.origin}/`)).text(), /<title>Rooms<\/title>/);
			const before = await roomState(source.origin, "/rooms/lobby");
			const moved = await wake();
			assert.equal(moved.status, 200, await moved.clone().text());
			assert.deepEqual(await roomState(orangeDev.origin, "/rooms/lobby"), before);
			assert.equal((await fetch(`${source.origin}/rooms/lobby/state`)).status, 503);
		} finally {
			await orangeDev.close();
		}
	} finally {
		await source?.close();
		await destination.dispose();
		await project.dispose();
	}
});

test("while Cloudflare is down an object fails its requests instead of serving empty data, then recovers", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	let restarted: CloudflareSource | undefined;
	try {
		await post(source.origin, "/rooms/lobby/seed?rows=5");
		const before = await roomState(source.origin, "/rooms/lobby");
		const { port } = new URL(source.origin);
		await source.close();

		const orangeDev = await startOrangeDev(destination.directory);
		try {
			const down = await fetch(`${orangeDev.origin}/rooms/lobby/state`);
			assert.notEqual(down.status, 200, await down.clone().text());

			restarted = await startCloudflareSource(sourceProject.directory, Number(port));
			const deadline = Date.now() + 120_000;
			for (;;) {
				const response = await fetch(`${orangeDev.origin}/rooms/lobby/state`);
				if (response.ok) {
					assert.deepEqual(await response.json(), before);
					break;
				}
				if (Date.now() > deadline) assert.fail(`the object did not recover: ${await response.text()}\n${orangeDev.output()}`);
				await delay(250);
			}
		} finally {
			await orangeDev.close();
		}
	} finally {
		await restarted?.close();
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("turning the migration on never replaces data an object already has on Orange", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(undefined);
	try {
		await post(source.origin, "/rooms/lobby/seed?rows=3");
		const before = await startOrangeDev(destination.directory);
		try {
			await post(before.origin, "/rooms/lobby/write", "only on Orange");
		} finally {
			await before.close();
		}

		await writeFile(join(destination.directory, ".dev.vars"), `ORANGE_MIGRATE_WORKER_URL=${source.origin}\nWORKER_MIGRATOR_TOKEN=${migratorToken}\n`);
		const migrating = await startOrangeDev(destination.directory);
		try {
			const response = await fetch(`${migrating.origin}/rooms/lobby/state`);
			assert.notEqual(response.status, 200, await response.clone().text());
			assert.match(migrating.output(), /has data on Orange that did not come from this migration/);
		} finally {
			await migrating.close();
		}
		// Orange asked Cloudflare for nothing, so the object there still serves.
		assert.equal((await fetch(`${source.origin}/rooms/lobby/state`)).status, 200);

		await rm(join(destination.directory, ".dev.vars"));
		const after = await startOrangeDev(destination.directory);
		try {
			assert.deepEqual((await roomState(after.origin, "/rooms/lobby")).messages.map(({ body }) => body), ["only on Orange"]);
		} finally {
			await after.close();
		}
	} finally {
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("a moved object with an open WebSocket keeps serving after it hibernates", { timeout: 180_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	try {
		await post(source.origin, "/rooms/chat/seed?rows=2");
		const orangeDev = await startOrangeDev(destination.directory);
		try {
			const socket = await openWebSocket(`${orangeDev.origin.replace(/^http/, "ws")}/rooms/chat/socket`);
			const ask = async (message: string): Promise<string> => {
				const reply = collectMessages(socket, 1);
				socket.send(message);
				return String((await withDeadline(reply, `reply to ${message}\n${orangeDev.output().slice(-3_000)}`, 20_000))[0]);
			};
			assert.equal(await ask("first on Orange"), "3");
			// Past the 10-second idle timeout (`sleepTimeout` in the Durable Object registry), so the
			// object's instance is dropped and the socket stays.
			await delay(16_000);
			assert.equal(await ask("after hibernation"), "4");
			await closeWebSocket(socket);
		} finally {
			await orangeDev.close();
		}
	} finally {
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("an object that a read started on Orange before the migration copies from Cloudflare after its actor is destroyed", { timeout: 300_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(undefined);
	try {
		await post(source.origin, "/rooms/lobby/seed?rows=3");
		const before = await roomState(source.origin, "/rooms/lobby");
		// A smoke test of the deployed app before the migration is on: one read, no write.
		const early = await startOrangeDev(destination.directory);
		try {
			assert.deepEqual((await roomState(early.origin, "/rooms/lobby")).messages, []);
		} finally {
			await early.close();
		}

		await writeFile(join(destination.directory, ".dev.vars"), `ORANGE_MIGRATE_WORKER_URL=${source.origin}\nWORKER_MIGRATOR_TOKEN=${migratorToken}\n`);
		const migrating = await startOrangeDev(destination.directory);
		try {
			// The constructor's CREATE TABLE ran on Orange, so the read left data that blocks the copy.
			const blocked = await fetch(`${migrating.origin}/rooms/lobby/state`);
			assert.notEqual(blocked.status, 200, await blocked.clone().text());
			const endpoint = await engineEndpoint(destination.directory);
			for (const { actor_id } of await roomActors(destination.directory)) {
				const destroyed = await fetch(new URL(`/actors/${actor_id}?namespace=default`, endpoint), { headers: engineHeaders, method: "DELETE" });
				assert.equal(destroyed.status, 200, await destroyed.text());
			}
			const deadline = Date.now() + 30_000;
			for (;;) {
				const response = await fetch(`${migrating.origin}/rooms/lobby/state`);
				if (response.ok) {
					assert.deepEqual(await response.json(), before);
					break;
				}
				if (Date.now() > deadline) assert.fail(`the object did not copy after its actor was destroyed: ${await response.text()}`);
				await delay(250);
			}
		} finally {
			await migrating.close();
		}
	} finally {
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("an alarm that is due soon fires once on Orange after the move", { timeout: 180_000 }, async () => {
	const { project: sourceProject, source } = await preparedSource();
	const destination = await destinationProject(source.origin);
	try {
		await post(source.origin, "/rooms/timed/seed?rows=1");
		const orangeDev = await startOrangeDev(destination.directory);
		try {
			const alarm = Date.now() + 6_000;
			await post(source.origin, `/rooms/timed/alarm?at=${alarm}`);
			// Still pending when it moved, so Cloudflare did not fire it first.
			assert.equal((await roomState(orangeDev.origin, "/rooms/timed")).alarm, alarm);
			// Poll for the handler's write. getAlarm() is already null while the handler runs.
			const fired = (state: RoomState): number => state.messages.filter(({ body }) => body === "alarm fired").length;
			const deadline = alarm + 30_000;
			let state = await roomState(orangeDev.origin, "/rooms/timed");
			while (fired(state) === 0 && Date.now() < deadline) {
				await delay(100);
				state = await roomState(orangeDev.origin, "/rooms/timed");
			}
			// Long enough for a retry or a second copy of the alarm to show up.
			await delay(3_000);
			state = await roomState(orangeDev.origin, "/rooms/timed");
			assert.equal(state.alarm, null, orangeDev.output());
			assert.equal(fired(state), 1, orangeDev.output());
		} finally {
			await orangeDev.close();
		}
	} finally {
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});

test("without ORANGE_MIGRATE_WORKER_URL the migration route and Cloudflare IDs do not exist", { timeout: 120_000 }, async () => {
	const destination = await destinationProject(undefined);
	const orangeDev = await startOrangeDev(destination.directory);
	try {
		const wake = await fetch(`${orangeDev.origin}/__migrate/ROOMS/wake?name=x`, { method: "POST" });
		assert.equal(wake.status, 404);
		const foreign = await fetch(`${orangeDev.origin}/ids/${"ab".repeat(32)}/state`);
		assert.equal(foreign.status, 500, await foreign.clone().text());
		await post(orangeDev.origin, "/rooms/lobby/write", "local");
		assert.equal((await roomState(orangeDev.origin, "/rooms/lobby")).messages.length, 1);
	} finally {
		await orangeDev.close();
		await destination.dispose();
	}
});

test("a class with a rename and a deleted class in its history moves like any other", { timeout: 300_000 }, async () => {
	const history = `"migrations": [{ "tag": "v1", "new_sqlite_classes": ["OldRoom", "Gone"] }, { "tag": "v2", "renamed_classes": [{ "from": "OldRoom", "to": "Room" }], "deleted_classes": ["Gone"] }]`;
	const withHistory = async (project: TemporaryProject): Promise<void> => {
		const configPath = join(project.directory, "wrangler.jsonc");
		const config = await readFile(configPath, "utf8");
		await writeFile(configPath, config.replace(`"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }]`, history));
	};
	const sourceProject = await copyProject(fixture);
	await withHistory(sourceProject);
	const prepared = await orange(["migrate", "prepare"], sourceProject.directory);
	assert.equal(prepared.code, 0, prepared.output);
	assert.match(prepared.output, /Prepared Room\./);
	const source = await startCloudflareSource(sourceProject.directory);
	const destination = await destinationProject(source.origin);
	await withHistory(destination);
	try {
		await post(source.origin, "/rooms/lobby/seed?rows=4");
		const before = await roomState(source.origin, "/rooms/lobby");
		const orangeDev = await startOrangeDev(destination.directory);
		try {
			assert.deepEqual(await roomState(orangeDev.origin, "/rooms/lobby"), before);
			assert.equal((await fetch(`${source.origin}/rooms/lobby/state`)).status, 503);
		} finally {
			await orangeDev.close();
		}
	} finally {
		await source.close();
		await destination.dispose();
		await sourceProject.dispose();
	}
});
