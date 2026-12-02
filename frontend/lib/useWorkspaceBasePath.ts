'use client';

import * as NextNavigation from 'next/navigation';
import { useApp } from '@/lib/store';
import type { UserRole, WorkspaceBasePath } from '@/lib/types';

const FALLBACK_PATHNAME = (): string => '';

/**
 * Pure helper resolving the active internal oversight workspace prefix
 * (`/admin` vs `/category-manager`) from an explicit override, pathname, or role.
 */
export function resolveWorkspaceBasePath(
  pathname?: string | null,
  currentRole?: UserRole | null,
  overrideBasePath?: WorkspaceBasePath
): WorkspaceBasePath {
  if (overrideBasePath) {
    return overrideBasePath;
  }
  if (typeof pathname === 'string' && pathname.startsWith('/admin')) {
    return '/admin';
  }
  if (currentRole === 'admin') {
    return '/admin';
  }
  return '/category-manager';
}

/**
 * Hook returning `'/admin'` when inside the Admin workspace (by pathname or role)
 * and `'/category-manager'` otherwise. Safe even when unit tests partially mock
 * `next/navigation` without `usePathname`.
 */
export function useWorkspaceBasePath(overrideBasePath?: WorkspaceBasePath): WorkspaceBasePath {
  const readPathname =
    typeof NextNavigation.usePathname === 'function' ? NextNavigation.usePathname : FALLBACK_PATHNAME;
  const pathname = readPathname() || '';
  const appContext = useApp();
  return resolveWorkspaceBasePath(pathname, appContext?.currentRole ?? null, overrideBasePath);
}
