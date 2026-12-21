/**
 * Express application factory. `createApp()` builds a fresh app (fresh rate-limit counters), which
 * keeps tests isolated. The HTTP server lives in index.ts; background jobs in worker.ts.
 *
 * Middleware order matters:
 *   request id + logging → security headers → CORS → origin guard (CSRF) → [raw-body webhooks]
 *   → JSON body (100kb cap) → cookies → health/docs → global rate limit → authenticate → routes
 *   → 404 → error handler
 */
import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type RequestHandler } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { config, env } from './config/env.js';
import { buildOpenApiDocument } from './docs/openapi.js';
import { logger } from './lib/logger.js';
import { limits } from './middleware/rate-limit.js';
import { cloudflareTurnstile, type TurnstileVerifier } from './middleware/turnstile.js';
import { authenticate } from './middleware/auth.js';
import { originGuard } from './middleware/csrf.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { adminAnalyticsRoutes, publicAnalyticsRoutes } from './modules/analytics/analytics.routes.js';
import { auditRoutes } from './modules/audit/audit.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import {
  adminBroadcastRoutes,
  adminTemplateRoutes,
  publicClickRoutes,
} from './modules/broadcasts/broadcasts.routes.js';
import { checkoutRoutes } from './modules/checkout/checkout.routes.js';
import {
  adminContactRoutes,
  adminDeletionRoutes,
  myPrivacyRoutes,
  publicSubscribeRoutes,
  publicUnsubscribeRoutes,
} from './modules/contacts/contacts.routes.js';
import { adminEnquiryRoutes, publicEnquiryRoutes } from './modules/enquiries/enquiries.routes.js';
import { adminEventRoutes, publicEventRoutes } from './modules/events/events.routes.js';
import {
  adminTestimonialRoutes,
  publicFeedbackRoutes,
  publicTestimonialRoutes,
} from './modules/feedback/feedback.routes.js';
import { adminGalleryRoutes, myPhotoRoutes, publicGalleryRoutes } from './modules/gallery/gallery.routes.js';
import { healthRoutes } from './modules/health/health.routes.js';
import { adminLoyaltyRoutes, myLoyaltyRoutes } from './modules/loyalty/loyalty.routes.js';
import { adminMediaRoutes } from './modules/media/media.routes.js';
import { adminOrderRoutes } from './modules/orders/orders.routes.js';
import { adminPromoRoutes } from './modules/promo/promo.routes.js';
import {
  adminReferralRoutes,
  myReferralRoutes,
  promoterRoutes,
  publicReferralRoutes,
  shareCardRoutes,
} from './modules/referrals/referrals.routes.js';
import { adminSegmentRoutes } from './modules/segments/segments.routes.js';
import { adminSeriesRoutes } from './modules/series/series.routes.js';
import { scanRoutes } from './modules/scan/scan.routes.js';
import { adminSettingsRoutes, publicSiteRoutes } from './modules/settings/settings.routes.js';
import { staffRoutes } from './modules/staff/staff.routes.js';
import { myTicketRoutes, ticketLinkRoutes, verifyRoutes } from './modules/tickets/tickets.routes.js';
import { adminTierRoutes } from './modules/tiers/tiers.routes.js';
import { adminVenueRoutes } from './modules/venues/venues.routes.js';
import { adminWaitlistRoutes, publicWaitlistRoutes } from './modules/waitlist/waitlist.routes.js';
import { webhookRoutes } from './modules/webhooks/webhooks.routes.js';

export interface AppOptions {
  /** Injected in tests; defaults to Cloudflare. */
  turnstile?: TurnstileVerifier;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

/** Swagger UI needs to load its own scripts/styles; everything else gets `default-src 'none'`. */
const docsCsp: RequestHandler = (_req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  next();
};

export function createApp(options: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  // Correct client IPs behind Cloudflare/Render (rate limits, audit logs). 0 = no proxy.
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id =
          typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      // Log method + path only: query strings can contain tokens; bodies can contain PII.
      serializers: {
        req: (req: { id: string; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          path: req.url.split('?')[0],
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      customLogLevel: (_req, res, err) =>
        err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      autoLogging: { ignore: (req) => req.url === '/health' },
    }),
  );

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'none'"],
        },
      },
      crossOriginResourcePolicy: { policy: 'same-site' },
      frameguard: { action: 'deny' },
      hsts: { maxAge: 63_072_000, includeSubDomains: true, preload: true },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        // No Origin = same-origin or server-to-server; allowed origins get CORS headers; others get none.
        callback(null, !origin || config.corsOrigins.includes(origin) ? (origin ?? false) : false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'Idempotency-Key', 'X-Request-Id'],
      exposedHeaders: ['Content-Disposition', 'X-Request-Id', 'Retry-After', 'RateLimit', 'RateLimit-Policy'],
      maxAge: 600,
    }),
  );
  app.use(originGuard);

  // Webhooks need the RAW body (Paystack's HMAC covers the exact bytes), so they come BEFORE
  // express.json(). Their own limiter and signature check replace login, CSRF and the global limit.
  app.use('/api/v1/webhooks', webhookRoutes());

  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.use(healthRoutes());
  if (config.apiDocsEnabled) {
    app.get('/api/docs.json', (_req, res) => {
      res.json(buildOpenApiDocument());
    });
    app.use('/api/docs', docsCsp, swaggerUi.serve, swaggerUi.setup(buildOpenApiDocument()));
  }

  app.use('/api', limits.global());
  app.use('/api/v1', authenticate);
  const turnstile = options.turnstile ?? cloudflareTurnstile;
  app.use('/api/v1/auth', authRoutes({ turnstile }));
  app.use('/api/v1/staff', staffRoutes());
  app.use('/api/v1/audit', auditRoutes());

  // Public site (no login)
  app.use('/api/v1/public/events', publicEventRoutes());
  app.use('/api/v1/public/site', publicSiteRoutes());
  app.use('/api/v1/public/verify', verifyRoutes());
  app.use('/api/v1/public/waitlist', publicWaitlistRoutes({ turnstile }));
  app.use('/api/v1/public/referrals', publicReferralRoutes());
  app.use('/api/v1/public/share-cards', shareCardRoutes());
  app.use('/api/v1/public/subscribe', publicSubscribeRoutes({ turnstile }));
  app.use('/api/v1/public/unsubscribe', publicUnsubscribeRoutes());
  app.use('/api/v1/public/clicks', publicClickRoutes());
  app.use('/api/v1/public/gallery', publicGalleryRoutes({ turnstile }));
  app.use('/api/v1/public/feedback', publicFeedbackRoutes());
  app.use('/api/v1/public/testimonials', publicTestimonialRoutes());
  app.use('/api/v1/public/enquiries', publicEnquiryRoutes({ turnstile }));
  app.use('/api/v1/public/analytics', publicAnalyticsRoutes());

  // Buying and holding tickets (guest checkout; ticket links carry their own key)
  app.use('/api/v1/checkout', checkoutRoutes({ turnstile }));
  app.use('/api/v1/tickets', ticketLinkRoutes());
  app.use('/api/v1/me/tickets', myTicketRoutes());
  app.use('/api/v1/me/referral', myReferralRoutes());
  app.use('/api/v1/me/privacy', myPrivacyRoutes());
  app.use('/api/v1/me/photos', myPhotoRoutes());
  app.use('/api/v1/me/loyalty', myLoyaltyRoutes());

  // Promoters: their own link and sales only
  app.use('/api/v1/promoter', promoterRoutes());

  // Door scanner (door staff for their assigned parties; Owner/Admin for any)
  app.use('/api/v1/scan', scanRoutes());

  // Admin dashboard (Owner/Admin; each route checks its permission)
  app.use('/api/v1/admin/events', adminEventRoutes());
  app.use('/api/v1/admin/series', adminSeriesRoutes());
  app.use('/api/v1/admin/venues', adminVenueRoutes());
  app.use('/api/v1/admin/media', adminMediaRoutes());
  app.use('/api/v1/admin/settings', adminSettingsRoutes());
  app.use('/api/v1/admin/orders', adminOrderRoutes());
  app.use('/api/v1/admin/promo-codes', adminPromoRoutes());
  app.use('/api/v1/admin/referrals', adminReferralRoutes());
  app.use('/api/v1/admin/waitlist', adminWaitlistRoutes());
  app.use('/api/v1/admin/contacts', adminContactRoutes());
  app.use('/api/v1/admin/deletion-requests', adminDeletionRoutes());
  app.use('/api/v1/admin/segments', adminSegmentRoutes());
  app.use('/api/v1/admin/message-templates', adminTemplateRoutes());
  app.use('/api/v1/admin/broadcasts', adminBroadcastRoutes());
  app.use('/api/v1/admin/gallery', adminGalleryRoutes());
  app.use('/api/v1/admin/testimonials', adminTestimonialRoutes());
  app.use('/api/v1/admin/enquiries', adminEnquiryRoutes());
  app.use('/api/v1/admin/loyalty', adminLoyaltyRoutes());
  app.use('/api/v1/admin/analytics', adminAnalyticsRoutes());
  app.use('/api/v1/admin', adminTierRoutes());

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
