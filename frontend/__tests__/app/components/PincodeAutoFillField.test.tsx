import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import PincodeAutoFillField from '@/app/components/PincodeAutoFillField';
import { UI_STRINGS } from '@/lib/uiStrings';

describe('PincodeAutoFillField', () => {
  it('renders checking, valid, invalid, error, and fallback notice states', () => {
    const onChange = jest.fn();

    const { rerender } = render(
      <PincodeAutoFillField
        inputId="test-pincode"
        required={true}
        uppercaseLabel={true}
        value="560037"
        onChange={onChange}
        validating={true}
        verified={false}
        error={null}
        notice={null}
      />
    );

    const input = screen.getByLabelText(/Pincode/i);
    expect(screen.getByText(UI_STRINGS.pincodeVerification.checking)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '560038' } });
    expect(onChange).toHaveBeenCalledWith('560038');

    rerender(
      <PincodeAutoFillField
        inputId="test-pincode"
        value="560037"
        onChange={onChange}
        validating={false}
        verified={true}
        error={null}
        notice={null}
      />
    );
    expect(screen.getByText(UI_STRINGS.pincodeVerification.validBadge)).toBeInTheDocument();

    rerender(
      <PincodeAutoFillField
        inputId="test-pincode"
        labelClassName="custom-label"
        inputClassName="custom-input"
        value="111111"
        onChange={onChange}
        validating={false}
        verified={false}
        error={UI_STRINGS.pincodeVerification.invalidDummyPincode}
        notice={UI_STRINGS.pincodeVerification.unverifiedFillManually}
      />
    );
    expect(screen.getByText(UI_STRINGS.pincodeVerification.invalidBadge)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.pincodeVerification.invalidDummyPincode)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.pincodeVerification.unverifiedFillManually)).toBeInTheDocument();

    // Short (< 6 chars) suppresses 6-digit error/notice display
    rerender(
      <PincodeAutoFillField
        inputId="test-pincode"
        value="111"
        onChange={onChange}
        validating={false}
        verified={false}
        error={UI_STRINGS.pincodeVerification.invalidPincodeFormat}
        notice={UI_STRINGS.pincodeVerification.unverifiedFillManually}
      />
    );
    expect(screen.queryByText(UI_STRINGS.pincodeVerification.invalidBadge)).not.toBeInTheDocument();
  });
});

