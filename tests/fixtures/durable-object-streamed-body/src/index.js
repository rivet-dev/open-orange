import { DurableObject } from "cloudflare:workers";

const text = new TextEncoder();

// Reads the whole body and says what arrived: its size and SHA-256, or the error that ended it.
async function describeBody(body) {
	const chunks = [];
	let size = 0;
	try {
		for await (const chunk of body) {
			chunks.push(chunk);
			size += chunk.byteLength;
		}
	} catch (error) {
		return `error after ${size} bytes: ${error}`;
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return `${size} ${[...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export class Counter extends DurableObject {
	fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname === "/throw") throw new Error("not today");
		// Answers with the request body as the response body.
		if (pathname === "/echo") return new Response(request.body);
		// Answers without reading the body, and drops it.
		if (pathname === "/cancel") {
			void request.body?.cancel();
			return new Response("cancelled\n");
		}
		// Answers first, then reads the body while the answer streams, as `git http-backend` does.
		const { readable, writable } = new TransformStream();
		const writer = writable.getWriter();
		void writer.write(text.encode("started\n"));
		void describeBody(request.body).then(async (line) => {
			await writer.write(text.encode(`${line}\n`));
			await writer.close();
		});
		return new Response(readable);
	}
}

// Sends 8 MiB to the object 20 times and returns each different answer or error once.
async function answersToUploads(object, request) {
	const body = await request.arrayBuffer();
	const answers = new Set();
	for (let sent = 0; sent < 20; sent += 1) {
		try {
			const response = await object.fetch(request.url, { body, method: "POST" });
			answers.add(await response.text());
		} catch (error) {
			answers.add(String(error));
		}
	}
	return [...answers];
}

export default {
	async fetch(request, env) {
		const { pathname } = new URL(request.url);
		const object = env.COUNTER.getByName("a");
		if (pathname === "/cancel" || pathname === "/throw") {
			return Response.json(await answersToUploads(object, request));
		}
		return object.fetch(request);
	},
};
