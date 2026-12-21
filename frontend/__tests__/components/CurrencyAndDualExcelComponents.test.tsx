import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import CurrencySelectorFields from '@/app/components/CurrencySelectorFields';
import DualExcelDownloadMenu from '@/app/components/DualExcelDownloadMenu';

describe('CurrencySelectorFields & DualExcelDownloadMenu', () => {
  it('handles preset selection, Others custom fields, validation messages, and backspace reset', () => {
    const onCurrencyChange = jest.fn();
    const onCurrencyNameChange = jest.fn();

    const { rerender } = render(
      <CurrencySelectorFields
        selectId="test-cur"
        currency="INR"
        currencyName=""
        label="Currency"
        othersOptionLabel="Others"
        nameLabel="Currency Name"
        namePlaceholder="e.g. Japanese Yen"
        codeLabel="Currency Code"
        codePlaceholder="e.g. JPY"
        onCurrencyChange={onCurrencyChange}
        onCurrencyNameChange={onCurrencyNameChange}
      />
    );

    const select = screen.getByLabelText('Currency') as HTMLSelectElement;
    expect(select.value).toBe('INR');
    expect(screen.queryByLabelText(/Currency Name/i)).not.toBeInTheDocument();

    fireEvent.change(select, { target: { value: 'OTHERS' } });
    expect(onCurrencyChange).toHaveBeenCalledWith('OTHERS');
    expect(onCurrencyNameChange).toHaveBeenCalledWith('');

    rerender(
      <CurrencySelectorFields
        selectId="test-cur"
        currency="OTHERS"
        currencyName=""
        label="Currency"
        othersOptionLabel="Others"
        nameLabel="Currency Name"
        namePlaceholder="e.g. Japanese Yen"
        codeLabel="Currency Code"
        codePlaceholder="e.g. JPY"
        currencyError="Code required"
        currencyNameError="Name required"
        onCurrencyChange={onCurrencyChange}
        onCurrencyNameChange={onCurrencyNameChange}
      />
    );

    expect(screen.getByText('Code required')).toBeInTheDocument();
    expect(screen.getByText('Name required')).toBeInTheDocument();

    const nameInput = screen.getByLabelText(/Currency Name/i) as HTMLInputElement;
    const codeInput = screen.getByLabelText(/Currency Code/i) as HTMLInputElement;
    expect(codeInput.value).toBe('');

    fireEvent.change(nameInput, { target: { value: 'Singapore Dollar' } });
    expect(onCurrencyNameChange).toHaveBeenCalledWith('Singapore Dollar');

    fireEvent.change(codeInput, { target: { value: 'sgd' } });
    expect(onCurrencyChange).toHaveBeenCalledWith('SGD');

    fireEvent.change(codeInput, { target: { value: '' } });
    expect(onCurrencyChange).toHaveBeenCalledWith('OTHERS');

    fireEvent.change(select, { target: { value: 'USD' } });
    expect(onCurrencyChange).toHaveBeenCalledWith('USD');

    rerender(
      <CurrencySelectorFields
        selectId="test-cur-empty"
        currency=""
        label="Currency"
        othersOptionLabel="Others"
        nameLabel="Currency Name"
        namePlaceholder="e.g. Japanese Yen"
        codeLabel="Currency Code"
        codePlaceholder="e.g. JPY"
        onCurrencyChange={onCurrencyChange}
        onCurrencyNameChange={onCurrencyNameChange}
      />
    );
    expect((screen.getByLabelText(/Currency Code/i) as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opens dual Excel menu, triggers Format 1 and Format 2, and closes on outside click', () => {
    const onItemWise = jest.fn();
    const onRfqLevel = jest.fn();

    render(
      <div>
        <button type="button">Outside</button>
        <DualExcelDownloadMenu
          buttonLabel="Export Excel"
          itemWiseLabel="Format 1"
          rfqLevelLabel="Format 2"
          onSelectItemWise={onItemWise}
          onSelectRfqLevel={onRfqLevel}
        />
      </div>
    );

    const trigger = screen.getByRole('button', { name: /Export Excel/i });
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    fireEvent.mouseDown(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Format 1' }));
    expect(onItemWise).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Format 2' }));
    expect(onRfqLevel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});
