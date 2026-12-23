import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { PrismaClient, type GlobalRole } from '@prisma/client';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';

// Sign-in identities and the support account: nothing may turn a support pass into a lasting way in, a directory id
// is not a sign-in subject, and a subject means something only together with the provider it came from.

const PASSWORD = 'CorrectHorse1!';
const RP_ID = 'localhost';
const ORIGIN = 'http://localhost:3000';
const SUPPORT = 'platform-support@support.invalid';
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;
let lib: {
  support: typeof import('../src/lib/support-access.js');
  sso: typeof import('../src/lib/sso-user.js');
  mfa: typeof import('../src/lib/mfa.js');
  totp: typeof import('../src/lib/totp.js');
  privacy: typeof import('../src/lib/privacy.js');
  runWithTenant: typeof import('@enterprise-lms/database').runWithTenant;
};

// ---- a minimal CBOR encoder, enough for the COSE key and the attestation object
const head = (major: number, n: number) => {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
};
type Cbor = number | string | Buffer | Cbor[] | Map<Cbor, Cbor>;
function cbor(v: Cbor): Buffer {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

const sha256 = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest();
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

class Authenticator {
  readonly keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  readonly credentialId = crypto.randomBytes(32);
  counter = 0;

  private coseKey() {
    const jwk = this.keys.publicKey.export({ format: 'jwk' });
    return cbor(
      new Map<Cbor, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ])
    );
  }

  register(challenge: string, o: { origin?: string; rpId?: string; uv?: boolean } = {}) {
    const flags = FLAG_UP | FLAG_AT | (o.uv === false ? 0 : FLAG_UV);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([
      sha256(o.rpId ?? RP_ID),
      Buffer.from([flags]),
      Buffer.alloc(4),
      Buffer.alloc(16),
      len,
      this.credentialId,
      this.coseKey(),
    ]);
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge, origin: o.origin ?? ORIGIN, crossOrigin: false })
    );
    const attestationObject = cbor(
      new Map<Cbor, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ])
    );
    const id = this.credentialId.toString('base64url');
    return {
      id,
      rawId: id,
      type: 'public-key',
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal'],
      },
      clientExtensionResults: {},
    };
  }

  assert(challenge: string, o: { origin?: string; rpId?: string; uv?: boolean; counter?: number; signWith?: crypto.KeyObject } = {}) {
    this.counter = o.counter ?? this.counter + 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const authData = Buffer.concat([sha256(o.rpId ?? RP_ID), Buffer.from([FLAG_UP | (o.uv === false ? 0 : FLAG_UV)]), count]);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: o.origin ?? ORIGIN, crossOrigin: false }));
    const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), o.signWith ?? this.keys.privateKey);
    const id = this.credentialId.toString('base64url');
    return {
      id,
      rawId: id,
      type: 'public-key',
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
      clientExtensionResults: {},
    };
  }
}

const makeUser = (id: string, tenantId: string, role: GlobalRole, extra: object = {}) =>
  admin.user.create({
    data: {
      id,
      tenantId,
      email: `${id}@x.edu`,
      firstName: id,
      lastName: 'L',
      role,
      passwordHash: bcrypt.hashSync(PASSWORD, 4),
      emailVerified: true,
      ...extra,
    },
  });

beforeAll(async () => {
  db = await startTestDatabase();
  admin = new PrismaClient({ datasourceUrl: db.adminUrl });
  await admin.tenant.create({ data: { id: 't-op', slug: 'ops', name: 'Operator', tier: 'ENTERPRISE' } });
  await admin.tenant.create({ data: { id: 't-h', slug: 'harvard', name: 'Harvard', tier: 'ENTERPRISE' } });
  await makeUser('operator', 't-op', 'SUPER_ADMIN');
  await makeUser('h-admin', 't-h', 'TENANT_ADMIN');
  process.env.PLATFORM_OPERATOR_TENANT = 'ops';
  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
  lib = {
    support: await import('../src/lib/support-access.js'),
    sso: await import('../src/lib/sso-user.js'),
    mfa: await import('../src/lib/mfa.js'),
    totp: await import('../src/lib/totp.js'),
    privacy: await import('../src/lib/privacy.js'),
    runWithTenant: (await import('@enterprise-lms/database')).runWithTenant,
  };
}, 240_000);

afterAll(async () => {
  await admin?.$disconnect();
  await db?.stop();
}, 60_000);

async function as(who: string, tenant = 'harvard') {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/v1/auth/login')
    .set('x-tenant-id', tenant)
    .send({ email: `${who}@x.edu`, password: PASSWORD });
  expect(res.status, `login as ${who}`).toBe(200);
  return agent;
}

describe('the support account', () => {
  beforeEach(async () => {
    await admin.supportPass.updateMany({ where: { revokedAt: null }, data: { revokedAt: new Date() } });
  });

  const account = () => admin.user.findFirstOrThrow({ where: { tenantId: 't-h', email: SUPPORT }, include: { passkeys: true } });

  async function enter(scope: 'READ_ONLY' | 'FULL') {
    const pass = await (await as('h-admin')).post('/api/v1/support/passes').send({ scope, hours: 1, reason: 'Totals look wrong' });
    expect(pass.status).toBe(201);
    const link = await (await as('operator', 'ops')).post(`/api/v1/operator/support-passes/${pass.body.data.id}/enter`);
    const agent = request.agent(app);
    const token = new URL(link.body.data.url).searchParams.get('token');
    expect((await agent.post('/api/v1/support/enter').send({ token })).status).toBe(200);
    return { agent, passId: pass.body.data.id as string };
  }

  async function plantPasskey() {
    const device = new Authenticator();
    const cred = device.register('unused');
    const { verifyRegistrationResponse } = await import('@simplewebauthn/server');
    const { registrationInfo } = await verifyRegistrationResponse({
      response: device.register(Buffer.from('c').toString('base64url')) as never,
      expectedChallenge: Buffer.from('c').toString('base64url'),
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
    });
    await admin.passkey.create({
      data: {
        tenantId: 't-h',
        userId: (await account()).id,
        credentialId: cred.id,
        publicKey: Buffer.from(registrationInfo!.credential.publicKey).toString('base64url'),
        name: 'Back door',
      },
    });
    return device;
  }

  async function passkeyLogin(device: Authenticator) {
    const agent = request.agent(app);
    const options = await agent.post('/api/v1/auth/passkeys/login/options').set('x-tenant-id', 'harvard').send({});
    const { challengeId, options: o } = options.body.data;
    return agent
      .post('/api/v1/auth/passkeys/login/verify')
      .set('x-tenant-id', 'harvard')
      .send({ challengeId, response: device.assert(o.challenge) });
  }

  it('cannot give itself a credential, not even in a full session', async () => {
    const { agent } = await enter('FULL');
    const id = (await account()).id;
    const tries = [
      agent.post('/api/v1/auth/passkeys/register/options').send({}),
      agent.post('/api/v1/auth/passkeys/register/verify').send({}),
      agent.patch('/api/v1/auth/passkeys/x').send({ name: 'x' }),
      agent.delete('/api/v1/auth/passkeys/x'),
      agent.post('/api/v1/auth/mfa/setup').send({}),
      agent.post('/api/v1/auth/change-password').send({ newPassword: 'AnotherHorse2!' }),
      agent.post('/api/v1/users/me/password').send({ newPassword: 'AnotherHorse2!' }),
      agent.post(`/api/v1/users/${id}/password`).send({ newPassword: 'AnotherHorse2!' }),
    ];
    for (const res of await Promise.all(tries)) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('SUPPORT_NO_CREDENTIALS');
    }
    // Nor may the organisation's administrator set a password on it.
    const res = await (await as('h-admin')).post(`/api/v1/users/${id}/password`).send({ newPassword: 'AnotherHorse2!' });
    expect(res.body.code).toBe('SUPPORT_NO_CREDENTIALS');
    expect(await account()).toMatchObject({ passwordHash: null, passkeys: [] });
  });

  it('cannot sign in with a passkey or password it has anyway, and loses them', async () => {
    const first = await enter('FULL');
    const device = await plantPasskey();
    await admin.user.update({ where: { id: (await account()).id }, data: { passwordHash: bcrypt.hashSync(PASSWORD, 4) } });
    const viaPasskey = await passkeyLogin(device);
    expect(viaPasskey.status).toBe(401);
    expect(viaPasskey.body.code).toBe('PASSKEY_INVALID');
    const viaPassword = await request(app)
      .post('/api/v1/auth/login')
      .set('x-tenant-id', 'harvard')
      .send({ email: SUPPORT, password: PASSWORD });
    expect(viaPassword.status).toBe(401);

    await first.agent.post('/api/v1/support/exit');
    expect(await account()).toMatchObject({ status: 'SUSPENDED', passwordHash: null, passkeys: [] });
    // One that appears between sessions is gone once the next session starts.
    await plantPasskey();
    await admin.supportPass.updateMany({ data: { revokedAt: new Date() } });
    await enter('READ_ONLY');
    expect((await account()).passkeys).toEqual([]);
  });

  it('refuses a session token of the account that names no pass', async () => {
    await enter('READ_ONLY');
    const u = await account();
    const { generateToken } = await import('../src/middleware/auth.js');
    const token = generateToken({ id: u.id, role: 'TENANT_ADMIN', email: SUPPORT, tenantId: 't-h', tokenVersion: u.tokenVersion });
    expect((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`)).status).toBe(401);
  });

  it('is closed by the background job once the pass has run out, and not before', async () => {
    const { passId } = await enter('READ_ONLY');
    expect(await lib.support.closeExpiredSupportAccounts()).toBe(0);
    expect((await account()).status).toBe('ACTIVE');
    await admin.supportPass.update({ where: { id: passId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await lib.support.closeExpiredSupportAccounts()).toBe(1);
    expect((await account()).status).toBe('SUSPENDED');
  });

  it('takes no seat and does not count as the other administrator when the last one is erased', async () => {
    await enter('READ_ONLY');
    expect(await lib.runWithTenant('t-h', () => lib.privacy.erasureBlocker('h-admin', 't-h'))).toMatch(/only active administrator/);

    const others = await admin.user.count({
      where: { tenantId: 't-h', status: { in: ['ACTIVE', 'INVITED'] }, email: { not: SUPPORT } },
    });
    await admin.tenant.update({ where: { id: 't-h' }, data: { seatQuota: others + 1 } });
    const invite = (email: string) =>
      as('h-admin').then((a) => a.post('/api/v1/users').send({ email, firstName: 'New', lastName: 'Person', role: 'STUDENT' }));
    expect((await invite('seat1@x.edu')).status).toBe(201);
    expect((await invite('seat2@x.edu')).body.code).toBe('SEAT_LIMIT_REACHED');
    await admin.tenant.update({ where: { id: 't-h' }, data: { seatQuota: null } });
  });
});

describe('directory id and sign-in identity', () => {
  let bearer: string;
  const scim = (method: 'get' | 'post' | 'put' | 'patch', path: string) =>
    request(app)
      [method](`/api/v1/scim/v2${path}`)
      .set('Authorization', `Bearer ${bearer}`)
      .set('content-type', 'application/scim+json')
      .buffer(true)
      .parse((res, cb) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => cb(null, JSON.parse(s)));
      });
  const identity = (over: object = {}) => ({
    tenantId: 't-h',
    provider: 'OIDC' as const,
    issuer: 'https://a.example',
    subject: 'sub-1',
    email: 'dir@x.edu',
    emailTrusted: true,
    allowedDomains: [],
    ...over,
  });
  const resolve = (over: object = {}) => lib.runWithTenant('t-h', () => lib.sso.resolveSsoUser(identity(over)));

  beforeAll(async () => {
    bearer = (await (await as('h-admin')).post('/api/v1/admin/scim-tokens').send({ label: 'Okta' })).body.data.token;
  });

  it('keeps single sign-on working when the directory sends its id again', async () => {
    const created = await scim('post', '/Users').send(JSON.stringify({ userName: 'dir@x.edu', externalId: 'X' }));
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect(await resolve()).toMatchObject({ ok: true });

    const put = await scim('put', `/Users/${id}`).send(JSON.stringify({ userName: 'dir@x.edu', externalId: 'X' }));
    expect(put.body.externalId).toBe('X');
    const Operations = [{ op: 'replace', path: 'externalId', value: 'X2' }];
    expect((await scim('patch', `/Users/${id}`).send(JSON.stringify({ Operations }))).body.externalId).toBe('X2');

    expect(await admin.user.findUnique({ where: { id } })).toMatchObject({
      scimExternalId: 'X2',
      idpSubjectId: 'sub-1',
      idpProvider: 'OIDC',
      idpIssuer: 'https://a.example',
    });
    expect(await resolve()).toMatchObject({ ok: true });
    const found = await scim('get', `/Users?filter=${encodeURIComponent('externalId eq "X2"')}`);
    expect(found.body.Resources.map((r: { id: string }) => r.id)).toEqual([id]);

    const dup = await scim('post', '/Users').send(JSON.stringify({ userName: 'dir2@x.edu', externalId: 'X2' }));
    expect(dup.status).toBe(409);
    expect(dup.body.scimType).toBe('uniqueness');
  });

  it('finds a provisioned person by a subject equal to the directory id, without an e-mail', async () => {
    const created = await scim('post', '/Users').send(JSON.stringify({ userName: 'noemail@x.edu', externalId: 'same-id' }));
    const r = await resolve({ subject: 'same-id', email: null, emailTrusted: false });
    expect(r).toMatchObject({ ok: true, user: { id: created.body.id } });
  });

  it('rebinds after a change of provider, but not within one', async () => {
    await makeUser('mover', 't-h', 'STUDENT', { idpProvider: 'OIDC', idpSubjectId: 'm-old', idpIssuer: 'https://a.example' });
    await makeUser('legacy', 't-h', 'STUDENT', { idpProvider: 'OIDC', idpSubjectId: 'l-old' });
    const mover = { email: 'mover@x.edu' };
    expect(await resolve({ ...mover, subject: 'm-other' })).toMatchObject({ ok: false, reason: /different identity/ });
    expect(await resolve({ ...mover, subject: 'm-new', issuer: 'https://b.example', emailTrusted: false })).toMatchObject({ ok: false });
    expect(await resolve({ ...mover, subject: 'm-new', issuer: 'https://b.example/' })).toMatchObject({ ok: true });
    expect(await admin.user.findUnique({ where: { id: 'mover' } })).toMatchObject({
      idpSubjectId: 'm-new',
      idpIssuer: 'https://b.example',
    });
    // A binding whose provider was never recorded counts as the current one.
    expect(await resolve({ email: 'legacy@x.edu', subject: 'l-new' })).toMatchObject({ ok: false });
  });

  it('does not take the same subject of another provider for the same person', async () => {
    await makeUser('old-one', 't-h', 'STUDENT', { idpProvider: 'OIDC', idpSubjectId: '1001', idpIssuer: 'https://a.example' });
    await makeUser('new-one', 't-h', 'STUDENT');
    const r = await resolve({ subject: '1001', email: 'new-one@x.edu', issuer: 'https://b.example' });
    expect(r).toMatchObject({ ok: true, user: { id: 'new-one' } });
    expect((await admin.user.findUnique({ where: { id: 'old-one' } }))?.idpSubjectId).toBeNull();
  });

  it('refuses the support account', async () => {
    expect(await resolve({ email: SUPPORT, subject: null })).toMatchObject({ ok: false, reason: /support account/ });
  });

  it('asks for the client secret again when the issuer changes', async () => {
    const a = await as('h-admin');
    const conf = { issuer: 'https://a.example', clientId: 'lms', enabled: false };
    expect((await a.put('/api/v1/admin/sso').send({ ...conf, clientSecret: 'super-secret-1' })).status).toBe(200);
    expect((await a.put('/api/v1/admin/sso').send({ ...conf, issuer: 'https://a.example/' })).status).toBe(200);
    const moved = await a.put('/api/v1/admin/sso').send({ ...conf, issuer: 'https://evil.example' });
    expect(moved.status).toBe(400);
    expect(moved.body.code).toBe('SSO_SECRET_REQUIRED');
    expect((await admin.ssoConnection.findFirstOrThrow({ where: { tenantId: 't-h' } })).issuer).toBe('https://a.example');
  });
});

describe('accounts', () => {
  it('uses two recovery codes at once without bringing one back', async () => {
    const { codes, hashes } = lib.totp.generateRecoveryCodes();
    const u = await makeUser('mfa', 't-h', 'STUDENT', { mfaEnabled: true, mfaSecret: 'x', mfaRecoveryHashes: hashes });
    const use = (code: string) => lib.runWithTenant('t-h', () => lib.mfa.verifySecondFactor(u, code));
    expect(await Promise.all(codes.slice(0, 4).map(use))).toEqual([true, true, true, true]);
    const left = (await admin.user.findUniqueOrThrow({ where: { id: 'mfa' } })).mfaRecoveryHashes;
    expect(left).toEqual(hashes.slice(4));
    expect(await use(codes[0])).toBe(false);
  });

  it('does not put someone who has joined back to invited', async () => {
    await makeUser('joined', 't-h', 'STUDENT');
    await makeUser('waiting', 't-h', 'STUDENT', { status: 'INVITED', passwordHash: null });
    const a = await as('h-admin');
    const res = await a.patch('/api/v1/users/joined').send({ status: 'INVITED' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('USER_ALREADY_JOINED');
    // An invitation that was put on hold can be opened again.
    expect((await a.patch('/api/v1/users/waiting').send({ status: 'SUSPENDED' })).status).toBe(200);
    expect((await a.patch('/api/v1/users/waiting').send({ status: 'INVITED' })).status).toBe(200);
  });
});
