import { spawnRuntime, type RuntimeProcess, type SpawnRuntimeOptions } from "../../src/runtime/spawn.js";
import { timeoutReport } from "./host-report.js";
import { startupSafetyTimeoutMs } from "./orange-dev.js";

/**
 * Starts the Orange runtime as `spawnRuntime` does, with the tests' startup safety timeout. The
 * runtime's ready message or its exit settles the start, so the timeout only catches a hang. The
 * runtime's output goes to the test's own output.
 */
export async function spawnTestRuntime(options: SpawnRuntimeOptions): Promise<RuntimeProcess> {
	try {
		return await spawnRuntime({ startupTimeoutMs: startupSafetyTimeoutMs, ...options });
	} catch (error) {
		if (error instanceof Error && error.message === "OpenOrange runtime startup timed out") {
			error.message += ` after ${options.startupTimeoutMs ?? startupSafetyTimeoutMs}ms\n${timeoutReport()}`;
		}
		throw error;
	}
}
