import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import ActionCenterSubNav from '@/app/category-manager/components/ActionCenterSubNav';
import { UI_STRINGS } from '@/lib/uiStrings';

describe('ActionCenterSubNav', () => {
  const mockOnSelectTab = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders all active action center tabs with correct labels and badges while excluding removed features', () => {
    render(
      <ActionCenterSubNav
        activeTab="tasks"
        onSelectTab={mockOnSelectTab}
        tasksCount={5}
        ticketsCount={2}
        approvalsCount={4}
        paymentDuesCount={120}
      />
    );

    // Verify presence of retained main tabs
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.internalTasks)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.tickets)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.approvals)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.scorecard)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.buyersDirectory)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.sellersDirectory)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.registrations)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.paymentDues)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.documentVault)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.vendorEvaluation360)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.actionCenter.tabs.loginLogs)).toBeInTheDocument();

    // Verify 360 Vendor Evaluation is positioned strictly between Document Vault and Login Logs
    const renderedTabs = screen.getAllByRole('tab').map((el) => el.textContent?.trim() || '');
    const docVaultIdx = renderedTabs.findIndex((t) => t.includes(UI_STRINGS.actionCenter.tabs.documentVault));
    const eval360Idx = renderedTabs.findIndex((t) => t.includes(UI_STRINGS.actionCenter.tabs.vendorEvaluation360));
    const loginLogsIdx = renderedTabs.findIndex((t) => t.includes(UI_STRINGS.actionCenter.tabs.loginLogs));
    expect(docVaultIdx).toBeGreaterThan(-1);
    expect(eval360Idx).toBe(docVaultIdx + 1);
    expect(loginLogsIdx).toBe(eval360Idx + 1);

    // Verify removed features are explicitly NOT present in the Action Center navigation
    expect(screen.queryByText('Document Tracker')).not.toBeInTheDocument();
    expect(screen.queryByText('Loans')).not.toBeInTheDocument();
    expect(screen.queryByText('Expiring Holds')).not.toBeInTheDocument();
    expect(screen.queryByText('Leads')).not.toBeInTheDocument();
    expect(screen.queryByText('Site Visits')).not.toBeInTheDocument();

    // Verify badges
    expect(screen.getByText('5')).toBeInTheDocument(); // tasksCount
    expect(screen.getByText('2')).toBeInTheDocument(); // ticketsCount
    expect(screen.getByText('4')).toBeInTheDocument(); // approvalsCount
    expect(screen.getByText('120')).toBeInTheDocument(); // paymentDues badge
  });

  it('triggers onSelectTab callback when a tab is clicked', () => {
    render(
      <ActionCenterSubNav
        activeTab="tasks"
        onSelectTab={mockOnSelectTab}
      />
    );

    const ticketsTab = screen.getByText(UI_STRINGS.actionCenter.tabs.tickets);
    fireEvent.click(ticketsTab);
    expect(mockOnSelectTab).toHaveBeenCalledWith('tickets');

    const scorecardTab = screen.getByText(UI_STRINGS.actionCenter.tabs.scorecard);
    fireEvent.click(scorecardTab);
    expect(mockOnSelectTab).toHaveBeenCalledWith('scorecard');

    const approvalsTab = screen.getByText(UI_STRINGS.actionCenter.tabs.approvals);
    fireEvent.click(approvalsTab);
    expect(mockOnSelectTab).toHaveBeenCalledWith('approvals');

    const registrationsTab = screen.getByText(UI_STRINGS.actionCenter.tabs.registrations);
    fireEvent.click(registrationsTab);
    expect(mockOnSelectTab).toHaveBeenCalledWith('registrations');

    const paymentDuesTab = screen.getByText(UI_STRINGS.actionCenter.tabs.paymentDues);
    fireEvent.click(paymentDuesTab);
    expect(mockOnSelectTab).toHaveBeenCalledWith('payment_dues');

    const documentVaultTab = screen.getByText(UI_STRINGS.actionCenter.tabs.documentVault);
    fireEvent.click(documentVaultTab);
    expect(mockOnSelectTab).toHaveBeenCalledWith('document_vault');

    const eval360Tab = screen.getByText(UI_STRINGS.actionCenter.tabs.vendorEvaluation360);
    fireEvent.click(eval360Tab);
    expect(mockOnSelectTab).toHaveBeenCalledWith('vendor_evaluation_360');

    const loginLogsTab = screen.getByText(UI_STRINGS.actionCenter.tabs.loginLogs);
    fireEvent.click(loginLogsTab);
    expect(mockOnSelectTab).toHaveBeenCalledWith('login_logs');
  });

  it('applies active styling to the currently active tab', () => {
    const { rerender } = render(
      <ActionCenterSubNav
        activeTab="scorecard"
        onSelectTab={mockOnSelectTab}
      />
    );

    const scorecardBtn = screen.getByRole('tab', { name: new RegExp(UI_STRINGS.actionCenter.tabs.scorecard) });
    expect(scorecardBtn).toHaveAttribute('aria-selected', 'true');
    expect(scorecardBtn.className).toContain('text-indigo-600');

    // Change active tab
    rerender(
      <ActionCenterSubNav
        activeTab="tickets"
        onSelectTab={mockOnSelectTab}
      />
    );

    const ticketsBtn = screen.getByRole('tab', { name: new RegExp(UI_STRINGS.actionCenter.tabs.tickets) });
    expect(ticketsBtn).toHaveAttribute('aria-selected', 'true');
  });

  it('handles default props safely when counts are omitted', () => {
    render(
      <ActionCenterSubNav
        activeTab="tasks"
        onSelectTab={mockOnSelectTab}
      />
    );

    expect(screen.getByRole('tablist')).toBeInTheDocument();
  });

  it('renders custom payment dues count badges accurately', () => {
    const { rerender } = render(
      <ActionCenterSubNav
        activeTab="payment_dues"
        onSelectTab={mockOnSelectTab}
        paymentDuesCount={15}
      />
    );

    expect(screen.getByText('15')).toBeInTheDocument();

    rerender(
      <ActionCenterSubNav
        activeTab="payment_dues"
        onSelectTab={mockOnSelectTab}
        paymentDuesCount={150}
      />
    );

    expect(screen.getByText('150')).toBeInTheDocument();

    // Zero count hides badge
    rerender(
      <ActionCenterSubNav
        activeTab="payment_dues"
        onSelectTab={mockOnSelectTab}
        paymentDuesCount={0}
      />
    );

    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });
});
