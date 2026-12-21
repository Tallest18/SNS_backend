import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requireTurnstile, type TurnstileVerifier } from '../../middleware/turnstile.js';
import { requireUser } from '../../middleware/auth.js';
import { requireCsrf } from '../../middleware/csrf.js';
import { ensureDevice } from '../../middleware/device.js';
import * as controller from './auth.controller.js';

export function authRoutes(deps: { turnstile: TurnstileVerifier }): Router {
  const router = Router();
  const loginLimiter = limits.login();
  const mfaLimiter = limits.mfa();

  // Device cookie on every auth route (new-device alerts, 2FA challenge binding).
  router.use(ensureDevice);

  // ── Staff ──
  router.post('/login', loginLimiter, controller.login);
  router.post('/2fa/verify', mfaLimiter, controller.verifyMfa);
  router.post('/2fa/enroll/start', mfaLimiter, controller.enrollStart);
  router.post('/2fa/enroll/confirm', mfaLimiter, controller.enrollConfirm);
  router.post('/step-up', requireUser, mfaLimiter, controller.stepUp);
  router.post('/password', requireUser, loginLimiter, controller.changePassword);
  router.post('/invite/accept', limits.invite(), controller.acceptInvite);

  // ── Attendees (OTP by WhatsApp / SMS / email) ──
  router.post('/otp/request', limits.otpRequest(), requireTurnstile(deps.turnstile), controller.otpRequest);
  router.post('/otp/verify', limits.otpVerify(), controller.otpVerify);

  // ── Sessions (cookie-authenticated → CSRF protected) ──
  router.post('/refresh', limits.refresh(), requireCsrf, controller.refresh);
  router.post('/logout', requireCsrf, controller.logout);
  router.post('/logout-all', controller.logoutAll);
  router.get('/me', controller.me);

  return router;
}
