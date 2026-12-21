import { describe, expect, it } from 'vitest';
import { PERMISSIONS, ROLE_PERMISSIONS, hasPermission, roleRequires2fa } from './roles.js';

describe('RBAC permission map', () => {
  it('Owner can do everything', () => {
    for (const p of PERMISSIONS) expect(hasPermission('OWNER', p)).toBe(true);
  });

  it('Admin can do everything except billing, staff management and payment overrides', () => {
    expect(hasPermission('ADMIN', 'events:write')).toBe(true);
    expect(hasPermission('ADMIN', 'broadcasts:send')).toBe(true);
    expect(hasPermission('ADMIN', 'audit:read')).toBe(true);
    expect(hasPermission('ADMIN', 'staff:manage')).toBe(false);
    expect(hasPermission('ADMIN', 'settings:billing')).toBe(false);
    expect(hasPermission('ADMIN', 'payments:override')).toBe(false);
  });

  it('Door staff can only scan', () => {
    expect(ROLE_PERMISSIONS.DOOR_STAFF).toEqual(['checkin:scan']);
  });

  it('Promoters only see their own stats', () => {
    expect(ROLE_PERMISSIONS.PROMOTER).toEqual(['promoter:self']);
  });

  it('2FA is required for Owner and Admin only', () => {
    expect(roleRequires2fa('OWNER')).toBe(true);
    expect(roleRequires2fa('ADMIN')).toBe(true);
    expect(roleRequires2fa('DOOR_STAFF')).toBe(false);
    expect(roleRequires2fa('PROMOTER')).toBe(false);
  });
});
