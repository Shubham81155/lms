import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

// A database that stops answering must cost requests and job rounds, never the process: Node ends it on a
// rejection nobody handles, and Express 4 does not catch what an async handler throws. Nothing listens on this port.
process.env.DATABASE_URL = 'postgresql://nobody:x@127.0.0.1:1/none?connect_timeout=1';
process.env.EMAIL_DISPATCH_INTERVAL_SECONDS = '1';
process.env.WEBHOOK_RETRY_INTERVAL_SECONDS = '1';
process.env.PLAGIARISM_SUBMIT_INTERVAL_SECONDS = '1';
process.env.PLAGIARISM_SUBMIT_URL = 'https://plagiarism.invalid/submit';
process.env.PLAGIARISM_WEBHOOK_SECRET = 'a-test-secret-that-is-long-enough-to-pass';
process.env.API_PUBLIC_URL = 'https://api.invalid';

// The session of the last request is cached for a few seconds, so signing out can get past the session check.
vi.mock('../src/lib/session', async (original) => ({
  ...(await original<typeof import('../src/lib/session.js')>()),
  loadSession: async () => ({
    role: 'STUDENT',
    status: 'ACTIVE',
    tokenVersion: 0,
    tenantStatus: 'ACTIVE',
    tenantTrialExpiredAt: null,
    tenantTrialRemindersSent: 0,
  }),
}));

let app: Express;
let logger: typeof import('../src/lib/logger.js').logger;
const unhandled = vi.fn();

beforeAll(async () => {
  app = (await import('../src/server.js')).app;
  logger = (await import('../src/lib/logger.js')).logger;
});
beforeEach(() => {
  unhandled.mockClear();
  process.on('unhandledRejection', unhandled);
});
afterEach(() => {
  process.off('unhandledRejection', unhandled);
  vi.restoreAllMocks();
});

describe('while the database is unreachable', () => {
  it.each([
    ['notification e-mails', async () => (await import('../src/lib/email-dispatch.js')).startEmailDispatcher()],
    ['webhook retries', async () => (await import('../src/lib/webhooks.js')).startWebhookRetryWorker()],
    ['plagiarism submissions', async () => (await import('../src/lib/plagiarism-submit.js')).startPlagiarismSubmitWorker()],
  ])('%s: the round fails, is logged, and the next one runs', async (_name, start) => {
    const error = vi.spyOn(logger, 'error');
    const stop = await start();
    try {
      await vi.waitFor(() => expect(error.mock.calls.length + unhandled.mock.calls.length).toBeGreaterThanOrEqual(2), {
        timeout: 15_000,
        interval: 100,
      });
    } finally {
      stop();
    }
    expect(unhandled).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ job: expect.any(String) }), 'background job failed');
  });

  it('SCIM answers 503, so the identity provider tries again', async () => {
    const res = await request(app).get('/api/v1/scim/v2/Users').set('Authorization', 'Bearer made-up').timeout(8_000);
    expect(res.status).toBe(503);
    expect(res.body.schemas).toEqual(['urn:ietf:params:scim:api:messages:2.0:Error']);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('signing out says it failed, since the token was not revoked', async () => {
    const { generateToken, AUTH_COOKIE } = await import('../src/middleware/auth.js');
    const id = '00000000-0000-4000-8000-000000000001';
    const token = generateToken({ id, role: 'STUDENT', email: 'a@example.test', tenantId: id });
    const res = await request(app).post('/api/v1/auth/logout').set('Cookie', `${AUTH_COOKIE}=${token}`).timeout(8_000);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Failed to sign out');
    expect(unhandled).not.toHaveBeenCalled();
  });
});
