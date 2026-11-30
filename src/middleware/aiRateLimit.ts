import type { Request } from 'express';
import rateLimit from 'express-rate-limit';

/**
 * In-memory limits for costly AI routes (free Gemini quotas).
 * No Redis — fine for single free Render instance.
 * Key by IP; when a businessId is on the request, scope that bucket further.
 */
export const aiRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many AI requests — wait a minute and try again.' },
  keyGenerator: (req: Request) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const businessId =
      (typeof req.params.businessId === 'string' && req.params.businessId) ||
      (typeof req.body?.businessId === 'string' && req.body.businessId) ||
      '';
    return businessId ? `${ip}:${businessId}` : ip;
  },
});