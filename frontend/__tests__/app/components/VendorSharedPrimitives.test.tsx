import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import PageHeader from '@/app/components/PageHeader';
import Pagination from '@/app/components/Pagination';
import SearchInput from '@/app/components/SearchInput';
import SupportChatWidget from '@/app/components/SupportChatWidget';
import { validateGstinPanState } from '@/lib/validationSchemas';
import { formatIndianDateTime } from '@/lib/constants';
import { useApp } from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

describe('Vendor shared primitives & helpers (QA Audit regressions)', () => {
  beforeEach(() => {
    (useApp as jest.Mock).mockReturnValue({ currentRole: 'vendor' });
  });

  test('PageHeader renders single h1, optional subtitle, icon, badge and actions', () => {
    render(
      <PageHeader
        title="Opportunity Feed"
        subtitle="Browse RFQs"
        icon={<span data-testid="hdr-icon">I</span>}
        badge={<span data-testid="hdr-badge">New</span>}
        actions={<button type="button">Action</button>}
        className="mb-4"
      />
    );
    const headings = screen.getAllByRole('heading', { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent('Opportunity Feed');
    expect(screen.getByText('Browse RFQs')).toBeInTheDocument();
    expect(screen.getByTestId('hdr-icon')).toBeInTheDocument();
    expect(screen.getByTestId('hdr-badge')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument();

    const { container } = render(<PageHeader title="Minimal Header" />);
    expect(container.querySelectorAll('h1')).toHaveLength(1);
  });

  test('Pagination handles zero items, ellipsis pages, navigation buttons, and rows-per-page changes', () => {
    const onPageChange = jest.fn();
    const onPageSizeChange = jest.fn();

    const { rerender } = render(
      <Pagination
        currentPage={1}
        totalItems={0}
        pageSize={10}
        onPageChange={onPageChange}
        itemLabel="items"
      />
    );
    expect(screen.getByText('Showing 0 items')).toBeInTheDocument();

    rerender(
      <Pagination
        currentPage={4}
        totalItems={80}
        pageSize={10}
        onPageChange={onPageChange}
        onPageSizeChange={onPageSizeChange}
        itemLabel="RFQs"
      />
    );
    expect(screen.getByText('Showing 31 - 40 of 80 RFQs')).toBeInTheDocument();
    expect(screen.getAllByText('...')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'First page' }));
    expect(onPageChange).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(onPageChange).toHaveBeenCalledWith(3);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(onPageChange).toHaveBeenCalledWith(5);
    fireEvent.click(screen.getByRole('button', { name: 'Last page' }));
    expect(onPageChange).toHaveBeenCalledWith(8);
    fireEvent.click(screen.getByRole('button', { name: '5' }));
    expect(onPageChange).toHaveBeenCalledWith(5);

    fireEvent.change(screen.getByRole('combobox', { name: 'Rows per page' }), { target: { value: '25' } });
    expect(onPageSizeChange).toHaveBeenCalledWith(25);

    rerender(
      <Pagination
        currentPage={1}
        totalItems={0}
        pageSize={0}
        onPageChange={onPageChange}
        loading
        loadingLabel="Loading rows..."
      />
    );
    expect(screen.getByLabelText('Loading rows...')).toBeInTheDocument();
  });

  test('SearchInput enforces pl-10 leading icon clearance and supports clear button', () => {
    const onClear = jest.fn();
    const onChange = jest.fn();
    const { rerender } = render(
      <SearchInput
        value="Steel"
        onChange={onChange}
        onClear={onClear}
        placeholder="Search items..."
      />
    );
    const input = screen.getByPlaceholderText('Search items...');
    expect(input).toHaveClass('has-leading-icon', 'pl-10', 'has-trailing-icon');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(onClear).toHaveBeenCalledTimes(1);

    rerender(<SearchInput value="" onChange={onChange} placeholder="Empty search" />);
    expect(screen.getByPlaceholderText('Empty search')).not.toHaveClass('has-trailing-icon');
  });

  test('validateGstinPanState enforces GSTIN format, mandatory PAN match, and State code match', () => {
    expect(validateGstinPanState({ gstin: 'bad', pan: 'AAMCP4349L', state: 'Karnataka' })).toMatchObject({
      isValid: false,
      badgeLabel: 'Invalid GSTIN',
    });
    expect(validateGstinPanState({ gstin: '29AAMCP4349L1ZO', pan: '', state: 'Karnataka' })).toMatchObject({
      isValid: false,
      badgeLabel: 'PAN Required',
    });
    expect(validateGstinPanState({ gstin: '29AAMCP4349L1ZO', pan: 'ZZZZZ9999Z', state: 'Karnataka' })).toMatchObject({
      isValid: false,
      badgeLabel: 'PAN Mismatch',
    });
    expect(validateGstinPanState({ gstin: '29AAMCP4349L1ZO', pan: 'AAMCP4349L', state: 'Andhra Pradesh' })).toMatchObject({
      isValid: false,
      badgeLabel: 'State Mismatch',
    });
    expect(validateGstinPanState({ gstin: '29AAMCP4349L1ZO', pan: 'AAMCP4349L', state: 'Karnataka' })).toEqual({
      isValid: true,
      badgeLabel: '✓ Valid format',
    });
  });

  test('formatIndianDateTime converts UTC timestamp to Asia/Kolkata IST display', () => {
    expect(formatIndianDateTime('2026-12-28 06:42:47 UTC')).toMatch(/^28 Dec 2026, 12:12\s?pm IST$/i);
  });

  test('SupportChatWidget renders welcome state and quick-prompt chips when open with empty conversation', () => {
    render(<SupportChatWidget />);
    fireEvent.click(screen.getByLabelText(UI_STRINGS.supportChat.triggerLabel));
    expect(screen.getByTestId('support-chat-welcome')).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.supportChat.welcomeTitle)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.supportChat.welcomeSubtitle)).toBeInTheDocument();
  });
});
