import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface EncryptedSecret {
  keyId: string;
  ciphertext: string;
  iv: string;
  tag: string;
}

const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

function decodeMasterKey(keyring: Record<string, string>, keyId: string): Buffer {
  const raw = keyring[keyId];
  if (!raw) {
    throw new Error(`Master key not found in keyring for keyId "${keyId}"`);
  }

  const keyBuf = /^[0-9a-fA-F]{64}$/.test(raw)
    ? Buffer.from(raw, 'hex')
    : Buffer.from(raw, 'base64');

  if (keyBuf.length !== AES_KEY_BYTES) {
    throw new Error(
      `Invalid master key length for keyId "${keyId}": expected ${AES_KEY_BYTES} bytes, got ${keyBuf.length}`,
    );
  }

  return keyBuf;
}

/**
 * Encrypts a plaintext secret using AES-256-GCM bound to row-level AAD (e.g. `${orgId}:${provider}:${keyId}`).
 */
export function encryptSecret(
  keyring: Record<string, string>,
  activeKeyId: string,
  aad: string,
  plaintext: string,
): EncryptedSecret {
  if (!aad) {
    throw new Error('AAD must be a non-empty string');
  }

  const keyBuf = decodeMasterKey(keyring, activeKeyId);
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyBuf, iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(aad, 'utf8'));

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return {
    keyId: activeKeyId,
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
  };
}

/**
 * Decrypts an AES-256-GCM EncryptedSecret using the keyId-indexed keyring and required matching AAD.
 */
export function decryptSecret(
  keyring: Record<string, string>,
  aad: string,
  blob: EncryptedSecret,
): string {
  if (!aad) {
    throw new Error('AAD must be a non-empty string');
  }

  const keyBuf = decodeMasterKey(keyring, blob.keyId);
  const iv = Buffer.from(blob.iv, 'base64');
  const tag = Buffer.from(blob.tag, 'base64');
  const ciphertext = Buffer.from(blob.ciphertext, 'base64');

  if (iv.length !== GCM_IV_BYTES) {
    throw new Error(`Invalid IV length: expected ${GCM_IV_BYTES} bytes, got ${iv.length}`);
  }
  if (tag.length !== GCM_TAG_BYTES) {
    throw new Error(`Invalid auth tag length: expected ${GCM_TAG_BYTES} bytes, got ${tag.length}`);
  }

  const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
