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

  it('portals to document.body with fixed viewport-clamped position, auto-focus, visible caret, and outside-click dismissal', () => {
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });

    const onChange = jest.fn();
    render(
      <ExpandableCellInput
        label="Item Description"
        value="Air curtains"
        onChange={onChange}
        placeholder="e.g. Centrifugal water pump"
      />
    );

    const inlineInput = screen.getByLabelText('Item Description') as HTMLInputElement;
    expect(inlineInput.style.textIndent).toBe('0px');
    expect(inlineInput.className).toContain('caret-[#0F172A]');

    const anchor = inlineInput.parentElement as HTMLElement;
    const rectSpy = jest.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({
      top: 520,
      bottom: 552,
      left: 700,
      right: 880,
      width: 180,
      height: 32,
      x: 700,
      y: 520,
      toJSON: () => ({}),
    });

    fireEvent.click(inlineInput);

    const popover = screen.getByTestId('expanded-cell-popover');
    expect(popover.parentElement).toBe(document.body);
    expect(popover.style.position).toBe('fixed');
    expect(popover.style.zIndex).toBe('9999');
    // Clamped inside 800x600 viewport (800 - 384 - 8 = 408; 600 - 176 - 8 = 416)
    expect(popover.style.left).toBe('408px');
    expect(popover.style.top).toBe('416px');
    expect(popover.style.width).toBe('384px');

    const expandedBox = screen.getByLabelText('Item Description (expanded)') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(expandedBox);
    expect(expandedBox.style.caretColor).toBe('#0F172A');
    expect(expandedBox.style.textIndent).toBe('0px');

    // Focus moving into popover (Done button) keeps popover open
    const doneBtn = screen.getByRole('button', { name: /Done/i });
    fireEvent.blur(anchor, { relatedTarget: doneBtn });
    expect(screen.getByTestId('expanded-cell-popover')).toBeInTheDocument();

    // Update rect with offsetHeight > 0 on scroll/resize
    Object.defineProperty(popover, 'offsetHeight', { configurable: true, value: 220 });
    rectSpy.mockReturnValue({
      top: 100,
      bottom: 132,
      left: 40,
      right: 220,
      width: 180,
      height: 32,
      x: 40,
      y: 100,
      toJSON: () => ({}),
    });
    fireEvent.scroll(window);
    expect(popover.style.top).toBe('100px');
    expect(popover.style.left).toBe('40px');

    // Clicking inside popover does not dismiss; clicking outside dismisses
    fireEvent.mouseDown(expandedBox);
    expect(screen.getByTestId('expanded-cell-popover')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('expanded-cell-popover')).not.toBeInTheDocument();

    // Dark mode omits light inline caretColor override
    document.documentElement.classList.add('dark');
    fireEvent.click(inlineInput);
    const darkExpandedBox = screen.getByLabelText('Item Description (expanded)') as HTMLTextAreaElement;
    expect(darkExpandedBox.style.caretColor).toBe('');
    document.documentElement.classList.remove('dark');

    rectSpy.mockRestore();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
  });
});
