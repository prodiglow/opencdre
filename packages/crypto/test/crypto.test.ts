import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { SignJWT, importPKCS8 } from 'jose';
import { describe, expect, it } from 'vitest';
import type { TaskTokenClaims } from '@opencdre/protocol';
import {
  decryptSecret,
  encryptSecret,
  signTaskToken,
  verifyTaskToken,
} from '../src/index.js';

function makeEd25519KeyPair() {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

describe('@opencdre/crypto', () => {
  describe('Ed25519 task tokens', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const validClaims: TaskTokenClaims = {
      org_id: '11111111-1111-4111-8111-111111111111',
      squad_id: '22222222-2222-4222-8222-222222222222',
      task_id: 'task-123',
      budget_key: 'task:task-123',
      purpose: 'phase2_execute',
      attempt_no: 1,
      lease_epoch: 1,
      max_budget_micro_usd: 500_000,
      allowed_models: ['anthropic/claude-sonnet-4'],
      exp: nowSec + 300,
    };

    it('signs and verifies a valid Ed25519 task token', async () => {
      const { publicKey, privateKey } = makeEd25519KeyPair();
      const token = await signTaskToken(privateKey, validClaims);
      expect(typeof token).toBe('string');
      expect(token.split('.')).toHaveLength(3);

      const decoded = await verifyTaskToken(publicKey, token);
      expect(decoded.org_id).toBe(validClaims.org_id);
      expect(decoded.squad_id).toBe(validClaims.squad_id);
      expect(decoded.budget_key).toBe('task:task-123');
      expect(decoded.max_budget_micro_usd).toBe(500_000);
      expect(decoded.allowed_models).toEqual(['anthropic/claude-sonnet-4']);
    });

    it('rejects expired task tokens', async () => {
      const { publicKey, privateKey } = makeEd25519KeyPair();
      const expiredToken = await signTaskToken(privateKey, {
        ...validClaims,
        iat: nowSec - 600,
        exp: nowSec - 60,
      });

      await expect(verifyTaskToken(publicKey, expiredToken)).rejects.toThrow();
    });

    it('rejects tampered payloads and wrong signing keys', async () => {
      const kp1 = makeEd25519KeyPair();
      const kp2 = makeEd25519KeyPair();

      const token = await signTaskToken(kp1.privateKey, validClaims);
      const parts = token.split('.');
      const tamperedPayload = Buffer.from(
        JSON.stringify({ ...validClaims, max_budget_micro_usd: 99_999_999 }),
        'utf8',
      ).toString('base64url');
      const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

      await expect(verifyTaskToken(kp1.publicKey, tamperedToken)).rejects.toThrow();
      await expect(verifyTaskToken(kp2.publicKey, token)).rejects.toThrow();
    });

    it('rejects validly signed tokens that violate token-claims JSON Schema', async () => {
      const { publicKey, privateKey } = makeEd25519KeyPair();
      const signingKey = await importPKCS8(privateKey, 'EdDSA');

      // Missing budget_key and float max_budget_micro_usd
      const invalidSchemaJwt = await new SignJWT({
        org_id: 'org-1',
        squad_id: 'sq-1',
        max_budget_micro_usd: 12.5,
        allowed_models: ['anthropic/claude-sonnet-4'],
        exp: nowSec + 300,
      })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
        .sign(signingKey);

      await expect(verifyTaskToken(publicKey, invalidSchemaJwt)).rejects.toThrow();
    });
  });

  describe('AES-256-GCM AAD keyring vault', () => {
    it('encrypts and decrypts across a 2-key rotation keyring', () => {
      const keyring: Record<string, string> = {
        k1: randomBytes(32).toString('base64'),
        k2: randomBytes(32).toString('hex'),
      };
      const aad1 = 'org-1:openrouter:key-1';
      const aad2 = 'org-1:anthropic:key-2';

      const blob1 = encryptSecret(keyring, 'k1', aad1, 'sk-or-secret-alpha');
      expect(blob1.keyId).toBe('k1');

      const blob2 = encryptSecret(keyring, 'k2', aad2, 'sk-ant-secret-beta');
      expect(blob2.keyId).toBe('k2');

      expect(decryptSecret(keyring, aad1, blob1)).toBe('sk-or-secret-alpha');
      expect(decryptSecret(keyring, aad2, blob2)).toBe('sk-ant-secret-beta');
    });

    it('rejects decryption when AAD mismatches (prevents cross-row ciphertext swap)', () => {
      const keyring = {
        k1: randomBytes(32).toString('base64'),
      };
      const blob = encryptSecret(keyring, 'k1', 'org-1:openrouter:row-a', 'sk-secret-value');

      expect(() =>
        decryptSecret(keyring, 'org-1:openrouter:row-b', blob),
      ).toThrow();
      expect(() =>
        decryptSecret(keyring, 'org-2:openrouter:row-a', blob),
      ).toThrow();
    });

    it('rejects decryption when auth tag or ciphertext is tampered', () => {
      const keyring = {
        k1: randomBytes(32).toString('base64'),
      };
      const aad = 'org-1:openai:row-1';
      const blob = encryptSecret(keyring, 'k1', aad, 'sk-openai-secret');

      const tagBytes = Buffer.from(blob.tag, 'base64');
      tagBytes[0] = (tagBytes[0] ?? 0) ^ 0xff;
      const flippedTagBlob = { ...blob, tag: tagBytes.toString('base64') };

      expect(() => decryptSecret(keyring, aad, flippedTagBlob)).toThrow();

      const ctBytes = Buffer.from(blob.ciphertext, 'base64');
      ctBytes[0] = (ctBytes[0] ?? 0) ^ 0x01;
      const flippedCtBlob = { ...blob, ciphertext: ctBytes.toString('base64') };

      expect(() => decryptSecret(keyring, aad, flippedCtBlob)).toThrow();
    });

    it('rejects unknown keyring keyId', () => {
      const keyring = { k1: randomBytes(32).toString('base64') };
      const blob = encryptSecret(keyring, 'k1', 'org-1:openai:row-1', 'sk-test');
      expect(() => decryptSecret({}, 'org-1:openai:row-1', blob)).toThrow();
    });
  });
});
