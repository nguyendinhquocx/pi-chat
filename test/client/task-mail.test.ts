import assert from "node:assert/strict";
import { after, test } from "node:test";
import { FakeRelay } from "../support/fake-relay.ts";
import { itemsOf, type Machine, pubOf, setupPair, settle, waitFor } from "./helpers.ts";

const machines: Machine[] = [];
after(() => {
	for (const machine of machines) machine.client.stop();
});

test("a task arrives and is acknowledged; a type the receiver does not know is dropped without a receipt", async () => {
	const relay = new FakeRelay();
	const { owner: an, member: binh } = await setupPair(relay);
	machines.push(an, binh);
	const to = pubOf(an, "binh");

	const sent = await an.client.send(to, { type: "task", body: { text: "run the tests" } }, { preview: "run the tests" });
	const item = await waitFor(() => itemsOf(binh, "task")[0], "task item");
	assert.equal(item.data.text, "run the tests");
	assert.equal(item.mid, sent.mid);
	await waitFor(() => an.store.outStatus(sent.mid).state === "delivered", "receipt");

	// This is the path a 0.1.0 machine takes for "task": it reads it as unknown, acknowledges the relay and says nothing back.
	const problems: string[] = [];
	binh.client.subscribe((event) => event.type === "problem" && problems.push(event.problem));
	const unknown = await an.client.send(to, { type: "from_the_future", body: {} } as never, { preview: "x" });
	await waitFor(() => problems.includes("unreadable"), "unreadable");
	await settle(relay);
	assert.notEqual(an.store.outStatus(unknown.mid).state, "delivered");
});
