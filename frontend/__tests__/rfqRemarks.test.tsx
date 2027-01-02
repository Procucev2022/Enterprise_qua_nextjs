import { resolveRfqRemarksDisplay } from '@/lib/rfqRemarks';
import { lineItemsToCsv } from '@/app/buyer/rfq-details';
import type { ExtractedEntity } from '@/lib/types';

function makeItem(index: number, remarks?: string | null): ExtractedEntity {
  return {
    id: `item-${index}`,
    itemName: `ITEM ${index}`,
    quantity: 10,
    unit: 'Nos',
    targetDate: '2027-01-25',
    technicalSpecs: `Spec ${index}`,
    confidence: 95,
    category: 'Hardware',
    majorCategory: 'IT',
    minorCategory: 'Hardware',
    ...(remarks !== undefined ? { remarks } : {}),
  };
}

describe('resolveRfqRemarksDisplay — all 4 dynamic cases', () => {
  it('Case 1: 0 RFQ-level details & 0 item remarks hides column and bottom block', () => {
    const items = [makeItem(1), makeItem(2)];
    const state = resolveRfqRemarksDisplay({}, items);
    expect(state.showItemRemarksColumn).toBe(false);
    expect(state.showBottomRemarks).toBe(false);
    expect(state.bottomEntries).toEqual([]);
  });

  it('Case 2: RFQ-level details only hides column and shows bottom block', () => {
    const items = [makeItem(1), makeItem(2)];
    const state = resolveRfqRemarksDisplay(
      {
        paymentTerms: 'Net 30',
        termsAndConditions: '1 year warranty',
        remarks: 'Deliver to Gate 2',
        otherInformation: ['GST extra', 'gst extra', 'Sample before dispatch'],
      },
      items
    );
    expect(state.showItemRemarksColumn).toBe(false);
    expect(state.showBottomRemarks).toBe(true);
    expect(state.bottomEntries.map((e) => e.key)).toEqual([
      'paymentTerms',
      'termsAndConditions',
      'remarks',
      'otherInformation',
    ]);
    expect(state.bottomEntries[3].value).toBe('GST extra\nSample before dispatch');
  });

  it('Case 3: exactly 1 line item remark hides column and shows it in bottom block with item reference', () => {
    const items = [makeItem(1), makeItem(2), makeItem(3, 'Urgent delivery')];
    const state = resolveRfqRemarksDisplay({ paymentTerms: '50% advance' }, items);
    expect(state.showItemRemarksColumn).toBe(false);
    expect(state.showBottomRemarks).toBe(true);
    expect(state.bottomEntries).toHaveLength(2);
    expect(state.bottomEntries[1]).toEqual({
      key: 'item-remark-2',
      label: 'Item #3 (ITEM 3)',
      value: 'Urgent delivery',
    });
  });

  it('Case 4: 2+ line item remarks shows Remarks column and keeps only RFQ-level details at bottom', () => {
    const items = [
      makeItem(1, 'Urgent'),
      makeItem(2),
      makeItem(3, 'Only Siemens make'),
      makeItem(4, 'Partial lot ok'),
      makeItem(5, 'Sample required'),
      makeItem(6, 'Test cert needed'),
    ];
    const state = resolveRfqRemarksDisplay({ paymentTerms: 'Net 45' }, items);
    expect(state.showItemRemarksColumn).toBe(true);
    expect(state.itemsWithRemarks).toHaveLength(5);
    expect(state.showBottomRemarks).toBe(true);
    expect(state.bottomEntries).toEqual([
      { key: 'paymentTerms', label: 'Payment Terms', value: 'Net 45' },
    ]);
  });

  it('truncates long item names cleanly in single-item bottom entry and handles string otherInformation', () => {
    const longItem = {
      ...makeItem(1, 'Check dimension'),
      itemName: 'VERY LONG INDUSTRIAL CONTROL PANEL DESCRIPTION FOR FACTORY FLOOR',
    };
    const state = resolveRfqRemarksDisplay({ otherInformation: 'Single note' }, [longItem]);
    expect(state.bottomEntries[0]).toEqual({
      key: 'otherInformation',
      label: 'Other Information',
      value: 'Single note',
    });
    expect(state.bottomEntries[1].label).toContain('...');
  });

  it('hoists identical all-row remarks once into bottomEntries and hides the Remarks column', () => {
    const items = [
      makeItem(1, 'Deliver   to  Gate 2'),
      makeItem(2, 'deliver to gate 2'),
      makeItem(3, '  Deliver to Gate 2  '),
    ];
    const state = resolveRfqRemarksDisplay({}, items);
    expect(state.showItemRemarksColumn).toBe(false);
    expect(state.showBottomRemarks).toBe(true);
    expect(state.bottomEntries).toEqual([
      { key: 'remarks', label: 'Remarks', value: 'Deliver   to  Gate 2' },
    ]);

    const deduped = resolveRfqRemarksDisplay({ remarks: 'deliver to gate 2' }, items);
    expect(deduped.showItemRemarksColumn).toBe(false);
    expect(deduped.bottomEntries).toEqual([
      { key: 'remarks', label: 'Remarks', value: 'deliver to gate 2' },
    ]);

    const distinctHeader = resolveRfqRemarksDisplay({ remarks: 'Payment Net 30' }, items);
    expect(distinctHeader.showItemRemarksColumn).toBe(false);
    expect(distinctHeader.bottomEntries).toEqual([
      { key: 'remarks', label: 'Remarks', value: 'Payment Net 30' },
      { key: 'hoisted-item-remarks', label: 'Remarks', value: 'Deliver   to  Gate 2' },
    ]);
  });
});

describe('lineItemsToCsv — dynamic Remarks column', () => {
  it('omits Remarks column when no line items have remarks', () => {
    const csv = lineItemsToCsv([makeItem(1), makeItem(2)]);
    const header = csv.split('\n')[0];
    expect(header).not.toContain('Remarks');
  });

  it('includes Remarks column when at least one line item has remarks', () => {
    const csv = lineItemsToCsv([makeItem(1, 'Urgent'), makeItem(2)]);
    const lines = csv.split('\n');
    expect(lines[0]).toContain('"Remarks"');
    expect(lines[1]).toContain('"Urgent"');
    expect(lines[2].endsWith('""')).toBe(true);
  });
});
