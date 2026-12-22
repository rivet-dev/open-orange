import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { startRecordingGatewayProxy } from "../harness/recording-gateway-proxy.js";
import { startRivetCloudDouble } from "../harness/rivet-cloud-double.js";
import {
	copyProject,
	repositoryRoot,
	waitFor,
	withDeadline,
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
import { waitForLiveActorCount, runCli, stopServe } from "./orange-serve-helpers.js";

// One Engine serves the file's tests, and each test runs in a Rivet namespace of its own. A test
// that stops or restarts the Engine, or needs the `default` namespace, starts an Engine of its own.
let engine: StandaloneEngine;
before(async () => {
	engine = await startStandaloneEngine();
});
after(async () => {
	await engine?.stop();
});

test("orange serve deletes the cron jobs of a removed configuration after a restart on an empty disk", async () => {
	const namespace = await createNamespace(engine);
	const directory = await mkdtemp(join(tmpdir(), "open-orange-serve-cron-removed-"));
	const running: ChildProcess[] = [];
	const writeConfig = (crons: string[]): Promise<void> =>
		writeFile(
			join(directory, "wrangler.jsonc"),
			JSON.stringify({
				compatibility_date: "2026-09-03",
				main: "index.js",
				name: "cron-removed",
				triggers: { crons },
			}),
		);
	try {
		await writeFile(
			join(directory, "index.js"),
			"export default { fetch: () => new Response(\"ok\"), scheduled() {} };\n",
		);
		const port = await freePort();
		await writeConfig(["*/5 * * * *"]);
		const first = await startServe(directory, namespace.endpoint, port);
		running.push(first.child);
		await waitForLiveActorCount(namespace, "openorange:cron", 1);

		// The next deploy has no crons and starts on another port with an empty disk.
		const firstExit = exited(first.child);
		first.child.kill("SIGKILL");
		await firstExit;
		await rm(join(directory, ".open-orange"), { force: true, recursive: true });
		await writeConfig([]);
		const second = await startServe(directory, namespace.endpoint, await freePort());
		running.push(second.child);
		await waitForLiveActorCount(namespace, "openorange:cron", 0);
	} finally {
		for (const child of running) {
			if (child.exitCode === null && child.signalCode === null) {
				const exit = exited(child);
				child.kill("SIGTERM");
				await withDeadline(exit, "orange serve stop", 15_000).catch(() => child.kill("SIGKILL"));
			}
		}
		await rm(directory, { force: true, recursive: true });
	}
});

test("orange d1 migrations apply --remote migrates the linked cluster's database", async () => {
	const engine = await startStandaloneEngine();
	const cluster = "acme";
	const cloud = await startRivetCloudDouble({
		cluster,
		engine: { adminToken, domain: new URL(engine.endpoint).host },
		regions: ["iad"],
		token: "cloud-token",
	});
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "examples", "d1-migrations"));
	const home = await mkdtemp(join(tmpdir(), "open-orange-home-"));
	const env = { CI: "1", HOME: home, NO_COLOR: "1", RIVET_ENDPOINT: "" };
	const orange = (args: readonly string[]) => runCli([...args, "--cloud-api", cloud.url], env, project.directory);
	let serve: RunningServe | undefined;
	try {
		const apply = ["d1", "migrations", "apply", "DB", "--remote"];
		const notLinked = await orange(apply);
		assert.equal(notLinked.code, 1, notLinked.output);
		assert.match(notLinked.output, /Run `orange login` and `orange link --cluster <name>`, or set RIVET_ENDPOINT/);
		assert.doesNotMatch(notLinked.output, /Looks like a bug/);

		const login = await orange(["login", "--no-browser"]);
		assert.equal(login.code, 0, login.output);
		const link = await orange(["link", "--cluster", cluster]);
		assert.equal(link.code, 0, link.output);

		// No node runs the database: the command waits for one, as a deploy that starts its nodes
		// while it migrates needs, then names the cause instead of a gateway timeout.
		const select = ["d1", "execute", "DB", "--remote", "--command", "select 1 as one"];
		const noNode = await orange(select);
		assert.equal(noNode.code, 1, noNode.output);
		assert.match(noNode.output, /No `orange serve` node is connected to the Rivet Engine at .* yet\. Waiting for one/);
		assert.match(noNode.output, /No `orange serve` node connected to the Rivet Engine at .* in time, so the remote D1 database could not run/);
		assert.doesNotMatch(noNode.output, /Looks like a bug/);

		// A node that connects while the command waits runs it.
		const port = await freePort();
		const waiting = orange(select);
		serve = await startServe(project.directory, engine.endpoint, port);
		const served = await waiting;
		assert.equal(served.code, 0, served.output);
		assert.match(served.output, /"one": 1|│ 1 /);
		const before = await fetch(`http://127.0.0.1:${port}/comments`);
		assert.equal(before.status, 500, "the table does not exist before the migrations");

		const applied = await orange(apply);
		assert.equal(applied.code, 0, applied.output);
		const after = await fetch(`http://127.0.0.1:${port}/comments`);
		assert.equal(after.status, 200, serve.output());
		// RIVET_ENDPOINT still overrides the link.
		const again = await runCli([...apply, "--cloud-api", "http://127.0.0.1:9"], { ...env, RIVET_ENDPOINT: engine.endpoint }, project.directory);
		assert.match(again.output, /No migrations to apply/);
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve?.child.kill("SIGKILL"));
		}
		await project.dispose();
		await rm(home, { force: true, recursive: true });
		await cloud.close();
		await engine.stop();
	}
});

// The gateway's answers when no node connected in time. The proxy gives them at once, because the
// Engine waits 45 s first and each version has only one of them: 3.1.4 added actor.no_nodes.
test("orange d1 execute --remote says that no node connected, for each Engine version's answer", async () => {
	const namespace = await createNamespace(engine);
	const proxy = await startRecordingGatewayProxy(namespace.endpoint);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "examples", "d1-migrations"));
	const home = await mkdtemp(join(tmpdir(), "open-orange-home-"));
	try {
		for (const { status, ...error } of [
			{ code: "request_timeout", group: "guard", message: "Timed out waiting for the actor to become ready.", status: 504 },
			{ code: "no_nodes", group: "actor", message: "No node in the actor's pool was available to run it before the request's deadline.", status: 503 },
		]) {
			const answered = proxy.answerNextWith({ error, method: "POST", path: /^\/gateway\//, status });
			const query = await runCli(
				["d1", "execute", "DB", "--remote", "--command", "select 1 as one"],
				{ CI: "1", HOME: home, NO_COLOR: "1", RIVET_ENDPOINT: proxy.endpoint },
				project.directory,
			);
			await withDeadline(answered, `the proxy's ${error.group}.${error.code}`, 1_000);
			assert.equal(query.code, 1, query.output);
			assert.match(query.output, /No `orange serve` node connected to the Rivet Engine at .* in time, so the remote D1 database could not run/);
			assert.doesNotMatch(query.output, /Looks like a bug/);
		}
	} finally {
		await project.dispose();
		await rm(home, { force: true, recursive: true });
		await proxy.close();
	}
});

// rivet-dev/open-orange#92: a deploy step runs `orange d1 --remote` beside the running nodes, and
// its runtime used to delete the Worker's cron jobs on the Engine.
test("orange d1 execute --remote leaves the deployed Worker's cron running", { timeout: 300_000 }, async () => {
	const namespace = await createNamespace(engine);
	const directory = await mkdtemp(join(tmpdir(), "open-orange-serve-d1-cron-"));
	const home = await mkdtemp(join(tmpdir(), "open-orange-home-"));
	let serve: RunningServe | undefined;
	try {
		await writeFile(
			join(directory, "wrangler.jsonc"),
			JSON.stringify({
				compatibility_date: "2026-09-03",
				d1_databases: [{ binding: "DB", database_id: "ticks", database_name: "ticks" }],
				main: "index.js",
				name: "d1-cron",
				triggers: { crons: ["* * * * *"] },
			}),
		);
		await writeFile(
			join(directory, "index.js"),
			`const table = (env) => env.DB.prepare("CREATE TABLE IF NOT EXISTS ticks (time INTEGER NOT NULL)").run();
export default {
	async scheduled(event, env) {
		await table(env);
		await env.DB.prepare("INSERT INTO ticks (time) VALUES (?)").bind(event.scheduledTime).run();
	},
	async fetch(request, env) {
		await table(env);
		const row = await env.DB.prepare("SELECT MAX(time) AS last FROM ticks").first();
		return Response.json(row.last);
	},
};
`,
		);
		const port = await freePort();
		serve = await startServe(directory, namespace.endpoint, port);
		const lastTick = async (): Promise<unknown> => await (await fetch(`http://127.0.0.1:${port}/`)).json();
		// A tick proves the job exists on the Engine before the command runs.
		await waitFor("a first cron tick", async () => typeof (await lastTick()) === "number", 90_000);
		const query = await runCli(
			["d1", "execute", "DB", "--remote", "--command", "SELECT COUNT(*) FROM ticks"],
			{ CI: "1", HOME: home, NO_COLOR: "1", RIVET_ENDPOINT: namespace.endpoint },
			directory,
		);
		assert.equal(query.code, 0, query.output);
		// The first tick that starts after the command ended.
		const nextTick = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
		await waitFor(
			"a cron tick after the D1 command",
			async () => {
				const last = await lastTick();
				return typeof last === "number" && last >= nextTick;
			},
			nextTick - Date.now() + 30_000,
		);
	} finally {
		await stopServe(serve);
		await rm(directory, { force: true, recursive: true });
		await rm(home, { force: true, recursive: true });
	}
});
