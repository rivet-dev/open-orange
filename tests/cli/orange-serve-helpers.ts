// Helpers that the orange serve test files share.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { copyProject, repositoryRoot, startupSafetyTimeoutMs, withDeadline } from "../harness/orange-dev.js";
import { freePort } from "../harness/free-port.js";
import {
	adminToken,
	cliEntrypoint,
	collectOutput,
	exited,
	startServe,
	type EngineNamespace,
	type RunningServe,
} from "../harness/orange-serve.js";

export async function greet(serve: RunningServe, port: number, name: string): Promise<unknown> {
	const response = await fetch(`http://127.0.0.1:${port}/${name}`);
	assert.equal(response.status, 200, serve.output());
	return await response.json();
}

export const engineOutageFixture = join(repositoryRoot, "tests", "fixtures", "engine-outage");

export async function getJson(serve: RunningServe, port: number, path: string): Promise<unknown> {
	const response = await fetch(`http://127.0.0.1:${port}${path}`);
	assert.equal(response.status, 200, serve.output());
	return await response.json();
}

export async function stopChild(child: ChildProcess | undefined): Promise<void> {
	if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
	const exit = exited(child);
	child.kill("SIGTERM");
	await withDeadline(exit, "orange serve stop", 15_000).catch(() => child.kill("SIGKILL"));
}

export interface EngineActor {
	destroy_ts?: number | null;
}

export async function listActors(namespace: EngineNamespace, name: string): Promise<EngineActor[]> {
	const url = new URL(namespace.endpoint);
	const response = await fetch(
		`http://${url.host}/actors?namespace=${namespace.name}&name=${encodeURIComponent(name)}`,
		{ headers: { authorization: `Bearer ${adminToken}` } },
	);
	assert.equal(response.status, 200, await response.clone().text());
	return ((await response.json()) as { actors: EngineActor[] }).actors;
}

// The cron sync runs in the background after `serve` listens and has no
// completion signal, so the test polls the Engine until the deadline.
export async function waitForLiveActorCount(namespace: EngineNamespace, name: string, count: number): Promise<void> {
	const deadline = Date.now() + 30_000;
	for (;;) {
		const actors = (await listActors(namespace, name)).filter((actor) => (actor.destroy_ts ?? null) === null);
		if (actors.length === count) return;
		if (Date.now() > deadline) assert.fail(`expected ${count} live ${name} actors, found ${actors.length}`);
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
	}
}

export async function runCli(
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	cwd: string = repositoryRoot,
): Promise<{ code: number | null; output: string }> {
	const child = spawn(process.execPath, ["--import", fileURLToPath(import.meta.resolve("tsx")), cliEntrypoint, ...args], {
		cwd,
		env: { ...process.env, ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const output = collectOutput(child);
	// The CLI ends a hung remote call itself at its own 60 s timeout; this only catches a CLI that hangs.
	const code = await withDeadline(exited(child), `orange ${args.join(" ")}`, startupSafetyTimeoutMs, output);
	return { code, output: output() };
}

// A deployed Worker binds the stores that `wrangler deploy` binds: R2 `bucket_name`, KV `id`, and
// D1 `database_id`. Their preview variants are for `wrangler dev` only.
export const previewBindingsFixture = join(repositoryRoot, "tests", "fixtures", "preview-bindings");

export async function stopServe(serve: RunningServe | undefined): Promise<void> {
	if (serve === undefined || serve.child.exitCode !== null || serve.child.signalCode !== null) return;
	const exit = exited(serve.child);
	serve.child.kill("SIGTERM");
	await withDeadline(exit, "orange serve stop", 15_000).catch(() => serve.child.kill("SIGKILL"));
}

export async function put(serve: RunningServe, port: number, path: string, body: string): Promise<void> {
	const response = await fetch(`http://127.0.0.1:${port}${path}`, { body, method: "PUT" });
	assert.equal(response.status, 200, `${await response.text()}\n${serve.output()}`);
}

// The fixture's config with only the deployed store of each binding, as another deployment of
// the same Worker would name it.
export async function writeDeployedOnlyConfig(projectDirectory: string): Promise<void> {
	await writeFile(
		join(projectDirectory, "wrangler.jsonc"),
		JSON.stringify({
			compatibility_date: "2026-08-01",
			d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-00000000000a", database_name: "notes" }],
			kv_namespaces: [{ binding: "KV", id: "live-kv" }],
			main: "worker.js",
			name: "preview-bindings",
			r2_buckets: [{ binding: "BUCKET", bucket_name: "live-uploads" }],
		}),
	);
}

// The value must be in the store that a config without the preview name reaches too.
export async function assertWritesReachTheDeployedStore(namespace: EngineNamespace, path: string): Promise<void> {
	const project = await copyProject(previewBindingsFixture);
	let serve: RunningServe | undefined;
	try {
		const firstPort = await freePort();
		serve = await startServe(project.directory, namespace.endpoint, firstPort);
		await put(serve, firstPort, path, "hello from the deployed store");
		await stopServe(serve);

		await writeDeployedOnlyConfig(project.directory);
		const secondPort = await freePort();
		serve = await startServe(project.directory, namespace.endpoint, secondPort);
		const response = await fetch(`http://127.0.0.1:${secondPort}${path}`);
		assert.equal(response.status, 200, `${await response.clone().text()}\n${serve.output()}`);
		assert.equal(await response.text(), "hello from the deployed store");
	} finally {
		await stopServe(serve);
		await project.dispose();
	}
}


export const multiWorkerFixture = join(repositoryRoot, "tests", "fixtures", "serve-multi-worker");

// The resident memory of a process, and of it and its children, in MiB, from /proc.
export async function rssMiB(pid: number): Promise<{ own: number; tree: number }> {
	const { readFile, readdir } = await import("node:fs/promises");
	const children = new Map<number, number[]>();
	const rss = new Map<number, number>();
	for (const entry of await readdir("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const status = await readFile(`/proc/${entry}/status`, "utf8").catch(() => "");
		const parent = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]);
		rss.set(Number(entry), Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0));
		children.set(parent, [...(children.get(parent) ?? []), Number(entry)]);
	}
	let total = 0;
	const pending = [pid];
	while (pending.length > 0) {
		const next = pending.pop() ?? 0;
		total += rss.get(next) ?? 0;
		pending.push(...(children.get(next) ?? []));
	}
	return { own: (rss.get(pid) ?? 0) / 1024, tree: total / 1024 };
}

// Measured on the devbox, 2026-11-06: 3765 MiB before orange serve dropped the unused inline
// source map and stopped esbuild after bundling, 1485 MiB after.
export const largeWorkerLimitMiB = 2400;
// orange serve itself, without its runtime. esbuild writes the bundle, so the bundle never passes
// through this process. Measured on the devbox, 2026-12-07: 265-277 MiB when the bundle came back
// into Node, 177-179 MiB after.
export const serveParentLimitMiB = 230;
