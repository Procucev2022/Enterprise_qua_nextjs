import React from 'react';
import { render, screen } from '@testing-library/react';
import * as NextNavigation from 'next/navigation';
import { resolveWorkspaceBasePath, useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import { useApp } from '@/lib/store';
import type { UserRole, WorkspaceBasePath } from '@/lib/types';

jest.mock('next/navigation', () => ({
  usePathname: jest.fn(),
}));

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

function BasePathProbe({ overrideBasePath }: { overrideBasePath?: WorkspaceBasePath }) {
  const basePath = useWorkspaceBasePath(overrideBasePath);
  return <div data-testid="base-path">{basePath}</div>;
}

describe('useWorkspaceBasePath', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('resolveWorkspaceBasePath', () => {
    it('returns explicit override when provided', () => {
      expect(resolveWorkspaceBasePath('/category-manager/dashboard', 'category_manager', '/admin')).toBe('/admin');
      expect(resolveWorkspaceBasePath('/admin/dashboard', 'admin', '/category-manager')).toBe('/category-manager');
    });

    it('returns /admin when pathname starts with /admin', () => {
      expect(resolveWorkspaceBasePath('/admin/all-rfqs', 'category_manager')).toBe('/admin');
      expect(resolveWorkspaceBasePath('/admin', null)).toBe('/admin');
    });

    it('returns /admin when currentRole is admin', () => {
      expect(resolveWorkspaceBasePath('/some-other-route', 'admin')).toBe('/admin');
      expect(resolveWorkspaceBasePath(null, 'admin')).toBe('/admin');
    });

    it('defaults to /category-manager for category_manager or unspecified role/pathname', () => {
      expect(resolveWorkspaceBasePath('/category-manager/dashboard', 'category_manager')).toBe('/category-manager');
      expect(resolveWorkspaceBasePath('/', 'buyer' as UserRole)).toBe('/category-manager');
      expect(resolveWorkspaceBasePath(undefined, undefined)).toBe('/category-manager');
    });
  });

  describe('hook behavior', () => {
    it('returns /admin when pathname is under /admin', () => {
      (NextNavigation.usePathname as jest.Mock).mockReturnValue('/admin/dashboard');
      (useApp as jest.Mock).mockReturnValue({ currentRole: 'category_manager' });

      render(<BasePathProbe />);
      expect(screen.getByTestId('base-path')).toHaveTextContent('/admin');
    });

    it('returns /admin when currentRole is admin even on generic path', () => {
      (NextNavigation.usePathname as jest.Mock).mockReturnValue('/');
      (useApp as jest.Mock).mockReturnValue({ currentRole: 'admin' });

      render(<BasePathProbe />);
      expect(screen.getByTestId('base-path')).toHaveTextContent('/admin');
    });

    it('returns /category-manager for category_manager role and path', () => {
      (NextNavigation.usePathname as jest.Mock).mockReturnValue('/category-manager/all-rfqs');
      (useApp as jest.Mock).mockReturnValue({ currentRole: 'category_manager' });

      render(<BasePathProbe />);
      expect(screen.getByTestId('base-path')).toHaveTextContent('/category-manager');
    });

    it('respects explicit overrideBasePath prop', () => {
      (NextNavigation.usePathname as jest.Mock).mockReturnValue('/category-manager/all-rfqs');
      (useApp as jest.Mock).mockReturnValue({ currentRole: 'category_manager' });

      render(<BasePathProbe overrideBasePath="/admin" />);
      expect(screen.getByTestId('base-path')).toHaveTextContent('/admin');
    });

    it('falls back safely when usePathname returns null or useApp returns undefined', () => {
      (NextNavigation.usePathname as jest.Mock).mockReturnValue(null);
      (useApp as jest.Mock).mockReturnValue(undefined);

      render(<BasePathProbe />);
      expect(screen.getByTestId('base-path')).toHaveTextContent('/category-manager');
    });

    it('falls back safely when usePathname is missing from a partial next/navigation mock', () => {
      const originalUsePathname = NextNavigation.usePathname;
      Object.defineProperty(NextNavigation, 'usePathname', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      (useApp as jest.Mock).mockReturnValue({ currentRole: 'category_manager' });

      try {
        render(<BasePathProbe />);
        expect(screen.getByTestId('base-path')).toHaveTextContent('/category-manager');
      } finally {
        Object.defineProperty(NextNavigation, 'usePathname', {
          value: originalUsePathname,
          configurable: true,
          writable: true,
        });
      }
    });
  });
});
