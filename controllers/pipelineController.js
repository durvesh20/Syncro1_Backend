/**
 * pipelineController.js
 * Phase 1 endpoints — application-level pipeline actions.
 * All DB writes go through the FSM; direct status mutation is forbidden.
 */

const Candidate = require('../models/Candidate');
const InterviewSlot = require('../models/InterviewSlot');
const Job = require('../models/Job');
const {
  transition,
  validatePipelineTemplate,
  getInitialRoundState,
  PIPELINE_STATES,
  ACTIONS,
  ROLES,
} = require('../services/pipelineStateMachine');
const auditService = require('../services/auditService');

// ─── helpers ─────────────────────────────────────────────────────────────────

function roleFromReq(req) {
  // Map Syncro1 DB role strings to FSM role constants
  const map = {
    company: ROLES.COMPANY,
    talent_partner: ROLES.TALENT_PARTNER,
    candidate: ROLES.CANDIDATE,
    admin: ROLES.ADMIN,
    sub_admin: ROLES.ADMIN,  // sub_admin is also read-only in pipeline
    super_admin: ROLES.ADMIN,
  };
  return map[req.user?.role] || req.user?.role;
}

async function verifyCompanyCandidateOwnership(candidateId, userId) {
  const User = require('../models/User');
  const user = await User.findById(userId);
  const isAdmin = user && (user.role === 'admin' || user.role === 'super_admin' || user.role === 'sub_admin');

  const candidate = await Candidate.findById(candidateId).populate('job').populate('assignedSlot');
  if (!candidate) throw Object.assign(new Error('Candidate not found'), { statusCode: 404 });

  if (isAdmin) {
    return { candidate, company: null };
  }

  const Company = require('../models/Company');
  const companyLookup = user?.createdBy
    ? { $or: [{ user: userId }, { user: user.createdBy }] }
    : { user: userId };
  let company = await Company.findOne(companyLookup);
  if (!company && user?.company) {
    company = await Company.findById(user.company);
  }
  if (!company) throw Object.assign(new Error('Company profile not found'), { statusCode: 403 });

  const candCompanyId = candidate.company?._id
    ? candidate.company._id.toString()
    : candidate.company?.toString();

  if (candCompanyId && candCompanyId !== company._id.toString()) {
    throw Object.assign(new Error('Access denied: candidate does not belong to your company'), { statusCode: 403 });
  }
  return { candidate, company };
}

function writeAudit(candidate, { actorId, actorRole, actorEmail, actorFirstName, actorLastName, action, fromState, toState, reason, roundIndex }) {
  // actorEmail / names are optional here: callers that have req.user to hand may
  // pass them, and the Candidate pre('save') hook backfills any that are absent,
  // so every entry ends up self-contained regardless of the call site.
  candidate.auditTrail.push({
    actorId,
    actorRole,
    actorEmail,
    actorFirstName,
    actorLastName,
    action,
    fromState,
    toState,
    reason,
    roundIndex,
    timestamp: new Date()
  });
}

// Returns a plain-object copy of an audit trail with the actor's email/name
// filled in. Entries written since identity snapshotting carry it already;
// older ones only have actorId, so look those up. Read-only: never touches the
// candidate document, so it is safe on handlers that also save.
async function withAuditActors(auditTrail) {
  const entries = (auditTrail || []).map((e) => (typeof e.toObject === 'function' ? e.toObject() : { ...e }));
  const needs = entries.filter((e) => e && e.actorId && !e.actorEmail);
  if (needs.length === 0) return entries;

  try {
    // User is required lazily elsewhere in this file too (no module-level import).
    const User = require('../models/User');
    const ids = [...new Set(needs.map((e) => String(e.actorId)))];
    const users = await User.find({ _id: { $in: ids } })
      .select('email firstName lastName role')
      .lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    for (const e of needs) {
      const u = byId.get(String(e.actorId));
      if (!u) continue;
      e.actorEmail = u.email || '';
      e.actorFirstName = u.firstName || '';
      e.actorLastName = u.lastName || '';
      if (!e.actorRole) e.actorRole = u.role || '';
    }
  } catch (err) {
    console.error('[PIPELINE_AUDIT] Failed to resolve actor identity:', err.message);
  }
  return entries;
}

async function sendPipelineEmail(role, candidateId, subject, htmlContent) {
  try {
    const candidate = await Candidate.findById(candidateId)
      .populate({ path: 'company', populate: { path: 'user', select: 'email' } })
      .populate({ path: 'submittedBy', populate: { path: 'user', select: 'email' } });
      
    if (!candidate) return;
    
    let targetEmail = null;
    if (role === 'company' && candidate.company?.user?.email) {
      targetEmail = candidate.company.user.email;
    } else if (role === 'partner' && candidate.submittedBy?.user?.email) {
      targetEmail = candidate.submittedBy.user.email;
    }
    
    if (targetEmail) {
      const emailService = require('../services/emailService');
      await emailService.sendEmail({
        to: targetEmail,
        subject,
        html: htmlContent
      });
    }
  } catch (err) {
    console.error(`[PIPELINE] Failed to send email to ${role}:`, err.message);
  }
}

function handleFsmError(fsmResult, res) {
  console.error('[PIPELINE FSM ERROR REJECTED]', {
    ok: fsmResult.ok,
    code: fsmResult.code,
    error: fsmResult.error,
    meta: fsmResult.meta
  });
  const statusMap = { FORBIDDEN: 403, ADMIN_READONLY: 403, RESCHEDULE_CAP: 422, TERMINAL_STATE: 422 };
  const httpStatus = statusMap[fsmResult.code] || 400;
  return res.status(httpStatus).json({ success: false, message: fsmResult.error, code: fsmResult.code });
}

// ─── POST /api/companies/candidates/:id/shortlist ─────────────────────────────
// Extends the existing shortlistCandidate — re-uses same route but wires FSM.
// Called after SUBMITTED; moves candidate to SHORTLISTED in our pipeline context.
exports.pipelineShortlist = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    // The existing lifecycle service already handles SUBMITTED → SHORTLISTED.
    // We only need to handle the case where it arrives already at SHORTLISTED
    // (or re-shortlisting from REJECTED — see pipelineReShortlist below).
    // For forward compatibility, accept from SUBMITTED too.
    const allowedFrom = ['SENT_TO_CLIENT', 'SUBMITTED', 'COMPANY_REVIEW', 'CLIENT_REVIEW', 'CLIENT_SCREEN_SELECT'];
    if (!allowedFrom.includes(fromState)) {
      return res.status(400).json({
        success: false,
        message: `Cannot shortlist from status "${fromState}". Allowed from: ${allowedFrom.join(', ')}`
      });
    }

    let toState = PIPELINE_STATES.SHORTLISTED;
    await candidate.populate('job');

    if (candidate.job && candidate.job.pipelineTemplate && candidate.job.pipelineTemplate.length > 0) {
      const normalized = candidate.job.pipelineTemplate.map((r, i) => ({
        roundType: r.roundType,
        order: r.order ?? i + 1
      }));
      candidate.pipelineTemplate = normalized;
      candidate.rounds = normalized.map(r => ({
        roundType: r.roundType,
        order: r.order,
        status: getInitialRoundState(r.roundType),
        slots: [],
        rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 }
      }));
      if (candidate.rounds.length > 0) {
        toState = candidate.rounds[0].status;
      }
    }

    candidate.status = toState;
    candidate.statusHistory.push({ status: toState, changedBy: req.user._id, changedAt: new Date(), notes: req.body.notes || 'Shortlisted' });
    writeAudit(candidate, { actorId: req.user._id, actorRole: role, action: ACTIONS.SHORTLIST, fromState, toState, reason: req.body.notes });
    await candidate.save();

    await auditService.log({ actor: req.user._id, actorRole: req.user.role, actorEmail: req.user.email, action: 'PIPELINE_SHORTLIST', entityType: 'CandidateApplication', entityId: candidate._id, description: `Candidate shortlisted`, ipAddress: req.ip });

    await sendPipelineEmail('partner', candidate._id, `🎉 Candidate Shortlisted - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #10b981 0%, #059669 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">🎉 Candidate Shortlisted</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>Great news! Your candidate, <strong>${candidate.firstName} ${candidate.lastName}</strong>, has been shortlisted for the <strong>${candidate.job?.title}</strong> role.</p>
          <p>You can check the candidate's progress in your dashboard.</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Candidate shortlisted', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] shortlist error:', err);
    res.status(500).json({ success: false, message: 'Failed to shortlist candidate' });
  }
};

// ─── Helper: Free uncompleted allotted slot and open to others on rejection ──
async function freeCandidateSlotIfUncompleted(candidate, actorUser, role, reason, action = 'REJECT') {
  try {
    const COMPLETED_INTERVIEW_STATES = [
      PIPELINE_STATES.INTERVIEW_CONDUCTED,
      PIPELINE_STATES.ROUND_SELECTED_NEXT,
      PIPELINE_STATES.ROUND_SELECTED_DIRECT_HR,
      PIPELINE_STATES.HR_SELECTED,
      PIPELINE_STATES.OFFER_SENT,
      PIPELINE_STATES.OFFER_ACCEPTED,
      PIPELINE_STATES.ONBOARDING,
      PIPELINE_STATES.JOINED,
    ];

    const candidateIdStr = candidate._id ? candidate._id.toString() : '';
    const assignedSlotId = candidate.assignedSlot?._id || candidate.assignedSlot;
    const assignedSlotIdStr = assignedSlotId ? assignedSlotId.toString() : '';

    const queryConditions = [
      { candidateId: candidate._id },
      { 'bookedCandidates.candidate': candidate._id }
    ];
    if (assignedSlotId) {
      queryConditions.unshift({ _id: assignedSlotId });
    }

    const slots = await InterviewSlot.find({ $or: queryConditions });
    const now = new Date();

    if (slots && slots.length > 0) {
      for (const slot of slots) {
        // Determine slot date & time
        let isPastSlot = false;
        if (slot.date) {
          const slotDate = new Date(slot.date);
          if (slot.startTime) {
            const parts = slot.startTime.trim().split(' ');
            if (parts.length === 2) {
              let [hours, minutes] = parts[0].split(':').map(Number);
              const modifier = parts[1].toUpperCase();
              if (modifier === 'PM' && hours < 12) hours += 12;
              if (modifier === 'AM' && hours === 12) hours = 0;
              slotDate.setHours(hours, minutes, 0, 0);
            }
          } else {
            slotDate.setHours(23, 59, 59, 999);
          }
          isPastSlot = slotDate < now;
        }

        const isCurrentAssignedSlot = assignedSlotIdStr && slot._id.toString() === assignedSlotIdStr;
        const isTaggedToThisCand = Boolean(
          slot.isTagged && slot.candidateId && slot.candidateId.toString() === candidateIdStr
        );

        // If slot is in the past and NOT the candidate's currently assigned or tagged slot,
        // it belongs to an older completed round — do not modify it.
        if (isPastSlot && !isCurrentAssignedSlot && !isTaggedToThisCand) {
          continue;
        }

        // If candidate's status before rejection was already marked as interview conducted or beyond,
        // and the slot is in the past, then this interview was already conducted in reality.
        if (COMPLETED_INTERVIEW_STATES.includes(candidate.status) && isPastSlot) {
          continue;
        }

        // Untag slot if tagged for this candidate
        if (isTaggedToThisCand || (slot.candidateId && slot.candidateId.toString() === candidateIdStr)) {
          slot.isTagged = false;
          slot.candidateId = null;
          slot.maxCandidates = slot.maxCandidates || 1;
        }

        // Remove candidate from bookedCandidates
        slot.bookedCandidates = (slot.bookedCandidates || []).filter(
          b => b.candidate && b.candidate.toString() !== candidateIdStr
        );

        // Recalculate available spots
        const activeBookings = slot.bookedCandidates.filter(b => b.bookingStatus === 'BOOKED').length;
        slot.availableSpots = Math.max(0, (slot.maxCandidates || 1) - activeBookings);

        // Reopen slot status to ACTIVE if spots are available and slot is not CANCELLED
        if (slot.availableSpots > 0 && slot.status !== 'CANCELLED') {
          slot.status = 'ACTIVE';
        }

        // Log slot activity
        slot.activityLogs = slot.activityLogs || [];
        const actorName = actorUser
          ? `${actorUser.firstName || ''} ${actorUser.lastName || ''}`.trim() || actorUser.email || 'User'
          : 'User';
        const candName = `${candidate.firstName || ''} ${candidate.lastName || ''}`.trim() || 'Candidate';

        slot.activityLogs.push({
          action: 'SLOT_OPENED_ON_REJECT',
          performedBy: actorUser?._id || null,
          performedByRole: role || 'company',
          performedByName: actorName,
          details: `${candName} was rejected (${action}). Slot opened to candidate pool. Reason: ${reason || ''}`.trim(),
          timestamp: new Date()
        });

        await slot.save();
      }
    }

    // Clear candidate slot assignments
    candidate.assignedSlot = null;
    candidate.interviewConfig = null;

    // Clear active uncompleted round slots in candidate.rounds
    if (Array.isArray(candidate.rounds)) {
      for (const r of candidate.rounds) {
        if (!COMPLETED_INTERVIEW_STATES.includes(r.status)) {
          r.slots = [];
        }
      }
    }
  } catch (err) {
    console.error('[PIPELINE] Error in freeCandidateSlotIfUncompleted:', err);
  }
}

// ─── PUT /api/companies/candidates/:id/pipeline/reject ───────────────────────
exports.pipelineReject = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { reason } = req.body;

    if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
      return res.status(400).json({ success: false, message: 'A reason is required (minimum 5 characters).', code: 'REASON_REQUIRED' });
    }

    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    let toState;
    const allowedFrom = ['SENT_TO_CLIENT', 'SUBMITTED', 'COMPANY_REVIEW', 'CLIENT_REVIEW', 'CLIENT_SCREEN_SELECT'];
    if (allowedFrom.includes(fromState)) {
      toState = PIPELINE_STATES.REJECTED;
    } else {
      const fsm = transition({ currentState: fromState, action: ACTIONS.REJECT, role, payload: { reason } });
      if (!fsm.ok) return handleFsmError(fsm, res);
      toState = fsm.nextState;
    }

    // Free any allotted interview slot if interview was not completed
    await freeCandidateSlotIfUncompleted(candidate, req.user, role, reason, ACTIONS.REJECT);

    candidate.status = toState;
    candidate.statusHistory.push({ status: toState, changedBy: req.user._id, changedAt: new Date(), notes: reason });
    writeAudit(candidate, { actorId: req.user._id, actorRole: role, action: ACTIONS.REJECT, fromState, toState, reason });
    await candidate.save();

    await auditService.log({ actor: req.user._id, actorRole: req.user.role, actorEmail: req.user.email, action: 'PIPELINE_REJECT', entityType: 'CandidateApplication', entityId: candidate._id, description: `Candidate rejected. Reason: ${reason}`, ipAddress: req.ip });

    await sendPipelineEmail('partner', candidate._id, `❌ Candidate Status Update - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #ef4444 0%, #b91c1c 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Candidate Status Update</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>Unfortunately, your candidate, <strong>${candidate.firstName} ${candidate.lastName}</strong>, has been rejected for the <strong>${candidate.job?.title}</strong> role.</p>
          <p><strong>Reason:</strong> ${reason}</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Candidate rejected', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] reject error:', err);
    res.status(500).json({ success: false, message: 'Failed to reject candidate' });
  }
};

// ─── Shared helper for global force-reject (used by two endpoints below) ──────
async function _performGlobalReject({ req, res, reason, action, auditAction, targetState }) {
  try {
    const role = roleFromReq(req);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    // Only block JOINED — candidate has already joined the company
    if (fromState === 'JOINED') {
      return res.status(422).json({
        success: false,
        message: 'Cannot reject a candidate who has already joined.',
        code: 'ALREADY_JOINED'
      });
    }

    const toState = targetState || PIPELINE_STATES.REJECTED;
    const actorEmail = req.user.email || '';
    const actorFirstName = req.user.firstName || '';
    const actorLastName = req.user.lastName || '';

    // Free any allotted interview slot if interview was not completed
    await freeCandidateSlotIfUncompleted(candidate, req.user, role, reason, action);

    candidate.status = toState;
    candidate.statusHistory.push({
      status: toState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: reason
    });

    // Update active round in candidate.rounds array to match targetState
    if (Array.isArray(candidate.rounds)) {
      for (const r of candidate.rounds) {
        if (!r.outcome || !r.outcome.decision) {
          r.status = toState;
          r.outcome = {
            decision: toState,
            decidedBy: req.user._id,
            decidedAt: new Date(),
            notes: reason
          };
          r.slots = [];
          break;
        }
      }
    }

    // Enriched audit trail entry with full actor identity
    candidate.auditTrail.push({
      actorId:        req.user._id,
      actorRole:      role,
      actorEmail,
      actorFirstName,
      actorLastName,
      action,
      fromState,
      toState,
      reason,
      timestamp:      new Date()
    });

    await candidate.save();

    await auditService.log({
      actor:       req.user._id,
      actorRole:   req.user.role,
      actorEmail,
      action:      auditAction,
      entityType:  'CandidateApplication',
      entityId:    candidate._id,
      description: `[${actorFirstName} ${actorLastName} | ${actorEmail}] ${auditAction} from ${fromState}. Reason: ${reason}`,
      notes:       reason,
      ipAddress:   req.ip,
      userAgent:   req.headers['user-agent']
    });

    try {
      await candidate.populate('job');
      await sendPipelineEmail('partner', candidate._id, `❌ Candidate Status Update - ${candidate.job?.title}`,
        `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
          <div style="background: linear-gradient(135deg, #ef4444 0%, #b91c1c 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
            <h2 style="margin: 0; font-size: 20px;">Candidate Status Update</h2>
          </div>
          <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
            <p>Hello Team,</p>
            <p>Your candidate, <strong>${candidate.firstName} ${candidate.lastName}</strong>, has been updated for the <strong>${candidate.job?.title}</strong> role.</p>
            <p><strong>Status:</strong> ${toState.replace(/_/g, ' ')}</p>
            <p><strong>Reason:</strong> ${reason}</p>
          </div>
        </div>`
      );
    } catch (emailErr) {
      console.error('[PIPELINE] Error sending global reject notification email:', emailErr);
    }

    return res.json({
      success: true,
      message: 'Candidate status updated',
      data: { candidateId: candidate._id, status: candidate.status, fromState, reason }
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error(`[PIPELINE] ${action} error:`, err);
    return res.status(500).json({ success: false, message: 'Failed to update candidate status' });
  }
}

// ─── PUT /api/companies/candidates/:id/pipeline/global-reject ─────────────────
// ─── PUT /api/admin/candidates/:id/pipeline/global-reject ─────────────────────
// Global reject — forces REJECTED from ANY active stage. Requires reason (min 5 chars).
// Available to company + admin/sub_admin. Blocked only if candidate has already JOINED.
exports.pipelineGlobalReject = async (req, res) => {
  const { reason } = req.body;
  if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
    return res.status(400).json({
      success: false,
      message: 'A reason is required (minimum 5 characters).',
      code: 'REASON_REQUIRED'
    });
  }
  return _performGlobalReject({
    req, res,
    reason: reason.trim(),
    action:      ACTIONS.GLOBAL_REJECT,
    auditAction: 'PIPELINE_GLOBAL_REJECT',
    targetState: PIPELINE_STATES.REJECTED
  });
};

// ─── PUT /api/companies/candidates/:id/pipeline/client-portal-duplicate ───────
// ─── PUT /api/admin/candidates/:id/pipeline/client-portal-duplicate ───────────
// Client Portal Duplicate — forces status CLIENT_PORTAL_DUPLICATE with fixed reason.
// No body required. Available to company + admin/sub_admin. Blocked only if JOINED.
exports.pipelineClientPortalDuplicate = async (req, res) => {
  return _performGlobalReject({
    req, res,
    reason:      'Duplicate entry in Client Portal',
    action:      ACTIONS.CLIENT_PORTAL_DUPLICATE,
    auditAction: 'PIPELINE_CLIENT_PORTAL_DUPLICATE',
    targetState: PIPELINE_STATES.CLIENT_PORTAL_DUPLICATE
  });
};

// ─── PUT /api/companies/candidates/:id/pipeline/candidate-drop ────────────────
// ─── PUT /api/admin/candidates/:id/pipeline/candidate-drop ────────────────────
// Candidate Drop — forces status CANDIDATE_DROP with reason (plus optional custom details).
// Available to company + admin/sub_admin. Blocked only if JOINED.
exports.pipelineCandidateDrop = async (req, res) => {
  const customReason = req.body?.reason || req.body?.notes;
  if (!customReason || typeof customReason !== 'string' || customReason.trim().length < 5) {
    return res.status(400).json({
      success: false,
      message: 'A rejection reason is mandatory (minimum 5 characters).',
      code: 'REASON_REQUIRED'
    });
  }
  const finalReason = `Candidate Drop: ${customReason.trim()}`;

  return _performGlobalReject({
    req, res,
    reason:      finalReason,
    action:      ACTIONS.CANDIDATE_DROP,
    auditAction: 'PIPELINE_CANDIDATE_DROP',
    targetState: PIPELINE_STATES.CANDIDATE_DROP
  });
};

// ─── PUT /api/companies/candidates/:id/pipeline/re-shortlist ─────────────────
exports.pipelineReShortlist = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.RE_SHORTLIST, role, payload: req.body });
    if (!fsm.ok) return handleFsmError(fsm, res);

    await freeCandidateSlotIfUncompleted(candidate, req.user, role, 'Candidate re-shortlisted', 'RE_SHORTLIST');

    await candidate.populate('job');

    let toState = PIPELINE_STATES.SHORTLISTED;
    let template = candidate.pipelineTemplate;

    if ((!template || template.length === 0) && candidate.job && candidate.job.pipelineTemplate && candidate.job.pipelineTemplate.length > 0) {
      template = candidate.job.pipelineTemplate;
    }

    if (template && template.length > 0) {
      const normalized = template.map((r, i) => ({
        roundType: r.roundType,
        order: r.order ?? i + 1
      }));
      candidate.pipelineTemplate = normalized;
      candidate.rounds = normalized.map(r => ({
        roundType: r.roundType,
        order: r.order,
        status: getInitialRoundState(r.roundType),
        slots: [],
        rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 }
      }));
      if (candidate.rounds.length > 0) {
        toState = candidate.rounds[0].status;
      }
    }

    candidate.status = toState;
    candidate.assignedSlot = null;
    candidate.interviewConfig = null;
    candidate.rejectionReason = undefined;
    candidate.rejectionNotes = undefined;
    candidate.rejection = undefined;
    candidate.statusHistory.push({ status: toState, changedBy: req.user._id, changedAt: new Date(), notes: req.body.notes || 'Re-shortlisted' });
    writeAudit(candidate, { actorId: req.user._id, actorRole: role, action: ACTIONS.RE_SHORTLIST, fromState, toState, reason: req.body.notes });
    await candidate.save();

    await auditService.log({ actor: req.user._id, actorRole: req.user.role, actorEmail: req.user.email, action: 'PIPELINE_RE_SHORTLIST', entityType: 'Candidate', entityId: candidate._id, description: 'Candidate re-shortlisted after rejection', ipAddress: req.ip });

    res.json({ success: true, message: 'Candidate re-shortlisted', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] re-shortlist error:', err);
    res.status(500).json({ success: false, message: 'Failed to re-shortlist candidate' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/template ────────────────────
// Define/replace the round sequence for this candidate.
exports.definePipelineTemplate = async (req, res) => {
  try {
    const { rounds } = req.body; // [{ roundType, order }]
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);

    const ALLOWED_INITIAL_STATES = [
      PIPELINE_STATES.SHORTLISTED,
      PIPELINE_STATES.SLOTS_NOT_PUBLISHED,
      PIPELINE_STATES.ASSESSMENT_PENDING
    ];
    if (!ALLOWED_INITIAL_STATES.includes(candidate.status)) {
      return res.status(400).json({ success: false, message: `Pipeline can only be defined when candidate is in initial stages (SHORTLISTED, SLOTS_NOT_PUBLISHED, ASSESSMENT_PENDING). Current status: ${candidate.status}` });
    }

    const validation = validatePipelineTemplate(rounds);
    if (!validation.ok) return res.status(400).json({ success: false, message: validation.error });

    // Assign order if not provided
    const normalized = rounds.map((r, i) => ({ roundType: r.roundType, order: r.order ?? i + 1 }));

    candidate.pipelineTemplate = normalized;

    // Initialise rounds array (execution state) — each round starts in its initial state
    candidate.rounds = normalized.map(r => ({
      roundType: r.roundType,
      order: r.order,
      status: getInitialRoundState(r.roundType),
      slots: [],
      rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 },
    }));

    // Auto-advance top-level candidate status to the first round's initial state
    if (candidate.rounds.length > 0) {
      candidate.status = candidate.rounds[0].status;
      candidate.statusHistory.push({
        status: candidate.status,
        changedBy: req.user._id,
        changedAt: new Date(),
        notes: `Pipeline template defined: started first round (${candidate.rounds[0].roundType})`
      });
    }

    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: roleFromReq(req),
      action: ACTIONS.DEFINE_PIPELINE,
      fromState: PIPELINE_STATES.SHORTLISTED,
      toState: candidate.status,
      reason: `Pipeline defined: ${normalized.map(r => r.roundType).join(' → ')}`
    });

    await candidate.save();

    await auditService.log({ actor: req.user._id, actorRole: req.user.role, actorEmail: req.user.email, action: 'PIPELINE_TEMPLATE_DEFINED', entityType: 'Candidate', entityId: candidate._id, description: `Pipeline template defined: ${normalized.map(r => r.roundType).join(' → ')}`, ipAddress: req.ip });

    res.status(201).json({
      success: true,
      message: 'Pipeline template saved',
      data: {
        candidateId: candidate._id,
        pipelineTemplate: candidate.pipelineTemplate,
        rounds: candidate.rounds.map(r => ({ roundType: r.roundType, order: r.order, status: r.status }))
      }
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] definePipelineTemplate error:', err);
    res.status(500).json({ success: false, message: 'Failed to define pipeline template' });
  }
};

// Define/replace the round sequence for a Job position.
// POST /api/companies/jobs/:jobId/pipeline/template
exports.defineJobPipelineTemplate = async (req, res) => {
  try {
    const { rounds } = req.body; // [{ roundType, order }]
    const { jobId } = req.params;

    const job = await Job.findById(jobId);
    if (!job) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    const isAdmin = ['admin', 'super_admin', 'sub_admin'].includes(req.user.role);

    if (!isAdmin) {
      const Company = require('../models/Company');
      const companyLookup = req.user?.createdBy
        ? { $or: [{ user: req.user._id }, { user: req.user.createdBy }] }
        : { user: req.user._id };
      let company = await Company.findOne(companyLookup);
      if (!company && req.user?.company) {
        company = await Company.findById(req.user.company);
      }
      if (!company) {
        return res.status(403).json({ success: false, message: 'Company profile not found' });
      }

      if (job.company.toString() !== company._id.toString()) {
        return res.status(403).json({ success: false, message: 'Access denied: Job does not belong to your company' });
      }
    }

    const validation = validatePipelineTemplate(rounds);
    if (!validation.ok) {
      return res.status(400).json({ success: false, message: validation.error });
    }

    const normalized = rounds.map((r, i) => ({
      roundType: r.roundType,
      order: r.order ?? i + 1
    }));

    job.pipelineTemplate = normalized;
    await job.save();

    // Auto-initialize currently shortlisted / active candidates who haven't progressed past round outcomes
    const nonTerminalStates = [
      'SENT_TO_CLIENT', 'SUBMITTED', 'COMPANY_REVIEW', 'CLIENT_REVIEW', 'SHORTLISTED',
      'SLOTS_NOT_PUBLISHED', 'SLOTS_PUBLISHED',
      'ASSESSMENT_PENDING', 'ASSESSMENT_LINK_SENT', 'ASSESSMENT_LINK_COMPLETE'
    ];

    const candidatesToUpdate = await Candidate.find({
      job: job._id,
      status: { $in: nonTerminalStates }
    });

    for (const cand of candidatesToUpdate) {
      const hasOutcome = cand.rounds?.some(r => r.outcome && r.outcome.decision);
      if (!hasOutcome) {
        cand.pipelineTemplate = normalized;
        cand.rounds = normalized.map(r => ({
          roundType: r.roundType,
          order: r.order,
          status: getInitialRoundState(r.roundType),
          slots: [],
          rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 }
        }));
        if (cand.rounds.length > 0 && ['SHORTLISTED', 'SLOTS_NOT_PUBLISHED', 'ASSESSMENT_PENDING', 'SLOTS_PUBLISHED'].includes(cand.status)) {
          cand.status = cand.rounds[0].status;
          cand.statusHistory.push({
            status: cand.status,
            changedBy: req.user._id,
            changedAt: new Date(),
            notes: `Job pipeline template applied/updated: started first round (${cand.rounds[0].roundType})`
          });
        }
        await cand.save();
      }
    }

    res.status(200).json({
      success: true,
      message: 'Job pipeline template saved and applied to shortlisted candidates.',
      data: {
        jobId: job._id,
        pipelineTemplate: job.pipelineTemplate
      }
    });

  } catch (err) {
    console.error('[PIPELINE] defineJobPipelineTemplate error:', err);
    res.status(500).json({ success: false, message: 'Failed to define job pipeline template' });
  }
};

// Retrieve the round sequence for a Job position.
// GET /api/companies/jobs/:jobId/pipeline/template
exports.getJobPipelineTemplate = async (req, res) => {
  try {
    const { jobId } = req.params;

    const job = await Job.findById(jobId);
    if (!job) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    if (!['admin', 'super_admin', 'sub_admin'].includes(req.user.role)) {
      const Company = require('../models/Company');
      const companyLookup = req.user?.createdBy
        ? { $or: [{ user: req.user._id }, { user: req.user.createdBy }] }
        : { user: req.user._id };
      let company = await Company.findOne(companyLookup);
      if (!company && req.user?.company) {
        company = await Company.findById(req.user.company);
      }
      if (!company) {
        return res.status(403).json({ success: false, message: 'Company profile not found' });
      }
      if (job.company.toString() !== company._id.toString()) {
        return res.status(403).json({ success: false, message: 'Access denied: Job does not belong to your company' });
      }
    }

    res.json({
      success: true,
      data: {
        jobId: job._id,
        pipelineTemplate: job.pipelineTemplate || []
      }
    });

  } catch (err) {
    console.error('[PIPELINE] getJobPipelineTemplate error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch job pipeline template' });
  }
};

// Helper to populate candidate rounds with job-level slots dynamically
async function populateRoundsWithJobSlots(candidate) {
  if (!candidate || !candidate.rounds || candidate.rounds.length === 0) {
    return [];
  }

  // Map helper to structure slot data fully
  const mapSlotDetails = (slot) => {
    if (!slot) return null;
    return {
      _id: slot._id,
      date: slot.date,
      startTime: slot.startTime,
      endTime: slot.endTime,
      mode: slot.interviewMode === 'Face-to-Face' ? 'FACE_TO_FACE' : 'VIRTUAL',
      interviewMode: slot.interviewMode,
      capacity: slot.availableSpots,
      maxCandidates: slot.maxCandidates,
      availableSpots: slot.availableSpots,
      averageTime: slot.averageTime,
      notes: slot.notes,
      status: slot.status,
      candidateId: slot.candidateId || null,
      isTagged: Boolean(slot.isTagged || slot.candidateId),
      roundType: slot.roundType || null,
      createdAt: slot.createdAt,
      createdBy: slot.createdBy ? {
        _id: slot.createdBy._id,
        email: slot.createdBy.email,
        role: slot.createdBy.role
      } : null,
      bookedCandidates: slot.bookedCandidates ? slot.bookedCandidates.map(b => ({
        candidate: b.candidate ? {
          _id: b.candidate._id,
          firstName: b.candidate.firstName,
          lastName: b.candidate.lastName,
          email: b.candidate.email,
          uniqueId: b.candidate.uniqueId
        } : null,
        partner: b.partner ? {
          _id: b.partner._id,
          firmName: b.partner.firmName,
          firstName: b.partner.firstName,
          lastName: b.partner.lastName,
          uniqueId: b.partner.uniqueId
        } : null,
        bookedAt: b.bookedAt,
        bookingStatus: b.bookingStatus,
        cancelledAt: b.cancelledAt,
        cancelReason: b.cancelReason
      })) : []
    };
  };

  // 1. Fetch booked slot if assigned
  let bookedSlot = null;
  if (candidate.assignedSlot) {
    try {
      bookedSlot = await InterviewSlot.findById(candidate.assignedSlot)
        .populate('createdBy', 'email role')
        .populate('bookedCandidates.candidate', 'firstName lastName email uniqueId interviewConfig')
        .populate('bookedCandidates.partner', 'firmName firstName lastName uniqueId');
    } catch (err) {
      console.error('[PIPELINE] Error fetching candidate booked slot:', err);
    }
  }

  const populatedRounds = [];
  const norm = str => (str || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const isHrMatch = (r1, r2) => (r1 || '').toUpperCase().includes('HR') && (r2 || '').toUpperCase().includes('HR');

  const CLEARED_OR_SKIPPED = [
    'PASSED',
    'ROUND_PASSED',
    'ROUND_SELECTED_NEXT',
    'ROUND_SELECTED_DIRECT_HR',
    'REJECTED',
    'ROUND_REJECTED',
    'HR_REJECTED',
    'ASSESSMENT_FAILED',
    'CANDIDATE_DROP',
    'CLIENT_PORTAL_DUPLICATE'
  ];
  const CLEARED_OR_SKIPPED_DECISIONS = [
    'SELECTED_NEXT_ROUND',
    'SELECTED_DIRECT_HR',
    'SKIPPED_TO_HR',
    'REJECTED',
    'FAILED'
  ];

  for (let i = 0; i < candidate.rounds.length; i++) {
    const r = candidate.rounds[i];
    const roundObj = r.toObject ? r.toObject() : JSON.parse(JSON.stringify(r));
    const isRoundCleared = CLEARED_OR_SKIPPED.includes(r.status) ||
      ['SELECTED_NEXT_ROUND', 'SELECTED_DIRECT_HR', 'SKIPPED_TO_HR', 'REJECTED'].includes(r.outcome?.decision);

    // If candidate already has slot(s) assigned in this round, preserve them directly!
    if (r.slots && r.slots.length > 0) {
      roundObj.slots = r.slots.map(s => {
        const slotData = s.toObject ? s.toObject() : JSON.parse(JSON.stringify(s));
        const matchesBooked = bookedSlot && !isRoundCleared && (
          isHrMatch(roundObj.roundType, bookedSlot.roundType) ||
          norm(roundObj.roundType) === norm(bookedSlot.roundType)
        );
        if (matchesBooked) {
          slotData.isTagged = Boolean(bookedSlot.isTagged || bookedSlot.candidateId || slotData.isTagged || slotData.candidateId);
          slotData.candidateId = bookedSlot.candidateId || slotData.candidateId || null;
          slotData.slotId = bookedSlot._id || slotData.slotId || slotData._id;
          if (!slotData.roundType) slotData.roundType = bookedSlot.roundType || roundObj.roundType;
        } else {
          slotData.isTagged = Boolean(slotData.isTagged || slotData.candidateId);
        }
        return slotData;
      });
      populatedRounds.push(roundObj);
      continue;
    }

    // If candidate has a bookedSlot matching this round, map it
    const isMatchingRound = bookedSlot && !isRoundCleared && (
      norm(roundObj.roundType) === norm(bookedSlot.roundType) ||
      (bookedSlot.roundType && (
        isHrMatch(roundObj.roundType, bookedSlot.roundType) ||
        (norm(bookedSlot.roundType).includes('tech') && norm(roundObj.roundType).includes('tech'))
      ))
    );

    if (isMatchingRound) {
      const displayMode = candidate.interviewConfig?.mode || bookedSlot.interviewMode || 'Virtual';
      const isVirtual = displayMode.toLowerCase() === 'virtual';
      const mapped = mapSlotDetails(bookedSlot);
      if (mapped) {
        const detailsVal = candidate.interviewConfig?.details || bookedSlot.interviewDetails || bookedSlot.notes || '';
        mapped.details = {
          address: !isVirtual ? detailsVal : '',
          meetingLink: isVirtual ? detailsVal : '',
          pointOfContact: {
            name: candidate.interviewConfig?.interviewer || bookedSlot.interviewerName || '',
            email: '',
            phone: ''
          }
        };
        roundObj.slots = [mapped];
      } else {
        roundObj.slots = [];
      }
    } else {
      roundObj.slots = [];
    }

    populatedRounds.push(roundObj);
  }

  // Fallback: If candidate has a bookedSlot but no ACTIVE (uncleared) round matched roundType:
  // Map it to the active round (or HR round if candidate was skipped to HR)
  const hasActiveRoundWithSlots = populatedRounds.some(r =>
    !CLEARED_OR_SKIPPED.includes(r.status) &&
    !CLEARED_OR_SKIPPED_DECISIONS.includes(r.outcome?.decision) &&
    r.slots && r.slots.length > 0
  );

  if (bookedSlot && !hasActiveRoundWithSlots && populatedRounds.length > 0) {
    const hasSkippedToHr = populatedRounds.some(r =>
      r.status === 'ROUND_SELECTED_DIRECT_HR' ||
      r.outcome?.decision === 'SELECTED_DIRECT_HR' ||
      r.outcome?.decision === 'SKIPPED_TO_HR'
    );
    let targetIdx = -1;
    if (hasSkippedToHr) {
      targetIdx = populatedRounds.findIndex(r => isHrMatch(r.roundType, 'HR'));
    }
    if (targetIdx === -1) {
      targetIdx = populatedRounds.findIndex(r =>
        !CLEARED_OR_SKIPPED.includes(r.status) &&
        !CLEARED_OR_SKIPPED_DECISIONS.includes(r.outcome?.decision)
      );
    }
    if (targetIdx === -1) {
      targetIdx = populatedRounds.length - 1;
    }

    if (targetIdx !== -1) {
      const displayMode = candidate.interviewConfig?.mode || bookedSlot.interviewMode || 'Virtual';
      const isVirtual = displayMode.toLowerCase() === 'virtual';
      const mapped = mapSlotDetails(bookedSlot);
      if (mapped) {
        const detailsVal = candidate.interviewConfig?.details || bookedSlot.interviewDetails || bookedSlot.notes || '';
        mapped.details = {
          address: !isVirtual ? detailsVal : '',
          meetingLink: isVirtual ? detailsVal : '',
          pointOfContact: {
            name: candidate.interviewConfig?.interviewer || bookedSlot.interviewerName || '',
            email: '',
            phone: ''
          }
        };
        populatedRounds[targetIdx].slots = [mapped];
      }
    }
  }

  return populatedRounds;
}

async function syncCandidateRoundsWithJobTemplate(candidate, options = {}) {
  if (!candidate || !candidate.job) return;

  const jobObj = candidate.job.toObject ? candidate.job.toObject() : candidate.job;
  const jobTemplate = jobObj.pipelineTemplate;
  if (!Array.isArray(jobTemplate) || jobTemplate.length === 0) return;

  const normalizedJobTemplate = jobTemplate.map((r, i) => ({
    roundType: r.roundType,
    order: r.order ?? i + 1
  }));

  const isPrePipelineReview = ['SENT_TO_CLIENT', 'SUBMITTED', 'COMPANY_REVIEW', 'CLIENT_REVIEW', 'DRAFT', 'CONSENT_PENDING', 'S1_REVIEW', 'S1_SCREEN_SELECT', 'S1_SCREEN_REJECT'].includes(candidate.status);

  // Self-healing: If candidate is currently in an initial round state (SLOTS_NOT_PUBLISHED, SLOTS_PUBLISHED, ASSESSMENT_PENDING)
  // but was never actually shortlisted by the company (company has not reviewed or shortlisted them)
  const isPostShortlistState = ['SLOTS_NOT_PUBLISHED', 'SLOTS_PUBLISHED', 'ASSESSMENT_PENDING'].includes(candidate.status);
  if (isPostShortlistState) {
    const hasCompanyShortlist = 
      (candidate.auditTrail && candidate.auditTrail.some(a => a.action === 'SHORTLIST')) ||
      (candidate.statusHistory && candidate.statusHistory.some(h => 
        (h.status === 'SHORTLISTED' || (h.notes && /shortlist/i.test(h.notes) && h.status !== 'SUBMITTED'))
      ));

    const wasSubmitted = candidate.statusHistory && candidate.statusHistory.some(h => h.status === 'SUBMITTED');

    if (!hasCompanyShortlist && wasSubmitted) {
      candidate.status = 'SUBMITTED';
      if (candidate.rounds && candidate.rounds.length > 0) {
        candidate.rounds.forEach(r => {
          if (r.status === 'SLOTS_NOT_PUBLISHED' || r.status === 'SLOTS_PUBLISHED' || r.status === 'ASSESSMENT_PENDING') {
            r.status = 'NOT_STARTED';
          }
        });
      }
      await candidate.save();
      return;
    }
  }

  // Case 1: Candidate has NO rounds initialized yet (empty array or undefined)
  if (!candidate.rounds || candidate.rounds.length === 0) {
    candidate.pipelineTemplate = normalizedJobTemplate;

    // Check if candidate has already completed / passed Round 1:
    const targetRound = options.advanceToRound !== undefined ? parseInt(options.advanceToRound, 10) : null;
    const isRound1Completed = !isPrePipelineReview && (targetRound !== null 
      ? targetRound >= 2 
      : (
          candidate.status === 'ROUND_SELECTED_NEXT' ||
          candidate.status === 'INTERVIEW_CONDUCTED' ||
          candidate.status === 'INTERVIEWED' ||
          (candidate.statusHistory && candidate.statusHistory.some(h => 
            (h.status === 'ROUND_SELECTED_NEXT' || 
             h.status === 'INTERVIEW_CONDUCTED' ||
             (h.notes && !/pre-screening|s1 screen|pipeline auto-synced/i.test(h.notes) && /round\s*1.*(?:cleared|passed)|interview.*cleared|cleared.*round\s*1|next round/i.test(h.notes)))
          )) ||
          (candidate.interviews && candidate.interviews.some(i => i.result === 'PASSED'))
        ));

    if (isRound1Completed && normalizedJobTemplate.length >= 2) {
      // Round 1 is CLEARED -> Activate Round 2 (e.g. Client Round) with SLOTS_NOT_PUBLISHED
      candidate.rounds = normalizedJobTemplate.map((r, idx) => {
        if (idx === 0) {
          return {
            roundType: r.roundType,
            order: r.order,
            status: 'ROUND_SELECTED_NEXT',
            outcome: {
              decision: 'SELECTED_NEXT_ROUND',
              reason: 'Round 1 cleared',
              decidedAt: new Date()
            },
            slots: [],
            rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 }
          };
        } else if (idx === 1) {
          return {
            roundType: r.roundType,
            order: r.order,
            status: getInitialRoundState(r.roundType), // 'SLOTS_NOT_PUBLISHED'
            slots: [],
            rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 }
          };
        } else {
          return {
            roundType: r.roundType,
            order: r.order,
            status: 'NOT_STARTED',
            slots: [],
            rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 }
          };
        }
      });

      candidate.status = candidate.rounds[1].status;
      candidate.assignedSlot = null; // Decouple legacy slot from Round 1
      candidate.interviewConfig = null;
      candidate.statusHistory.push({
        status: candidate.status,
        changedAt: new Date(),
        notes: `Pipeline auto-synced: Round 1 cleared, advanced to ${candidate.rounds[1].roundType}`
      });
    } else {
      // Initialize from beginning
      candidate.rounds = normalizedJobTemplate.map((r, idx) => ({
        roundType: r.roundType,
        order: r.order,
        status: (idx === 0 && !isPrePipelineReview) ? getInitialRoundState(r.roundType) : 'NOT_STARTED',
        slots: [],
        rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 }
      }));
      if (candidate.rounds.length > 0 && ['SHORTLISTED', 'SLOTS_NOT_PUBLISHED', 'ASSESSMENT_PENDING', 'SLOTS_PUBLISHED'].includes(candidate.status)) {
        candidate.status = candidate.rounds[0].status;
      }
    }

    await candidate.save();
    return;
  }

  // Case 2: Candidate already has rounds. If caller explicitly requested repair/advance:
  if (options.advanceToRound !== undefined && candidate.rounds.length >= 2) {
    const targetIdx = parseInt(options.advanceToRound, 10) - 1;
    if (targetIdx >= 0 && targetIdx < candidate.rounds.length) {
      for (let i = 0; i < targetIdx; i++) {
        candidate.rounds[i].status = 'ROUND_SELECTED_NEXT';
        candidate.rounds[i].outcome = {
          decision: 'SELECTED_NEXT_ROUND',
          reason: `Round ${i + 1} cleared via sync`,
          decidedAt: new Date()
        };
      }
      candidate.rounds[targetIdx].status = getInitialRoundState(candidate.rounds[targetIdx].roundType);
      candidate.status = candidate.rounds[targetIdx].status;
      candidate.assignedSlot = null;
      candidate.interviewConfig = null;
      candidate.statusHistory.push({
        status: candidate.status,
        changedAt: new Date(),
        notes: `Pipeline manually advanced to Round ${targetIdx + 1}: ${candidate.rounds[targetIdx].roundType}`
      });
      await candidate.save();
      return;
    }
  }

  // Case 3: Auto-sync template changes if candidate is in initial state
  const hasOutcome = candidate.rounds.some(r => r.outcome && r.outcome.decision);
  const isInitialState = ['SUBMITTED', 'COMPANY_REVIEW', 'CLIENT_REVIEW', 'SHORTLISTED', 'SLOTS_NOT_PUBLISHED', 'SLOTS_PUBLISHED', 'ASSESSMENT_PENDING', 'ASSESSMENT_LINK_SENT', 'ASSESSMENT_LINK_COMPLETE'].includes(candidate.status);

  if (!hasOutcome && isInitialState) {
    const jobTemplateStr = JSON.stringify(normalizedJobTemplate.map(r => r.roundType));
    const candTemplateStr = JSON.stringify((candidate.pipelineTemplate || []).map(r => r.roundType));

    if (jobTemplateStr !== candTemplateStr) {
      candidate.pipelineTemplate = normalizedJobTemplate;
      candidate.rounds = normalizedJobTemplate.map((r, i) => ({
        roundType: r.roundType,
        order: r.order,
        status: (i === 0 && !isPrePipelineReview) ? getInitialRoundState(r.roundType) : 'NOT_STARTED',
        slots: [],
        rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 }
      }));
      if (candidate.rounds.length > 0 && ['SHORTLISTED', 'SLOTS_NOT_PUBLISHED', 'ASSESSMENT_PENDING', 'SLOTS_PUBLISHED'].includes(candidate.status)) {
        candidate.status = candidate.rounds[0].status;
      }
      await candidate.save();
    }
  }
}

// ─── GET /api/companies/candidates/:id/pipeline ───────────────────────────────
// Returns pipeline template + round statuses for flowchart rendering.
exports.getPipelinePreview = async (req, res) => {
  try {
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);

    await syncCandidateRoundsWithJobTemplate(candidate);

    let populatedRounds = await populateRoundsWithJobSlots(candidate);
    let pipelineTemplate = candidate.pipelineTemplate && candidate.pipelineTemplate.length > 0 
      ? candidate.pipelineTemplate 
      : (candidate.job && candidate.job.pipelineTemplate ? candidate.job.pipelineTemplate : []);

    if ((!pipelineTemplate || pipelineTemplate.length === 0) && candidate.job && candidate.job.pipelineTemplate && candidate.job.pipelineTemplate.length > 0) {
      pipelineTemplate = candidate.job.pipelineTemplate;
      populatedRounds = candidate.job.pipelineTemplate.map((r, idx) => ({
        roundType: r.roundType,
        order: r.order || idx + 1,
        status: 'NOT_STARTED',
        slots: []
      }));
    }

    const isTaggedCand = Boolean(
      candidate.assignedSlot && (candidate.assignedSlot.isTagged || candidate.assignedSlot.candidateId || candidate.status === 'SLOT_ASSIGNED')
    );

    const auditTrailWithActors = await withAuditActors(candidate.auditTrail);

    res.json({
      success: true,
      data: {
        candidateId: candidate._id,
        candidateName: `${candidate.firstName} ${candidate.lastName}`,
        currentStatus: candidate.status,
        pipelineTemplate: pipelineTemplate,
        rounds: populatedRounds,
        hrRound: candidate.hrRound,
        auditTrail: auditTrailWithActors,
        statusHistory: candidate.statusHistory || [],
        job: candidate.job,
        offer: candidate.offer,
        joining: candidate.joining,
        assignedSlot: candidate.assignedSlot ? {
          _id: candidate.assignedSlot._id || candidate.assignedSlot,
          date: candidate.assignedSlot.date,
          startTime: candidate.assignedSlot.startTime,
          endTime: candidate.assignedSlot.endTime,
          isTagged: isTaggedCand,
          candidateId: candidate.assignedSlot.candidateId,
          roundType: candidate.assignedSlot.roundType,
          interviewMode: candidate.assignedSlot.interviewMode,
          interviewDetails: candidate.assignedSlot.interviewDetails,
          interviewerName: candidate.assignedSlot.interviewerName,
        } : null,
        isTaggedCandidate: isTaggedCand,
      }
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] getPipelinePreview error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch pipeline' });
  }
};

// ─── GET /api/admin/candidates/:id/pipeline  (Admin read-only) ────────────────
exports.adminGetPipeline = async (req, res) => {
  try {
    const candidate = await Candidate.findById(req.params.id)
      .populate('job')
      .populate('assignedSlot')
      .populate('auditTrail.actorId', 'email role');

    if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found' });

    await syncCandidateRoundsWithJobTemplate(candidate);

    let populatedRounds = await populateRoundsWithJobSlots(candidate);
    let pipelineTemplate = candidate.pipelineTemplate && candidate.pipelineTemplate.length > 0 
      ? candidate.pipelineTemplate 
      : (candidate.job && candidate.job.pipelineTemplate ? candidate.job.pipelineTemplate : []);

    if ((!pipelineTemplate || pipelineTemplate.length === 0) && candidate.job && candidate.job.pipelineTemplate && candidate.job.pipelineTemplate.length > 0) {
      pipelineTemplate = candidate.job.pipelineTemplate;
      populatedRounds = candidate.job.pipelineTemplate.map((r, idx) => ({
        roundType: r.roundType,
        order: r.order || idx + 1,
        status: 'NOT_STARTED',
        slots: []
      }));
    }

    const isTaggedAdminCand = Boolean(
      candidate.assignedSlot && (candidate.assignedSlot.isTagged || candidate.assignedSlot.candidateId || candidate.status === 'SLOT_ASSIGNED')
    );

    res.json({
      success: true,
      data: {
        candidateId: candidate._id,
        candidateName: `${candidate.firstName} ${candidate.lastName}`,
        currentStatus: candidate.status,
        pipelineTemplate: pipelineTemplate,
        rounds: populatedRounds,
        hrRound: candidate.hrRound,
        auditTrail: candidate.auditTrail,
        statusHistory: candidate.statusHistory || [],
        job: candidate.job,
        offer: candidate.offer,
        joining: candidate.joining,
        assignedSlot: candidate.assignedSlot ? {
          _id: candidate.assignedSlot._id || candidate.assignedSlot,
          date: candidate.assignedSlot.date,
          startTime: candidate.assignedSlot.startTime,
          endTime: candidate.assignedSlot.endTime,
          isTagged: isTaggedAdminCand,
          candidateId: candidate.assignedSlot.candidateId,
          roundType: candidate.assignedSlot.roundType,
          interviewMode: candidate.assignedSlot.interviewMode,
          interviewDetails: candidate.assignedSlot.interviewDetails,
          interviewerName: candidate.assignedSlot.interviewerName,
        } : null,
        isTaggedCandidate: isTaggedAdminCand,
      }
    });
  } catch (err) {
    console.error('[PIPELINE][ADMIN] getPipeline error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch pipeline' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/repair-sync ──────────────────
exports.pipelineRepairSync = async (req, res) => {
  try {
    const { advanceToRound } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);

    await syncCandidateRoundsWithJobTemplate(candidate, { advanceToRound });

    let populatedRounds = await populateRoundsWithJobSlots(candidate);
    let pipelineTemplate = candidate.pipelineTemplate && candidate.pipelineTemplate.length > 0 
      ? candidate.pipelineTemplate 
      : (candidate.job && candidate.job.pipelineTemplate ? candidate.job.pipelineTemplate : []);

    res.json({
      success: true,
      message: 'Candidate pipeline synchronized successfully',
      data: {
        candidateId: candidate._id,
        currentStatus: candidate.status,
        pipelineTemplate,
        rounds: populatedRounds
      }
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] repair sync error:', err);
    res.status(500).json({ success: false, message: 'Failed to synchronize pipeline' });
  }
};

// ─── POST /api/admin/candidates/:id/pipeline/repair-sync ───────────────────────
exports.adminRepairCandidatePipeline = async (req, res) => {
  try {
    const { advanceToRound } = req.body;
    const candidate = await Candidate.findById(req.params.id)
      .populate('job')
      .populate('auditTrail.actorId', 'email role');

    if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found' });

    await syncCandidateRoundsWithJobTemplate(candidate, { advanceToRound });

    let populatedRounds = await populateRoundsWithJobSlots(candidate);
    let pipelineTemplate = candidate.pipelineTemplate && candidate.pipelineTemplate.length > 0 
      ? candidate.pipelineTemplate 
      : (candidate.job && candidate.job.pipelineTemplate ? candidate.job.pipelineTemplate : []);

    res.json({
      success: true,
      message: 'Candidate pipeline synchronized successfully',
      data: {
        candidateId: candidate._id,
        currentStatus: candidate.status,
        pipelineTemplate,
        rounds: populatedRounds
      }
    });
  } catch (err) {
    console.error('[PIPELINE][ADMIN] repair sync error:', err);
    res.status(500).json({ success: false, message: 'Failed to synchronize pipeline' });
  }
};

// ─── GET /api/talent-partners/submissions/:id/pipeline  (Partner read-only) ────────────────
exports.partnerGetPipeline = async (req, res) => {
  try {
    const StaffingPartner = require('../models/StaffingPartner');
    const partner = await StaffingPartner.findOne({ user: req.user._id });
    if (!partner) {
      return res.status(403).json({ success: false, message: 'Talent Partner profile not found' });
    }

    const candidate = await Candidate.findOne({
      _id: req.params.id,
      submittedBy: partner._id
    })
      .populate('job')
      .populate('assignedSlot')
      .populate('auditTrail.actorId', 'email role');

    if (!candidate) return res.status(404).json({ success: false, message: 'Candidate/submission not found' });

    await syncCandidateRoundsWithJobTemplate(candidate);

    let populatedRounds = await populateRoundsWithJobSlots(candidate);
    let pipelineTemplate = candidate.pipelineTemplate;

    if ((!pipelineTemplate || pipelineTemplate.length === 0) && candidate.job && candidate.job.pipelineTemplate && candidate.job.pipelineTemplate.length > 0) {
      pipelineTemplate = candidate.job.pipelineTemplate;
      populatedRounds = candidate.job.pipelineTemplate.map((r, idx) => ({
        roundType: r.roundType,
        order: r.order || idx + 1,
        status: 'NOT_STARTED',
        slots: []
      }));
    }

    let currentStatus = candidate.status;
    if (currentStatus === 'ROUND_ON_HOLD') {
      currentStatus = 'INTERVIEW_CONDUCTED';
    } else if (currentStatus === 'HR_ON_HOLD') {
      currentStatus = 'HR_ROUND_PENDING';
    }

    const mappedRounds = populatedRounds.map(r => {
      let rStatus = r.status;
      if (rStatus === 'ROUND_ON_HOLD') {
        rStatus = 'INTERVIEW_CONDUCTED';
      } else if (rStatus === 'HR_ON_HOLD') {
        rStatus = 'HR_ROUND_PENDING';
      }
      return { ...r, status: rStatus };
    });

    const isTaggedCand = Boolean(
      candidate.assignedSlot && (candidate.assignedSlot.isTagged || candidate.assignedSlot.candidateId || candidate.status === 'SLOT_ASSIGNED')
    );

    res.json({
      success: true,
      data: {
        candidateId: candidate._id,
        candidateName: `${candidate.firstName} ${candidate.lastName}`,
        currentStatus,
        pipelineTemplate: pipelineTemplate,
        rounds: mappedRounds,
        hrRound: candidate.hrRound,
        auditTrail: [],
        job: candidate.job,
        offer: candidate.offer,
        assignedSlot: candidate.assignedSlot ? {
          _id: candidate.assignedSlot._id,
          date: candidate.assignedSlot.date,
          startTime: candidate.assignedSlot.startTime,
          endTime: candidate.assignedSlot.endTime,
          isTagged: isTaggedCand,
          candidateId: candidate.assignedSlot.candidateId,
          roundType: candidate.assignedSlot.roundType,
        } : null,
        isTaggedCandidate: isTaggedCand,
      }
    });
  } catch (err) {
    console.error('[PIPELINE][PARTNER] partnerGetPipeline error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch pipeline' });
  }
};

// Helper to identify the current active round info based on candidate status
function getActiveRoundInfo(candidate) {
  const status = candidate.status;

  const terminalRejectionStates = [
    PIPELINE_STATES.SHORTLISTED,
    PIPELINE_STATES.REJECTED,
    PIPELINE_STATES.ROUND_REJECTED,
    PIPELINE_STATES.HR_REJECTED,
    PIPELINE_STATES.ASSESSMENT_FAILED,
    PIPELINE_STATES.OFFER_REJECTED,
    PIPELINE_STATES.CLIENT_PORTAL_DUPLICATE,
    PIPELINE_STATES.CANDIDATE_DROP
  ];
  if (terminalRejectionStates.includes(status)) {
    return null;
  }

  // Pre-shortlist / review states
  const prePipelineStates = [
    'SENT_TO_CLIENT', 'SUBMITTED', 'COMPANY_REVIEW', 'CLIENT_REVIEW',
    'S1_REVIEW', 'S1_SCREEN_SELECT', 'S1_SCREEN_REJECT', 'S1_REJECTED',
    'DRAFT', 'CONSENT_PENDING', 'CONSENT_SENT'
  ];
  if (prePipelineStates.includes(status)) {
    return null;
  }

  const isHrMatch = (r1, r2) => (r1 || '').toUpperCase().includes('HR') && (r2 || '').toUpperCase().includes('HR');
  const norm = str => (str || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  const CLEARED_OR_SKIPPED = [
    'PASSED',
    'ROUND_PASSED',
    'ROUND_SELECTED_NEXT',
    'ROUND_SELECTED_DIRECT_HR',
    'REJECTED',
    'ROUND_REJECTED',
    'HR_REJECTED',
    'ASSESSMENT_FAILED',
    'CANDIDATE_DROP',
    'CLIENT_PORTAL_DUPLICATE'
  ];
  const CLEARED_OR_SKIPPED_DECISIONS = [
    'SELECTED_NEXT_ROUND',
    'SELECTED_DIRECT_HR',
    'SKIPPED_TO_HR',
    'REJECTED',
    'FAILED'
  ];

  const isRoundCleared = (r) => {
    if (!r) return false;
    if (CLEARED_OR_SKIPPED.includes(r.status)) return true;
    if (r.outcome?.decision && CLEARED_OR_SKIPPED_DECISIONS.includes(r.outcome.decision)) return true;
    return false;
  };

  const hasSkippedToHr = candidate.rounds && candidate.rounds.some(r =>
    r.status === 'ROUND_SELECTED_DIRECT_HR' ||
    r.outcome?.decision === 'SELECTED_DIRECT_HR' ||
    r.outcome?.decision === 'SKIPPED_TO_HR'
  );

  // HR states
  const hrStates = [
    'ROUND_SELECTED_DIRECT_HR',
    PIPELINE_STATES.HR_ROUND_PENDING,
    PIPELINE_STATES.HR_SELECTED,
    PIPELINE_STATES.HR_REJECTED,
    PIPELINE_STATES.HR_ON_HOLD
  ];
  if (hrStates.includes(status)) {
    const idx = candidate.rounds.findIndex(r => isHrMatch(r.roundType, 'HR'));
    if (idx !== -1) return { index: idx, round: candidate.rounds[idx] };
  }

  // Assessment states (active in-progress assessment states)
  const assessmentStates = [
    PIPELINE_STATES.ASSESSMENT_PENDING,
    PIPELINE_STATES.ASSESSMENT_LINK_SENT,
    PIPELINE_STATES.ASSESSMENT_LINK_COMPLETE
  ];
  if (assessmentStates.includes(status)) {
    const idx = candidate.rounds.findIndex(r => {
      if (!r.roundType) return false;
      const rt = r.roundType.trim().toUpperCase();
      return (
        rt.includes('ASSESS') ||
        rt.includes('ASSMNT') ||
        rt.includes('TEST') ||
        rt.includes('QUIZ') ||
        rt.includes('EXAM') ||
        rt.includes('PRESCREEN') ||
        rt.includes('PRE-SCREEN') ||
        rt.includes('EVALUATION')
      );
    });
    if (idx !== -1) return { index: idx, round: candidate.rounds[idx] };
  }

  // Offer / Onboarding states (top level, no active round in rounds array)
  const offerStates = [
    PIPELINE_STATES.OFFER_SENT,
    PIPELINE_STATES.OFFER_ACCEPTED,
    PIPELINE_STATES.OFFER_REJECTED,
    PIPELINE_STATES.ONBOARDING
  ];
  if (offerStates.includes(status)) {
    return null;
  }

  // If candidate was skipped directly to HR, prioritize HR round if status is in slot states
  if (hasSkippedToHr) {
    const hrIdx = candidate.rounds.findIndex(r => isHrMatch(r.roundType, 'HR'));
    if (hrIdx !== -1) {
      const hrRound = candidate.rounds[hrIdx];
      const activeSlotStates = [
        PIPELINE_STATES.SLOTS_NOT_PUBLISHED,
        PIPELINE_STATES.SLOTS_PUBLISHED,
        PIPELINE_STATES.SLOT_ASSIGNED,
        'INTERVIEW_SCHEDULED',
        'INTERVIEW_CONFIRMED',
        PIPELINE_STATES.RESCHEDULE_REQUESTED,
        PIPELINE_STATES.SLOT_DETAILS_SHARED,
        PIPELINE_STATES.INTERVIEW_CONDUCTED,
        PIPELINE_STATES.ROUND_ON_HOLD
      ];
      if (activeSlotStates.includes(hrRound.status) || activeSlotStates.includes(status)) {
        return { index: hrIdx, round: hrRound };
      }
    }
  }

  // Active scheduled/confirmed/assigned interview state resolution
  const isScheduledOrConfirmed = ['INTERVIEW_CONFIRMED', 'INTERVIEW_SCHEDULED', 'SLOT_DETAILS_SHARED', 'SLOT_ASSIGNED', 'RESCHEDULE_REQUESTED'].includes(status);
  if (isScheduledOrConfirmed && candidate.rounds && candidate.rounds.length > 0) {
    // First: Match by candidate.assignedSlot if available
    if (candidate.assignedSlot) {
      const slotRoundType = candidate.assignedSlot.roundType;
      if (slotRoundType) {
        const matchIdx = candidate.rounds.findIndex(r => !isRoundCleared(r) && (isHrMatch(r.roundType, slotRoundType) || norm(r.roundType) === norm(slotRoundType)));
        if (matchIdx !== -1) return { index: matchIdx, round: candidate.rounds[matchIdx] };
      }
    }

    // Second: find uncleared round with slots
    const roundWithSlot = candidate.rounds.findIndex(r => !isRoundCleared(r) && r.slots && r.slots.length > 0);
    if (roundWithSlot !== -1) return { index: roundWithSlot, round: candidate.rounds[roundWithSlot] };

    // Third: If skipped to HR, return HR round
    if (hasSkippedToHr) {
      const hrIdx = candidate.rounds.findIndex(r => isHrMatch(r.roundType, 'HR'));
      if (hrIdx !== -1) return { index: hrIdx, round: candidate.rounds[hrIdx] };
    }

    // Fourth: return first uncleared round
    const unclearedIdx = candidate.rounds.findIndex(r => !isRoundCleared(r));
    if (unclearedIdx !== -1) return { index: unclearedIdx, round: candidate.rounds[unclearedIdx] };

    const hrIdx = candidate.rounds.findIndex(r => isHrMatch(r.roundType, 'HR'));
    const targetIdx = hrIdx !== -1 ? hrIdx : (candidate.rounds.length - 1);
    return { index: targetIdx, round: candidate.rounds[targetIdx] };
  }

  // L-round states (check uncleared rounds)
  for (let i = 0; i < candidate.rounds.length; i++) {
    const r = candidate.rounds[i];
    if (isRoundCleared(r)) continue;

    const L_STATES = [
      PIPELINE_STATES.SLOTS_NOT_PUBLISHED,
      PIPELINE_STATES.SLOTS_PUBLISHED,
      PIPELINE_STATES.SLOT_ASSIGNED,
      'INTERVIEW_SCHEDULED',
      'INTERVIEW_CONFIRMED',
      PIPELINE_STATES.RESCHEDULE_REQUESTED,
      PIPELINE_STATES.SLOT_DETAILS_SHARED,
      PIPELINE_STATES.INTERVIEW_CONDUCTED,
      PIPELINE_STATES.ROUND_ON_HOLD
    ];
    if (L_STATES.includes(r.status)) {
      return { index: i, round: r };
    }
  }

  // Fallback for SHORTLISTED or un-matched states: find first uncleared round
  if (candidate.rounds && candidate.rounds.length > 0) {
    for (let i = 0; i < candidate.rounds.length; i++) {
      const r = candidate.rounds[i];
      if (!isRoundCleared(r)) {
        return { index: i, round: r };
      }
    }

    if (hasSkippedToHr) {
      const hrIdx = candidate.rounds.findIndex(r => isHrMatch(r.roundType, 'HR'));
      if (hrIdx !== -1) return { index: hrIdx, round: candidate.rounds[hrIdx] };
    }

    return { index: 0, round: candidate.rounds[0] };
  }

  return null;
}

// ─── POST /api/companies/candidates/:id/pipeline/assessment/link-sent ────────────────
exports.pipelineAssessmentLinkSent = async (req, res) => {
  try {
    const role = roleFromReq(req);
    console.log(`[PIPELINE pipelineAssessmentLinkSent] req.params.id=${req.params.id}, userId=${req.user?._id}, userRole=${req.user?.role}, mappedRole=${role}`);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;
    console.log(`[PIPELINE pipelineAssessmentLinkSent] candidate found: status="${fromState}", companyId=${candidate.company}`);

    const fsm = transition({ currentState: fromState, action: ACTIONS.ASSESSMENT_LINK_SENT, role });
    console.log(`[PIPELINE pipelineAssessmentLinkSent] fsm result:`, fsm);
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.status = fsm.nextState;
    }

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: 'Assessment Link Sent' });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.ASSESSMENT_LINK_SENT,
      fromState,
      toState: fsm.nextState,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    await candidate.save();
    console.log(`[PIPELINE pipelineAssessmentLinkSent] SUCCESS candidate.status updated to "${candidate.status}"`);
    res.json({ success: true, message: 'Assessment link marked as sent', candidate });
  } catch (error) {
    if (error.statusCode) {
      console.error(`[PIPELINE pipelineAssessmentLinkSent] Known status error ${error.statusCode}: ${error.message}`);
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error('[PIPELINE] assessmentLinkSent exception error:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to update assessment link' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/assessment/link-complete ────────────────
exports.pipelineAssessmentLinkComplete = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.ASSESSMENT_LINK_COMPLETE, role });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.status = fsm.nextState;
    }

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: 'Assessment Link Complete' });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.ASSESSMENT_LINK_COMPLETE,
      fromState,
      toState: fsm.nextState,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    await candidate.save();
    res.json({ success: true, message: 'Assessment link marked as complete', candidate });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    console.error('[PIPELINE] assessmentLinkComplete error:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to update assessment link' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/assessment/pass ────────────────
exports.pipelineAssessmentPass = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.ASSESSMENT_PASS, role });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.status = fsm.nextState;
      activeInfo.round.outcome = {
        decision: 'SELECTED_NEXT_ROUND',
        decidedBy: req.user._id,
        decidedAt: new Date()
      };
    }

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: 'Assessment Passed' });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.ASSESSMENT_PASS,
      fromState,
      toState: fsm.nextState,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    // Automatically transition to next round if available
    if (activeInfo) {
      const nextRound = candidate.rounds.find(r => r.order === activeInfo.round.order + 1);
      if (nextRound) {
        nextRound.status = getInitialRoundState(nextRound.roundType);
        candidate.status = nextRound.status;
        candidate.statusHistory.push({
          status: candidate.status,
          changedBy: req.user._id,
          changedAt: new Date(),
          notes: `Auto-advancing to next round: ${nextRound.roundType}`
        });
      } else {
        // No next round; move to HR_SELECTED (ready for offer)
        candidate.status = PIPELINE_STATES.HR_SELECTED;
      }
    }

    await candidate.save();
    res.json({ success: true, message: 'Assessment passed', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] assessment pass error:', err);
    res.status(500).json({ success: false, message: 'Failed to pass assessment' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/assessment/fail ────────────────
exports.pipelineAssessmentFail = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { reason } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.ASSESSMENT_FAIL, role, payload: { reason } });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.status = fsm.nextState;
      activeInfo.round.outcome = {
        decision: 'REJECTED',
        reason,
        decidedBy: req.user._id,
        decidedAt: new Date()
      };
    }

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: reason });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.ASSESSMENT_FAIL,
      fromState,
      toState: fsm.nextState,
      reason,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    await candidate.save();

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'PIPELINE_ASSESSMENT_FAIL',
      entityType: 'Candidate',
      entityId: candidate._id,
      description: `Candidate failed assessment round: ${reason}`,
      ipAddress: req.ip
    });

    await sendPipelineEmail('partner', candidate._id, `❌ Candidate Assessment Failed - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #ef4444 0%, #b91c1c 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Candidate Assessment Failed</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>Unfortunately, your candidate, <strong>${candidate.firstName} ${candidate.lastName}</strong>, has failed the assessment round for the <strong>${candidate.job?.title}</strong> role and has been rejected.</p>
          <p><strong>Reason / Feedback:</strong> ${reason}</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Assessment failed and candidate rejected', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] assessment fail error:', err);
    res.status(500).json({ success: false, message: 'Failed to fail assessment' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/publish-slots ──────────────────
exports.pipelinePublishSlots = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { slots } = req.body; // Array of slots: { date, startTime, endTime, interviewMode, notes, interviewerName, timezone }
    const { candidate, company } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.PUBLISH_SLOTS, role });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (!activeInfo) {
      return res.status(400).json({ success: false, message: 'No active round found for candidate' });
    }

    // Create slot documents in InterviewSlot collection scoped to this round and candidate
    const createdSlots = [];
    for (const s of slots) {
      const slotDoc = await InterviewSlot.create({
        job: candidate.job,
        company: company._id,
        date: new Date(s.date),
        startTime: s.startTime,
        endTime: s.endTime,
        timezone: s.timezone || 'Asia/Kolkata',
        interviewMode: (s.interviewMode && (s.interviewMode.toUpperCase() === 'FACE_TO_FACE' || s.interviewMode.toUpperCase() === 'FACE-TO-FACE' || s.interviewMode === 'Face-to-Face')) ? 'Face-to-Face' : 'Virtual',
        notes: s.notes || null,
        maxCandidates: 1,
        availableSpots: 1,
        status: 'ACTIVE',
        roundType: activeInfo.round.roundType,
        candidateId: candidate._id,
        createdBy: req.user._id,
      });
      createdSlots.push(slotDoc);
    }

    // Sync candidate round slots representation
    activeInfo.round.slots = createdSlots.map(s => ({
      date: s.date,
      startTime: s.startTime,
      endTime: s.endTime,
      timezone: s.timezone,
      mode: s.interviewMode === 'Face-to-Face' ? 'FACE_TO_FACE' : 'VIRTUAL',
      interviewerName: s.notes,
      capacity: 1,
      publishedBy: req.user._id,
    }));
    activeInfo.round.status = fsm.nextState;

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: `Published ${slots.length} slots for round ${activeInfo.round.roundType}`
    });

    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.PUBLISH_SLOTS,
      fromState,
      toState: fsm.nextState,
      roundIndex: activeInfo.index
    });

    await candidate.save();
    res.json({ success: true, message: 'Slots published successfully', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] publish slots error:', err);
    res.status(500).json({ success: false, message: 'Failed to publish slots' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/share-details ──────────────────
exports.pipelineShareDetails = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { meetingLink, address, pocName, pocPhone, pocEmail, pointOfContact } = req.body;
    const finalPocName = pocName || pointOfContact?.name || '';
    const finalPocPhone = pocPhone || pointOfContact?.phone || '';
    const finalPocEmail = pocEmail || pointOfContact?.email || '';

    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.SHARE_DETAILS, role });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (!activeInfo) {
      return res.status(400).json({ success: false, message: 'No active round found for candidate' });
    }

    if (!activeInfo.round.slots || activeInfo.round.slots.length === 0) {
      return res.status(400).json({ success: false, message: 'No booked slot found for candidate round' });
    }

    // Update details on the active round slot representation
    activeInfo.round.slots[0].details = {
      meetingLink: meetingLink || '',
      address: address || '',
      pointOfContact: {
        name: finalPocName,
        phone: finalPocPhone,
        email: finalPocEmail
      }
    };
    activeInfo.round.status = fsm.nextState;

    // Synchronize with candidate.interviewConfig for compatibility across dashboards
    const activeSlot = activeInfo.round.slots[0];
    const modeStr = (activeSlot.mode || activeSlot.interviewMode || '').toUpperCase();
    const isFaceToFace = modeStr === 'FACE_TO_FACE' || modeStr === 'FACE-TO-FACE';
    candidate.interviewConfig = {
      mode: isFaceToFace ? 'Face-to-Face' : 'Virtual',
      details: isFaceToFace ? (address || '') : (meetingLink || ''),
      interviewer: finalPocName,
      isConfirmedByCompany: true,
      confirmedAt: new Date(),
      candidateResponse: "PENDING"
    };

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: 'Interview details shared with candidate/partner'
    });

    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.SHARE_DETAILS,
      fromState,
      toState: fsm.nextState,
      roundIndex: activeInfo.index
    });

    await candidate.save();

    // Trigger WhatsApp notification to candidate asynchronously
    const notifyCandidate = async () => {
      try {
        const Company = require('../models/Company');
        const companyDoc = await Company.findById(candidate.company);
        const companyName = companyDoc ? companyDoc.companyName : 'Syncro1 Employer';

        const slot = activeInfo.round.slots[0];
        const interviewDate = new Date(slot.date).toLocaleDateString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
        });

        const mode = slot.mode === "VIRTUAL" ? "Online" : "Offline";
        const detailsStr = slot.mode === "VIRTUAL"
          ? `Meeting Link: ${meetingLink || ''}`
          : `Address: ${address || ''}`;

        const interviewer = pocName || 'Hiring Team';

        // 1. WhatsApp notification
        try {
          const whatsappService = require('../services/whatsappService');
          const token = candidate.interviewConfig?.confirmationToken || candidate._id.toString();
          await whatsappService.sendInterviewInvitation(
            candidate.mobile,
            candidate.firstName,
            companyName,
            interviewDate,
            slot.startTime,
            candidate.job?.title || 'Job Interview',
            mode,
            detailsStr,
            interviewer,
            token
          );
        } catch (waError) {
          console.error('[PIPELINE] WhatsApp notification failed:', waError.message);
        }



      } catch (err) {
        console.error('[PIPELINE] Notification wrapper error:', err.message);
      }
    };

    notifyCandidate();

    await sendPipelineEmail('company', candidate._id, `📅 Interview Slot Assigned - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #3b82f6 0%, #2563eb 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Interview Slot Assigned</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>The candidate <strong>${candidate.firstName} ${candidate.lastName}</strong> has been assigned to an interview slot for the <strong>${candidate.job?.title}</strong> role.</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Details shared successfully', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] share details error:', err);
    res.status(500).json({ success: false, message: 'Failed to share details' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/reschedule ─────────────────────
exports.pipelineRequestReschedule = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { reason, suggestedSlots } = req.body;

    let candidateObj;
    if (role === ROLES.COMPANY) {
      const result = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
      candidateObj = result.candidate;
    } else {
      candidateObj = await Candidate.findById(req.params.id);
    }

    if (!candidateObj) {
      return res.status(404).json({ success: false, message: 'Candidate not found' });
    }

    const fromState = candidateObj.status;
    const activeInfo = getActiveRoundInfo(candidateObj);
    if (!activeInfo) {
      return res.status(400).json({ success: false, message: 'No active round found for candidate' });
    }

    const candidateRescheduleCount = activeInfo.round.rescheduleCount?.candidateInitiated || 0;
    const fsm = transition({
      currentState: fromState,
      action: ACTIONS.REQUEST_RESCHEDULE,
      role,
      payload: { reason },
      context: { candidateRescheduleCount }
    });

    if (!fsm.ok) return handleFsmError(fsm, res);

    if (role === ROLES.CANDIDATE) {
      activeInfo.round.rescheduleCount.candidateInitiated += 1;
    } else if (role === ROLES.COMPANY) {
      activeInfo.round.rescheduleCount.clientInitiated += 1;
    }

    const activeSlotId = candidateObj.assignedSlot;
    if (activeSlotId) {
      const slot = await InterviewSlot.findById(activeSlotId);
      if (slot) {
        slot.bookedCandidates = slot.bookedCandidates.filter(
          b => b.candidate && b.candidate.toString() !== candidateObj._id.toString()
        );
        if (slot.isTagged) {
          slot.isTagged = false;
          slot.candidateId = null;
          slot.maxCandidates = slot.maxCandidates || 1;
          slot.availableSpots = slot.maxCandidates;
          slot.status = 'ACTIVE';
        } else {
          slot.availableSpots += 1;
          if (slot.status === 'FULL') {
            slot.status = 'ACTIVE';
          }
        }
        slot.activityLogs = slot.activityLogs || [];
        slot.activityLogs.push({
          action: 'RESCHEDULED_AND_OPENED',
          performedBy: req.user._id,
          performedByRole: role,
          performedByName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || 'User',
          details: `Reschedule requested (${role}). Slot opened to candidate pool. Reason: ${reason}`,
          timestamp: new Date()
        });
        await slot.save();
      }
    }

    candidateObj.assignedSlot = null;
    activeInfo.round.slots = [];

    // Save reschedule request info
    activeInfo.round.rescheduleRequest = {
      status: 'PENDING',
      requestedBy: role === ROLES.COMPANY ? 'COMPANY' : 'CANDIDATE',
      reason,
      requestedAt: new Date(),
      suggestedSlots: (suggestedSlots || []).map(s => ({
        slotId: s.slotId,
        date: s.date,
        startTime: s.startTime,
        endTime: s.endTime,
        timezone: s.timezone || 'Asia/Kolkata',
        mode: s.mode || 'VIRTUAL',
        interviewerName: s.interviewerName || ''
      }))
    };

    activeInfo.round.status = fsm.nextState;
    candidateObj.status = fsm.nextState;
    candidateObj.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: `Reschedule requested. Reason: ${reason}`
    });

    writeAudit(candidateObj, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.REQUEST_RESCHEDULE,
      fromState,
      toState: fsm.nextState,
      reason,
      roundIndex: activeInfo.index
    });

    await candidateObj.save();
    await sendPipelineEmail('partner', candidateObj._id, `🔄 Reschedule Requested - ${candidateObj.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Reschedule Requested</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>The company has requested a reschedule for the interview with <strong>${candidateObj.firstName} ${candidateObj.lastName}</strong> for the <strong>${candidateObj.job?.title}</strong> role.</p>
          <p><strong>Reason:</strong> ${reason}</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Reschedule request processed', data: { candidateId: candidateObj._id, status: candidateObj.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] reschedule error:', err);
    res.status(500).json({ success: false, message: 'Failed to request reschedule' });
  }
};

// ─── POST /api/staffing-partners/submissions/:id/pipeline/reschedule ─────────────
exports.partnerRequestReschedule = async (req, res) => {
  try {
    const { reason, suggestedSlots } = req.body;

    const slots = Array.isArray(suggestedSlots) ? suggestedSlots : [];
    if (slots.length > 2) {
      return res.status(400).json({ success: false, message: 'You can suggest at most 2 slots for rescheduling.' });
    }

    const StaffingPartner = require('../models/StaffingPartner');
    const partner = await StaffingPartner.findOne({ user: req.user._id });
    if (!partner) {
      return res.status(403).json({ success: false, message: 'Talent Partner profile not found' });
    }

    const candidateObj = await Candidate.findOne({
      _id: req.params.id,
      submittedBy: partner._id
    });

    if (!candidateObj) {
      return res.status(404).json({ success: false, message: 'Candidate/submission not found' });
    }

    const fromState = candidateObj.status;
    const activeInfo = getActiveRoundInfo(candidateObj);
    if (!activeInfo) {
      return res.status(400).json({ success: false, message: 'No active round found for candidate' });
    }

    const partnerRescheduleCount = activeInfo.round.rescheduleCount?.partnerInitiated || 0;
    const fsm = transition({
      currentState: fromState,
      action: ACTIONS.REQUEST_RESCHEDULE,
      role: ROLES.TALENT_PARTNER,
      payload: { reason },
      context: { partnerRescheduleCount }
    });

    if (!fsm.ok) return handleFsmError(fsm, res);

    activeInfo.round.rescheduleCount.partnerInitiated = (activeInfo.round.rescheduleCount.partnerInitiated || 0) + 1;

    const activeSlotId = candidateObj.assignedSlot;
    if (activeSlotId) {
      const slot = await InterviewSlot.findById(activeSlotId);
      if (slot) {
        slot.bookedCandidates = slot.bookedCandidates.filter(
          b => b.candidate && b.candidate.toString() !== candidateObj._id.toString()
        );
        if (slot.isTagged) {
          slot.isTagged = false;
          slot.candidateId = null;
          slot.maxCandidates = slot.maxCandidates || 1;
          slot.availableSpots = slot.maxCandidates;
          slot.status = 'ACTIVE';
          slot.activityLogs = slot.activityLogs || [];
          slot.activityLogs.push({
            action: 'RESCHEDULED_AND_OPENED',
            performedBy: req.user._id,
            performedByRole: req.user.role || 'talent_partner',
            performedByName: `${partner.firstName || ''} ${partner.lastName || ''}`.trim() || 'Partner',
            details: `Candidate ${candidateObj.firstName} ${candidateObj.lastName} requested reschedule. Slot opened to candidate pool. Reason: ${reason}`,
            timestamp: new Date()
          });
        } else {
          slot.availableSpots += 1;
          if (slot.status === 'FULL') {
            slot.status = 'ACTIVE';
          }
          slot.activityLogs = slot.activityLogs || [];
          slot.activityLogs.push({
            action: 'RESCHEDULED_AND_OPENED',
            performedBy: req.user._id,
            performedByRole: req.user.role || 'talent_partner',
            performedByName: `${partner.firstName || ''} ${partner.lastName || ''}`.trim() || 'Partner',
            details: `Candidate ${candidateObj.firstName} ${candidateObj.lastName} requested reschedule. Spot released. Reason: ${reason}`,
            timestamp: new Date()
          });
        }
        await slot.save();
      }
    }

    candidateObj.assignedSlot = null;
    activeInfo.round.slots = [];

    // Save reschedule request info
    activeInfo.round.rescheduleRequest = {
      status: 'PENDING',
      requestedBy: 'PARTNER',
      reason,
      requestedAt: new Date(),
      suggestedSlots: slots.map(s => ({
        slotId: s.slotId,
        date: s.date,
        startTime: s.startTime,
        endTime: s.endTime,
        timezone: s.timezone || 'Asia/Kolkata',
        mode: s.mode || 'VIRTUAL',
        interviewerName: s.interviewerName || ''
      }))
    };

    activeInfo.round.status = fsm.nextState;
    candidateObj.status = fsm.nextState;
    candidateObj.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: `Reschedule requested by Talent Partner. Reason: ${reason}`
    });

    writeAudit(candidateObj, {
      actorId: req.user._id,
      actorRole: ROLES.TALENT_PARTNER,
      action: ACTIONS.REQUEST_RESCHEDULE,
      fromState,
      toState: fsm.nextState,
      reason,
      roundIndex: activeInfo.index
    });

    await candidateObj.save();
    await sendPipelineEmail('company', candidateObj._id, `🔄 Reschedule Requested - ${candidateObj.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Reschedule Requested</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>The talent partner has requested a reschedule for the interview with <strong>${candidateObj.firstName} ${candidateObj.lastName}</strong> for the <strong>${candidateObj.job?.title}</strong> role.</p>
          <p><strong>Reason:</strong> ${reason}</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Reschedule request processed', data: { candidateId: candidateObj._id, status: candidateObj.status } });
  } catch (err) {
    console.error('[PIPELINE] partner reschedule error:', err);
    res.status(500).json({ success: false, message: 'Failed to request reschedule' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/reschedule/confirm ──────────────────
exports.pipelineConfirmReschedule = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { selectedSlotId, meetingLink, address, pocName, pocPhone, pocEmail, pointOfContact } = req.body;
    const finalPocName = pocName || pointOfContact?.name || '';
    const finalPocPhone = pocPhone || pointOfContact?.phone || '';
    const finalPocEmail = pocEmail || pointOfContact?.email || '';

    const { candidate, company } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({
      currentState: fromState,
      action: ACTIONS.CONFIRM_RESCHEDULE,
      role
    });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (!activeInfo) {
      return res.status(400).json({ success: false, message: 'No active round found for candidate' });
    }

    const reqInfo = activeInfo.round.rescheduleRequest;
    if (!reqInfo || reqInfo.status !== 'PENDING') {
      return res.status(400).json({ success: false, message: 'No pending reschedule request found' });
    }

    if (!selectedSlotId) {
      return res.status(400).json({ success: false, message: 'selectedSlotId is required. Please select a slot to confirm the reschedule.' });
    }

    // Try to find the chosen slot from suggested slots first
    let chosenSlotId = selectedSlotId;
    const chosenFromSuggested = (reqInfo.suggestedSlots || []).find(s => {
      const sId = s.slotId || s._id;
      return sId && sId.toString() === selectedSlotId.toString();
    });

    if (chosenFromSuggested) {
      chosenSlotId = chosenFromSuggested.slotId || chosenFromSuggested._id;
    }

    // Book the slot in the InterviewSlot collection — accept from suggestedSlots OR any active slot for this job
    const slotDoc = await InterviewSlot.findById(chosenSlotId);
    if (!slotDoc) {
      return res.status(404).json({ success: false, message: 'Selected interview slot not found in database' });
    }

    // Validate slot belongs to this candidate's job
    const candidateJobId = (candidate.job?._id || candidate.job)?.toString();
    const slotJobId = (slotDoc.job?._id || slotDoc.job)?.toString();
    if (slotJobId !== candidateJobId) {
      return res.status(400).json({ success: false, message: 'Selected slot does not belong to this job.' });
    }

    if (slotDoc.isTagged && slotDoc.candidateId && slotDoc.candidateId.toString() !== candidate._id.toString()) {
      return res.status(400).json({ success: false, message: 'Selected slot is reserved for another candidate.' });
    }

    if (slotDoc.status !== 'ACTIVE' && slotDoc.status !== 'FULL') {
      return res.status(400).json({ success: false, message: `Selected slot is not available. Status: ${slotDoc.status}` });
    }

    if (slotDoc.availableSpots <= 0) {
      return res.status(400).json({ success: false, message: 'Selected slot is no longer available (full). Please select another slot or reject the reschedule request.' });
    }

    // Book the candidate
    slotDoc.bookedCandidates.push({
      candidate: candidate._id,
      partner: candidate.submittedBy,
      bookedAt: new Date(),
      bookingStatus: 'BOOKED'
    });
    slotDoc.availableSpots -= 1;
    if (slotDoc.availableSpots === 0) {
      slotDoc.status = 'FULL';
    }

    // Log activity
    slotDoc.activityLogs = slotDoc.activityLogs || [];
    slotDoc.activityLogs.push({
      action: 'BOOKED_RESCHEDULE',
      performedBy: req.user._id,
      performedByRole: role,
      details: `Reschedule confirmed. Candidate ${candidate.firstName} ${candidate.lastName} booked into this slot.`,
      timestamp: new Date()
    });
    await slotDoc.save();

    const existingPocPhone = activeInfo.round.slots?.[0]?.details?.pointOfContact?.phone || '';
    const existingPocEmail = activeInfo.round.slots?.[0]?.details?.pointOfContact?.email || '';

    // Update candidate slot and details representation
    candidate.assignedSlot = slotDoc._id;
    activeInfo.round.slots = [{
      date: slotDoc.date,
      startTime: slotDoc.startTime,
      endTime: slotDoc.endTime,
      timezone: slotDoc.timezone || 'Asia/Kolkata',
      mode: slotDoc.interviewMode === 'Face-to-Face' ? 'FACE_TO_FACE' : 'VIRTUAL',
      interviewerName: slotDoc.interviewerName || '',
      capacity: 1,
      bookedBy: candidate.submittedBy,
      bookedAt: new Date(),
      details: {
        meetingLink: slotDoc.interviewMode === 'Virtual' ? (slotDoc.interviewDetails || '') : '',
        address: slotDoc.interviewMode === 'Face-to-Face' ? (slotDoc.interviewDetails || '') : '',
        pointOfContact: {
          name: slotDoc.interviewerName || finalPocName || '',
          phone: finalPocPhone || existingPocPhone || '',
          email: finalPocEmail || existingPocEmail || ''
        }
      }
    }];

    // Record in interviews array for history
    candidate.interviews.push({
      round: candidate.interviews.length + 1,
      slot: slotDoc._id,
      scheduledAt: slotDoc.date,
      type: slotDoc.interviewMode === 'Face-to-Face' ? 'Face-to-Face' : 'Video',
      result: 'PENDING'
    });

    // Update reschedule request status
    reqInfo.status = 'ACCEPTED';
    reqInfo.selectedSlotId = slotDoc._id;
    reqInfo.actionedAt = new Date();
    reqInfo.actionedBy = req.user._id;

    const crypto = require('crypto');
    const confirmationToken = crypto.randomBytes(32).toString('hex');

    // Synchronize with candidate.interviewConfig for compatibility across dashboards
    candidate.interviewConfig = {
      mode: slotDoc.interviewMode === 'Face-to-Face' ? 'Face-to-Face' : 'Virtual',
      details: slotDoc.interviewDetails || '',
      interviewer: slotDoc.interviewerName || '',
      isConfirmedByCompany: true,
      confirmedAt: new Date(),
      candidateResponse: "PENDING",
      confirmationToken: confirmationToken
    };

    activeInfo.round.status = fsm.nextState;
    candidate.status = fsm.nextState;

    candidate.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: `Reschedule confirmed by client. Slot chosen: ${new Date(slotDoc.date).toDateString()} ${slotDoc.startTime}`
    });

    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.CONFIRM_RESCHEDULE,
      fromState,
      toState: fsm.nextState,
      roundIndex: activeInfo.index
    });

    await candidate.save();

    // Trigger WhatsApp notification to candidate asynchronously
    const notifyCandidate = async () => {
      try {
        const companyName = company ? company.companyName : 'Syncro1 Employer';
        const slot = activeInfo.round.slots[0];
        const interviewDate = new Date(slot.date).toLocaleDateString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
        });

        const mode = slot.mode === "VIRTUAL" ? "Online" : "Offline";
        const detailsStr = slotDoc.interviewDetails || '';
        const interviewer = slotDoc.interviewerName || 'Hiring Team';

        // 1. WhatsApp notification
        try {
          const whatsappService = require('../services/whatsappService');
          const token = confirmationToken;
          await whatsappService.sendInterviewInvitation(
            candidate.mobile,
            candidate.firstName,
            companyName,
            interviewDate,
            slot.startTime,
            candidate.job?.title || 'Job Interview',
            mode,
            detailsStr,
            interviewer,
            token
          );
        } catch (waError) {
          console.error('[PIPELINE] WhatsApp notification failed:', waError.message);
        }


      } catch (err) {
        console.error('[PIPELINE] Reschedule notification failed:', err.message);
      }
    };
    notifyCandidate();

    await sendPipelineEmail('partner', candidate._id, `✅ Reschedule Confirmed - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #10b981 0%, #059669 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Reschedule Confirmed</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>The rescheduled interview slot for <strong>${candidate.firstName} ${candidate.lastName}</strong> has been confirmed by the company for the <strong>${candidate.job?.title}</strong> role.</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Reschedule confirmed successfully', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] confirm reschedule error:', err);
    res.status(500).json({ success: false, message: 'Failed to confirm reschedule' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/reschedule/reject ──────────────────
exports.pipelineRejectReschedule = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { reason } = req.body;

    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({
      currentState: fromState,
      action: ACTIONS.REJECT_RESCHEDULE,
      role
    });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (!activeInfo) {
      return res.status(400).json({ success: false, message: 'No active round found for candidate' });
    }

    const reqInfo = activeInfo.round.rescheduleRequest;
    if (!reqInfo || reqInfo.status !== 'PENDING') {
      return res.status(400).json({ success: false, message: 'No pending reschedule request found' });
    }

    // Update reschedule request status
    reqInfo.status = 'REJECTED';
    reqInfo.actionedAt = new Date();
    reqInfo.actionedBy = req.user._id;
    reqInfo.rejectionReason = reason || 'Declined by employer';

    activeInfo.round.status = fsm.nextState;
    candidate.status = fsm.nextState;

    candidate.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: `Reschedule request rejected by client. Reason: ${reason || 'Declined by employer'}`
    });

    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.REJECT_RESCHEDULE,
      fromState,
      toState: fsm.nextState,
      reason,
      roundIndex: activeInfo.index
    });

    await candidate.save();
    res.json({ success: true, message: 'Reschedule request rejected. Reverted state to SLOTS_PUBLISHED.', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] reject reschedule error:', err);
    res.status(500).json({ success: false, message: 'Failed to reject reschedule' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/mark-conducted ─────────────────
exports.pipelineMarkConducted = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.MARK_CONDUCTED, role });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.status = fsm.nextState;
    }

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: 'Interview Conducted' });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.MARK_CONDUCTED,
      fromState,
      toState: fsm.nextState,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    await candidate.save();
    res.json({ success: true, message: 'Interview marked conducted', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] mark conducted error:', err);
    res.status(500).json({ success: false, message: 'Failed to mark interview conducted' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/mark-not-conducted ─────────────
exports.pipelineMarkNotConducted = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { reason } = req.body;
    if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
      return res.status(400).json({
        success: false,
        message: 'A reason is required (minimum 5 characters).',
        code: 'REASON_REQUIRED'
      });
    }

    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.MARK_NOT_CONDUCTED, role, payload: { reason: reason.trim() } });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.status = fsm.nextState;
      if (Array.isArray(activeInfo.round.slots)) {
        for (const slot of activeInfo.round.slots) {
          slot.bookedBy = null;
          slot.bookedAt = null;
          slot.details = undefined;
        }
      }
    }

    if (candidate.assignedSlot) {
      const slotDoc = await InterviewSlot.findById(candidate.assignedSlot);
      if (slotDoc) {
        slotDoc.bookedCandidates = slotDoc.bookedCandidates.filter(
          b => b.candidate.toString() !== candidate._id.toString()
        );
        slotDoc.availableSpots += 1;
        if (slotDoc.status === 'FULL') {
          slotDoc.status = 'ACTIVE';
        }
        await slotDoc.save();
      }
      candidate.assignedSlot = null;
    }
    candidate.interviewConfig = null;

    const finalReason = reason.trim();
    candidate.status = fsm.nextState;
    candidate.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: `Not Conducted: ${finalReason}`
    });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.MARK_NOT_CONDUCTED,
      fromState,
      toState: fsm.nextState,
      reason: finalReason,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    await candidate.save();

    try {
      await candidate.populate('job');
      await sendPipelineEmail('partner', candidate._id, `⚠️ Interview Not Conducted - ${candidate.job?.title}`,
        `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
          <div style="background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
            <h2 style="margin: 0; font-size: 20px;">Interview Not Conducted</h2>
          </div>
          <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
            <p>Hello Team,</p>
            <p>The scheduled interview for <strong>${candidate.firstName} ${candidate.lastName}</strong> (${candidate.job?.title}) was <strong>not conducted</strong>.</p>
            <p><strong>Reason:</strong> ${finalReason}</p>
            <p>The candidate status has been reset to <strong>Slots Pending</strong> for re-scheduling.</p>
          </div>
        </div>`
      );
    } catch (emailErr) {
      console.error('[PIPELINE] Error sending not-conducted email:', emailErr);
    }

    res.json({
      success: true,
      message: 'Interview marked as not conducted',
      data: { candidateId: candidate._id, status: candidate.status, reason: finalReason }
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] markNotConducted error:', err);
    res.status(500).json({ success: false, message: 'Failed to mark interview as not conducted' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/select-next-round ──────────────
exports.pipelineSelectNextRound = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.SELECT_NEXT_ROUND, role });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.status = fsm.nextState;
      activeInfo.round.outcome = {
        decision: 'SELECTED_NEXT_ROUND',
        decidedBy: req.user._id,
        decidedAt: new Date()
      };
    }

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: 'Moved to Next Round' });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.SELECT_NEXT_ROUND,
      fromState,
      toState: fsm.nextState,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    if (activeInfo) {
      const nextRound = candidate.rounds.find(r => r.order === activeInfo.round.order + 1);
      if (nextRound) {
        nextRound.status = getInitialRoundState(nextRound.roundType);
        candidate.status = nextRound.status;
        candidate.assignedSlot = null;
        candidate.interviewConfig = null;
        candidate.statusHistory.push({
          status: candidate.status,
          changedBy: req.user._id,
          changedAt: new Date(),
          notes: `Started round ${nextRound.order}: ${nextRound.roundType}`
        });
      } else {
        candidate.status = PIPELINE_STATES.HR_SELECTED;
        candidate.assignedSlot = null;
        candidate.interviewConfig = null;
      }
    }

    await candidate.save();
    await sendPipelineEmail('partner', candidate._id, `🎉 Candidate Advanced - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #3b82f6 0%, #2563eb 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Candidate Status Update</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>Great news! Your candidate, <strong>${candidate.firstName} ${candidate.lastName}</strong>, has been selected for the next round of interviews for the <strong>${candidate.job?.title}</strong> role.</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Candidate selected for next round', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] select next round error:', err);
    res.status(500).json({ success: false, message: 'Failed to select next round' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/reject-round ───────────────────
exports.pipelineRejectRound = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { reason } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.REJECT_ROUND, role, payload: { reason } });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.status = fsm.nextState;
      activeInfo.round.outcome = {
        decision: 'REJECTED',
        reason,
        decidedBy: req.user._id,
        decidedAt: new Date()
      };
    }

    // Free any allotted interview slot if interview was not completed
    await freeCandidateSlotIfUncompleted(candidate, req.user, role, reason, ACTIONS.REJECT_ROUND);

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: `Rejected: ${reason}` });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.REJECT_ROUND,
      fromState,
      toState: fsm.nextState,
      reason,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    await candidate.save();
    await sendPipelineEmail('partner', candidate._id, `❌ Candidate Status Update - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #ef4444 0%, #b91c1c 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Candidate Status Update</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>Unfortunately, your candidate, <strong>${candidate.firstName} ${candidate.lastName}</strong>, has been rejected at this interview round for the <strong>${candidate.job?.title}</strong> role.</p>
          <p><strong>Reason:</strong> ${reason}</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Candidate rejected at this round', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] reject round error:', err);
    res.status(500).json({ success: false, message: 'Failed to reject round' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/select-direct-hr ───────────────
exports.pipelineSelectDirectHR = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.SELECT_DIRECT_HR, role });
    if (!fsm.ok) return handleFsmError(fsm, res);

    // ── Find the current active round ─────────────────────────────────────
    const activeInfo = getActiveRoundInfo(candidate);

    // ── Find existing HR round from the pipeline template (never auto-create) ─
    let hrRoundIndex = candidate.rounds.findIndex(r => {
      const rt = (r.roundType || '').trim().toUpperCase();
      const hrNames = ['HR', 'HR ROUND', 'HR_ROUND', 'HUMAN RESOURCE', 'HUMAN RESOURCE ROUND'];
      return hrNames.includes(rt);
    });

    let hrRound;

    if (hrRoundIndex === -1) {
      // Auto-create HR round if it doesn't exist (fallback for legacy candidates)
      const hrOrder = candidate.rounds.length > 0 ? Math.max(...candidate.rounds.map(r => r.order || 0)) + 1 : 1;
      
      hrRound = {
        roundType: 'HR_ROUND',
        order: hrOrder,
        status: getInitialRoundState('HR_ROUND'),
        slots: [],
        rescheduleCount: { candidateInitiated: 0, clientInitiated: 0, partnerInitiated: 0 }
      };
      candidate.rounds.push(hrRound);
      
      if (!candidate.pipelineTemplate) candidate.pipelineTemplate = [];
      candidate.pipelineTemplate.push({
        roundType: 'HR_ROUND',
        order: hrOrder
      });
      
      hrRoundIndex = candidate.rounds.length - 1;
    } else {
      hrRound = candidate.rounds[hrRoundIndex];
    }

    // ── Mark the current active round as skipped ──────────────────────────
    if (activeInfo) {
      activeInfo.round.status = PIPELINE_STATES.ROUND_SELECTED_DIRECT_HR;
      activeInfo.round.outcome = {
        decision: 'SELECTED_DIRECT_HR',
        decidedBy: req.user._id,
        decidedAt: new Date()
      };
    }

    // ── Mark ALL intermediate rounds between current and HR as skipped ────
    // Any round that is between the active round's order and the HR round's order
    // and still in an initial/unstarted state should be marked as skipped.
    const currentOrder = activeInfo ? (activeInfo.round.order || activeInfo.index + 1) : 0;
    const hrOrder = hrRound.order || hrRoundIndex + 1;

    candidate.rounds.forEach((r, idx) => {
      const rOrder = r.order || idx + 1;
      // Skip rounds that are between current and HR round (exclusive)
      if (rOrder > currentOrder && rOrder < hrOrder) {
        r.status = PIPELINE_STATES.ROUND_SELECTED_DIRECT_HR;
        r.outcome = {
          decision: 'SKIPPED_TO_HR',
          decidedBy: req.user._id,
          decidedAt: new Date()
        };
      }
    });

    // ── Activate the HR round ─────────────────────────────────────────────
    hrRound.status = getInitialRoundState(hrRound.roundType);
    candidate.status = hrRound.status;
    candidate.assignedSlot = null;
    candidate.interviewConfig = null;

    candidate.statusHistory.push({ status: candidate.status, changedBy: req.user._id, changedAt: new Date(), notes: 'Skipped directly to HR Round' });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.SELECT_DIRECT_HR,
      fromState,
      toState: candidate.status,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    await candidate.save();
    await sendPipelineEmail('partner', candidate._id, `🎉 Candidate Advanced - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #3b82f6 0%, #2563eb 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Candidate Status Update</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>Great news! Your candidate, <strong>${candidate.firstName} ${candidate.lastName}</strong>, has been advanced to the HR round for the <strong>${candidate.job?.title}</strong> role.</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'Candidate skipped to HR round', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] select direct hr error:', err);
    res.status(500).json({ success: false, message: err.message || 'Failed to skip to HR round' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/hold-round ─────────────────────
exports.pipelineHoldRound = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { reason } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.HOLD_ROUND, role, payload: { reason } });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.status = fsm.nextState;
      activeInfo.round.outcome = {
        decision: 'ON_HOLD',
        reason,
        decidedBy: req.user._id,
        decidedAt: new Date()
      };
    }

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: `On Hold: ${reason}` });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.HOLD_ROUND,
      fromState,
      toState: fsm.nextState,
      reason,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    await candidate.save();
    res.json({ success: true, message: 'Candidate placed on hold', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] hold round error:', err);
    res.status(500).json({ success: false, message: 'Failed to place round on hold' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/resolve-hold ───────────────────
exports.pipelineResolveHold = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { resolution } = req.body;
    if (resolution !== 'NEXT_ROUND' && resolution !== 'REJECT') {
      return res.status(400).json({ success: false, message: 'Invalid hold resolution. Only NEXT_ROUND and REJECT are allowed.' });
    }
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.RESOLVE_HOLD, role, payload: { resolution } });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const activeInfo = getActiveRoundInfo(candidate);
    if (activeInfo) {
      activeInfo.round.holdResolution = {
        resolvedTo: resolution,
        resolvedBy: req.user._id,
        resolvedAt: new Date()
      };
      activeInfo.round.status = fsm.nextState;
    }

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: `Resolved hold to ${resolution}` });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.RESOLVE_HOLD,
      fromState,
      toState: fsm.nextState,
      reason: `Hold resolved to: ${resolution}`,
      roundIndex: activeInfo ? activeInfo.index : null
    });

    if (activeInfo) {
      if (resolution === 'NEXT_ROUND') {
        const nextRound = candidate.rounds.find(r => r.order === activeInfo.round.order + 1);
        if (nextRound) {
          nextRound.status = getInitialRoundState(nextRound.roundType);
          candidate.status = nextRound.status;
          candidate.assignedSlot = null;
          candidate.interviewConfig = null;
        } else {
          candidate.status = PIPELINE_STATES.HR_SELECTED;
          candidate.assignedSlot = null;
          candidate.interviewConfig = null;
        }
      } else if (resolution === 'SELECTED_DIRECT_HR') {
        const hrRound = candidate.rounds.find(r => {
          const rt = (r.roundType || '').trim().toUpperCase();
          const hrNames = ['HR', 'HR ROUND', 'HR_ROUND', 'HUMAN RESOURCE', 'HUMAN RESOURCE ROUND'];
          return hrNames.includes(rt);
        });
        if (hrRound) {
          hrRound.status = getInitialRoundState(hrRound.roundType);
          candidate.status = getInitialRoundState(hrRound.roundType);
          candidate.assignedSlot = null;
          candidate.interviewConfig = null;
        } else {
          candidate.status = PIPELINE_STATES.HR_SELECTED;
          candidate.assignedSlot = null;
          candidate.interviewConfig = null;
        }
      }
    }

    await candidate.save();
    res.json({ success: true, message: 'Hold resolved successfully', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] resolve hold error:', err);
    res.status(500).json({ success: false, message: 'Failed to resolve hold' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/hr/select ──────────────────────
exports.pipelineHRSelect = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.HR_SELECT, role });
    if (!fsm.ok) return handleFsmError(fsm, res);

    candidate.hrRound = candidate.hrRound || {};
    candidate.hrRound.status = fsm.nextState;
    candidate.hrRound.decidedBy = req.user._id;
    candidate.hrRound.decidedAt = new Date();

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: 'HR round selected' });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.HR_SELECT,
      fromState,
      toState: fsm.nextState
    });

    await candidate.save();
    await sendPipelineEmail('partner', candidate._id, `🎉 Candidate Passed HR Round - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #10b981 0%, #059669 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Candidate Status Update</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>Great news! Your candidate, <strong>${candidate.firstName} ${candidate.lastName}</strong>, has passed the HR round for the <strong>${candidate.job?.title}</strong> role.</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'HR round passed', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] HR select error:', err);
    res.status(500).json({ success: false, message: 'Failed to pass HR round' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/hr/reject ──────────────────────
exports.pipelineHRReject = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { reason } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.HR_REJECT, role, payload: { reason } });
    if (!fsm.ok) return handleFsmError(fsm, res);

    candidate.hrRound = candidate.hrRound || {};
    candidate.hrRound.status = fsm.nextState;
    candidate.hrRound.reason = reason;
    candidate.hrRound.decidedBy = req.user._id;
    candidate.hrRound.decidedAt = new Date();

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: `HR round rejected: ${reason}` });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.HR_REJECT,
      fromState,
      toState: fsm.nextState,
      reason
    });

    await candidate.save();
    await sendPipelineEmail('partner', candidate._id, `❌ Candidate Status Update - ${candidate.job?.title}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #ef4444 0%, #b91c1c 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Candidate Status Update</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>Unfortunately, your candidate, <strong>${candidate.firstName} ${candidate.lastName}</strong>, has been rejected at the HR round for the <strong>${candidate.job?.title}</strong> role.</p>
          <p><strong>Reason:</strong> ${reason}</p>
        </div>
      </div>`
    );

    res.json({ success: true, message: 'HR round rejected', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] HR reject error:', err);
    res.status(500).json({ success: false, message: 'Failed to reject HR round' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/hr/hold ────────────────────────
exports.pipelineHRHold = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { reason } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.HR_HOLD, role, payload: { reason } });
    if (!fsm.ok) return handleFsmError(fsm, res);

    candidate.hrRound = candidate.hrRound || {};
    candidate.hrRound.status = fsm.nextState;
    candidate.hrRound.reason = reason;
    candidate.hrRound.decidedBy = req.user._id;
    candidate.hrRound.decidedAt = new Date();

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: `HR round placed on hold: ${reason}` });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.HR_HOLD,
      fromState,
      toState: fsm.nextState,
      reason
    });

    await candidate.save();
    res.json({ success: true, message: 'HR round placed on hold', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] HR hold error:', err);
    res.status(500).json({ success: false, message: 'Failed to place HR round on hold' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/hr/resolve-hold ────────────────
exports.pipelineHRResolveHold = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { resolution } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.HR_RESOLVE_HOLD, role, payload: { resolution } });
    if (!fsm.ok) return handleFsmError(fsm, res);

    candidate.hrRound = candidate.hrRound || {};
    candidate.hrRound.holdResolution = {
      resolvedTo: resolution,
      resolvedBy: req.user._id,
      resolvedAt: new Date()
    };
    candidate.hrRound.status = fsm.nextState;

    candidate.status = fsm.nextState;
    candidate.statusHistory.push({ status: fsm.nextState, changedBy: req.user._id, changedAt: new Date(), notes: `HR hold resolved to ${resolution}` });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.HR_RESOLVE_HOLD,
      fromState,
      toState: fsm.nextState,
      reason: `HR hold resolved to: ${resolution}`
    });

    await candidate.save();
    res.json({ success: true, message: 'HR hold resolved', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] HR resolve hold error:', err);
    res.status(500).json({ success: false, message: 'Failed to resolve HR hold' });
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// PHASE 4 — Offer Management & Onboarding
// ══════════════════════════════════════════════════════════════════════════════

// ─── POST /api/companies/candidates/:id/pipeline/offer/start ─────────────────
exports.pipelineStartOfferNegotiation = async (req, res) => {
  try {
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);

    if (candidate.status !== 'HR_SELECTED') {
      return res.status(400).json({ success: false, message: 'Candidate must be in HR_SELECTED state.' });
    }

    if (!candidate.offer) candidate.offer = {};
    candidate.offer.negotiationStartedAt = new Date();

    await candidate.save();

    res.json({ success: true, data: { candidate } });
  } catch (error) {
    console.error('[PIPELINE] start offer negotiation error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/offer/send ─────────────────
// Company sends offer letter to HR-Selected candidate.
// Body: { salary, offerLetterUrl, notes }
exports.pipelineSendOffer = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { 
      salary, 
      inhandCtc,
      variableCtc,
      expectedJoiningDate,
      joiningDate,
      workMode,
      workLocation,
      officeAddress,
      notes 
    } = req.body;
    
    const offerLetterUrl = req.file ? req.file.path : req.body.offerLetterUrl;

    if (!salary || isNaN(Number(salary)) || Number(salary) <= 0) {
      return res.status(400).json({ success: false, message: 'A valid annual CTC is required.' });
    }

    if (inhandCtc === undefined || inhandCtc === '' || isNaN(Number(inhandCtc)) || Number(inhandCtc) < 0) {
      return res.status(400).json({ success: false, message: 'A valid In-hand/Fixed CTC is required.' });
    }

    if (variableCtc === undefined || variableCtc === '' || isNaN(Number(variableCtc)) || Number(variableCtc) < 0) {
      return res.status(400).json({ success: false, message: 'A valid Variable CTC is required.' });
    }

    if (!expectedJoiningDate) {
      return res.status(400).json({ success: false, message: 'Tentative Date of Joining is required.' });
    }

    if (!workMode || !['Remote', 'On-site', 'Hybrid'].includes(workMode)) {
      return res.status(400).json({ success: false, message: 'A valid Work Mode is required.' });
    }

    if (!workLocation || workLocation.trim() === '') {
      return res.status(400).json({ success: false, message: 'Location is required.' });
    }

    if (['On-site', 'Hybrid'].includes(workMode) && (!officeAddress || officeAddress.trim() === '')) {
      return res.status(400).json({ success: false, message: 'Office Address is required for On-site or Hybrid mode.' });
    }

    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.SEND_OFFER, role, payload: {} });
    if (!fsm.ok) return handleFsmError(fsm, res);

    const crypto = require('crypto');
    const offerToken = crypto.randomBytes(32).toString('hex');
    const offerExpiresAt = new Date();
    offerExpiresAt.setDate(offerExpiresAt.getDate() + 7); // Valid for 7 days

    const isOfferSentBool = req.body.isOfferSent === 'true' || req.body.isOfferSent === true;

    // Populate offer sub-document
    candidate.offer = {
      ...(candidate.offer || {}),
      salary: Number(salary),
      inhandCtc: inhandCtc && inhandCtc !== 'undefined' ? Number(inhandCtc) : undefined,
      variableCtc: variableCtc && variableCtc !== 'undefined' ? Number(variableCtc) : undefined,
      expectedJoiningDate: expectedJoiningDate && expectedJoiningDate !== 'undefined' ? new Date(expectedJoiningDate) : undefined,
      joiningDate: joiningDate && joiningDate !== 'undefined' ? new Date(joiningDate) : undefined,
      workMode: workMode && workMode !== 'undefined' ? workMode : undefined,
      workLocation: workLocation && workLocation !== 'undefined' ? workLocation : undefined,
      officeAddress: officeAddress && officeAddress !== 'undefined' ? officeAddress : undefined,
      offerLetterUrl: offerLetterUrl || '',
      offeredAt: new Date(),
      response: 'PENDING',
      offerToken,
      offerWhatsappSentAt: isOfferSentBool ? new Date() : undefined,
      isOfferSent: isOfferSentBool,
      offerSentAt: isOfferSentBool ? new Date() : undefined,
      offerExpiresAt
    };

    if (isOfferSentBool) {
      candidate.status = fsm.nextState;
      candidate.statusHistory.push({
        status: fsm.nextState,
        changedBy: req.user._id,
        changedAt: new Date(),
        notes: notes || `Offer sent. CTC: ₹${Number(salary).toLocaleString('en-IN')}`
      });
      writeAudit(candidate, {
        actorId: req.user._id,
        actorRole: role,
        action: ACTIONS.SEND_OFFER,
        fromState,
        toState: fsm.nextState,
        reason: notes || `Offer sent. CTC: ₹${Number(salary).toLocaleString('en-IN')}`
      });
    } else {
      // Just save the offer, don't transition state
      writeAudit(candidate, {
        actorId: req.user._id,
        actorRole: role,
        action: ACTIONS.SEND_OFFER,
        fromState,
        toState: fromState,
        reason: notes || `Offer drafted and saved. CTC: ₹${Number(salary).toLocaleString('en-IN')}`
      });
    }

    await candidate.save();

    if (isOfferSentBool) {
      // Trigger WhatsApp notification to candidate (fire-and-forget)
      const sendWhatsAppOffer = async () => {
        try {
          const whatsappService = require('../services/whatsappService');
          await candidate.populate('job company');
        const companyName = candidate.company?.companyName || 'the Employer';

        await whatsappService.sendCandidateOffer(
          candidate.mobile,
          candidate.firstName,
          candidate.job?.title || 'Job Role',
          companyName,
          `₹${Number(salary).toLocaleString('en-IN')}`,
          offerToken
        );
      } catch (err) {
        console.error('[WHATSAPP] Offer notification failed:', err.message);
      }
    };
    sendWhatsAppOffer();

    // Notify talent partner (fire-and-forget)
    const notifyPartner = async () => {
      try {
        const notificationEngine = require('../services/notificationEngine');
        const StaffingPartner = require('../models/StaffingPartner');
        const partner = await StaffingPartner.findById(candidate.submittedBy).select('user');
        if (partner?.user) {
          await notificationEngine.send({
            recipientId: partner.user,
            type: 'OFFER_SENT',
            title: '🎉 Offer Letter Sent!',
            message: `An offer has been sent to ${candidate.firstName} ${candidate.lastName} with CTC ₹${Number(salary).toLocaleString('en-IN')}/year. Awaiting candidate response.`,
            data: { entityType: 'Candidate', entityId: candidate._id },
            channels: { inApp: true, email: true },
            priority: 'high'
          });
        }
      } catch (e) {
        console.error('[PIPELINE] Offer notify partner error:', e.message);
      }
    };
    notifyPartner();
    } // End if (isOfferSentBool)

    res.json({ 
      success: true, 
      message: isOfferSentBool ? 'Offer sent successfully.' : 'Offer details saved successfully.', 
      data: { candidateId: candidate._id, status: candidate.status, offer: candidate.offer } 
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] send offer error:', err);
    res.status(500).json({ success: false, message: 'Failed to send offer' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/offer/mark-sent ─────────────
exports.pipelineMarkOfferSent = async (req, res) => {
  try {
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);

    // If candidate status is HR_SELECTED, transition it to OFFER_SENT
    if (candidate.status === 'HR_SELECTED') {
       candidate.status = 'OFFER_SENT';
       candidate.statusHistory.push({
         status: 'OFFER_SENT',
         changedBy: req.user._id,
         changedAt: new Date(),
         notes: 'Offer marked as sent.'
       });
       writeAudit(candidate, {
         actorId: req.user._id,
         actorRole: roleFromReq(req),
         action: ACTIONS.SEND_OFFER,
         fromState: 'HR_SELECTED',
         toState: 'OFFER_SENT',
         reason: 'Offer marked as sent.'
       });
    }

    if (!candidate.offer) {
       candidate.offer = {};
    }

    candidate.offer.isOfferSent = true;
    candidate.offer.offerSentAt = new Date();
    await candidate.save();

    // Trigger WhatsApp notification to candidate (fire-and-forget)
    const sendWhatsAppOffer = async () => {
      try {
        const whatsappService = require('../services/whatsappService');
        await candidate.populate('job company');
        const companyName = candidate.company?.companyName || 'the Employer';
        if (candidate.offer.salary && candidate.offer.offerToken) {
          await whatsappService.sendCandidateOffer(
            candidate.mobile,
            candidate.firstName,
            candidate.job?.title || 'Job Role',
            companyName,
            `₹${Number(candidate.offer.salary).toLocaleString('en-IN')}`,
            candidate.offer.offerToken
          );
        }
      } catch (err) {
        console.error('[WHATSAPP] Offer notification failed:', err.message);
      }
    };
    sendWhatsAppOffer();

    // Notify talent partner (fire-and-forget)
    const notifyPartner = async () => {
      try {
        const notificationEngine = require('../services/notificationEngine');
        const StaffingPartner = require('../models/StaffingPartner');
        const partner = await StaffingPartner.findById(candidate.submittedBy).select('user');
        if (partner?.user) {
          await notificationEngine.send({
            recipientId: partner.user,
            type: 'OFFER_SENT',
            title: '🎉 Offer Letter Sent!',
            message: `An offer has been sent to ${candidate.firstName} ${candidate.lastName}. Awaiting candidate response.`,
            data: { entityType: 'Candidate', entityId: candidate._id },
            channels: { inApp: true, email: true },
            priority: 'high'
          });
        }
      } catch (e) {
        console.error('[PIPELINE] Offer notify partner error:', e.message);
      }
    };
    notifyPartner();

    res.json({ success: true, data: { candidateId: candidate._id, status: candidate.status, offer: candidate.offer } });
  } catch (error) {
    console.error('[PIPELINE] mark offer sent error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

// ─── GET /api/candidates/offer/review/:token (candidate-initiated, public) ───
// Fetch candidate, job, company, and offer details for review.
exports.pipelineGetOfferDetails = async (req, res) => {
  try {
    const { token } = req.params;

    const candidate = await Candidate.findOne({ 'offer.offerToken': token })
      .populate('job')
      .populate('company', 'companyName logo user')
      .populate({
        path: 'submittedBy',
        select: 'firmName firstName lastName user',
        populate: {
          path: 'user',
          select: 'email'
        }
      });

    if (!candidate) {
      return res.status(404).json({
        success: false,
        message: 'Invalid or expired offer link.'
      });
    }

    // Check expiry
    if (candidate.offer.offerExpiresAt && new Date() > candidate.offer.offerExpiresAt) {
      return res.status(400).json({
        success: false,
        message: 'This offer link has expired. Please contact your hiring company or recruiter.',
        data: { status: 'EXPIRED' }
      });
    }

    res.json({
      success: true,
      data: {
        candidate: {
          firstName: candidate.firstName,
          lastName: candidate.lastName,
          email: candidate.email,
          mobile: candidate.mobile,
          profile: candidate.profile,
          resume: candidate.resume,
          status: candidate.status
        },
        job: candidate.job,
        company: {
          companyName: candidate.company?.companyName,
          logo: candidate.company?.logo
        },
        offer: {
          salary: candidate.offer.salary,
          offerLetterUrl: candidate.offer.offerLetterUrl,
          offeredAt: candidate.offer.offeredAt,
          joiningDate: candidate.offer.joiningDate,
          response: candidate.offer.response,
          expiresAt: candidate.offer.offerExpiresAt,
          workMode: candidate.offer.workMode,
          workLocation: candidate.offer.workLocation,
          officeAddress: candidate.offer.officeAddress
        },
        partner: {
          firmName: candidate.submittedBy?.firmName,
          firstName: candidate.submittedBy?.firstName,
          lastName: candidate.submittedBy?.lastName,
          email: candidate.submittedBy?.user?.email,
          partnerName: `${candidate.submittedBy?.firstName} ${candidate.submittedBy?.lastName}`
        }
      }
    });

  } catch (err) {
    console.error('[PIPELINE] Get offer details error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch offer details.' });
  }
};

// ─── POST /api/candidates/offer/accept/:token  (candidate-initiated, public) ─
// Candidate accepts offer and provides joining date.
// Body: { joiningDate }
exports.pipelineCandidateAcceptOffer = async (req, res) => {
  try {
    const { token } = req.params;
    const { joiningDate } = req.body;

    const candidate = await Candidate.findOne({ 'offer.offerToken': token })
      .populate('job', 'title')
      .populate('company', 'companyName user')
      .populate('submittedBy', 'firmName user');

    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Invalid or expired offer link.' });
    }

    if (candidate.status !== PIPELINE_STATES.OFFER_SENT) {
      return res.json({
        success: true,
        message: `Offer already responded to (Status: ${candidate.status}).`,
        data: { status: candidate.status }
      });
    }

    const fsm = transition({
      currentState: candidate.status,
      action: ACTIONS.ACCEPT_OFFER,
      role: ROLES.CANDIDATE,
      payload: { joiningDate }
    });
    if (!fsm.ok) return res.status(400).json({ success: false, message: fsm.error });

    candidate.offer.joiningDate = new Date(joiningDate);
    candidate.offer.response = 'ACCEPTED';
    candidate.offer.respondedAt = new Date();
    candidate.status = fsm.nextState;
    candidate.statusHistory.push({
      status: fsm.nextState,
      changedAt: new Date(),
      notes: `Candidate accepted offer. Joining date: ${new Date(joiningDate).toDateString()}`
    });
    writeAudit(candidate, {
      actorRole: ROLES.CANDIDATE,
      action: ACTIONS.ACCEPT_OFFER,
      fromState: PIPELINE_STATES.OFFER_SENT,
      toState: fsm.nextState,
      reason: `Joining date: ${new Date(joiningDate).toDateString()}`
    });

    await candidate.save();

    // Notify company and partner
    const notifyStakeholders = async () => {
      try {
        const notificationEngine = require('../services/notificationEngine');
        if (candidate.company?.user) {
          await notificationEngine.send({
            recipientId: candidate.company.user,
            type: 'OFFER_ACCEPTED',
            title: '✅ Offer Accepted!',
            message: `${candidate.firstName} ${candidate.lastName} has accepted the offer for "${candidate.job?.title}". Joining on ${new Date(joiningDate).toDateString()}.`,
            data: { entityType: 'Candidate', entityId: candidate._id },
            channels: { inApp: true, email: true },
            priority: 'urgent'
          });
        }
        if (candidate.submittedBy?.user) {
          await notificationEngine.send({
            recipientId: candidate.submittedBy.user,
            type: 'OFFER_ACCEPTED',
            title: '✅ Candidate Accepted Offer!',
            message: `${candidate.firstName} ${candidate.lastName} accepted the offer at ${candidate.company?.companyName}. Joining: ${new Date(joiningDate).toDateString()}.`,
            data: { entityType: 'Candidate', entityId: candidate._id },
            channels: { inApp: true, email: true },
            priority: 'urgent'
          });
        }
      } catch (e) { console.error('[PIPELINE] Offer accept notify error:', e.message); }
    };
    notifyStakeholders();

    res.json({
      success: true,
      message: `🎉 Congratulations! You have accepted the offer. Your joining date is confirmed as ${new Date(joiningDate).toDateString()}.`,
      data: { status: candidate.status, joiningDate: candidate.offer.joiningDate }
    });
  } catch (err) {
    console.error('[PIPELINE] candidate accept offer error:', err);
    res.status(500).json({ success: false, message: 'Failed to accept offer.' });
  }
};

// ─── POST /api/candidates/offer/reject/:token  (candidate-initiated, public) ─
// Candidate rejects offer.
// Body: { reason }
exports.pipelineCandidateRejectOffer = async (req, res) => {
  try {
    const { token } = req.params;
    const { reason } = req.body;

    const candidate = await Candidate.findOne({ 'offer.offerToken': token })
      .populate('job', 'title')
      .populate('company', 'companyName user')
      .populate('submittedBy', 'firmName user');

    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Invalid or expired offer link.' });
    }

    if (candidate.status !== PIPELINE_STATES.OFFER_SENT) {
      return res.json({
        success: true,
        message: `Offer already responded to (Status: ${candidate.status}).`,
        data: { status: candidate.status }
      });
    }

    const fsm = transition({
      currentState: candidate.status,
      action: ACTIONS.REJECT_OFFER,
      role: ROLES.CANDIDATE,
      payload: { reason: reason || 'No reason provided' }
    });
    if (!fsm.ok) return res.status(400).json({ success: false, message: fsm.error });

    candidate.offer.response = 'DECLINED';
    candidate.offer.respondedAt = new Date();
    candidate.offer.negotiationNotes = reason || '';
    candidate.status = fsm.nextState;
    candidate.statusHistory.push({
      status: fsm.nextState,
      changedAt: new Date(),
      notes: `Candidate rejected offer. Reason: ${reason || 'Not specified'}`
    });
    writeAudit(candidate, {
      actorRole: ROLES.CANDIDATE,
      action: ACTIONS.REJECT_OFFER,
      fromState: PIPELINE_STATES.OFFER_SENT,
      toState: fsm.nextState,
      reason: reason || 'Not specified'
    });

    await candidate.save();

    // Notify company and partner
    const notifyStakeholders = async () => {
      try {
        const notificationEngine = require('../services/notificationEngine');
        if (candidate.company?.user) {
          await notificationEngine.send({
            recipientId: candidate.company.user,
            type: 'OFFER_REJECTED',
            title: '❌ Offer Declined',
            message: `${candidate.firstName} ${candidate.lastName} has declined the offer for "${candidate.job?.title}". ${reason ? `Reason: ${reason}` : ''}`,
            data: { entityType: 'Candidate', entityId: candidate._id },
            channels: { inApp: true, email: true },
            priority: 'high'
          });
        }
        if (candidate.submittedBy?.user) {
          await notificationEngine.send({
            recipientId: candidate.submittedBy.user,
            type: 'OFFER_REJECTED',
            title: '❌ Candidate Declined Offer',
            message: `${candidate.firstName} ${candidate.lastName} declined the offer at ${candidate.company?.companyName}.`,
            data: { entityType: 'Candidate', entityId: candidate._id },
            channels: { inApp: true, email: true },
            priority: 'high'
          });
        }
      } catch (e) { console.error('[PIPELINE] Offer reject notify error:', e.message); }
    };
    notifyStakeholders();

    res.json({
      success: true,
      message: 'Your response has been recorded. Thank you for letting us know.',
      data: { status: candidate.status }
    });
  } catch (err) {
    console.error('[PIPELINE] candidate reject offer error:', err);
    res.status(500).json({ success: false, message: 'Failed to reject offer.' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/onboarding/confirm ──────────
// Company confirms OFFER_ACCEPTED → ONBOARDING (candidate starts onboarding).
exports.pipelineConfirmOnboarding = async (req, res) => {
  try {
    const role = roleFromReq(req);
    const { notes } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    // FSM: OFFER_ACCEPTED + SELECT_NEXT_ROUND (reused as "confirm onboarding") → ONBOARDING
    const fsm = transition({ currentState: fromState, action: ACTIONS.SELECT_NEXT_ROUND, role, payload: {} });
    if (!fsm.ok) return handleFsmError(fsm, res);

    candidate.status = fsm.nextState; // ONBOARDING
    candidate.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: notes || 'Onboarding initiated'
    });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: 'CONFIRM_ONBOARDING',
      fromState,
      toState: fsm.nextState,
      reason: notes || 'Onboarding initiated'
    });

    await candidate.save();

    // Notify partner
    const notifyPartner = async () => {
      try {
        const notificationEngine = require('../services/notificationEngine');
        const StaffingPartner = require('../models/StaffingPartner');
        const partner = await StaffingPartner.findById(candidate.submittedBy).select('user');
        if (partner?.user) {
          await notificationEngine.send({
            recipientId: partner.user,
            type: 'ONBOARDING_STARTED',
            title: '🚀 Onboarding Started!',
            message: `${candidate.firstName} ${candidate.lastName} has moved to the Onboarding phase. Please coordinate document verification.`,
            data: { entityType: 'Candidate', entityId: candidate._id },
            channels: { inApp: true, email: true },
            priority: 'high'
          });
        }
      } catch (e) { console.error('[PIPELINE] Onboarding notify error:', e.message); }
    };
    notifyPartner();

    res.json({ success: true, message: 'Onboarding confirmed.', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] confirm onboarding error:', err);
    res.status(500).json({ success: false, message: 'Failed to confirm onboarding' });
  }
};

// ─── POST /api/companies/candidates/:id/pipeline/mark-joined ─────────────────
// Company marks candidate as Joined (ONBOARDING → JOINED).
// Triggers commission processing via candidateLifecycleService.
exports.pipelineMarkJoined = async (req, res) => {
  try {
    const { actualJoiningDate, notes } = req.body;

    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);

    if (candidate.status !== PIPELINE_STATES.ONBOARDING && candidate.status !== PIPELINE_STATES.OFFER_ACCEPTED) {
      return res.status(400).json({
        success: false,
        message: `Cannot mark as Joined from status "${candidate.status}". Candidate must be in OFFER_ACCEPTED or ONBOARDING status.`
      });
    }

    const joiningDate = actualJoiningDate ? new Date(actualJoiningDate) : new Date();

    candidate.joining = {
      actualJoiningDate: joiningDate,
      confirmed: true,
      confirmedAt: new Date(),
      documentsSubmitted: true
    };
    candidate.status = 'JOINED';
    candidate.statusHistory.push({
      status: 'JOINED',
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: notes || `Candidate joined on ${joiningDate.toDateString()}`
    });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: 'company',
      action: 'MARK_JOINED',
      fromState: PIPELINE_STATES.ONBOARDING,
      toState: 'JOINED',
      reason: notes || `Joined on ${joiningDate.toDateString()}`
    });

    await candidate.save();

    // Trigger commission processing via lifecycle service (fire-and-forget)
    const processJoining = async () => {
      try {
        const candidateLifecycleService = require('../services/candidateLifecycleService');
        await candidateLifecycleService._handleJoining(candidate);
      } catch (e) {
        console.error('[PIPELINE] Commission processing error:', e.message);
      }
    };
    processJoining();

    await auditService.log({
      actor: req.user._id,
      actorRole: 'company',
      actorEmail: req.user.email,
      action: 'PIPELINE_MARK_JOINED',
      entityType: 'Candidate',
      entityId: candidate._id,
      description: `Candidate marked as Joined on ${joiningDate.toDateString()}`,
      ipAddress: req.ip
    });

    res.json({ success: true, message: 'Candidate marked as Joined. Commission processing initiated.', data: { candidateId: candidate._id, status: 'JOINED', joiningDate } });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ success: false, message: err.message });
    console.error('[PIPELINE] mark joined error:', err);
    res.status(500).json({ success: false, message: 'Failed to mark candidate as joined' });
  }
};

// ─── POST /api/companies/pipeline/:id/offer/accept (Company-initiated) ─────
exports.pipelineCompanyAcceptOffer = async (req, res) => {
  try {
    const role = 'company';
    const { joiningDate, notes, respondedAt } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.ACCEPT_OFFER, role, payload: {} });
    if (!fsm.ok) return handleFsmError(fsm, res);

    if (joiningDate) candidate.offer.joiningDate = new Date(joiningDate);
    candidate.offer.response = 'ACCEPTED';
    candidate.offer.respondedAt = respondedAt ? new Date(respondedAt) : new Date();
    candidate.status = fsm.nextState;
    candidate.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: notes || `Company marked offer as ACCEPTED.`
    });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.ACCEPT_OFFER,
      fromState,
      toState: fsm.nextState,
      reason: notes || `Company marked offer as ACCEPTED.`
    });

    await candidate.save();
    res.json({ success: true, message: 'Offer marked as accepted successfully.', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    console.error('[PIPELINE] Company accept offer error:', err);
    res.status(500).json({ success: false, message: 'Failed to accept offer.' });
  }
};

// ─── POST /api/companies/pipeline/:id/offer/reject (Company-initiated) ─────
exports.pipelineCompanyRejectOffer = async (req, res) => {
  try {
    const role = 'company';
    const { reason, respondedAt } = req.body;
    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.REJECT_OFFER, role, payload: {} });
    if (!fsm.ok) return handleFsmError(fsm, res);

    candidate.offer.response = 'DECLINED';
    candidate.offer.respondedAt = respondedAt ? new Date(respondedAt) : new Date();
    candidate.status = fsm.nextState;
    candidate.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: reason || `Company marked offer as REJECTED.`
    });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.REJECT_OFFER,
      fromState,
      toState: fsm.nextState,
      reason: reason || `Company marked offer as REJECTED.`
    });

    await candidate.save();
    res.json({ success: true, message: 'Offer marked as rejected successfully.', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    console.error('[PIPELINE] Company reject offer error:', err);
    res.status(500).json({ success: false, message: 'Failed to reject offer.' });
  }
};

// ─── POST /api/companies/pipeline/:id/mark-not-joined (Company-initiated) ──
exports.pipelineCompanyMarkNotJoined = async (req, res) => {
  try {
    const role = ['admin', 'super_admin'].includes(req.user?.role) ? ROLES.ADMIN : ROLES.COMPANY;
    const reason = (req.body.reason || req.body.notes || req.body.comment || '').trim();
    if (!reason) return res.status(400).json({ success: false, message: 'Reason is required for marking as not joined.' });

    const { candidate } = await verifyCompanyCandidateOwnership(req.params.id, req.user._id);
    const fromState = candidate.status;

    const fsm = transition({ currentState: fromState, action: ACTIONS.MARK_NOT_JOINED, role, payload: { reason } });
    if (!fsm.ok) return handleFsmError(fsm, res);

    candidate.status = fsm.nextState;
    candidate.joining = {
      ...(candidate.joining || {}),
      confirmed: false,
      notJoinedAt: new Date(),
      notJoinedReason: reason
    };
    candidate.statusHistory.push({
      status: fsm.nextState,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: reason
    });
    writeAudit(candidate, {
      actorId: req.user._id,
      actorRole: role,
      action: ACTIONS.MARK_NOT_JOINED,
      fromState,
      toState: fsm.nextState,
      reason: reason
    });

    // Clear candidate slot assignments so no slot remains assigned
    await freeCandidateSlotIfUncompleted(candidate, 'MARK_NOT_JOINED', reason, req.user, role);

    await candidate.save();

    try {
      await auditService.log({
        actor: req.user._id,
        actorRole: role,
        actorEmail: req.user.email,
        action: 'PIPELINE_MARK_NOT_JOINED',
        entityType: 'Candidate',
        entityId: candidate._id,
        description: `Candidate marked as Not Joined. Reason: ${reason}`,
        ipAddress: req.ip
      });
    } catch (auditErr) {
      console.warn('[PIPELINE] Audit log error:', auditErr.message);
    }

    // Notify partner (fire-and-forget)
    sendPipelineEmail('partner', candidate._id, `⚠️ Candidate Did Not Join - ${candidate.job?.title || 'Job'}`, 
      `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <div style="background: linear-gradient(135deg, #64748b 0%, #475569 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
          <h2 style="margin: 0; font-size: 20px;">Candidate Did Not Join</h2>
        </div>
        <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <p>Hello Team,</p>
          <p>Candidate <strong>${candidate.firstName} ${candidate.lastName}</strong> accepted the offer but did not join for the <strong>${candidate.job?.title || 'Job'}</strong> role.</p>
          <p><strong>Reason:</strong> ${reason}</p>
        </div>
      </div>`
    ).catch(e => console.error('[PIPELINE] Not joined email error:', e.message));
    res.json({ success: true, message: 'Candidate marked as not joined.', data: { candidateId: candidate._id, status: candidate.status } });
  } catch (err) {
    console.error('[PIPELINE] Company mark not joined error:', err);
    res.status(500).json({ success: false, message: 'Failed to mark as not joined.' });
  }
};

// ─── GET /api/admin/pipeline/audit-log ───────────────────────────────────────
// Admin: fetch pipeline audit trail across all candidates with filtering & pagination.
exports.adminGetPipelineAuditLog = async (req, res) => {
  try {
    const { page = 1, limit = 30, search = '', action = '', status = '', jobId = '' } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Build match for candidates that have an auditTrail
    const candidateMatch = { 'auditTrail.0': { $exists: true } };
    if (jobId) candidateMatch.job = require('mongoose').Types.ObjectId.createFromHexString(jobId);
    if (status) candidateMatch.status = status;

    const candidates = await Candidate.find(candidateMatch)
      .select('firstName lastName uniqueId status auditTrail job company submittedBy')
      // Legacy entries (written before actor identity was snapshotted) only have
      // an actorId, so join the User to keep the log readable for them too.
      .populate('auditTrail.actorId', 'email firstName lastName role')
      .populate('job', 'title uniqueId')
      .populate('company', 'companyName')
      .populate('submittedBy', 'firmName firstName lastName')
      .sort({ updatedAt: -1 });

    // Flatten all audit entries across candidates
    let allEntries = [];
    for (const c of candidates) {
      for (const entry of c.auditTrail || []) {
        if (action && entry.action !== action) continue;
        if (search) {
          const name = `${c.firstName} ${c.lastName}`.toLowerCase();
          const candId = (c.uniqueId || '').toLowerCase();
          const jobIdStr = (c.job?.uniqueId || '').toLowerCase();
          const q = search.toLowerCase();
          if (!name.includes(q) && !candId.includes(q) && !jobIdStr.includes(q)) continue;
        }
        allEntries.push({
          candidateId: c._id,
          candidateUniqueId: c.uniqueId || (c._id ? `CAN-${c._id.toString().slice(-6).toUpperCase()}` : 'N/A'),
          candidateName: `${c.firstName} ${c.lastName}`,
          candidateStatus: c.status,
          jobId: c.job?._id,
          jobTitle: c.job?.title || 'N/A',
          jobUniqueId: c.job?.uniqueId || (c.job?._id ? `JOB-${c.job._id.toString().slice(-6).toUpperCase()}` : 'N/A'),
          uniqueId: c.uniqueId || c.job?.uniqueId || (c._id ? `CAN-${c._id.toString().slice(-6).toUpperCase()}` : 'N/A'),
          companyName: c.company?.companyName || 'N/A',
          partnerName: c.submittedBy?.firmName || `${c.submittedBy?.firstName || ''} ${c.submittedBy?.lastName || ''}`.trim() || 'N/A',
          ...entry.toObject(),
          // Prefer the snapshot taken at action time; fall back to the joined
          // User for entries written before snapshotting was in place.
          actorEmail:
            entry.actorEmail || entry.actorId?.email || '',
          actorFirstName:
            entry.actorFirstName || entry.actorId?.firstName || '',
          actorLastName:
            entry.actorLastName || entry.actorId?.lastName || '',
          actorRole:
            entry.actorRole || entry.actorId?.role || '',
          // Keep actorId an id, not the populated User doc, so the response
          // shape is unchanged for existing consumers.
          actorId: entry.actorId?._id || entry.actorId || null,
          timestamp: entry.timestamp || entry.createdAt || null
        });
      }
    }

    // Sort by timestamp descending
    allEntries.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    const total = allEntries.length;
    const paginated = allEntries.slice(skip, skip + parseInt(limit));

    res.json({
      success: true,
      data: {
        entries: paginated,
        pagination: {
          current: parseInt(page),
          pages: Math.ceil(total / parseInt(limit)),
          total
        }
      }
    });
  } catch (err) {
    console.error('[PIPELINE] audit log fetch error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch audit log' });
  }
};
