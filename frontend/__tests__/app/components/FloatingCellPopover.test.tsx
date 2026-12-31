import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import FloatingCellPopover from '@/app/components/FloatingCellPopover';

describe('FloatingCellPopover', () => {
  it('opens on hover, renders full text and secondary label in document.body portal, and closes on leave', () => {
    render(
      <div style={{ overflow: 'hidden' }}>
        <FloatingCellPopover
          fullText="Line 1: IP Phone PoE Gigabit\nLine 2: HD Voice"
          secondaryLabel="Make: Cisco"
          ariaLabel="Specs for Phone"
        >
          <span>Truncated preview</span>
        </FloatingCellPopover>
      </div>
    );

    const trigger = screen.getByLabelText('Specs for Phone');
    expect(screen.queryByTestId('floating-cell-popover')).not.toBeInTheDocument();

    fireEvent.mouseEnter(trigger);
    const popover = screen.getByTestId('floating-cell-popover');
    expect(popover).toBeInTheDocument();
    expect(popover.parentElement).toBe(document.body);
    expect(popover).toHaveTextContent('Line 1: IP Phone PoE Gigabit');
    expect(popover).toHaveTextContent('Make: Cisco');

    fireEvent.mouseLeave(trigger);
    expect(screen.queryByTestId('floating-cell-popover')).not.toBeInTheDocument();
  });

  it('opens on keyboard focus, closes on blur, and supports click-to-toggle + Escape dismissal', () => {
    render(
      <FloatingCellPopover fullText="Full specification text" ariaLabel="Specs trigger">
        <span>Preview</span>
      </FloatingCellPopover>
    );

    const trigger = screen.getByLabelText('Specs trigger');
    fireEvent.focus(trigger);
    expect(screen.getByTestId('floating-cell-popover')).toBeInTheDocument();

    fireEvent.blur(trigger);
    expect(screen.queryByTestId('floating-cell-popover')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByTestId('floating-cell-popover')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('floating-cell-popover')).not.toBeInTheDocument();
  });

  it('flips upward when near the bottom of the viewport and dismisses on scroll/resize', () => {
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 400 });
    try {
      render(
        <FloatingCellPopover fullText="Bottom row spec" ariaLabel="Bottom specs">
          <span>Bottom preview</span>
        </FloatingCellPopover>
      );
      const trigger = screen.getByLabelText('Bottom specs');
      jest.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        top: 360,
        bottom: 390,
        left: 20,
        right: 200,
        width: 180,
        height: 30,
        x: 20,
        y: 360,
        toJSON: () => ({}),
      });

      fireEvent.mouseEnter(trigger);
      const popover = screen.getByTestId('floating-cell-popover');
      expect(popover).toHaveAttribute('data-placement', 'above');

      fireEvent.scroll(window);
      expect(screen.queryByTestId('floating-cell-popover')).not.toBeInTheDocument();

      fireEvent.mouseEnter(trigger);
      expect(screen.getByTestId('floating-cell-popover')).toBeInTheDocument();
      fireEvent.resize(window);
      expect(screen.queryByTestId('floating-cell-popover')).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight });
    }
  });

  it('does not open popover when text is empty', () => {
    render(
      <FloatingCellPopover fullText="">
        <span>—</span>
      </FloatingCellPopover>
    );
    fireEvent.mouseEnter(screen.getByText('—'));
    fireEvent.click(screen.getByText('—'));
    expect(screen.queryByTestId('floating-cell-popover')).not.toBeInTheDocument();
  });
});
