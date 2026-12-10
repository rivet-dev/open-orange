import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { defaultSnapshotDir, runApiCheck } from "./api-surface.js";

function capture(): { errors: string[]; io: { error(message: string): void; log(message: string): void }; logs: string[] } {
	const errors: string[] = [];
	const logs: string[] = [];
	return { errors, io: { error: (message) => errors.push(message), log: (message) => logs.push(message) }, logs };
}

test("api:check passes on the committed snapshots", async () => {
	const output = capture();
	assert.equal(await runApiCheck([], output.io), 0, output.errors.join("\n"));
	assert.deepEqual(output.errors, []);
});

test("api:check reports a BREAK and exits 1 when a snapshot entry differs from the code", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "api-surface-"));
	t.after(() => rmSync(directory, { force: true, recursive: true }));
	cpSync(defaultSnapshotDir, directory, { recursive: true });
	const storagePath = join(directory, "storage.txt");
	const committed = readFileSync(storagePath, "utf8");
	const actorLine = committed.split("\n").find((line) => line.startsWith("vector durableObjectActorName("));
	assert.ok(actorLine !== undefined);
	writeFileSync(storagePath, committed.replace(actorLine, actorLine.replace(/-[0-9a-f]{8}$/, "-00000000")));

	const output = capture();
	assert.equal(await runApiCheck([], output.io, directory), 1);
	assert.ok(output.errors.includes(`BREAK: storage.txt: ${actorLine.replace(/-[0-9a-f]{8}$/, "-00000000")}`), output.errors.join("\n"));
	assert.ok(output.errors.includes(`ADD: storage.txt: ${actorLine}`), output.errors.join("\n"));
});
