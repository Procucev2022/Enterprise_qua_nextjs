import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import ExpandableCellInput from '@/app/components/ExpandableCellInput';

describe('ExpandableCellInput', () => {
  it('renders an inline input and pops up a larger rectangular textarea on click/focus', () => {
    const onChange = jest.fn();
    render(
      <ExpandableCellInput
        label="Specification"
        value="PVC Length 18000 mm, Grade A, reinforced"
        onChange={onChange}
        placeholder="e.g. SS316 impeller"
        required
        invalid
      />
    );

    const inlineInput = screen.getByLabelText('Specification');
    expect(inlineInput).toHaveAttribute('title', 'PVC Length 18000 mm, Grade A, reinforced');
    expect(inlineInput).toHaveAttribute('aria-required', 'true');
    expect(inlineInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByTestId('expanded-cell-popover')).not.toBeInTheDocument();

    fireEvent.click(inlineInput);
    expect(screen.getByTestId('expanded-cell-popover')).toBeInTheDocument();

    const expandedBox = screen.getByLabelText('Specification (expanded)');
    fireEvent.change(expandedBox, { target: { value: 'Updated long specification text' } });
    expect(onChange).toHaveBeenCalledWith('Updated long specification text');

    fireEvent.click(screen.getByRole('button', { name: /Done/i }));
    expect(screen.queryByTestId('expanded-cell-popover')).not.toBeInTheDocument();
  });

  it('closes the expanded box on Escape or blur outside, and supports inline typing', () => {
    const onChange = jest.fn();
    render(
      <div>
        <ExpandableCellInput label="Item Description" value="" onChange={onChange} />
        <button type="button">Outside</button>
      </div>
    );

    const inlineInput = screen.getByLabelText('Item Description');
    fireEvent.change(inlineInput, { target: { value: 'Conveyor Belt' } });
    expect(onChange).toHaveBeenCalledWith('Conveyor Belt');

    fireEvent.focus(inlineInput);
    const expandedBox = screen.getByLabelText('Item Description (expanded)');
    fireEvent.keyDown(expandedBox, { key: 'a' });
    expect(screen.getByTestId('expanded-cell-popover')).toBeInTheDocument();

    fireEvent.keyDown(expandedBox, { key: 'Escape' });
    expect(screen.queryByTestId('expanded-cell-popover')).not.toBeInTheDocument();

    fireEvent.focus(inlineInput);
    expect(screen.getByTestId('expanded-cell-popover')).toBeInTheDocument();
    const wrapper = inlineInput.parentElement!;
    fireEvent.blur(wrapper, { relatedTarget: screen.getByRole('button', { name: 'Outside' }) });
    expect(screen.queryByTestId('expanded-cell-popover')).not.toBeInTheDocument();
  });
});
