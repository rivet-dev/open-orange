import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { GetObjectCommand } from "@aws-sdk/client-s3";

import {
	minioBucketSettings,
	minioSkip,
	s3Client,
	startMinio,
} from "../harness/minio.js";
import { mailpitSkip, startMailpit } from "../harness/mailpit.js";
import { signForwardedHost } from "../../src/serve/front.js";
import {
	collectMessages,
	copyProject,
	openWebSocket,
	repositoryRoot,
	withDeadline,
} from "../harness/orange-dev.js";
import { freePort } from "../harness/free-port.js";
import {
	createNamespace,
	exited,
	spawnServe,
	startServe,
	startStandaloneEngine,
	type RunningServe,
	type StandaloneEngine,
} from "../harness/orange-serve.js";
import {
	previewBindingsFixture,
	stopServe,
	put,
	assertWritesReachTheDeployedStore,
	multiWorkerFixture,
} from "./orange-serve-helpers.js";

// One Engine serves the file's tests, and each test runs in a Rivet namespace of its own. A test
// that stops or restarts the Engine, or needs the `default` namespace, starts an Engine of its own.
let engine: StandaloneEngine;
before(async () => {
	engine = await startStandaloneEngine();
});
after(async () => {
	await engine?.stop();
});

test("under orange serve, an R2 binding with a preview bucket stores objects in the S3 store set for bucket_name", { skip: minioSkip }, async () => {
	const namespace = await createNamespace(engine);
	const store = await startMinio();
	const project = await copyProject(previewBindingsFixture);
	let serve: RunningServe | undefined;
	try {
		// Settings exist only for the deployed bucket name.
		const { bucket, env } = await minioBucketSettings(store, "live-uploads");
		const port = await freePort();
		serve = await startServe(project.directory, namespace.endpoint, port, env);
		await put(serve, port, "/r2/report", "quarterly numbers");

		const client = s3Client(store);
		try {
			const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: "report" }));
			assert.equal(await object.Body?.transformToString(), "quarterly numbers");
		} finally {
			client.destroy();
		}
	} finally {
		await stopServe(serve);
		await project.dispose();
		await store.stop();
	}
});

test("under orange serve, a KV binding with a preview_id writes to the namespace named by id", async () => {
	await assertWritesReachTheDeployedStore(await createNamespace(engine), "/kv/greeting");
});

test("under orange serve, a D1 binding with a preview_database_id writes to the database named by database_id", async () => {
	await assertWritesReachTheDeployedStore(await createNamespace(engine), "/d1/greeting");
});

test("under orange serve, inbound email needs the shared secret, and a provider's form post with it runs email()", { skip: mailpitSkip, timeout: 240_000 }, async () => {
	const namespace = await createNamespace(engine);
	const mailpit = await startMailpit();
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "inbound-email"));
	let serve: RunningServe | undefined;
	const message = "From: Alice <alice@example.org>\r\nTo: inbox@example.com\r\nSubject: Webhook\r\nMessage-ID: <webhook-1@example.org>\r\n\r\nHi.\r\n";
	const form = (): FormData => {
		const body = new FormData();
		// SendGrid Inbound Parse with "POST the raw, full MIME message" on.
		body.set("email", message);
		body.set("envelope", JSON.stringify({ from: "alice@example.org", to: ["inbox@example.com"] }));
		return body;
	};
	try {
		// Without the secret, a deployed Worker has no mail route: the request reaches its fetch().
		const firstPort = await freePort();
		serve = await startServe(project.directory, namespace.endpoint, firstPort, { ORANGE_EMAIL_INBOUND_SECRET: "", ORANGE_EMAIL_SMTP_URL: mailpit.smtpUrl });
		const noRoute = await fetch(`http://127.0.0.1:${firstPort}/cdn-cgi/handler/email`, { body: form(), method: "POST" });
		assert.equal(await noRoute.text(), "the Worker's own fetch()");
		await stopServe(serve);

		const port = await freePort();
		serve = await startServe(project.directory, namespace.endpoint, port, { ORANGE_EMAIL_INBOUND_SECRET: "s3cret-value", ORANGE_EMAIL_SMTP_URL: mailpit.smtpUrl });
		const route = `http://127.0.0.1:${port}/cdn-cgi/handler/email`;
		const unauthenticated = await fetch(route, { body: form(), method: "POST" });
		assert.equal(unauthenticated.status, 401);
		const wrong = await fetch(route, { body: form(), headers: { authorization: "Bearer not-the-secret" }, method: "POST" });
		assert.equal(wrong.status, 401);
		// The secret as the Basic auth password, as a webhook URL https://inbound:<secret>@host carries it.
		const basic = `Basic ${Buffer.from("inbound:s3cret-value").toString("base64")}`;
		const delivered = await fetch(route, { body: form(), headers: { authorization: basic }, method: "POST" });
		assert.equal(delivered.status, 200, `${await delivered.clone().text()}\n${serve.output()}`);
	} finally {
		await stopServe(serve);
		await project.dispose();
	}
	try {
		const received = await mailpit.messages();
		assert.deepEqual(received.map((received) => received.Subject).sort(), ["Re: Webhook", "Webhook"]);
	} finally {
		await mailpit.stop();
	}
});

test("orange serve with several Workers sends each request to the Worker its route names, and the Workers reach each other", { timeout: 240_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(multiWorkerFixture);
	const port = await freePort();
	const metricsPort = await freePort();
	const serve = await startServe(project.directory, namespace.endpoint, port, { RIVETKIT_METRICS_PORT: String(metricsPort) }, [
		"wrangler.jsonc",
		"wrangler.peer.jsonc",
	]);
	try {
		const origin = `http://127.0.0.1:${port}`;
		// Only one runtime serves the cluster's metrics port, so the deployment starts.
		const metrics = await fetch(`http://127.0.0.1:${metricsPort}/metrics`);
		assert.equal(metrics.status, 200, serve.output());
		const json = async (path: string): Promise<unknown> => {
			const response = await fetch(`${origin}${path}`);
			assert.equal(response.status, 200, serve.output());
			return await response.json();
		};
		assert.deepEqual(await json("/"), { host: `127.0.0.1:${port}`, worker: "primary" });
		assert.deepEqual(await json("/api/hello?x=1"), { path: "/api/hello", worker: "peer" });
		// /apix is outside the route's /api/ prefix.
		assert.deepEqual(await json("/apix"), { host: `127.0.0.1:${port}`, worker: "primary" });
		// The first Worker calls the other Worker's Durable Object, which keeps its storage.
		assert.deepEqual(await json("/count"), { count: 1 });
		assert.deepEqual(await json("/count"), { count: 2 });
		const socket = await openWebSocket(`${origin}/ws`);
		const replies = collectMessages(socket, 1);
		socket.send("hi");
		assert.deepEqual(await withDeadline(replies, "WebSocket echo through the front", 15_000), ["echo:hi"]);
		socket.close();
	} finally {
		await stopServe(serve);
		await project.dispose();
	}
});

test("under orange serve, each Worker's cron runs its own handler, and a queue reaches the Worker that consumes it", { timeout: 240_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(multiWorkerFixture);
	const port = await freePort();
	const serve = await startServe(project.directory, namespace.endpoint, port, {}, ["wrangler.jsonc", "wrangler.peer.jsonc"]);
	try {
		const origin = `http://127.0.0.1:${port}`;
		const kv = async (key: string): Promise<unknown> => await (await fetch(`${origin}/kv?key=${key}`)).json();
		assert.deepEqual(await (await fetch(`${origin}/send?text=hello`)).json(), { sent: true });
		// Both crons fire once a minute.
		const deadline = Date.now() + 150_000;
		while ((await kv("cron-primary")) === null || (await kv("cron-peer")) === null || (await kv("queued")) === null) {
			assert.ok(Date.now() < deadline, `crons or queue never ran:\n${serve.output()}`);
			await delay(2_000);
		}
		assert.equal(await kv("cron-primary"), "primary");
		assert.equal(await kv("cron-peer"), "peer");
		assert.equal(await kv("queued"), "peer:hello");
	} finally {
		await stopServe(serve);
		await project.dispose();
	}
});

test("orange serve routes a forwarded host only when its signature matches the secret, and the Worker never sees the forwarding headers", { timeout: 240_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(multiWorkerFixture);
	const port = await freePort();
	const secret = "test-forwarding-secret";
	const serve = await startServe(project.directory, namespace.endpoint, port, { ORANGE_FORWARDED_HOST_SECRET: secret }, [
		"wrangler.jsonc",
		"wrangler.status.jsonc",
	]);
	try {
		const ask = async (headers: Record<string, string>): Promise<unknown> => {
			const response = await fetch(`http://127.0.0.1:${port}/`, { headers });
			assert.equal(response.status, 200, serve.output());
			return await response.json();
		};
		assert.deepEqual(
			await ask({
				"x-orange-forwarded-host": "status.example.test",
				"x-orange-forwarded-host-signature": signForwardedHost(secret, "status.example.test"),
			}),
			{ forwarded: [], host: "status.example.test", worker: "status" },
		);
		assert.deepEqual(
			await ask({
				"x-orange-forwarded-host": "status.example.test",
				"x-orange-forwarded-host-signature": signForwardedHost("wrong-secret", "status.example.test"),
			}),
			{ host: `127.0.0.1:${port}`, worker: "primary" },
		);
		assert.deepEqual(await ask({ "x-orange-forwarded-host": "status.example.test" }), {
			host: `127.0.0.1:${port}`,
			worker: "primary",
		});
	} finally {
		await stopServe(serve);
		await project.dispose();
	}
});

test("orange serve refuses a route with * inside its path and names the route", { timeout: 120_000 }, async () => {
	const project = await copyProject(multiWorkerFixture);
	try {
		const serve = spawnServe(project.directory, { PORT: String(await freePort()), RIVET_ENDPOINT: "http://default:x@127.0.0.1:1" }, [
			"wrangler.jsonc",
			"wrangler.bad-route.jsonc",
		]);
		assert.notEqual(await withDeadline(exited(serve.child), "orange serve exit", 60_000), 0);
		assert.match(serve.output(), /Route "127\.0\.0\.1\/a\*b" is not valid/);
	} finally {
		await project.dispose();
	}
});
