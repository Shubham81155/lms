import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { Router } from 'express';
import { z } from 'zod';
import { runWithTenant } from '@enterprise-lms/database';
import { prisma } from '../lib/prisma';
import { resolveTenant } from '../lib/tenant';
import { logAuditEvent } from '../lib/audit';
import { startSession } from '../middleware/auth';
import { HttpError, route } from '../lib/http';
import { isSupportAccount } from '../lib/support-access';
import { parseBody } from '../lib/validate';
import { requireFeature } from '../lib/features';
import { safeRequest } from '../lib/webhooks';

// LTI 1.3 launch (this LMS acting as the tool). The id_token is verified against the platform's
// JWKS using the registered deployment; nothing in the body is trusted before that. The launching
// user must already exist in the tenant (matched by email); launches never create accounts.

const router = Router();

const CLAIM = 'https://purl.imsglobal.org/spec/lti/claim';
/** How old an LTI launch token may be, by its iat. */
const LAUNCH_MAX_AGE_SECONDS = 300;
export const launchSchema = z.object({ id_token: z.string().min(20).max(20_000) });

type Jwk = crypto.JsonWebKey & { kid?: string; use?: string };

async function fetchKey(keySetUrl: string, kid?: string) {
  let res;
  try {
    res = await safeRequest(keySetUrl);
  } catch {
    throw new HttpError(502, 'Could not fetch the platform key set');
  }
  if (!res.ok) throw new HttpError(502, 'Could not fetch the platform key set');
  const { keys } = res.json() as { keys?: Jwk[] };
  const jwk = keys?.find((k) => (kid ? k.kid === kid : true) && k.use !== 'enc');
  if (!jwk) throw new HttpError(401, 'No matching platform key');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

/** POST /api/v1/lti/launch {id_token} */
router.post(
  '/launch',
  route('LTI launch failed', async (req, res) => {
    const { id_token } = parseBody(req, launchSchema);
    const decoded = jwt.decode(id_token, { complete: true });
    const claims = decoded && typeof decoded.payload === 'object' ? (decoded.payload as Record<string, unknown>) : null;
    if (!decoded || !claims || decoded.header.alg !== 'RS256') throw new HttpError(401, 'Invalid LTI token');
    if (claims[`${CLAIM}/version`] !== '1.3.0') throw new HttpError(400, 'Unsupported LTI version');

    const tenant = await resolveTenant(req.tenantHints);
    if (!tenant) throw new HttpError(404, 'Tenant not found');

    return runWithTenant(tenant.id, async () => {
      await requireFeature(tenant.id, 'lti13');
      const clientId = Array.isArray(claims.aud) ? claims.aud[0] : claims.aud;
      const deployment = await prisma.ltiDeployment.findFirst({
        where: {
          tenantId: tenant.id,
          issuer: String(claims.iss),
          clientId: String(clientId),
          deploymentId: String(claims[`${CLAIM}/deployment_id`]),
          isActive: true,
        },
      });
      if (!deployment) throw new HttpError(401, 'Unknown LTI deployment');

      const key = await fetchKey(deployment.keySetUrl, decoded.header.kid);
      let verified: jwt.JwtPayload;
      try {
        const result = jwt.verify(id_token, key, { algorithms: ['RS256'], issuer: deployment.issuer, audience: deployment.clientId });
        if (typeof result === 'string') throw new HttpError(401, 'LTI token verification failed');
        verified = result;
      } catch {
        throw new HttpError(401, 'LTI token verification failed');
      }
      if (!verified.nonce) throw new HttpError(401, 'LTI token has no nonce');
      // A launch token is good for minutes, not forever: without exp and a recent iat a captured one could be replayed.
      const nowSec = Math.floor(Date.now() / 1000);
      if (
        typeof verified.exp !== 'number' ||
        typeof verified.iat !== 'number' ||
        verified.iat < nowSec - LAUNCH_MAX_AGE_SECONDS ||
        verified.iat > nowSec + 60
      ) {
        throw new HttpError(401, 'LTI token is expired or has no issue time');
      }
      // One launch, one use: the nonce is remembered until the token would have expired (and expired ones are swept).
      await prisma.ltiNonce.deleteMany({ where: { tenantId: tenant.id, expiresAt: { lt: new Date() } } });
      try {
        await prisma.ltiNonce.create({
          data: { tenantId: tenant.id, issuer: deployment.issuer, nonce: String(verified.nonce), expiresAt: new Date(verified.exp * 1000) },
        });
      } catch (err: unknown) {
        if ((err as { code?: string })?.code === 'P2002') throw new HttpError(401, 'This LTI launch was already used');
        throw err;
      }

      const email = typeof verified.email === 'string' ? verified.email.toLowerCase() : '';
      const user = email ? await prisma.user.findFirst({ where: { tenantId: tenant.id, email, status: 'ACTIVE' } }) : null;
      if (!user) throw new HttpError(403, 'No active account in this organisation matches the launching user');
      // As for single sign-on: whoever runs the learning platform must not gain the platform's highest role by
      // vouching for its e-mail address, and a lockout applies to every way in.
      if (user.role === 'SUPER_ADMIN' || isSupportAccount(user.email))
        throw new HttpError(403, 'This account cannot be used with an LTI launch');
      if (user.lockedUntil && user.lockedUntil > new Date()) throw new HttpError(403, 'This account is temporarily locked');

      await startSession(res, { id: user.id, role: user.role, email: user.email, tenantId: user.tenantId });
      await logAuditEvent({
        tenantId: tenant.id,
        userId: user.id,
        action: 'LTI_LAUNCH',
        resourceType: 'LTI_DEPLOYMENT',
        resourceId: deployment.id,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
      return res.json({
        status: 'authenticated',
        ltiVersion: '1.3.0',
        targetLinkUri: verified[`${CLAIM}/target_link_uri`] ?? null,
        user: { id: user.id, role: user.role },
      });
    });
  })
);

export default router;
