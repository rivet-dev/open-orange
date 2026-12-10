import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
	copyProject,
	repositoryRoot,
	startOrangeDev,
	withDeadline,
} from "../harness/orange-dev.js";
import { freePort } from "../harness/free-port.js";
import {
	adminToken,
	createNamespace,
	exited,
	spawnServe,
	startServe,
	startStandaloneEngine,
	type RunningServe,
	type StandaloneEngine,
} from "../harness/orange-serve.js";
import {
	greet,
	stopServe,
	rssMiB,
	largeWorkerLimitMiB,
	serveParentLimitMiB,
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

test("orange serve imports a find_additional_modules module at run time", { timeout: 120_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "migrate-modules"));
	let child: ChildProcess | undefined;
	try {
		const port = await freePort();
		const serve = await startServe(project.directory, namespace.endpoint, port);
		child = serve.child;
		// The Worker imports `./skills/greet.mjs` by a computed specifier, so the bundler leaves it
		// to run time, where it resolves against the Worker's own module.
		const response = await fetch(`http://127.0.0.1:${port}/`);
		const body = await response.text();
		assert.equal(response.status, 200, `${body}\n${serve.output()}`);
		assert.deepEqual(JSON.parse(body), { file: "hello from a skill", imported: "imported" });
	} finally {
		if (child !== undefined) {
			const exit = exited(child);
			child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => child?.kill("SIGKILL"));
		}
		await project.dispose();
	}
});

test("orange serve puts the files from find_additional_modules under /bundle", { timeout: 120_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "additional-modules"));
	let child: ChildProcess | undefined;
	try {
		const port = await freePort();
		const serve = await startServe(project.directory, namespace.endpoint, port);
		child = serve.child;
		const response = await fetch(`http://127.0.0.1:${port}/read?path=skills/nested/deep.md`);
		assert.equal(await response.text(), "# deep\n", serve.output());
	} finally {
		if (child !== undefined) {
			const exit = exited(child);
			child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => child?.kill("SIGKILL"));
		}
		await project.dispose();
	}
});

// Rivet 3 clusters run the image as a runner and set the endpoint and the token in
// separate variables, so the endpoint URL carries no credentials.
test("orange serve as a runner serves Durable Objects with RIVET_TOKEN set apart from RIVET_ENDPOINT", async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	let serve: RunningServe | undefined;
	try {
		const port = await freePort();
		serve = await startServe(project.directory, `http://${new URL(namespace.endpoint).host}`, port, {
			RIVET_NAMESPACE: namespace.name,
			RIVET_TOKEN: adminToken,
		});
		assert.deepEqual(await greet(serve, port, "bob"), { greeting: "Hello, bob!", visits: 1 });
		assert.deepEqual(await greet(serve, port, "bob"), { greeting: "Hello, bob!", visits: 2 });
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve?.child.kill("SIGKILL"));
		}
		await project.dispose();
	}
});

test("orange serve builds a Worker for production, as wrangler deploy does", async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "node-env"));
	let serve: RunningServe | undefined;
	try {
		const port = await freePort();
		serve = await startServe(project.directory, `http://${new URL(namespace.endpoint).host}`, port, {
			NODE_ENV: "",
			RIVET_NAMESPACE: namespace.name,
			RIVET_TOKEN: adminToken,
		});
		assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "production");
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve?.child.kill("SIGKILL"));
		}
		await project.dispose();
	}
});

test("orange serve has no local email route, so nobody can forge a deployed Worker's mail over HTTP", async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "email-handler"));
	let serve: RunningServe | undefined;
	try {
		const port = await freePort();
		serve = await startServe(project.directory, `http://${new URL(namespace.endpoint).host}`, port, {
			RIVET_NAMESPACE: namespace.name,
			RIVET_TOKEN: adminToken,
		});
		const response = await fetch(`http://127.0.0.1:${port}/cdn-cgi/handler/email?from=a%40example.net&to=b%40example.com`, {
			body: "Message-ID: <1@example.net>\r\nSubject: forged\r\n\r\nbody\r\n",
			method: "POST",
		});
		assert.deepEqual(await response.json(), { last: null, reachedFetch: "/cdn-cgi/handler/email" });
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve?.child.kill("SIGKILL"));
		}
		await project.dispose();
	}
});

test("orange serve has no local cron route, so nobody can fire a deployed Worker's crons over HTTP", async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "email-handler"));
	let serve: RunningServe | undefined;
	try {
		const port = await freePort();
		serve = await startServe(project.directory, `http://${new URL(namespace.endpoint).host}`, port, {
			RIVET_NAMESPACE: namespace.name,
			RIVET_TOKEN: adminToken,
		});
		const response = await fetch(`http://127.0.0.1:${port}/cdn-cgi/local/scheduled?cron=*`);
		assert.deepEqual(await response.json(), { last: null, reachedFetch: "/cdn-cgi/local/scheduled" });
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve?.child.kill("SIGKILL"));
		}
		await project.dispose();
	}
});

// A Rivet cluster scrapes each runner's metrics from 127.0.0.1:$RIVETKIT_METRICS_PORT.
test("orange serve serves the runner's Prometheus metrics on RIVETKIT_METRICS_PORT", async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	let serve: RunningServe | undefined;
	try {
		const [port, metricsPort] = [await freePort(), await freePort()];
		serve = await startServe(project.directory, namespace.endpoint, port, {
			RIVETKIT_METRICS_PORT: String(metricsPort),
		});
		await greet(serve, port, "dana");
		const metrics = await fetch(`http://127.0.0.1:${metricsPort}/metrics`);
		assert.equal(metrics.status, 200, serve.output());
		assert.match(await metrics.text(), /^# (HELP|TYPE) /m);
		const other = await fetch(`http://127.0.0.1:${metricsPort}/`);
		assert.equal(other.status, 404);
		// The Worker's own port does not expose the runner's metrics.
		const worker = await fetch(`http://127.0.0.1:${port}/metrics`);
		assert.doesNotMatch(await worker.text(), /^# (HELP|TYPE) /m);
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve?.child.kill("SIGKILL"));
		}
		await project.dispose();
	}
});

test("orange serve with an invalid RIVETKIT_METRICS_PORT exits with an error that names it", async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	try {
		const serve = spawnServe(project.directory, {
			PORT: String(await freePort()),
			RIVET_ENDPOINT: namespace.endpoint,
			RIVETKIT_METRICS_PORT: "not-a-port",
		});
		assert.equal(await withDeadline(exited(serve.child), "orange serve", 60_000), 1);
		assert.match(serve.output(), /RIVETKIT_METRICS_PORT must be a TCP port/);
	} finally {
		await project.dispose();
	}
});

test("orange serve without RIVET_ENDPOINT exits with an error that names it", async () => {
	const project = await copyProject(join(repositoryRoot, "examples", "hello-durable-object"));
	try {
		const serve = spawnServe(project.directory, {});
		assert.equal(await withDeadline(exited(serve.child), "orange serve", 30_000), 1);
		assert.match(serve.output(), /RIVET_ENDPOINT/);
	} finally {
		await project.dispose();
	}
});

test("a Worker under orange serve never sees the Rivet endpoint or tokens", async () => {
	const namespace = await createNamespace(engine);
	const directory = await mkdtemp(join(tmpdir(), "open-orange-serve-env-"));
	let serve: RunningServe | undefined;
	try {
		await writeFile(
			join(directory, "wrangler.jsonc"),
			JSON.stringify({
				compatibility_date: "2026-09-03",
				compatibility_flags: ["nodejs_compat"],
				main: "index.js",
				name: "env-probe",
			}),
		);
		await writeFile(
			join(directory, "index.js"),
			`import process from "node:process";
const names = ["RIVET_ENDPOINT", "RIVET_TOKEN"];
export default {
	fetch(request, env) {
		return Response.json(names.map((name) => [name, process.env[name] ?? null, env[name] ?? null]));
	},
};
`,
		);
		const port = await freePort();
		serve = await startServe(directory, namespace.endpoint, port, { RIVET_TOKEN: adminToken });
		const response = await fetch(`http://127.0.0.1:${port}/`);
		assert.deepEqual(await response.json(), [
			["RIVET_ENDPOINT", null, null],
			["RIVET_TOKEN", null, null],
		]);
	} finally {
		if (serve !== undefined) {
			const exit = exited(serve.child);
			serve.child.kill("SIGTERM");
			await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve?.child.kill("SIGKILL"));
		}
		await rm(directory, { force: true, recursive: true });
	}
});

test("under orange serve, request.url takes the scheme the gateway forwards, and orange dev ignores the header", { timeout: 180_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "serve-request-url"));
	const port = await freePort();
	const serve = await startServe(project.directory, namespace.endpoint, port);
	try {
		const url = async (origin: string, headers: Record<string, string>): Promise<unknown> => {
			const response = await fetch(`${origin}/path?q=1`, { headers });
			assert.equal(response.status, 200, serve.output());
			return ((await response.json()) as { url: string }).url;
		};
		const origin = `http://127.0.0.1:${port}`;
		assert.equal(await url(origin, { "x-forwarded-proto": "https" }), `https://127.0.0.1:${port}/path?q=1`);
		assert.equal(await url(origin, {}), `http://127.0.0.1:${port}/path?q=1`);
		assert.equal(await url(origin, { "x-forwarded-proto": "gopher" }), `http://127.0.0.1:${port}/path?q=1`);
		const dev = await startOrangeDev(project.directory);
		try {
			const devUrl = (await url(dev.origin, { "x-forwarded-proto": "https" })) as string;
			assert.ok(devUrl.startsWith("http://"), devUrl);
		} finally {
			await dev.close();
		}
	} finally {
		await stopServe(serve);
		await project.dispose();
	}
});

test("a large Worker under orange serve keeps its deployment's memory small", { skip: process.platform !== "linux", timeout: 240_000 }, async () => {
	const namespace = await createNamespace(engine);
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "serve-request-url"));
	const port = await freePort();
	// About 40 MB of code, as a large real Worker bundles with its dependencies.
	const functions = Array.from({ length: 200_000 }, (_, index) => `export function f${index}(value) { return value + ${index} * 2 + "${"x".repeat(120)}"; }`);
	await writeFile(join(project.directory, "big.js"), functions.join("\n"));
	await writeFile(
		join(project.directory, "worker.js"),
		'import * as big from "./big.js";\nexport default { fetch() { return Response.json({ functions: Object.keys(big).length }); } };\n',
	);
	const serve = await startServe(project.directory, namespace.endpoint, port);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/`);
		assert.deepEqual(await response.json(), { functions: 200_000 }, serve.output());
		const pid = serve.child.pid;
		assert.ok(pid !== undefined);
		const { own, tree } = await rssMiB(pid);
		assert.ok(tree < largeWorkerLimitMiB, `orange serve uses ${Math.round(tree)} MiB`);
		assert.ok(own < serveParentLimitMiB, `orange serve itself uses ${Math.round(own)} MiB`);
	} finally {
		await stopServe(serve);
		await project.dispose();
	}
});
