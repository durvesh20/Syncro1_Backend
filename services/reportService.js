// backend/services/reportService.js
// ---------------------------------------------------------------------------
// Core engine for the "Download Report" feature:
//   - resolves role scope at the query level (never trusts the frontend)
//   - builds a MongoDB aggregation from the field registry + filters
//   - streams the result to an .xlsx file via exceljs (WorkbookWriter)
//   - prepares audit entries (ReportDownloadLog + mirror to AdminActionLog)
// ---------------------------------------------------------------------------
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const {
  reportFieldRegistry,
  getFieldMap
} = require('../config/reportFieldRegistry');

const Company = require('../models/Company');
const StaffingPartner = require('../models/StaffingPartner');
const User = require('../models/User');

// Map a registry `base` collection name -> Mongoose model
const BASE_MODEL = {
  candidates: 'Candidate',
  jobs: 'Job',
  companies: 'Company',
  staffingpartners: 'StaffingPartner'
};

// ---- small utils ----------------------------------------------------------

function toObjectId(value) {
  try {
    return new mongoose.Types.ObjectId(value);
  } catch (e) {
    return null;
  }
}

// Safe dotted-path getter (lodash.get replacement)
function getPath(obj, path) {
  if (!path) return undefined;
  return path.split('.').reduce((acc, key) => {
    if (acc == null) return undefined;
    return acc[key];
  }, obj);
}

function endOfDay(dateStr) {
  const d = new Date(dateStr);
  d.setHours(23, 59, 59, 999);
  return d;
}

// ---- candidate "on hold" display status -----------------------------------
// Mirrors src/utils/statusHelper.js in Syncro1-WebApp (isJobStatusOnHold +
// isCandidateInReview + isCandidateOnHold). A candidate reads as "Candidate On
// Hold" only when BOTH are true:
//   1. the parent job is ON_HOLD, and
//   2. the candidate is still awaiting a review decision.
// Candidates past review (offer, joined, rejected, ...) keep their real status,
// because the hold never froze them. Keep these sets in sync with the webapp.

const CANDIDATE_ON_HOLD_LABEL = 'Candidate On Hold';

const S1_REVIEW_PENDING_STATUSES = new Set([
  'S1_REVIEW', 'ADMIN_REVIEW', 'PENDING_REVIEW', 'PENDING_ADMIN_APPROVAL',
  'ADMIN_PENDING', 'CONSENT_CONFIRMED', 'PRESCREEN_PENDING'
]);

const S1_SCREEN_SELECTED_STATUSES = new Set([
  'S1_SCREEN_SELECT', 'S1_SELECTED', 'ADMIN_APPROVED', 'SCREEN_SELECT',
  'SCREEN_SELECTED', 'SELECT_SCREEN', 'S1_SCREEN_SELECTED', 'S1_SELECT_SELECT',
  'S1_SELECT'
]);

const COMPANY_REVIEW_STATUSES = new Set([
  'SENT_TO_CLIENT', 'COMPANY_REVIEW', 'SUBMITTED', 'CLIENT_REVIEW'
]);

// Shortlisted-family states that still read as "Sent To Client" while every
// round is untouched — the webapp derives this via getSecondaryStatus().
const SHORTLISTED_AWAITING_STATUSES = new Set([
  'SHORTLISTED', 'SLOTS_NOT_PUBLISHED', 'SLOTS_PUBLISHED',
  'ROUND_SELECTED_NEXT', 'ROUND_SELECTED_DIRECT_HR', 'ROUND_ON_HOLD'
]);

function normalizeStatus(value) {
  return String(value == null ? '' : value).trim().toUpperCase().replace(/[\s-]+/g, '_');
}

function isJobStatusOnHold(value) {
  const s = normalizeStatus(value).replace(/_/g, '');
  return s === 'ONHOLD' || s === 'HOLD';
}

function isCandidateAwaitingReview(doc) {
  const status = normalizeStatus(getPath(doc, 'status'));
  if (!status) return false;

  // 1. Internal S1 review (pending, or screen-selected and awaiting dispatch)
  if (S1_REVIEW_PENDING_STATUSES.has(status)) return true;
  if (S1_SCREEN_SELECTED_STATUSES.has(status)) return true;

  // 2. Company / client review
  if (COMPANY_REVIEW_STATUSES.has(status)) return true;

  // 3. Shortlisted but no round has started yet -> still with the company
  if (SHORTLISTED_AWAITING_STATUSES.has(status)) {
    const rounds = getPath(doc, 'rounds');
    if (Array.isArray(rounds) && rounds.length > 0) {
      if (rounds.every((r) => normalizeStatus(r && r.status) === 'NOT_STARTED')) return true;
    }
  }

  // 4. Catch-all for any COMPANY_*/CLIENT_* review or pending variant
  if (
    (status.includes('COMPANY') || status.includes('CLIENT')) &&
    (status.includes('REVIEW') || status.includes('PENDING'))
  ) {
    return true;
  }

  return false;
}

function isCandidateOnHold(doc) {
  if (!isJobStatusOnHold(getPath(doc, 'jobInfo.status'))) return false;
  return isCandidateAwaitingReview(doc);
}

// ---- report-type listing --------------------------------------------------

function getReportTypesForRole(role) {
  return Object.keys(reportFieldRegistry)
    .filter((rt) => reportFieldRegistry[rt].allowedRoles.includes(role))
    .map((rt) => ({
      reportType: rt,
      label: reportFieldRegistry[rt].label,
      description: reportFieldRegistry[rt].description
    }));
}

// ---- scope resolution (query-level enforcement) ---------------------------

// Returns a match fragment that hard-restricts data to the caller's scope,
// or null if the caller has no scoping entity (e.g. company user w/o Company doc).
// Supports scope: 'master' (all firm/company data) vs 'self' (only jobs/candidates handled by caller).
async function resolveScope(user, def, scope = 'master') {
  if (!def.scope) return {}; // admin reports: no scope
  if (def.scope.collection === 'companies') {
    const companyUserId = user.createdBy || user._id;
    const doc = await Company.findOne({ user: companyUserId }).select('_id').lean();
    if (!doc) return null;

    if (scope === 'self') {
      const Job = mongoose.model('Job');
      const userJobIds = await Job.find({
        company: doc._id,
        $or: [
          { createdBy: user._id },
          { assignedTo: user._id },
          { 'hiringTeam.user': user._id }
        ]
      }).distinct('_id');

      if (def.base === 'jobs') {
        return {
          company: doc._id,
          $or: [
            { createdBy: user._id },
            { assignedTo: user._id },
            { 'hiringTeam.user': user._id }
          ]
        };
      }

      return {
        $and: [
          { [def.scope.field]: doc._id },
          {
            $or: [
              { job: { $in: userJobIds } },
              { 'statusHistory.changedBy': user._id }
            ]
          }
        ]
      };
    }

    return { [def.scope.field]: doc._id };
  }
  if (def.scope.collection === 'staffingpartners') {
    const partnerUserId = user.createdBy || user._id;
    const doc = await StaffingPartner.findOne({ user: partnerUserId }).select('_id').lean();
    if (!doc) return null;

    if (scope === 'self') {
      return {
        $and: [
          { [def.scope.field]: doc._id },
          {
            $or: [
              { submittedByUser: user._id },
              { 'statusHistory.0.changedBy': user._id },
              { 'statusHistory.changedBy': user._id }
            ]
          }
        ]
      };
    }

    return { [def.scope.field]: doc._id };
  }
  return {};
}

// ---- filter -> $match builder --------------------------------------------

async function buildFilterMatch(def, filters = {}) {
  const match = {};
  const registryFilters = def.filters || [];

  for (const f of registryFilters) {
    const val = filters[f.key];
    if (val === undefined || val === null || val === '' || val === 'ALL') continue;
    if (Array.isArray(val) && (val.length === 0 || val.includes('ALL'))) continue;

    if (f.type === 'dateRange') {
      const range = {};
      if (val.from) range.$gte = new Date(val.from);
      if (val.to) range.$lte = endOfDay(val.to);
      if (Object.keys(range).length) match[f.appliesTo] = range;
    } else if (f.key === 'status' && (def.base === 'staffingpartners' || def.base === 'companies')) {
      const arr = (Array.isArray(val) ? val : [val]).filter((v) => v && v !== 'ALL' && v !== '');
      if (arr.length > 0) {
        const orConditions = [];
        arr.forEach((v) => {
          if (v === 'REGISTERED') {
            orConditions.push({ verificationStatus: { $in: ['PENDING', null] } });
          } else if (v === 'UNDER_REVIEW') {
            orConditions.push({ verificationStatus: 'UNDER_REVIEW' });
          } else if (v === 'VERIFIED' || v === 'APPROVED' || v === 'ACTIVE') {
            orConditions.push({ verificationStatus: 'APPROVED' });
          } else if (v === 'REJECTED') {
            orConditions.push({ verificationStatus: 'REJECTED' });
          }
        });

        const userStatuses = [];
        if (arr.includes('SUSPENDED')) userStatuses.push('SUSPENDED');
        if (arr.includes('PENDING_EMAIL_VERIFICATION')) userStatuses.push('PENDING_EMAIL_VERIFICATION');

        if (userStatuses.length > 0) {
          const matchedUsers = await User.find({ status: { $in: userStatuses } }).select('_id').lean();
          const uIds = matchedUsers.map((u) => u._id);
          orConditions.push({ user: { $in: uIds } });
        }

        if (orConditions.length === 1) {
          Object.assign(match, orConditions[0]);
        } else if (orConditions.length > 1) {
          match.$or = orConditions;
        }
      }
    } else if (f.type === 'multiSelectStatus' || f.key === 'status') {
      const arr = (Array.isArray(val) ? val : [val]).filter((v) => v && v !== 'ALL' && v !== '');
      if (arr.length === 1) {
        match[f.appliesTo] = arr[0];
      } else if (arr.length > 1) {
        match[f.appliesTo] = { $in: arr };
      }
    } else if (['multiselect', 'multiSelect', 'jobSelect', 'companySelect', 'partnerSelect'].includes(f.type)) {
      const arr = (Array.isArray(val) ? val : [val])
        .map(toObjectId)
        .filter(Boolean);
      if (arr.length === 1) {
        match[f.appliesTo] = arr[0];
      } else if (arr.length > 1) {
        match[f.appliesTo] = { $in: arr };
      }
    } else {
      // select fallback
      if (Array.isArray(val)) {
        const arr = val.filter((v) => v && v !== 'ALL' && v !== '');
        if (arr.length === 1) match[f.appliesTo] = arr[0];
        else if (arr.length > 1) match[f.appliesTo] = { $in: arr };
      } else {
        match[f.appliesTo] = val;
      }
    }
  }
  return match;
}

// ---- value formatting -----------------------------------------------------

function computeValue(doc, fieldDef) {
  switch (fieldDef.compute) {
    case 'tp_status':
    case 'co_status': {
      const userStatus = getPath(doc, 'userInfo.status');
      const verStatus = getPath(doc, 'verificationStatus');

      if (userStatus === 'SUSPENDED') return 'SUSPENDED';
      if (userStatus === 'REJECTED' || verStatus === 'REJECTED') return 'REJECTED';
      if (verStatus === 'APPROVED' || userStatus === 'VERIFIED') return 'VERIFIED';
      if (verStatus === 'UNDER_REVIEW') return 'UNDER_REVIEW';
      if (userStatus === 'ACTIVE' || userStatus === 'REGISTERED') return 'REGISTERED';
      if (userStatus === 'PENDING_EMAIL_VERIFICATION') return 'PENDING_EMAIL_VERIFICATION';

      return verStatus || userStatus || 'REGISTERED';
    }
    case 'cand_displayStatus': {
      // "Candidate On Hold" while the parent job is ON_HOLD and the candidate is
      // still awaiting review. Blank otherwise — this column flags the hold only,
      // it deliberately does NOT mirror the "Current Status" column.
      return isCandidateOnHold(doc) ? CANDIDATE_ON_HOLD_LABEL : '';
    }
    case 'submissionToHireRatio': {
      const submitted = getPath(doc, 'metrics.totalSubmissions') || 0;
      const placed = getPath(doc, 'metrics.totalPlacements') || 0;
      if (!submitted) return 0;
      return Math.round((placed / submitted) * 100) / 100;
    }
    case 'cand_fullName': {
      const first = getPath(doc, 'firstName') || '';
      const last = getPath(doc, 'lastName') || '';
      return [first, last].filter(Boolean).join(' ') || 'N/A';
    }
    case 'cand_education': {
      const edu = getPath(doc, 'profile.education');
      if (Array.isArray(edu) && edu.length > 0) {
        const formatted = edu
          .map((e) => {
            if (typeof e === 'string') return e;
            if (typeof e === 'object' && e !== null) {
              const parts = [e.degree, e.institution, e.year].filter(Boolean);
              return parts.join(' - ');
            }
            return String(e);
          })
          .filter(Boolean);
        if (formatted.length > 0) return formatted.join('; ');
      }
      if (typeof edu === 'string' && edu.trim().length > 0) {
        return edu.trim();
      }
      return 'N/A';
    }
    case 'cand_aiEducation': {
      const aiEdu = getPath(doc, 'resumeAnalysis.scoreBreakdown.education.candidateEducation');
      if (aiEdu && typeof aiEdu === 'string' && aiEdu.trim().length > 0 && aiEdu !== 'Not provided') {
        return aiEdu.trim();
      }
      const rawAiEdu = getPath(doc, 'resumeAnalysis.education') || getPath(doc, 'resumeAnalysis.aiData.profile.education');
      if (Array.isArray(rawAiEdu) && rawAiEdu.length > 0) {
        const formatted = rawAiEdu
          .map((e) => {
            if (typeof e === 'string') return e;
            if (typeof e === 'object' && e !== null) {
              const parts = [e.degree, e.institution, e.year].filter(Boolean);
              return parts.join(' - ');
            }
            return String(e);
          })
          .filter(Boolean);
        if (formatted.length > 0) return formatted.join('; ');
      }
      if (typeof rawAiEdu === 'string' && rawAiEdu.trim().length > 0) {
        return rawAiEdu.trim();
      }
      return 'N/A';
    }
    case 'cand_currentCompany': {
      const company = getPath(doc, 'profile.currentCompany');
      if (company && typeof company === 'string' && company.trim().length > 0) {
        return company.trim();
      }
      return 'N/A';
    }
    case 'cand_aiCurrentCompany': {
      const aiCompany =
        getPath(doc, 'resumeAnalysis.aiData.profile.currentCompany') ||
        getPath(doc, 'resumeAnalysis.currentCompany');
      if (aiCompany && typeof aiCompany === 'string' && aiCompany.trim().length > 0) {
        return aiCompany.trim();
      }
      const exp = getPath(doc, 'resumeAnalysis.aiData.profile.experience') || getPath(doc, 'profile.experience');
      if (Array.isArray(exp) && exp.length > 0) {
        const currentExp = exp.find((e) => e.isCurrent) || exp[0];
        if (currentExp && currentExp.company && typeof currentExp.company === 'string' && currentExp.company.trim().length > 0) {
          return currentExp.company.trim();
        }
      }
      return 'N/A';
    }
    case 'cand_writeup': {
      const writeup =
        getPath(doc, 'profile.writeup') ||
        getPath(doc, 'submissionMetadata.partnerNotes') ||
        getPath(doc, 'adminQueue.reviewNotes') ||
        getPath(doc, 'resumeAnalysis.summary');
      return writeup || 'N/A';
    }
    case 'cand_resume':
    case 'cand_resumeUrl': {
      const url =
        getPath(doc, 'resume.url') ||
        getPath(doc, 'resumeAnalysis.resumeUrl') ||
        getPath(doc, 'resumeAnalysis.aiData.resumeUrl') ||
        getPath(doc, 'resume.fileName');
      return url || '';
    }
    case 'cand_lastWorkingDay':
    case 'cand_lwd': {
      const lwd =
        getPath(doc, 'profile.lastWorkingDay') ||
        getPath(doc, 'lastWorkingDay');
      if (!lwd) return '';
      const d = new Date(lwd);
      return isNaN(d.getTime()) ? '' : d;
    }
    case 'cand_submittedAt': {
      const dt =
        getPath(doc, 'adminQueue.dispatchedAt') ||
        getPath(doc, 'adminQueue.reviewedAt') ||
        getPath(doc, 'createdAt');
      if (!dt) return '';
      const d = new Date(dt);
      return isNaN(d.getTime()) ? '' : d;
    }
    case 'rej_rejectedBy': {
      // reviewedByUser is the $lookup result from users collection
      const user = doc.reviewedByUser;
      if (!user) return '';
      const name = user.name || [user.firstName, user.lastName].filter(Boolean).join(' ');
      return name || user.email || '';
    }
    default:
      return '';
  }
}

function formatValue(doc, fieldDef) {
  if (fieldDef.compute) return computeValue(doc, fieldDef);

  const raw = getPath(doc, fieldDef.path);

  const key = (fieldDef.key || '').toLowerCase();
  const path = (fieldDef.path || '').toLowerCase();
  const label = (fieldDef.label || '').toLowerCase();

  // Format Salary fields with 'LPA' suffix (converting 12,00,000 -> 12 LPA, 7,50,000 -> 7.5 LPA, 15 -> 15 LPA)
  const isSalaryField =
    ['cand_currentsalary', 'cand_expectedsalary', 'job_salarymin', 'job_salarymax'].includes(key) ||
    (key.includes('salary') && !key.includes('currency')) ||
    (path.includes('salary') && !path.includes('currency')) ||
    label.includes('ctc') ||
    (label.includes('salary') && !label.includes('currency'));

  if (isSalaryField) {
    if (raw === undefined || raw === null || raw === '') return '';
    const str = String(raw).trim();
    if (!str) return '';
    if (/LPA|Lakhs?/i.test(str)) return str;

    const cleanStr = str.replace(/[^0-9.]/g, '');
    if (!cleanStr) return str;

    let num = Number(cleanStr);
    if (isNaN(num)) return str;

    if (num > 100) {
      num = num / 100000;
    }

    const formattedNum = Number(num.toFixed(2)).toString();
    return `${formattedNum} LPA`;
  }

  // Format Experience fields with 'years' / 'year' suffix (excluding any salary/CTC fields)
  const isExpField =
    !isSalaryField &&
    (['cand_totalexp', 'cand_relexp', 'job_expmin', 'job_expmax'].includes(key) ||
      key.includes('experience') ||
      path.includes('experience') ||
      label.includes('experience') ||
      (key.includes('exp') && !key.includes('expected')));

  if (isExpField) {
    if (raw === undefined || raw === null || raw === '') return '';
    const str = String(raw).trim();
    if (!str) return '';
    if (/years?|yrs?/i.test(str)) return str;
    const num = Number(str);
    if (!isNaN(num)) {
      return num === 1 ? `${num} year` : `${num} years`;
    }
    return `${str} years`;
  }

  switch (fieldDef.type) {
    case 'date': {
      if (!raw) return '';
      const d = new Date(raw);
      return isNaN(d.getTime()) ? '' : d;
    }
    case 'number': {
      if (raw === undefined || raw === null || raw === '') return '';
      const n = Number(raw);
      return isNaN(n) ? '' : n;
    }
    case 'array': {
      if (Array.isArray(raw)) return raw.join(', ');
      return raw == null ? '' : String(raw);
    }
    case 'boolean':
      return raw === true ? 'Yes' : raw === false ? 'No' : '';
    case 'string':
    default:
      return raw == null ? '' : String(raw);
  }
}

// ---- aggregation builder & projection -------------------------------------

/**
 * Builds a minimal projection object containing ONLY fields requested by selectedFields
 * and any specific paths needed by computed fields. Excludes large blobs and unneeded models.
 */
function buildProjection(reportType, selectedFields, role) {
  const fieldMap = getFieldMap(reportType, role);
  const proj = { _id: 1, createdAt: 1 };

  (selectedFields || []).forEach((k) => {
    const f = fieldMap[k];
    if (!f) return;
    if (f.path) {
      proj[f.path] = 1;
    }
    if (f.compute) {
      switch (f.compute) {
        case 'tp_status':
        case 'co_status':
          proj['userInfo.status'] = 1;
          proj['verificationStatus'] = 1;
          break;
        case 'cand_displayStatus':
          proj['status'] = 1;
          proj['jobInfo.status'] = 1;
          proj['rounds.status'] = 1;
          break;
        case 'cand_fullName':
          proj['firstName'] = 1;
          proj['lastName'] = 1;
          break;
        case 'cand_education':
          proj['profile.education'] = 1;
          break;
        case 'cand_aiEducation':
          proj['resumeAnalysis.scoreBreakdown.education.candidateEducation'] = 1;
          proj['resumeAnalysis.education'] = 1;
          proj['resumeAnalysis.aiData.profile.education'] = 1;
          break;
        case 'cand_currentCompany':
          proj['profile.currentCompany'] = 1;
          break;
        case 'cand_aiCurrentCompany':
          proj['resumeAnalysis.aiData.profile.currentCompany'] = 1;
          proj['resumeAnalysis.currentCompany'] = 1;
          proj['resumeAnalysis.aiData.profile.experience'] = 1;
          proj['profile.experience'] = 1;
          break;
        case 'cand_writeup':
          proj['profile.writeup'] = 1;
          proj['submissionMetadata.partnerNotes'] = 1;
          proj['adminQueue.reviewNotes'] = 1;
          proj['resumeAnalysis.summary'] = 1;
          break;
        case 'rej_rejectedBy':
          proj['reviewedByUser.email'] = 1;
          proj['reviewedByUser.name'] = 1;
          proj['reviewedByUser.firstName'] = 1;
          proj['reviewedByUser.lastName'] = 1;
          break;
        case 'submissionToHireRatio':
          proj['metrics.totalSubmissions'] = 1;
          proj['metrics.totalPlacements'] = 1;
          break;
      }
    }
  });

  return proj;
}

// Returns a Mongoose aggregation cursor for the report.
async function buildCursor({ reportType, user, selectedFields, filters, scope = 'master' }) {
  const def = reportFieldRegistry[reportType];
  const Model = mongoose.model(BASE_MODEL[def.base]);

  const resolvedScope = await resolveScope(user, def, scope);
  if (resolvedScope === null) {
    // Caller has no scoping entity -> no data
    return null;
  }

  const filterMatch = await buildFilterMatch(def, filters);
  const match = { ...resolvedScope, ...filterMatch };

  // If specific candidates are selected, filter by their IDs
  const candidateIds = filters?.candidateIds || filters?.candidates;
  if (candidateIds && Array.isArray(candidateIds) && candidateIds.length > 0 && def.base === 'candidates') {
    const validIds = candidateIds.map(toObjectId).filter(Boolean);
    if (validIds.length > 0) {
      match._id = { $in: validIds };
    }
  }

  if (user.role === 'company' && !def.scope && def.base === 'candidates') {
    const companyUserId = user.createdBy || user._id;
    const doc = await Company.findOne({ user: companyUserId }).select('_id').lean();
    if (doc) {
      match.company = doc._id;
    }
  }

  console.log(`[reports] buildCursor: base=${def.base}, scope=${scope}, resolvedScope=`, resolvedScope, 'match=', match);

  const pipeline = [
    { $match: match },
    { $sort: { createdAt: -1 } }
  ];

  const proj = buildProjection(reportType, selectedFields, user?.role);
  const projKeys = Object.keys(proj);

  // Joins declared in the registry — ONLY join lookups actually referenced by selected fields
  (def.lookups || []).forEach((lk) => {
    const isNeeded = projKeys.some((k) => k === lk.as || k.startsWith(lk.as + '.'));
    if (isNeeded) {
      pipeline.push({
        $lookup: {
          from: lk.from,
          localField: lk.localField,
          foreignField: lk.foreignField,
          as: lk.as
        }
      });
      pipeline.push({
        $unwind: { path: `$${lk.as}`, preserveNullAndEmptyArrays: true }
      });
    }
  });

  // Project ONLY required fields to minimize memory & CPU overhead
  if (projKeys.length > 2) {
    pipeline.push({ $project: proj });
  }

  // Stream in batches of 500 documents for maximum network/RAM efficiency
  return Model.aggregate(pipeline)
    .allowDiskUse(true)
    .cursor({ batchSize: 500 });
}

// ---- preview headers (no DB query) ----------------------------------------

function previewHeaders(reportType, selectedFields, role) {
  const fieldMap = getFieldMap(reportType, role);
  return (selectedFields || [])
    .map((k) => fieldMap[k])
    .filter(Boolean)
    .map((f) => f.label);
}

// ---- Excel streaming ------------------------------------------------------

function sheetName(reportType) {
  return (reportFieldRegistry[reportType]?.label || 'Report')
    .replace(/[^A-Za-z0-9 ]/g, '')
    .slice(0, 31);
}

/**
 * Stream the report directly to the HTTP response using ExcelJS WorkbookWriter.
 * Keeps memory usage flat (~20MB) and sends HTTP headers/bytes immediately,
 * preventing Nginx/Cloudflare 504 timeouts and unblocking the Node.js event loop.
 */
async function streamReportToResponse({ res, reportType, selectedFields, cursor, fileName, role }) {
  const fieldMap = getFieldMap(reportType, role);
  const orderedFields = (selectedFields || []).map((k) => fieldMap[k]).filter(Boolean);

  // Set HTTP headers immediately so proxy/browser sees active streaming
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.setHeader('Cache-Control', 'no-store');

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: res,
    useStyles: true,
    useSharedStrings: false,
  });

  const ws = workbook.addWorksheet(sheetName(reportType), { views: [{ state: 'frozen', ySplit: 1 }] });

  // Column widths + date formatting
  ws.columns = orderedFields.map((f) => ({
    header: f.label,
    key: f.key,
    width: ['cand_resume', 'cand_resumeUrl', 'cand_linkedin'].includes(f.key)
      ? 36
      : Math.min(Math.max((f.label || '').length + 4, 12), 48),
    style: f.type === 'date' ? { numFmt: 'yyyy-mm-dd' } : undefined
  }));

  // Style the header row
  const headerRow = ws.getRow(1);
  headerRow.font = { bold: true };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFE2E8F0' }
  };
  headerRow.alignment = { vertical: 'middle', horizontal: 'left' };
  headerRow.commit(); // Flush header row immediately

  let rowCount = 0;
  if (cursor) {
    try {
      for await (const doc of cursor) {
        if (res.writableEnded || res.closed) {
          console.warn(`[reports] Client closed connection during ${fileName}`);
          break;
        }
        const rowValues = orderedFields.map((f) => formatValue(doc, f));
        const row = ws.addRow(rowValues);
        row.commit(); // Flush row immediately to stream, freeing document memory
        rowCount++;
      }
    } catch (streamErr) {
      console.error(`[reports] Error during cursor streaming for ${fileName}:`, streamErr);
    }
  }

  try {
    ws.commit();
    await workbook.commit();
  } catch (commitErr) {
    console.error(`[reports] Error committing workbook for ${fileName}:`, commitErr);
  }

  console.log(`[reports] ${fileName}: ${rowCount} data rows streamed successfully`);
  return rowCount;
}

/**
 * Run the aggregation and return sample rows as JSON (no streaming).
 * Useful for debugging: POST /api/reports/debug
 */
async function debugQuery({ reportType, user, selectedFields, filters, scope = 'master' }) {
  const def = reportFieldRegistry[reportType];
  if (!def) throw new Error('Unknown report type');

  const Model = mongoose.model(BASE_MODEL[def.base]);
  const resolvedScope = await resolveScope(user, def, scope);

  const filterMatch = await buildFilterMatch(def, filters);
  const match = { ...(resolvedScope || {}), ...filterMatch };

  const pipeline = [
    { $match: match },
    { $sort: { createdAt: -1 } }
  ];

  const proj = buildProjection(reportType, selectedFields, user?.role);
  const projKeys = Object.keys(proj);

  (def.lookups || []).forEach((lk) => {
    const isNeeded = projKeys.some((k) => k === lk.as || k.startsWith(lk.as + '.'));
    if (isNeeded) {
      pipeline.push({
        $lookup: {
          from: lk.from,
          localField: lk.localField,
          foreignField: lk.foreignField,
          as: lk.as
        }
      });
      pipeline.push({
        $unwind: { path: `$${lk.as}`, preserveNullAndEmptyArrays: true }
      });
    }
  });

  const limitValue = typeof filters?.limit !== "undefined" ? parseInt(filters.limit, 10) : 5;
  if (limitValue > 0) {
    pipeline.push({ $limit: limitValue });
  }

  if (projKeys.length > 2) {
    pipeline.push({ $project: proj });
  }

  const sampleRows = await Model.aggregate(pipeline).allowDiskUse(true);
  const totalCount = await Model.countDocuments(match);

  const fieldMap = getFieldMap(reportType, user?.role);
  const orderedFields = (selectedFields || []).map((k) => fieldMap[k]).filter(Boolean);

  // Format the sample rows the same way the Excel builder does
  const formattedRows = sampleRows.map((doc) => {
    const row = {};
    orderedFields.forEach((f) => {
      row[f.key] = formatValue(doc, f);
    });
    return row;
  });

  return {
    totalCount,
    sampleRows: formattedRows,
    pipeline,
    scope,
    match
  };
}

module.exports = {
  getReportTypesForRole,
  resolveScope,
  buildFilterMatch,
  buildCursor,
  previewHeaders,
  streamReportToResponse,
  debugQuery,
  sheetName
};
