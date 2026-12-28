import { canonicalBytes, type Json, unb64 } from "./encoding.ts";

/** Ed25519 verification. The relay uses WebCrypto, the client libsodium; both must agree. */
export interface SignatureVerifier {
	verify(publicKey: string, message: Uint8Array<ArrayBuffer>, signature: string): Promise<boolean>;
}

export const webCryptoVerifier: SignatureVerifier = {
	async verify(publicKey, message, signature) {
		try {
			const key = await crypto.subtle.importKey("raw", unb64(publicKey), { name: "Ed25519" }, false, ["verify"]);
			return await crypto.subtle.verify("Ed25519", key, unb64(signature), message);
		} catch {
			return false;
		}
	},
};

/** What each signature covers. The tag keeps one kind of signature from being reused as another. */
export const authPayload = (groupId: string, pub: string, nonce: string, connId: string) =>
	canonicalBytes(["pir-auth-v1", groupId, pub, nonce, connId]);

export const joinPayload = (groupId: string, nonce: string, connId: string, requestId: string, pub: string) =>
	canonicalBytes(["pir-join-sig-v1", groupId, nonce, connId, requestId, pub]);

export const recordPayload = (record: Json) => canonicalBytes(["pir-record-v1", record]);
