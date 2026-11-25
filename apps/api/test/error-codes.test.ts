import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { Prisma } from '@enterprise-lms/database';
import { HttpError, requestId, route } from '../src/lib/http';

// Error bodies carry a stable machine-readable `code` (and `params` for templated messages) next to the
// unchanged English `error`, so the web app can translate them.

const prismaError = (code: string) => new Prisma.PrismaClientKnownRequestError('boom', { code, clientVersion: 'test' });

const app = express();
app.use(requestId);
app.get(
  '/validation',
  route('x', async () => {
    z.object({ name: z.string() }).parse({});
  })
);
app.get(
  '/missing',
  route('x', async () => {
    throw prismaError('P2025');
  })
);
app.get(
  '/duplicate',
  route('x', async () => {
    throw prismaError('P2002');
  })
);
app.get(
  '/reference',
  route('x', async () => {
    throw prismaError('P2003');
  })
);
app.get(
  '/coded',
  route('x', async () => {
    throw HttpError.coded(400, 'QUIZ_MAX_ATTEMPTS', 'Maximum attempts (3) reached for this quiz', { max: 3 });
  })
);
app.get(
  '/plain',
  route('x', async () => {
    throw new HttpError(404, 'Course not found');
  })
);
app.get(
  '/unknown',
  route('Could not do it', async () => {
    throw new Error('internal detail');
  })
);

describe('error codes', () => {
  it('maps a validation failure to VALIDATION_FAILED and keeps the message and details', async () => {
    const res = await request(app).get('/validation');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'Validation failed', code: 'VALIDATION_FAILED' });
    expect(res.body.details).toBeDefined();
    expect(res.body.requestId).toBeTruthy();
  });

  it('maps missing, duplicate and dangling-reference database errors', async () => {
    const missing = await request(app).get('/missing');
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ error: 'Record not found', code: 'NOT_FOUND' });
    const dup = await request(app).get('/duplicate');
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ error: 'A record with these values already exists', code: 'ALREADY_EXISTS' });
    const ref = await request(app).get('/reference');
    expect(ref.status).toBe(400);
    expect(ref.body).toMatchObject({ error: 'A referenced record does not exist', code: 'REFERENCE_INVALID' });
  });

  it('carries code and params from HttpError.coded', async () => {
    const res = await request(app).get('/coded');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'Maximum attempts (3) reached for this quiz', code: 'QUIZ_MAX_ATTEMPTS', params: { max: 3 } });
  });

  it('leaves uncoded errors without code or params, and never leaks internals', async () => {
    const plain = await request(app).get('/plain');
    expect(plain.body.error).toBe('Course not found');
    expect(plain.body).not.toHaveProperty('code');
    expect(plain.body).not.toHaveProperty('params');
    const unknown = await request(app).get('/unknown');
    expect(unknown.status).toBe(500);
    expect(unknown.body.error).toBe('Could not do it');
    expect(unknown.body).not.toHaveProperty('code');
  });
});
