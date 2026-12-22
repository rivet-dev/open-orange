import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";

import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { minioBucketSettings, minioSkip, s3Client, startMinio } from "../harness/minio.js";
import { isRecord, repositoryRoot, startOrangeDev, stopProjectEngines } from "../harness/orange-dev.js";

const conflict = "<Error><Code>ConditionalRequestConflict</Code><Message>A conflicting write won.</Message></Error>";

// A proxy in front of a real MinIO server lets another client win between Orange's condition check
// and its put. MinIO never answers 409 ConditionalRequestConflict as AWS S3 does, so the proxy does.
test("a conditional R2 put on S3 checks its condition again when another write wins", { skip: minioSkip, timeout: 180_000 }, async () => {
	const store = await startMinio();
	const { bucket, env } = await minioBucketSettings(store, "uploads");
	const other = s3Client(store);
	// Runs before each put reaches MinIO. Returning true answers the put with a 409.
	let beforePut: () => Promise<boolean> = async () => false;
	const proxy = createServer((incoming, outgoing) => {
		void (async () => {
			const body = await buffer(incoming);
			if (incoming.method === "PUT" && (await beforePut())) {
				outgoing.writeHead(409, { "content-type": "application/xml" }).end(conflict);
				return;
			}
			const { expect: _expect, ...headers } = incoming.headers;
			httpRequest(`${store.endpoint}${incoming.url}`, { headers, method: incoming.method }, (response) => {
				outgoing.writeHead(response.statusCode ?? 500, response.headers);
				response.pipe(outgoing);
			}).end(body);
		})();
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	const projectRoot = await mkdtemp(join(tmpdir(), "open-orange-r2-races-"));
	try {
		await cp(join(repositoryRoot, "tests", "fixtures", "r2", "worker.js"), join(projectRoot, "worker.js"));
		await writeFile(
			join(projectRoot, "wrangler.json"),
			JSON.stringify({ compatibility_date: "2026-09-03", main: "./worker.js", name: "r2-races", r2_buckets: [{ binding: "BUCKET", bucket_name: "uploads" }] }),
		);
		const dev = await startOrangeDev(projectRoot, "wrangler.json", {
			environment: { ...env, ORANGE_R2_UPLOADS_S3_ENDPOINT: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` },
		});
		const put = async (key: string, body: string, options: unknown = {}): Promise<{ body: unknown; status: number }> => {
			const response = await fetch(`${dev.origin}/put?key=${key}&options=${encodeURIComponent(JSON.stringify(options))}`, { body, method: "PUT" });
			return { body: await response.json(), status: response.status };
		};
		const stored = async (key: string): Promise<string | undefined> => {
			const response = await fetch(`${dev.origin}/get?key=${key}`);
			return response.ok ? await response.text() : (await response.body?.cancel(), undefined);
		};
		const once = (race: () => Promise<boolean>): void => {
			beforePut = () => {
				beforePut = async () => false;
				return race();
			};
		};
		const overwrite = (key: string) => async (): Promise<boolean> => {
			await other.send(new PutObjectCommand({ Body: "theirs", Bucket: bucket, Key: key }));
			return false;
		};
		const etag = async (key: string): Promise<unknown> => {
			const first = await put(key, "first");
			assert.ok(isRecord(first.body), JSON.stringify(first));
			return first.body.etag;
		};
		try {
			const deleted = await etag("deleted");
			once(async () => {
				await other.send(new DeleteObjectCommand({ Bucket: bucket, Key: "deleted" }));
				return false;
			});
			assert.deepEqual(await put("deleted", "mine", { onlyIf: { etagMatches: deleted } }), { body: null, status: 200 });
			assert.equal(await stored("deleted"), undefined);

			const replaced = await etag("replaced");
			once(overwrite("replaced"));
			assert.deepEqual(await put("replaced", "mine", { onlyIf: { etagMatches: replaced } }), { body: null, status: 200 });
			assert.equal(await stored("replaced"), "theirs");

			// The condition still holds on the object that won, so R2 stores the put.
			await etag("still-passes");
			once(overwrite("still-passes"));
			assert.notEqual((await put("still-passes", "mine", { onlyIf: { etagDoesNotMatch: "another" } })).body, null);
			assert.equal(await stored("still-passes"), "mine");

			once(async () => true);
			assert.equal((await put("conflict", "mine", { onlyIfHeaders: { "if-none-match": "*" } })).status, 200);
			assert.equal(await stored("conflict"), "mine");

			// The condition holds each time, so `null` would be wrong when the put gives up.
			await etag("always-loses");
			let writes = 0;
			beforePut = async () => {
				writes += 1;
				await other.send(new PutObjectCommand({ Body: `theirs ${writes}`, Bucket: bucket, Key: "always-loses" }));
				return false;
			};
			assert.equal((await put("always-loses", "mine", { onlyIf: { etagDoesNotMatch: "another" } })).status, 500);
			assert.equal(await stored("always-loses"), `theirs ${writes}`);

			beforePut = async () => true;
			assert.equal((await put("always-conflicts", "mine", { onlyIfHeaders: { "if-none-match": "*" } })).status, 500);
			beforePut = async () => false;
			assert.equal(await stored("always-conflicts"), undefined);
		} finally {
			await dev.close();
		}
	} finally {
		await stopProjectEngines(projectRoot);
		await rm(projectRoot, { force: true, recursive: true });
		proxy.close();
		other.destroy();
		await store.stop();
	}
});
