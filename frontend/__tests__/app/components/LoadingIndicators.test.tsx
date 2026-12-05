import React from 'react';
import { render, screen } from '@testing-library/react';
import {
  LoadingState,
  LoadingTableRow,
  LoadingValue,
  SyncingIndicator,
} from '@/app/components/LoadingIndicators';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_SIZES, LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

const LOADING = UI_STRINGS.loadingStates;

describe('app/components/LoadingIndicators.tsx', () => {
  describe('LoadingValue', () => {
    test('shows a labelled spinner instead of the value while it is still loading', () => {
      render(<LoadingValue loading>{0}</LoadingValue>);

      const spinner = screen.getByRole('img', { name: LOADING.value });
      expect(spinner).toHaveAttribute('title', LOADING.value);
      expect(spinner).toHaveAttribute('data-testid', LOADING_INDICATOR_TEST_IDS.value);
      // The placeholder zero is not rendered, so it cannot be mistaken for a real count.
      expect(screen.queryByText('0')).not.toBeInTheDocument();

      const icon = spinner.querySelector('svg');
      expect(icon).toHaveClass('animate-spin');
      expect(icon).toHaveAttribute('aria-hidden', 'true');
      expect(icon).toHaveAttribute('width', String(LOADING_INDICATOR_SIZES.value));
    });

    test('renders the value unchanged once loading has finished', () => {
      render(
        <LoadingValue loading={false}>
          <span>{LOADING.messages.rfqs}</span>
        </LoadingValue>
      );

      expect(screen.getByText(LOADING.messages.rfqs)).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    });

    test('accepts a custom label, size, class and test id', () => {
      render(
        <LoadingValue
          loading
          label={LOADING.messages.credits}
          size={24}
          className="text-indigo-500"
          testId="kpi-loading"
        />
      );

      const spinner = screen.getByTestId('kpi-loading');
      expect(spinner).toHaveAccessibleName(LOADING.messages.credits);
      expect(spinner).toHaveAttribute('title', LOADING.messages.credits);
      expect(spinner).toHaveClass('inline-flex', 'text-indigo-500');
      expect(spinner.querySelector('svg')).toHaveAttribute('width', '24');
    });
  });

  describe('LoadingState', () => {
    test('announces the default fetching message with a spinner', () => {
      render(<LoadingState />);

      const status = screen.getByRole('status');
      expect(status).toHaveAttribute('aria-live', 'polite');
      expect(status).toHaveAttribute('data-testid', LOADING_INDICATOR_TEST_IDS.state);
      expect(status).toHaveTextContent(LOADING.fetching);
      expect(status).toHaveClass('py-10');
      const icon = status.querySelector('svg');
      expect(icon).toHaveClass('animate-spin');
      expect(icon).toHaveAttribute('width', String(LOADING_INDICATOR_SIZES.block));
    });

    test('uses a compact layout with the compact icon size', () => {
      render(<LoadingState compact message={LOADING.messages.vendors} />);

      const status = screen.getByRole('status');
      expect(status).toHaveTextContent(LOADING.messages.vendors);
      expect(status).toHaveClass('py-4');
      expect(status).not.toHaveClass('py-10');
      expect(status.querySelector('svg')).toHaveAttribute('width', String(LOADING_INDICATOR_SIZES.compact));
    });

    test('accepts an explicit size, extra classes and a test id', () => {
      render(<LoadingState size={30} className="min-h-[200px]" testId="chart-loading" />);

      const status = screen.getByTestId('chart-loading');
      expect(status).toHaveClass('min-h-[200px]');
      expect(status.querySelector('svg')).toHaveAttribute('width', '30');
    });
  });

  describe('LoadingTableRow', () => {
    test('spans every column with a compact loading message', () => {
      render(
        <table>
          <tbody>
            <LoadingTableRow colSpan={7} message={LOADING.messages.rfqs} />
          </tbody>
        </table>
      );

      const row = screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow);
      const cell = row.querySelector('td');
      expect(cell).toHaveAttribute('colspan', '7');
      expect(screen.getByRole('status')).toHaveTextContent(LOADING.messages.rfqs);
      expect(screen.getByRole('status')).toHaveClass('py-4');
    });

    test('falls back to the default message and accepts a custom test id', () => {
      render(
        <table>
          <tbody>
            <LoadingTableRow colSpan={3} testId="tasks-loading-row" />
          </tbody>
        </table>
      );

      expect(screen.getByTestId('tasks-loading-row')).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent(LOADING.fetching);
    });
  });

  describe('SyncingIndicator', () => {
    test('renders nothing when no refresh is in flight', () => {
      const { container } = render(<SyncingIndicator active={false} />);

      expect(container).toBeEmptyDOMElement();
    });

    test('shows a spinning sync icon with the default label while refreshing', () => {
      render(<SyncingIndicator active />);

      const badge = screen.getByRole('status');
      expect(badge).toHaveAttribute('data-testid', LOADING_INDICATOR_TEST_IDS.syncing);
      expect(badge).toHaveTextContent(LOADING.syncing);
      const icon = badge.querySelector('svg');
      expect(icon).toHaveClass('animate-spin');
      expect(icon).toHaveAttribute('width', String(LOADING_INDICATOR_SIZES.syncing));
    });

    test('accepts a custom label, layout classes and a test id', () => {
      render(<SyncingIndicator active label={LOADING.messages.metrics} className="ml-2" testId="dashboard-sync" />);

      const badge = screen.getByTestId('dashboard-sync');
      expect(badge).toHaveTextContent(LOADING.messages.metrics);
      expect(badge).toHaveClass('ml-2');
    });
  });
});
