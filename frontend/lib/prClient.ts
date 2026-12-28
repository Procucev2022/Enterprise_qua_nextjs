import { authClient } from './authClient';

export type PrStatus =
  | 'Draft'
  | 'Submitted'
  | 'Pending Approval'
  | 'Partially Approved'
  | 'Approved'
  | 'Rejected'
  | 'Returned for Clarification'
  | 'Cancelled'
  | 'Converted to RFQ'
  | 'Partially Converted';

export interface PrItemInput {
  id?: string;
  itemCode?: string;
  itemDescription: string;
  specification: string;
  quantity: number;
  unit: string;
  estimatedUnitPrice: number;
  majorCategory?: string;
  minorCategory?: string;
}

export interface PrItem extends PrItemInput {
  id: string;
  prId: string;
  lineNumber: number;
  estimatedLineTotal: number;
  convertedQuantity: number;
  availableQuantity: number;
}

export interface PrApprovalLevel {
  id: string;
  levelNo: number;
  levelName: string;
  approverRole: string;
  approverEmail: string | null;
  approverName: string | null;
  status: 'Pending' | 'Approved' | 'Rejected' | 'Returned';
  comments: string;
  actedAt: string | null;
}

export interface PrRfqConversion {
  id: string;
  prItemId: string;
  rfqId: string;
  rfqNumber: string;
  convertedQuantity: number;
  convertedBy: string;
  createdAt: string;
}

export interface PurchaseRequisition {
  id: string;
  prNumber: string;
  buyerAccountId: string;
  requesterName: string;
  requesterEmail: string;
  department: string;
  plantLocation: string;
  costCentre: string;
  purchaseCategory: string;
  requiredDeliveryDate: string;
  justification: string;
  estimatedTotal: number;
  status: PrStatus;
  currentLevel: number;
  approvalRoute: Array<{ levelNo: number; levelName: string; approverRole: string }>;
  submittedAt: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  items?: PrItem[];
  approvals?: PrApprovalLevel[];
  conversions?: PrRfqConversion[];
}

function authHeaders(): HeadersInit {
  const token = authClient.getToken();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function requestPr<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { ...authHeaders(), ...(init?.headers || {}) },
    cache: 'no-store',
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) {
    throw new Error(json?.error || `Request failed (${res.status})`);
  }
  return json.data as T;
}

export const prClient = {
  list(params?: { status?: string; plant?: string; search?: string; mine?: boolean }) {
    const q = new URLSearchParams();
    if (params?.status) q.set('status', params.status);
    if (params?.plant) q.set('plant', params.plant);
    if (params?.search) q.set('search', params.search);
    if (params?.mine) q.set('mine', 'true');
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return requestPr<PurchaseRequisition[]>(`/api/pr${suffix}`);
  },
  get(id: string) {
    return requestPr<PurchaseRequisition>(`/api/pr/${encodeURIComponent(id)}`);
  },
  create(payload: Record<string, unknown>) {
    return requestPr<PurchaseRequisition>('/api/pr', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  update(id: string, payload: Record<string, unknown>) {
    return requestPr<PurchaseRequisition>(`/api/pr/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },
  submit(id: string) {
    return requestPr<PurchaseRequisition>(`/api/pr/${encodeURIComponent(id)}/submit`, { method: 'POST' });
  },
  approve(id: string, comments = '') {
    return requestPr<PurchaseRequisition>(`/api/pr/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify({ comments }),
    });
  },
  reject(id: string, reason: string) {
    return requestPr<PurchaseRequisition>(`/api/pr/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },
  returnForClarification(id: string, reason: string) {
    return requestPr<PurchaseRequisition>(`/api/pr/${encodeURIComponent(id)}/return`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },
  cancel(id: string) {
    return requestPr<PurchaseRequisition>(`/api/pr/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
  },
  convertToRfq(id: string, payload: Record<string, unknown>) {
    return requestPr<{ pr: PurchaseRequisition; rfqNumber: string; rfqId: string }>(`/api/pr/${encodeURIComponent(id)}/convert-to-rfq`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
};
