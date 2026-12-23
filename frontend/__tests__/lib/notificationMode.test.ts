import {
  createEmptyManualRFQForm,
  toRFQCreatePayload,
  resolveClientVendorLimitPerCategory,
  resolveMode3AutoPoolLimit,
} from '../../lib/manualRfqModel';

describe('Buyer RFQ Notification Timing Mode (Normal Mode / Fast Mode)', () => {
  const buildValidForm = (sourcingMode: 'mode_0' | 'mode_1' | 'mode_2' | 'mode_3', notificationMode?: 'normal' | 'fast') => {
    const form = createEmptyManualRFQForm();
    form.title = 'Industrial Safety Gloves';
    form.deliveryLocation = 'Pune, Maharashtra';
    form.deliveryPincode = '411001';
    form.targetDeliveryDate = '2027-01-15';
    form.sourcingMode = sourcingMode;
    if (notificationMode) form.notificationMode = notificationMode;
    form.lineItems[0] = {
      ...form.lineItems[0],
      itemName: 'Safety Gloves',
      quantity: 10,
      unit: 'Nos',
      technicalSpecs: 'Cut resistant',
      majorCategory: 'Safety & PPE',
      minorCategory: 'Hand Protection',
    };
    return form;
  };

  test('defaults notificationMode to normal', () => {
    const form = createEmptyManualRFQForm();
    expect(form.notificationMode).toBe('normal');
  });

  test.each(['mode_1', 'mode_2', 'mode_3'] as const)('preserves fast mode for %s', (mode) => {
    const payload = toRFQCreatePayload(buildValidForm(mode, 'fast'));
    expect(payload.notificationMode).toBe('fast');
  });

  test('forces normal mode for mode_0 even if fast was set', () => {
    const payload = toRFQCreatePayload(buildValidForm('mode_0', 'fast'));
    expect(payload.notificationMode).toBe('normal');
  });

  test('resolves Express Mode 10-vendor-per-line-item limits', () => {
    expect(resolveClientVendorLimitPerCategory('mode_1', 'fast', 25)).toBe(10);
    expect(resolveClientVendorLimitPerCategory('mode_1', 'normal', 25)).toBe(25);
    expect(resolveClientVendorLimitPerCategory('mode_0', 'fast', 25)).toBe(25);

    expect(resolveMode3AutoPoolLimit('fast', 2, 50)).toBe(20);
    expect(resolveMode3AutoPoolLimit('normal', 2, 50)).toBe(50);
  });
});
