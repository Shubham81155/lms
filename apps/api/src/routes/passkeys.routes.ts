import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { runWithTenant } from '@enterprise-lms/database';
import { prisma } from '../lib/prisma';
import { config } from '../config';
import { logAuditEvent } from '../lib/audit';
import { authenticateJWT, startSession, tenantIdOf } from '../middleware/auth';
import { HttpError, route } from '../lib/http';
import { parseBody } from '../lib/validate';
import { verifyPassword } from '../lib/password';
import { rateLimitStore } from '../lib/rate-limit-store';
import { lookupTenant } from '../lib/tenant';
import { tenantIsBlocked, TENANT_SUSPENDED_MESSAGE } from '../lib/session';
import { asTransports, b64u, relyingParty, saveChallenge, takeChallenge } from '../lib/passkeys';

// Mounted at /api/v1/auth/passkeys.
//
// Registering, listing, renaming and removing passkeys need a session. Signing in with one does not (it is how
// the session starts): /login/options and /login/verify.
//
// MFA decision: every passkey is registered and used with userVerification "required" (PIN, biometric or device
// unlock on the authenticator), so one passkey sign-in proves possession and a second factor together. It
// therefore satisfies the account's MFA requirement and no TOTP code is asked for. Lockout, suspended accounts
// and suspended organisations are enforced exactly as for a password sign-in.

const router = Router();

const limiter = (name: string, limit: number) =>
  rateLimit({
    store: rateLimitStore(name),
    passOnStoreError: true,
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many attempts. Try again later.', code: 'RATE_LIMITED' },
  });
const loginLimiter = limiter('passkey-login', config.LOGIN_RATE_LIMIT_MAX * 3);
const manageLimiter = limiter('passkey-manage', config.TOKEN_FLOW_RATE_LIMIT_MAX);

const MAX_PASSKEYS = 10;
const nameSchema = z.string().trim().min(1).max(60);
// The browser's JSON credential: validated by the library, here only bounded.
const credentialSchema = z
  .object({ id: z.string().min(1).max(1024), rawId: z.string().max(1024), type: z.literal('public-key') })
  .passthrough();

export const registerOptionsSchema = z.object({ password: z.string().max(128).optional() });
export const registerVerifySchema = z.object({
  challengeId: z.string().min(1).max(64),
  name: nameSchema.optional(),
  response: credentialSchema,
});
export const renameSchema = z.object({ name: nameSchema });
export const loginOptionsSchema = z.object({ email: z.string().email().max(254).optional() });
export const loginVerifySchema = z.object({
  challengeId: z.string().min(1).max(64),
  response: credentialSchema,
  rememberMe: z.boolean().optional(),
});

const publicPasskey = { id: true, name: true, createdAt: true, lastUsedAt: true, backedUp: true, transports: true } as const;

const audit = (req: Request, tenantId: string, userId: string, action: string, diffJson?: unknown) =>
  logAuditEvent({
    tenantId,
    userId,
    action,
    resourceType: 'USER',
    resourceId: userId,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
    ...(diffJson !== undefined ? { diffJson } : {}),
  });

async function tenantOf(tenantId: string) {
  const t = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { id: true, slug: true, name: true, status: true, customDomain: true },
  });
  if (!t) throw new HttpError(404, 'Organisation not found');
  return t;
}

/** GET /api/v1/auth/passkeys: the signed-in user's passkeys. */
router.get(
  '/',
  authenticateJWT,
  route('Failed to load passkeys', async (req, res) => {
    const data = await prisma.passkey.findMany({
      where: { userId: req.user!.id, tenantId: tenantIdOf(req) },
      orderBy: { createdAt: 'asc' },
      select: publicPasskey,
    });
    return res.json({ data });
  })
);

/** POST /api/v1/auth/passkeys/register/options {password?}: starts adding a passkey (accounts with a password must confirm it). */
router.post(
  '/register/options',
  authenticateJWT,
  manageLimiter,
  route('Failed to start passkey registration', async (req, res) => {
    const { password } = parseBody(req, registerOptionsSchema);
    const tenantId = tenantIdOf(req);
    const u = await prisma.user.findFirst({
      where: { id: req.user!.id, tenantId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        passwordHash: true,
        passkeys: { select: { credentialId: true, transports: true } },
      },
    });
    if (!u) throw new HttpError(404, 'User not found');
    if (u.passwordHash) {
      // A stolen session alone must not be able to plant a credential that outlives it.
      const pw = await verifyPassword(password ?? '', u.passwordHash);
      if (!password || !pw.valid) throw HttpError.coded(401, 'PASSWORD_INVALID', 'Password is incorrect');
    }
    if (u.passkeys.length >= MAX_PASSKEYS)
      throw HttpError.coded(409, 'PASSKEY_LIMIT', `You can register up to ${MAX_PASSKEYS} passkeys`, { max: MAX_PASSKEYS });

    const rp = relyingParty(await tenantOf(tenantId));
    const options = await generateRegistrationOptions({
      rpName: rp.rpName,
      rpID: rp.rpID,
      userName: u.email,
      userDisplayName: `${u.firstName} ${u.lastName}`.trim() || u.email,
      userID: new TextEncoder().encode(u.id),
      attestationType: 'none',
      excludeCredentials: u.passkeys.map((p) => ({ id: p.credentialId, transports: asTransports(p.transports) })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    const challengeId = await saveChallenge({ tenantId, userId: u.id, purpose: 'REGISTER', challenge: options.challenge });
    return res.json({ data: { challengeId, options } });
  })
);

/** POST /api/v1/auth/passkeys/register/verify {challengeId, name?, response}: stores the new passkey. */
router.post(
  '/register/verify',
  authenticateJWT,
  manageLimiter,
  route('Failed to register the passkey', async (req, res) => {
    const body = parseBody(req, registerVerifySchema);
    const tenantId = tenantIdOf(req);
    const userId = req.user!.id;
    const challenge = await takeChallenge(body.challengeId, 'REGISTER');
    if (!challenge || challenge.userId !== userId)
      throw HttpError.coded(400, 'PASSKEY_CHALLENGE_INVALID', 'This request has expired. Try again.');

    const rp = relyingParty(await tenantOf(tenantId));
    let info;
    try {
      info = await verifyRegistrationResponse({
        response: body.response as unknown as RegistrationResponseJSON,
        expectedChallenge: challenge.challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        requireUserVerification: true,
      });
    } catch {
      throw HttpError.coded(400, 'PASSKEY_INVALID', 'The passkey could not be verified');
    }
    if (!info.verified || !info.registrationInfo) throw HttpError.coded(400, 'PASSKEY_INVALID', 'The passkey could not be verified');
    const { credential, credentialBackedUp } = info.registrationInfo;

    const taken = await prisma.passkey.findUnique({ where: { credentialId: credential.id }, select: { id: true } });
    if (taken) throw HttpError.coded(409, 'PASSKEY_EXISTS', 'This passkey is already registered');
    const created = await prisma.passkey.create({
      data: {
        tenantId,
        userId,
        credentialId: credential.id,
        publicKey: b64u.encode(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports ?? [],
        backedUp: credentialBackedUp,
        name: body.name ?? 'Passkey',
      },
      select: publicPasskey,
    });
    await audit(req, tenantId, userId, 'PASSKEY_REGISTERED', { passkeyId: created.id });
    return res.status(201).json({ data: created });
  })
);

/** PATCH /api/v1/auth/passkeys/:id {name}: renames one of the caller's passkeys. */
router.patch(
  '/:id',
  authenticateJWT,
  manageLimiter,
  route('Failed to rename the passkey', async (req, res) => {
    const { name } = parseBody(req, renameSchema);
    const res2 = await prisma.passkey.updateMany({ where: { id: String(req.params.id), userId: req.user!.id }, data: { name } });
    if (res2.count !== 1) throw new HttpError(404, 'Passkey not found');
    const data = await prisma.passkey.findUniqueOrThrow({ where: { id: String(req.params.id) }, select: publicPasskey });
    return res.json({ data });
  })
);

/** DELETE /api/v1/auth/passkeys/:id: removes one of the caller's passkeys; audited. */
router.delete(
  '/:id',
  authenticateJWT,
  manageLimiter,
  route('Failed to remove the passkey', async (req, res) => {
    const id = String(req.params.id);
    const gone = await prisma.passkey.deleteMany({ where: { id, userId: req.user!.id } });
    if (gone.count !== 1) throw new HttpError(404, 'Passkey not found');
    await audit(req, tenantIdOf(req), req.user!.id, 'PASSKEY_REMOVED', { passkeyId: id });
    return res.status(204).end();
  })
);

/** Resolves the organisation the sign-in request is for, as POST /auth/login does. */
async function signInTenant(req: Request, res: Response) {
  const tenant = await lookupTenant(req.tenantHints);
  if (!tenant) {
    res.status(401).json({ error: 'Passkey sign-in failed', code: 'PASSKEY_INVALID' });
    return null;
  }
  if (tenantIsBlocked(tenant.status)) {
    res.status(403).json({ error: TENANT_SUSPENDED_MESSAGE, code: 'TENANT_SUSPENDED' });
    return null;
  }
  return tenant;
}

/**
 * POST /api/v1/auth/passkeys/login/options {email?}: starts a passkey sign-in. Without an e-mail the browser offers
 * any passkey it holds for this address (usernameless); with one, only that account's. The answer never reveals
 * whether the e-mail has an account: an unknown one gets the usernameless options.
 */
router.post(
  '/login/options',
  loginLimiter,
  route('Failed to start passkey sign-in', async (req, res) => {
    const { email } = parseBody(req, loginOptionsSchema);
    const tenant = await signInTenant(req, res);
    if (!tenant) return;
    return runWithTenant(tenant.id, async () => {
      const user = email
        ? await prisma.user.findFirst({
            where: { tenantId: tenant.id, email: email.toLowerCase() },
            select: { id: true, passkeys: { select: { credentialId: true, transports: true } } },
          })
        : null;
      const known = user && user.passkeys.length > 0 ? user : null;
      const rp = relyingParty(tenant);
      const options = await generateAuthenticationOptions({
        rpID: rp.rpID,
        userVerification: 'required',
        ...(known ? { allowCredentials: known.passkeys.map((p) => ({ id: p.credentialId, transports: asTransports(p.transports) })) } : {}),
      });
      const challengeId = await saveChallenge({
        tenantId: tenant.id,
        userId: known?.id ?? null,
        purpose: 'LOGIN',
        challenge: options.challenge,
      });
      return res.json({ data: { challengeId, options } });
    });
  })
);

/** POST /api/v1/auth/passkeys/login/verify {challengeId, response, rememberMe?}: checks the assertion and starts the session. */
router.post(
  '/login/verify',
  loginLimiter,
  route('Failed to sign in with a passkey', async (req, res) => {
    const body = parseBody(req, loginVerifySchema);
    const tenant = await signInTenant(req, res);
    if (!tenant) return;
    const invalid = () => res.status(401).json({ error: 'Passkey sign-in failed', code: 'PASSKEY_INVALID' });

    return runWithTenant(tenant.id, async () => {
      const challenge = await takeChallenge(body.challengeId, 'LOGIN');
      if (!challenge) return invalid();
      const stored = await prisma.passkey.findUnique({ where: { credentialId: body.response.id } });
      // A challenge issued for one account only accepts that account's passkeys.
      if (!stored || stored.tenantId !== tenant.id || (challenge.userId && challenge.userId !== stored.userId)) return invalid();

      const user = await prisma.user.findFirst({
        where: { id: stored.userId, tenantId: tenant.id },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          role: true,
          tenantId: true,
          status: true,
          avatarUrl: true,
          emailVerified: true,
          lockedUntil: true,
          tenant: { select: { id: true, slug: true, name: true } },
        },
      });
      if (!user) return invalid();
      if (user.lockedUntil && user.lockedUntil > new Date()) {
        return res.status(423).json({
          error: 'Account temporarily locked due to repeated failed sign-ins. Try again later.',
          retryAfter: user.lockedUntil.toISOString(),
        });
      }

      const rp = relyingParty(tenant);
      let newCounter: number | null = null;
      try {
        const info = await verifyAuthenticationResponse({
          response: body.response as unknown as AuthenticationResponseJSON,
          expectedChallenge: challenge.challenge,
          expectedOrigin: rp.origin,
          expectedRPID: rp.rpID,
          requireUserVerification: true,
          credential: {
            id: stored.credentialId,
            publicKey: b64u.decode(stored.publicKey),
            counter: stored.counter,
            transports: asTransports(stored.transports),
          },
        });
        if (info.verified) newCounter = info.authenticationInfo.newCounter;
      } catch {
        newCounter = null;
      }
      if (newCounter === null) {
        const { failedLoginCount } = await prisma.user.update({
          where: { id: user.id },
          data: { failedLoginCount: { increment: 1 } },
          select: { failedLoginCount: true },
        });
        if (failedLoginCount >= config.MAX_FAILED_LOGINS) {
          await prisma.user.update({
            where: { id: user.id },
            data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + config.LOCKOUT_MINUTES * 60 * 1000) },
          });
        }
        await audit(req, tenant.id, user.id, 'USER_LOGIN_FAILED', { reason: 'PASSKEY_INVALID' });
        return invalid();
      }

      if (user.status !== 'ACTIVE') {
        return res.status(403).json({ error: `Account is ${user.status.toLowerCase()}. Please contact your tenant administrator.` });
      }

      await prisma.passkey.update({ where: { id: stored.id }, data: { counter: newCounter, lastUsedAt: new Date() } });
      const { lockedUntil: _locked, ...publicUser } = user;
      await prisma.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() } });
      await startSession(
        res,
        { id: user.id, role: user.role, email: user.email, tenantId: user.tenantId },
        { persistent: body.rememberMe !== false }
      );
      await audit(req, tenant.id, user.id, 'USER_LOGIN', { method: 'PASSKEY' });
      const platformOperator =
        user.role === 'SUPER_ADMIN' && !!config.PLATFORM_OPERATOR_TENANT && tenant.slug === config.PLATFORM_OPERATOR_TENANT;
      return res.status(200).json({ user: { ...publicUser, platformOperator } });
    });
  })
);

export default router;
