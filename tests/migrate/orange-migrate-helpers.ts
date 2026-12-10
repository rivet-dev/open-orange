// Helpers that the orange migrate test files share.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
	glob,
	mkdir,
	readFile,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
	copyProject,
	repositoryRoot,
	type RunningOrangeDev,
	startOrangeDev as startDev,
	type TemporaryProject,
	withDeadline,
} from "../harness/orange-dev.js";
import {
	type CloudflareSource,
	describeSource,
	migratorToken,
	startCloudflareSource,
} from "../harness/migrate-source.js";

export const fixture = join(repositoryRoot, "tests", "fixtures", "migrate-room");
export const cliEntrypoint = join(repositoryRoot, "src", "bin.ts");

export function startOrange(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): { exited: Promise<number | null>; kill(): void; output(): string } {
	const child = spawn(process.execPath, ["--import", fileURLToPath(import.meta.resolve("tsx")), cliEntrypoint, ...args], {
		cwd,
		env: { ...process.env, CI: "1", NO_COLOR: "1", ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
	return {
		exited: new Promise((done) => child.once("exit", (code) => done(code))),
		kill: () => child.kill("SIGKILL"),
		output: () => output,
	};
}

export async function orange(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; output: string }> {
	const running = startOrange(args, cwd, env);
	const code = await withDeadline(running.exited, `orange ${args.join(" ")}`, 120_000);
	return { code, output: running.output() };
}

// The fixture app, with a single-page app in front of it. As on Cloudflare, only `/rooms/*` reaches
// the Worker first, and any other path that matches no file gets index.html.
export async function serveStaticAssets(projectDirectory: string, extra: Record<string, unknown> = {}): Promise<void> {
	await mkdir(join(projectDirectory, "public"));
	await writeFile(join(projectDirectory, "public", "index.html"), "<!doctype html><title>Rooms</title>\n");
	const configPath = join(projectDirectory, "wrangler.jsonc");
	const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
	const assets = { directory: "./public", not_found_handling: "single-page-application", run_worker_first: ["/rooms/*"] };
	await writeFile(configPath, JSON.stringify({ ...config, assets, ...extra }));
}

export async function readPreparedConfig(projectDirectory: string): Promise<Record<string, any>> {
	const text = await readFile(join(projectDirectory, "wrangler.migrate.jsonc"), "utf8");
	return JSON.parse(text.replace(/^\/\/.*\n/, "")) as Record<string, any>;
}

export interface RoomState {
	alarm: number | null;
	index: boolean;
	kv: Record<string, unknown>;
	messages: { body: string; id: number; rawLength: number | null; rawStart: string | null }[];
	name: string | null;
	nextId: number;
}

// RivetKit hides a failed call's reason from its caller, so a failed assertion shows the runtime's output.
export const runtimeOutputs = new Map<string, () => string>();

export async function startOrangeDev(...args: Parameters<typeof startDev>): Promise<RunningOrangeDev> {
	const running = await startDev(...args);
	runtimeOutputs.set(running.origin, running.output);
	return running;
}

export async function roomState(origin: string, path: string): Promise<RoomState> {
	const response = await fetch(`${origin}${path}/state`);
	if (response.status !== 200) {
		const reason = (runtimeOutputs.get(origin)?.() ?? "").split("\n").filter((line) => line.length < 2_000 && !line.includes("sampled SQLite")).slice(-40).join("\n");
		assert.fail(`${path}/state answered ${response.status}: ${await response.text()}\n${reason}`);
	}
	return (await response.json()) as RoomState;
}

export async function post(origin: string, path: string, body?: string): Promise<void> {
	const response = await fetch(`${origin}${path}`, { body: body ?? null, method: "POST" });
	assert.equal(response.status, 200, `${path}: ${await response.text()}\n${describeSource(origin)}`);
}

// Answers once the object runs again, because a restart fails the calls in flight.
export async function restartRoom(origin: string, path: string): Promise<RoomState> {
	await post(origin, `${path}/restart`);
	// The fixture aborts 50 ms after it answers. Wait past that, so /state reaches the new instance.
	await delay(200);
	const deadline = Date.now() + 30_000;
	for (;;) {
		const response = await fetch(`${origin}${path}/state`);
		if (response.ok) return (await response.json()) as RoomState;
		if (Date.now() > deadline) assert.fail(`${path} did not restart: ${await response.text()}`);
		await delay(100);
	}
}

export async function preparedSource(): Promise<{ project: TemporaryProject; source: CloudflareSource }> {
	const project = await copyProject(fixture);
	const prepared = await orange(["migrate", "prepare"], project.directory);
	assert.equal(prepared.code, 0, prepared.output);
	return { project, source: await startCloudflareSource(project.directory) };
}

export async function destinationProject(workerUrl: string | undefined): Promise<TemporaryProject> {
	const project = await copyProject(fixture);
	if (workerUrl !== undefined) {
		await writeFile(join(project.directory, ".dev.vars"), `ORANGE_MIGRATE_WORKER_URL=${workerUrl}\nWORKER_MIGRATOR_TOKEN=${migratorToken}\n`);
	}
	return project;
}

export interface CloudflareApi {
	close(): Promise<void>;
	// The `cursor` of each list request, in order. The first page has none.
	readonly listCursors: (string | null)[];
	origin: string;
	// Holds the list request with this cursor until `release()`.
	holdPage(cursor: string): { reached: Promise<void>; release(): void };
}

// Cloudflare's list API is the one part of the source with no local runtime, so this stands in for
// it. Everything else that backfill calls is real.
export async function startCloudflareApi(ids: () => readonly string[], pageSize: number): Promise<CloudflareApi> {
	const listCursors: (string | null)[] = [];
	const holds = new Map<string, { reached(): void; released: Promise<void> }>();
	const server: Server = createServer((request, response) => {
		void (async () => {
			const url = new URL(request.url ?? "/", "http://localhost");
			const send = (body: unknown): void => {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ success: true, ...(body as object) }));
			};
			if (url.pathname.endsWith("/workers/durable_objects/namespaces")) {
				send({ result: [{ class: "Room", id: "namespace-1", script: "migrate-room" }], result_info: { total_pages: 1 } });
				return;
			}
			const cursor = url.searchParams.get("cursor");
			listCursors.push(cursor);
			const hold = cursor === null ? undefined : holds.get(cursor);
			if (hold !== undefined) {
				hold.reached();
				await hold.released;
			}
			const start = cursor === null ? 0 : Number(cursor);
			const page = ids().slice(start, start + pageSize);
			const next = start + pageSize;
			send({
				result: page.map((id) => ({ hasStoredData: true, id })),
				result_info: { cursor: next < ids().length ? String(next) : "" },
			});
		})();
	});
	await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
	return {
		close: () =>
			new Promise((closed) => {
				server.closeAllConnections();
				server.close(() => closed());
			}),
		holdPage(cursor) {
			const reached = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			holds.set(cursor, { reached: reached.resolve, released: released.promise });
			return {
				reached: reached.promise,
				release: () => {
					holds.delete(cursor);
					released.resolve();
				},
			};
		},
		listCursors,
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
	};
}

export async function cloudflareIdOf(source: CloudflareSource, name: string): Promise<string> {
	const response = await fetch(`${source.origin}/__migrate/ROOMS/resolve?name=${name}`, {
		headers: { authorization: `Bearer ${migratorToken}` },
	});
	assert.equal(response.status, 200);
	return ((await response.json()) as { id: string }).id;
}

export const backfillEnvironment = (api: CloudflareApi, source: CloudflareSource): NodeJS.ProcessEnv => ({
	CLOUDFLARE_ACCOUNT_ID: "account-1",
	CLOUDFLARE_API_BASE_URL: api.origin,
	CLOUDFLARE_API_TOKEN: "cloudflare-api-token",
	ORANGE_MIGRATE_WORKER_URL: source.origin,
	WORKER_MIGRATOR_TOKEN: migratorToken,
});

// An Orange that answers backfill's check but fails each wake, as when Orange goes down mid-run.
export async function startFailingWakes(orangeOrigin: string): Promise<{ close(): Promise<void>; origin: string }> {
	const server = createServer((request, response) => {
		void (async () => {
			const url = new URL(request.url ?? "/", "http://localhost");
			if (url.searchParams.has("id") || url.searchParams.has("name")) {
				response.writeHead(502, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { code: "migrate.import_failed", message: "Orange is down" } }));
				return;
			}
			const upstream = await fetch(`${orangeOrigin}${request.url ?? "/"}`, { headers: { authorization: request.headers.authorization ?? "" }, method: request.method ?? "GET" });
			response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/plain" });
			response.end(Buffer.from(await upstream.arrayBuffer()));
		})();
	});
	await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
	return {
		close: () =>
			new Promise((closed) => {
				server.closeAllConnections();
				server.close(() => closed());
			}),
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
	};
}

export const engineHeaders = { authorization: "Bearer default" };

export async function engineEndpoint(projectDirectory: string): Promise<string> {
	for await (const path of glob(".open-orange/rivetkit/*/.rivetkit/var/engine/runtime.json", { cwd: projectDirectory })) {
		return (JSON.parse(await readFile(join(projectDirectory, path), "utf8")) as { endpoint: string }).endpoint;
	}
	throw new Error("The project has no running Rivet Engine");
}

// The Room actors on the project's Engine: one for each object that Orange holds.
export async function roomActors(projectDirectory: string): Promise<{ actor_id: string; key: string }[]> {
	const endpoint = await engineEndpoint(projectDirectory);
	const names = (await (await fetch(new URL("/actors/names?namespace=default", endpoint), { headers: engineHeaders })).json()) as { names: Record<string, unknown> };
	const actors: { actor_id: string; key: string }[] = [];
	for (const name of Object.keys(names.names).filter((candidate) => candidate.startsWith("room-"))) {
		const url = new URL("/actors", endpoint);
		url.searchParams.set("namespace", "default");
		url.searchParams.set("name", name);
		const body = (await (await fetch(url, { headers: engineHeaders })).json()) as { actors: { actor_id: string; key: string }[] };
		actors.push(...body.actors);
	}
	return actors;
}

export async function roomActorKeys(projectDirectory: string): Promise<string[]> {
	return (await roomActors(projectDirectory)).map(({ key }) => key).sort();
}

// Stands in for DNS: every client goes through it, and cutover changes where it points.
export async function startFrontDoor(initialTarget: string): Promise<{ close(): Promise<void>; origin: string; pointAt(target: string): void }> {
	let target = initialTarget;
	const server = createServer((request, response) => {
		void (async () => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			const method = request.method ?? "GET";
			const body = chunks.length === 0 ? null : Buffer.concat(chunks);
			const upstream = await fetch(`${target}${request.url ?? "/"}`, { body, method });
			response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/plain" });
			response.end(Buffer.from(await upstream.arrayBuffer()));
		})().catch((error: unknown) => {
			response.writeHead(599);
			response.end(String(error));
		});
	});
	await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
	return {
		close: () =>
			new Promise((closed) => {
				server.closeAllConnections();
				server.close(() => closed());
			}),
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		pointAt: (next) => {
			target = next;
		},
	};
}

// Slows each export page, so a copy takes as long as a large object's would over a real network.
export async function startSlowExportProxy(target: string, delayMs: () => number): Promise<{ close(): Promise<void>; origin: string; exportRequests(): number }> {
	let exportRequests = 0;
	const server = createServer((request, response) => {
		void (async () => {
			const path = request.url ?? "/";
			if (path.includes("/export")) {
				exportRequests += 1;
			}
			// The delay is after the source answers, because a source object with no request for a
			// while restarts, which voids its export. A slow network has requests in flight.
			const upstream = await fetch(`${target}${path}`, { headers: { authorization: request.headers.authorization ?? "" } });
			const answer = await upstream.arrayBuffer();
			if (path.includes("/export")) await delay(delayMs());
			const headers = Object.fromEntries(upstream.headers);
			delete headers["content-encoding"];
			delete headers["content-length"];
			response.writeHead(upstream.status, headers);
			response.end(Buffer.from(answer));
		})().catch((error: unknown) => {
			response.writeHead(599);
			response.end(String(error));
		});
	});
	await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
	return {
		close: () =>
			new Promise((closed) => {
				server.closeAllConnections();
				server.close(() => closed());
			}),
		exportRequests: () => exportRequests,
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
	};
}
