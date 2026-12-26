import React, { useEffect } from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import InfraControl from '@/app/admin/infra-control';
import {
  createAdminAccount as createAdminAccountClient,
  convertAdminAccountRole as convertAdminAccountRoleClient,
  deleteAdminAccount as deleteAdminAccountClient,
  fetchAdminAccounts as fetchAdminAccountsClient,
} from '@/lib/adminAccountsClient';
import ExcelCellPopover from '@/app/components/ExcelCellPopover';
import { AppProvider, useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { ADMIN_INFRA_COLUMNS_STORAGE_KEY } from '@/lib/constants';
import { formatString, UI_STRINGS } from '@/lib/uiStrings';
import type { AdminAccountRecord, AdminAccountsCounts } from '@/lib/types';

global.fetch = jest.fn();

const STRINGS = UI_STRINGS.infraControl;

const BASE_ACCOUNTS: AdminAccountRecord[] = [
  {
    id: 'acc-b1',
    companyName: 'Apex Extremely Long Enterprise Manufacturing And Heavy Engineering Corporation Pvt Ltd',
    name: 'Rohan Sharma',
    email: 'rohan.procurement.operations@apexengineering.example.com',
    phone: '+919876543210',
    password: 'ApexLongPassword#2026!SuperSecretEnterpriseValue',
    address: 'Plot 42, Chakan MIDC Phase II, Pune, Maharashtra 410501',
    registerDate: '2026-10-10T09:00:00.000Z',
    role: 'buyer',
    status: 'Active',
    organizationId: 'org-b1',
  },
  {
    id: 'acc-b2',
    companyName: 'Delta Infra Projects',
    name: 'Meera Nair',
    email: 'meera@deltainfra.com',
    phone: '+919876543211',
    password: 'DeltaPass@1',
    address: 'Kochi, Kerala',
    registerDate: '2026-10-12T09:00:00.000Z',
    role: 'buyer',
    status: 'Active',
    organizationId: 'org-b2',
  },
  {
    id: 'acc-v1',
    companyName: 'Bharat Pumps Limited',
    name: 'Anil Kulkarni',
    email: 'sales@bharatpumps.com',
    phone: '+919876543212',
    password: 'BharatPass@2',
    address: 'Rajkot, Gujarat',
    registerDate: '2026-10-11T09:00:00.000Z',
    role: 'vendor',
    status: 'Active',
    organizationId: 'org-v1',
  },
  {
    id: 'acc-v2',
    companyName: 'Zigma Valves India',
    name: 'Priya Singh',
    email: 'quotes@zigmavalves.com',
    phone: '+919876543213',
    password: '',
    address: 'Chennai, Tamil Nadu',
    registerDate: '2026-10-13T09:00:00.000Z',
    role: 'vendor',
    status: 'Inactive',
    organizationId: 'org-v2',
  },
];

const INITIAL_COUNTS: AdminAccountsCounts = {
  allAccountsCount: 4,
  buyersCount: 2,
  vendorsCount: 2,
  rfqsCount: 14,
};

function StoreStateProbe({
  onStoreSnapshot,
  onReady,
}: {
  onStoreSnapshot?: (snap: {
    buyerAccountsLen: number;
    vendorsLen: number;
    rfqsLen: number;
    buyerEmails: string[];
    vendorEmails: string[];
  }) => void;
  onReady?: (ctx: ReturnType<typeof useApp>) => void;
}) {
  const ctx = useApp();
  useEffect(() => {
    onReady?.(ctx);
  }, [ctx, onReady]);

  useEffect(() => {
    onStoreSnapshot?.({
      buyerAccountsLen: ctx.buyerAccounts.length,
      vendorsLen: ctx.buyerVendors.length,
      rfqsLen: ctx.rfqs.length,
      buyerEmails: ctx.buyerAccounts.map((b) => b.corporateEmail.toLowerCase()),
      vendorEmails: ctx.buyerVendors.map((v) => String(v.email || '').toLowerCase()),
    });
  }, [ctx.buyerAccounts, ctx.buyerVendors, ctx.rfqs, onStoreSnapshot]);

  return null;
}

function makeMockFetch(initialAccounts = [...BASE_ACCOUNTS], initialCounts = { ...INITIAL_COUNTS }) {
  let accountsState = [...initialAccounts];
  let countsState = { ...initialCounts };

  return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();

    if (url.includes('/api/db/status')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          isConfigured: true,
          isConnected: true,
          provider: 'cloudflare-d1-http',
          providerLabel: 'Cloudflare D1',
          database: 'enterprise-qua-d1',
          latencyMs: 14,
        }),
      };
    }

    if (url.includes('/api/rfqs')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: [{ id: 'rfq-1', rfqNumber: 'RFQ-1001', itemName: 'Valves', extractedEntities: [] }],
        }),
      };
    }

    if (url.includes('/api/admin/accounts/') && url.endsWith('/convert-role') && method === 'PATCH') {
      const id = decodeURIComponent(url.split('/api/admin/accounts/')[1].replace('/convert-role', ''));
      const current = accountsState.find((a) => a.id === id);
      const nextRole = current?.role === 'buyer' ? 'vendor' : 'buyer';
      const updated: AdminAccountRecord = {
        ...(current as AdminAccountRecord),
        role: nextRole,
        status: 'Active',
      };
      accountsState = accountsState.map((a) => (a.id === id ? updated : a));
      countsState = {
        ...countsState,
        buyersCount: accountsState.filter((a) => a.role === 'buyer').length,
        vendorsCount: accountsState.filter((a) => a.role === 'vendor').length,
        allAccountsCount: accountsState.length,
      };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          account: updated,
          counts: countsState,
          buyerProfile: nextRole === 'buyer' ? { id: updated.id, corporateEmail: updated.email, companyName: updated.companyName } : null,
          vendorProfile: nextRole === 'vendor' ? { id: updated.id, email: updated.email, name: updated.companyName } : null,
        }),
      };
    }

    if (url.includes('/api/admin/accounts/') && method === 'DELETE') {
      const id = decodeURIComponent(url.split('/api/admin/accounts/')[1]);
      const target = accountsState.find((a) => a.id === id);
      accountsState = accountsState.filter((a) => a.id !== id);
      countsState = {
        ...countsState,
        buyersCount: accountsState.filter((a) => a.role === 'buyer').length,
        vendorsCount: accountsState.filter((a) => a.role === 'vendor').length,
        allAccountsCount: accountsState.length,
      };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          removedId: id,
          removedEmail: target?.email,
          counts: countsState,
        }),
      };
    }

    if (url.startsWith('/api/admin/accounts') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}'));
      const created: AdminAccountRecord = {
        id: `created-${Date.now()}`,
        companyName: body.companyName || 'New Co',
        name: body.name || 'New Contact',
        email: String(body.email).toLowerCase(),
        phone: String(body.phone),
        password: body.password || 'Temp@123456',
        address: body.address || '',
        registerDate: '2026-12-01T12:00:00.000Z',
        role: body.role,
        status: 'Active',
        organizationId: 'org-created-1',
      };
      accountsState = [created, ...accountsState];
      countsState = {
        ...countsState,
        buyersCount: accountsState.filter((a) => a.role === 'buyer').length,
        vendorsCount: accountsState.filter((a) => a.role === 'vendor').length,
        allAccountsCount: accountsState.length,
      };
      return {
        ok: true,
        status: 201,
        json: async () => ({
          success: true,
          account: created,
          counts: countsState,
          buyerProfile: created.role === 'buyer' ? { id: created.id, corporateEmail: created.email, companyName: created.companyName } : null,
          vendorProfile: created.role === 'vendor' ? { id: created.id, email: created.email, name: created.companyName } : null,
        }),
      };
    }

    if (url.startsWith('/api/admin/accounts') && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          accounts: accountsState,
          counts: countsState,
          totalMatching: accountsState.length,
          hasMore: false,
        }),
      };
    }

    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: {} }),
    };
  });
}

describe('Admin InfraControl Excel-Style Single-Row Control Plane', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
    jest.spyOn(authClient, 'getToken').mockReturnValue('admin-jwt-token');
    jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
      id: 'admin-self-01',
      email: 'admin@procucev.com',
      name: 'Platform Admin',
      role: 'admin',
      orgId: 'org-admin',
      orgName: 'Procucev',
    });
    (global.fetch as jest.Mock).mockImplementation(makeMockFetch());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('renders exact DB count parity, header, telemetry bar, icon-only refresh button, and removes legacy cards', async () => {
    const snapshots: Array<{ buyerAccountsLen: number; vendorsLen: number }> = [];
    render(
      <AppProvider>
        <InfraControl onNavigateToAuditLog={jest.fn()} />
        <StoreStateProbe onStoreSnapshot={(s) => snapshots.push(s)} />
      </AppProvider>
    );

    expect(await screen.findByText(BASE_ACCOUNTS[0].companyName)).toBeInTheDocument();
    expect(screen.getByText(STRINGS.securityBadge)).toBeInTheDocument();
    expect(screen.getByTestId('telemetry-buyers-count')).toHaveTextContent('Buyer Logins: 2');
    expect(screen.getByTestId('telemetry-vendors-count')).toHaveTextContent('Vendor Logins: 2');
    expect(screen.getByTestId('telemetry-rfqs-count')).toHaveTextContent('RFQs: 14');

    expect(screen.getByTestId('role-tab-all')).toHaveTextContent('All Accounts (4)');
    expect(screen.getByTestId('role-tab-buyer')).toHaveTextContent('Buyer Logins (2)');
    expect(screen.getByTestId('role-tab-vendor')).toHaveTextContent('Vendor Logins (2)');

    // Password column is hidden by default until enabled in the Gear column menu
    expect(screen.queryByTestId('sort-col-password')).not.toBeInTheDocument();
    expect(screen.queryByText('DeltaPass@1')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('toolbar-gear-btn'));
    const passwordToggle = await screen.findByLabelText(`Toggle column: ${STRINGS.columns.password}`);
    expect(passwordToggle).not.toBeChecked();
    fireEvent.click(passwordToggle);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    expect(screen.getByTestId('sort-col-password')).toBeInTheDocument();
    expect(screen.getByText('DeltaPass@1')).toBeInTheDocument();
    expect(screen.getByText('BharatPass@2')).toBeInTheDocument();

    // Hovering password cell displays full untruncated exact password in popover
    const longPassNode = screen.getByText('ApexLongPassword#2026!SuperSecretEnterpriseValue');
    fireEvent.mouseEnter(longPassNode.parentElement as HTMLElement);
    expect(await screen.findByTestId('excel-cell-popover')).toHaveTextContent('ApexLongPassword#2026!SuperSecretEnterpriseValue');
    fireEvent.mouseLeave(longPassNode.parentElement as HTMLElement);

    // Square icon-only refresh button contains zero visible text
    const refreshBtn = screen.getByTestId('toolbar-refresh-btn');
    expect(refreshBtn.textContent?.trim()).toBe('');

    // Legacy elements are removed
    expect(screen.queryByText(/AI Engine Configuration/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Test Connection/i })).not.toBeInTheDocument();

    // Verify store hydrated buyerAccounts & buyerVendors in parity
    const lastSnap = snapshots[snapshots.length - 1];
    expect(lastSnap.buyerAccountsLen).toBe(2);
    expect(lastSnap.vendorsLen).toBeGreaterThanOrEqual(2);
  });

  test('enforces single-line rows and reveals full untruncated cell text on hover', async () => {
    render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );

    const longCompanyText = BASE_ACCOUNTS[0].companyName;
    const cellNode = await screen.findByText(longCompanyText);
    const row = screen.getByTestId(`account-row-${BASE_ACCOUNTS[0].id}`);
    expect(row.className).toContain('h-11');
    expect(cellNode.className).toContain('whitespace-nowrap');
    expect(cellNode.className).toContain('text-ellipsis');

    // Hover row 0 (opens below)
    fireEvent.mouseEnter(cellNode.parentElement as HTMLElement);
    const popoverBelow = await screen.findByTestId('excel-cell-popover');
    expect(popoverBelow).toHaveTextContent(longCompanyText);
    expect(popoverBelow).toHaveTextContent(BASE_ACCOUNTS[0].name);
    fireEvent.mouseLeave(cellNode.parentElement as HTMLElement);

    // Hover row 1 (opens above) and exercise standalone ExcelCellPopover fallback branches
    const row2Cell = screen.getByText(BASE_ACCOUNTS[1].companyName);
    fireEvent.mouseEnter(row2Cell.parentElement as HTMLElement);
    expect(await screen.findByTestId('excel-cell-popover')).toHaveTextContent(BASE_ACCOUNTS[1].companyName);
    fireEvent.mouseLeave(row2Cell.parentElement as HTMLElement);
    expect(screen.queryByTestId('excel-cell-popover')).not.toBeInTheDocument();

    const { container, unmount } = render(
      <>
        <ExcelCellPopover text="" />
        <ExcelCellPopover text="Same text" secondaryText="Same text">
          <span>Custom Child</span>
        </ExcelCellPopover>
      </>
    );
    expect(within(container).getByText('—')).toBeInTheDocument();
    expect(within(container).getByText('Custom Child')).toBeInTheDocument();
    unmount();
  });

  test('hydrates saved column order/visibility from localStorage and recovers from invalid JSON', async () => {
    window.localStorage.setItem(
      ADMIN_INFRA_COLUMNS_STORAGE_KEY,
      JSON.stringify([{ key: 'email', visible: true }, { key: 'unknownCol', visible: true }, null])
    );
    const firstRender = render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );
    await screen.findByText(BASE_ACCOUNTS[0].companyName);
    firstRender.unmount();

    window.localStorage.setItem(ADMIN_INFRA_COLUMNS_STORAGE_KEY, '{corrupt-json');
    render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );
    expect(await screen.findByTestId('sort-col-address')).toBeInTheDocument();
  });

  test('supports Action-Center gear column visibility toggle, drag-and-drop reorder persisted in localStorage, and reset', async () => {
    render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );
    await screen.findByText(BASE_ACCOUNTS[0].companyName);

    fireEvent.click(screen.getByTestId('toolbar-gear-btn'));
    expect(await screen.findByText(STRINGS.columnSettingsTitle)).toBeInTheDocument();

    // Hide Address column
    const addressToggle = screen.getByLabelText(`Toggle column: ${STRINGS.columns.address}`);
    fireEvent.click(addressToggle);

    // Drag Email above Company Name inside ColumnSettingsPopup
    const emailLabel = screen.getAllByText(STRINGS.columns.email).find((el) => el.closest('[draggable="true"]'));
    const companyLabel = screen.getAllByText(STRINGS.columns.companyName).find((el) => el.closest('[draggable="true"]'));
    const emailRow = emailLabel?.closest('[draggable="true"]') as HTMLElement;
    const companyRow = companyLabel?.closest('[draggable="true"]') as HTMLElement;

    const dataTransfer = {
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: jest.fn(),
    };
    fireEvent.dragStart(emailRow, { dataTransfer });
    fireEvent.dragEnter(companyRow, { dataTransfer });
    fireEvent.dragOver(companyRow, { dataTransfer });
    fireEvent.drop(companyRow, { dataTransfer });

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    // Address column should be hidden
    expect(screen.queryByTestId('sort-col-address')).not.toBeInTheDocument();

    // Email header should now appear before Company Name header
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent || '');
    expect(headers.findIndex((h) => h.includes(STRINGS.columns.email))).toBeLessThan(
      headers.findIndex((h) => h.includes(STRINGS.columns.companyName))
    );

    // Persisted in localStorage
    const saved = JSON.parse(window.localStorage.getItem(ADMIN_INFRA_COLUMNS_STORAGE_KEY) || '[]');
    expect(saved[0].key).toBe('email');
    expect(saved.find((c: { key: string; visible: boolean }) => c.key === 'address')?.visible).toBe(false);

    // Reopen and Reset to Default (Reset applies and closes the modal, restoring Password to hidden)
    fireEvent.click(screen.getByTestId('toolbar-gear-btn'));
    fireEvent.click(screen.getByRole('button', { name: /Reset to Default/i }));
    expect(await screen.findByTestId('sort-col-address')).toBeInTheDocument();
    expect(screen.queryByTestId('sort-col-password')).not.toBeInTheDocument();
  });

  test('supports ascending/descending sorting per column, search, role tabs, and per-column filters', async () => {
    render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );
    await screen.findByText('Bharat Pumps Limited');

    // Sort Company Name asc -> Apex first, Zigma last
    fireEvent.click(screen.getByTestId('sort-col-companyName'));
    let rows = screen.getAllByTestId(/^account-row-/);
    expect(rows[0]).toHaveTextContent('Apex Extremely Long');
    expect(rows[rows.length - 1]).toHaveTextContent('Zigma Valves India');

    // Click again for desc -> Zigma first, Apex last
    fireEvent.click(screen.getByTestId('sort-col-companyName'));
    rows = screen.getAllByTestId(/^account-row-/);
    expect(rows[0]).toHaveTextContent('Zigma Valves India');

    // Role segmented tabs
    fireEvent.click(screen.getByTestId('role-tab-buyer'));
    expect(screen.queryByText('Zigma Valves India')).not.toBeInTheDocument();
    expect(screen.getByText('Delta Infra Projects')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('role-tab-vendor'));
    expect(screen.queryByText('Delta Infra Projects')).not.toBeInTheDocument();
    expect(screen.getByText('Bharat Pumps Limited')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('role-tab-all'));

    // Enable Password column from Gear menu before sorting/filtering by Password
    fireEvent.click(screen.getByTestId('toolbar-gear-btn'));
    fireEvent.click(await screen.findByLabelText(`Toggle column: ${STRINGS.columns.password}`));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    // Sort by Password ascending
    fireEvent.click(screen.getByTestId('sort-col-password'));
    rows = screen.getAllByTestId(/^account-row-/);
    expect(rows[0]).toHaveTextContent('Zigma Valves India');

    // Global search
    fireEvent.change(screen.getByTestId('accounts-search-input'), { target: { value: 'Rajkot' } });
    expect(screen.getByText('Bharat Pumps Limited')).toBeInTheDocument();
    expect(screen.queryByText('Delta Infra Projects')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('accounts-search-input'), { target: { value: '' } });

    // Column filters
    fireEvent.click(screen.getByTestId('toggle-column-filters-btn'));
    fireEvent.change(screen.getByTestId('col-filter-companyName'), { target: { value: 'Delta' } });
    expect(screen.getByText('Delta Infra Projects')).toBeInTheDocument();
    expect(screen.queryByText('Bharat Pumps Limited')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: STRINGS.clearFiltersButton }));
    fireEvent.change(screen.getByTestId('col-filter-password'), { target: { value: 'BharatPass@2' } });
    expect(screen.getByText('Bharat Pumps Limited')).toBeInTheDocument();
    expect(screen.queryByText('Delta Infra Projects')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: STRINGS.clearFiltersButton }));
    fireEvent.change(screen.getByTestId('col-filter-status'), { target: { value: 'Inactive' } });
    expect(screen.getByText('Zigma Valves India')).toBeInTheDocument();
    expect(screen.queryByText('Bharat Pumps Limited')).not.toBeInTheDocument();
  });

  test('validates Create modal, creates Buyer/Vendor, switches Buyer <-> Vendor, deletes account, and syncs store.tsx', async () => {
    let latestSnap = {
      buyerAccountsLen: 0,
      vendorsLen: 0,
      rfqsLen: 0,
      buyerEmails: [] as string[],
      vendorEmails: [] as string[],
    };

    render(
      <AppProvider>
        <InfraControl />
        <StoreStateProbe onStoreSnapshot={(s) => { latestSnap = s; }} />
      </AppProvider>
    );
    await screen.findByText('Delta Infra Projects');

    // Open Create modal and check validation error
    fireEvent.click(screen.getByTestId('create-account-btn'));
    const modal = await screen.findByTestId('create-account-modal');
    fireEvent.click(within(modal).getByTestId('create-account-submit-btn'));
    expect(await within(modal).findByText(/Enter a valid corporate email address/i)).toBeInTheDocument();

    // Fill Create Vendor form
    fireEvent.click(within(modal).getByTestId('create-role-vendor'));
    fireEvent.change(within(modal).getByLabelText(/Email Address/i), { target: { value: 'nova@suppliers.com' } });
    fireEvent.change(within(modal).getByLabelText(/Phone Number/i), { target: { value: '+919900112233' } });
    fireEvent.change(within(modal).getByLabelText(/Company Name/i), { target: { value: 'Nova Turbines' } });
    fireEvent.change(within(modal).getByLabelText(/Contact Person/i), { target: { value: 'Aarti Rao' } });
    fireEvent.change(within(modal).getByLabelText(/^Address$/i), { target: { value: 'Vadodara, Gujarat' } });
    fireEvent.change(within(modal).getByLabelText(/Initial Password/i), { target: { value: 'Pass@1234' } });
    fireEvent.click(within(modal).getByTestId('create-account-submit-btn'));

    expect(await screen.findByText('Nova Turbines')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('toolbar-gear-btn'));
    fireEvent.click(await screen.findByLabelText(`Toggle column: ${STRINGS.columns.password}`));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByText('Pass@1234')).toBeInTheDocument();
    expect(screen.getByTestId('telemetry-vendors-count')).toHaveTextContent('Vendor Logins: 3');
    expect(screen.getByTestId('role-tab-all')).toHaveTextContent('All Accounts (5)');
    expect(latestSnap.vendorEmails).toContain('nova@suppliers.com');

    // Convert Buyer acc-b2 -> Vendor and verify immediate store move
    expect(latestSnap.buyerEmails).toContain('meera@deltainfra.com');
    fireEvent.click(screen.getByTestId('switch-role-btn-acc-b2'));

    await waitFor(() => {
      expect(screen.getByTestId('telemetry-buyers-count')).toHaveTextContent('Buyer Logins: 1');
      expect(screen.getByTestId('telemetry-vendors-count')).toHaveTextContent('Vendor Logins: 4');
    });
    expect(latestSnap.buyerEmails).not.toContain('meera@deltainfra.com');
    expect(latestSnap.vendorEmails).toContain('meera@deltainfra.com');

    // Delete Vendor acc-v1 and also Buyer acc-b1 (tests both modal descriptions) and verify store removal
    fireEvent.click(screen.getByTestId('delete-account-btn-acc-v1'));
    const deleteModal = await screen.findByTestId('delete-account-modal');
    fireEvent.click(within(deleteModal).getByTestId('confirm-delete-account-btn'));

    await waitFor(() => {
      expect(screen.queryByText('Bharat Pumps Limited')).not.toBeInTheDocument();
      expect(screen.getByTestId('telemetry-vendors-count')).toHaveTextContent('Vendor Logins: 3');
    });
    expect(latestSnap.vendorEmails).not.toContain('sales@bharatpumps.com');

    fireEvent.click(screen.getByTestId('delete-account-btn-acc-b1'));
    const buyerDeleteModal = await screen.findByTestId('delete-account-modal');
    expect(buyerDeleteModal).toHaveTextContent('buyer_accounts');
    fireEvent.click(within(buyerDeleteModal).getByTestId('confirm-delete-account-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('telemetry-buyers-count')).toHaveTextContent('Buyer Logins: 0');
    });

    // Switch Vendor -> Buyer on created Nova Turbines (now vendor -> buyer)
    const novaSwitch = screen.getAllByTestId(/^switch-role-btn-/).find((btn) =>
      btn.textContent?.includes(STRINGS.switchToBuyerButton)
    );
    if (novaSwitch) fireEvent.click(novaSwitch);
    await waitFor(() => {
      expect(screen.getByTestId('telemetry-buyers-count')).toHaveTextContent('Buyer Logins: 1');
    });
  });

  test('ensureRouteData hydrates buyerAccounts, vendors, and rfqs for /admin/infra-control', async () => {
    const storeRef: { current: ReturnType<typeof useApp> | null } = { current: null };
    render(
      <AppProvider>
        <StoreStateProbe onReady={(ctx) => { storeRef.current = ctx; }} />
      </AppProvider>
    );

    await waitFor(() => expect(storeRef.current).not.toBeNull());
    await act(async () => {
      await storeRef.current?.ensureRouteData('/admin/infra-control', 'admin');
    });

    await waitFor(() => {
      expect(storeRef.current?.rfqs.length).toBe(1);
      expect(storeRef.current?.buyerAccounts.length).toBe(2);
      expect(storeRef.current?.adminAccountsCounts?.allAccountsCount).toBe(4);
    });
  });

  test('handles API failure responses, modal cancel, load more pagination, self-delete block, and client network errors', async () => {
    const customFetch = makeMockFetch();
    (global.fetch as jest.Mock).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url.startsWith('/api/admin/accounts') && method === 'POST') {
        return {
          ok: false,
          status: 409,
          json: async () => ({
            success: false,
            error: 'Duplicate email.',
            details: { email: 'Duplicate email.' },
          }),
        };
      }
      if (url.includes('/convert-role') && method === 'PATCH') {
        return { ok: false, status: 500, json: async () => ({ success: false, error: 'Convert failed.' }) };
      }
      if (url.includes('/api/admin/accounts/') && method === 'DELETE') {
        return { ok: false, status: 500, json: async () => ({ success: false, error: 'Delete failed.' }) };
      }
      if (url.startsWith('/api/admin/accounts') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            accounts: [
              ...BASE_ACCOUNTS,
              {
                id: 'admin-self-01',
                companyName: 'Procucev',
                name: 'Platform Admin',
                email: 'admin@procucev.com',
                phone: '+919876543213',
                address: 'Bengaluru',
                registerDate: 'bad-date-format',
                role: 'buyer',
                status: 'Active',
              },
            ],
            counts: { allAccountsCount: 6, buyersCount: 3, vendorsCount: 3, rfqsCount: 14 },
            totalMatching: 6,
            hasMore: true,
          }),
        };
      }
      return customFetch(input, init);
    });

    render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );
    await screen.findByText('Delta Infra Projects');

    // Load more button visible when hasMore: true
    fireEvent.click(screen.getByRole('button', { name: /Load more/i }));

    // Trigger self-admin delete attempt tooltip/disabled state & Create conflict error + cancel
    fireEvent.click(screen.getByTestId('create-account-btn'));
    const modal = await screen.findByTestId('create-account-modal');
    fireEvent.change(within(modal).getByLabelText(/Email Address/i), { target: { value: 'dup@x.com' } });
    fireEvent.change(within(modal).getByLabelText(/Phone Number/i), { target: { value: '+919900112233' } });
    fireEvent.click(within(modal).getByTestId('create-account-submit-btn'));
    expect(await within(modal).findByRole('alert')).toHaveTextContent('Duplicate email.');
    fireEvent.click(within(modal).getByRole('button', { name: STRINGS.cancelButton }));

    // Failed convert role, self-delete block toast, + failed delete cancel/error
    fireEvent.click(screen.getByTestId('switch-role-btn-acc-b1'));
    fireEvent.click(screen.getByTestId('delete-account-btn-admin-self-01'));
    fireEvent.click(screen.getByTestId('delete-account-btn-acc-v1'));
    const deleteModal = await screen.findByTestId('delete-account-modal');
    fireEvent.click(within(deleteModal).getByTestId('confirm-delete-account-btn'));
    await waitFor(() => expect(screen.getByTestId('delete-account-modal')).toBeInTheDocument());
    fireEvent.click(within(deleteModal).getByRole('button', { name: STRINGS.cancelButton }));

    // Client network-error, unauthenticated token, and fallback response branches
    jest.spyOn(authClient, 'getToken').mockReturnValue(null);
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, accounts: null }) });
    await expect(fetchAdminAccountsClient()).resolves.toMatchObject({ success: true, accounts: [], counts: { allAccountsCount: 0 } });
    jest.spyOn(authClient, 'getToken').mockReturnValue('admin-jwt-token');

    (global.fetch as jest.Mock).mockRejectedValue(new Error('Network down'));
    await expect(fetchAdminAccountsClient({ role: 'buyer', search: 'x', sortBy: 'email', sortOrder: 'asc', offset: 10 })).resolves.toMatchObject({ success: false });
    await expect(createAdminAccountClient({ role: 'buyer', email: 'a@b.com', phone: '+919876543210' })).resolves.toMatchObject({ success: false });
    await expect(convertAdminAccountRoleClient('acc-1')).resolves.toMatchObject({ success: false });
    await expect(deleteAdminAccountClient('acc-1')).resolves.toMatchObject({ success: false });

    (global.fetch as jest.Mock).mockRejectedValue('string rejection');
    await expect(fetchAdminAccountsClient()).resolves.toMatchObject({ success: false, error: 'Unable to reach server.' });

    (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 502, json: async () => { throw new Error('bad json'); } });
    await expect(fetchAdminAccountsClient()).resolves.toMatchObject({ success: false, error: 'Failed to load accounts (HTTP 502).' });
    await expect(deleteAdminAccountClient('acc-1')).resolves.toMatchObject({ success: false, error: 'Failed to delete account (HTTP 502).' });
  });

  test('renders standalone audit-log link, sorts by register date, filters by role dropdown, and handles paginated search', async () => {
    jest.useFakeTimers();
    try {
      (global.fetch as jest.Mock).mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/db/status')) {
          return { ok: true, status: 200, json: async () => ({ success: true, isConfigured: true, isConnected: true, providerLabel: 'PostgreSQL', latencyMs: 5 }) };
        }
        if (url.includes('/api/admin/accounts')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              accounts: BASE_ACCOUNTS,
              counts: { allAccountsCount: 10, buyersCount: 5, vendorsCount: 5, rfqsCount: 14 },
              totalMatching: 10,
              hasMore: true,
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
      });

      render(
        <AppProvider>
          <InfraControl />
        </AppProvider>
      );

      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByRole('link', { name: STRINGS.auditTrailButton })).toHaveAttribute('href', '/admin/audit-log');

      // Toggle registerDate desc -> asc and filter by role dropdown
      fireEvent.click(screen.getByTestId('sort-col-registerDate'));
      fireEvent.click(screen.getByTestId('toggle-column-filters-btn'));
      fireEvent.change(screen.getByTestId('col-filter-role'), { target: { value: 'buyer' } });
      // Single-char search does not trigger a server search, and 250ms is before the 450ms debounce
      fireEvent.change(screen.getByTestId('accounts-search-input'), { target: { value: 'A' } });
      await act(async () => {
        jest.advanceTimersByTime(500);
      });
      const preShortUrls = (global.fetch as jest.Mock).mock.calls
        .map(([u]) => String(u))
        .filter((u) => u.includes('search=A'));
      expect(preShortUrls.length).toBe(0);

      fireEvent.change(screen.getByTestId('accounts-search-input'), { target: { value: 'Apex' } });

      await act(async () => {
        jest.advanceTimersByTime(250);
      });
      const midUrls = (global.fetch as jest.Mock).mock.calls
        .map(([u]) => String(u))
        .filter((u) => u.includes('search=Apex'));
      expect(midUrls.length).toBe(0);

      await act(async () => {
        jest.advanceTimersByTime(250);
      });

      const accountUrls = (global.fetch as jest.Mock).mock.calls
        .map(([u]) => String(u))
        .filter((u) => u.includes('/api/admin/accounts'));
      expect(accountUrls.some((u) => u.includes('search=Apex'))).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('does not re-request accounts on its own, and sends one search per filter change', async () => {
    jest.useFakeTimers();
    try {
      (global.fetch as jest.Mock).mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/db/status')) {
          return { ok: true, status: 200, json: async () => ({ success: true, isConfigured: true, isConnected: true, providerLabel: 'Cloudflare D1', latencyMs: 5 }) };
        }
        if (url.includes('/api/admin/accounts')) {
          // More accounts exist than are loaded, so filter changes are answered by the server.
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              accounts: BASE_ACCOUNTS,
              counts: { allAccountsCount: 10, buyersCount: 5, vendorsCount: 5, rfqsCount: 14 },
              totalMatching: 10,
              hasMore: true,
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
      });
      const accountRequests = () =>
        (global.fetch as jest.Mock).mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/api/admin/accounts'));

      render(
        <AppProvider>
          <InfraControl />
        </AppProvider>
      );
      await act(async () => {
        await Promise.resolve();
      });
      const afterMount = accountRequests().length;
      expect(afterMount).toBeGreaterThanOrEqual(1);

      // Store updates (loading flags, new counts, the 15 s status poll) used to restart the re-query
      // effect, which cancelled each request and sent another about once a second.
      for (let second = 0; second < 20; second += 1) {
        await act(async () => {
          jest.advanceTimersByTime(1000);
          await Promise.resolve();
        });
      }
      expect(accountRequests()).toHaveLength(afterMount);

      fireEvent.change(screen.getByTestId('accounts-search-input'), { target: { value: 'Apex' } });
      await act(async () => {
        jest.advanceTimersByTime(450);
        await Promise.resolve();
      });
      for (let second = 0; second < 10; second += 1) {
        await act(async () => {
          jest.advanceTimersByTime(1000);
          await Promise.resolve();
        });
      }
      const searches = accountRequests().slice(afterMount);
      expect(searches).toHaveLength(1);
      expect(searches[0]).toContain('search=Apex');
    } finally {
      jest.useRealTimers();
    }
  });

  test('displays retry state when accounts endpoint fails', async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.includes('/api/admin/accounts')) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ success: false, error: 'Database query timed out.' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, isConfigured: true, isConnected: true, providerLabel: 'Cloudflare D1', latencyMs: 10 }),
      };
    });

    render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );

    expect(await screen.findByText('Database query timed out.')).toBeInTheDocument();
    const retryBtn = screen.getByRole('button', { name: STRINGS.retryButton });
    expect(retryBtn).toBeInTheDocument();

    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.includes('/api/db/status')) {
        return { ok: false, status: 503, json: async () => ({ success: false, error: 'DB down' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          accounts: BASE_ACCOUNTS.map((a, idx) =>
            idx < 2 ? { ...a, registerDate: idx === 0 ? '' : '' } : a
          ),
          counts: INITIAL_COUNTS,
          totalMatching: 4,
          hasMore: false,
        }),
      };
    });

    fireEvent.click(retryBtn);
    expect(await screen.findByText(BASE_ACCOUNTS[1].companyName)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('toolbar-refresh-btn'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('DB down'));
  });

  test('ignores AbortError cleanly when fetchAdminAccounts is cancelled', async () => {
    const { fetchAdminAccounts } = await import('@/lib/adminAccountsClient');
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    (global.fetch as jest.Mock).mockRejectedValueOnce(abortErr);

    const controller = new AbortController();
    const res = await fetchAdminAccounts({ search: '939187', signal: controller.signal });
    expect(res.success).toBe(false);
    expect(res.aborted).toBe(true);
    expect(res.accounts).toEqual([]);
  });

  test('shows min search length hint for 1-character search when database has more pages', async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.includes('/api/db/status')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, isConfigured: true, isConnected: true, providerLabel: 'Cloudflare D1', latencyMs: 12 }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          accounts: BASE_ACCOUNTS,
          counts: { allAccountsCount: 112879, buyersCount: 1921, vendorsCount: 110958, rfqsCount: 341 },
          totalMatching: 112879,
          hasMore: true,
        }),
      };
    });

    render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );

    expect(await screen.findByText(BASE_ACCOUNTS[1].companyName)).toBeInTheDocument();
    const input = screen.getByTestId('accounts-search-input');
    fireEvent.change(input, { target: { value: 'a' } });
    expect(screen.getByTestId('search-min-length-hint')).toHaveTextContent(
      formatString(STRINGS.searchMinLengthHint, { count: '2' })
    );

    fireEvent.change(input, { target: { value: 'so' } });
    expect(screen.queryByTestId('search-min-length-hint')).not.toBeInTheDocument();
  });

  test('covers refresh toast variants and fallback error handling for create/convert', async () => {
    let statusMode: 'connected' | 'connectedNoLatency' | 'notConfigured' | 'disconnected' | 'failNoMsg' | 'throw' = 'disconnected';
    let postShouldSucceed = false;
    (global.fetch as jest.Mock).mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/db/status')) {
        if (statusMode === 'throw') {
          throw new Error('Status socket closed');
        }
        if (statusMode === 'failNoMsg') {
          return { ok: false, status: 500, json: async () => ({ success: false }) };
        }
        if (statusMode === 'notConfigured') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              isConfigured: false,
              isConnected: false,
              provider: 'sqlite',
              database: 'sqlite',
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            isConfigured: true,
            isConnected: statusMode === 'connected' || statusMode === 'connectedNoLatency',
            providerLabel: statusMode === 'connected' || statusMode === 'connectedNoLatency' ? 'Cloudflare D1' : '',
            latencyMs: statusMode === 'connected' ? 14 : undefined,
          }),
        };
      }
      if (url.includes('/api/admin/accounts') && init?.method === 'POST') {
        if (postShouldSucceed) {
          return {
            ok: true,
            status: 201,
            json: async () => ({
              success: true,
              account: {
                id: 'acc-v-new',
                companyName: 'V New Co',
                name: 'V New',
                email: 'vnew@acme.com',
                phone: '+919876501234',
                address: '',
                registerDate: '2026-12-17T00:00:00.000Z',
                role: 'vendor',
                status: 'Active',
                organizationId: 'org-vnew',
              },
              counts: { allAccountsCount: 5, buyersCount: 2, vendorsCount: 3, rfqsCount: 14 },
            }),
          };
        }
        return { ok: false, status: 400, json: async () => ({ success: false }) };
      }
      if (url.includes('/convert-role') && init?.method === 'PATCH') {
        return { ok: false, status: 500, json: async () => ({ success: false }) };
      }
      if (url.includes('/api/admin/accounts/') && init?.method === 'DELETE') {
        return { ok: false, status: 500, json: async () => ({ success: false }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          accounts: BASE_ACCOUNTS,
          counts: INITIAL_COUNTS,
          totalMatching: 4,
          hasMore: false,
        }),
      };
    });

    render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );

    expect(await screen.findByText(BASE_ACCOUNTS[1].companyName)).toBeInTheDocument();

    // Refresh when disconnected (no errorMessage/providerLabel) -> covers fallback warning branches
    fireEvent.click(screen.getByTestId('toolbar-refresh-btn'));
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/db/status'), expect.any(Object)));

    // Refresh when status returns { success: false } without error fields -> covers 282 fallback branches
    statusMode = 'failNoMsg';
    fireEvent.click(screen.getByTestId('toolbar-refresh-btn'));
    await waitFor(() => expect(screen.getByTestId('db-status-pill')).toBeInTheDocument());

    // Refresh when status fetch throws -> covers catch + userInitiated warning
    await waitFor(() => expect(screen.getByTestId('toolbar-refresh-btn')).not.toBeDisabled());
    statusMode = 'throw';
    fireEvent.click(screen.getByTestId('toolbar-refresh-btn'));

    // Refresh when connected -> covers success toast branch
    await waitFor(() => expect(screen.getByTestId('toolbar-refresh-btn')).not.toBeDisabled());
    statusMode = 'connected';
    fireEvent.click(screen.getByTestId('toolbar-refresh-btn'));
    await waitFor(() => expect(screen.getByTestId('db-status-pill')).toHaveTextContent('Connected (14 ms)'));

    // Refresh when connected without latencyMs -> covers databaseConnectedNoLatency branch
    await waitFor(() => expect(screen.getByTestId('toolbar-refresh-btn')).not.toBeDisabled());
    statusMode = 'connectedNoLatency';
    fireEvent.click(screen.getByTestId('toolbar-refresh-btn'));
    await waitFor(() => expect(screen.getByTestId('db-status-pill')).toHaveTextContent(STRINGS.databaseConnectedNoLatency));

    // Refresh when not configured -> covers notConfigured pill & binding === label branches
    await waitFor(() => expect(screen.getByTestId('toolbar-refresh-btn')).not.toBeDisabled());
    statusMode = 'notConfigured';
    fireEvent.click(screen.getByTestId('toolbar-refresh-btn'));
    await waitFor(() => expect(screen.getByTestId('db-status-pill')).toHaveTextContent(STRINGS.databaseNotConfigured));

    // Convert role fallback error without .error message
    fireEvent.click(screen.getByTestId('switch-role-btn-acc-b1'));

    // Delete modal failure without .error fallback branch
    fireEvent.click(screen.getByTestId('delete-account-btn-acc-v1'));
    const delModal = await screen.findByTestId('delete-account-modal');
    fireEvent.click(within(delModal).getByTestId('confirm-delete-account-btn'));
    fireEvent.click(within(delModal).getByRole('button', { name: STRINGS.cancelButton }));

    // Open Create modal and hit fallback error without .error / .details, then create a Vendor account
    fireEvent.click(screen.getByTestId('create-account-btn'));
    const modal = await screen.findByTestId('create-account-modal');
    fireEvent.click(within(modal).getByTestId('create-role-vendor'));
    fireEvent.change(within(modal).getByLabelText(/Email Address/i), { target: { value: 'vnew@acme.com' } });
    fireEvent.change(within(modal).getByLabelText(/Phone Number/i), { target: { value: '9876501234' } });
    fireEvent.click(within(modal).getByTestId('create-account-submit-btn'));
    await waitFor(() => expect(within(modal).getByRole('alert')).toHaveTextContent('Failed to create account (HTTP 400).'));

    // Now succeed creating vendor -> covers vendor role badge toast branch
    postShouldSucceed = true;
    fireEvent.click(within(modal).getByTestId('create-account-submit-btn'));
    await waitFor(() => expect(screen.queryByTestId('create-account-modal')).not.toBeInTheDocument());
  });

  test('toggles Initial Password visibility with eye button without submitting and resets on close/reopen', async () => {
    render(
      <AppProvider>
        <InfraControl />
      </AppProvider>
    );
    fireEvent.click(await screen.findByTestId('create-account-btn'));
    const modal = await screen.findByTestId('create-account-modal');

    const passwordInput = within(modal).getByLabelText(/Initial Password/i) as HTMLInputElement;
    expect(passwordInput.type).toBe('password');

    const toggleBtn = within(modal).getByRole('button', { name: 'Show password' });
    expect(toggleBtn).toHaveAttribute('type', 'button');
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(toggleBtn);
    expect(passwordInput.type).toBe('text');
    const hideBtn = within(modal).getByRole('button', { name: 'Hide password' });
    expect(hideBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('create-account-modal')).toBeInTheDocument();

    // Close modal and reopen -> password visibility resets to hidden
    fireEvent.click(within(modal).getByRole('button', { name: 'Close modal' }));
    await waitFor(() => expect(screen.queryByTestId('create-account-modal')).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId('create-account-btn'));
    const reopenedModal = await screen.findByTestId('create-account-modal');
    expect((within(reopenedModal).getByLabelText(/Initial Password/i) as HTMLInputElement).type).toBe('password');
    expect(within(reopenedModal).getByRole('button', { name: 'Show password' })).toHaveAttribute('aria-pressed', 'false');
  });
});
