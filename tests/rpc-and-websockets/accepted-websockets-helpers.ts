// Helpers that the accepted WebSocket test files share.
import { join } from "node:path";

import {
	collectMessages,
	copyProject,
	repositoryRoot,
	waitFor,
	withDeadline,
	type ClientWebSocket,
	type RunningOrangeDev,
	type TemporaryProject,
} from "../harness/orange-dev.js";

export const slept = "old=SleepFinalize new=Terminated";
export const hibernated = "event=hibernated";
// Past Orange's 10 second sleep timeout, with a margin.
export const pastSleepTimeoutMs = 16_000;

export interface Reply {
	attachment: string;
	autoResponseAt: number | null;
	boot: string;
	bornAt: number;
	constructedWith: number;
	count: number;
	everyone: number;
	fetchDoneBy: string | null;
	message: string;
	messages: number;
	sameName: number;
	tags: string[];
	timerFiredBy: string | null;
}

export function socketUrl(dev: RunningOrangeDev, room: string, name: string): string {
	return `${dev.origin}/socket?room=${room}&name=${name}`;
}

export async function ask(socket: ClientWebSocket, message: string): Promise<Reply> {
	const replies = collectMessages(socket, 1);
	socket.send(message);
	const [reply] = await withDeadline(replies, `reply to ${message}`);
	return JSON.parse(String(reply)) as Reply;
}

export function sleeps(dev: RunningOrangeDev): number {
	return dev.output().split(slept).length - 1;
}

export async function waitForSleep(dev: RunningOrangeDev, before: number): Promise<void> {
	await waitFor("the object to sleep", () => sleeps(dev) > before, 60_000);
}

// An idle object with accepted sockets hibernates and keeps its actor, so it logs this in place of a sleep.
export function hibernations(dev: RunningOrangeDev): number {
	return dev.output().split(hibernated).length - 1;
}

export async function waitForHibernations(dev: RunningOrangeDev, before: number, count = 1): Promise<void> {
	await waitFor("the object to hibernate", () => hibernations(dev) >= before + count, 60_000);
}

export function closeOf(socket: ClientWebSocket): Promise<{ code: number; reason: string }> {
	return new Promise((resolve) => {
		socket.once("close", (code: unknown, reason: unknown) => {
			resolve({ code: Number(code), reason: String(reason) });
		});
	});
}

export async function withProject(run: (project: TemporaryProject) => Promise<void>): Promise<void> {
	const project = await copyProject(join(repositoryRoot, "tests", "fixtures", "accepted-websockets"));
	try {
		await run(project);
	} finally {
		await project.dispose();
	}
}

export const logs = { actorLifecycleLogs: true };

export async function boot(dev: RunningOrangeDev, room: string): Promise<string> {
	return await (await fetch(`${dev.origin}/boot?room=${room}`)).text();
}
