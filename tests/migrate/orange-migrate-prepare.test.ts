import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { copyProject, repositoryRoot } from "../harness/orange-dev.js";
import { migratorToken, startCloudflareSource } from "../harness/migrate-source.js";
import {
	fixture,
	orange,
	serveStaticAssets,
	readPreparedConfig,
} from "./orange-migrate-helpers.js";

test("a prepared Worker keeps serving the app and the original code does not change", { timeout: 120_000 }, async () => {
	const project = await copyProject(fixture);
	try {
		const before = await readFile(join(project.directory, "worker.js"), "utf8");
		const prepared = await orange(["migrate", "prepare"], project.directory);
		assert.equal(prepared.code, 0, prepared.output);
		assert.match(prepared.output, /wrangler deploy --config wrangler\.migrate\.jsonc/);
		assert.equal(await readFile(join(project.directory, "worker.js"), "utf8"), before);

		const source = await startCloudflareSource(project.directory);
		try {
			assert.equal((await fetch(`${source.origin}/rooms/lobby/write`, { body: "hello", method: "POST" })).status, 200);
			const state = (await (await fetch(`${source.origin}/rooms/lobby/state`)).json()) as { messages: { body: string }[] };
			assert.deepEqual(state.messages.map(({ body }) => body), ["hello"]);
			// The export route is there, and refuses a caller without the token.
			const denied = await fetch(`${source.origin}/__migrate/ROOMS/resolve?name=lobby`);
			assert.equal(denied.status, 401);
		} finally {
			await source.close();
		}
	} finally {
		await project.dispose();
	}
});

test(
	"a prepared Worker still finds its find_additional_modules files, as files and through a dynamic import",
	{ timeout: 120_000 },
	async () => {
		const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "migrate-modules"));
		try {
			const prepared = await orange(["migrate", "prepare"], project.directory);
			assert.equal(prepared.code, 0, prepared.output);
			const source = await startCloudflareSource(project.directory);
			try {
				const response = await fetch(source.origin);
				assert.equal(response.status, 200, `${await response.clone().text()}\n${source.output().slice(-2_000)}`);
				assert.deepEqual(await response.json(), { file: "hello from a skill", imported: "imported" });
			} finally {
				await source.close();
			}
		} finally {
			await project.dispose();
		}
	},
);

test("prepare names each binding whose data it does not move and each generated file that git would commit", { timeout: 120_000 }, async () => {
	const project = await copyProject(fixture);
	try {
		await writeFile(join(project.directory, ".gitignore"), "node_modules/\n.open-orange/\n");
		const first = await orange(["migrate", "prepare"], project.directory);
		assert.equal(first.code, 0, first.output);
		assert.match(first.output, /^! Add wrangler\.migrate\.jsonc to \.gitignore\./m);

		await writeFile(join(project.directory, ".gitignore"), "node_modules/\n.open-orange/\nwrangler.migrate.jsonc\n");
		const quiet = await orange(["migrate", "prepare"], project.directory);
		assert.equal(quiet.code, 0, quiet.output);
		assert.doesNotMatch(quiet.output, /Not moved|\.gitignore/);

		const configPath = join(project.directory, "wrangler.jsonc");
		const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
		await writeFile(
			configPath,
			JSON.stringify({
				...config,
				kv_namespaces: [{ binding: "CACHE", id: "cache-id" }],
				r2_buckets: [{ binding: "FILES", bucket_name: "files" }],
				vars: { GREETING: "hello" },
				vectorize: [{ binding: "VECTORIZE", index_name: "embeddings" }],
			}),
		);
		const prepared = await orange(["migrate", "prepare"], project.directory);
		assert.equal(prepared.code, 0, prepared.output);
		assert.match(prepared.output, /^✓ Prepared Room\. Your code did not change\.$/m);
		const notMoved = /^! Not moved: (.*)\. Their data stays on Cloudflare\./m.exec(prepared.output)?.[1]?.split(", ").sort();
		assert.deepEqual(notMoved, ["CACHE (kv_namespace)", "FILES (r2_bucket)", "VECTORIZE (vectorize)"]);
	} finally {
		await project.dispose();
	}
});

test("migrate commands take Wrangler's --cwd and --env before or after the command", { timeout: 120_000 }, async () => {
	const project = await copyProject(fixture);
	try {
		const configPath = join(project.directory, "wrangler.jsonc");
		const config = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
		// Only the environment has the KV namespace, so its Not moved line shows that -e was read.
		await writeFile(configPath, JSON.stringify({ ...config, env: { staging: { durable_objects: config.durable_objects, kv_namespaces: [{ binding: "CACHE", id: "cache-id" }] } } }));
		const parent = join(project.directory, "..");
		const prepared = await orange(["--cwd", "project", "-e", "staging", "migrate", "prepare"], parent);
		assert.equal(prepared.code, 0, prepared.output);
		assert.match(prepared.output, /^! Not moved: CACHE \(kv_namespace\)\./m);
		assert.match(prepared.output, /^ {2}wrangler deploy --config wrangler\.migrate\.jsonc -e staging$/m);
		assert.ok((await readdir(project.directory)).includes("wrangler.migrate.jsonc"));

		const after = await orange(["migrate", "prepare", "--cwd=project"], parent);
		assert.equal(after.code, 0, after.output);
		assert.doesNotMatch(after.output, /Not moved/);
		const missing = await orange(["migrate", "prepare", "--env"], project.directory);
		assert.equal(missing.code, 2, missing.output);
	} finally {
		await project.dispose();
	}
});

test("prepare sends the migrator's routes to the Worker before static assets, and keeps the app's own rules", { timeout: 120_000 }, async () => {
	const project = await copyProject(fixture);
	try {
		const assets = (runWorkerFirst: unknown) => ({ directory: "./public", not_found_handling: "single-page-application", run_worker_first: runWorkerFirst });
		await serveStaticAssets(project.directory, {
			env: {
				listed: { assets: assets(["/api/*", "/__migrate/*"]) },
				unset: { assets: { directory: "./public", not_found_handling: "single-page-application" } },
				all: { assets: assets(true) },
			},
		});
		const prepared = await orange(["migrate", "prepare"], project.directory);
		assert.equal(prepared.code, 0, prepared.output);
		const config = await readPreparedConfig(project.directory);
		assert.deepEqual(config.assets, assets(["/rooms/*", "/__migrate/*", "/__migrate-d1/*"]));
		assert.deepEqual(config.env.listed.assets.run_worker_first, ["/api/*", "/__migrate/*", "/__migrate-d1/*"]);
		assert.deepEqual(config.env.unset.assets.run_worker_first, ["/__migrate/*", "/__migrate-d1/*"]);
		assert.equal(config.env.all.assets.run_worker_first, true);
	} finally {
		await project.dispose();
	}
});

test("a KV-backed class fails prepare with a clear error, and nothing is written", { timeout: 120_000 }, async () => {
	const project = await copyProject(fixture);
	try {
		const configPath = join(project.directory, "wrangler.jsonc");
		const config = await readFile(configPath, "utf8");
		await writeFile(configPath, config.replace(`"new_sqlite_classes"`, `"new_classes"`));
		const { code, output } = await orange(["migrate", "prepare"], project.directory);
		assert.equal(code, 1, output);
		assert.match(output, /Room is KV-backed\. orange migrate moves only SQLite-backed classes/);
		// The error points at the guide by a URL that opens from anywhere.
		assert.match(output, /See https:\/\/github\.com\/rivet-dev\/open-orange\/blob\/main\/docs\/migrate\.mdx\.$/m);
		assert.ok(!(await readdir(project.directory)).includes("wrangler.migrate.jsonc"));

		// A rename keeps the backend, so the check follows the class to its new name.
		await writeFile(
			configPath,
			config.replace(
				`"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }]`,
				`"migrations": [{ "tag": "v1", "new_classes": ["OldRoom"] }, { "tag": "v2", "renamed_classes": [{ "from": "OldRoom", "to": "Room" }] }]`,
			),
		);
		const renamed = await orange(["migrate", "prepare"], project.directory);
		assert.equal(renamed.code, 1, renamed.output);
		assert.match(renamed.output, /Room is KV-backed\./);
	} finally {
		await project.dispose();
	}
});

test("prepare names every blocker that doctor finds, as an expected failure, not a bug", { timeout: 120_000 }, async () => {
	// A KV-backed `Cart`, and a SQLite `Lobby` with no binding.
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "mixed-bindings"));
	try {
		const { code, output } = await orange(["migrate", "prepare"], project.directory);
		assert.equal(code, 1, output);
		assert.match(output, /^- Cart is KV-backed\./m);
		assert.match(output, /^- Lobby has no binding\./m);
		assert.doesNotMatch(output, /Looks like a bug/);
		assert.ok(!(await readdir(project.directory)).includes("wrangler.migrate.jsonc"));
	} finally {
		await project.dispose();
	}
});

test("prepare keeps a default export that is a class, and the other handlers of a default object", { timeout: 180_000 }, async () => {
	for (const defaultExport of [
		`export default class extends WorkerEntrypoint { fetch() { return new Response("from the class"); } }`,
		`export default { fetch() { return new Response("from the object"); }, scheduled() { globalThis.ran = true; } };`,
	]) {
		const project = await copyProject(fixture);
		try {
			const entry = join(project.directory, "worker.js");
			const source = await readFile(entry, "utf8");
			const replaced = source.slice(0, source.indexOf("export default {")).replace(`import { DurableObject } from "cloudflare:workers";`, `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";`);
			await writeFile(entry, `${replaced}\n${defaultExport}\n`);
			const prepared = await orange(["migrate", "prepare"], project.directory);
			assert.equal(prepared.code, 0, prepared.output);
			const running = await startCloudflareSource(project.directory);
			try {
				const app = await fetch(`${running.origin}/anything`);
				assert.match(await app.text(), /^from the (class|object)$/);
				const denied = await fetch(`${running.origin}/__migrate/ROOMS/resolve?name=x`);
				assert.equal(denied.status, 401);
				const resolved = await fetch(`${running.origin}/__migrate/ROOMS/resolve?name=x`, { headers: { authorization: `Bearer ${migratorToken}` } });
				assert.equal(resolved.status, 200);
			} finally {
				await running.close();
			}
		} finally {
			await project.dispose();
		}
	}
});
