// ==============================================================================
// SCORECARD QUERIES (Cloudflare D1 & PostgreSQL)
// ==============================================================================
// Aggregated performance analytics across Operations, Revenue, and Sales pillars
// for internal staff. Staff come from the database (the same source as the internal
// assignees endpoint), and tasks and tickets are counted only inside the requested
// date range. A metric the database cannot measure is null. No target, dues, or
// loan figure is assumed.
// ==============================================================================

const crypto = require('crypto');
const pool = require('./pool');
const internalTaskQueries = require('./internalTaskQueries');
const ticketQueries = require('./ticketQueries');
const userPreferencesQueries = require('./userPreferencesQueries');
const d1Bridge = require('./d1Bridge');
const {
  SCORECARD_DEFAULT_ROSTER_NAMES,
  SCORECARD_ROSTER_USER_KEY,
  SCORECARD_ROSTER_PREF_KEY,
} = require('../config/constants');

const SCORECARD_ERRORS = Object.freeze({
  INVALID_CUSTOM_DATE: 'The custom date range needs valid startDate and endDate values.',
  NAME_REQUIRED: 'Person name is required.',
  NAME_TOO_LONG: 'Person name must be 100 characters or fewer.',
  ROLE_TOO_LONG: 'Role must be 80 characters or fewer.',
  EMAIL_INVALID: 'Please provide a valid email address.',
  DUPLICATE_MEMBER: 'This person is already on the Scorecard roster.',
  MEMBER_NOT_FOUND: 'This person was not found on the Scorecard roster.',
  STORAGE_UNAVAILABLE: 'Scorecard roster storage is temporarily unavailable. Please retry shortly.',
});

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeRosterKey(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function makeRosterSlug(name) {
  const clean = normalizeRosterKey(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `roster-${clean || 'member'}`;
}

function createScorecardError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function sanitizeRosterConfig(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const hiddenSet = new Set();
  if (Array.isArray(obj.hiddenKeys)) {
    for (const item of obj.hiddenKeys) {
      const k = normalizeRosterKey(item);
      if (k) hiddenSet.add(k);
    }
  }
  const addedPeople = [];
  const addedSeen = new Set();
  if (Array.isArray(obj.addedPeople)) {
    for (const p of obj.addedPeople) {
      if (!p || typeof p !== 'object') continue;
      const name = String(p.name || '').trim().replace(/\s+/g, ' ');
      const key = normalizeRosterKey(name);
      if (!name || !key || addedSeen.has(key)) continue;
      addedSeen.add(key);
      const id = String(p.id || '').trim() || makeRosterSlug(name);
      const role = p.role ? String(p.role).trim() : null;
      const email = p.email ? String(p.email).trim() : null;
      addedPeople.push({ id, name, role, email });
    }
  }
  return { hiddenKeys: Array.from(hiddenSet), addedPeople };
}

async function getScorecardRosterConfig() {
  if (!pool.hasStorage()) return { hiddenKeys: [], addedPeople: [] };
  const prefs = await userPreferencesQueries.getPreferencesForUser(SCORECARD_ROSTER_USER_KEY);
  return sanitizeRosterConfig(prefs?.[SCORECARD_ROSTER_PREF_KEY]);
}

async function saveScorecardRosterConfig(config) {
  if (!pool.hasStorage()) {
    throw createScorecardError(SCORECARD_ERRORS.STORAGE_UNAVAILABLE, 'PERSISTENCE_UNAVAILABLE', 503);
  }
  const normalized = sanitizeRosterConfig(config);
  await userPreferencesQueries.upsertPreferenceForUser(
    SCORECARD_ROSTER_USER_KEY,
    SCORECARD_ROSTER_PREF_KEY,
    normalized
  );
  return normalized;
}

/**
 * Restrict the Scorecard roster strictly to the Action Center "All Users" default list
 * plus manually added people, minus hidden/removed entries. Keeps distinct entries
 * (such as 'Sudheer', 'Sudheer Kangala', and 'Sudheer Sir') separate without merging.
 */
function resolveScorecardRoster(allAssignees = [], rosterConfig = { hiddenKeys: [], addedPeople: [] }) {
  const config = sanitizeRosterConfig(rosterConfig);
  const hiddenSet = new Set(config.hiddenKeys);
  const assigneeByKey = new Map();
  for (const a of Array.isArray(allAssignees) ? allAssignees : []) {
    if (!a || !a.name) continue;
    const k = normalizeRosterKey(a.name);
    if (k && !assigneeByKey.has(k)) assigneeByKey.set(k, a);
  }

  const members = [];
  const visibleKeys = new Set();
  const defaultKeys = new Set();

  for (const displayName of SCORECARD_DEFAULT_ROSTER_NAMES) {
    const key = normalizeRosterKey(displayName);
    defaultKeys.add(key);
    const matched = assigneeByKey.get(key) || null;
    const matchIdKey = matched?.id ? normalizeRosterKey(matched.id) : null;
    if (hiddenSet.has(key) || (matchIdKey && hiddenSet.has(matchIdKey))) continue;
    visibleKeys.add(key);
    members.push({
      id: matched?.id || makeRosterSlug(displayName),
      matchId: matched?.id || null,
      name: displayName,
      role: matched?.role || null,
      email: matched?.email || null,
      project: matched?.project || null,
      source: 'default',
    });
  }

  for (const person of config.addedPeople) {
    const key = normalizeRosterKey(person.name);
    if (visibleKeys.has(key)) continue;
    const matched = assigneeByKey.get(key) || null;
    visibleKeys.add(key);
    members.push({
      id: person.id,
      matchId: matched?.id || (person.id && !person.id.startsWith('sc-') && !person.id.startsWith('roster-') ? person.id : null),
      name: person.name,
      role: person.role || matched?.role || null,
      email: person.email || matched?.email || null,
      project: matched?.project || null,
      source: 'added',
    });
  }

  const availableCandidates = [];
  const candidateKeys = new Set();
  for (const displayName of SCORECARD_DEFAULT_ROSTER_NAMES) {
    const key = normalizeRosterKey(displayName);
    if (visibleKeys.has(key) || candidateKeys.has(key)) continue;
    const matched = assigneeByKey.get(key) || null;
    candidateKeys.add(key);
    availableCandidates.push({
      id: matched?.id || makeRosterSlug(displayName),
      name: displayName,
      role: matched?.role || null,
      email: matched?.email || null,
      removedDefault: true,
    });
  }
  for (const a of Array.isArray(allAssignees) ? allAssignees : []) {
    if (!a || !a.name) continue;
    const key = normalizeRosterKey(a.name);
    if (!key || visibleKeys.has(key) || candidateKeys.has(key)) continue;
    candidateKeys.add(key);
    availableCandidates.push({
      id: a.id || makeRosterSlug(a.name),
      name: String(a.name).trim(),
      role: a.role || null,
      email: a.email || null,
      removedDefault: defaultKeys.has(key),
    });
  }

  return {
    members,
    availableCandidates,
    rosterMeta: {
      defaultCount: SCORECARD_DEFAULT_ROSTER_NAMES.length,
      hiddenCount: config.hiddenKeys.length,
      addedCount: config.addedPeople.length,
    },
  };
}

async function addScorecardRosterMember({ name, role = null, email = null, existingId = null } = {}) {
  const cleanName = String(name || '').trim().replace(/\s+/g, ' ');
  if (!cleanName) {
    throw createScorecardError(SCORECARD_ERRORS.NAME_REQUIRED, 'VALIDATION_FAILED', 400);
  }
  if (cleanName.length > 100) {
    throw createScorecardError(SCORECARD_ERRORS.NAME_TOO_LONG, 'VALIDATION_FAILED', 400);
  }
  const cleanRole = role ? String(role).trim() : null;
  if (cleanRole && cleanRole.length > 80) {
    throw createScorecardError(SCORECARD_ERRORS.ROLE_TOO_LONG, 'VALIDATION_FAILED', 400);
  }
  const cleanEmail = email ? String(email).trim() : null;
  if (cleanEmail && (cleanEmail.length > 200 || !EMAIL_PATTERN.test(cleanEmail))) {
    throw createScorecardError(SCORECARD_ERRORS.EMAIL_INVALID, 'VALIDATION_FAILED', 400);
  }
  if (!pool.hasStorage()) {
    throw createScorecardError(SCORECARD_ERRORS.STORAGE_UNAVAILABLE, 'PERSISTENCE_UNAVAILABLE', 503);
  }

  const key = normalizeRosterKey(cleanName);
  const currentConfig = await getScorecardRosterConfig();
  const allAssignees = await internalTaskQueries.getInternalAssignees();
  const { members } = resolveScorecardRoster(allAssignees, currentConfig);

  if (members.some((m) => normalizeRosterKey(m.name) === key)) {
    throw createScorecardError(SCORECARD_ERRORS.DUPLICATE_MEMBER, 'CONFLICT', 409);
  }

  const defaultDisplayName = SCORECARD_DEFAULT_ROSTER_NAMES.find((n) => normalizeRosterKey(n) === key) || null;
  const matched = (Array.isArray(allAssignees) ? allAssignees : []).find((a) => normalizeRosterKey(a?.name) === key) || null;
  const matchedIdKey = matched?.id ? normalizeRosterKey(matched.id) : null;

  let nextConfig;
  let member;
  let restored = false;

  if (defaultDisplayName) {
    restored = true;
    nextConfig = {
      hiddenKeys: currentConfig.hiddenKeys.filter((h) => h !== key && (!matchedIdKey || h !== matchedIdKey)),
      addedPeople: currentConfig.addedPeople,
    };
    member = {
      id: matched?.id || makeRosterSlug(defaultDisplayName),
      name: defaultDisplayName,
      role: matched?.role || cleanRole || null,
      email: matched?.email || cleanEmail || null,
      source: 'default',
    };
  } else {
    const cleanExistingId = existingId ? String(existingId).trim() : null;
    member = {
      id: cleanExistingId || matched?.id || `sc-${crypto.randomBytes(6).toString('hex')}`,
      name: cleanName,
      role: cleanRole || matched?.role || null,
      email: cleanEmail || matched?.email || null,
      source: 'added',
    };
    nextConfig = {
      hiddenKeys: currentConfig.hiddenKeys.filter((h) => h !== key),
      addedPeople: [...currentConfig.addedPeople, { id: member.id, name: member.name, role: member.role, email: member.email }],
    };
  }

  const savedConfig = await saveScorecardRosterConfig(nextConfig);
  return { member, restored, rosterConfig: savedConfig };
}

async function removeScorecardRosterMember(memberIdOrName) {
  const target = String(memberIdOrName || '').trim();
  if (!target) {
    throw createScorecardError(SCORECARD_ERRORS.MEMBER_NOT_FOUND, 'NOT_FOUND', 404);
  }
  if (!pool.hasStorage()) {
    throw createScorecardError(SCORECARD_ERRORS.STORAGE_UNAVAILABLE, 'PERSISTENCE_UNAVAILABLE', 503);
  }

  const targetKey = normalizeRosterKey(target);
  const currentConfig = await getScorecardRosterConfig();
  const allAssignees = await internalTaskQueries.getInternalAssignees();
  const { members } = resolveScorecardRoster(allAssignees, currentConfig);
  const found = members.find((m) => m.id === target || normalizeRosterKey(m.name) === targetKey);
  if (!found) {
    throw createScorecardError(SCORECARD_ERRORS.MEMBER_NOT_FOUND, 'NOT_FOUND', 404);
  }

  const foundKey = normalizeRosterKey(found.name);
  let nextConfig;
  if (found.source === 'added') {
    nextConfig = {
      hiddenKeys: currentConfig.hiddenKeys,
      addedPeople: currentConfig.addedPeople.filter(
        (p) => p.id !== found.id && normalizeRosterKey(p.name) !== foundKey
      ),
    };
  } else {
    const hiddenSet = new Set(currentConfig.hiddenKeys);
    hiddenSet.add(foundKey);
    nextConfig = {
      hiddenKeys: Array.from(hiddenSet),
      addedPeople: currentConfig.addedPeople,
    };
  }

  const savedConfig = await saveScorecardRosterConfig(nextConfig);
  return { removed: { id: found.id, name: found.name, source: found.source }, rosterConfig: savedConfig };
}

function safePercentage(numerator, denominator) {
  const num = Number(numerator) || 0;
  const den = Number(denominator) || 0;
  if (den <= 0) return null;
  return Math.min(Math.max(Math.round((num / den) * 100), 0), 100);
}

function resolveDateRange(period = 'this_month', customStart, customEnd) {
  const now = new Date();
  let start = new Date(now.getFullYear(), now.getMonth(), 1);
  let end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

  switch (String(period).toLowerCase()) {
    case 'today':
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
      end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      break;
    case 'this_week': {
      const day = now.getDay();
      const diff = now.getDate() - day + (day === 0 ? -6 : 1); // Adjust for Monday start
      start = new Date(now.setDate(diff));
      start.setHours(0, 0, 0, 0);
      end = new Date(start);
      end.setDate(start.getDate() + 6);
      end.setHours(23, 59, 59, 999);
      break;
    }
    case 'this_month':
      start = new Date(now.getFullYear(), now.getMonth(), 1);
      end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
      break;
    case 'last_month':
      start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      break;
    case 'this_quarter': {
      const quarter = Math.floor(now.getMonth() / 3);
      start = new Date(now.getFullYear(), quarter * 3, 1);
      end = new Date(now.getFullYear(), quarter * 3 + 3, 0, 23, 59, 59, 999);
      break;
    }
    case 'financial_year': {
      // Indian Financial Year: April 1 to March 31
      const isPastApril = now.getMonth() >= 3;
      const fyStartYear = isPastApril ? now.getFullYear() : now.getFullYear() - 1;
      start = new Date(fyStartYear, 3, 1);
      end = new Date(fyStartYear + 1, 2, 31, 23, 59, 59, 999);
      break;
    }
    case 'custom':
      if (customStart) start = new Date(customStart);
      if (customEnd) end = new Date(customEnd);
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
        const error = new Error(SCORECARD_ERRORS.INVALID_CUSTOM_DATE);
        error.code = 'VALIDATION_FAILED';
        error.statusCode = 400;
        throw error;
      }
      break;
    default:
      break;
  }

  return {
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    label: `${start.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })} - ${end.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`,
  };
}

/** True when the record's creation time falls inside the date range. */
function isInDateRange(createdAt, range) {
  if (!createdAt) return false;
  const time = new Date(createdAt).getTime();
  if (Number.isNaN(time)) return false;
  return time >= new Date(range.startDate).getTime() && time <= new Date(range.endDate).getTime();
}

/** True when a task or ticket is assigned to the staff member, by name or by real user id. */
function isAssignedTo(record, member) {
  const recordName = normalizeRosterKey(record.assigned_to_name);
  const byName = Boolean(member.name) && recordName === normalizeRosterKey(member.name);
  const realId = member.matchId !== undefined ? member.matchId : member.id;
  const byId = Boolean(realId) && record.assigned_to_user_id === realId;
  return byName || byId;
}

function isCompletedRecord(record) {
  return record.status === 'Completed';
}

function buildMemberScore(member, tasks, tickets) {
  const memberTasks = tasks.filter((t) => isAssignedTo(t, member));
  const tasksCompleted = memberTasks.filter(isCompletedRecord).length;
  const tasksAssigned = memberTasks.length;
  const taskRate = safePercentage(tasksCompleted, tasksAssigned);

  const memberTickets = tickets.filter((t) => isAssignedTo(t, member));
  const ticketsResolved = memberTickets.filter(isCompletedRecord).length;
  const ticketsAssigned = memberTickets.length;
  const ticketRate = safePercentage(ticketsResolved, ticketsAssigned);

  const registrationTasks = memberTasks.filter(
    (t) =>
      t.related_entity_type === 'VENDOR' ||
      t.related_entity_type === 'BUYER' ||
      (t.task_category || '').toUpperCase().includes('ONBOARDING')
  );
  const registrationsCompleted = registrationTasks.filter(isCompletedRecord).length;

  const visitTasks = memberTasks.filter(
    (t) => (t.title || '').toLowerCase().includes('visit') || (t.description || '').toLowerCase().includes('visit')
  );
  const siteVisitsCompleted = visitTasks.filter(isCompletedRecord).length;
  const siteVisitsPlanned = visitTasks.length;
  const siteVisitRate = safePercentage(siteVisitsCompleted, siteVisitsPlanned);

  const salesTasks = memberTasks.filter(
    (t) =>
      (t.task_category || '').toUpperCase().includes('BUSINESS_DEVELOPMENT') ||
      (t.task_category || '').toUpperCase().includes('SALES') ||
      (t.title || '').toLowerCase().includes('lead')
  );
  const leadsContacted = salesTasks.filter((t) => t.status === 'Completed' || t.status === 'In Progress').length;
  const leadToVisitRate = safePercentage(siteVisitsCompleted, leadsContacted);
  const dealsClosed = salesTasks.filter(
    (t) => t.status === 'Completed' && (t.title || '').toLowerCase().includes('deal')
  ).length;

  // Only rates measured from recorded activity count toward the score. The score is
  // null when the member has no measurable activity in the period.
  const validMetrics = [taskRate, ticketRate, siteVisitRate].filter((value) => value !== null);
  const score = validMetrics.length > 0
    ? Math.round(validMetrics.reduce((sum, value) => sum + value, 0) / validMetrics.length)
    : null;
  const performanceStatus = score === null ? null : score >= 75 ? 'On Track' : score >= 40 ? 'Average' : 'Needs Focus';

  return {
    rank: null,
    id: member.id,
    name: member.name,
    role: member.role || null,
    email: member.email || null,
    project: member.project || null,
    source: member.source || 'default',
    operations: {
      tasksCompleted,
      tasksAssigned,
      taskCompletionRate: taskRate,
      ticketsResolved,
      ticketsAssigned,
      ticketResolutionRate: ticketRate,
      registrationsCompleted,
      registrationsTarget: null,
      registrationAchievementRate: null,
      siteVisitsCompleted,
      siteVisitsPlanned,
      siteVisitAchievementRate: siteVisitRate,
    },
    revenue: {
      totalDues: null,
      duesCollected: null,
      pendingDues: null,
      collectionPercentage: null,
      loansDisbursed: null,
      loansTarget: null,
      loanDisbursementRate: null,
      loanAmountRealized: null,
      loanRealizedTarget: null,
      loanRealizationRate: null,
    },
    sales: {
      leadsContacted,
      leadsTarget: null,
      leadContactRate: null,
      leadToVisitRate,
      visitToDealRate: null,
      dealsClosed,
      dealsTarget: null,
      dealAchievementRate: null,
    },
    score,
    performanceStatus,
  };
}

function valueOrNull(source, key) {
  return source && source[key] !== undefined ? source[key] : null;
}

/** Pillar cards for the selected executive. Every value is null when there is no staff member. */
function buildPillarSummary(source) {
  const ops = source?.operations;
  const rev = source?.revenue;
  const sales = source?.sales;
  return {
    operations: {
      tasksCompleted: valueOrNull(ops, 'tasksCompleted'),
      tasksAssigned: valueOrNull(ops, 'tasksAssigned'),
      taskCompletionRate: valueOrNull(ops, 'taskCompletionRate'),
      ticketsCompleted: valueOrNull(ops, 'ticketsResolved'),
      ticketsAssigned: valueOrNull(ops, 'ticketsAssigned'),
      ticketResolutionRate: valueOrNull(ops, 'ticketResolutionRate'),
      registrations: valueOrNull(ops, 'registrationsCompleted'),
      registrationsTarget: valueOrNull(ops, 'registrationsTarget'),
      registrationRate: valueOrNull(ops, 'registrationAchievementRate'),
      siteVisits: valueOrNull(ops, 'siteVisitsCompleted'),
      siteVisitsPlanned: valueOrNull(ops, 'siteVisitsPlanned'),
      siteVisitRate: valueOrNull(ops, 'siteVisitAchievementRate'),
    },
    revenue: {
      duesCollected: valueOrNull(rev, 'duesCollected'),
      totalDues: valueOrNull(rev, 'totalDues'),
      pendingDues: valueOrNull(rev, 'pendingDues'),
      collectionPercentage: valueOrNull(rev, 'collectionPercentage'),
      loansDisbursed: valueOrNull(rev, 'loansDisbursed'),
      loansTarget: valueOrNull(rev, 'loansTarget'),
      loanDisbursementRate: valueOrNull(rev, 'loanDisbursementRate'),
      loanRealized: valueOrNull(rev, 'loanAmountRealized'),
      loanRealizedTarget: valueOrNull(rev, 'loanRealizedTarget'),
      loanRealizationRate: valueOrNull(rev, 'loanRealizationRate'),
    },
    sales: {
      leadsContacted: valueOrNull(sales, 'leadsContacted'),
      leadsTarget: valueOrNull(sales, 'leadsTarget'),
      leadContactRate: valueOrNull(sales, 'leadContactRate'),
      leadToVisitRate: valueOrNull(sales, 'leadToVisitRate'),
      visitToDealRate: valueOrNull(sales, 'visitToDealRate'),
      dealsClosed: valueOrNull(sales, 'dealsClosed'),
      dealsTarget: valueOrNull(sales, 'dealsTarget'),
      dealAchievementRate: valueOrNull(sales, 'dealAchievementRate'),
    },
  };
}

/**
 * Fetch scorecard metrics for the team or a specific executive.
 */
async function getScorecardData({
  period = 'this_month',
  startDate,
  endDate,
  project = 'all',
  pillar = 'all',
  executiveId = null,
} = {}) {
  const dateRange = resolveDateRange(period, startDate, endDate);

  const ticketParams = {
    limit: 500,
    dateFrom: dateRange.start,
    dateTo: dateRange.end,
    skipCount: true,
  };
  const isD1 = Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
  let allTasks;
  let allAssignees;
  let ticketsRes;
  let rosterConfig;
  if (isD1) {
    // Run sequentially on D1 so multiple multi-statement queries do not burst into one overload window.
    allTasks = await internalTaskQueries.listAllInternalTasks();
    allAssignees = await internalTaskQueries.getInternalAssignees();
    ticketsRes = await ticketQueries.getTickets(ticketParams);
    rosterConfig = await getScorecardRosterConfig();
  } else {
    [allTasks, allAssignees, ticketsRes, rosterConfig] = await Promise.all([
      internalTaskQueries.listAllInternalTasks(),
      internalTaskQueries.getInternalAssignees(),
      ticketQueries.getTickets(ticketParams),
      getScorecardRosterConfig(),
    ]);
  }

  const { members: staff, availableCandidates, rosterMeta } = resolveScorecardRoster(allAssignees, rosterConfig);
  const tasks = allTasks.filter((t) => isInDateRange(t.created_at, dateRange));
  const tickets = (ticketsRes?.rows || []).filter((t) => isInDateRange(t.created_at, dateRange));

  const teamScores = staff.map((member) => buildMemberScore(member, tasks, tickets));

  // Rank members with a measured score, highest first. Members without a score stay unranked.
  teamScores
    .filter((member) => member.score !== null)
    .sort((a, b) => b.score - a.score)
    .forEach((member, index) => {
      member.rank = index + 1;
    });

  let selectedMember = null;
  if (executiveId && executiveId !== 'all') {
    const wanted = String(executiveId).toLowerCase();
    selectedMember = teamScores.find((m) => m.id === executiveId || String(m.name || '').toLowerCase() === wanted) || null;
  }

  // A named executive who is not on the team yields no summary, not another member's figures.
  const executiveRequested = Boolean(executiveId) && executiveId !== 'all';
  const primarySource = executiveRequested ? selectedMember : (teamScores[0] || null);

  return {
    dateRange,
    period,
    project,
    pillar,
    executiveId,
    pillarSummary: buildPillarSummary(primarySource),
    teamScores,
    availableCandidates,
    rosterMeta,
  };
}

module.exports = {
  getScorecardData,
  resolveDateRange,
  safePercentage,
  normalizeRosterKey,
  getScorecardRosterConfig,
  resolveScorecardRoster,
  addScorecardRosterMember,
  removeScorecardRosterMember,
};
