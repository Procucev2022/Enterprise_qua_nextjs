import { render, screen } from '@testing-library/react';
import PincodeNotice from '@/app/components/PincodeNotice';
import { UI_STRINGS } from '@/lib/uiStrings';

describe('PincodeNotice', () => {
  it('announces the notice as a status message, not as an error', () => {
    render(<PincodeNotice message={UI_STRINGS.pincodeVerification.unverified} />);

    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(UI_STRINGS.pincodeVerification.unverified);
    expect(notice).toHaveClass('text-amber-700');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([null, undefined, ''])('renders nothing when the message is %p', (message) => {
    const { container } = render(<PincodeNotice message={message} />);

    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when no message prop is passed', () => {
    const { container } = render(<PincodeNotice />);

    expect(container).toBeEmptyDOMElement();
  });
});
