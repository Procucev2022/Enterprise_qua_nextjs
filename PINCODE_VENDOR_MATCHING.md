# RFQ Invitation Vendor Matching - Pincode-Based Logic

## Overview
Vendors are matched and invited to RFQs based on multiple criteria including pincode proximity and category matching.

## Pincode Matching Functions

### 1. `scoreVendorLocation(vendor, destination)`
Scores how well a vendor's location serves an RFQ's delivery destination.

**Scoring Breakdown:**
- **100 points**: Same 6-digit postal district (first 3 digits match)
- **70 points**: Same postal region (first digit matches)
- **85 points**: Vendor city matches destination city
- **60 points**: Vendor state matches destination state  
- **60 points**: Regional overlap in location text
- **40 points**: No location data (neutral default)

### 2. `compareVendorPincodeProximity(vendorA, vendorB, destPincode)`
Compares two vendors by pincode proximity to destination for ranking.

**Algorithm:**
1. Extract numeric digits from all pincodes
2. Compare prefix digits to find postal district match
3. If equal prefix, calculate absolute distance between full pincodes
4. Return comparison value for sorting

## Vendor Selection Algorithm

### Selection Process
Per `selectVendorsForCategories()`:
1. For each unique category signal:
   - Find all matching vendors
   - Sort by: **location score > match score > rating > pincode proximity**
   - Select up to `maxPerCategory` (default: 25) vendors
2. Deduplicate across categories
3. Final ranking: location score > match score > rating > pincode proximity

### Fallback Strategy
- If fewer than 25 vendors for minor category → fill from major category
- If no vendors available → send notification email

## Integration Points

### Frontend (frontend/lib/vendorMatching.ts)
- `selectVendorsForCategories()` - Main vendor selection with pincode filtering
- `rankProcucevVendorsForV3()` - V3 mode ranking with location proximity
- `getCategoryMatchedProcucevVendors()` - Category-specific vendor matching

### Backend Integration
- Used by RFQ creation flow to automatically assign vendors
- Used by Category Manager to invite vendors to RFQs
- Used by Mode 3 (Autonomous) to rank Procucev vendors

## Example Scenario

**RFQ Created for Pincode 110002 (New Delhi)**

Matching vendors:
- Vendor A: Pincode 110001 (same district) → score 100
- Vendor B: Pincode 110999 (same region) → score 70
- Vendor C: Pincode 400001 (Mumbai) → score 40

**Final Order:** Vendor A > Vendor B > Vendor C

## Known Issues & Resolutions

1. **Issue**: RFQ for one pincode being sent to vendors from other pincodes
   - **Fix**: Ensure destination pincode is passed to `selectVendorsForCategories()`

2. **Issue**: Minor categories not extracted properly
   - **Fix**: Extract all unique minor categories from all line items, not just first item

3. **Issue**: Zero vendor fallback notifications
   - **Fix**: Send email alerts when vendor shortfall occurs

## Testing
- Unit tests: `frontend/__tests__/lib/vendorMatching.test.ts`
- Covers all pincode proximity scenarios
- 90%+ coverage on pincode functions
