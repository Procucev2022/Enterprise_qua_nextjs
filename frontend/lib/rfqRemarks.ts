/**
 * Shared helper for dynamic display of RFQ-level commercial terms/remarks
 * and per-line-item remarks across RFQ details views.
 */

export interface RfqRemarksItemLike {
  itemName?: string | null;
  remarks?: string | null;
}

export interface RfqRemarksSourceLike {
  paymentTerms?: string | null;
  termsAndConditions?: string | null;
  remarks?: string | null;
  otherInformation?: string[] | string | null;
}

export interface RfqRemarkEntry {
  key: string;
  label: string;
  value: string;
}

export interface RfqRemarksDisplayState<T extends RfqRemarksItemLike = RfqRemarksItemLike> {
  itemsWithRemarks: Array<{ item: T; index: number; remark: string }>;
  showItemRemarksColumn: boolean;
  bottomEntries: RfqRemarkEntry[];
  showBottomRemarks: boolean;
}

export interface RfqRemarksLabels {
  paymentTerms: string;
  termsAndConditions: string;
  remarks: string;
  otherInformation: string;
}

const DEFAULT_LABELS: RfqRemarksLabels = {
  paymentTerms: 'Payment Terms',
  termsAndConditions: 'Terms & Conditions',
  remarks: 'Remarks',
  otherInformation: 'Other Information',
};

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeRemarkKey(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizeOtherInfo(value: RfqRemarksSourceLike['otherInformation']): string[] {
  const rawList = Array.isArray(value)
    ? value.map((entry) => cleanText(entry)).filter(Boolean)
    : (() => {
        const single = cleanText(value);
        return single ? [single] : [];
      })();
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const entry of rawList) {
    const key = entry.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(entry);
    }
  }
  return deduped;
}

/**
 * Computes the dynamic display state for all 4 cases:
 * 1. 0 RFQ-level details & 0 item remarks -> hide column AND hide bottom block.
 * 2. RFQ-level details only -> hide column; show bottom block.
 * 3. Only 1 line item has a remark -> hide column; include that single item remark in bottom block.
 * 4. 2+ line items have remarks -> show Remarks column; bottom block shows ONLY RFQ-level details.
 */
export function resolveRfqRemarksDisplay<T extends RfqRemarksItemLike>(
  rfq: RfqRemarksSourceLike | null | undefined,
  items: T[] | null | undefined,
  labels: RfqRemarksLabels = DEFAULT_LABELS
): RfqRemarksDisplayState<T> {
  const safeItems = Array.isArray(items) ? items : [];
  const itemsWithRemarks: Array<{ item: T; index: number; remark: string }> = [];

  safeItems.forEach((item, index) => {
    const remark = cleanText(item?.remarks);
    if (remark) {
      itemsWithRemarks.push({ item, index, remark });
    }
  });

  const allRowsShareIdenticalRemark =
    safeItems.length >= 2 &&
    itemsWithRemarks.length === safeItems.length &&
    itemsWithRemarks.every(
      (entry) => normalizeRemarkKey(entry.remark) === normalizeRemarkKey(itemsWithRemarks[0].remark)
    );

  const showItemRemarksColumn = itemsWithRemarks.length >= 2 && !allRowsShareIdenticalRemark;
  const bottomEntries: RfqRemarkEntry[] = [];

  const paymentTerms = cleanText(rfq?.paymentTerms);
  if (paymentTerms) {
    bottomEntries.push({ key: 'paymentTerms', label: labels.paymentTerms, value: paymentTerms });
  }

  const termsAndConditions = cleanText(rfq?.termsAndConditions);
  if (termsAndConditions) {
    bottomEntries.push({
      key: 'termsAndConditions',
      label: labels.termsAndConditions,
      value: termsAndConditions,
    });
  }

  const generalRemarks = cleanText(rfq?.remarks);
  if (generalRemarks) {
    bottomEntries.push({ key: 'remarks', label: labels.remarks, value: generalRemarks });
  }

  const otherInfo = normalizeOtherInfo(rfq?.otherInformation);
  if (otherInfo.length > 0) {
    bottomEntries.push({
      key: 'otherInformation',
      label: labels.otherInformation,
      value: otherInfo.join('\n'),
    });
  }

  if (allRowsShareIdenticalRemark) {
    const sharedRemark = itemsWithRemarks[0].remark;
    if (!generalRemarks || normalizeRemarkKey(generalRemarks) !== normalizeRemarkKey(sharedRemark)) {
      bottomEntries.push({
        key: generalRemarks ? 'hoisted-item-remarks' : 'remarks',
        label: labels.remarks,
        value: sharedRemark,
      });
    }
  } else if (itemsWithRemarks.length === 1) {
    const single = itemsWithRemarks[0];
    const itemName = cleanText(single.item?.itemName);
    const shortName = itemName.length > 40 ? `${itemName.slice(0, 37)}...` : itemName;
    const itemLabel = shortName
      ? `Item #${single.index + 1} (${shortName})`
      : `Item #${single.index + 1}`;
    bottomEntries.push({
      key: `item-remark-${single.index}`,
      label: itemLabel,
      value: single.remark,
    });
  }

  return {
    itemsWithRemarks,
    showItemRemarksColumn,
    bottomEntries,
    showBottomRemarks: bottomEntries.length > 0,
  };
}
