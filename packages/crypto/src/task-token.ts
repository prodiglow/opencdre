import { SignJWT, importPKCS8, importSPKI, jwtVerify, type JWTPayload } from 'jose';
import { validateSchema, type TaskTokenClaims } from '@opencdre/protocol';

/**
 * Signs scoped Ed25519 task claims as a compact EdDSA JWT after validating against token-claims schema.
 */
export async function signTaskToken(
  privateKeyPem: string,
  claims: TaskTokenClaims,
): Promise<string> {
  const normalized: TaskTokenClaims = {
    ...claims,
    iat: claims.iat ?? Math.floor(Date.now() / 1000),
  };

  const checked = validateSchema<TaskTokenClaims>('token-claims', normalized);
  if (!checked.ok) {
    throw new Error(`Invalid task token claims: ${checked.errors.join('; ')}`);
  }

  const privateKey = await importPKCS8(privateKeyPem, 'EdDSA');
  return await new SignJWT(checked.data as unknown as JWTPayload)
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
    .sign(privateKey);
}

/**
 * Verifies an Ed25519 task token signature, expiration, and token-claims Draft 2020-12 schema.
 */
export async function verifyTaskToken(
  publicKeyPem: string,
  token: string,
): Promise<TaskTokenClaims> {
  const publicKey = await importSPKI(publicKeyPem, 'EdDSA');
  const { payload } = await jwtVerify(token, publicKey, {
    algorithms: ['EdDSA'],
  });

  const checked = validateSchema<TaskTokenClaims>('token-claims', payload);
  if (!checked.ok) {
    throw new Error(`Invalid task token payload: ${checked.errors.join('; ')}`);
  }

  return checked.data;
}
