import React from 'react';
import { render, screen } from '@testing-library/react';
import CommandCenter from '@/app/buyer/command-center';
import { useApp } from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

describe('CommandCenter loading states', () => {
  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs: [],
      aiFeed: [],
      currentMode: 'mode_1',
      setSelectedRFQForMatrix: jest.fn(),
      showToast: jest.fn(),
      selectedRFQForDeepDive: null,
      setSelectedRFQForDeepDive: jest.fn(),
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: jest.fn(),
      openRFQDeepDive: jest.fn(),
      activeBuyerAccount: null,
      buyerVendors: [],
      currentUserSession: null,
      setInitialSetupModalOpen: jest.fn(),
      initialSetupCompleted: true,
      isLoadingRFQs: false,
      isLoadingAIFeed: false,
      ...overrides,
    });
  };

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('renders syncing indicator while RFQs are loading', () => {
    mockStore({ isLoadingRFQs: true });
    render(
      <CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />
    );

    expect(screen.getByRole('navigation', { name: UI_STRINGS.buyerDashboard.pageTitle })).toBeInTheDocument();
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();
  });

  it('renders without syncing indicator when RFQs finish loading', () => {
    mockStore({ isLoadingRFQs: false });
    render(
      <CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />
    );

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });
});
