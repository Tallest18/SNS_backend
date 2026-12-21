/**
 * Roles and permissions (RBAC). The API enforces these in middleware; the web app only uses them
 * to decide what to show. Hiding a button is never the security boundary.
 */

export const ROLES = ['OWNER', 'ADMIN', 'DOOR_STAFF', 'PROMOTER'] as const;
export type Role = (typeof ROLES)[number];

/** Roles that must use TOTP two-factor authentication. */
export const ROLES_REQUIRING_2FA: readonly Role[] = ['OWNER', 'ADMIN'];

/** Roles an Owner can assign through the API. OWNER itself can't be granted via the API. */
export const ASSIGNABLE_ROLES = ['ADMIN', 'DOOR_STAFF', 'PROMOTER'] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

export const PERMISSIONS = [
  'events:read',
  'events:write',
  'sales:pause',
  'orders:read',
  'orders:refund',
  'orders:comp',
  'orders:resend',
  'payments:override',
  'promo:manage',
  'referrals:manage',
  'audience:read',
  'audience:write',
  'audience:export',
  'broadcasts:send',
  'gallery:manage',
  'loyalty:manage',
  'enquiries:manage',
  'analytics:read',
  'settings:write',
  'settings:billing',
  'staff:manage',
  'audit:read',
  'checkin:scan',
  'promoter:self',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** Admin: everything except billing settings, managing staff, and manual payment overrides. */
const OWNER_ONLY: readonly Permission[] = ['settings:billing', 'staff:manage', 'payments:override'];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  OWNER: PERMISSIONS,
  ADMIN: PERMISSIONS.filter((p) => !OWNER_ONLY.includes(p) && p !== 'promoter:self'),
  DOOR_STAFF: ['checkin:scan'],
  PROMOTER: ['promoter:self'],
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function roleRequires2fa(role: Role): boolean {
  return ROLES_REQUIRING_2FA.includes(role);
}
