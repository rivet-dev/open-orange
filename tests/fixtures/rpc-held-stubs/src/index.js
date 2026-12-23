import { DurableObject, RpcTarget } from "cloudflare:workers";

async function outcome(call) {
	try {
		return await call;
	} catch {
		return "rejected";
	}
}

class Channel extends RpcTarget {
	constructor(root) {
		super();
		this.root = root;
	}

	ping(value) {
		return `pong:${value}`;
	}

	stopRoot() {
		this.root.stop();
	}

	subscribe(callback) {
		this.root.callback = callback.dup();
	}
}

// Keeps a stub that a call passed it, as an Agents SDK facet keeps the channel to its root.
export class Holder extends DurableObject {
	hold(channel) {
		const held = channel.dup();
		this.ping = (value) => held.ping(value);
	}

	holdFunction(callback) {
		const held = callback.dup();
		this.ping = (value) => held(value);
	}

	holdThenThrow(channel) {
		this.hold(channel);
		throw new Error("thrown after dup()");
	}

	subscribe(channel) {
		return channel.subscribe((value) => `pong:${value}`);
	}

	dropPing(channel) {
		channel.ping("nothing awaits this");
	}

	dropWrite(writable) {
		const writer = writable.getWriter();
		writer.write(new Uint8Array(1)).catch(() => undefined);
		writer.close().catch(() => undefined);
	}

	noop() {}

	plain() {
		return { ok: true };
	}

	respond() {
		return new Response(new Uint8Array(1024 * 1024));
	}

	async pingHeld(value) {
		return this.ping === undefined ? "nothing held" : await outcome(this.ping(value));
	}

	async stopCaller(channel) {
		const stop = await outcome(channel.stopRoot());
		this.afterStop = [stop, await outcome(channel.ping("after stop"))];
	}

	readAfterStop() {
		return this.afterStop ?? "running";
	}
}

export class Root extends DurableObject {
	facet() {
		return this.ctx.facets.get("holder", () => ({ class: this.ctx.exports.Holder }));
	}

	async give(name, method) {
		const holder = this.env.HOLDER.getByName(name);
		if (method === "holdFunction") await holder.holdFunction((value) => `pong:${value}`);
		else await holder[method](new Channel(this));
	}

	async giveFacet() {
		await this.facet().hold(new Channel(this));
	}

	pingFacet(value) {
		return this.facet().pingHeld(value);
	}

	async pingCallback(value) {
		return await outcome(this.callback(value));
	}

	async giveAndDrop(name) {
		const holder = this.env.HOLDER.getByName(name);
		await holder.dropPing(new Channel(this));
		await holder.dropWrite(new WritableStream());
	}

	// Keeps every result and disposes none. None of them holds a stub.
	async keepResults(name) {
		const holder = this.env.HOLDER.getByName(name);
		const response = await holder.respond();
		this.results = [await holder.plain(() => 1), await holder.plain(new Headers()), response];
		// The body arrives in full, also after its session had time to close.
		await new Promise((resolve) => setImmediate(resolve));
		return (await response.arrayBuffer()).byteLength;
	}

	// The call returns, and its session closes, while a write is not durable yet.
	async stopWhileWriting(name) {
		let returned = false;
		const call = this.env.HOLDER.getByName(name).noop(new Channel(this)).then(() => {
			returned = true;
		});
		for (let count = 0; !returned; count += 1) {
			this.ctx.storage.put("count", count);
			await (count % 50 === 0 ? new Promise((resolve) => setImmediate(resolve)) : undefined);
		}
		await call;
		this.stop();
	}

	// The reset drops this write, and every frame that waits for it.
	stop() {
		this.ctx.storage.put("stopped", true);
		this.ctx.abort("stopped");
	}
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const name = url.searchParams.get("name");
		const method = url.searchParams.get("method");
		const holder = env.HOLDER.getByName(name);
		const root = env.ROOT.getByName(name);
		switch (url.pathname) {
			case "/object-gives":
				await outcome(root.give(name, method));
				return new Response(await holder.pingHeld("during"));
			case "/facet-gives":
				await root.giveFacet();
				return new Response(await root.pingFacet("during"));
			case "/worker-gives":
				await outcome(holder.hold(new Channel()));
				return new Response(await holder.pingHeld("during"));
			case "/object-keeps":
				await root.give(name, "subscribe");
				return new Response(await root.pingCallback("later"));
			case "/object-drops":
				await root.giveAndDrop(name);
				return new Response("dropped");
			case "/object-keeps-results":
				return new Response(String(await root.keepResults(name)));
			case "/root-stops-writing":
				return new Response(await outcome(root.stopWhileWriting(name)));
			case "/root-stops":
				return new Response(await outcome(root.stop()));
			case "/ping":
				return new Response(await holder.pingHeld("later"));
			case "/ping-facet":
				return new Response(await root.pingFacet("later"));
			case "/after-stop":
				return Response.json(await holder.readAfterStop());
			default:
				return new Response("not found", { status: 404 });
		}
	},
};
