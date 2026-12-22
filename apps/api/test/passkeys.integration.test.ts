import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';

// WebAuthn passkeys against a real PostgreSQL. The authenticator is simulated: a real ES256 (P-256) key pair makes
// real "none" attestations and signed assertions, so the actual verification code runs end to end.

const PASSWORD = 'CorrectHorse1!';
const RP_ID = 'localhost';
const ORIGIN = 'http://localhost:3000';
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;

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

beforeAll(async () => {
  db = await startTestDatabase();
  admin = new PrismaClient({ datasourceUrl: db.adminUrl });
  await admin.tenant.create({ data: { id: 't-h', slug: 'harvard', name: 'Harvard', tier: 'ENTERPRISE' } });
  await admin.tenant.create({ data: { id: 't-m', slug: 'mit', name: 'MIT', tier: 'STARTER' } });
  const user = (id: string, tenantId: string, extra: object = {}) =>
    admin.user.create({
      data: {
        id,
        tenantId,
        email: `${id}@x.edu`,
        firstName: id,
        lastName: 'Last',
        role: 'STUDENT',
        passwordHash: bcrypt.hashSync(PASSWORD, 4),
        emailVerified: true,
        ...extra,
      },
    });
  await user('alice', 't-h');
  await user('bob', 't-h');
  await user('mfa-user', 't-h', { mfaEnabled: true, mfaSecret: 'x', mfaRecoveryHashes: [] });
  await user('suspended', 't-h');
  await user('carol', 't-m');
  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
}, 240_000);

afterAll(async () => {
  await admin?.$disconnect();
  await db?.stop();
}, 60_000);

const login = async (who: string, tenant = 'harvard') => {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/v1/auth/login')
    .set('x-tenant-id', tenant)
    .send({ email: `${who}@x.edu`, password: PASSWORD });
  expect(res.status, `login ${who}`).toBe(200);
  return agent;
};

/** Registers a passkey for the signed-in agent and returns the simulated authenticator. */
async function addPasskey(agent: ReturnType<typeof request.agent>, name = 'Laptop', tenant = 'harvard') {
  const auth = new Authenticator();
  const start = await agent.post('/api/v1/auth/passkeys/register/options').set('x-tenant-id', tenant).send({ password: PASSWORD });
  expect(start.status).toBe(200);
  const done = await agent
    .post('/api/v1/auth/passkeys/register/verify')
    .set('x-tenant-id', tenant)
    .send({ challengeId: start.body.data.challengeId, name, response: auth.register(start.body.data.options.challenge) });
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  return { auth, passkey: done.body.data };
}

async function signIn(
  auth: Authenticator,
  body: { email?: string } = {},
  o: Parameters<Authenticator['assert']>[1] = {},
  tenant = 'harvard'
) {
  const agent = request.agent(app);
  const start = await agent.post('/api/v1/auth/passkeys/login/options').set('x-tenant-id', tenant).send(body);
  expect(start.status).toBe(200);
  const res = await agent
    .post('/api/v1/auth/passkeys/login/verify')
    .set('x-tenant-id', tenant)
    .send({ challengeId: start.body.data.challengeId, response: auth.assert(start.body.data.options.challenge, o) });
  return { res, agent, start };
}

describe('passkey registration and management', () => {
  it('requires a session', async () => {
    expect((await request(app).get('/api/v1/auth/passkeys')).status).toBe(401);
    expect((await request(app).post('/api/v1/auth/passkeys/register/options').send({})).status).toBe(401);
  });

  it('registers, lists, renames and deletes a passkey, never exposing the key', async () => {
    const alice = await login('alice');
    expect((await alice.post('/api/v1/auth/passkeys/register/options').send({})).status).toBe(401); // password required
    expect((await alice.post('/api/v1/auth/passkeys/register/options').send({ password: 'wrong-password' })).status).toBe(401);

    const { passkey } = await addPasskey(alice, 'Laptop');
    expect(passkey).toMatchObject({ name: 'Laptop', backedUp: false });
    expect(passkey.publicKey).toBeUndefined();

    const list = await alice.get('/api/v1/auth/passkeys');
    expect(list.body.data).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain('publicKey');

    expect((await alice.patch(`/api/v1/auth/passkeys/${passkey.id}`).send({ name: 'Work laptop' })).body.data.name).toBe('Work laptop');
    // Another user cannot touch it.
    const bob = await login('bob');
    expect((await bob.patch(`/api/v1/auth/passkeys/${passkey.id}`).send({ name: 'mine now' })).status).toBe(404);
    expect((await bob.delete(`/api/v1/auth/passkeys/${passkey.id}`)).status).toBe(404);
    expect((await bob.get('/api/v1/auth/passkeys')).body.data).toHaveLength(0);

    expect((await alice.delete(`/api/v1/auth/passkeys/${passkey.id}`)).status).toBe(204);
    expect((await alice.get('/api/v1/auth/passkeys')).body.data).toHaveLength(0);
    const events = await admin.auditLog.findMany({ where: { userId: 'alice', action: { in: ['PASSKEY_REGISTERED', 'PASSKEY_REMOVED'] } } });
    expect(events.map((e) => e.action).sort()).toEqual(['PASSKEY_REGISTERED', 'PASSKEY_REMOVED']);
  });

  it('rejects a response for another origin, another site id, a missing user verification, and a replayed challenge', async () => {
    const bob = await login('bob');
    const attempt = async (o: Parameters<Authenticator['register']>[1]) => {
      const start = await bob.post('/api/v1/auth/passkeys/register/options').send({ password: PASSWORD });
      return bob
        .post('/api/v1/auth/passkeys/register/verify')
        .send({ challengeId: start.body.data.challengeId, response: new Authenticator().register(start.body.data.options.challenge, o) });
    };
    expect((await attempt({ origin: 'https://evil.example' })).status).toBe(400);
    expect((await attempt({ rpId: 'evil.example' })).status).toBe(400);
    expect((await attempt({ uv: false })).status).toBe(400);

    const start = await bob.post('/api/v1/auth/passkeys/register/options').send({ password: PASSWORD });
    const body = { challengeId: start.body.data.challengeId, response: new Authenticator().register(start.body.data.options.challenge) };
    expect((await bob.post('/api/v1/auth/passkeys/register/verify').send(body)).status).toBe(201);
    expect((await bob.post('/api/v1/auth/passkeys/register/verify').send(body)).status).toBe(400); // single-use
    await admin.passkey.deleteMany({ where: { userId: 'bob' } });
  });

  it("will not use another user's registration challenge", async () => {
    const alice = await login('alice');
    const bob = await login('bob');
    const start = await alice.post('/api/v1/auth/passkeys/register/options').send({ password: PASSWORD });
    const res = await bob
      .post('/api/v1/auth/passkeys/register/verify')
      .send({ challengeId: start.body.data.challengeId, response: new Authenticator().register(start.body.data.options.challenge) });
    expect(res.status).toBe(400);
  });
});

describe('passkey sign-in', () => {
  it('signs in usernameless, issuing the normal session and updating the counter', async () => {
    const { auth } = await addPasskey(await login('alice'));

    const usernameless = await signIn(auth);
    expect(usernameless.res.status, JSON.stringify(usernameless.res.body)).toBe(200);
    expect(usernameless.res.body.user).toMatchObject({ id: 'alice', email: 'alice@x.edu', platformOperator: false });
    expect(usernameless.res.headers['set-cookie']).toBeDefined();
    expect((await usernameless.agent.get('/api/v1/auth/me')).status).toBe(200);
    expect(usernameless.start.body.data.options.allowCredentials).toBeUndefined();

    // An e-mail sent by an older page is ignored: answering with its passkeys would reveal the account.
    const withEmail = await signIn(auth, { email: 'alice@x.edu' });
    expect(withEmail.res.status).toBe(200);
    expect(withEmail.start.body.data.options.allowCredentials).toBeUndefined();

    const stored = await admin.passkey.findFirstOrThrow({ where: { userId: 'alice' } });
    expect(stored.counter).toBe(2);
    expect(stored.lastUsedAt).not.toBeNull();
    expect(await admin.auditLog.count({ where: { userId: 'alice', action: 'USER_LOGIN' } })).toBeGreaterThanOrEqual(2);
  });

  it('does not reveal whether an e-mail has an account', async () => {
    const known = await request(app)
      .post('/api/v1/auth/passkeys/login/options')
      .set('x-tenant-id', 'harvard')
      .send({ email: 'alice@x.edu' });
    const unknown = await request(app)
      .post('/api/v1/auth/passkeys/login/options')
      .set('x-tenant-id', 'harvard')
      .send({ email: 'nobody@x.edu' });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(Object.keys(unknown.body.data.options).sort()).toEqual(Object.keys(known.body.data.options).sort());
  });

  it('satisfies MFA: an account with two-step sign-in needs no code with a passkey', async () => {
    await admin.user.update({ where: { id: 'mfa-user' }, data: { mfaEnabled: false } });
    const added = await addPasskey(await login('mfa-user'));
    await admin.user.update({ where: { id: 'mfa-user' }, data: { mfaEnabled: true } });
    expect(
      (await request(app).post('/api/v1/auth/login').set('x-tenant-id', 'harvard').send({ email: 'mfa-user@x.edu', password: PASSWORD }))
        .status
    ).toBe(401);
    expect((await signIn(added.auth)).res.status).toBe(200);
  });

  it('rejects bad signatures, wrong origin, missing user verification, counter replay and challenge reuse', async () => {
    const { auth } = await addPasskey(await login('bob'));
    const stranger = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    expect((await signIn(auth, {}, { signWith: stranger.privateKey })).res.status).toBe(401);
    expect((await signIn(auth, {}, { origin: 'https://evil.example' })).res.status).toBe(401);
    expect((await signIn(auth, {}, { rpId: 'evil.example' })).res.status).toBe(401);
    await admin.user.update({ where: { id: 'bob' }, data: { failedLoginCount: 0, lockedUntil: null } }); // three failures would lock the account
    expect((await signIn(auth, {}, { uv: false })).res.status).toBe(401);
    auth.counter = 100;
    expect((await signIn(auth)).res.status).toBe(200);
    await admin.user.update({ where: { id: 'bob' }, data: { failedLoginCount: 0, lockedUntil: null } });
    expect((await signIn(auth, {}, { counter: 50 })).res.status).toBe(401); // a cloned authenticator goes backwards

    // A challenge works once.
    auth.counter = 110;
    const start = await request(app).post('/api/v1/auth/passkeys/login/options').set('x-tenant-id', 'harvard').send({});
    const body = { challengeId: start.body.data.challengeId, response: auth.assert(start.body.data.options.challenge) };
    expect((await request(app).post('/api/v1/auth/passkeys/login/verify').set('x-tenant-id', 'harvard').send(body)).status).toBe(200);
    expect((await request(app).post('/api/v1/auth/passkeys/login/verify').set('x-tenant-id', 'harvard').send(body)).status).toBe(401);
  });

  it('counts failures towards lockout, then refuses even a valid passkey (423)', async () => {
    const { auth } = await addPasskey(await login('alice'), 'Second');
    const stranger = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    await admin.user.update({ where: { id: 'alice' }, data: { failedLoginCount: 0, lockedUntil: null } });
    for (let i = 0; i < 3; i++) expect((await signIn(auth, {}, { signWith: stranger.privateKey })).res.status).toBe(401);
    expect((await admin.user.findUniqueOrThrow({ where: { id: 'alice' } })).lockedUntil).not.toBeNull();
    expect((await signIn(auth)).res.status).toBe(423);
    await admin.user.update({ where: { id: 'alice' }, data: { failedLoginCount: 0, lockedUntil: null } });
    expect((await signIn(auth)).res.status).toBe(200);
  });

  it('refuses suspended accounts and suspended organisations', async () => {
    const { auth } = await addPasskey(await login('suspended'));
    await admin.user.update({ where: { id: 'suspended' }, data: { status: 'SUSPENDED' } });
    expect((await signIn(auth)).res.status).toBe(403);
    await admin.user.update({ where: { id: 'suspended' }, data: { status: 'ACTIVE' } });
    await admin.tenant.update({ where: { id: 't-h' }, data: { status: 'SUSPENDED' } });
    const res = await request(app).post('/api/v1/auth/passkeys/login/options').set('x-tenant-id', 'harvard').send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('TENANT_SUSPENDED');
    await admin.tenant.update({ where: { id: 't-h' }, data: { status: 'ACTIVE' } });
  });

  it('does not sign a passkey in at another organisation, and isolates passkeys by tenant', async () => {
    const { auth } = await addPasskey(await login('carol', 'mit'), 'Carol key', 'mit');
    expect((await signIn(auth, {}, {}, 'harvard')).res.status).toBe(401);
    expect((await signIn(auth, {}, {}, 'mit')).res.status).toBe(200);
    const row = await admin.passkey.findFirstOrThrow({ where: { userId: 'carol' } });
    expect(row.tenantId).toBe('t-m');
    expect(
      (await (await login('alice')).get('/api/v1/auth/passkeys')).body.data.every((p: { name: string }) => p.name !== 'Carol key')
    ).toBe(true);
  });

  it('a password reset removes the passkeys, by link or by an administrator; changing your own password keeps them', async () => {
    const user = (id: string, role: 'STUDENT' | 'TENANT_ADMIN') =>
      admin.user.create({
        data: {
          id,
          tenantId: 't-h',
          email: `${id}@x.edu`,
          firstName: id,
          lastName: 'L',
          role,
          passwordHash: bcrypt.hashSync(PASSWORD, 4),
          emailVerified: true,
        },
      });
    await user('resetter', 'STUDENT');
    await user('reset-admin', 'TENANT_ADMIN');
    const next = 'AnotherHorse2!';

    const agent = await login('resetter');
    const first = await addPasskey(agent);
    const own = await agent.post('/api/v1/auth/change-password').send({ currentPassword: PASSWORD, newPassword: next });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect((await signIn(first.auth)).res.status).toBe(200);

    const byAdmin = await (await login('reset-admin')).post('/api/v1/users/resetter/password').send({ newPassword: PASSWORD });
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
    expect((await signIn(first.auth)).res.status).toBe(401);

    const second = await addPasskey(await login('resetter'));
    const token = 'reset-token-0123456789-abcdef';
    await admin.passwordResetToken.create({
      data: {
        tenantId: 't-h',
        userId: 'resetter',
        tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const byLink = await request(app).post('/api/v1/auth/reset-password').send({ token, password: next });
    expect(byLink.status, JSON.stringify(byLink.body)).toBe(200);
    expect((await signIn(second.auth)).res.status).toBe(401);
    // Nobody else's passkeys were touched.
    expect(await admin.passkey.count({ where: { userId: 'resetter' } })).toBe(0);
    expect(await admin.passkey.count({ where: { userId: 'alice' } })).toBeGreaterThan(0);
  });

  it('limits an account to 10 passkeys', async () => {
    await admin.user.create({
      data: {
        id: 'many',
        tenantId: 't-h',
        email: 'many@x.edu',
        firstName: 'm',
        lastName: 'm',
        role: 'STUDENT',
        passwordHash: bcrypt.hashSync(PASSWORD, 4),
        emailVerified: true,
      },
    });
    await admin.passkey.createMany({
      data: Array.from({ length: 10 }, (_, i) => ({
        tenantId: 't-h',
        userId: 'many',
        credentialId: `cred-${i}`,
        publicKey: 'AA',
        name: `k${i}`,
      })),
    });
    const agent = await login('many');
    expect((await agent.post('/api/v1/auth/passkeys/register/options').send({ password: PASSWORD })).status).toBe(409);
  });
});
