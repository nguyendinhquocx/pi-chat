/** The real client against the real Worker and Durable Object, both on this machine. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { Miniflare } from "miniflare";
import type { RoomClient, SocketLike } from "../../src/interfaces.ts";
import { randomId } from "../../src/protocol/encoding.ts";
import { itemKey, RoomStore } from "../../src/store/store.ts";
import { waitFor } from "../client/helpers.ts";

const TOKEN = "e2e-token";
const here = fileURLToPath(new URL(".", import.meta.url));
let mf: Miniflare;
let tmp: string;
let relayUrl: string;
const clients: RoomClient[] = [];
const sockets: { send(data: string): void }[] = [];
const sent: string[] = [];

before(async () => {
	tmp = await mkdtemp(join(here, ".bundle-"));
	const outfile = join(tmp, "worker.mjs");
	await esbuild.build({
		entryPoints: [join(here, "../../relay/src/index.ts")],
		bundle: true,
		format: "esm",
		platform: "neutral",
		target: "es2022",
		external: ["cloudflare:workers"],
		outfile,
		logLevel: "warning",
	});
	mf = new Miniflare({
		scriptPath: outfile,
		modules: true,
		compatibilityDate: "2026-01-01",
		host: "127.0.0.1",
		port: 0,
		durableObjects: { ROOM: { className: "GroupRoom", useSQLite: true } },
		bindings: { ROOM_CREATE_TOKEN: TOKEN },
	});
	relayUrl = (await mf.ready).origin.replace(/^http/, "ws");
});

after(async () => {
	for (const client of clients) client.stop();
	await mf?.dispose();
	if (tmp) await rm(tmp, { recursive: true, force: true });
});

/** Records every frame so the test can check that no plain text goes over the wire. */
const connect = (url: string): SocketLike => {
	const socket = new WebSocket(url) as unknown as SocketLike;
	const send = socket.send.bind(socket);
	socket.send = (data) => {
		sent.push(data);
		send(data);
	};
	sockets.push(socket);
	return socket;
};

async function machine(dir?: string) {
	const store = new RoomStore(dir ?? (await mkdtemp(join(tmp, "m-"))));
	const client = (await import("../../src/client/index.ts")).createRoomClient({ store, connect });
	clients.push(client);
	return { client, store };
}

const chats = (store: RoomStore) => store.items().filter((i) => i.kind === "chat").map((i) => i.data.text as string);

test("create, invite, approve, chat both ways, mailbox while off, removal", { timeout: 60_000 }, async () => {
	const an = await machine();
	const binh = await machine();
	await an.client.createGroup({ relayUrl, token: TOKEN, name: "an" });
	const invite = await an.client.createInvite();
	const joined = binh.client.join({ code: invite.code, name: "binh" }, () => undefined);
	const request = await waitFor(() => an.store.items().find((i) => i.kind === "join"), "join request");
	await an.client.approveJoin(request);
	await joined;
	await waitFor(() => binh.client.snapshot().connection === "online", "binh online");
	const binhPub = (await waitFor(() => an.client.snapshot().peers.find((p) => p.name === "binh" && p.online), "binh visible")).pub;
	const anPub = binh.client.snapshot().peers.find((p) => p.name === "an")!.pub;

	const send = (from: RoomClient, to: string, text: string) =>
		from.send(to, { type: "chat", body: { text, room: false } }, { mid: randomId(16), preview: text });

	const first = await send(an.client, binhPub, "chao-binh-canary");
	await waitFor(() => chats(binh.store).includes("chao-binh-canary"), "binh got the message");
	await waitFor(() => an.store.outStatus(first.mid).state === "delivered", "receipt back to an");
	await send(binh.client, anPub, "chao-an");
	await waitFor(() => chats(an.store).includes("chao-an"), "an got the reply");

	binh.client.setEnabled(false);
	await waitFor(() => an.client.snapshot().peers.find((p) => p.name === "binh")?.online === false, "binh offline");
	const queued: { mid: string }[] = [];
	for (let i = 1; i <= 5; i++) queued.push(await send(an.client, binhPub, `offline-${i}`));
	for (const entry of queued) assert.equal(an.store.outStatus(entry.mid).state, "stored");
	binh.client.setEnabled(true);
	await waitFor(() => chats(binh.store).filter((t) => t.startsWith("offline-")).length === 5, "mailbox drained");
	assert.deepEqual(chats(binh.store).filter((t) => t.startsWith("offline-")), [1, 2, 3, 4, 5].map((i) => `offline-${i}`));
	await waitFor(() => queued.every((q) => an.store.outStatus(q.mid).state === "delivered"), "all receipts");

	assert.equal(sent.some((frame) => frame.includes("canary")), false, "plain text never leaves the machine");
	assert.ok(an.store.outRecord(first.mid));
	assert.ok(binh.store.item(itemKey(anPub, first.mid)));

	await an.client.removeMember(binhPub);
	await waitFor(() => binh.client.snapshot().connection === "blocked", "binh learns it was removed");
	assert.equal(binh.client.snapshot().blockedReason, "removed");
});

test("latency of fifty messages on a local relay", { timeout: 60_000 }, async () => {
	const an = await machine();
	const binh = await machine();
	await an.client.createGroup({ relayUrl, token: TOKEN, name: "an" });
	const invite = await an.client.createInvite();
	const joined = binh.client.join({ code: invite.code, name: "binh" }, () => undefined);
	await an.client.approveJoin(await waitFor(() => an.store.items().find((i) => i.kind === "join"), "join request"));
	await joined;
	const pub = await waitFor(() => an.client.snapshot().peers.find((p) => p.name === "binh" && p.online), "binh online");
	const times: number[] = [];
	for (let i = 0; i < 50; i++) {
		const start = performance.now();
		const { mid } = await an.client.send(pub.pub, { type: "chat", body: { text: `m${i}`, room: false } }, { mid: randomId(16), preview: `m${i}` });
		await waitFor(() => an.store.outStatus(mid).state === "delivered", `receipt ${i}`);
		times.push(performance.now() - start);
	}
	times.sort((a, b) => a - b);
	console.log(`# send-to-receipt p50=${Math.round(times[25]!)}ms p95=${Math.round(times[47]!)}ms`);
	assert.equal(new Set(chats(binh.store)).size, 50);
	assert.equal(chats(binh.store).length, 50);
});
