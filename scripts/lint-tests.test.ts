import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runLintTests } from "./lint-tests.js";

function project(t: { after(fn: () => void): void }): string {
	const root = mkdtempSync(join(tmpdir(), "lint-tests-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	mkdirSync(join(root, "tests/cli"), { recursive: true });
	mkdirSync(join(root, "scripts"));
	writeFileSync(join(root, "scripts/lint-tests-baseline.json"), "[]\n");
	return root;
}

function capture(): { errors: string[]; io: { error(message: string): void; log(message: string): void } } {
	const errors: string[] = [];
	return { errors, io: { error: (message) => errors.push(message), log: () => undefined } };
}

test("lint:tests fails on a new fixed sleep and names the file, line, and fix", (t) => {
	const root = project(t);
	writeFileSync(join(root, "tests/cli/slow.test.ts"), "test('x', async () => {\n\tawait delay(5_000);\n});\n");
	const output = capture();
	assert.equal(runLintTests([], { io: output.io, root }), 1);
	assert.match(output.errors.join("\n"), /tests\/cli\/slow\.test\.ts:2: fixed-sleep: delay\(5_000\)\n {2}Fix: Wait for the condition with waitFor/);
});

test("lint:tests fails on a new elapsed-time assert but passes the violations in the baseline", (t) => {
	const root = project(t);
	const file = join(root, "tests/cli/timing.test.ts");
	writeFileSync(file, "await delay(5_000);\nassert.ok(elapsed < 500);\n");
	writeFileSync(join(root, "scripts/lint-tests-baseline.json"), JSON.stringify([{ file: "tests/cli/timing.test.ts", match: "delay(5_000)" }]));
	const output = capture();
	assert.equal(runLintTests([], { io: output.io, root }), 1);
	assert.match(output.errors.join("\n"), /timing\.test\.ts:2: elapsed-assert: assert\.ok\(elapsed < 500\)/);
	assert.doesNotMatch(output.errors.join("\n"), /fixed-sleep/);

	writeFileSync(file, "await delay(5_000);\nawait delay(500);\n");
	assert.equal(runLintTests([], { io: capture().io, root }), 0);
});
