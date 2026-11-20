import {
  createLocalJWKSet,
  createRemoteJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
  type RemoteJWKSet,
} from 'jose';

export type GoogleChatAuthMode = 'workspace_addon' | 'legacy_chat_app';

export interface GoogleChatAuthConfig {
  authMode?: GoogleChatAuthMode;
  audience: string;
  expectedServiceAccountEmail?: string;
  jwksUrl?: string;
  keyResolver?: JWTVerifyGetKey;
}

export const GOOGLE_WORKSPACE_ADDON_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_CHAT_LEGACY_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/chat@system.gserviceaccount.com';

const remoteJwksCache = new Map<string, RemoteJWKSet>();

function getRemoteJwks(jwksUrl: string): RemoteJWKSet {
  let resolver = remoteJwksCache.get(jwksUrl);
  if (!resolver) {
    resolver = createRemoteJWKSet(new URL(jwksUrl));
    remoteJwksCache.set(jwksUrl, resolver);
  }
  return resolver;
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match?.[1]) {
    return null;
  }
  const token = match[1].trim();
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return null;
  }
  return token;
}

/**
 * Verifies inbound Google Chat webhook Bearer JWTs for both `workspace_addon`
 * (`https://accounts.google.com` OIDC + pinned service account email) and
 * `legacy_chat_app` (`chat@system.gserviceaccount.com`). Fails closed on any error.
 */
export async function verifyGoogleChatJwt(
  authHeader: string | undefined,
  config: GoogleChatAuthConfig,
  jwks?: JSONWebKeySet,
): Promise<boolean> {
  const token = extractBearerToken(authHeader);
  if (!token) {
    return false;
  }

  const audience = config.audience?.trim();
  if (!audience) {
    return false;
  }

  const mode: GoogleChatAuthMode = config.authMode ?? 'workspace_addon';
  const expectedEmail = config.expectedServiceAccountEmail?.trim().toLowerCase();
  if (mode === 'workspace_addon' && !expectedEmail) {
    return false;
  }

  const defaultJwksUrl =
    mode === 'workspace_addon'
      ? GOOGLE_WORKSPACE_ADDON_JWKS_URL
      : GOOGLE_CHAT_LEGACY_JWKS_URL;
  const expectedIssuer =
    mode === 'workspace_addon'
      ? 'https://accounts.google.com'
      : 'chat@system.gserviceaccount.com';

  try {
    const keyResolver: JWTVerifyGetKey = jwks
      ? createLocalJWKSet(jwks)
      : (config.keyResolver ?? getRemoteJwks(config.jwksUrl ?? defaultJwksUrl));

    const { payload } = await jwtVerify(token, keyResolver, {
      issuer: expectedIssuer,
      audience,
      algorithms: ['RS256', 'ES256'],
    });

    if (mode === 'workspace_addon') {
      const email = payload['email'];
      const emailVerified = payload['email_verified'];
      if (
        emailVerified !== true ||
        typeof email !== 'string' ||
        email.trim().toLowerCase() !== expectedEmail
      ) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}
