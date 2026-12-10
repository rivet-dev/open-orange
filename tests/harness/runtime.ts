import { spawnRuntime, type RuntimeProcess, type SpawnRuntimeOptions } from "../../src/runtime/spawn.js";
import { startupSafetyTimeoutMs } from "./orange-dev.js";

/**
 * Starts the Orange runtime as `spawnRuntime` does, with the tests' startup safety timeout. The
 * runtime's ready message or its exit settles the start, so the timeout only catches a hang.
 */
export function spawnTestRuntime(options: SpawnRuntimeOptions): Promise<RuntimeProcess> {
	return spawnRuntime({ startupTimeoutMs: startupSafetyTimeoutMs, ...options });
}
