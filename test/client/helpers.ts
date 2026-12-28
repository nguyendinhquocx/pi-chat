import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoomClient } from "../../src/client/index.ts";
import type { Connect, RoomClient, SocketLike } from "../../src/interfaces.ts";
import { RoomStore, type Item } from "../../src/store/store.ts";
import { FakeRelay } from "../support/fake-relay.ts";

// The assertions are written against the Vietnamese texts, whatever the locale of this machine.
process.env.PI_ROOM_LANG = "vi";

export interface Machine {
	client: RoomClient;
	store: RoomStore;
	dir: string;
}

export const tmpStoreDir = (): string => mkdtempSync(join(tmpdir(), "pi-room-test-"));

export function makeMachine(relay: FakeRelay, dir: string = tmpStoreDir(), opts: { now?: () => number; connect?: Connect } = {}): Machine {
	const store = new RoomStore(dir);
	const client = createRoomClient({ store, connect: opts.connect ?? relay.connect, now: opts.now });
	return { client, store, dir };
}

export async function waitFor<T>(probe: () => T | undefined | null | false, message: string, timeoutMs = 8000): Promise<NonNullable<T>> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value) return value as NonNullable<T>;
		if (Date.now() > end) throw new Error(`timeout waiting for ${message}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

export const settle = (relay: FakeRelay): Promise<void> => relay.settle();

export const pubOf = (machine: Machine, name: string): string => {
	const peer = machine.client.snapshot().peers.find((p) => p.name === name);
	if (!peer) throw new Error(`no peer named ${name}; have ${machine.client.snapshot().peers.map((p) => p.name).join(",")}`);
	return peer.pub;
};

export const itemsOf = (machine: Machine, kind: Item["kind"]): Item[] =>
	machine.store.items().filter((item) => item.kind === kind);

/** Create a group on `owner`, join one more machine named `name`, approve it, stop nothing. */
export async function setupPair(relay: FakeRelay, ownerName = "an", memberName = "binh"): Promise<{ owner: Machine; member: Machine }> {
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: ownerName });
	const member = makeMachine(relay);
	await joinViaInvite(relay, owner, member, memberName);
	return { owner, member };
}

export async function joinViaInvite(relay: FakeRelay, owner: Machine, member: Machine, name: string): Promise<void> {
	const invite = await owner.client.createInvite();
	const joined = member.client.join({ code: invite.code, name }, () => undefined);
	const item = await waitFor(
		() => owner.store.items().find((i) => i.kind === "join" && i.data?.name === name),
		"join item at owner",
	);
	await owner.client.approveJoin(item);
	await joined;
	await settle(relay);
	await waitFor(() => member.client.snapshot().connection === "online", "member online");
}

/** Wrap a connect function to drop frames matching `drop`, first `times` times. */
export function droppingConnect(relay: FakeRelay, drop: (frame: any) => boolean, times = 1): { connect: Connect; dropped: () => number } {
	let count = 0;
	const connect: Connect = (url) => {
		const socket = relay.connect(url);
		const original = socket.send.bind(socket);
		socket.send = (data: string) => {
			if (count < times) {
				try {
					const frame = JSON.parse(data);
					if (drop(frame)) {
						count++;
						return;
					}
				} catch {
					/* ping etc */
				}
			}
			original(data);
		};
		return socket as SocketLike;
	};
	return { connect, dropped: () => count };
}

export const relayMailTo = (relay: FakeRelay, pub: string): number => {
	let total = 0;
	for (const group of (relay as any).groups.values()) {
		total += (group.mail as unknown[]).filter((m: any) => m.to === pub).length;
	}
	return total;
};
