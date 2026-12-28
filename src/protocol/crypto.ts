/**
 * Client-side cryptography. The relay never imports this file.
 * libsodium is loaded on first use so that starting Pi stays cheap.
 */
import { b64, canonicalBytes, sha256, unb64, utf8 } from "./encoding.ts";
import type { SignatureVerifier } from "./verify.ts";

export interface Identity {
	/** Ed25519 public key, base64url */
	pub: string;
	/** Ed25519 secret key, base64url */
	sec: string;
}

export interface ClientCrypto {
	readonly verifier: SignatureVerifier;
	generateIdentity(): Identity;
	sign(identity: Identity, message: Uint8Array): string;
	/** Encrypt and authenticate for one peer: base64url(nonce || box). */
	seal(identity: Identity, peerPub: string, plain: Uint8Array): string;
	/** Throws when the data was not sealed between these two keys. */
	open(identity: Identity, peerPub: string, sealed: string): Uint8Array<ArrayBuffer>;
	newFileKey(): string;
	sealChunk(key: string, blobId: string, index: number, plain: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
	openChunk(key: string, blobId: string, index: number, sealed: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
}

let loading: Promise<ClientCrypto> | undefined;

export function loadCrypto(): Promise<ClientCrypto> {
	loading ??= create().catch((error) => {
		loading = undefined;
		throw error;
	});
	return loading;
}

async function create(): Promise<ClientCrypto> {
	const sodium = (await import("libsodium-wrappers")).default;
	await sodium.ready;

	const own = (identity: Identity) => sodium.crypto_sign_ed25519_sk_to_curve25519(unb64(identity.sec));
	const peer = (pub: string) => sodium.crypto_sign_ed25519_pk_to_curve25519(unb64(pub));
	const buffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);
	/** Key is unique per file, so a nonce derived from the chunk position never repeats and pins the order. */
	const chunkNonce = async (blobId: string, index: number) =>
		(await sha256(canonicalBytes(["pir-chunk-v1", blobId, index]))).subarray(0, sodium.crypto_secretbox_NONCEBYTES);

	return {
		verifier: {
			async verify(publicKey, message, signature) {
				try {
					return sodium.crypto_sign_verify_detached(unb64(signature), message, unb64(publicKey));
				} catch {
					return false;
				}
			},
		},
		generateIdentity() {
			const pair = sodium.crypto_sign_keypair();
			return { pub: b64(pair.publicKey), sec: b64(pair.privateKey) };
		},
		sign(identity, message) {
			return b64(sodium.crypto_sign_detached(message, unb64(identity.sec)));
		},
		seal(identity, peerPub, plain) {
			const nonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES);
			const box = sodium.crypto_box_easy(plain, nonce, peer(peerPub), own(identity));
			const out = new Uint8Array(nonce.length + box.length);
			out.set(nonce);
			out.set(box, nonce.length);
			return b64(out);
		},
		open(identity, peerPub, sealed) {
			const data = unb64(sealed);
			const size = sodium.crypto_box_NONCEBYTES;
			return buffer(sodium.crypto_box_open_easy(data.subarray(size), data.subarray(0, size), peer(peerPub), own(identity)));
		},
		newFileKey() {
			return b64(sodium.crypto_secretbox_keygen());
		},
		async sealChunk(key, blobId, index, plain) {
			return buffer(sodium.crypto_secretbox_easy(plain, await chunkNonce(blobId, index), unb64(key)));
		},
		async openChunk(key, blobId, index, sealed) {
			return buffer(sodium.crypto_secretbox_open_easy(sealed, await chunkNonce(blobId, index), unb64(key)));
		},
	};
}

export const fingerprint = async (pub: string): Promise<string> => {
	const digest = await sha256(utf8(pub));
	return [...digest.subarray(0, 4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};
