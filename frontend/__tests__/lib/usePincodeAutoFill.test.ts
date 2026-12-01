import { act, renderHook } from '@testing-library/react';
import { usePincodeAutoFill } from '@/lib/usePincodeAutoFill';
import { UI_STRINGS } from '@/lib/uiStrings';
import * as validationSchemas from '@/lib/validationSchemas';

jest.mock('@/lib/validationSchemas', () => {
  const actual = jest.requireActual('@/lib/validationSchemas');
  return {
    __esModule: true,
    ...actual,
    validatePincode: jest.fn(),
  };
});

const mockValidatePincode = validationSchemas.validatePincode as jest.Mock;

async function advanceDebounceAndFlush() {
  await act(async () => {
    jest.advanceTimersByTime(350);
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('usePincodeAutoFill', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sanitizes input, detects dummy and invalid-format pincodes, and resets state', () => {
    const onLocationResolved = jest.fn();
    const { result } = renderHook(() =>
      usePincodeAutoFill({
        initialFillLocationOnMatch: true,
        onLocationResolved,
      })
    );

    expect(result.current.pincode).toBe('');
    expect(result.current.pincodeError).toBeNull();
    expect(result.current.isPincodeVerified).toBe(false);

    act(() => {
      result.current.handlePincodeChange('56a00b3799');
    });
    expect(result.current.pincode).toBe('560037');
    expect(result.current.pincodeValidating).toBe(true);

    act(() => {
      result.current.resetPincode('', true);
    });
    expect(result.current.pincode).toBe('');
    expect(result.current.pincodeValidating).toBe(false);

    act(() => {
      result.current.handlePincodeChange('111111');
    });
    expect(result.current.pincodeError).toBe(UI_STRINGS.pincodeVerification.invalidDummyPincode);

    act(() => {
      result.current.setPincode('@@@@@@');
    });
    expect(result.current.pincodeError).toBe(UI_STRINGS.pincodeVerification.invalidPincodeFormat);

    act(() => {
      result.current.handlePincodeChange('560');
    });
    expect(result.current.pincodeError).toBeNull();
    expect(result.current.pincodeValidating).toBe(false);
  });

  it('auto-fills City and State in overwrite mode when a 6-digit pincode verifies', async () => {
    const onLocationResolved = jest.fn();
    mockValidatePincode.mockResolvedValueOnce({
      isValid: true,
      postOffices: [{ Name: 'Marathahalli', Pincode: '560037', District: 'Bangalore', State: 'Karnataka' }],
    });

    const { result } = renderHook(() =>
      usePincodeAutoFill({
        initialFillLocationOnMatch: true,
        onLocationResolved,
      })
    );

    act(() => {
      result.current.handlePincodeChange('560037');
    });

    await advanceDebounceAndFlush();

    expect(mockValidatePincode).toHaveBeenCalledWith('560037');
    expect(result.current.pincodeError).toBeNull();
    expect(result.current.pincodeValidating).toBe(false);
    expect(result.current.isPincodeVerified).toBe(true);
    expect(onLocationResolved).toHaveBeenCalledWith({ city: 'Bangalore', state: 'Karnataka' });
  });

  it('respects existing City/State in non-overwrite edit mode and fills blank fields only', async () => {
    const onLocationResolved = jest.fn();
    mockValidatePincode
      .mockResolvedValueOnce({
        isValid: true,
        postOffices: [{ Name: 'Kothrud', Pincode: '411038', District: 'Pune', State: 'Maharashtra' }],
      })
      .mockResolvedValueOnce({
        isValid: true,
        postOffices: [{ Name: 'Kothrud', Pincode: '411038', District: 'Pune', State: 'Maharashtra' }],
      });

    const { result, rerender } = renderHook(
      ({ city, state }) =>
        usePincodeAutoFill({
          initialPincode: '411038',
          initialFillLocationOnMatch: false,
          city,
          state,
          onLocationResolved,
        }),
      { initialProps: { city: 'Hadapsar', state: 'Maharashtra' } }
    );

    await advanceDebounceAndFlush();
    expect(onLocationResolved).not.toHaveBeenCalled();

    rerender({ city: '  ', state: '' });
    act(() => {
      result.current.resetPincode('411038', false);
    });
    await advanceDebounceAndFlush();
    expect(onLocationResolved).toHaveBeenCalledWith({ city: 'Pune', state: 'Maharashtra' });
  });

  it('handles unverified notice, invalid response, fallback message, rejection, and stale lookups', async () => {
    const onLocationResolved = jest.fn();
    let resolveStale: ((value: unknown) => void) | undefined;

    mockValidatePincode
      .mockResolvedValueOnce({ isValid: false, unverified: true, message: UI_STRINGS.pincodeVerification.unverified })
      .mockResolvedValueOnce({ isValid: false, message: UI_STRINGS.pincodeVerification.notFound })
      .mockResolvedValueOnce({ isValid: false })
      .mockRejectedValueOnce(new Error('network'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce({
        isValid: true,
        postOffices: [{ Name: 'Dadar', Pincode: '400014', District: 'Mumbai', State: 'Maharashtra' }],
      });

    const { result } = renderHook(() => usePincodeAutoFill({ onLocationResolved }));

    // Unverified
    act(() => result.current.handlePincodeChange('560034'));
    await advanceDebounceAndFlush();
    expect(result.current.pincodeError).toBeNull();
    expect(result.current.pincodeNotice).toBe(UI_STRINGS.pincodeVerification.unverifiedFillManually);

    // Invalid with server message
    act(() => result.current.handlePincodeChange('400799'));
    await advanceDebounceAndFlush();
    expect(result.current.pincodeError).toBe(UI_STRINGS.pincodeVerification.notFound);

    // Invalid fallback
    act(() => result.current.handlePincodeChange('400798'));
    await advanceDebounceAndFlush();
    expect(result.current.pincodeError).toBe(UI_STRINGS.pincodeVerification.invalidPincodeFallback);

    // Rejection
    act(() => result.current.handlePincodeChange('411001'));
    await advanceDebounceAndFlush();
    expect(result.current.pincodeError).toBeNull();
    expect(result.current.pincodeValidating).toBe(false);

    // Stale lookup ignored when pincode changes mid-flight
    act(() => result.current.handlePincodeChange('560037'));
    await act(async () => {
      jest.advanceTimersByTime(350);
    });
    act(() => result.current.handlePincodeChange('400014'));
    await advanceDebounceAndFlush();
    await act(async () => {
      resolveStale?.({
        isValid: true,
        postOffices: [{ Name: 'Marathahalli', Pincode: '560037', District: 'Bangalore', State: 'Karnataka' }],
      });
      await Promise.resolve();
    });

    expect(onLocationResolved).toHaveBeenCalledTimes(1);
    expect(onLocationResolved).toHaveBeenLastCalledWith({ city: 'Mumbai', state: 'Maharashtra' });
  });
});
