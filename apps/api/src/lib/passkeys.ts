import type { AuthenticatorTransport } from '@simplewebauthn/server';
import { config } from '../config';
import { prisma } from './prisma';
import { tenantUrl, type TenantAddress } from './tenant-url';

// WebAuthn plumbing shared by the passkey routes. A passkey is bound to the address of the organisation it was
// registered at: the relying-party id is that address's host name and the only accepted origin is its origin.
// Both come from the organisation (custom domain, `<slug>.<TENANT_BASE_DOMAIN>`, or APP_URL), never from the
// request's Host or Origin headers, so a response made for another site can never verify here.

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export type ChallengePurpose = 'REGISTER' | 'LOGIN';

export function relyingParty(tenant: TenantAddress & { name: string }) {
  const origin = tenantUrl(tenant);
  return { rpID: new URL(origin).hostname, origin, rpName: tenant.name || config.APP_URL };
}

export async function saveChallenge(input: { tenantId: string; userId: string | null; purpose: ChallengePurpose; challenge: string }) {
  // Expired challenges are swept as new ones are issued, so no separate job is needed.
  await prisma.passkeyChallenge.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  const row = await prisma.passkeyChallenge.create({
    data: { ...input, expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS) },
    select: { id: true },
  });
  return row.id;
}

/** Single use: the row is deleted by the same statement that checks it, so two requests cannot both consume it. */
export async function takeChallenge(id: string, purpose: ChallengePurpose) {
  const row = await prisma.passkeyChallenge.findFirst({ where: { id, purpose, expiresAt: { gt: new Date() } } });
  if (!row) return null;
  const res = await prisma.passkeyChallenge.deleteMany({ where: { id } });
  return res.count === 1 ? row : null;
}

export const b64u = {
  encode: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url'),
  decode: (text: string) => new Uint8Array(Buffer.from(text, 'base64url')),
};

export const asTransports = (list: string[]) => list as AuthenticatorTransport[];
