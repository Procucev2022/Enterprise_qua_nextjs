/**
 * The identifiers a signed-in buyer's vendors can be owned by. The buyer roster, the supplier lookups and the
 * evaluation request all read this one list, so a supplier the buyer can see is also one the buyer can act on.
 *
 * @param {object|null} user The signed-in user from the auth middleware.
 * @param {object|null} resolvedBuyerAccount The buyer account the roster is built from, when one exists.
 * @returns {string[]} Identifiers in the order the buyer roster has always used them.
 */
function buyerScopeIdsFor(user, resolvedBuyerAccount = null, extraOrgId = null) {
  const ids = [];
  const accountOrgId = resolvedBuyerAccount?.organizationId || null;
  if (resolvedBuyerAccount) {
    if (resolvedBuyerAccount.id) ids.push(resolvedBuyerAccount.id);
    if (resolvedBuyerAccount.corporateEmail) ids.push(resolvedBuyerAccount.corporateEmail);
    if (accountOrgId) ids.push(accountOrgId);
  }
  if (user?.sub) ids.push(user.sub);
  if (user?.id) ids.push(user.id);
  if (user?.email) ids.push(user.email);
  // Prefer the persisted buyer account's organizationId over JWT claims so a
  // stale token minted before an org reassignment can never read the old org.
  if (!accountOrgId) {
    if (user?.orgId) ids.push(user.orgId);
    if (user?.organizationId) ids.push(user.organizationId);
  }
  if (extraOrgId) ids.push(extraOrgId);
  return ids;
}

module.exports = { buyerScopeIdsFor };
