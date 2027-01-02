import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import RoleNavigation from '@/app/components/RoleNavigation';
import * as storeModule from '@/lib/store';
import { ROLE_SIDEBAR_NAV, SIDEBAR_LAYOUT } from '@/lib/constants';
import { EVALUATION_REVIEW_UPDATED_EVENT } from '@/lib/evaluationRubric';
import { fetchPendingEvaluationReviewCount } from '@/lib/vendorEvaluation360Client';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { UserRole } from '@/lib/types';

jest.mock('@/lib/store');
jest.mock('@/lib/vendorEvaluation360Client', () => ({
  fetchPendingEvaluationReviewCount: jest.fn().mockResolvedValue(0),
}));

// The rail derives its active module from the URL, so the pathname hook is the
// value under test rather than an activeScreen prop.
let mockPathname = '/buyer/dashboard';
jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));

const NAV = UI_STRINGS.navigation;

describe('RoleNavigation Sidebar Dashboard', () => {
  const mockOnLogout = jest.fn();

  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: true,
      currentRole: 'buyer',
      activeBuyerAccount: null,
      vendorSubscription: 'premium',
      ...overrides,
    });
  };

  beforeEach(() => {
    mockPathname = '/buyer/dashboard';
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('renders null when the session is not authenticated', () => {
    mockStore({ isLoggedIn: false });

    const { container } = render(<RoleNavigation onLogout={mockOnLogout} />);

    expect(container.firstChild).toBeNull();
  });

  it('renders a flush full-height rail with grouped modules and no workspace header card', () => {
    mockStore();

    render(<RoleNavigation onLogout={mockOnLogout} />);

    const rail = screen.getByRole('complementary', { name: NAV.navLandmarkLabel });
    expect(rail.className).toContain('fixed');
    expect(rail.className).toContain('top-16');
    expect(rail.className).toContain('bottom-0');
    expect(rail.className).toContain('z-30');
    expect(rail.className).not.toContain('lg:sticky');
    expect(rail.className).not.toContain('z-50');
    expect(rail.className).toContain(SIDEBAR_LAYOUT.STICKY_OFFSET_CLASS);
    expect(rail.className).toContain(SIDEBAR_LAYOUT.HEIGHT_CLASS);
    expect(rail.className).toContain(SIDEBAR_LAYOUT.WIDTH_CLASS);
    expect(rail.className).toContain('overflow-hidden');
    expect(rail.querySelector('nav')?.className).toContain('overflow-y-auto');
    // Flush edges: no rounded card shell or outer gutters
    expect(rail.className).not.toContain('rounded');
    expect(rail.className).not.toContain('lg:top-[88px]');

    // Section headers are interactive toggle buttons, expanded by default
    const sourcingSection = screen.getByRole('button', { name: /Toggle RFQ Management section/i });
    expect(sourcingSection).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(NAV.groups.buyerSourcing)).toBeInTheDocument();
    expect(screen.getByText(NAV.groups.buyerEvaluation)).toBeInTheDocument();
    expect(screen.getByText(NAV.groups.buyerAccount)).toBeInTheDocument();

    // 8 Modules counter is removed from the bottom left rail footer
    expect(
      screen.queryByText(formatString(NAV.modulesCountTemplate, { count: ROLE_SIDEBAR_NAV.buyer.length }))
    ).not.toBeInTheDocument();

    // Standalone Dashboard sits above RFQ Management and stays visible when sections collapse,
    // while toggling RFQ Management collapses Create RFQ(AI) and RFQ Summary.
    const dashboardLink = screen.getByRole('link', { name: /Screen 1\.1/ });
    expect(dashboardLink).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Screen 1\.2/ })).toBeInTheDocument();
    fireEvent.click(sourcingSection);
    expect(sourcingSection).toHaveAttribute('aria-expanded', 'false');
    expect(dashboardLink).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Screen 1\.2/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Screen 1\.3/ })).not.toBeInTheDocument();

    // Toggling again expands it back
    fireEvent.click(sourcingSection);
    expect(sourcingSection).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('link', { name: /Screen 1\.2/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Screen 1\.3/ })).toBeInTheDocument();

    // Active module is derived from the pathname and flagged for assistive tech
    expect(screen.getByRole('link', { name: /Screen 1\.1/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /Screen 1\.2/ })).not.toHaveAttribute('aria-current');
  });

  it('falls back to the buyer module rail when no role is resolved', () => {
    mockStore({ currentRole: undefined });

    render(<RoleNavigation />);

    expect(screen.getByRole('link', { name: /Screen 1\.1/ })).toBeInTheDocument();
    // Sign Out is omitted when no logout handler is supplied
    expect(screen.queryByRole('button', { name: NAV.signOut })).not.toBeInTheDocument();
  });

  it.each<[UserRole]>([['buyer'], ['category_manager'], ['vendor'], ['admin']])(
    'links every %s module to its own route and marks the current one active',
    (role) => {
      const items = ROLE_SIDEBAR_NAV[role];

      // Cover the active visual state for each module of the role
      items.forEach((item) => {
        mockPathname = item.route;
        mockStore({ currentRole: role });
        const { unmount } = render(<RoleNavigation onLogout={mockOnLogout} />);
        const accessibleName = role === 'vendor' || !item.screenTag ? item.label : `${item.screenTag}: ${item.label}`;
        expect(screen.getByRole('link', { name: accessibleName })).toHaveAttribute(
          'aria-current',
          'page'
        );
        unmount();
      });

      // With an unrelated pathname nothing is active, and every module still
      // renders with a correct href.
      mockPathname = '/unmatched-route';
      mockStore({ currentRole: role });
      render(<RoleNavigation onLogout={mockOnLogout} />);

      items.forEach((item) => {
        const accessibleName = role === 'vendor' || !item.screenTag ? item.label : `${item.screenTag}: ${item.label}`;
        const link = screen.getByRole('link', { name: accessibleName });
        expect(link).toHaveAttribute('href', item.route);
        expect(link).not.toHaveAttribute('aria-current');
        expect(screen.getByText(item.label)).toBeInTheDocument();
        expect(link).toHaveAttribute('title', item.description);
      });
    }
  );

  it('opens the mobile drawer and closes it via the overlay, close button and navigation', () => {
    mockStore();

    const { rerender } = render(<RoleNavigation onLogout={mockOnLogout} />);

    const openBtn = screen.getByRole('button', { name: NAV.openMenu });
    expect(openBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: NAV.dismissOverlay })).not.toBeInTheDocument();

    // Open -> dismiss via backdrop overlay
    fireEvent.click(openBtn);
    expect(screen.getByRole('button', { name: NAV.openMenu })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: NAV.dismissOverlay }));
    expect(screen.queryByRole('button', { name: NAV.dismissOverlay })).not.toBeInTheDocument();

    // Open -> dismiss via explicit close control
    fireEvent.click(screen.getByRole('button', { name: NAV.openMenu }));
    fireEvent.click(screen.getByRole('button', { name: NAV.closeMenu }));
    expect(screen.getByRole('button', { name: NAV.openMenu })).toHaveAttribute('aria-expanded', 'false');

    // Open -> clicking a link keeps navigation uninterrupted and drawer closes when pathname changes
    fireEvent.click(screen.getByRole('button', { name: NAV.openMenu }));
    fireEvent.click(screen.getByRole('link', { name: /Screen 1\.4/ }));
    expect(screen.getByRole('button', { name: NAV.openMenu })).toHaveAttribute('aria-expanded', 'true');
    mockPathname = '/buyer/rfq-inbox';
    rerender(<RoleNavigation onLogout={mockOnLogout} />);
    expect(screen.getByRole('button', { name: NAV.openMenu })).toHaveAttribute('aria-expanded', 'false');
  });

  it('invokes the logout handler from the rail footer', () => {
    mockPathname = '/admin/infra-control';
    mockStore({ currentRole: 'admin' });

    render(<RoleNavigation onLogout={mockOnLogout} />);

    fireEvent.click(screen.getByRole('button', { name: NAV.signOut }));
    expect(mockOnLogout).toHaveBeenCalledTimes(1);

    // The other admin module points at its own route
    expect(screen.getByRole('link', { name: /Screen 4\.2/ })).toHaveAttribute(
      'href',
      '/admin/audit-log'
    );
  });

  it('excludes Buyers Directory and Sellers Directory from Category Governance navigation since they exist in Action Center', () => {
    mockStore({ currentRole: 'category_manager' });
    render(<RoleNavigation onLogout={mockOnLogout} />);

    // Verify Category Governance section exists
    const catGovernanceSection = screen.getByRole('button', {
      name: new RegExp(`Toggle ${NAV.groups.categoryGovernance} section`, 'i'),
    });
    expect(catGovernanceSection).toBeInTheDocument();

    // Verify Category Governance retained items are present
    expect(screen.getByText(NAV.items.categoryTrends.label)).toBeInTheDocument();
    expect(screen.getByText(NAV.items.allRfqsConsole.label)).toBeInTheDocument();
    expect(screen.getByText(NAV.items.enterpriseInquiries.label)).toBeInTheDocument();
    expect(screen.getByText(NAV.items.dailyReports.label)).toBeInTheDocument();

    // Ensure Buyers Directory & Sellers Directory are not present under Category Governance navigation
    expect(screen.queryByRole('link', { name: new RegExp(NAV.items.buyersDirectory.label, 'i') })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: new RegExp(NAV.items.sellersDirectory.label, 'i') })).not.toBeInTheDocument();
  });

  it.each<[UserRole, string[]]>([
    [
      'category_manager',
      ['/category-manager/buyer-console', '/category-manager/vendor-console', '/category-manager/vendor-evaluation-summary'],
    ],
    [
      'admin',
      ['/admin/buyer-console', '/admin/vendor-console', '/admin/vendor-evaluation-summary'],
    ],
  ])(
    'renders BUYER & VENDOR CONSOLES in exact order (Buyer RFQ Console, Vendor Console, Evaluations) for %s',
    (role, expectedRoutes) => {
      mockStore({ currentRole: role });
      render(<RoleNavigation onLogout={mockOnLogout} />);

      const sectionBtn = screen.getByRole('button', {
        name: /Toggle Buyer & Vendor Consoles section/i,
      });
      const sectionContainer = sectionBtn.parentElement as HTMLElement;
      const links = Array.from(sectionContainer.querySelectorAll('a'));

      expect(links.map((a) => a.textContent?.trim())).toEqual([
        'Buyer RFQ Console',
        'Vendor Console',
        'Evaluations',
      ]);
      expect(links.map((a) => a.getAttribute('href'))).toEqual(expectedRoutes);

      // Other sidebar labels remain untouched
      expect(screen.getByText('Dashboard')).toBeInTheDocument();
      expect(screen.getByText('WhatsApp Analytics')).toBeInTheDocument();
      expect(screen.getByText('Action Center')).toBeInTheDocument();
      expect(screen.getByText('Spend Analytics')).toBeInTheDocument();
      expect(screen.getByText('Categories & Trends')).toBeInTheDocument();
      expect(screen.getByText('All RFQs')).toBeInTheDocument();
      expect(screen.getByText('Enterprise Inquiries')).toBeInTheDocument();
      expect(screen.getByText('Daily Reports')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: NAV.signOut })).toBeInTheDocument();
    }
  );

  it('renders Buyer Portal sections, labels, order, and routes accurately', () => {
    mockStore({ currentRole: 'buyer' });
    render(<RoleNavigation onLogout={mockOnLogout} />);

    // Standalone Dashboard appears above RFQ MANAGEMENT
    const dashboardLink = screen.getByRole('link', { name: /Screen 1\.1: Dashboard/ });
    const rfqSectionBtn = screen.getByRole('button', { name: /Toggle RFQ Management section/i });
    expect(dashboardLink.getAttribute('href')).toBe('/buyer/dashboard');
    expect(
      Boolean(dashboardLink.compareDocumentPosition(rfqSectionBtn) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);

    const rfqLinks = Array.from((rfqSectionBtn.parentElement as HTMLElement).querySelectorAll('a'));
    expect(rfqLinks.map((a) => a.textContent?.trim())).toEqual([
      'Create RFQ(AI)',
      'RFQ Summary',
    ]);
    expect(rfqLinks.map((a) => a.getAttribute('href'))).toEqual([
      '/buyer/ingestion-wizard',
      '/buyer/rfq-summary',
    ]);

    const vendorSectionBtn = screen.getByRole('button', { name: /Toggle Vendor Management section/i });
    const vendorLinks = Array.from((vendorSectionBtn.parentElement as HTMLElement).querySelectorAll('a'));
    expect(vendorLinks.map((a) => a.textContent?.trim())).toEqual([
      'Vendor Directory',
      'Evaluation Summary',
    ]);
    expect(vendorLinks.map((a) => a.getAttribute('href'))).toEqual([
      '/buyer/vendor-summary',
      '/buyer/vendor-evaluation-summary',
    ]);

    const accountSectionBtn = screen.getByRole('button', { name: /Toggle Account & Data section/i });
    const accountLinks = Array.from((accountSectionBtn.parentElement as HTMLElement).querySelectorAll('a'));
    expect(accountLinks.map((a) => a.textContent?.trim())).toEqual([
      'Sourcing Subscriptions',
      'Buyer Profile',
      'Billing History',
    ]);
    expect(accountLinks.map((a) => a.getAttribute('href'))).toEqual([
      '/buyer/subscription-center',
      '/buyer/profile',
      '/buyer/billing-history',
    ]);
  });

  it('renders numeric Evaluations badge (1, 2, 99+) strictly for CM and Admin, refreshes on event, and hides when 0 or for Buyer/Vendor', async () => {
    const mockedFetch = fetchPendingEvaluationReviewCount as jest.MockedFunction<typeof fetchPendingEvaluationReviewCount>;
    mockedFetch.mockResolvedValueOnce(2);
    mockStore({ currentRole: 'category_manager' });
    const { rerender } = render(<RoleNavigation onLogout={mockOnLogout} />);
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-eval-review-badge')).toHaveTextContent('2');
    });

    // Review event updates count to 1
    mockedFetch.mockResolvedValueOnce(1);
    fireEvent(window, new CustomEvent(EVALUATION_REVIEW_UPDATED_EVENT));
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-eval-review-badge')).toHaveTextContent('1');
    });

    // >99 formats as 99+
    mockedFetch.mockResolvedValueOnce(125);
    fireEvent(window, new CustomEvent(EVALUATION_REVIEW_UPDATED_EVENT));
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-eval-review-badge')).toHaveTextContent('99+');
    });

    // 0 hides badge cleanly
    mockedFetch.mockResolvedValueOnce(0);
    fireEvent(window, new CustomEvent(EVALUATION_REVIEW_UPDATED_EVENT));
    await waitFor(() => {
      expect(screen.queryByTestId('sidebar-eval-review-badge')).not.toBeInTheDocument();
    });

    // Admin also gets the badge on mount
    mockedFetch.mockResolvedValueOnce(3);
    mockStore({ currentRole: 'admin' });
    const adminView = render(<RoleNavigation onLogout={mockOnLogout} />);
    await waitFor(() => {
      expect(adminView.getByTestId('sidebar-eval-review-badge')).toHaveTextContent('3');
    });
    adminView.unmount();

    // Buyer and Vendor never fetch or render the review badge
    mockedFetch.mockClear();
    mockStore({ currentRole: 'buyer' });
    rerender(<RoleNavigation onLogout={mockOnLogout} />);
    expect(screen.queryByTestId('sidebar-eval-review-badge')).not.toBeInTheDocument();
    expect(mockedFetch).not.toHaveBeenCalled();

    mockStore({ currentRole: 'vendor' });
    rerender(<RoleNavigation onLogout={mockOnLogout} />);
    expect(screen.queryByTestId('sidebar-eval-review-badge')).not.toBeInTheDocument();
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('hides both the Evaluations badge pill and active dot when count is 0, clears immediately on seen event, persists across remount, and isolates users', async () => {
    const mockedFetch = fetchPendingEvaluationReviewCount as jest.MockedFunction<typeof fetchPendingEvaluationReviewCount>;
    mockPathname = '/category-manager/vendor-evaluation-summary';
    mockStore({
      currentRole: 'category_manager',
      currentUserSession: { id: 'cm-a', email: 'cm-a@procucev.com', name: 'CM A', role: 'category_manager' },
    });

    mockedFetch.mockResolvedValueOnce(15);
    const { unmount, rerender } = render(<RoleNavigation onLogout={mockOnLogout} />);
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-eval-review-badge')).toHaveTextContent('15');
    });
    const evalLinkActive = screen.getByRole('link', { name: /Evaluations/i });
    expect(evalLinkActive.querySelector('span[aria-hidden="true"]')).toBeInTheDocument();

    // Opening/loading Evaluations dispatches detail.pendingReviewCount = 0 -> hides pill AND dot immediately
    fireEvent(window, new CustomEvent(EVALUATION_REVIEW_UPDATED_EVENT, { detail: { pendingReviewCount: 0 } }));
    await waitFor(() => {
      expect(screen.queryByTestId('sidebar-eval-review-badge')).not.toBeInTheDocument();
      expect(evalLinkActive.querySelector('span[aria-hidden="true"]')).not.toBeInTheDocument();
    });

    // Switching to another CM/Admin user triggers a fresh scoped count fetch without sharing cleared state
    mockedFetch.mockResolvedValueOnce(3);
    mockStore({
      currentRole: 'category_manager',
      currentUserSession: { id: 'cm-b', email: 'cm-b@procucev.com', name: 'CM B', role: 'category_manager' },
    });
    rerender(<RoleNavigation onLogout={mockOnLogout} />);
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-eval-review-badge')).toHaveTextContent('3');
    });

    // Reload/remount after seen cursor is persisted on server stays cleared (neither pill nor dot rendered)
    unmount();
    mockedFetch.mockResolvedValueOnce(0);
    mockStore({
      currentRole: 'category_manager',
      currentUserSession: { id: 'cm-a', email: 'cm-a@procucev.com', name: 'CM A', role: 'category_manager' },
    });
    const reloaded = render(<RoleNavigation onLogout={mockOnLogout} />);
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalled();
    });
    expect(screen.queryByTestId('sidebar-eval-review-badge')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Evaluations/i }).querySelector('span[aria-hidden="true"]')).not.toBeInTheDocument();

    // Other active sidebar routes keep their active dot indicator unchanged
    reloaded.unmount();
    mockPathname = '/category-manager/buyer-console';
    mockStore({
      currentRole: 'category_manager',
      currentUserSession: { id: 'cm-a', email: 'cm-a@procucev.com', name: 'CM A', role: 'category_manager' },
    });
    render(<RoleNavigation onLogout={mockOnLogout} />);
    expect(screen.getByRole('link', { name: /Buyer RFQ Console/i }).querySelector('span[aria-hidden="true"]')).toBeInTheDocument();
  });
});
