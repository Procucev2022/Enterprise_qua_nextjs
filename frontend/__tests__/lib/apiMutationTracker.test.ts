import { API_MUTATION_TRACKING_EXEMPT_PATHS, ROUTE_DATA_FRESH_MS } from '@/lib/constants';
import {
  getSettledApiWrites,
  isApiMutationRequest,
  isRouteDataFresh,
  recordApiMutation,
  startRouteDataLoad,
} from '@/lib/apiMutationTracker';

describe('apiMutationTracker', () => {
  describe('isApiMutationRequest', () => {
    test('treats reads as read-only, whatever the case of the method', () => {
      expect(isApiMutationRequest('/api/rfqs')).toBe(false);
      expect(isApiMutationRequest('/api/rfqs', {})).toBe(false);
      expect(isApiMutationRequest('/api/rfqs', { method: 'get' })).toBe(false);
      expect(isApiMutationRequest('/api/rfqs', { method: 'HEAD' })).toBe(false);
      expect(isApiMutationRequest('/api/rfqs', { method: 'OPTIONS' })).toBe(false);
    });

    test('treats every other method as a write', () => {
      for (const method of ['POST', 'put', 'PATCH', 'DELETE']) {
        expect(isApiMutationRequest('/api/rfqs/RFQ-1', { method })).toBe(true);
      }
    });

    test('ignores the log beacons and the vendor heartbeat, with or without a query string', () => {
      for (const path of API_MUTATION_TRACKING_EXEMPT_PATHS) {
        expect(isApiMutationRequest(path, { method: 'POST' })).toBe(false);
        expect(isApiMutationRequest(`${path}?source=test`, { method: 'POST' })).toBe(false);
      }
      // Only the exact exempt paths and exempt patterns are skipped.
      expect(isApiMutationRequest('/api/notifications/notif-123/read', { method: 'PATCH' })).toBe(false);
      expect(isApiMutationRequest('/api/user-preferences/theme_mode', { method: 'PUT' })).toBe(false);
      expect(isApiMutationRequest('/api/approvals/appr-42/send-otp', { method: 'POST' })).toBe(false);
      expect(isApiMutationRequest('/api/rfqs/RFQ-1/quote-attachments', { method: 'POST' })).toBe(false);
      expect(isApiMutationRequest('/api/logs/archive', { method: 'POST' })).toBe(true);
    });
  });

  describe('isRouteDataFresh', () => {
    test('a collection that has not loaded is never fresh', () => {
      expect(isRouteDataFresh({}, 'rfqs')).toBe(false);
    });

    test('a load stays fresh until ROUTE_DATA_FRESH_MS after its request started', () => {
      const loads = { rfqs: startRouteDataLoad(1_000) };
      expect(isRouteDataFresh(loads, 'rfqs', 1_000)).toBe(true);
      expect(isRouteDataFresh(loads, 'rfqs', 1_000 + ROUTE_DATA_FRESH_MS - 1)).toBe(true);
      expect(isRouteDataFresh(loads, 'rfqs', 1_000 + ROUTE_DATA_FRESH_MS)).toBe(false);
    });

    test('a write that settles after the load started makes it stale, even within the same millisecond', () => {
      const now = Date.now();
      const loads = { aiFeed: startRouteDataLoad(now) };
      recordApiMutation();
      expect(isRouteDataFresh(loads, 'aiFeed', now)).toBe(false);

      // A load that starts after the write settled is fresh again.
      expect(isRouteDataFresh({ aiFeed: startRouteDataLoad(now) }, 'aiFeed', now)).toBe(true);
    });

    test('uses the current time by default and checks only the collection asked about', () => {
      const before = getSettledApiWrites();
      recordApiMutation();
      expect(getSettledApiWrites()).toBe(before + 1);
      const loads = { vendorCredits: startRouteDataLoad() };
      expect(isRouteDataFresh(loads, 'vendorCredits')).toBe(true);
      expect(isRouteDataFresh(loads, 'bootstrap')).toBe(false);
    });
  });
});
