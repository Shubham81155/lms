import { prisma } from './prisma';
import { withSeat } from './features';
import { HttpError } from './http';
import { logAuditEvent } from './audit';
import { dispatchWebhook } from './webhooks';
import { isSupportAccount } from './support-access';

// Account matching shared by every single sign-on protocol (OIDC and SAML). By default SSO only signs in
// people who already exist in the tenant. An organisation can let it create a learner account at someone's
// first sign-in, but only for its own allowed e-mail domains and only from a trusted e-mail address.

export type SsoProvider = 'OIDC' | 'SAML';

export interface SsoIdentity {
  tenantId: string;
  provider: SsoProvider;
  /** The provider itself (OIDC issuer or SAML entity id). A subject means something only together with it. */
  issuer: string;
  /** The provider's stable identifier for the person, or null when it is not stable (transient SAML NameID). */
  subject: string | null;
  email?: string | null;
  /**
   * Whether the e-mail may be used to find an account the first time. OIDC passes the provider's
   * `email_verified`; SAML passes true, because the tenant administrator chose to trust that IdP.
   */
  emailTrusted: boolean;
  allowedDomains: string[];
  /** The connection's autoCreateAccounts setting; ignored unless allowedDomains is non-empty. */
  autoCreate?: boolean;
  /** Names from the provider, used only when an account is created. */
  firstName?: string | null;
  lastName?: string | null;
  /** For the audit entry of a created account. */
  ipAddress?: string;
  userAgent?: string;
}

export type SsoResolution =
  { ok: true; user: { id: string; email: string; role: string; tenantId: string }; created?: boolean } | { ok: false; reason: string };

/**
 * Maps a verified identity to a local account. A bound subject is authoritative. Otherwise the
 * account is found by trusted e-mail. An account already bound to a *different* identity from the
 * same provider is never rebound, but one provisioned by SCIM (which only carries the directory's
 * external id), or previously bound to another provider (the tenant changed IdP), may be.
 */
export async function resolveSsoUser(id: SsoIdentity): Promise<SsoResolution> {
  const email = id.email?.toLowerCase().trim() || undefined;

  if (id.allowedDomains.length > 0) {
    const domain = email?.split('@')[1];
    if (!domain || !id.allowedDomains.map((d) => d.toLowerCase()).includes(domain))
      return { ok: false, reason: 'email domain not allowed' };
  }

  if (email && isSupportAccount(email)) return { ok: false, reason: 'the support account cannot use single sign-on' };

  const issuer = sameIssuer(id.issuer);
  let user = id.subject ? await prisma.user.findFirst({ where: { tenantId: id.tenantId, idpSubjectId: id.subject } }) : null;
  // The same subject from a provider the organisation has left is somebody else.
  if (user && user.idpProvider === id.provider && (issuerOf(user) ?? issuer) !== issuer) user = null;
  // A directory may use the sign-in subject as its external id: then it names the person before any e-mail does.
  if (!user && id.subject)
    user = await prisma.user.findFirst({
      where: { tenantId: id.tenantId, scimExternalId: id.subject, idpProvider: 'SCIM', idpSubjectId: null },
    });
  if (!user) {
    if (!email || !id.emailTrusted) return { ok: false, reason: 'no verified email' };
    user = await prisma.user.findFirst({ where: { tenantId: id.tenantId, email } });
    if (!user) {
      if (!id.autoCreate || id.allowedDomains.length === 0) return { ok: false, reason: 'no matching account' };
      return createSsoUser(id, email);
    }
    if (
      id.subject &&
      user.idpSubjectId &&
      user.idpSubjectId !== id.subject &&
      user.idpProvider === id.provider &&
      (issuerOf(user) ?? issuer) === issuer
    ) {
      return { ok: false, reason: 'account is bound to a different identity' };
    }
  }
  // The identity provider is chosen by a TENANT_ADMIN, who must not gain a role above their own by vouching for it.
  if (isSupportAccount(user.email)) return { ok: false, reason: 'the support account cannot use single sign-on' };
  if (user.role === 'SUPER_ADMIN') return { ok: false, reason: 'super administrators cannot use single sign-on' };
  if (user.status !== 'ACTIVE') return { ok: false, reason: `account is ${user.status.toLowerCase()}` };
  if (user.lockedUntil && user.lockedUntil > new Date()) return { ok: false, reason: 'account locked' };

  if (id.subject) await releaseOldBinding(id, issuer, user.id);
  await prisma.user.update({
    where: { id: user.id },
    data: {
      lastLoginAt: new Date(),
      failedLoginCount: 0,
      emailVerified: true,
      // A transient identifier is not stored: it would differ on the next sign-in.
      ...(id.subject ? { idpProvider: id.provider, idpSubjectId: id.subject, idpIssuer: sameIssuer(id.issuer) } : {}),
    },
  });
  return { ok: true, user };
}

const sameIssuer = (issuer: string) => issuer.replace(/\/+$/, '');

/** The provider an account is bound to. Null for a binding made before it was recorded: treated as the current one. */
function issuerOf(u: { idpIssuer: string | null; idpSubjectId: string | null }): string | null {
  const issuer = u.idpIssuer ?? /^saml:([^|]*)\|/.exec(u.idpSubjectId ?? '')?.[1];
  return issuer === undefined ? null : sameIssuer(issuer);
}

/** Frees a subject still held by someone bound to a provider the organisation has left (a subject is unique here). */
async function releaseOldBinding(id: SsoIdentity, issuer: string, exceptUserId?: string) {
  const holder = await prisma.user.findFirst({ where: { tenantId: id.tenantId, idpSubjectId: id.subject } });
  if (!holder || holder.id === exceptUserId || (issuerOf(holder) ?? issuer) === issuer) return;
  await prisma.user.updateMany({ where: { id: holder.id, idpSubjectId: id.subject }, data: { idpSubjectId: null, idpIssuer: null } });
}

/** Given and family name from the provider, or a full name split at its last space. */
export function splitName(
  given?: string | null,
  family?: string | null,
  full?: string | null
): { firstName: string | null; lastName: string | null } {
  if (given?.trim() || family?.trim()) return { firstName: given?.trim() || null, lastName: family?.trim() || null };
  const parts = full?.trim().split(/\s+/) ?? [];
  if (parts.length === 0 || !parts[0]) return { firstName: null, lastName: null };
  return parts.length === 1
    ? { firstName: parts[0], lastName: null }
    : { firstName: parts.slice(0, -1).join(' '), lastName: parts[parts.length - 1] };
}

const clean = (v: string | null | undefined, max = 100) => v?.replace(/\s+/g, ' ').trim().slice(0, max) || null;

/** First sign-in of someone from an allowed domain: a learner account, bound to this identity. */
async function createSsoUser(id: SsoIdentity, email: string): Promise<SsoResolution> {
  let user;
  try {
    if (id.subject) await releaseOldBinding(id, sameIssuer(id.issuer));
    // The seat check and the insert are one transaction, so two first sign-ins cannot both take the last seat.
    user = await withSeat(id.tenantId, (tx) =>
      tx.user.create({
        data: {
          tenantId: id.tenantId,
          email,
          firstName: clean(id.firstName) ?? email.split('@')[0].slice(0, 100),
          lastName: clean(id.lastName) ?? '-',
          role: 'STUDENT', // staff are promoted by an administrator
          status: 'ACTIVE',
          passwordHash: null, // signs in through the identity provider
          emailVerified: true,
          lastLoginAt: new Date(),
          ...(id.subject ? { idpProvider: id.provider, idpSubjectId: id.subject, idpIssuer: sameIssuer(id.issuer) } : {}),
        },
      })
    );
  } catch (err) {
    if (err instanceof HttpError && err.status === 409) return { ok: false, reason: 'no seats left' };
    // Two first sign-ins at once: the other one created the account, so sign in as it.
    if ((err as { code?: string } | null)?.code === 'P2002') return resolveSsoUser({ ...id, autoCreate: false });
    throw err;
  }
  await logAuditEvent({
    tenantId: id.tenantId,
    userId: user.id,
    action: 'SSO_USER_CREATED',
    resourceType: 'USER',
    resourceId: user.id,
    ipAddress: id.ipAddress,
    userAgent: id.userAgent,
    diffJson: { provider: id.provider, email },
  });
  void dispatchWebhook(id.tenantId, 'user.provisioned', { userId: user.id, email });
  return { ok: true, user, created: true };
}
