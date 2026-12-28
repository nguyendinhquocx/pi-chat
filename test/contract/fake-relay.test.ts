import { test } from "node:test";
import { randomId } from "../../src/protocol/encoding.ts";
import { joinPayload } from "../../src/protocol/verify.ts";
import { FakeRelay } from "../support/fake-relay.ts";
import { makeGroup, relayContract } from "../support/relay-contract.ts";

relayContract("fake relay", () => {
	const relay = new FakeRelay();
	return { url: relay.url, token: relay.token, connect: relay.connect };
});

test("fake relay: unanswered join requests free their slots", async () => {
	const relay = new FakeRelay();
	const group = await makeGroup({ url: relay.url, token: relay.token, connect: relay.connect });
	const inviteId = randomId(16);
	group.ownerRaw.send({ t: "invite_open", inviteId, expiresAt: Date.now() + 600_000 });
	await group.ownerRaw.next("invite_ok");
	const attempt = async () => {
		const joiner = group.crypto.generateIdentity();
		const { raw, nonce, connId } = await group.open();
		const requestId = randomId(16);
		const sig = group.crypto.sign(joiner, joinPayload(group.groupId, nonce, connId, requestId, joiner.pub));
		raw.send({ t: "join", requestId, inviteId, pub: joiner.pub, name: "b", mac: "bWFj", sig });
		return raw;
	};
	for (let i = 0; i < 3; i++) await attempt();
	for (let i = 0; i < 3; i++) await group.ownerRaw.next("join_request");
	await (await attempt()).error("invite_busy");
	relay.now = () => Date.now() + 31_000;
	await attempt();
	await group.ownerRaw.next("join_request");
});
