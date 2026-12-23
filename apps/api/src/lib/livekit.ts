import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { logger } from './logger';
import { prisma } from './prisma';

// The application side of live classes. Audio and video run on a LiveKit server; this issues the
// signed join tokens that decide who may enter which room and what they may do there, and verifies
// the signed webhooks LiveKit sends so attendance reflects who was actually in the room.
// LiveKit access tokens and webhook tokens are plain HS256 JWTs signed with the API secret.

export const liveConfigured = () => !!(config.LIVEKIT_URL && config.LIVEKIT_API_KEY && config.LIVEKIT_API_SECRET);

/** Minutes in the room before someone counts as having attended. */
export const PRESENT_AFTER_SECONDS = 300;

/** Room names carry the tenant so the media server's webhook (which has no tenant context) can be routed. */
export const roomNameFor = (tenantId: string, sessionId: string) => `lms_${tenantId}_${sessionId}`;

export function parseRoomName(name: string): { tenantId: string; sessionId: string } | null {
  const m = /^lms_([A-Za-z0-9-]{1,64})_([A-Za-z0-9-]{1,64})$/.exec(name);
  return m ? { tenantId: m[1], sessionId: m[2] } : null;
}

export interface JoinGrant {
  identity: string;
  name: string;
  room: string;
  /** Can send audio and video. Everyone can send chat messages. */
  canPublish: boolean;
  /** Can remove people and mute them (instructors and administrators). */
  roomAdmin: boolean;
  role: 'HOST' | 'ASSISTANT' | 'LEARNER';
  ttlSeconds: number;
}

/**
 * How long a join token can be used to enter. The media server checks it only on entering and renews it for people
 * in the room, so a long class needs no long token; joining again asks for a new one.
 */
export const JOIN_TOKEN_SECONDS = 5 * 60;

/** A LiveKit access token for one person and one room. */
export function issueJoinToken(g: JoinGrant, now: number = Date.now()): string {
  const iat = Math.floor(now / 1000);
  return jwt.sign(
    {
      iss: config.LIVEKIT_API_KEY,
      sub: g.identity,
      name: g.name,
      nbf: iat - 5,
      iat,
      exp: iat + g.ttlSeconds,
      metadata: JSON.stringify({ role: g.role }),
      video: {
        room: g.room,
        roomJoin: true,
        canSubscribe: true,
        canPublish: g.canPublish,
        canPublishData: true,
        ...(g.roomAdmin ? { roomAdmin: true } : {}),
      },
    },
    config.LIVEKIT_API_SECRET as string,
    { algorithm: 'HS256' }
  );
}

/**
 * Verifies a LiveKit webhook: the Authorization header is a JWT signed with our API secret whose
 * `sha256` claim is the base64 SHA-256 of the exact request body. Both must hold, so a captured
 * header cannot be reused with a different body.
 */
export function verifyWebhook(authorization: string | undefined, rawBody: string): boolean {
  if (!authorization || !config.LIVEKIT_API_KEY || !config.LIVEKIT_API_SECRET) return false;
  try {
    const claims = jwt.verify(authorization.replace(/^Bearer\s+/i, '').trim(), config.LIVEKIT_API_SECRET, {
      algorithms: ['HS256'],
      issuer: config.LIVEKIT_API_KEY,
    }) as { sha256?: string };
    const expected = crypto.createHash('sha256').update(rawBody).digest('base64');
    if (typeof claims.sha256 !== 'string') return false;
    const a = Buffer.from(claims.sha256);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// --------------------------------------------------------------------------- the media server's own API

/** What the application asks of the media server (LiveKit RoomService). */
export interface RoomClient {
  /** Closes a room and disconnects everyone in it. */
  deleteRoom(room: string): Promise<void>;
  removeParticipant(room: string, identity: string): Promise<void>;
}

const ROOM_API_TIMEOUT_MS = 5000;

async function roomService(method: string, body: object, grant: object): Promise<void> {
  const url = new URL(config.LIVEKIT_URL!);
  // The configured address is the browser's (ws/wss); the same server answers its API over http/https.
  const base = `${/^(wss|https):$/.test(url.protocol) ? 'https' : 'http'}://${url.host}${url.pathname.replace(/\/+$/, '')}`;
  const token = jwt.sign({ video: grant }, config.LIVEKIT_API_SECRET as string, {
    algorithm: 'HS256',
    issuer: config.LIVEKIT_API_KEY,
    expiresIn: 60,
  });
  const res = await fetch(`${base}/twirp/livekit.RoomService/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ROOM_API_TIMEOUT_MS),
  });
  await res.body?.cancel();
  // 404: the room is already closed, or the person has left.
  if (!res.ok && res.status !== 404) throw new Error(`LiveKit ${method} answered ${res.status}`);
}

export const httpRoomClient: RoomClient = {
  deleteRoom: (room) => roomService('DeleteRoom', { room }, { roomCreate: true }),
  removeParticipant: (room, identity) => roomService('RemoveParticipant', { room, identity }, { roomAdmin: true, room }),
};
const noRoomClient: RoomClient = { deleteRoom: async () => undefined, removeParticipant: async () => undefined };

// Tests have no media server; those about it set a client of their own.
let roomClient: RoomClient = config.NODE_ENV === 'test' ? noRoomClient : httpRoomClient;
export const setRoomClient = (c: RoomClient | null) => {
  roomClient = c ?? noRoomClient;
};

/** Closes a class's room without holding up the caller. A failure is logged; a stray join closes it again (the webhook). */
export function closeRoom(room: string): void {
  if (!liveConfigured()) return;
  void roomClient.deleteRoom(room).catch((err) => logger.warn({ err, room }, 'could not close a live class room'));
}

/** Puts one person out of a room without holding up the caller. */
export function removeFromRoom(room: string, userId: string): void {
  if (!liveConfigured()) return;
  void roomClient.removeParticipant(room, userId).catch((err) => logger.warn({ err, room }, 'could not remove a person from a live class'));
}

/** Puts a person who lost their place in a course out of its live classes. Never throws. */
export async function removeFromLiveClasses(courseId: string, userId: string): Promise<void> {
  if (!liveConfigured()) return;
  try {
    const live = await prisma.liveSession.findMany({ where: { courseId, status: 'LIVE' }, select: { roomName: true } });
    for (const s of live) removeFromRoom(s.roomName, userId);
  } catch (err) {
    logger.warn({ err, courseId }, 'could not look up the live classes to remove a person from');
  }
}

/** Seconds to add to a person's total when they leave (or the room closes). Never negative. */
export const secondsBetween = (from: Date, to: Date) => Math.max(0, Math.floor((to.getTime() - from.getTime()) / 1000));

export const isPresent = (totalSeconds: number) => totalSeconds >= PRESENT_AFTER_SECONDS;
