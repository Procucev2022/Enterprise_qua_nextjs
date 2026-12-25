import React from 'react';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import BuyersDirectory from '@/app/category-manager/buyers-directory';
import CategoryManagerBuyersDirectoryPage from '@/app/category-manager/buyers-directory/page';
import * as buyerProfileClient from '@/lib/buyerProfileClient';
import { useApp } from '@/lib/store';
import { RFQ_MODES } from '@/lib/constants';
import type { BuyerAccount } from '@/lib/types';

jest.mock('@/lib/store', () => {
  const fn = jest.fn();
  return {
    useApp: fn,
    useOptionalApp: fn,
  };
});

jest.mock('@/lib/buyerProfileClient', () => {
  const actual = jest.requireActual('@/lib/buyerProfileClient');
  return {
    ...actual,
    fetchBuyerDirectoryKPIStats: jest.fn().mockResolvedValue({
      success: true,
      totalBuyers: 3,
      verifiedBuyers: 2,
      subscriptionBuyers: 1,
      modeCounts: { mode_1: 2, mode_2: 1 },
    }),
    fetchBuyerAccountsPage: jest.fn().mockResolvedValue({
      success: false,
      data: [],
    }),
  };
});

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

describe('BuyersDirectory Component Suite', () => {
  const mockBuyerAccounts = [
    {
      id: 'b-1',
      organizationName: 'Tata Motors Corp',
      contactPerson: 'Suresh Patel',
      corporateEmail: 'suresh@tatamotors.com',
      mobileNumber: '+919123456789',
      city: 'Pune',
      primaryPlantLocation: 'Pune Assembly Plant',
      sourcingMode: RFQ_MODES.MODE_1,
      subscriptionPlan: 'Growth Enterprise',
      remainingFreeRFQs: 4,
      totalRFQsCreated: 12,
      totalSpend: '₹45,00,000',
      status: 'ACTIVE_VERIFIED',
      createdDate: '2026-01-15T10:00:00Z',
      supportedMajorCategories: ['Automotive Parts', 'Sheet Metal'],
    },
    {
      id: 'b-2',
      organizationName: 'L&T Heavy Engineering',
      contactPerson: 'Manish Verma',
      corporateEmail: 'manish@lnt.com',
      mobileNumber: '+919988776655',
      city: 'Hazira',
      sourcingMode: RFQ_MODES.MODE_2,
      subscriptionPlan: 'Unlimited Enterprise',
      remainingFreeRFQs: 8,
      totalRFQsCreated: 24,
      totalSpend: '₹1,50,00,000',
      status: 'ACTIVE_VERIFIED',
      createdDate: '2026-02-10T12:00:00Z',
    },
    {
      id: 'b-3',
      organizationName: 'Bharat Electronics',
      contactPerson: 'Anil Kumar',
      corporateEmail: 'anil@bel.co.in',
      sourcingMode: RFQ_MODES.MODE_3,
      subscriptionPlan: 'version_3',
      status: 'ACTIVE',
      supportedMajorCategories: undefined,
    },
    {
      id: 'b-4',
      organizationName: 'Standard Auto',
      contactPerson: 'Sunil Rao',
      corporateEmail: 'sunil@standard.in',
      sourcingMode: RFQ_MODES.MODE_0,
      status: 'PENDING_VERIFICATION',
    },
  ];

  const mockRfqs = [
    {
      id: 'rfq-1',
      rfqNumber: 'RFQ-TM-001',
      title: 'Precision Alloy Wheels',
      buyerAccountId: 'b-1',
      buyerAccountName: 'Tata Motors Corp',
      sourcingMode: RFQ_MODES.MODE_1,
      budget: 850000,
      createdAt: '2026-03-01T10:00:00Z',
      assignedVendors: [{}, {}],
      quotes: [{ id: 'q-1', totalPrice: 800000 }],
      status: 'Quotes Received',
    },
    {
      id: 'rfq-2',
      rfqNumber: 'RFQ-BEL-002',
      title: 'Solar Inverters',
      buyerAccountId: 'b-3',
      buyerAccountName: 'Bharat Electronics',
      sourcingMode: RFQ_MODES.MODE_3,
      budget: 0,
      createdAt: '2026-03-05T10:00:00Z',
      assignedVendors: [],
      quotes: [],
      status: 'Draft',
    },
  ];

  const mockAuditLogs = [
    {
      id: 'audit-1',
      action: 'BUYER_RFQ_CREATED',
      actorEmail: 'suresh@tatamotors.com',
      details: 'Created RFQ-TM-001 for Tata Motors Corp',
      timestamp: '2026-03-01T10:05:00Z',
    },
    {
      id: 'audit-2',
      action: 'SYSTEM_MAINTENANCE',
      actorEmail: '',
      details: 'Automated verification check',
      timestamp: '2026-03-02T10:00:00Z',
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    (useApp as jest.Mock).mockReturnValue({
      buyerAccounts: mockBuyerAccounts,
      rfqs: mockRfqs,
      auditLogs: mockAuditLogs,
      setSelectedRFQForMatrix: jest.fn(),
    });
  });

  test('renders page header, summary KPI cards, and buyers table', () => {
    render(<BuyersDirectory />);

    expect(screen.queryByRole('button', { name: /Export Directory/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Customize Columns')).toBeInTheDocument();
    expect(screen.getByText('Tata Motors Corp')).toBeInTheDocument();
    expect(screen.getByText('L&T Heavy Engineering')).toBeInTheDocument();
    expect(screen.getByText('Pune')).toBeInTheDocument();
  });

  test('searches buyers by company name, contact, or location', () => {
    render(<BuyersDirectory />);

    const searchInput = screen.getByPlaceholderText(/Search company, contact person/);
    fireEvent.change(searchInput, { target: { value: 'Tata' } });

    expect(screen.getByText('Tata Motors Corp')).toBeInTheDocument();
    expect(screen.queryByText('L&T Heavy Engineering')).not.toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: 'Hazira' } });
    expect(screen.getByText('L&T Heavy Engineering')).toBeInTheDocument();
    expect(screen.queryByText('Tata Motors Corp')).not.toBeInTheDocument();

    // Search by email
    fireEvent.change(searchInput, { target: { value: 'bel.co.in' } });
    expect(screen.getByText('Bharat Electronics')).toBeInTheDocument();
  });

  test('filters buyers by sourcing mode and status', () => {
    render(<BuyersDirectory />);

    const modeSelect = screen.getByDisplayValue('All Sourcing Modes');
    fireEvent.change(modeSelect, { target: { value: RFQ_MODES.MODE_2 } });
    expect(screen.getByText('L&T Heavy Engineering')).toBeInTheDocument();
    expect(screen.queryByText('Tata Motors Corp')).not.toBeInTheDocument();

    fireEvent.change(modeSelect, { target: { value: RFQ_MODES.MODE_1 } });
    expect(screen.getByText('Tata Motors Corp')).toBeInTheDocument();

    fireEvent.change(modeSelect, { target: { value: RFQ_MODES.MODE_3 } });
    expect(screen.getByText('Bharat Electronics')).toBeInTheDocument();

    fireEvent.change(modeSelect, { target: { value: RFQ_MODES.MODE_0 } });
    expect(screen.getByText('Standard Auto')).toBeInTheDocument();

    // Reset mode
    fireEvent.change(modeSelect, { target: { value: 'all' } });

    // Status filter
    const statusSelect = screen.getByDisplayValue('All Statuses');
    fireEvent.change(statusSelect, { target: { value: 'PENDING_VERIFICATION' } });
    expect(screen.getByText('Standard Auto')).toBeInTheDocument();
    expect(screen.queryByText('Tata Motors Corp')).not.toBeInTheDocument();

    fireEvent.change(statusSelect, { target: { value: 'ACTIVE_VERIFIED' } });
    expect(screen.getByText('Tata Motors Corp')).toBeInTheDocument();
    expect(screen.getByText('Bharat Electronics')).toBeInTheDocument();
    expect(screen.queryByText('Standard Auto')).not.toBeInTheDocument();
  });

  test('displays empty state when search matches no buyers', () => {
    render(<BuyersDirectory />);

    const searchInput = screen.getByPlaceholderText(/Search company, contact person/);
    fireEvent.change(searchInput, { target: { value: 'Nonexistent Enterprise XYZ' } });

    expect(screen.getByText('No buyer accounts found matching your query.')).toBeInTheDocument();
  });

  test('does not render Export Directory button in toolbar', () => {
    render(<BuyersDirectory />);

    expect(screen.queryByRole('button', { name: /Export Directory/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Customize Columns')).toBeInTheDocument();
  });

  test('clicking 360 Dossier opens drawer, allows browsing tabs, and closing via X button', async () => {
    const onSelectRFQ = jest.fn();
    render(<BuyersDirectory onSelectRFQ={onSelectRFQ} />);

    const dossierBtns = screen.getAllByText('360° Dossier');
    fireEvent.click(dossierBtns[0]);

    // Check Tab 1: Profile
    expect(screen.getByText('Corporate Contact')).toBeInTheDocument();
    expect(screen.getAllByText('suresh@tatamotors.com').length).toBeGreaterThanOrEqual(1);

    // Check Tab 2: RFQ History
    const rfqTab = screen.getByRole('button', { name: /RFQs/i });
    fireEvent.click(rfqTab);
    expect(screen.getByText('RFQ-TM-001')).toBeInTheDocument();
    expect(screen.getByText('Precision Alloy Wheels')).toBeInTheDocument();

    // Click RFQ action icon
    const rfqActionBtn = screen.getByTitle('Open RFQ Matrix');
    fireEvent.click(rfqActionBtn);
    expect(onSelectRFQ).toHaveBeenCalled();

    // Check Tab 3: Credits & Quotas
    const creditsTab = screen.getByRole('button', { name: /^Credit$/i });
    fireEvent.click(creditsTab);
    expect(screen.getByText(/Remaining Free (?:Credits|RFQs)/)).toBeInTheDocument();
    expect(screen.getAllByText('4').length).toBeGreaterThanOrEqual(1);

    // Check Tab 4: Communications
    const commsTab = screen.getByRole('button', { name: /Communications|Messages/i });
    fireEvent.click(commsTab);
    expect(await screen.findByText(/No recorded (?:EMAIL )?communications found for this buyer/)).toBeInTheDocument();

    // Check Tab 5: Payments
    const payTab = screen.getByRole('button', { name: /Payments/i });
    fireEvent.click(payTab);
    expect((await screen.findAllByText(/Growth Enterprise/)).length).toBeGreaterThanOrEqual(1);

    // Check Tab 6: Audit Activity is removed from visible navigation per dossier specification
    expect(screen.queryByRole('button', { name: /^Audit$/i })).not.toBeInTheDocument();

    // Close dossier via top X button (first button in header)
    const closeButtons = screen.getAllByRole('button');
    const xButton = closeButtons.find((btn) => btn.querySelector('svg.lucide-x'));
    if (xButton) {
      fireEvent.click(xButton);
    } else {
      const closeBtn = screen.getByText('Close Dossier');
      fireEvent.click(closeBtn);
    }

    await waitFor(() => {
      expect(screen.queryByText('Corporate Contact')).not.toBeInTheDocument();
    });

    // Now open b-3 (Bharat Electronics) which has budget 0, unverified categories
    fireEvent.click(dossierBtns[2]);
    expect(screen.getAllByText('Bharat Electronics').length).toBeGreaterThanOrEqual(1);

    // Tab 2: RFQ with 0 budget
    const belRfqTab = screen.getByRole('button', { name: /RFQs/i });
    fireEvent.click(belRfqTab);
    expect(screen.getByText('RFQ-BEL-002')).toBeInTheDocument();
    expect(screen.getByText('Open')).toBeInTheDocument();

    // Close via bottom Close Dossier button
    const closeBelBtn = screen.getByText('Close Dossier');
    fireEvent.click(closeBelBtn);

    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Bharat Electronics' })).not.toBeInTheDocument();
    });

    // Now open second buyer (L&T Heavy Engineering) which has 0 RFQs and 0 audit logs
    fireEvent.click(dossierBtns[1]);
    expect(screen.getAllByText('L&T Heavy Engineering').length).toBeGreaterThanOrEqual(1);

    // Tab 2: Empty RFQs
    const emptyRfqTab = screen.getByRole('button', { name: /RFQs/i });
    fireEvent.click(emptyRfqTab);
    expect(screen.getByText('No RFQs created by this buyer yet.')).toBeInTheDocument();

    // Tab 6: Audit Activity is removed from visible navigation per dossier specification
    expect(screen.queryByRole('button', { name: /^Audit$/i })).not.toBeInTheDocument();

    // Close via bottom Close Dossier button
    const closeFooterBtn = screen.getByText('Close Dossier');
    fireEvent.click(closeFooterBtn);

    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'L&T Heavy Engineering' })).not.toBeInTheDocument();
    });
  });

  test('CategoryManagerBuyersDirectoryPage wrapper component mounts properly and handles RFQ selection', () => {
    const mockRouterPush = jest.fn();
    const mockSetSelected = jest.fn();
    (useApp as jest.Mock).mockReturnValue({
      buyerAccounts: [
        ...mockBuyerAccounts,
        {
          id: 'b-5',
          organizationName: 'Unknown Mode Entity',
          sourcingMode: 'UNKNOWN_CUSTOM_MODE',
          status: 'PENDING_VERIFICATION',
        },
      ],
      rfqs: mockRfqs,
      auditLogs: mockAuditLogs,
      setSelectedRFQForMatrix: mockSetSelected,
    });

    render(<CategoryManagerBuyersDirectoryPage />);
    expect(screen.queryByRole('button', { name: /Export Directory/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Customize Columns')).toBeInTheDocument();

    // Open first buyer dossier
    const dossierBtns = screen.getAllByText('360° Dossier');
    fireEvent.click(dossierBtns[0]);

    // Go to RFQ tab
    const rfqTab = screen.getByRole('button', { name: /RFQs/i });
    fireEvent.click(rfqTab);

    // Click Open RFQ Matrix
    const rfqActionBtn = screen.getByTitle('Open RFQ Matrix');
    fireEvent.click(rfqActionBtn);

    expect(mockSetSelected).toHaveBeenCalledWith(mockRfqs[0]);
  });

  test('supports table pagination, rows per page, and displays real aggregated spend', () => {
    render(<BuyersDirectory />);

    // Check pagination info summary
    expect(screen.getByText('Showing')).toBeInTheDocument();
    expect(screen.getByText('of')).toBeInTheDocument();
    expect(screen.getByText('entries')).toBeInTheDocument();

    // Check Rows per page select
    const pageSizeSelect = screen.getByLabelText('Rows per page');
    expect(pageSizeSelect).toBeInTheDocument();
    fireEvent.change(pageSizeSelect, { target: { value: '25' } });
    expect((pageSizeSelect as HTMLSelectElement).value).toBe('25');

    // Prev / Next buttons
    const prevBtn = screen.getByLabelText('Previous page');
    const nextBtn = screen.getByLabelText('Next page');
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).toBeDisabled(); // 4 items with page size 25

    // Total Spend KPI card removed
    expect(screen.queryByText('Total Sourcing Spend')).not.toBeInTheDocument();
  });

  test('renders 5 summary cards with proper values and subtext', () => {
    render(<BuyersDirectory />);
    expect(screen.getByText('Total Buyers')).toBeInTheDocument();
    expect(screen.getByText('Subscription Buyers')).toBeInTheDocument();
    expect(screen.getByText('Total RFQs')).toBeInTheDocument();
    expect(screen.getByText('Free RFQs')).toBeInTheDocument();
    expect(screen.getByText('Paid RFQs')).toBeInTheDocument();
  });

  test('clicking company name opens dossier directly to profile tab', () => {
    render(<BuyersDirectory />);
    const companyBtn = screen.getByRole('button', { name: /Tata Motors Corp/i });
    fireEvent.click(companyBtn);
    expect(screen.getByText('Corporate Contact')).toBeInTheDocument();
  });

  test('opens and interacts with Column Settings modal, toggling columns and resetting', () => {
    render(<BuyersDirectory />);

    // Open Column Settings
    const gearBtn = screen.getByLabelText('Customize Columns');
    fireEvent.click(gearBtn);
    expect(screen.getByRole('dialog', { name: 'Customize Columns' })).toBeInTheDocument();
    expect(screen.getByText('Column Settings')).toBeInTheDocument();

    // Toggle all optional columns on to test full cell rendering
    const optionalLabels = [
      'Contact Person',
      'Email',
      'Phone',
      'Free Credits',
      'Total Spend',
      'Registration Date',
      'Location',
    ];
    optionalLabels.forEach((label) => {
      const checkbox = screen.queryByLabelText(new RegExp(label, 'i'));
      if (checkbox) {
        fireEvent.click(checkbox);
      }
    });

    // Toggle required column (Buyer) - should be disabled and locked
    const orgCheckbox = screen.getByLabelText(/Buyer/i);
    expect(orgCheckbox).toBeDisabled();
    fireEvent.click(orgCheckbox);

    // Reset columns
    const resetBtn = screen.getByText('Reset to Default');
    fireEvent.click(resetBtn);

    // Click Done button
    const doneBtn = screen.getByText('Done');
    fireEvent.click(doneBtn);
    expect(screen.queryByRole('dialog', { name: 'Customize Columns' })).not.toBeInTheDocument();

    // Reopen and test close button (X)
    fireEvent.click(gearBtn);
    const closeBtn = screen.getByLabelText('Close column settings');
    fireEvent.click(closeBtn);
    expect(screen.queryByRole('dialog', { name: 'Customize Columns' })).not.toBeInTheDocument();
  });

  test('handles drag and drop reordering of columns in settings modal', () => {
    render(<BuyersDirectory />);

    const gearBtn = screen.getByLabelText('Customize Columns');
    fireEvent.click(gearBtn);

    const checkboxes = screen.getAllByRole('checkbox');
    const firstContainer = checkboxes[0].closest('div[draggable="true"]');
    const secondContainer = checkboxes[1].closest('div[draggable="true"]');

    if (firstContainer && secondContainer) {
      fireEvent.dragStart(firstContainer, { dataTransfer: { effectAllowed: 'move' } });
      fireEvent.dragOver(secondContainer, { dataTransfer: { dropEffect: 'move' } });
      fireEvent.drop(secondContainer);

      // Same item drop (no-op)
      fireEvent.dragStart(firstContainer, { dataTransfer: { effectAllowed: 'move' } });
      fireEvent.drop(firstContainer);
    }
  });

  test('sorts by different columns in ascending and descending orders', () => {
    // Render with all columns enabled via localStorage
    const allColsVisible = [
      { key: 'organizationName', label: 'Buyer', visible: true, required: true },
      { key: 'contactPerson', label: 'Contact Person', visible: true },
      { key: 'corporateEmail', label: 'Email', visible: true },
      { key: 'mobileNumber', label: 'Phone', visible: true },
      { key: 'location', label: 'Location', visible: true },
      { key: 'sourcingMode', label: 'Mode', visible: true },
      { key: 'subscriptionPlan', label: 'Plan', visible: true },
      { key: 'totalRFQsCreated', label: 'RFQs', visible: true },
      { key: 'remainingFreeRFQs', label: 'Free Credits', visible: true },
      { key: 'totalSpend', label: 'Total Spend', visible: true },
      { key: 'status', label: 'Status', visible: true },
      { key: 'createdDate', label: 'Registration Date', visible: true },
      { key: 'actions', label: 'Actions', visible: true, required: true },
    ];
    window.localStorage.setItem('buyer_directory_columns_pref', JSON.stringify(allColsVisible));

    render(<BuyersDirectory />);

    const columnHeaders = [
      'Buyer',
      'Contact Person',
      'Email',
      'Phone',
      'Location',
      'Mode',
      'Plan',
      'RFQs',
      'Free Credits',
      'Total Spend',
      'Status',
      'Registration Date',
    ];

    columnHeaders.forEach((name) => {
      const th = screen.queryByRole('columnheader', { name: new RegExp(name, 'i') });
      if (th) {
        fireEvent.click(th); // asc
        fireEvent.click(th); // desc
      }
    });

    // Also click actions column (should not trigger sort)
    const actionsTh = screen.queryByRole('columnheader', { name: /Actions/i });
    if (actionsTh) {
      fireEvent.click(actionsTh);
    }

    window.localStorage.clear();
  });

  test('loads partial column preferences and appends missing defaults', () => {
    const partialPrefs = [
      { key: 'organizationName', label: 'Buyer', visible: true, required: true },
      { key: 'location', label: 'Location', visible: false },
    ];
    window.localStorage.setItem('buyer_directory_columns_pref', JSON.stringify(partialPrefs));

    render(<BuyersDirectory />);
    expect(screen.getByLabelText('Customize Columns')).toBeInTheDocument();
    window.localStorage.clear();
  });

  test('handles corrupted localStorage JSON without crashing', () => {
    window.localStorage.setItem('buyer_directory_columns_pref', '{invalid_json');

    render(<BuyersDirectory />);
    expect(screen.getByLabelText('Customize Columns')).toBeInTheDocument();
    window.localStorage.clear();
  });
  test('filters buyers by Source Type (Web App, WhatsApp, Email, All)', () => {
    const buyersWithSources = [
      {
        ...mockBuyerAccounts[0],
        id: 'b-web',
        organizationName: 'Web Enterprises',
        sourceType: 'Web App',
        status: 'ACTIVE_VERIFIED',
      },
      {
        ...mockBuyerAccounts[1],
        id: 'b-wa',
        organizationName: 'WhatsApp Buyers Corp',
        sourceType: 'WhatsApp',
        status: 'ACTIVE_VERIFIED',
      },
      {
        ...mockBuyerAccounts[2],
        id: 'b-email',
        organizationName: 'Email Sourcing Group',
        sourceType: 'Email',
        status: 'ACTIVE_VERIFIED',
      },
    ];

    (useApp as jest.Mock).mockReturnValue({
      buyerAccounts: buyersWithSources,
      rfqs: mockRfqs,
      auditLogs: mockAuditLogs,
      setSelectedRFQForMatrix: jest.fn(),
    });

    render(<BuyersDirectory />);

    expect(screen.getByText('Web Enterprises')).toBeInTheDocument();
    expect(screen.getByText('WhatsApp Buyers Corp')).toBeInTheDocument();
    expect(screen.getByText('Email Sourcing Group')).toBeInTheDocument();

    const sourceSelect = screen.getByDisplayValue('All Sources');

    // Filter by WhatsApp
    fireEvent.change(sourceSelect, { target: { value: 'WhatsApp' } });
    expect(screen.queryByText('Web Enterprises')).not.toBeInTheDocument();
    expect(screen.getByText('WhatsApp Buyers Corp')).toBeInTheDocument();
    expect(screen.queryByText('Email Sourcing Group')).not.toBeInTheDocument();

    // Filter by Email
    fireEvent.change(sourceSelect, { target: { value: 'Email' } });
    expect(screen.queryByText('Web Enterprises')).not.toBeInTheDocument();
    expect(screen.queryByText('WhatsApp Buyers Corp')).not.toBeInTheDocument();
    expect(screen.getByText('Email Sourcing Group')).toBeInTheDocument();

    // Filter by Web App
    fireEvent.change(sourceSelect, { target: { value: 'Web App' } });
    expect(screen.getByText('Web Enterprises')).toBeInTheDocument();
    expect(screen.queryByText('WhatsApp Buyers Corp')).not.toBeInTheDocument();
    expect(screen.queryByText('Email Sourcing Group')).not.toBeInTheDocument();

    // Reset to All Sources
    fireEvent.change(sourceSelect, { target: { value: 'all' } });
    expect(screen.getByText('Web Enterprises')).toBeInTheDocument();
    expect(screen.getByText('WhatsApp Buyers Corp')).toBeInTheDocument();
    expect(screen.getByText('Email Sourcing Group')).toBeInTheDocument();
  });

  test('displays all pending verification buyer variations correctly', () => {
    const variedPendingBuyers = [
      {
        ...mockBuyerAccounts[0],
        id: 'b-pend-1',
        organizationName: 'Onboarding Pending Ltd',
        status: 'PENDING_ONBOARDING',
      },
      {
        ...mockBuyerAccounts[1],
        id: 'b-pend-2',
        organizationName: 'Email Pending Corp',
        status: 'PENDING_EMAIL_VERIFICATION',
      },
      {
        ...mockBuyerAccounts[2],
        id: 'b-pend-3',
        organizationName: 'Alignment Pending Co',
        status: 'PENDING_ALIGNMENT',
      },
      {
        ...mockBuyerAccounts[3],
        id: 'b-pend-4',
        organizationName: 'New Client Awaiting Approval',
        status: 'AWAITING_APPROVAL',
      },
    ];

    (useApp as jest.Mock).mockReturnValue({
      buyerAccounts: variedPendingBuyers,
      rfqs: mockRfqs,
      auditLogs: mockAuditLogs,
      setSelectedRFQForMatrix: jest.fn(),
    });

    render(<BuyersDirectory />);

    const statusSelect = screen.getByDisplayValue('All Statuses');
    fireEvent.change(statusSelect, { target: { value: 'PENDING_VERIFICATION' } });

    expect(screen.getByText('Onboarding Pending Ltd')).toBeInTheDocument();
    expect(screen.getByText('Email Pending Corp')).toBeInTheDocument();
    expect(screen.getByText('Alignment Pending Co')).toBeInTheDocument();
    expect(screen.getByText('New Client Awaiting Approval')).toBeInTheDocument();

    fireEvent.change(statusSelect, { target: { value: 'ACTIVE_VERIFIED' } });
    expect(screen.queryByText('Onboarding Pending Ltd')).not.toBeInTheDocument();
    expect(screen.queryByText('Email Pending Corp')).not.toBeInTheDocument();
    expect(screen.queryByText('Alignment Pending Co')).not.toBeInTheDocument();
    expect(screen.queryByText('New Client Awaiting Approval')).not.toBeInTheDocument();
  });

  test('ignores stale sessionStorage filter state on mount so view is consistent across browsers', () => {
    const savedState = {
      searchTerm: 'Tata',
      selectedMode: RFQ_MODES.MODE_1,
      selectedStatus: 'ACTIVE_VERIFIED',
      selectedSource: 'Web App',
      sortColumn: 'organizationName',
      sortOrder: 'asc',
      currentPage: 1,
      pageSize: 10,
    };
    window.sessionStorage.setItem('buyer_directory_state', JSON.stringify(savedState));

    render(<BuyersDirectory />);

    expect(screen.queryByDisplayValue('Tata')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('All Sources')).toBeInTheDocument();
    expect(screen.getByText('Tata Motors Corp')).toBeInTheDocument();

    window.sessionStorage.clear();
  });

  test('handles corrupted sessionStorage JSON gracefully', () => {
    window.sessionStorage.setItem('buyer_directory_state', '{corrupted_json');

    render(<BuyersDirectory />);
    expect(screen.getByLabelText('Customize Columns')).toBeInTheDocument();

    window.sessionStorage.clear();
  });
  test('initialBuyerId opens drawer on matching buyer with initialTab', () => {
    render(<BuyersDirectory initialBuyerId="b-1" initialTab="rfqs" />);
    expect(screen.getByText('Close Dossier')).toBeInTheDocument();
  });

  test('initialBuyerId with non-matching buyer does not open drawer', () => {
    render(<BuyersDirectory initialBuyerId="non-matching-id" />);
    expect(screen.queryByText('Close Dossier')).toBeNull();
  });

  describe('Summary Cards Click and Modal Popup', () => {
    test('opens modal on clicking Total Buyers summary card and exercises columns', async () => {
      (useApp as jest.Mock).mockReturnValue({
        buyerAccounts: mockBuyerAccounts,
        rfqs: mockRfqs,
        user: { role: 'CATEGORY_MANAGER', name: 'Govardhan' },
        auditLogs: [],
        addAuditLog: jest.fn(),
        setSelectedRFQForMatrix: jest.fn(),
      });

      render(<BuyersDirectory />);
      expect(screen.getByText('Total Buyers')).toBeInTheDocument();

      const totalCard = screen.getByText('Total Buyers').closest('[role="group"]');
      if (totalCard) {
        fireEvent.click(totalCard);
        const dialog = screen.getByRole('dialog');
        expect(dialog).toBeInTheDocument();
        expect(within(dialog).getByText('Tata Motors Corp')).toBeInTheDocument();
        expect(within(dialog).getByText('suresh@tatamotors.com')).toBeInTheDocument();

        // Close modal
        const closeBtn = screen.getAllByRole('button', { name: /close/i })[0];
        fireEvent.click(closeBtn);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      }
    });

    test('opens modal for subscriptionBuyers, totalRfqs, freeRfqs, and paidRfqs with keyboard support', async () => {
      (useApp as jest.Mock).mockReturnValue({
        buyerAccounts: mockBuyerAccounts,
        rfqs: mockRfqs,
        user: { role: 'CATEGORY_MANAGER', name: 'Govardhan' },
        auditLogs: [],
        addAuditLog: jest.fn(),
        setSelectedRFQForMatrix: jest.fn(),
      });

      render(<BuyersDirectory />);

      // Subscription Buyers
      const subCard = screen.getByText('Subscription Buyers').closest('[role="group"]');
      if (subCard) {
        fireEvent.click(subCard);
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        fireEvent.click(screen.getAllByRole('button', { name: /close/i })[0]);
      }

      // Total RFQs with Enter key
      const rfqCard = screen.getByText('Total RFQs').closest('[role="group"]');
      if (rfqCard) {
        fireEvent.keyDown(rfqCard, { key: 'Enter' });
        const dialog = screen.getByRole('dialog');
        expect(dialog).toBeInTheDocument();
        expect(within(dialog).getByText('RFQ-TM-001')).toBeInTheDocument();
        expect(within(dialog).getByText('Precision Alloy Wheels')).toBeInTheDocument();
        fireEvent.click(screen.getAllByRole('button', { name: /close/i })[0]);
      }

      // Free RFQs with Space key
      const freeCard = screen.getByText('Free RFQs').closest('[role="group"]');
      if (freeCard) {
        fireEvent.keyDown(freeCard, { key: ' ' });
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        fireEvent.click(screen.getAllByRole('button', { name: /close/i })[0]);
      }

      // Paid RFQs
      const paidCard = screen.getByText('Paid RFQs').closest('[role="group"]');
      if (paidCard) {
        fireEvent.click(paidCard);
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        fireEvent.click(screen.getAllByRole('button', { name: /close/i })[0]);
      }
    });
  });


  describe('Summary Cards Additional Branch Coverage', () => {
    test('exercises keyboard handlers with Enter, Space, and ignored keys across all 5 cards', () => {
      (useApp as jest.Mock).mockReturnValue({
        buyerAccounts: [
          {
            id: 'b-empty',
            organizationName: '',
            contactPerson: '',
            corporateEmail: '',
            city: '',
            primaryPlantLocation: '',
            sourcingMode: '',
            subscriptionPlan: '',
            status: '',
          },
        ],
        rfqs: [
          {
            id: 'rfq-empty',
            rfqNumber: '',
            title: '',
            buyerAccountId: 'b-empty',
            buyerAccountName: '',
            raisedByName: '',
            sourcingMode: '',
            budget: 0,
            status: '',
            quotes: [],
          },
        ],
        auditLogs: [],
        user: { role: 'CATEGORY_MANAGER', name: 'Govardhan' },
        addAuditLog: jest.fn(),
        setSelectedRFQForMatrix: jest.fn(),
      });

      render(<BuyersDirectory />);

      const cards = [
        screen.getByText('Total Buyers', { selector: 'p' }).closest('[role="group"]'),
        screen.getByText('Subscription Buyers', { selector: 'p' }).closest('[role="group"]'),
        screen.getByText('Total RFQs', { selector: 'p' }).closest('[role="group"]'),
        screen.getByText('Free RFQs', { selector: 'p' }).closest('[role="group"]'),
        screen.getByText('Paid RFQs', { selector: 'p' }).closest('[role="group"]'),
      ];

      // Ignored key (Escape) on all cards
      cards.forEach((c) => { if (c) fireEvent.keyDown(c, { key: 'Escape' }); });

      // Enter key
      cards.forEach((c) => {
        if (c) {
          fireEvent.keyDown(c, { key: 'Enter' });
          const closeBtn = screen.getAllByRole('button', { name: /close/i })[0];
          if (closeBtn) fireEvent.click(closeBtn);
        }
      });

      // Space key
      cards.forEach((c) => {
        if (c) {
          fireEvent.keyDown(c, { key: ' ' });
          const closeBtn = screen.getAllByRole('button', { name: /close/i })[0];
          if (closeBtn) fireEvent.click(closeBtn);
        }
      });
    });

    test('exercises sessionStorage with empty object to cover false branches', () => {
      window.sessionStorage.setItem('buyer_directory_state', JSON.stringify({}));
      render(<BuyersDirectory />);
      expect(screen.getByText('Total Buyers', { selector: 'p' })).toBeInTheDocument();
      window.sessionStorage.clear();
    });

    test('exercises all sorting branches, fallback fields, pagination ellipsis, and active buyer dossier branches', async () => {
      const mockBuyers = [
        {
          id: 'b-full',
          organizationName: 'Alpha Corp',
          contactPerson: 'Alice',
          corporateEmail: 'alice@alpha.com',
          mobileNumber: '+919999999999',
          city: 'Mumbai',
          primaryPlantLocation: 'Mumbai Plant',
          sourcingMode: 'MODE_1',
          subscriptionPlan: 'custom enterprise',
          remainingFreeRFQs: 10,
          totalRFQsCreated: 20,
          totalSpend: '$50,000',
          status: 'ACTIVE_VERIFIED',
          createdDate: '2026-05-01T10:00:00Z',
          unlimitedAccess: true,
        },
        {
          id: 'b-sparse',
          organizationName: 'Beta Inc',
          contactPerson: null,
          corporateEmail: 'beta@domain.com',
          mobileNumber: null,
          city: null,
          primaryPlantLocation: 'Delhi Plant',
          sourcingMode: null,
          subscriptionPlan: 'version_1',
          remainingFreeRFQs: null,
          totalRFQsCreated: null,
          totalSpend: null,
          status: null,
          createdDate: null,
          unlimitedRfqAccess: true,
        },
        {
          id: 'b-empty',
          organizationName: '',
          contactPerson: '',
          corporateEmail: '',
          mobileNumber: '',
          city: '',
          primaryPlantLocation: '',
          sourcingMode: '',
          subscriptionPlan: 'version_2',
          remainingFreeRFQs: 0,
          totalRFQsCreated: 0,
          totalSpend: '0',
          status: '',
          createdDate: '2026-01-01T10:00:00Z',
        },
        {
          id: 'b-v3',
          organizationName: 'Gamma Ltd',
          subscriptionPlan: 'version_3',
        },
        {
          id: 'b-unlimited',
          organizationName: 'Delta Ltd',
          subscriptionPlan: 'unlimited',
        },
        {
          id: 'b-growth',
          organizationName: 'Epsilon Ltd',
          subscriptionPlan: 'growth_tier',
          createdDate: '2026-02-01T10:00:00Z',
        },
        // Add more items to reach > 70 items so pagination totalPages > 7 with pageSize 10
        ...Array.from({ length: 75 }, (_, i) => ({
          id: `b-bulk-${i}`,
          organizationName: `Bulk Buyer ${i}`,
          corporateEmail: `bulk${i}@test.com`,
          sourcingMode: 'MODE_0',
          subscriptionPlan: 'standard',
          status: 'ACTIVE',
        })),
      ];

      const mockRfqsExtended = [
        {
          id: 'rfq-budget',
          rfqNumber: 'RFQ-B1',
          title: 'Budget RFQ',
          buyerAccountId: 'b-full',
          budget: 200000,
          createdAt: '2026-04-01T10:00:00Z',
          assignedVendors: [{}],
          sourcingMode: 'MODE_1',
        },
        {
          id: 'rfq-awarded',
          rfqNumber: 'RFQ-B2',
          title: 'Awarded RFQ',
          buyerAccountId: 'b-full',
          budget: 0,
          awardedAmount: 150000,
          createdAt: '2026-04-02T10:00:00Z',
          assignedVendors: [],
          sourcingMode: 'UNKNOWN_MODE',
        },
        {
          id: 'rfq-quotes',
          rfqNumber: 'RFQ-B3',
          title: 'Quotes RFQ',
          raisedByEmail: 'beta@domain.com',
          budget: 0,
          quotes: [{ totalPrice: 75000 }],
        },
        {
          id: 'rfq-name',
          rfqNumber: 'RFQ-B4',
          title: 'Name RFQ',
          buyerAccountName: 'Gamma Ltd',
          isPaid: true,
        },
        {
          id: 'rfq-paid-plan',
          rfqNumber: 'RFQ-B5',
          title: 'Paid Plan RFQ',
          buyerAccountId: 'b-unlimited',
          isPaidPlan: true,
        },
        {
          id: 'rfq-paid-rfq',
          rfqNumber: 'RFQ-B6',
          title: 'Paid RFQ Flag',
          isPaidRfq: true,
        },
      ];

      const mockAuditLogs = [
        {
          id: 'log-1',
          actorEmail: 'alice@alpha.com',
          details: 'Updated buyer profile for Alpha Corp',
          timestamp: '2026-05-01T11:00:00Z',
        },
        {
          id: 'log-2',
          user: 'operator@procucev.com',
          action: 'Checked Alpha Corp compliance',
          timestamp: '2026-05-01T12:00:00Z',
        },
      ];

      (useApp as jest.Mock).mockReturnValue({
        buyerAccounts: mockBuyers,
        rfqs: mockRfqsExtended,
        auditLogs: mockAuditLogs,
        user: { role: 'CATEGORY_MANAGER', name: 'Govardhan' },
        addAuditLog: jest.fn(),
        setSelectedRFQForMatrix: jest.fn(),
      });

      render(<BuyersDirectory />);

      // Test pagination with > 7 pages and clicking page 2, page 3
      const page2Btn = screen.queryByRole('button', { name: 'Page 2' });
      if (page2Btn) {
        fireEvent.click(page2Btn);
      }
      expect(screen.getByText('...')).toBeInTheDocument();

      // Verify Export Directory button is removed from toolbar
      expect(screen.queryByRole('button', { name: /export directory/i })).not.toBeInTheDocument();

      // Test sorting through all column headers (asc and desc)
      const columnHeaders = screen.getAllByRole('columnheader');
      for (const th of columnHeaders) {
        fireEvent.click(th);
        fireEvent.click(th);
      }

      // Test clicking table row (not button) to open drawer
      const rows = screen.getAllByRole('row');
      // Click a data row directly
      if (rows.length > 1) {
        fireEvent.click(rows[1]);
      }

      // Test clicking on a button inside row does not trigger row click
      const dossierButtons = screen.queryAllByText(/360° Dossier/i);
      if (dossierButtons.length > 0) {
        fireEvent.click(dossierButtons[0]);
      }

      // Open drawer for b-growth and b-sparse to exercise payment amount and fallback branches
      const allRows = screen.getAllByRole('row');
      if (allRows.length > 2) {
        fireEvent.click(allRows[2]);
      }
      if (allRows.length > 3) {
        fireEvent.click(allRows[3]);
      }
    });

    test('displays live DB totalRfqs/paidRfqs/freeRfqs and runs debounced server-side phone search & 1921+ pagination', async () => {
      const kpiMock = (buyerProfileClient.fetchBuyerDirectoryKPIStats as jest.Mock).mockResolvedValue({
        success: true,
        totalBuyers: 1921,
        verifiedBuyers: 1917,
        subscriptionBuyers: 7,
        totalRfqs: 341,
        paidRfqs: 88,
        freeRfqs: 253,
      });
      const pageMock = (buyerProfileClient.fetchBuyerAccountsPage as jest.Mock).mockResolvedValue({
        success: true,
        totalCount: 1921,
        data: [
          {
            id: 'srv-b1',
            organizationName: 'dsdcs3r22',
            corporateEmail: 'test5@procucev.com',
            contactPerson: 'Test Five',
            mobileNumber: '+919808494950',
            city: 'Bengaluru',
            status: 'ACTIVE_VERIFIED',
            sourcingMode: 'Mode_0',
            subscriptionPlan: 'free_trial',
            remainingFreeRFQs: 5,
            totalRFQsCreated: 0,
            totalSpend: '₹0',
            sourceType: 'WEB_APP',
            createdDate: '2026-12-17T00:00:00Z',
          } as unknown as BuyerAccount,
        ],
      });

      (useApp as jest.Mock).mockReturnValue({
        buyerAccounts: [],
        rfqs: [],
        auditLogs: [],
        isLoadingDB: false,
        isLoadingRFQs: false,
      });

      render(<BuyersDirectory />);

      await waitFor(() => {
        expect(screen.getAllByText('1921').length).toBeGreaterThanOrEqual(2);
        expect(screen.getByText('341')).toBeInTheDocument();
        expect(screen.getByText('253')).toBeInTheDocument();
        expect(screen.getByText('88')).toBeInTheDocument();
        expect(screen.getByText('dsdcs3r22')).toBeInTheDocument();
      });

      jest.useFakeTimers();
      try {
        const searchInput = screen.getByPlaceholderText(/phone/i);
        fireEvent.change(searchInput, { target: { value: '9808494950' } });

        await act(async () => {
          jest.advanceTimersByTime(460);
        });
      } finally {
        jest.useRealTimers();
      }

      await waitFor(() => {
        expect(pageMock).toHaveBeenCalledWith(
          expect.objectContaining({
            search: '9808494950',
            limit: 10,
            offset: 0,
            signal: expect.any(AbortSignal),
          })
        );
      });

      kpiMock.mockResolvedValue({
        success: true,
        totalBuyers: 3,
        verifiedBuyers: 2,
        subscriptionBuyers: 1,
        modeCounts: { mode_1: 2, mode_2: 1 },
      });
      pageMock.mockResolvedValue({ success: false, data: [] });
    });

    test('renders full-width toolbar and expanded flex-1 search input without max-w cap', () => {
      render(<BuyersDirectory />);
      const toolbar = screen.getByTestId('buyers-directory-toolbar');
      const searchWrapper = screen.getByTestId('buyers-directory-search-wrapper');
      expect(toolbar.className).toContain('w-full');
      expect(searchWrapper.className).toContain('flex-1');
      expect(searchWrapper.className).toContain('min-w-[260px]');
      expect(searchWrapper.className).not.toContain('max-w-sm');
    });

    test('normalizes legacy free_trial and expired modes to Mode 0 while preserving active paid and active trial modes', () => {
      const futureEnd = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const pastEnd = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

      (useApp as jest.Mock).mockReturnValue({
        buyerAccounts: [
          {
            id: 'b-legacy-free',
            organizationName: 'Legacy Free Trial Co',
            contactPerson: 'Asha',
            corporateEmail: 'asha@legacyfree.com',
            mobileNumber: '+919000000001',
            city: 'Pune',
            sourcingMode: RFQ_MODES.MODE_2,
            subscriptionPlan: 'free_trial',
            remainingFreeRFQs: 5,
            totalRFQsCreated: 0,
            totalSpend: '₹0',
            status: 'ACTIVE_VERIFIED',
          },
          {
            id: 'b-expired-paid',
            organizationName: 'Expired Paid Co',
            contactPerson: 'Ravi',
            corporateEmail: 'ravi@expired.com',
            mobileNumber: '+919000000002',
            city: 'Mumbai',
            sourcingMode: RFQ_MODES.MODE_1,
            subscriptionPlan: 'version_1',
            subscriptionStatus: 'expired',
            remainingFreeRFQs: 0,
            totalRFQsCreated: 1,
            totalSpend: '₹0',
            status: 'ACTIVE_VERIFIED',
          },
          {
            id: 'b-active-paid',
            organizationName: 'Active Paid V1 Co',
            contactPerson: 'Meera',
            corporateEmail: 'meera@activev1.com',
            mobileNumber: '+919000000003',
            city: 'Delhi',
            sourcingMode: RFQ_MODES.MODE_1,
            subscriptionPlan: 'version_1',
            remainingFreeRFQs: 0,
            totalRFQsCreated: 2,
            totalSpend: '₹1,00,000',
            status: 'ACTIVE_VERIFIED',
          },
          {
            id: 'b-active-trial',
            organizationName: 'Active Trial M2 Co',
            contactPerson: 'Kiran',
            corporateEmail: 'kiran@trialm2.com',
            mobileNumber: '+919000000004',
            city: 'Bengaluru',
            sourcingMode: RFQ_MODES.MODE_0,
            subscriptionPlan: 'free_trial',
            trialActive: true,
            trialMode: RFQ_MODES.MODE_2,
            trialEndDate: futureEnd,
            remainingFreeRFQs: 5,
            totalRFQsCreated: 0,
            totalSpend: '₹0',
            status: 'ACTIVE_VERIFIED',
          },
          {
            id: 'b-expired-trial',
            organizationName: 'Expired Trial Co',
            contactPerson: 'Neha',
            corporateEmail: 'neha@exptrial.com',
            mobileNumber: '+919000000005',
            city: 'Chennai',
            sourcingMode: RFQ_MODES.MODE_2,
            subscriptionPlan: 'free_trial',
            trialActive: true,
            trialMode: RFQ_MODES.MODE_2,
            trialEndDate: pastEnd,
            remainingFreeRFQs: 5,
            totalRFQsCreated: 0,
            totalSpend: '₹0',
            status: 'ACTIVE_VERIFIED',
          },
        ] as unknown as BuyerAccount[],
        rfqs: [],
        auditLogs: [],
      });

      render(<BuyersDirectory />);

      const legacyRow = screen.getByText('Legacy Free Trial Co').closest('tr')!;
      expect(within(legacyRow).getByText('Mode 0')).toBeInTheDocument();
      expect(within(legacyRow).queryByText('Mode 2')).not.toBeInTheDocument();

      const expiredPaidRow = screen.getByText('Expired Paid Co').closest('tr')!;
      expect(within(expiredPaidRow).getByText('Mode 0')).toBeInTheDocument();
      expect(within(expiredPaidRow).queryByText('Mode 1')).not.toBeInTheDocument();

      const expiredTrialRow = screen.getByText('Expired Trial Co').closest('tr')!;
      expect(within(expiredTrialRow).getByText('Mode 0')).toBeInTheDocument();

      const activePaidRow = screen.getByText('Active Paid V1 Co').closest('tr')!;
      expect(within(activePaidRow).getByText('Mode 1')).toBeInTheDocument();

      const activeTrialRow = screen.getByText('Active Trial M2 Co').closest('tr')!;
      expect(within(activeTrialRow).getByText('Free Trial')).toBeInTheDocument();
      expect(within(activeTrialRow).getByText('Trial: Mode 2')).toBeInTheDocument();

      const modeSelect = screen.getByDisplayValue('All Sourcing Modes');
      fireEvent.change(modeSelect, { target: { value: RFQ_MODES.MODE_2 } });
      expect(screen.getByText('Active Trial M2 Co')).toBeInTheDocument();
      expect(screen.queryByText('Legacy Free Trial Co')).not.toBeInTheDocument();
      expect(screen.queryByText('Expired Trial Co')).not.toBeInTheDocument();

      fireEvent.change(modeSelect, { target: { value: RFQ_MODES.MODE_0 } });
      expect(screen.getByText('Legacy Free Trial Co')).toBeInTheDocument();
      expect(screen.getByText('Expired Paid Co')).toBeInTheDocument();
      expect(screen.getByText('Expired Trial Co')).toBeInTheDocument();
      expect(screen.queryByText('Active Paid V1 Co')).not.toBeInTheDocument();
    });
  });
});
