import { route } from '../lib/http';
import { logger } from '../lib/logger';
import { rateLimitStore } from '../lib/rate-limit-store';
import { Router, Request, Response } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { runWithTenant } from '@enterprise-lms/database';
import { basePrisma, prisma, runInTenantTransaction } from '../lib/prisma';
import { lookupTenant, resolveTenant } from '../lib/tenant';
import { tenantUrl } from '../lib/tenant-url';
import { endSupportSession } from '../lib/support-access';
import { logAuditEvent } from '../lib/audit';
import { config } from '../config';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, hashPassword, verifyPassword } from '../lib/password';
import { generateOneTimeToken, hashOneTimeToken } from '../lib/one-time-token';
import { sendMail } from '../lib/mailer';
import { verifySecondFactor } from '../lib/mfa';
import { isSupportAccount, SUPPORT_USER_EMAIL } from '../lib/support-access';
import { authenticateJWT, clearAuthCookie, optionalAuth, startSession } from '../middleware/auth';
import { PASSWORDLESS_MESSAGE, setPasswordAndRevokeSessions } from '../lib/account-password';
import { invalidateSessionCache, revokeSessions, TENANT_SUSPENDED_MESSAGE, tenantIsBlocked } from '../lib/session';

const router = Router();

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export const loginSchema = z.object({
  email: z.string().email('Invalid email address format').max(254),
  password: z.string().min(1, 'Password is required').max(PASSWORD_MAX_LENGTH),
  /** TOTP code or recovery code; required only when the account has MFA enabled. */
  mfaCode: z.string().trim().min(6).max(32).optional(),
  /** "Remember this workstation": keep the session across browser restarts (default). False: a session cookie. */
  rememberMe: z.boolean().optional(),
});

const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH);

export const forgotSchema = z.object({ email: z.string().email().max(254) });
export const resetSchema = z.object({ token: z.string().min(20).max(200), password: passwordSchema });
export const verifySchema = z.object({ token: z.string().min(20).max(200) });
export const changePasswordSchema = z.object({
  currentPassword: z.string().optional(),
  newPassword: passwordSchema,
});

const limiter = (name: string, limit: number, message: string, onlyFailures = false) =>
  rateLimit({
    store: rateLimitStore(name),
    passOnStoreError: true,
    windowMs: 15 * 60 * 1000,
    limit,
    skipSuccessfulRequests: onlyFailures,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: message, code: 'RATE_LIMITED' },
  });

// Failures only: a computer lab signing in from one address is not an attack.
const loginLimiter = limiter('login', config.LOGIN_RATE_LIMIT_MAX, 'Too many login attempts. Try again later.', true);
const tokenFlowLimiter = limiter('token-flow', config.TOKEN_FLOW_RATE_LIMIT_MAX, 'Too many requests. Try again later.');

const publicUserSelect = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  tenantId: true,
  status: true,
  avatarUrl: true,
  emailVerified: true,
  tenant: { select: { id: true, slug: true, name: true } },
} as const;

/**
 * POST /api/v1/auth/login
 * Verifies credentials, enforces lockout, and sets the session as an httpOnly cookie.
 */
router.post('/login', loginLimiter, async (req: Request, res: Response) => {
  try {
    const parseResult = loginSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parseResult.error.format(),
      });
    }

    const { email, password, mfaCode, rememberMe } = parseResult.data;
    const invalid = () => res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });

    // An account is only ever looked up in the organisation the request is for: the e-mail is never searched
    // across organisations, so a sign-in cannot land in, lock out, or reveal an account of another one.
    const targetTenant = await lookupTenant(req.tenantHints);
    if (!targetTenant || tenantIsBlocked(targetTenant.status)) {
      await verifyPassword(password, null); // keep timing similar to the unknown-user path
      // Whether an organisation is suspended is not a secret of any account; its login page says so too.
      if (targetTenant) return res.status(403).json({ error: TENANT_SUSPENDED_MESSAGE, code: 'TENANT_SUSPENDED' });
      return invalid();
    }

    let activeTenant = targetTenant;
    let user = await runWithTenant(activeTenant.id, async () => {
      return prisma.user.findFirst({
        where: { tenantId: activeTenant.id, email: email.toLowerCase() },
        include: { tenant: true },
      });
    });

    // If not found in the default tenant on the base host, allow platform operator super admins to sign in
    if (!user && config.PLATFORM_OPERATOR_TENANT && activeTenant.slug === config.DEFAULT_TENANT_SLUG) {
      const operatorTenant = await prisma.tenant.findUnique({
        where: { slug: config.PLATFORM_OPERATOR_TENANT },
        select: { id: true, slug: true, name: true, status: true, customDomain: true },
      });
      if (operatorTenant && !tenantIsBlocked(operatorTenant.status)) {
        const operatorUser = await runWithTenant(operatorTenant.id, async () => {
          return prisma.user.findFirst({
            where: { tenantId: operatorTenant.id, email: email.toLowerCase(), role: 'SUPER_ADMIN' },
            include: { tenant: true },
          });
        });
        if (operatorUser) {
          user = operatorUser;
          activeTenant = operatorTenant;
        }
      }
    }

    return await runWithTenant(activeTenant.id, async () => {
      if (user?.lockedUntil && user.lockedUntil > new Date()) {
        return res.status(423).json({
          error: 'Account temporarily locked due to repeated failed sign-ins. Try again later.',
          retryAfter: user.lockedUntil.toISOString(),
        });
      }

      const check = await verifyPassword(password, user?.passwordHash ?? null);

      if (!user || !check.valid || isSupportAccount(user.email)) {
        if (user) {
          const { failedLoginCount } = await prisma.user.update({
            where: { id: user.id },
            data: { failedLoginCount: { increment: 1 } },
            select: { failedLoginCount: true },
          });

          if (failedLoginCount >= config.MAX_FAILED_LOGINS) {
            await prisma.user.update({
              where: { id: user.id },
              data: {
                failedLoginCount: 0,
                lockedUntil: new Date(Date.now() + config.LOCKOUT_MINUTES * 60 * 1000),
              },
            });
          }
        }

        await logAuditEvent({
          tenantId: activeTenant.id,
          userId: user?.id ?? null,
          action: 'USER_LOGIN_FAILED',
          resourceType: 'USER',
          resourceId: user?.id ?? null,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
          diffJson: { email },
        });

        return invalid();
      }

      if (user.status !== 'ACTIVE') {
        return res.status(403).json({
          error: `Account is ${user.status.toLowerCase()}. Please contact your tenant administrator.`,
        });
      }

      if (user.mfaEnabled) {
        if (!mfaCode) {
          // Password was right; ask for the second factor without creating a session.
          return res.status(401).json({ error: 'Two-factor code required', code: 'MFA_REQUIRED', mfaRequired: true });
        }
        if (!(await verifySecondFactor(user, mfaCode))) {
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
          await logAuditEvent({
            tenantId: activeTenant.id,
            userId: user.id,
            action: 'USER_LOGIN_FAILED',
            resourceType: 'USER',
            resourceId: user.id,
            ipAddress: req.ip,
            userAgent: req.headers['user-agent'],
            diffJson: { reason: 'MFA_CODE_INVALID' },
          });
          return res.status(401).json({ error: 'Invalid two-factor code', code: 'MFA_INVALID', mfaRequired: true });
        }
      }

      const updatedUser = await prisma.user.update({
        where: { id: user.id },
        data: {
          failedLoginCount: 0,
          lockedUntil: null,
          lastLoginAt: new Date(),
          ...(check.needsRehash ? { passwordHash: await hashPassword(password) } : {}),
        },
        select: publicUserSelect,
      });

      await startSession(
        res,
        {
          id: updatedUser.id,
          role: updatedUser.role,
          email: updatedUser.email,
          tenantId: updatedUser.tenantId,
        },
        { persistent: rememberMe !== false }
      );

      await logAuditEvent({
        tenantId: activeTenant.id,
        userId: updatedUser.id,
        action: 'USER_LOGIN',
        resourceType: 'USER',
        resourceId: updatedUser.id,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });

      return res.status(200).json({ user: { ...updatedUser, platformOperator: isPlatformOperator(updatedUser.role, activeTenant.slug) } });
    });
  } catch (error: unknown) {
    logger.error({ err: error }, 'Error in POST /api/v1/auth/login');
    return res.status(500).json({ error: 'Internal server error during authentication' });
  }
});

/**
 * Platform operators (super administrators of PLATFORM_OPERATOR_TENANT) also get the platform console. Login and
 * /me both say so: the web app takes the user from whichever answered last.
 */
function isPlatformOperator(role: string, tenantSlug: string | undefined): boolean {
  return role === 'SUPER_ADMIN' && !!config.PLATFORM_OPERATOR_TENANT && tenantSlug === config.PLATFORM_OPERATOR_TENANT;
}

/**
 * POST /api/v1/auth/logout
 * Always clears the session cookie, even if the token has already expired.
 */
router.post(
  '/logout',
  optionalAuth,
  route('Failed to sign out', async (req, res) => {
    clearAuthCookie(res);

    if (req.user) {
      // Signing out of a platform-operator support session ends it as POST /support/exit does.
      await endSupportSession(req, 'logout');
      // Sign out invalidates the token itself, not just the browser cookie (so a copied token is dead too).
      await revokeSessions(req.user.id);
      await logAuditEvent({
        tenantId: req.user.tenantId,
        userId: req.user.id,
        action: 'USER_LOGOUT',
        resourceType: 'USER',
        resourceId: req.user.id,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
    }

    return res.status(200).json({ message: 'Successfully logged out' });
  })
);

/**
 * GET /api/v1/auth/me
 * Current user profile. Also rejects sessions whose account has since been locked or suspended.
 */
router.get('/me', authenticateJWT, async (req: Request, res: Response) => {
  try {
    const user = await prisma.user.findFirst({
      where: { id: req.user!.id, tenantId: req.user!.tenantId },
      select: {
        ...publicUserSelect,
        mfaEnabled: true,
        lastLoginAt: true,
        createdAt: true,
        tenant: { select: { id: true, slug: true, name: true, logoUrl: true, primaryColor: true } },
      },
    });

    if (!user || user.status !== 'ACTIVE') {
      clearAuthCookie(res);
      return res.status(401).json({ error: 'Session is no longer valid', code: 'SESSION_INVALID' });
    }

    return res.status(200).json({ user: { ...user, platformOperator: isPlatformOperator(user.role, user.tenant?.slug) } });
  } catch (error: unknown) {
    logger.error({ err: error }, 'Error in GET /api/v1/auth/me');
    return res.status(500).json({ error: 'Internal server error retrieving user profile' });
  }
});

/**
 * POST /api/v1/auth/change-password
 * Allows an authenticated user to update their password.
 */
router.post('/change-password', authenticateJWT, tokenFlowLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    }
    const { currentPassword, newPassword } = parsed.data;
    const actor = req.user!;

    const user = await prisma.user.findFirst({
      where: { id: actor.id, tenantId: actor.tenantId },
      select: { id: true, email: true, passwordHash: true, status: true },
    });
    if (!user || user.status !== 'ACTIVE') {
      return res.status(401).json({ error: 'Session is no longer valid', code: 'SESSION_INVALID' });
    }

    if (!user.passwordHash) return res.status(409).json({ error: PASSWORDLESS_MESSAGE });
    if (!currentPassword) return res.status(400).json({ error: 'Current password is required' });
    const check = await verifyPassword(currentPassword, user.passwordHash);
    if (!check.valid) return res.status(400).json({ error: 'Current password is incorrect' });

    await setPasswordAndRevokeSessions(user.id, newPassword);
    await startSession(res, { id: user.id, role: actor.role, email: user.email, tenantId: actor.tenantId });

    await logAuditEvent({
      tenantId: actor.tenantId,
      userId: user.id,
      action: 'USER_PASSWORD_CHANGED',
      resourceType: 'USER',
      resourceId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return res.status(200).json({ success: true, message: 'Password updated successfully' });
  } catch (error: unknown) {
    logger.error({ err: error }, 'Error in POST /api/v1/auth/change-password');
    return res.status(500).json({ error: 'Failed to update password' });
  }
});

const GENERIC_FORGOT_RESPONSE = {
  message: 'If an account exists for that email, a password reset link has been sent.',
};

/**
 * POST /api/v1/auth/forgot-password
 * Always answers identically so the endpoint cannot be used to discover accounts.
 */
router.post('/forgot-password', tokenFlowLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = forgotSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    }

    const tenant = await resolveTenant(req.tenantHints);
    if (tenant) {
      await runWithTenant(tenant.id, () => sendResetLink(req, tenant, parsed.data.email));
    }

    return res.status(200).json(GENERIC_FORGOT_RESPONSE);
  } catch (error: unknown) {
    logger.error({ err: error }, 'Error in POST /api/v1/auth/forgot-password');
    return res.status(500).json({ error: 'Failed to process password reset request' });
  }
});

async function sendResetLink(
  req: Request,
  tenant: { id: string; slug: string; customDomain: string | null },
  email: string
): Promise<void> {
  const tenantId = tenant.id;
  {
    const user = await prisma.user.findFirst({
      where: { tenantId, email: { equals: email.toLowerCase(), not: SUPPORT_USER_EMAIL }, status: 'ACTIVE' },
      select: { id: true, email: true, tenantId: true },
    });

    if (user) {
      const { token, tokenHash } = generateOneTimeToken();
      await prisma.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      await prisma.passwordResetToken.create({
        data: {
          tenantId: user.tenantId,
          userId: user.id,
          tokenHash,
          expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
        },
      });

      await sendMail({
        to: user.email,
        subject: 'Reset your password',
        text: `Use this link to choose a new password (valid for 1 hour):\n${tenantUrl(tenant)}/reset-password?token=${token}\n\nIf you did not request this, you can ignore this email.`,
      });

      await logAuditEvent({
        tenantId: user.tenantId,
        userId: user.id,
        action: 'PASSWORD_RESET_REQUESTED',
        resourceType: 'USER',
        resourceId: user.id,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
    }
  }
}

/**
 * POST /api/v1/auth/reset-password
 * Consumes a reset token, sets the new password and clears any lockout.
 */
router.post('/reset-password', tokenFlowLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = resetSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    }

    // Token tables are outside RLS (looked up by secret hash); the token carries the tenant.
    const record = await prisma.passwordResetToken.findUnique({
      where: { tokenHash: hashOneTimeToken(parsed.data.token) },
    });

    if (!record || record.usedAt || record.expiresAt < new Date()) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired', code: 'RESET_LINK_INVALID' });
    }

    const passwordHash = await hashPassword(parsed.data.password);
    const now = new Date();

    const changed = await runInTenantTransaction(record.tenantId, async (tx) => {
      const user = await tx.user.findFirst({
        where: { id: record.userId },
        select: { status: true },
      });
      // An invited person accepts by choosing a password, which activates the account. Anyone else
      // must already be active; suspended and locked accounts cannot use a link.
      if (!user || (user.status !== 'ACTIVE' && user.status !== 'INVITED')) return null;

      await tx.user.update({
        where: { id: record.userId },
        data: {
          passwordHash,
          failedLoginCount: 0,
          lockedUntil: null,
          emailVerified: true,
          status: 'ACTIVE',
          tokenVersion: { increment: 1 },
          // Whoever had the account before the reset may have added a passkey, which would still sign them in.
          passkeys: { deleteMany: {} },
        },
      });
      await tx.passwordResetToken.updateMany({
        where: { userId: record.userId, usedAt: null },
        data: { usedAt: now },
      });
      return user.status;
    });

    invalidateSessionCache(record.userId);
    if (!changed) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired', code: 'RESET_LINK_INVALID' });
    }

    await runWithTenant(record.tenantId, () =>
      logAuditEvent({
        tenantId: record.tenantId,
        userId: record.userId,
        action: changed === 'INVITED' ? 'USER_INVITATION_ACCEPTED' : 'PASSWORD_RESET_COMPLETED',
        resourceType: 'USER',
        resourceId: record.userId,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      })
    );

    // Which organisation to sign in to, and its address: the link may have been opened on another host.
    const tenant = await basePrisma.tenant.findUnique({
      where: { id: record.tenantId },
      select: { slug: true, name: true, customDomain: true },
    });
    return res.status(200).json({
      message: changed === 'INVITED' ? 'Your account is ready. You can now sign in.' : 'Password updated. You can now sign in.',
      ...(tenant ? { organization: { slug: tenant.slug, name: tenant.name, url: tenantUrl(tenant) } } : {}),
    });
  } catch (error: unknown) {
    logger.error({ err: error }, 'Error in POST /api/v1/auth/reset-password');
    return res.status(500).json({ error: 'Failed to reset password' });
  }
});

/**
 * POST /api/v1/auth/verify-email
 * Consumes an email verification token.
 */
router.post('/verify-email', tokenFlowLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = verifySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    }

    const record = await prisma.emailVerificationToken.findUnique({
      where: { tokenHash: hashOneTimeToken(parsed.data.token) },
    });

    if (!record || record.usedAt || record.expiresAt < new Date()) {
      return res.status(400).json({ error: 'This verification link is invalid or has expired' });
    }

    await runInTenantTransaction(record.tenantId, async (tx) => {
      await tx.user.update({ where: { id: record.userId }, data: { emailVerified: true } });
      await tx.emailVerificationToken.updateMany({
        where: { userId: record.userId, usedAt: null },
        data: { usedAt: new Date() },
      });
    });

    await runWithTenant(record.tenantId, () =>
      logAuditEvent({
        tenantId: record.tenantId,
        userId: record.userId,
        action: 'EMAIL_VERIFIED',
        resourceType: 'USER',
        resourceId: record.userId,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      })
    );

    return res.status(200).json({ message: 'Email verified' });
  } catch (error: unknown) {
    logger.error({ err: error }, 'Error in POST /api/v1/auth/verify-email');
    return res.status(500).json({ error: 'Failed to verify email' });
  }
});

/**
 * POST /api/v1/auth/resend-verification
 * Sends a fresh verification link to the signed-in user.
 */
router.post('/resend-verification', authenticateJWT, tokenFlowLimiter, async (req: Request, res: Response) => {
  try {
    const user = await prisma.user.findFirst({
      where: { id: req.user!.id, tenantId: req.user!.tenantId },
      select: { id: true, email: true, emailVerified: true },
    });

    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.emailVerified) return res.status(200).json({ message: 'Email is already verified' });

    const { token, tokenHash } = generateOneTimeToken();
    await prisma.emailVerificationToken.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    await prisma.emailVerificationToken.create({
      data: {
        tenantId: req.user!.tenantId,
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + VERIFY_TOKEN_TTL_MS),
      },
    });

    const tenant = await basePrisma.tenant.findUnique({ where: { id: req.user!.tenantId }, select: { slug: true, customDomain: true } });
    await sendMail({
      to: user.email,
      subject: 'Verify your email address',
      text: `Confirm your email address (valid for 24 hours):\n${tenant ? tenantUrl(tenant) : config.APP_URL}/verify-email?token=${token}`,
    });

    return res.status(200).json({ message: 'Verification email sent' });
  } catch (error: unknown) {
    logger.error({ err: error }, 'Error in POST /api/v1/auth/resend-verification');
    return res.status(500).json({ error: 'Failed to send verification email' });
  }
});

export default router;
