import browser from "webextension-polyfill";
import { BiometricKeyStore } from "@padloc/core/src/platform";
import { base64ToBytes, bytesToBase64 } from "@padloc/core/src/encoding";
import { Err, ErrorCode } from "@padloc/core/src/error";

const META_STORAGE_KEY = "padloc_offline_webauthn_meta";
const KEY_PREFIX = "padloc_offline_key_";

export interface OfflineWebAuthnMeta {
    rpId: string;
    credentialId: string;
}

function base64UrlToUint8Array(value: string): Uint8Array {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

/**
 * Stores the 32-byte AES key used to decrypt `rememberedMasterKey` locally in
 * extension storage and gates retrieval behind a local WebAuthn platform
 * authenticator (Touch ID / Windows Hello) assertion that works 100% offline.
 */
export class WebAuthnOfflineBiometricKeyStore implements BiometricKeyStore {
    async isSupported(): Promise<boolean> {
        if (typeof window === "undefined" || !window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable) {
            return false;
        }
        try {
            return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
        } catch {
            return false;
        }
    }

    async saveMeta(meta: OfflineWebAuthnMeta): Promise<void> {
        if (!meta.rpId || !meta.credentialId) return;
        await browser.storage.local.set({ [META_STORAGE_KEY]: meta });
    }

    async storeKey(id: string, key: Uint8Array): Promise<void> {
        if (key.length !== 32) {
            throw new Err(ErrorCode.BAD_REQUEST, "Invalid biometric key.");
        }
        await browser.storage.local.set({
            [`${KEY_PREFIX}${id}`]: bytesToBase64(key, false),
        });
    }

    async getKey(id: string): Promise<Uint8Array> {
        const storageKey = `${KEY_PREFIX}${id}`;
        const result = await browser.storage.local.get([storageKey, META_STORAGE_KEY]);
        const encodedKey = result[storageKey] as string | undefined;
        const meta = result[META_STORAGE_KEY] as OfflineWebAuthnMeta | undefined;

        if (!encodedKey || !meta?.rpId || !meta?.credentialId) {
            throw new Err(
                ErrorCode.NOT_FOUND,
                "Offline biometric unlock is not cached yet. Unlock once while online to enable it."
            );
        }

        if (!(await this.isSupported()) || !navigator.credentials?.get) {
            throw new Err(ErrorCode.NOT_SUPPORTED, "Biometric authentication is not available.");
        }

        const challenge = new Uint8Array(32);
        crypto.getRandomValues(challenge);

        try {
            const credIdBytes = base64UrlToUint8Array(meta.credentialId);
            const assertion = await navigator.credentials.get({
                publicKey: {
                    challenge,
                    rpId: meta.rpId,
                    allowCredentials: [
                        {
                            id: credIdBytes.buffer as ArrayBuffer,
                            type: "public-key",
                        },
                    ],
                    userVerification: "required",
                    timeout: 60000,
                },
            });
            if (!assertion) {
                throw new Err(ErrorCode.AUTHENTICATION_FAILED, "Biometric verification was cancelled.");
            }
        } catch (err) {
            if (err instanceof Err) throw err;
            throw new Err(ErrorCode.AUTHENTICATION_FAILED, "Biometric authentication was cancelled or failed.");
        }

        const bytes = base64ToBytes(encodedKey);
        if (bytes.length !== 32) {
            throw new Err(ErrorCode.INVALID_RESPONSE, "Invalid biometric key.");
        }
        return bytes;
    }
}
