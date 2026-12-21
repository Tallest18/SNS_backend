import type { Role } from '../config/roles.js';

/** Who is making the request, attached by middleware/auth.ts `authenticate`. */
export type AuthContext =
  | {
      kind: 'user';
      userId: string;
      /** Role loaded from the database on every request (not trusted from the token). */
      role: Role;
      sessionId: string;
      /** Epoch seconds of the last 2FA confirmation in this token, if any. */
      stepUpAt?: number;
    }
  | {
      kind: 'contact';
      contactId: string;
      sessionId: string;
    };

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
      /** Raw device cookie value (only on routes using `ensureDevice`). */
      deviceKey?: string;
      /** SHA-256 of the device cookie. */
      deviceHash?: string;
    }
  }
}

export {};
