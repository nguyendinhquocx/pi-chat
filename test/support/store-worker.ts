/** Run as a separate process by the store tests. */
import { loadCrypto } from "../../src/protocol/crypto.ts";
import { type Item, itemKey, RoomStore } from "../../src/store/store.ts";

const [root, job, tag, startAt] = process.argv.slice(2) as [string, string, string, string];
const store = new RoomStore(root);
while (Date.now() < Number(startAt)) await new Promise((resolve) => setTimeout(resolve, 2));

const item = (mid: string): Item => ({
	key: itemKey("", mid), kind: "chat", from: "", name: "x", mid, seq: 0, ts: 1, receivedAt: Date.now(), queued: false,
	expiresAt: Date.now() + 60_000, data: { text: "y".repeat(2000) },
});

if (job === "identity") {
	process.stdout.write(store.identity(await loadCrypto()).pub);
} else if (job === "cards") {
	for (let i = 0; i < 25; i++) {
		store.addItem(item(`${tag}-${i}`));
		store.ensureCard(itemKey("", `${tag}-${i}`));
		store.ensureCard(itemKey("", "shared"));
	}
} else if (job === "group") {
	for (let i = 0; i < 10; i++) {
		store.updateGroup((state) => ({ ...state, invites: [...state.invites, { inviteId: `${tag}-${i}`, secret: "s", expiresAt: 1 }] }));
	}
} else if (job === "claim") {
	const won: number[] = [];
	for (let i = 0; i < 30; i++) if (store.claim(`k${i}`, "send")) won.push(i);
	process.stdout.write(JSON.stringify(won));
} else if (job === "claim-run") {
	process.stdout.write(String(store.claim("job", "run")));
} else if (job === "spam") {
	for (let i = 0; ; i++) {
		store.addItem(item(`${tag}-${i}`));
		if (i === 3) process.stdout.write("started");
	}
}
