// backend/controllers/adminController.js
const mongoose = require('mongoose');
const User = require('../models/User');
const StaffingPartner = require('../models/StaffingPartner');
const Company = require('../models/Company');
const Job = require('../models/Job');
const Candidate = require('../models/Candidate');
const { parseJobPosition } = require('../services/jobPositionParser');
const { PERMISSIONS } = require('../utils/permissions');
const emailService = require('../services/emailService');
const auditService = require('../services/auditService');
const notifyCRM = require('../utils/notifyCRM');
const hasPermission = (user, permission) => {
  if (!user) return false;
  if (['admin', 'super_admin'].includes(user.role)) return true;
  if (user.role !== 'sub_admin') return false;

  const permissions = user.permissions || [];
  return permissions.includes(permission);
};

const normalizeUserCredentials = (email, mobile) => ({
  normalizedEmail: email.toLowerCase().trim(),
  normalizedMobile: mobile.replace(/\D/g, '').slice(-10)
});

const validateAdminPayload = ({ email, mobile, password }) => {
  if (!email || !mobile || !password) {
    return 'Email, mobile and password are required';
  }

  if (password.length < 8) {
    return 'Password must be at least 8 characters';
  }

  return null;
};

const createAdminUser = async ({ email, mobile, password, status, createdBy }) => {
  const { normalizedEmail, normalizedMobile } = normalizeUserCredentials(email, mobile);

  const existingUser = await User.findOne({
    $or: [
      { email: normalizedEmail },
      { mobile: normalizedMobile }
    ]
  });

  if (existingUser) {
    return { error: 'User with this email or mobile already exists' };
  }

  const adminUser = await User.create({
    email: normalizedEmail,
    mobile: normalizedMobile,
    password,
    role: 'admin',
    status,
    createdBy,
    emailVerified: true,
    mobileVerified: true,
    isPasswordChanged: true
  });

  const responseUser = await User.findById(adminUser._id).select('-password');
  return { user: responseUser };
};

// @desc    Create admin user
// @route   POST /api/admin/admins
exports.createAdmin = async (req, res) => {
  try {
    const {
      email,
      mobile,
      password,
      status = 'ACTIVE'
    } = req.body;

    if (!email || !mobile || !password) {
      return res.status(400).json({
        success: false,
        message: 'Email, mobile and password are required'
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters'
      });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const normalizedMobile = mobile.replace(/\D/g, '').slice(-10);

    const existingUser = await User.findOne({
      $or: [
        { email: normalizedEmail },
        { mobile: normalizedMobile }
      ]
    });

    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'User with this email or mobile already exists'
      });
    }

    const result = await createAdminUser({
      email,
      mobile,
      password,
      status,
      createdBy: req.user._id
    });

    if (result.error) {
      return res.status(400).json({ success: false, message: result.error });
    }

    res.status(201).json({
      success: true,
      message: 'Admin user created successfully',
      data: result.user
    });
  } catch (error) {
    console.error('[ADMIN] Create error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create admin user',
      error: error.message
    });
  }
};

// @desc    Get Dashboard Overview
// @route   GET /api/admin/dashboard
exports.getDashboard = async (req, res) => {
  try {
    const isSubAdmin = req.user.role === 'sub_admin';
    const showSelfDashboard = isSubAdmin && !req.user.permissions?.includes('VIEW_ADMIN_DASHBOARD');

    let stats = {};
    let recentRegistrationsQuery = {};
    let recentPlacementsQuery = { status: 'JOINED' };

    if (showSelfDashboard) {
      // 1. Fetch assigned partners and companies
      const [assignedPartners, assignedCompanies] = await Promise.all([
        StaffingPartner.find({ assignedTo: req.user._id }).select('user _id'),
        Company.find({ assignedTo: req.user._id }).select('user _id')
      ]);

      const partnerUserIds = assignedPartners.map(p => p.user).filter(Boolean);
      const companyUserIds = assignedCompanies.map(c => c.user).filter(Boolean);
      const partnerIds = assignedPartners.map(p => p._id);
      const companyIds = assignedCompanies.map(c => c._id);

      // 2. Statistics based on permissions & assignments
      // Users
      let userQuery = {};
      const canViewAllPartners = req.user.permissions?.includes('VIEW_ALL_PARTNERS');
      const canViewAllCompanies = req.user.permissions?.includes('VIEW_ALL_COMPANIES');
      if (!canViewAllPartners || !canViewAllCompanies) {
        const allowedIds = [];
        if (!canViewAllPartners) {
          allowedIds.push(...partnerUserIds);
        } else {
          const allPartners = await StaffingPartner.find({}).select('user');
          allowedIds.push(...allPartners.map(p => p.user).filter(Boolean));
        }
        if (!canViewAllCompanies) {
          allowedIds.push(...companyUserIds);
        } else {
          const allCompanies = await Company.find({}).select('user');
          allowedIds.push(...allCompanies.map(c => c.user).filter(Boolean));
        }
        userQuery._id = { $in: allowedIds };
      }
      const userCount = await User.countDocuments(userQuery);

      // Talent Partners
      let partnerStatsQuery = {};
      if (!canViewAllPartners) {
        partnerStatsQuery.assignedTo = req.user._id;
      }
      const partnerCount = await StaffingPartner.countDocuments(partnerStatsQuery);

      // Companies
      let companyStatsQuery = {};
      if (!canViewAllCompanies) {
        companyStatsQuery.assignedTo = req.user._id;
      }
      const companyCount = await Company.countDocuments(companyStatsQuery);

      // Active Jobs
      let jobQuery = { status: 'ACTIVE' };
      if (!req.user.permissions?.includes('VIEW_ALL_JOBS')) {
        jobQuery.company = { $in: companyIds };
      }
      const activeJobsCount = await Job.countDocuments(jobQuery);

      // Total Candidates
      let candidateQuery = {};
      if (!req.user.permissions?.includes('VIEW_ALL_CANDIDATES')) {
        candidateQuery.$or = [
          { submittedBy: { $in: partnerIds } },
          { company: { $in: companyIds } }
        ];
      }
      const totalCandidatesCount = await Candidate.countDocuments(candidateQuery);

      // Pending Verifications
      let pendingPartnersQuery = { verificationStatus: 'UNDER_REVIEW' };
      let pendingCompaniesQuery = { verificationStatus: 'UNDER_REVIEW' };

      const hasViewUnassigned = req.user.permissions?.includes('VIEW_UNASSIGNED_APPLICATIONS');
      if (!hasViewUnassigned) {
        pendingPartnersQuery.assignedTo = req.user._id;
        pendingCompaniesQuery.assignedTo = req.user._id;
      }

      stats = {
        users: userCount,
        staffingPartners: partnerCount,
        companies: companyCount,
        activeJobs: activeJobsCount,
        totalCandidates: totalCandidatesCount,
        pendingVerifications: {
          partners: await StaffingPartner.countDocuments(pendingPartnersQuery),
          companies: await Company.countDocuments(pendingCompaniesQuery)
        }
      };

      // 3. Recent Registrations filter
      if (!canViewAllPartners || !canViewAllCompanies) {
        const allowedRegIds = [];
        if (!canViewAllPartners) {
          allowedRegIds.push(...partnerUserIds);
        } else {
          const allPartners = await StaffingPartner.find({}).select('user');
          allowedRegIds.push(...allPartners.map(p => p.user).filter(Boolean));
        }
        if (!canViewAllCompanies) {
          allowedRegIds.push(...companyUserIds);
        } else {
          const allCompanies = await Company.find({}).select('user');
          allowedRegIds.push(...allCompanies.map(c => c.user).filter(Boolean));
        }
        recentRegistrationsQuery._id = { $in: allowedRegIds };
      }

      // 4. Recent Placements filter
      if (!req.user.permissions?.includes('VIEW_ALL_CANDIDATES')) {
        recentPlacementsQuery.$or = [
          { submittedBy: { $in: partnerIds } },
          { company: { $in: companyIds } }
        ];
      }

    } else {
      // Admin/Full Dashboard stats
      stats = {
        users: await User.countDocuments(),
        staffingPartners: await StaffingPartner.countDocuments(),
        companies: await Company.countDocuments(),
        activeJobs: await Job.countDocuments({ status: 'ACTIVE' }),
        totalCandidates: await Candidate.countDocuments(),
        pendingVerifications: {
          partners: await StaffingPartner.countDocuments({ verificationStatus: 'UNDER_REVIEW' }),
          companies: await Company.countDocuments({ verificationStatus: 'UNDER_REVIEW' })
        }
      };
    }

    const recentRegistrations = await User.find(recentRegistrationsQuery)
      .sort({ createdAt: -1 })
      .limit(10)
      .select('email role status createdAt');

    const recentPlacements = await Candidate.find(recentPlacementsQuery)
      .populate('job', 'title')
      .populate('company', 'companyName')
      .sort({ 'joining.confirmedAt': -1 })
      .limit(10);

    res.json({
      success: true,
      data: {
        stats,
        recentRegistrations,
        recentPlacements
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch dashboard',
      error: error.message
    });
  }
};

// @desc    Get Pending Verifications (with full details + history)
// @route   GET /api/admin/verifications
exports.getPendingVerifications = async (req, res) => {
  try {
    const { type } = req.query;

    const isSubAdmin = req.user.role === 'sub_admin';
    const hasViewUnassigned = req.user.permissions && req.user.permissions.includes('VIEW_UNASSIGNED_APPLICATIONS');

    let partnerQuery = {
      verificationStatus: { $in: ['UNDER_REVIEW', 'APPROVED', 'REJECTED'] }
    };
    let companyQuery = {
      verificationStatus: { $in: ['UNDER_REVIEW', 'APPROVED', 'REJECTED'] }
    };

    // Sub-admins can see all pending verifications

    let partners = [];
    let companies = [];

    if (!type || type === 'partners' || type === 'freelancers') {
      const partnerFilter = { ...partnerQuery };
      if (type === 'partners') {
        partnerFilter.partnerType = { $ne: 'freelancer' };
      } else if (type === 'freelancers') {
        partnerFilter.partnerType = 'freelancer';
      }
      partners = await StaffingPartner.find(partnerFilter)
        .populate('user', 'email mobile createdAt status')
        .populate('verifiedBy', 'email role')
        .populate('assignedTo', 'email role')
        .sort({ createdAt: 1 })
        .select(
          'firstName lastName firmName designation city state partnerType ' +
          'verificationStatus verificationNotes rejectionReason ' +
          'verifiedAt verifiedBy submittedAt profileCompletion ' +
          'agreement documents uniqueId ' +
          'firmDetails Syncro1Competency geographicReach compliance commercialDetails assignedTo'
        );
    }

    if (!type || type === 'companies') {
      companies = await Company.find(companyQuery)
        .populate('user', 'email mobile createdAt status')
        .populate('verifiedBy', 'email role')
        .populate('assignedTo', 'email role')
        .sort({ createdAt: 1 })
        .select(
          'companyName decisionMakerName designation city state ' +
          'landlineNumber createdAt submittedAt ' +
          'verificationStatus verificationNotes rejectionReason ' +
          'verifiedAt verifiedBy profileCompletion documents ' +
          'kyc clientAgreement legalConsents uniqueId assignedTo'
        );
    }

    // ✅ Enrich with summary flags
    const enrichPartner = (p) => ({
      ...p.toObject(),
      _summary: {
        isApproved: p.verificationStatus === 'APPROVED',
        isRejected: p.verificationStatus === 'REJECTED',
        isPending: ['PENDING', 'UNDER_REVIEW'].includes(p.verificationStatus),
        rejectionReason: p.rejectionReason || null,
        verificationNotes: p.verificationNotes || null,
        verifiedAt: p.verifiedAt || null,
        verifiedBy: p.verifiedBy || null,
        hasAgreement: !!p.agreement?.agreed,
        agreementUrl: p.agreement?.pdfUrl || null
      }
    });

    const enrichCompany = (c) => ({
      ...c.toObject(),
      _summary: {
        isApproved: c.verificationStatus === 'APPROVED',
        isRejected: c.verificationStatus === 'REJECTED',
        isPending: ['PENDING', 'UNDER_REVIEW'].includes(c.verificationStatus),
        rejectionReason: c.rejectionReason || null,
        verificationNotes: c.verificationNotes || null,
        verifiedAt: c.verifiedAt || null,
        verifiedBy: c.verifiedBy || null
      }
    });

    res.json({
      success: true,
      data: {
        partners: partners.map(enrichPartner),
        companies: companies.map(enrichCompany),
        counts: {
          partners: {
            total: partners.length,
            pending: partners.filter(p =>
              p.verificationStatus === 'UNDER_REVIEW'
            ).length,
            approved: partners.filter(p => p.verificationStatus === 'APPROVED').length,
            rejected: partners.filter(p => p.verificationStatus === 'REJECTED').length
          },
          companies: {
            total: companies.length,
            pending: companies.filter(c =>
              c.verificationStatus === 'UNDER_REVIEW'
            ).length,
            approved: companies.filter(c => c.verificationStatus === 'APPROVED').length,
            rejected: companies.filter(c => c.verificationStatus === 'REJECTED').length
          }
        }
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch verifications',
      error: error.message
    });
  }
};

// @desc    Verify Talent Partner
// @route   PUT /api/admin/verify/partner/:id
exports.verifyPartner = async (req, res) => {
  try {
    const { action, notes, rejectionReason } = req.body;

    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid action. Use "approve" or "reject"'
      });
    }

    if (action === 'approve' && !hasPermission(req.user, PERMISSIONS.APPROVE_PARTNER)) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to approve talent partners'
      });
    }

    if (action === 'reject' && !hasPermission(req.user, PERMISSIONS.REJECT_PARTNER)) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to reject talent partners'
      });
    }

    const partner = await StaffingPartner.findById(req.params.id);

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Talent partner not found'
      });
    }

    // Sub-admins can process any talent partner

    const user = await User.findById(partner.user);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Associated user not found'
      });
    }

    if (action === 'approve') {
      partner.verificationStatus = 'APPROVED';
      partner.verifiedBy = req.user._id;
      partner.verifiedAt = new Date();
      partner.verificationNotes = notes || '';

      user.status = 'VERIFIED';

      await emailService.sendVerificationApproved(
        user.email,
        `${partner.firstName} ${partner.lastName}`,
        partner.partnerType === 'freelancer' ? 'freelancer' : 'talent_partner'
      );
    } else {
      if (!rejectionReason || rejectionReason.trim().length < 5) {
        return res.status(400).json({
          success: false,
          message: 'Rejection reason is required (minimum 5 characters)'
        });
      }

      partner.verificationStatus = 'REJECTED';
      partner.rejectionReason = rejectionReason.trim();
      partner.verificationNotes = notes || '';
      user.status = 'REJECTED';
    }

    await partner.save();
    await user.save();

    // ── CRM: Partner Approved / Rejected ─────────────────────────────
    try {
        const partnerUser = await User.findById(partner.user)
        if (partnerUser) {
            if (action === 'approve') {
                notifyCRM.partnerApproved(partnerUser, partner)
            } else {
                notifyCRM.partnerRejected(partnerUser, partner, rejectionReason)
            }
        }
    } catch (e) { /* non-critical */ }
    // ─────────────────────────────────────────────────────────

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: action === 'approve' ? 'PARTNER_APPROVED' : 'PARTNER_REJECTED',
      entityType: 'StaffingPartner',
      entityId: partner._id,
      description: `Partner ${action}d: ${partner.firmName}`,
      notes: action === 'approve' ? notes : rejectionReason,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.json({
      success: true,
      message: `Partner ${action}d successfully`,
      data: partner
    });
  } catch (error) {
    console.error('[ADMIN] Verify partner error:', error);
    res.status(500).json({
      success: false,
      message: 'Verification action failed',
      error: error.message
    });
  }
};

// @desc    Verify Company
// @route   PUT /api/admin/verify/company/:id
exports.verifyCompany = async (req, res) => {
  try {
    const { action, notes, rejectionReason } = req.body;

    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid action. Use "approve" or "reject"'
      });
    }

    if (action === 'approve' && !hasPermission(req.user, PERMISSIONS.APPROVE_COMPANY)) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to approve companies'
      });
    }

    if (action === 'reject' && !hasPermission(req.user, PERMISSIONS.REJECT_COMPANY)) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to reject companies'
      });
    }

    const company = await Company.findById(req.params.id);

    if (!company) {
      return res.status(404).json({
        success: false,
        message: 'Company not found'
      });
    }

    // Self-heal: unapproved company must not have user.status === 'ACTIVE'
    if (company.user && String(company.user.status || '').toUpperCase() === 'ACTIVE' && !['APPROVED', 'VERIFIED'].includes(company.verificationStatus)) {
      company.user.status = 'ONBOARDING_UNDERPROGRESS';
      await User.updateOne({ _id: company.user._id }, { $set: { status: 'ONBOARDING_UNDERPROGRESS' } });
    }

    // Sub-admins can process any company

    const user = await User.findById(company.user);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Associated user not found'
      });
    }

    if (action === 'approve') {
      company.verificationStatus = 'APPROVED';
      company.verifiedBy = req.user._id;
      company.verifiedAt = new Date();
      company.verificationNotes = notes || '';

      user.status = 'VERIFIED';

      await emailService.sendVerificationApproved(
        user.email,
        company.decisionMakerName,
        'company'
      );
    } else {
      if (!rejectionReason || rejectionReason.trim().length < 5) {
        return res.status(400).json({
          success: false,
          message: 'Rejection reason is required (minimum 5 characters)'
        });
      }

      company.verificationStatus = 'REJECTED';
      company.rejectionReason = rejectionReason.trim();
      company.verificationNotes = notes || '';
      user.status = 'REJECTED';
    }

    await company.save();
    await user.save();

    // ── CRM: Company Approved / Rejected ─────────────────────────────
    try {
        const companyUser = await User.findById(company.user)
        if (companyUser) {
            if (action === 'approve') {
                notifyCRM.companyApproved(companyUser, company)
            } else {
                notifyCRM.companyRejected(companyUser, company, rejectionReason)
            }
        }
    } catch (e) { /* non-critical */ }
    // ─────────────────────────────────────────────────────────

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: action === 'approve' ? 'COMPANY_APPROVED' : 'COMPANY_REJECTED',
      entityType: 'Company',
      entityId: company._id,
      description: `Company ${action}d: ${company.companyName}`,
      notes: action === 'approve' ? notes : rejectionReason,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.json({
      success: true,
      message: `Company ${action}d successfully`,
      data: company
    });
  } catch (error) {
    console.error('[ADMIN] Verify company error:', error);
    res.status(500).json({
      success: false,
      message: 'Verification action failed',
      error: error.message
    });
  }
};

// ==================== PAYOUT MANAGEMENT ====================

// @desc    Get all payouts
// @route   GET /api/admin/payouts
exports.getPayouts = async (req, res) => {
  try {
    const Payout = require('../models/Payout');
    const { status, page = 1, limit = 20, partnerId } = req.query;

    const query = {};
    if (status) {
      if (status === 'S1_REVIEW' || status === 'ADMIN_REVIEW') {
        query.status = 'S1_REVIEW';
      } else if (status === 'S1_SCREEN_SELECT') {
        query.status = 'S1_SCREEN_SELECT';
      } else if (status === 'S1_SCREEN_REJECT' || status === 'S1_REJECTED' || status === 'ADMIN_REJECTED') {
        query.status = { $in: ['S1_SCREEN_REJECT', 'S1_REJECTED'] };
      } else if (status === 'SENT_TO_CLIENT' || status === 'SUBMITTED' || status === 'COMPANY_REVIEW' || status === 'CLIENT_REVIEW' || status === 'UNDER_REVIEW' || status === 'REVIEWING') {
        query.status = { $in: ['SENT_TO_CLIENT', 'SUBMITTED', 'COMPANY_REVIEW', 'CLIENT_REVIEW'] };
      } else {
        query.status = status;
      }
    }
    if (partnerId) query.staffingPartner = partnerId;

    const sanitizedPage = Math.max(1, Math.min(1000, parseInt(page)));
    const sanitizedLimit = Math.max(1, Math.min(100, parseInt(limit)));
    const skip = (sanitizedPage - 1) * sanitizedLimit;

    const [payouts, total] = await Promise.all([
      Payout.find(query)
        .populate('staffingPartner', 'firstName lastName firmName commercialDetails user')
        .populate('candidate', 'firstName lastName')
        .populate('job', 'title')
        .populate('company', 'companyName')
        .populate('approvedBy', 'email')
        .populate('partnerInvoice', 'invoiceNumber')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(sanitizedLimit),
      Payout.countDocuments(query)
    ]);

    const enrichedPayouts = payouts.map(p => ({
      ...p.toObject(),
      daysRemaining: p.getDaysRemaining(),
      isEligible: p.checkEligibility()
    }));

    const summary = await Payout.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          totalAmount: { $sum: '$amount.netPayable' }
        }
      }
    ]);

    res.json({
      success: true,
      data: {
        payouts: enrichedPayouts,
        summary: summary.reduce((acc, item) => {
          acc[item._id] = { count: item.count, amount: item.totalAmount };
          return acc;
        }, {}),
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(total / sanitizedLimit),
          total
        }
      }
    });
  } catch (error) {
    console.error('[ADMIN] Get payouts error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch payouts',
      error: error.message
    });
  }
};

// @desc    Get single payout details
// @route   GET /api/admin/payouts/:id
exports.getPayout = async (req, res) => {
  try {
    const Payout = require('../models/Payout');

    const payout = await Payout.findById(req.params.id)
      .populate('staffingPartner', 'firstName lastName firmName commercialDetails user')
      .populate('candidate', 'firstName lastName email offer joining commission')
      .populate('job', 'title company')
      .populate('company', 'companyName')
      .populate('approvedBy', 'email')
      .populate('partnerInvoice');

    if (!payout) {
      return res.status(404).json({
        success: false,
        message: 'Payout not found'
      });
    }

    res.json({
      success: true,
      data: {
        payout: {
          ...payout.toObject(),
          daysRemaining: payout.getDaysRemaining(),
          isEligible: payout.checkEligibility()
        }
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch payout',
      error: error.message
    });
  }
};

// @desc    Approve payout
// @route   PUT /api/admin/payouts/:id/approve
exports.approvePayout = async (req, res) => {
  try {
    const Payout = require('../models/Payout');
    const { notes } = req.body;

    const payout = await Payout.findById(req.params.id)
      .populate('staffingPartner', 'firstName lastName firmName user')
      .populate('candidate', 'firstName lastName');

    if (!payout) {
      return res.status(404).json({
        success: false,
        message: 'Payout not found'
      });
    }

    if (payout.status !== 'ELIGIBLE') {
      return res.status(400).json({
        success: false,
        message: `Cannot approve payout with status: ${payout.status}`,
        hint: payout.status === 'PENDING'
          ? `Wait until ${payout.replacementGuarantee.endDate.toDateString()} (${payout.getDaysRemaining()} days remaining)`
          : null
      });
    }

    payout.approve(req.user._id, notes);
    await payout.save();
    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'PAYOUT_APPROVED',
      entityType: 'Payout',
      entityId: payout._id,
      description: `Payout approved: Rs.${payout.amount.netPayable}`,
      notes,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });


    const notificationEngine = require('../services/notificationEngine');
    if (payout.staffingPartner.user) {
      const candidateName = payout.candidate ? `${payout.candidate.firstName || ''} ${payout.candidate.lastName || ''}`.trim() || 'Candidate' : 'Candidate';
      const formattedAmount = (payout.amount?.netPayable ?? 0).toLocaleString('en-IN');
      await notificationEngine.send({
        recipientId: payout.staffingPartner.user._id || payout.staffingPartner.user,
        type: 'PAYOUT_APPROVED',
        title: '✅ Payout Approved!',
        message: `Your payout of ₹${formattedAmount} for ${candidateName} has been approved and will be processed soon.`,
        data: {
          entityType: 'Payout',
          entityId: payout._id,
          actionUrl: '/partner/earnings'
        },
        channels: { inApp: true, email: true },
        priority: 'high'
      });
    }

    res.json({
      success: true,
      message: 'Payout approved successfully',
      data: payout
    });
  } catch (error) {
    console.error('[ADMIN] Approve payout error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to approve payout'
    });
  }
};

// @desc    Process payout (mark as paid)
// @route   PUT /api/admin/payouts/:id/process
exports.processPayout = async (req, res) => {
  try {
    const Payout = require('../models/Payout');
    const Candidate = require('../models/Candidate');
    const commissionService = require('../services/commissionService');

    const { transactionId, utrNumber, paymentMethod, notes } = req.body;

    if (!transactionId) {
      return res.status(400).json({
        success: false,
        message: 'Transaction ID is required'
      });
    }

    const payout = await Payout.findById(req.params.id)
      .populate('staffingPartner', 'firstName lastName firmName user commercialDetails')
      .populate('candidate', 'firstName lastName');

    if (!payout) {
      return res.status(404).json({
        success: false,
        message: 'Payout not found'
      });
    }

    if (payout.status !== 'APPROVED') {
      return res.status(400).json({
        success: false,
        message: `Cannot process payout with status: ${payout.status}. Must be APPROVED first.`
      });
    }

    payout.markPaid({
      method: paymentMethod || 'BANK_TRANSFER',
      transactionId,
      utrNumber,
      bankDetails: payout.staffingPartner.commercialDetails
    }, req.user._id);

    if (notes) payout.notes = notes;
    await payout.save();

    if (payout.candidate?._id || payout.candidate) {
      await Candidate.findByIdAndUpdate(payout.candidate._id || payout.candidate, {
        'payout.status': 'PAID',
        'payout.paidAt': new Date(),
        'payout.transactionId': transactionId,
        'payout.utrNumber': utrNumber,
        'payout.paymentMethod': paymentMethod || 'BANK_TRANSFER'
      });
    }

    await commissionService._updatePartnerMetrics(
      payout.staffingPartner._id,
      payout.amount.netPayable,
      'mark_paid'
    );

    const notificationEngine = require('../services/notificationEngine');
    if (payout.staffingPartner.user) {
      await notificationEngine.send({
        recipientId: payout.staffingPartner.user._id || payout.staffingPartner.user,
        type: 'PAYOUT_PAID',
        title: '💰 Payment Credited!',
        message: `₹${payout.amount.netPayable.toLocaleString('en-IN')} has been transferred to your bank account.\n\nTransaction ID: ${transactionId}\n${utrNumber ? `UTR: ${utrNumber}` : ''}`,
        data: {
          entityType: 'Payout',
          entityId: payout._id,
          actionUrl: '/partner/earnings',
          metadata: {
            amount: payout.amount.netPayable,
            transactionId,
            utrNumber
          }
        },
        channels: { inApp: true, email: true, whatsapp: true },
        priority: 'urgent'
      });
    }

    res.json({
      success: true,
      message: 'Payout processed successfully',
      data: payout
    });
  } catch (error) {
    console.error('[ADMIN] Process payout error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to process payout'
    });
  }
};

// @desc    Put payout on hold
// @route   PUT /api/admin/payouts/:id/hold
exports.holdPayout = async (req, res) => {
  try {
    const Payout = require('../models/Payout');
    const { reason } = req.body;

    if (!reason) {
      return res.status(400).json({
        success: false,
        message: 'Hold reason is required'
      });
    }

    const payout = await Payout.findById(req.params.id);

    if (!payout) {
      return res.status(404).json({
        success: false,
        message: 'Payout not found'
      });
    }

    if (!['PENDING', 'ELIGIBLE', 'APPROVED'].includes(payout.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot hold payout with status: ${payout.status}`
      });
    }

    payout.status = 'ON_HOLD';
    payout.heldBy = req.user._id;
    payout.heldAt = new Date();
    payout.holdReason = reason;
    payout.addHistory('HELD', req.user._id, reason);
    await payout.save();

    res.json({
      success: true,
      message: 'Payout put on hold',
      data: payout
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to hold payout',
      error: error.message
    });
  }
};

// @desc    Release payout from hold
// @route   PUT /api/admin/payouts/:id/release
exports.releasePayout = async (req, res) => {
  try {
    const Payout = require('../models/Payout');
    const { notes } = req.body;

    const payout = await Payout.findById(req.params.id);

    if (!payout) {
      return res.status(404).json({
        success: false,
        message: 'Payout not found'
      });
    }

    if (payout.status !== 'ON_HOLD') {
      return res.status(400).json({
        success: false,
        message: 'Payout is not on hold'
      });
    }

    const newStatus = payout.checkEligibility() ? 'ELIGIBLE' : 'PENDING';

    payout.status = newStatus;
    payout.releasedBy = req.user._id;
    payout.releasedAt = new Date();
    payout.addHistory('RELEASED', req.user._id, notes || 'Released from hold');
    await payout.save();

    res.json({
      success: true,
      message: `Payout released, status: ${newStatus}`,
      data: payout
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to release payout',
      error: error.message
    });
  }
};

// @desc    Mark candidate as left early (forfeit payout)
// @route   POST /api/admin/payouts/:id/forfeit
exports.forfeitPayout = async (req, res) => {
  try {
    const commissionService = require('../services/commissionService');
    const Payout = require('../models/Payout');
    const { leftDate } = req.body;

    if (!leftDate) {
      return res.status(400).json({
        success: false,
        message: 'Left date is required'
      });
    }

    const payout = await Payout.findById(req.params.id);
    if (!payout) {
      return res.status(404).json({
        success: false,
        message: 'Payout not found'
      });
    }

    if (payout.status === 'PAID') {
      return res.status(400).json({
        success: false,
        message: 'Cannot forfeit already paid payout'
      });
    }

    const result = await commissionService.handleCandidateLeftEarly(
      payout.candidate,
      leftDate,
      req.user._id
    );

    res.json({
      success: true,
      message: 'Payout forfeited due to candidate early exit',
      data: result
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ADMIN: Create interview slots
// POST /api/admin/jobs/:jobId/interview-slots
exports.adminCreateJobInterviewSlots = async (req, res) => {
  try {
    const { slots, roundType } = req.body;
    const Job = require('../models/Job');
    const InterviewSlot = require('../models/InterviewSlot');

    if (!slots || !Array.isArray(slots) || slots.length === 0) {
      return res.status(400).json({ success: false, message: 'Please provide at least one interview slot' });
    }

    const job = await Job.findById(req.params.jobId);
    if (!job) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    if (job.pipelineTemplate && job.pipelineTemplate.length > 0) {
      if (!roundType) {
        return res.status(400).json({ success: false, message: 'Please specify the roundType for these interview slots.' });
      }
      const validRoundTypes = job.pipelineTemplate.map(r => r.roundType);
      if (!validRoundTypes.includes(roundType)) {
        return res.status(400).json({ success: false, message: `Invalid roundType: ${roundType}. Allowed: ${validRoundTypes.join(', ')}` });
      }
    }

    const invalidSlots = [];
    const validSlots = [];

    slots.forEach((slot, index) => {
      const errors = [];
      if (!slot.date) errors.push('Date is required');
      if (!slot.startTime) errors.push('Start time is required');
      if (!slot.endTime) errors.push('End time is required');
      if (!slot.maxCandidates || slot.maxCandidates < 1) errors.push('Max candidates must be at least 1');
      if (!slot.interviewMode) errors.push('Interview mode is required');

      if (errors.length > 0) {
        invalidSlots.push({ index, errors });
      } else {
        validSlots.push(slot);
      }
    });

    if (invalidSlots.length > 0) {
      return res.status(400).json({ success: false, message: 'Some slots are invalid', invalidSlots });
    }

    const addMinutesTo12h = (timeStr, minutes) => {
      let [time, modifier] = (timeStr || '10:00 AM').split(' ');
      let [hours, mins] = (time || '10:00').split(':').map(Number);
      if (modifier === 'PM' && hours < 12) hours += 12;
      if (modifier === 'AM' && hours === 12) hours = 0;

      const totalMins = (hours || 0) * 60 + (mins || 0) + minutes;
      let newHours = Math.floor(totalMins / 60) % 24;
      const newMins = totalMins % 60;
      const ampm = newHours >= 12 ? 'PM' : 'AM';
      newHours = newHours % 12 || 12;

      return `${newHours.toString().padStart(2, '0')}:${newMins.toString().padStart(2, '0')} ${ampm}`;
    };

    const explodedSlots = [];
    const Candidate = require('../models/Candidate');

    const taggedIds = validSlots.map(s => s.taggedCandidateId).filter(Boolean).map(id => id.toString());
    const duplicateId = taggedIds.find((id, idx) => taggedIds.indexOf(id) !== idx);
    if (duplicateId) {
      return res.status(400).json({
        success: false,
        message: 'You cannot tag the same candidate to multiple interview slots at the same time.'
      });
    }

    for (const slot of validSlots) {
      const avg = parseInt(slot.averageTime) || 30;
      const count = slot.taggedCandidateId ? 1 : (parseInt(slot.maxCandidates) || 1);
      let currentStartTime = slot.startTime;

      let taggedCand = null;
      if (slot.taggedCandidateId) {
        taggedCand = await Candidate.findOne({
          _id: slot.taggedCandidateId,
          job: job._id
        });

        if (!taggedCand) {
          return res.status(404).json({
            success: false,
            message: 'Tagged candidate not found for this job'
          });
        }

        // 1. Consent validation
        if (
          taggedCand.status === 'CONSENT_PENDING' ||
          taggedCand.status === 'CONSENT_SENT' ||
          taggedCand.status === 'CONSENT_DENIED' ||
          taggedCand.status === 'DRAFT' ||
          taggedCand.whatsappConsent?.status === 'PENDING' ||
          taggedCand.whatsappConsent?.status === 'DENIED' ||
          taggedCand.consent?.consentStatus === 'PENDING_CONFIRMATION' ||
          taggedCand.consent?.consentStatus === 'DENIED'
        ) {
          return res.status(400).json({
            success: false,
            message: `Candidate ${taggedCand.firstName} ${taggedCand.lastName} is pending consent and cannot be tagged for an interview slot.`
          });
        }

        // 2. Shortlisted pipeline status validation
        const allowedCandidateStatuses = [
          'SHORTLISTED',
          'CLIENT_SCREEN_SELECT',
          'SLOTS_NOT_PUBLISHED',
          'SLOTS_PUBLISHED',
          'ROUND_SELECTED_NEXT',
          'ROUND_SELECTED_DIRECT_HR',
          'HR_ROUND_PENDING',
          'RESCHEDULE_REQUESTED',
          'ASSESSMENT_PASSED'
        ];
        if (!allowedCandidateStatuses.includes(taggedCand.status)) {
          return res.status(400).json({
            success: false,
            message: `Candidate ${taggedCand.firstName} ${taggedCand.lastName} is not shortlisted or eligible for interview scheduling (status: ${taggedCand.status}).`
          });
        }

        // Check if candidate is already tagged or assigned to an active slot for their current round
        if (['SLOT_ASSIGNED', 'SLOT_DETAILS_SHARED', 'INTERVIEW_CONFIRMED'].includes(taggedCand.status)) {
          const existingTaggedSlot = await InterviewSlot.findOne({
            job: job._id,
            status: { $ne: 'CANCELLED' },
            ...(roundType ? { roundType } : {}),
            $or: [
              { candidateId: taggedCand._id },
              { 'bookedCandidates.candidate': taggedCand._id },
              ...(taggedCand.assignedSlot ? [{ _id: taggedCand.assignedSlot }] : [])
            ]
          });

          if (existingTaggedSlot) {
            return res.status(400).json({
              success: false,
              message: `Candidate ${taggedCand.firstName} ${taggedCand.lastName} is already tagged to an active interview slot (${existingTaggedSlot.startTime} - ${existingTaggedSlot.endTime}).`
            });
          }
        }

        // Check if candidate is eligible for the chosen roundType
        if (roundType && taggedCand.rounds && taggedCand.rounds.length > 0) {
          const sType = roundType.trim().toLowerCase();
          const validHrNames = ['hr', 'hr round', 'hr_round', 'human resource', 'human resource round'];
          const isSlotHr = validHrNames.includes(sType);

          // Find candidate's current active round index
          let currentActiveIdx = -1;
          const ACTIVE_ROUND_STATES = [
            'SLOTS_NOT_PUBLISHED',
            'SLOTS_PUBLISHED',
            'SLOT_ASSIGNED',
            'RESCHEDULE_REQUESTED',
            'SLOT_DETAILS_SHARED',
            'INTERVIEW_CONDUCTED',
            'ROUND_ON_HOLD',
            'HR_ROUND_PENDING',
            'ASSESSMENT_PENDING',
            'ASSESSMENT_LINK_SENT',
            'ASSESSMENT_LINK_COMPLETE'
          ];
          for (let rIdx = 0; rIdx < taggedCand.rounds.length; rIdx++) {
            if (ACTIVE_ROUND_STATES.includes(taggedCand.rounds[rIdx].status)) {
              currentActiveIdx = rIdx;
              break;
            }
          }

          if (currentActiveIdx === -1) {
            for (let rIdx = 0; rIdx < taggedCand.rounds.length; rIdx++) {
              const r = taggedCand.rounds[rIdx];
              const isCleared = ['PASSED', 'ROUND_SELECTED_NEXT', 'ROUND_PASSED', 'ASSESSMENT_PASSED', 'CLEARED'].includes(r.status) ||
                ['SELECTED_NEXT_ROUND', 'PASSED', 'PASS'].includes(r.outcome?.decision);
              if (!isCleared) {
                currentActiveIdx = rIdx;
                break;
              }
            }
          }
          if (currentActiveIdx === -1) currentActiveIdx = 0;

          let targetRoundIdx = taggedCand.rounds.findIndex(r => {
            const rName = (r.roundType || '').trim().toLowerCase();
            return isSlotHr ? validHrNames.includes(rName) : rName === sType;
          });

          // Match by job pipelineTemplate order if exact name didn't match
          if (targetRoundIdx === -1 && job.pipelineTemplate && job.pipelineTemplate.length > 0) {
            const pRound = job.pipelineTemplate.find(pr => {
              const prName = (pr.roundType || '').trim().toLowerCase();
              return isSlotHr ? validHrNames.includes(prName) : prName === sType;
            });
            if (pRound && pRound.order != null) {
              targetRoundIdx = taggedCand.rounds.findIndex(r => r.order === pRound.order);
            }
          }

          // Match by partial inclusion
          if (targetRoundIdx === -1) {
            targetRoundIdx = taggedCand.rounds.findIndex(r => {
              const rName = (r.roundType || '').trim().toLowerCase();
              return rName.includes(sType) || sType.includes(rName);
            });
          }

          if (targetRoundIdx === -1) {
            return res.status(400).json({
              success: false,
              message: `Round "${roundType}" is not part of candidate ${taggedCand.firstName} ${taggedCand.lastName}'s interview pipeline.`
            });
          }

          if (targetRoundIdx < currentActiveIdx) {
            return res.status(400).json({
              success: false,
              message: `Candidate ${taggedCand.firstName} ${taggedCand.lastName} has already cleared round "${roundType}".`
            });
          }

          if (targetRoundIdx > currentActiveIdx) {
            return res.status(400).json({
              success: false,
              message: `Candidate ${taggedCand.firstName} ${taggedCand.lastName} has not reached round "${roundType}" yet.`
            });
          }

          const targetRound = taggedCand.rounds[targetRoundIdx];
          if (['PASSED', 'REJECTED', 'ROUND_REJECTED', 'ASSESSMENT_FAILED', 'CANDIDATE_DROP'].includes(targetRound.status)) {
            return res.status(400).json({
              success: false,
              message: `Candidate ${taggedCand.firstName} ${taggedCand.lastName} is not eligible for round "${roundType}" (round status: ${targetRound.status}).`
            });
          }

          if (['SLOT_ASSIGNED', 'SLOT_DETAILS_SHARED', 'INTERVIEW_CONFIRMED'].includes(targetRound.status)) {
            return res.status(400).json({
              success: false,
              message: `Candidate ${taggedCand.firstName} ${taggedCand.lastName} already has an active slot assigned for round "${roundType}".`
            });
          }
        }
      }

      for (let i = 0; i < count; i++) {
        const currentEndTime = slot.endTime && count === 1 ? slot.endTime : addMinutesTo12h(currentStartTime, avg);

        const slotObj = {
          job: job._id,
          company: job.company,
          date: new Date(slot.date),
          startTime: currentStartTime,
          endTime: currentEndTime,
          maxCandidates: 1,
          averageTime: avg,
          interviewMode: slot.interviewMode || 'Virtual',
          interviewDetails: slot.interviewDetails || '',
          interviewerName: slot.interviewerName || '',
          availableSpots: taggedCand ? 0 : 1,
          notes: slot.notes || null,
          status: taggedCand ? 'FULL' : 'ACTIVE',
          roundType: roundType || 'INTERVIEW',
          createdBy: req.user._id,
          isTagged: !!taggedCand,
          candidateId: taggedCand ? taggedCand._id : null,
          bookedCandidates: taggedCand ? [{
            candidate: taggedCand._id,
            partner: taggedCand.submittedBy,
            bookedAt: new Date(),
            bookingStatus: 'BOOKED'
          }] : [],
          activityLogs: [{
            action: 'CREATED',
            performedBy: req.user._id,
            performedByRole: req.user.role || 'admin',
            performedByName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || 'Admin',
            details: taggedCand
              ? `Slot created and allotted to candidate ${taggedCand.firstName} ${taggedCand.lastName}`
              : `Slot created for candidate pool (Capacity: 1)`,
            timestamp: new Date()
          }]
        };

        explodedSlots.push(slotObj);
        currentStartTime = currentEndTime;
      }
    }

    const createdSlots = await InterviewSlot.insertMany(explodedSlots);

    // Update tagged candidates
    for (const createdSlot of createdSlots) {
      if (createdSlot.isTagged && createdSlot.candidateId) {
        const cand = await Candidate.findById(createdSlot.candidateId);
        if (cand) {
          cand.assignedSlot = createdSlot._id;
          cand.status = 'SLOT_ASSIGNED';

          // Update active round
          for (let i = 0; i < (cand.rounds || []).length; i++) {
            const r = cand.rounds[i];
            if (['SLOTS_NOT_PUBLISHED', 'SLOTS_PUBLISHED', 'SHORTLISTED', 'RESCHEDULE_REQUESTED'].includes(r.status)) {
              r.status = 'SLOT_ASSIGNED';
              r.slots = [{
                date: createdSlot.date,
                startTime: createdSlot.startTime,
                endTime: createdSlot.endTime,
                timezone: createdSlot.timezone || 'Asia/Kolkata',
                mode: createdSlot.interviewMode === 'Face-to-Face' ? 'FACE_TO_FACE' : 'VIRTUAL',
                interviewerName: createdSlot.interviewerName || '',
                capacity: 1,
                bookedBy: cand.submittedBy,
                bookedAt: new Date(),
                isTagged: true,
                candidateId: cand._id,
                roundType: createdSlot.roundType || r.roundType,
                details: {
                  meetingLink: createdSlot.interviewMode === 'Virtual' ? (createdSlot.interviewDetails || '') : '',
                  address: createdSlot.interviewMode === 'Face-to-Face' ? (createdSlot.interviewDetails || '') : '',
                  pointOfContact: {
                    name: createdSlot.interviewerName || '',
                    phone: '',
                    email: ''
                  }
                }
              }];
              break;
            }
          }

          cand.statusHistory.push({
            status: 'SLOT_ASSIGNED',
            changedBy: req.user._id,
            changedAt: new Date(),
            changedByRole: 'ADMIN',
            notes: `Interview slot pre-allotted by admin on ${new Date(createdSlot.date).toDateString()} ${createdSlot.startTime} - ${createdSlot.endTime}. Awaiting talent partner confirmation.`,
            metadata: {
              slotId: createdSlot._id,
              slotDate: createdSlot.date,
              startTime: createdSlot.startTime,
              endTime: createdSlot.endTime,
            }
          });

          await cand.save();
        }
      }
    }

    res.status(201).json({ success: true, message: `Successfully created ${createdSlots.length} interview slot(s)`, data: createdSlots });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to create interview slots' });
  }
};

// ADMIN: Cancel interview slot
// DELETE /api/admin/jobs/:jobId/interview-slots/:slotId
exports.adminCancelJobInterviewSlot = async (req, res) => {
  try {
    const InterviewSlot = require('../models/InterviewSlot');
    const slot = await InterviewSlot.findById(req.params.slotId);
    if (!slot) {
      return res.status(404).json({ success: false, message: 'Interview slot not found' });
    }

    if (slot.job.toString() !== req.params.jobId) {
      return res.status(400).json({ success: false, message: 'Slot does not belong to this job' });
    }

    if (slot.assignedCandidates && slot.assignedCandidates.length > 0) {
      return res.status(400).json({ success: false, message: 'Cannot cancel slot with assigned candidates. Remove candidates first.' });
    }

    slot.status = 'CANCELLED';
    slot.activityLogs = slot.activityLogs || [];
    slot.activityLogs.push({
      action: 'CANCELLED',
      performedBy: req.user._id,
      performedByRole: req.user.role || 'admin',
      performedByName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || 'Admin',
      details: 'Interview slot cancelled by Admin',
      timestamp: new Date()
    });
    await slot.save();

    res.status(200).json({ success: true, message: 'Interview slot cancelled successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to cancel interview slot' });
  }
};

// ADMIN: Update interview slot (edit timing, mode, details, interviewer, capacity, notes, or tagged candidate)
// PUT /api/admin/jobs/:jobId/interview-slots/:slotId
exports.adminUpdateJobInterviewSlot = async (req, res) => {
  try {
    const { jobId, slotId } = req.params;
    const {
      date,
      startTime,
      endTime,
      interviewMode,
      interviewDetails,
      interviewerName,
      averageTime,
      maxCandidates,
      notes,
      roundType,
      taggedCandidateId
    } = req.body;

    const Job = require('../models/Job');
    const InterviewSlot = require('../models/InterviewSlot');
    const Candidate = require('../models/Candidate');

    const job = await Job.findById(jobId);
    if (!job) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    const slot = await InterviewSlot.findOne({ _id: slotId, job: jobId });
    if (!slot) {
      return res.status(404).json({ success: false, message: 'Interview slot not found' });
    }

    if (slot.status === 'CANCELLED') {
      return res.status(400).json({ success: false, message: 'Cannot edit a cancelled interview slot' });
    }

    const changes = [];
    const before = {};
    const after = {};

    // Validate and update date
    if (date) {
      const newD = new Date(date);
      newD.setHours(0, 0, 0, 0);
      const oldD = new Date(slot.date);
      oldD.setHours(0, 0, 0, 0);
      if (newD.getTime() !== oldD.getTime()) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (newD < today) {
          return res.status(400).json({ success: false, message: 'Slot date cannot be in the past' });
        }
        const oldStr = oldD.toISOString().split('T')[0];
        const newStr = newD.toISOString().split('T')[0];
        changes.push(`Date changed from ${oldStr} to ${newStr}`);
        before.date = oldStr;
        after.date = newStr;
        slot.date = newD;
      }
    }

    // Validate and update start/end time
    if (startTime && startTime !== slot.startTime) {
      changes.push(`Start time changed from ${slot.startTime} to ${startTime}`);
      before.startTime = slot.startTime;
      after.startTime = startTime;
      slot.startTime = startTime;
    }

    if (endTime && endTime !== slot.endTime) {
      changes.push(`End time changed from ${slot.endTime} to ${endTime}`);
      before.endTime = slot.endTime;
      after.endTime = endTime;
      slot.endTime = endTime;
    }

    // Validate and update interview mode
    if (interviewMode && interviewMode !== slot.interviewMode) {
      changes.push(`Interview mode changed from ${slot.interviewMode} to ${interviewMode}`);
      before.interviewMode = slot.interviewMode;
      after.interviewMode = interviewMode;
      slot.interviewMode = interviewMode;
    }

    // Validate and update details
    if (interviewDetails !== undefined && interviewDetails !== slot.interviewDetails) {
      changes.push(`Interview details updated`);
      before.interviewDetails = slot.interviewDetails;
      after.interviewDetails = interviewDetails;
      slot.interviewDetails = interviewDetails;
    }

    // Interviewer name
    if (interviewerName !== undefined && interviewerName !== slot.interviewerName) {
      changes.push(`Interviewer changed from "${slot.interviewerName || 'N/A'}" to "${interviewerName}"`);
      before.interviewerName = slot.interviewerName;
      after.interviewerName = interviewerName;
      slot.interviewerName = interviewerName;
    }

    // Average time
    if (averageTime && Number(averageTime) !== slot.averageTime) {
      changes.push(`Average time changed from ${slot.averageTime}m to ${averageTime}m`);
      before.averageTime = slot.averageTime;
      after.averageTime = Number(averageTime);
      slot.averageTime = Number(averageTime);
    }

    // Notes
    if (notes !== undefined && notes !== slot.notes) {
      changes.push(`Notes updated`);
      before.notes = slot.notes;
      after.notes = notes;
      slot.notes = notes;
    }

    // Round type
    if (roundType && roundType !== slot.roundType) {
      changes.push(`Round step changed from ${slot.roundType} to ${roundType}`);
      before.roundType = slot.roundType;
      after.roundType = roundType;
      slot.roundType = roundType;
    }

    // Candidate Tagging / Untagging / Switching
    const currentTaggedId = slot.candidateId?.toString() || (slot.isTagged ? slot.bookedCandidates?.[0]?.candidate?.toString() : null);
    const newTaggedId = taggedCandidateId ? taggedCandidateId.toString() : null;

    if (newTaggedId !== currentTaggedId) {
      // If there was an old tagged candidate, untag them
      if (currentTaggedId) {
        const oldCand = await Candidate.findById(currentTaggedId);
        if (oldCand && oldCand.assignedSlot?.toString() === slot._id.toString()) {
          oldCand.assignedSlot = null;
          oldCand.status = 'SHORTLISTED';
          for (let i = 0; i < (oldCand.rounds || []).length; i++) {
            const r = oldCand.rounds[i];
            if (['SLOT_ASSIGNED', 'SLOT_DETAILS_SHARED'].includes(r.status)) {
              r.status = 'SHORTLISTED';
              r.slots = [];
              break;
            }
          }
          oldCand.statusHistory.push({
            status: 'SHORTLISTED',
            changedBy: req.user._id,
            changedAt: new Date(),
            changedByRole: 'ADMIN',
            notes: `Slot allotment removed during slot edit by Admin`
          });
          await oldCand.save();
          changes.push(`Untagged candidate ${oldCand.firstName} ${oldCand.lastName}`);
          before.taggedCandidate = `${oldCand.firstName} ${oldCand.lastName}`;
        }
      }

      // If new candidate is to be tagged
      if (newTaggedId) {
        const newCand = await Candidate.findOne({ _id: newTaggedId, job: jobId });
        if (!newCand) {
          return res.status(404).json({ success: false, message: 'New candidate to tag was not found for this job' });
        }

        // Validate consent
        if (
          newCand.status === 'CONSENT_PENDING' ||
          newCand.status === 'CONSENT_SENT' ||
          newCand.status === 'CONSENT_DENIED' ||
          newCand.status === 'DRAFT' ||
          newCand.whatsappConsent?.status === 'PENDING' ||
          newCand.whatsappConsent?.status === 'DENIED' ||
          newCand.consent?.consentStatus === 'PENDING_CONFIRMATION' ||
          newCand.consent?.consentStatus === 'DENIED'
        ) {
          return res.status(400).json({
            success: false,
            message: `Candidate ${newCand.firstName} ${newCand.lastName} is pending consent and cannot be tagged.`
          });
        }

        // Validate shortlisted
        const allowedStatuses = [
          'SHORTLISTED',
          'CLIENT_SCREEN_SELECT',
          'SLOTS_NOT_PUBLISHED',
          'SLOTS_PUBLISHED',
          'ROUND_SELECTED_NEXT',
          'ROUND_SELECTED_DIRECT_HR',
          'HR_ROUND_PENDING',
          'RESCHEDULE_REQUESTED',
          'ASSESSMENT_PASSED'
        ];
        if (!allowedStatuses.includes(newCand.status)) {
          return res.status(400).json({
            success: false,
            message: `Candidate ${newCand.firstName} ${newCand.lastName} is not shortlisted or eligible for interview scheduling (status: ${newCand.status}).`
          });
        }

        // Check if candidate already has active assigned slot elsewhere in current round
        if (['SLOT_ASSIGNED', 'SLOT_DETAILS_SHARED', 'INTERVIEW_CONFIRMED'].includes(newCand.status)) {
          const existingTaggedSlot = await InterviewSlot.findOne({
            job: jobId,
            _id: { $ne: slot._id },
            status: { $ne: 'CANCELLED' },
            ...(slot.roundType ? { roundType: slot.roundType } : {}),
            $or: [
              { candidateId: newCand._id },
              { 'bookedCandidates.candidate': newCand._id },
              ...(newCand.assignedSlot ? [{ _id: newCand.assignedSlot }] : [])
            ]
          });
          if (existingTaggedSlot) {
            return res.status(400).json({
              success: false,
              message: `Candidate ${newCand.firstName} ${newCand.lastName} is already tagged to another active interview slot (${existingTaggedSlot.startTime} - ${existingTaggedSlot.endTime}).`
            });
          }
        }

        slot.isTagged = true;
        slot.candidateId = newCand._id;
        slot.maxCandidates = 1;
        slot.availableSpots = 0;
        slot.status = 'FULL';
        slot.bookedCandidates = [{
          candidate: newCand._id,
          partner: newCand.submittedBy,
          bookedAt: new Date(),
          bookingStatus: 'BOOKED'
        }];

        newCand.assignedSlot = slot._id;
        newCand.status = 'SLOT_ASSIGNED';
        for (let i = 0; i < (newCand.rounds || []).length; i++) {
          const r = newCand.rounds[i];
          if (['SLOTS_NOT_PUBLISHED', 'SLOTS_PUBLISHED', 'SHORTLISTED', 'RESCHEDULE_REQUESTED'].includes(r.status)) {
            r.status = 'SLOT_ASSIGNED';
            r.slots = [{
              date: slot.date,
              startTime: slot.startTime,
              endTime: slot.endTime,
              timezone: slot.timezone || 'Asia/Kolkata',
              mode: slot.interviewMode === 'Face-to-Face' ? 'FACE_TO_FACE' : 'VIRTUAL',
              interviewerName: slot.interviewerName || '',
              capacity: 1,
              bookedBy: newCand.submittedBy,
              bookedAt: new Date(),
              details: {
                meetingLink: slot.interviewMode === 'Virtual' ? (slot.interviewDetails || '') : '',
                address: slot.interviewMode === 'Face-to-Face' ? (slot.interviewDetails || '') : '',
                pointOfContact: {
                  name: slot.interviewerName || '',
                  phone: '',
                  email: ''
                }
              }
            }];
            break;
          }
        }
        newCand.statusHistory.push({
          status: 'SLOT_ASSIGNED',
          changedBy: req.user._id,
          changedAt: new Date(),
          changedByRole: 'ADMIN',
          notes: `Assigned to slot (${slot.startTime} - ${slot.endTime}) during slot edit by Admin`
        });
        await newCand.save();

        changes.push(`Allotted slot to candidate ${newCand.firstName} ${newCand.lastName}`);
        after.taggedCandidate = `${newCand.firstName} ${newCand.lastName}`;
      } else {
        // Just untagged, now open to pool
        slot.isTagged = false;
        slot.candidateId = null;
        slot.bookedCandidates = [];
        const newMax = maxCandidates ? Math.max(1, Number(maxCandidates)) : 1;
        slot.maxCandidates = newMax;
        slot.availableSpots = newMax;
        slot.status = 'ACTIVE';
        changes.push(`Slot opened to general candidate pool (Capacity: ${newMax})`);
        after.taggedCandidate = null;
      }
    } else if (slot.isTagged && slot.candidateId) {
      // Candidate stayed the same, but slot details (date/time/mode/details) might have changed
      const cand = await Candidate.findById(slot.candidateId);
      if (cand && (before.date || before.startTime || before.endTime || before.interviewMode || before.interviewDetails || before.interviewerName)) {
        for (let i = 0; i < (cand.rounds || []).length; i++) {
          const r = cand.rounds[i];
          if (r.slots && r.slots.length > 0) {
            r.slots[0].date = slot.date;
            r.slots[0].startTime = slot.startTime;
            r.slots[0].endTime = slot.endTime;
            r.slots[0].mode = slot.interviewMode === 'Face-to-Face' ? 'FACE_TO_FACE' : 'VIRTUAL';
            r.slots[0].interviewerName = slot.interviewerName || '';
            if (r.slots[0].details) {
              r.slots[0].details.meetingLink = slot.interviewMode === 'Virtual' ? (slot.interviewDetails || '') : '';
              r.slots[0].details.address = slot.interviewMode === 'Face-to-Face' ? (slot.interviewDetails || '') : '';
              if (r.slots[0].details.pointOfContact) {
                r.slots[0].details.pointOfContact.name = slot.interviewerName || '';
              }
            }
            break;
          }
        }
        if (cand.interviewConfig) {
          cand.interviewConfig.mode = slot.interviewMode;
          cand.interviewConfig.details = slot.interviewDetails || '';
          cand.interviewConfig.interviewer = slot.interviewerName || '';
        }
        cand.statusHistory.push({
          status: cand.status,
          changedBy: req.user._id,
          changedAt: new Date(),
          changedByRole: 'ADMIN',
          notes: `Slot details updated by Admin: ${changes.join(', ')}`
        });
        await cand.save();
      }
    } else if (!slot.isTagged && maxCandidates !== undefined) {
      // Normal untagged slot capacity update
      const newMax = Math.max(1, Number(maxCandidates));
      const activeBookings = (slot.bookedCandidates || []).filter(b => b.bookingStatus === 'BOOKED').length;
      if (newMax < activeBookings) {
        return res.status(400).json({
          success: false,
          message: `Cannot set capacity to ${newMax} when ${activeBookings} candidate(s) are already booked.`
        });
      }
      if (newMax !== slot.maxCandidates) {
        changes.push(`Capacity changed from ${slot.maxCandidates} to ${newMax}`);
        before.maxCandidates = slot.maxCandidates;
        after.maxCandidates = newMax;
        slot.maxCandidates = newMax;
        slot.availableSpots = newMax - activeBookings;
        if (slot.availableSpots === 0) {
          slot.status = 'FULL';
        } else if (slot.status === 'FULL') {
          slot.status = 'ACTIVE';
        }
      }
    }

    if (changes.length === 0) {
      return res.json({ success: true, message: 'No changes detected', data: slot });
    }

    // Append to activityLogs
    slot.activityLogs = slot.activityLogs || [];
    slot.activityLogs.push({
      action: 'UPDATED',
      performedBy: req.user._id,
      performedByRole: req.user.role || 'admin',
      performedByName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || 'Admin',
      details: changes.join('; '),
      changes: { before, after },
      timestamp: new Date()
    });

    await slot.save();

    res.json({
      success: true,
      message: 'Interview slot updated successfully',
      data: slot
    });
  } catch (error) {
    console.error('[ADMIN UPDATE SLOT] Error:', error);
    res.status(500).json({ success: false, message: 'Failed to update interview slot', error: error.message });
  }
};

// @desc    Run eligibility check
// @route   POST /api/admin/payouts/check-eligibility
exports.checkPayoutEligibility = async (req, res) => {
  try {
    const commissionService = require('../services/commissionService');
    const result = await commissionService.checkEligiblePayouts();

    res.json({
      success: true,
      message: `Processed ${result.processed} payouts`,
      data: result
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to check eligibility',
      error: error.message
    });
  }
};

// @desc    Get All Users
// @route   GET /api/admin/users
exports.getUsers = async (req, res) => {
  try {
    const { role, status, emailVerified, mobileVerified, verified, page = 1, limit = 20, search, leadValidity } = req.query;

    let roleQuery = undefined;
    if (role === 'talent_partner') {
      roleQuery = { $in: ['talent_partner', 'talent', 'staffing', 'staffing_partner'] };
    } else if (role === 'company') {
      roleQuery = { $in: ['company', 'employer', 'client'] };
    } else if (role === 'freelancer') {
      roleQuery = 'freelancer';
    } else if (role) {
      roleQuery = role;
    }

    // Self-heal legacy company sub-admins: set isCompanySubAdmin: true and restore ACTIVE status
    try {
      await User.updateMany(
        { role: { $in: ['company', 'employer', 'client'] }, createdBy: { $ne: null }, isCompanySubAdmin: { $ne: true } },
        { $set: { isCompanySubAdmin: true } }
      );
      await User.updateMany(
        { role: { $in: ['company', 'employer', 'client'] }, createdBy: { $ne: null }, status: 'ONBOARDING_UNDERPROGRESS' },
        { $set: { status: 'ACTIVE', isCompanySubAdmin: true } }
      );
    } catch (e) {
      /* ignore migration error */
    }

    const query = {};
    if (roleQuery) {
      query.role = roleQuery;
    }

    // Exclude sub-admins / team members from company leads & primary company accounts list
    if (role === 'company') {
      query.isCompanySubAdmin = { $ne: true };
      query.createdBy = null;
    } else if (role === 'talent_partner' || role === 'freelancer') {
      query.createdBy = null;
    } else if (!role) {
      query.isCompanySubAdmin = { $ne: true };
    }

    if (status === 'REGISTERED' || status === 'LEADS') {
      // In leads list, NEVER show platform sub-admins or company sub-admins
      query.isCompanySubAdmin = { $ne: true };
      query.createdBy = null;
      if (!role) {
        query.role = { $nin: ['admin', 'sub_admin', 'super_admin'] };
      }
    }

    // Fetch profile status maps for role
    let approvedUserIds = [];
    let underReviewUserIds = [];
    let rejectedUserIds = [];
    let suspendedUserIds = [];

    if (role === 'talent_partner') {
      const [approved, underReview, rejected, partnerSuspended, userDocApproved, userDocUnderReview, userDocRejected, userDocSuspended] = await Promise.all([
        StaffingPartner.find({ partnerType: { $ne: 'freelancer' }, verificationStatus: { $in: ['APPROVED', 'VERIFIED', 'approved', 'verified'] } }).select('user'),
        StaffingPartner.find({ partnerType: { $ne: 'freelancer' }, verificationStatus: { $in: ['UNDER_REVIEW', 'UNDER_VERIFICATION', 'under_review', 'under_verification'] } }).select('user'),
        StaffingPartner.find({ partnerType: { $ne: 'freelancer' }, verificationStatus: { $in: ['REJECTED', 'rejected'] } }).select('user'),
        StaffingPartner.find({
          partnerType: { $ne: 'freelancer' },
          $or: [
            { verificationStatus: { $in: ['SUSPENDED', 'suspended'] } },
            { status: { $in: ['SUSPENDED', 'suspended'] } },
            { isActive: false }
          ]
        }).select('user'),
        User.find({ role: roleQuery, status: { $in: ['VERIFIED', 'APPROVED'] } }).select('_id'),
        User.find({ role: roleQuery, status: { $in: ['UNDER_VERIFICATION', 'PROFILE_SUBMITTED', 'UNDER_REVIEW'] } }).select('_id'),
        User.find({ role: roleQuery, status: { $in: ['REJECTED', 'rejected'] } }).select('_id'),
        User.find({
          role: roleQuery,
          $or: [
            { status: { $in: ['SUSPENDED', 'suspended'] } },
            { suspendedAt: { $ne: null } },
            { isSuspended: true }
          ]
        }).select('_id')
      ]);

      suspendedUserIds = [...new Set([
        ...userDocSuspended.map(u => u._id.toString()),
        ...partnerSuspended.map(p => p.user?.toString())
      ])].filter(Boolean);

      rejectedUserIds = [...new Set([
        ...rejected.map(p => p.user?.toString()),
        ...userDocRejected.map(u => u._id.toString())
      ])].filter(Boolean).filter(id => !suspendedUserIds.includes(id));

      approvedUserIds = [...new Set([
        ...approved.map(p => p.user?.toString()),
        ...userDocApproved.map(u => u._id.toString())
      ])].filter(Boolean).filter(id => !suspendedUserIds.includes(id) && !rejectedUserIds.includes(id));

      underReviewUserIds = [...new Set([
        ...underReview.map(p => p.user?.toString()),
        ...userDocUnderReview.map(u => u._id.toString())
      ])].filter(Boolean).filter(id => !suspendedUserIds.includes(id) && !rejectedUserIds.includes(id) && !approvedUserIds.includes(id));

    } else if (role === 'freelancer') {
      const [approved, underReview, rejected, partnerSuspended, userDocApproved, userDocUnderReview, userDocRejected, userDocSuspended] = await Promise.all([
        StaffingPartner.find({ partnerType: 'freelancer', verificationStatus: { $in: ['APPROVED', 'VERIFIED', 'approved', 'verified'] } }).select('user'),
        StaffingPartner.find({ partnerType: 'freelancer', verificationStatus: { $in: ['UNDER_REVIEW', 'UNDER_VERIFICATION', 'under_review', 'under_verification'] } }).select('user'),
        StaffingPartner.find({ partnerType: 'freelancer', verificationStatus: { $in: ['REJECTED', 'rejected'] } }).select('user'),
        StaffingPartner.find({
          partnerType: 'freelancer',
          $or: [
            { verificationStatus: { $in: ['SUSPENDED', 'suspended'] } },
            { status: { $in: ['SUSPENDED', 'suspended'] } },
            { isActive: false }
          ]
        }).select('user'),
        User.find({ role: 'freelancer', status: { $in: ['VERIFIED', 'APPROVED'] } }).select('_id'),
        User.find({ role: 'freelancer', status: { $in: ['UNDER_VERIFICATION', 'PROFILE_SUBMITTED', 'UNDER_REVIEW'] } }).select('_id'),
        User.find({ role: 'freelancer', status: { $in: ['REJECTED', 'rejected'] } }).select('_id'),
        User.find({
          role: 'freelancer',
          $or: [
            { status: { $in: ['SUSPENDED', 'suspended'] } },
            { suspendedAt: { $ne: null } },
            { isSuspended: true }
          ]
        }).select('_id')
      ]);

      suspendedUserIds = [...new Set([
        ...userDocSuspended.map(u => u._id.toString()),
        ...partnerSuspended.map(p => p.user?.toString())
      ])].filter(Boolean);

      rejectedUserIds = [...new Set([
        ...rejected.map(p => p.user?.toString()),
        ...userDocRejected.map(u => u._id.toString())
      ])].filter(Boolean).filter(id => !suspendedUserIds.includes(id));

      approvedUserIds = [...new Set([
        ...approved.map(p => p.user?.toString()),
        ...userDocApproved.map(u => u._id.toString())
      ])].filter(Boolean).filter(id => !suspendedUserIds.includes(id) && !rejectedUserIds.includes(id));

      underReviewUserIds = [...new Set([
        ...underReview.map(p => p.user?.toString()),
        ...userDocUnderReview.map(u => u._id.toString())
      ])].filter(Boolean).filter(id => !suspendedUserIds.includes(id) && !rejectedUserIds.includes(id) && !approvedUserIds.includes(id));

    } else if (role === 'company') {
      const [approved, underReview, rejected, companySuspended, userDocApproved, userDocUnderReview, userDocRejected, userDocSuspended] = await Promise.all([
        Company.find({ verificationStatus: { $in: ['APPROVED', 'VERIFIED', 'approved', 'verified'] } }).select('user'),
        Company.find({ verificationStatus: { $in: ['UNDER_REVIEW', 'UNDER_VERIFICATION', 'under_review', 'under_verification'] } }).select('user'),
        Company.find({ verificationStatus: { $in: ['REJECTED', 'rejected'] } }).select('user'),
        Company.find({
          $or: [
            { verificationStatus: { $in: ['SUSPENDED', 'suspended'] } },
            { status: { $in: ['SUSPENDED', 'suspended'] } },
            { isActive: false }
          ]
        }).select('user'),
        User.find({ role: roleQuery, status: { $in: ['VERIFIED', 'APPROVED'] } }).select('_id'),
        User.find({ role: roleQuery, status: { $in: ['UNDER_VERIFICATION', 'PROFILE_SUBMITTED', 'UNDER_REVIEW'] } }).select('_id'),
        User.find({ role: roleQuery, status: { $in: ['REJECTED', 'rejected'] } }).select('_id'),
        User.find({
          role: roleQuery,
          $or: [
            { status: { $in: ['SUSPENDED', 'suspended'] } },
            { suspendedAt: { $ne: null } },
            { isSuspended: true }
          ]
        }).select('_id')
      ]);

      suspendedUserIds = [...new Set([
        ...userDocSuspended.map(u => u._id.toString()),
        ...companySuspended.map(c => c.user?.toString())
      ])].filter(Boolean);

      rejectedUserIds = [...new Set([
        ...rejected.map(c => c.user?.toString()),
        ...userDocRejected.map(u => u._id.toString())
      ])].filter(Boolean).filter(id => !suspendedUserIds.includes(id));

      approvedUserIds = [...new Set([
        ...approved.map(c => c.user?.toString()),
        ...userDocApproved.map(u => u._id.toString())
      ])].filter(Boolean).filter(id => !suspendedUserIds.includes(id) && !rejectedUserIds.includes(id));

      underReviewUserIds = [...new Set([
        ...underReview.map(c => c.user?.toString()),
        ...userDocUnderReview.map(u => u._id.toString())
      ])].filter(Boolean).filter(id => !suspendedUserIds.includes(id) && !rejectedUserIds.includes(id) && !approvedUserIds.includes(id));
    }

    const nonActiveUserIds = [
      ...approvedUserIds,
      ...underReviewUserIds,
      ...rejectedUserIds,
      ...suspendedUserIds
    ];

    const allowedUserStatuses = [
      'ONBOARDING_UNDERPROGRESS',
      'ACTIVE',
      'UNDER_VERIFICATION',
      'UNDER_REVIEW',
      'PROFILE_SUBMITTED',
      'VERIFIED',
      'APPROVED',
      'REJECTED',
      'SUSPENDED'
    ];

    if (verified === 'true') {
      query._id = { $in: approvedUserIds };
    } else if (status === 'UNDER_VERIFICATION' || status === 'UNDER_REVIEW') {
      query._id = { $in: underReviewUserIds };
    } else if (status === 'REJECTED') {
      query._id = { $in: rejectedUserIds };
    } else if (status === 'SUSPENDED') {
      query._id = { $in: suspendedUserIds };
    } else if (status === 'ACTIVE') {
      query._id = { $nin: nonActiveUserIds };
      query.status = { $in: ['ONBOARDING_UNDERPROGRESS', 'ACTIVE'] };
      if (emailVerified !== undefined) query.emailVerified = emailVerified === 'true';
      if (mobileVerified !== undefined) query.mobileVerified = mobileVerified === 'true';
    } else if (status) {
      if (Array.isArray(status)) {
        query.status = { $in: status };
      } else if (typeof status === 'string' && status.includes(',')) {
        query.status = { $in: status.split(',').map(s => s.trim()) };
      } else if (status === 'REGISTERED' || status === 'LEADS') {
        query.status = { $in: ['REGISTERED', 'TEMP_PASS_SENT', 'PASS_CHANGED', 'ONBOARDING_UNDERPROGRESS'] };
      } else {
        query.status = status;
      }
      if (emailVerified !== undefined) query.emailVerified = emailVerified === 'true';
      if (mobileVerified !== undefined) query.mobileVerified = mobileVerified === 'true';
    } else {
      // Default view of talent partners, freelancers or companies user list (AdminUsersList)
      // Exclude leads that have not reached ONBOARDING_UNDERPROGRESS yet
      if (role === 'talent_partner' || role === 'company' || role === 'freelancer') {
        query.status = { $in: allowedUserStatuses };
      }
      if (emailVerified !== undefined) query.emailVerified = emailVerified === 'true';
      if (mobileVerified !== undefined) query.mobileVerified = mobileVerified === 'true';
    }

    // Self-heal legacy leads: remove default 'VALID' for any leads where admin never explicitly set leadValidity
    try {
      await User.updateMany(
        { leadValidity: 'VALID', $or: [{ leadValidityUpdatedAt: { $exists: false } }, { leadValidityUpdatedAt: null }] },
        { $set: { leadValidity: null } }
      );
    } catch (e) {
      /* ignore migration error */
    }

    if (leadValidity === 'VALID') {
      query.leadValidity = 'VALID';
    } else if (leadValidity === 'INVALID') {
      query.leadValidity = 'INVALID';
    } else if (leadValidity === 'NOT_SELECTED' || leadValidity === 'PENDING' || leadValidity === 'UNREVIEWED') {
      query.$or = [
        { leadValidity: null },
        { leadValidity: { $exists: false } },
        { leadValidity: '' }
      ];
    }

    if (search) {
      const searchRegex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      let matchedUserIdsFromProfiles = [];

      if (!role || role === 'company') {
        const matchingCompanies = await Company.find({ companyName: searchRegex }).select('user');
        matchingCompanies.forEach(c => {
          if (c.user) matchedUserIdsFromProfiles.push(c.user);
        });
      }

      if (!role || role === 'talent_partner') {
        const matchingPartners = await StaffingPartner.find({ partnerType: { $ne: 'freelancer' }, firmName: searchRegex }).select('user');
        matchingPartners.forEach(p => {
          if (p.user) matchedUserIdsFromProfiles.push(p.user);
        });
      }

      if (role === 'freelancer') {
        const matchingFreelancers = await StaffingPartner.find({ partnerType: 'freelancer', firmName: searchRegex }).select('user');
        matchingFreelancers.forEach(p => {
          if (p.user) matchedUserIdsFromProfiles.push(p.user);
        });
      }

      const searchConditions = [
        { email: searchRegex },
        { mobile: searchRegex },
        { firstName: searchRegex },
        { lastName: searchRegex }
      ];

      if (matchedUserIdsFromProfiles.length > 0) {
        searchConditions.push({ _id: { $in: matchedUserIdsFromProfiles } });
      }

      if (query._id) {
        query.$and = [
          { _id: query._id },
          { $or: searchConditions }
        ];
        delete query._id;
      } else {
        query.$or = searchConditions;
      }
    }

    let allowedUserIds = null;
    // Sub-admins can see all users

    const sanitizedPage = Math.max(1, Math.min(1000, parseInt(page)));
    const sanitizedLimit = Math.max(1, Math.min(100, parseInt(limit)));

    const users = await User.find(query)
      .select('-password')
      .sort({ createdAt: -1 })
      .skip((sanitizedPage - 1) * sanitizedLimit)
      .limit(sanitizedLimit);

    const userIds = users.map(u => u._id);
    let companyMap = {};
    let partnerMap = {};

    if (role === 'company') {
      const companies = await Company.find({ user: { $in: userIds } }).select('user companyName verificationStatus');
      companies.forEach(c => {
        if (c.user) companyMap[c.user.toString()] = c.companyName;
      });
    } else if (role === 'talent_partner' || role === 'freelancer') {
      const partners = await StaffingPartner.find({ user: { $in: userIds } }).select('user firmName verificationStatus');
      partners.forEach(p => {
        if (p.user) partnerMap[p.user.toString()] = p.firmName;
      });
    }

    let enrichedUsers = await Promise.all(users.map(async u => {
      const uObj = u.toObject();
      const uIdStr = u._id.toString();

      const isSuspended = suspendedUserIds.includes(uIdStr) ||
        String(u.status || '').toUpperCase() === 'SUSPENDED' ||
        !!u.suspendedAt ||
        u.isSuspended === true;

      const isApproved = approvedUserIds.includes(uIdStr) || String(u.status || '').toUpperCase() === 'VERIFIED' || String(u.status || '').toUpperCase() === 'APPROVED';
      const isUnderReview = underReviewUserIds.includes(uIdStr) || ['UNDER_VERIFICATION', 'PROFILE_SUBMITTED', 'UNDER_REVIEW'].includes(String(u.status || '').toUpperCase());
      const isRejected = rejectedUserIds.includes(uIdStr) || String(u.status || '').toUpperCase() === 'REJECTED';

      let vStatus = 'ONBOARDING_UNDERPROGRESS';
      let resolvedStatus = u.status;

      if (isSuspended) {
        vStatus = 'SUSPENDED';
        resolvedStatus = 'SUSPENDED';
      } else if (isApproved) {
        vStatus = 'APPROVED';
        resolvedStatus = 'APPROVED';
      } else if (isUnderReview) {
        vStatus = 'UNDER_REVIEW';
        resolvedStatus = 'PROFILE_SUBMITTED';
      } else if (isRejected) {
        vStatus = 'REJECTED';
        resolvedStatus = 'REJECTED';
      } else if (['REGISTERED', 'TEMP_PASS_SENT', 'PASS_CHANGED'].includes(String(u.status || '').toUpperCase())) {
        vStatus = String(u.status).toUpperCase();
        resolvedStatus = String(u.status).toUpperCase();
      } else {
        // Guard against mutating sub-admins (both platform sub_admin and company sub-admins)
        if (u.createdBy || u.isCompanySubAdmin || ['sub_admin', 'admin', 'super_admin'].includes(u.role)) {
          vStatus = u.status || 'ACTIVE';
          resolvedStatus = u.status || 'ACTIVE';
        } else {
          // Not approved, not submitted, not rejected, not suspended, not in lead status -> user is in onboarding
          vStatus = 'ONBOARDING_UNDERPROGRESS';
          resolvedStatus = 'ONBOARDING_UNDERPROGRESS';

          // Self-heal in MongoDB if user document had status === 'ACTIVE'
          if (String(u.status || '').toUpperCase() === 'ACTIVE') {
            await User.updateOne({ _id: u._id }, { $set: { status: 'ONBOARDING_UNDERPROGRESS' } });
          }
        }
      }

      let subStatus = null;
      if (vStatus === 'ONBOARDING_UNDERPROGRESS') {
        if (!u.emailVerified) {
          subStatus = 'PENDING_EMAIL';
        } else if (!u.mobileVerified) {
          subStatus = 'PENDING_MOBILE';
        } else {
          subStatus = 'ONBOARDING_UNDERPROGRESS';
        }
      }

      return {
        ...uObj,
        status: resolvedStatus,
        verificationStatus: vStatus,
        subStatus,
        leadValidity: (u.leadValidity && u.leadValidityUpdatedAt) ? u.leadValidity : (u.leadValidity === 'INVALID' ? 'INVALID' : null),
        tempPasswordSentAt: u.tempPasswordSentAt || null,
        ...(role === 'company' ? { companyName: companyMap[uIdStr] || null } : {}),
        ...((role === 'talent_partner' || role === 'freelancer') ? { firmName: partnerMap[uIdStr] || null } : {})
      };
    }));

    const total = await User.countDocuments(query);

    // Calculate stats
    let stats = null;
    if (role) {
      const isCompanyRole = role === 'company';
      const subAdminExclusion = isCompanyRole ? { createdBy: null, isCompanySubAdmin: { $ne: true } } : { createdBy: null };

      const activeStageQuery = {
        role: roleQuery,
        _id: { $nin: nonActiveUserIds },
        status: { $in: ['ONBOARDING_UNDERPROGRESS', 'ACTIVE'] },
        ...subAdminExclusion
      };

      const registeredQuery = {
        role: roleQuery,
        status: { $in: ['REGISTERED', 'TEMP_PASS_SENT', 'PASS_CHANGED', 'ONBOARDING_UNDERPROGRESS'] },
        ...subAdminExclusion
      };

      const [
        totalInUserList,
        activeTotalCount,
        emailPendingCount,
        mobilePendingCount,
        activeCompletedOtpCount,
        registeredTotalCount,
        registeredEmailPendingCount,
        registeredMobilePendingCount,
        registeredCompletedOtpCount
      ] = await Promise.all([
        User.countDocuments({ role: roleQuery, status: { $in: allowedUserStatuses }, ...subAdminExclusion }),
        User.countDocuments(activeStageQuery),
        User.countDocuments({ ...activeStageQuery, emailVerified: false }),
        User.countDocuments({ ...activeStageQuery, emailVerified: true, mobileVerified: false }),
        User.countDocuments({ ...activeStageQuery, emailVerified: true, mobileVerified: true }),
        User.countDocuments(registeredQuery),
        User.countDocuments({ ...registeredQuery, emailVerified: false }),
        User.countDocuments({ ...registeredQuery, emailVerified: true, mobileVerified: false }),
        User.countDocuments({ ...registeredQuery, emailVerified: true, mobileVerified: true })
      ]);

      stats = {
        total: totalInUserList,
        verified: approvedUserIds.length,
        underVerification: underReviewUserIds.length,
        rejected: rejectedUserIds.length,
        suspended: suspendedUserIds.length,
        active: activeTotalCount,
        emailPending: emailPendingCount,
        mobilePending: mobilePendingCount,
        activeCompleted: activeCompletedOtpCount,
        registered: registeredTotalCount,
        registeredEmailPending: registeredEmailPendingCount,
        registeredMobilePending: registeredMobilePendingCount,
        registeredCompletedOtp: registeredCompletedOtpCount
      };
    }

    res.json({
      success: true,
      data: {
        users: enrichedUsers,
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(total / sanitizedLimit),
          total
        },
        stats
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch users',
      error: error.message
    });
  }
};

// @desc    Suspend/Activate User
// @route   PUT /api/admin/users/:id/status
exports.updateUserStatus = async (req, res) => {
  try {
    const { status } = req.body;

    if (req.user.role === 'sub_admin') {
      const targetUser = await User.findById(req.params.id);
      if (!targetUser) {
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      if (targetUser.role !== 'talent_partner' && targetUser.role !== 'company' && targetUser.role !== 'employer') {
        return res.status(403).json({ success: false, message: 'Unauthorized. Sub-admins cannot modify this user type.' });
      }
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { status },
      { new: true }
    );


    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: status === 'SUSPENDED' ? 'USER_SUSPENDED' : 'USER_ACTIVATED',
      entityType: 'User',
      entityId: req.params.id,
      description: `User status changed to ${status}`,
      after: { status },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });


    res.json({
      success: true,
      message: 'User status updated',
      data: user
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Status update failed',
      error: error.message
    });
  }
};

// @desc    Update lead validity (VALID / INVALID / null to deselect)
// @route   PUT /api/admin/users/:id/lead-validity
exports.updateLeadValidity = async (req, res) => {
  try {
    const { leadValidity } = req.body;

    if (leadValidity !== null && leadValidity !== undefined && !['VALID', 'INVALID', 'NOT_SELECTED', ''].includes(leadValidity)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid lead validity. Must be VALID, INVALID, or null'
      });
    }

    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Lead user not found'
      });
    }

    const targetValidity = (leadValidity === 'VALID' || leadValidity === 'INVALID') ? leadValidity : null;
    user.leadValidity = targetValidity;
    user.leadValidityUpdatedAt = new Date();
    user.leadValidityUpdatedBy = req.user._id;
    await user.save();

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'LEAD_VALIDITY_UPDATED',
      entityType: 'User',
      entityId: user._id,
      description: targetValidity
        ? `Marked lead ${user.email} (${user.role}) as ${targetValidity === 'VALID' ? 'Valid Lead' : 'Invalid Lead'}`
        : `Cleared lead validity selection for ${user.email} (${user.role})`,
      after: { leadValidity: targetValidity },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.json({
      success: true,
      message: targetValidity
        ? `Lead marked as ${targetValidity === 'VALID' ? 'Valid Lead' : 'Invalid Lead'}`
        : 'Lead validity selection cleared',
      data: {
        _id: user._id,
        email: user.email,
        leadValidity: user.leadValidity,
        leadValidityUpdatedAt: user.leadValidityUpdatedAt
      }
    });
  } catch (error) {
    console.error('[ADMIN] Update lead validity error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to update lead validity'
    });
  }
};

// @desc    Generate and send temporary password email to user
// @route   POST /api/admin/users/:id/send-temp-password
exports.sendUserTempPassword = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Lead user not found'
      });
    }

    if (!user.email) {
      return res.status(400).json({
        success: false,
        message: 'User does not have a registered email address'
      });
    }

    // Generate secure temporary password
    const crypto = require('crypto');
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lower = 'abcdefghjkmnpqrstuvwxyz';
    const digits = '23456789';
    const special = '@#$!';
    const all = upper + lower + digits + special;
    const rand = (str) => str[crypto.randomInt(str.length)];
    const tempPassword = rand(upper) + rand(lower) + rand(digits) + rand(special) +
      Array.from({ length: 6 }, () => rand(all)).join('');

    // Assign plain password to user model and mark isPasswordChanged: false, and update status to TEMP_PASS_SENT
    user.password = tempPassword;
    user.isPasswordChanged = false;
    user.status = 'TEMP_PASS_SENT';
    user.tempPasswordSentAt = new Date();
    user.tempPasswordSentBy = req.user._id;

    // Explicitly ensure emailVerified is false for onboarding flow unless legitimately verified via token
    if (!user.emailVerifiedAt) {
      user.emailVerified = false;
    }
    if (!user.emailVerificationToken) {
      user.emailVerificationToken = crypto.randomBytes(32).toString('hex');
      user.emailVerificationExpires = Date.now() + 24 * 60 * 60 * 1000;
    }

    // Save user — pre('save') hook hashes user.password
    await user.save();

    // Determine display name
    const displayName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim() ||
      user.email.split('@')[0];

    // Send email using emailService.sendTempPassword
    await emailService.sendTempPassword(user.email, tempPassword, displayName);

    // Audit log
    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'TEMP_PASSWORD_SENT',
      entityType: 'User',
      entityId: user._id,
      description: `Sent temporary password email to ${user.email} (${user.role}) for onboarding completion, status changed to TEMP_PASS_SENT`,
      after: { email: user.email, status: user.status, tempPasswordSentAt: user.tempPasswordSentAt },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.json({
      success: true,
      message: `Temporary password email sent to ${user.email} successfully!`,
      data: {
        userId: user._id,
        email: user.email,
        status: user.status,
        tempPasswordSentAt: user.tempPasswordSentAt
      }
    });
  } catch (error) {
    console.error('[ADMIN] Send temp password error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to send temporary password email'
    });
  }
};

// @desc    Get Analytics
// @route   GET /api/admin/analytics
exports.getAnalytics = async (req, res) => {
  try {
    const { period = '30d' } = req.query;

    const endDate = new Date();
    let startDate = new Date();

    switch (period) {
      case '7d':
        startDate.setDate(startDate.getDate() - 7);
        break;
      case '30d':
        startDate.setDate(startDate.getDate() - 30);
        break;
      case '90d':
        startDate.setDate(startDate.getDate() - 90);
        break;
      default:
        startDate.setDate(startDate.getDate() - 30);
    }

    const registrationTrends = await User.aggregate([
      { $match: { createdAt: { $gte: startDate, $lte: endDate } } },
      {
        $group: {
          _id: {
            date: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            role: '$role'
          },
          count: { $sum: 1 }
        }
      },
      { $sort: { '_id.date': 1 } }
    ]);

    const placementTrends = await Candidate.aggregate([
      {
        $match: {
          status: 'JOINED',
          'joining.confirmedAt': { $gte: startDate, $lte: endDate }
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$joining.confirmedAt' } },
          count: { $sum: 1 }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    const topPartners = await StaffingPartner.find()
      .sort({ 'metrics.totalPlacements': -1 })
      .limit(10)
      .select('firstName lastName firmName metrics');

    const topCompanies = await Company.find()
      .sort({ 'metrics.totalHires': -1 })
      .limit(10)
      .select('companyName metrics');

    res.json({
      success: true,
      data: {
        registrationTrends,
        placementTrends,
        topPartners,
        topCompanies
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch analytics',
      error: error.message
    });
  }
};

// ==================== JOB APPROVAL WORKFLOW ====================
// @desc    Get pending jobs for approval (with full details)
// @route   GET /api/admin/jobs/pending
exports.getPendingJobs = async (req, res) => {
  try {
    const { page = 1, limit = 20, sortBy = 'createdAt', status } = req.query;

    // ✅ Allow filtering by multiple approval statuses
    const statusFilter = status
      ? [String(status).toUpperCase().trim().replace(/[\s-]+/g, '_')]
      : ['PENDING_APPROVAL', 'EDIT_REQUESTED'];

    const query = { status: { $in: statusFilter } };

    // Sub-admins can see all pending jobs

    const sanitizedPage = Math.max(1, Math.min(1000, parseInt(page)));
    const sanitizedLimit = Math.max(1, Math.min(100, parseInt(limit)));

    const jobs = await Job.find(query)
      .populate('company', 'companyName kyc.industry kyc.employeeCount city state')
      .populate('postedBy', 'email')
      .populate('approvedBy', 'email role')
      .populate('rejectedBy', 'email role')
      .populate('discontinuedBy', 'email role')
      .populate('assignedTo', 'email role')
      .sort({ createdAt: sortBy === 'oldest' ? 1 : -1 })
      .skip((sanitizedPage - 1) * sanitizedLimit)
      .limit(sanitizedLimit);

    const total = await Job.countDocuments(query);

    // ✅ Enrich jobs with age, staleness, approval/rejection history
    const jobsWithMeta = jobs.map(job => ({
      ...job.toObject(),
      _meta: {
        submittedAgeHours: Math.floor(
          (Date.now() - job.createdAt) / (1000 * 60 * 60)
        ),
        isStale: (Date.now() - job.createdAt) > (7 * 24 * 60 * 60 * 1000),
        status: job.status,
        rejectionReason: job.rejectionReason || null,
        rejectedAt: job.rejectedAt || null,
        rejectedBy: job.rejectedBy || null,
        approvedAt: job.approvedAt || null,
        approvedBy: job.approvedBy || null,
        assignedTo: job.assignedTo || null,
        discontinuedReason: job.discontinuedReason || null,
        discontinuedAt: job.discontinuedAt || null,
        editStats: job.getEditStats(),
        changeHistory: job.changeHistory
          ? job.changeHistory
            .slice(-5) // last 5 changes
            .sort((a, b) => b.changedAt - a.changedAt)
          : []
      }
    }));

    // ✅ Summary by status
    const matchStage = {};
    // Sub-admins stats can see all pending jobs

    const statusSummary = await Job.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 }
        }
      }
    ]);

    res.json({
      success: true,
      data: {
        jobs: jobsWithMeta,
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(total / sanitizedLimit),
          total
        },
        stats: {
          pending: jobsWithMeta.filter(
            j => j.status === 'PENDING_APPROVAL'
          ).length,
          editRequested: jobsWithMeta.filter(
            j => j.status === 'EDIT_REQUESTED'
          ).length,
          stale: jobsWithMeta.filter(j => j._meta.isStale).length,
          byStatus: statusSummary.reduce((acc, item) => {
            acc[item._id] = item.count;
            return acc;
          }, {})
        }
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch pending jobs',
      error: error.message
    });
  }
};

// @desc    Approve job
// @route   PUT /api/admin/jobs/:id/approve
exports.approveJob = async (req, res) => {
  try {
    const { notes } = req.body;

    const job = await Job.findById(req.params.id)
      .populate({
        path: 'company',
        select: 'companyName user',
        populate: { path: 'user', select: 'email firstName lastName' }
      });

    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    // Sub-admins can approve any job

    if (job.status !== 'PENDING_APPROVAL') {
      return res.status(400).json({
        success: false,
        message: `Cannot approve job with status: ${job.status}`,
        currentStatus: job.status
      });
    }

    // Set APPROVED first (creates audit trail entry), then immediately move to ACTIVE
    job.status = 'APPROVED';
    job.approvedBy = req.user._id;
    job.approvedAt = new Date();
    job.addToHistory('APPROVED', req.user._id, {}, notes || 'Job approved by admin');
    await job.save(); // persists APPROVED in statusHistory

    // Auto-transition APPROVED → ACTIVE
    job.status = 'ACTIVE';
    await job.save();

    // Emit Developer Webhook event
    try {
      const webhookService = require('../services/webhookService');
      webhookService.emitEvent(job.company?._id || job.company, 'job.published', {
        job_id: job.uniqueId,
        external_job_id: job.external_job_id || null,
        title: job.title,
        status: 'ACTIVE'
      }, { entity_type: 'JOB', entity_id: job._id });
    } catch (whErr) {
      console.error('[Job Approval Webhook Error]:', whErr.message);
    }

    const companyName = job.company?.companyName || 'Unknown Company';
    const companyUserObj = job.company?.user;
    const recipientUserId = companyUserObj?._id || companyUserObj;
    const recipientEmail = companyUserObj?.email;

    // Trigger asynchronous JD parsing for JobPosition structure
    parseJobPosition(job).catch(err => {
      console.error(`[JD-PARSER] Asynchronous parsing error on job approval: ${err.message}`);
    });

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'JOB_APPROVED',
      entityType: 'Job',
      entityId: job._id,
      description: `Job approved: ${job.title} (Company: ${companyName})`,
      notes,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    const notificationEngine = require('../services/notificationEngine');

    if (recipientUserId) {
      await notificationEngine.send({
        recipientId: recipientUserId,
        type: 'JOB_APPROVED',
        title: `Job approved: "${job.title}"`,
        message: `Great news! Your job posting "${job.title}" has been approved and is now visible to talent partners.${notes ? `\n\nAdmin note: ${notes}` : ''}`,
        data: {
          entityType: 'Job',
          entityId: job._id,
          actionUrl: `/company/jobs/${job._id}`,
          metadata: {
            jobTitle: job.title,
            approvedAt: job.approvedAt,
            adminNotes: notes
          }
        },
        channels: { inApp: true, email: true },
        priority: 'high'
      });

      if (recipientEmail) {
        await emailService.sendJobApproved(
          recipientEmail,
          companyName,
          job.title,
          job._id,
          notes
        );
      }
    }

    res.json({
      success: true,
      message: 'Job approved successfully',
      data: {
        jobId: job._id,
        title: job.title,
        status: 'ACTIVE',
        approvedAt: job.approvedAt,
        isVisibleToPartners: true
      }
    });
  } catch (error) {
    console.error('Approve job error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to approve job',
      error: error.message
    });
  }
};

// @desc    Reject job
// @route   PUT /api/admin/jobs/:id/reject
exports.rejectJob = async (req, res) => {
  try {
    const { reason } = req.body;

    if (!reason || reason.trim().length < 10) {
      return res.status(400).json({
        success: false,
        message: 'Please provide rejection reason (minimum 10 characters)'
      });
    }

    const job = await Job.findById(req.params.id)
      .populate({
        path: 'company',
        select: 'companyName user',
        populate: { path: 'user', select: 'email firstName lastName' }
      });

    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    // Sub-admins can reject any job

    if (job.status !== 'PENDING_APPROVAL') {
      return res.status(400).json({
        success: false,
        message: `Cannot reject job with status: ${job.status}`
      });
    }

    job.status = 'REJECTED';
    job.rejectionReason = reason.trim();
    job.rejectedAt = new Date();
    job.rejectedBy = req.user._id;
    job.addToHistory('REJECTED', req.user._id, {}, reason);
    await job.save();

    // Emit developer webhook: job.rejected
    try {
      const webhookService = require('../services/webhookService');
      const compId = job.company?._id || job.company;
      webhookService.emitEvent(compId, 'job.rejected', {
        job_id: job.uniqueId,
        external_job_id: job.external_job_id,
        title: job.title,
        status: 'REJECTED',
        rejection_reason: reason,
        rejected_at: job.rejectedAt
      }, { entity_type: 'JOB', entity_id: job._id });
    } catch (whErr) {
      console.error('[Admin rejectJob] Webhook emission error:', whErr.message);
    }

    const companyName = job.company?.companyName || 'Unknown Company';
    const companyUserObj = job.company?.user;
    const recipientUserId = companyUserObj?._id || companyUserObj;
    const recipientEmail = companyUserObj?.email;

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'JOB_REJECTED',
      entityType: 'Job',
      entityId: job._id,
      description: `Job rejected: ${job.title} (Company: ${companyName})`,
      notes: reason,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    const notificationEngine = require('../services/notificationEngine');

    if (recipientUserId) {
      await notificationEngine.send({
        recipientId: recipientUserId,
        type: 'JOB_REJECTED',
        title: `Job requires revision: "${job.title}"`,
        message: `Your job posting "${job.title}" needs some updates before approval.\n\nReason: ${reason}\n\nPlease edit and resubmit for review.`,
        data: {
          entityType: 'Job',
          entityId: job._id,
          actionUrl: `/company/jobs/${job._id}/edit`,
          metadata: {
            jobTitle: job.title,
            rejectionReason: reason,
            rejectedAt: job.rejectedAt
          }
        },
        channels: { inApp: true, email: true },
        priority: 'high'
      });

      if (recipientEmail) {
        await emailService.sendJobRejected(
          recipientEmail,
          companyName,
          job.title,
          reason,
          job._id
        );
      }
    }

    res.json({
      success: true,
      message: 'Job rejected. Company has been notified to revise and resubmit.',
      data: {
        jobId: job._id,
        title: job.title,
        status: 'REJECTED',
        rejectionReason: reason,
        rejectedAt: job.rejectedAt
      }
    });
  } catch (error) {
    console.error('Reject job error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to reject job',
      error: error.message
    });
  }
};

// ==================== EDIT REQUEST WORKFLOW ====================

// @desc    Get pending edit requests
// @route   GET /api/admin/edit-requests/pending
exports.getPendingEditRequests = async (req, res) => {
  try {
    const JobEditRequest = require('../models/JobEditRequest');
    const { page = 1, limit = 20, priority, status = 'PENDING', sortBy = 'priority' } = req.query;

    const query = {};
    if (status && status !== 'all') {
      query.status = status;
    }
    if (priority && priority !== 'all') {
      query.priority = priority;
    }

    const sanitizedPage = Math.max(1, Math.min(1000, parseInt(page)));
    const sanitizedLimit = Math.max(1, Math.min(100, parseInt(limit)));

    let sort = {};
    if (sortBy === 'priority') {
      sort = { createdAt: 1 };
    } else if (sortBy === 'oldest') {
      sort = { createdAt: 1 };
    } else {
      sort = { createdAt: -1 };
    }

    const editRequests = await JobEditRequest.find(query)
      .populate('job', 'title status category location')
      .populate('company', 'companyName')
      .populate('requestedBy', 'email')
      .sort(sort)
      .skip((sanitizedPage - 1) * sanitizedLimit)
      .limit(sanitizedLimit);

    const total = await JobEditRequest.countDocuments(query);

    let sortedRequests = editRequests.map(req => ({
      ...req.toObject(),
      ageHours: Math.floor((Date.now() - req.createdAt) / (1000 * 60 * 60)),
      isStale: req.isStale()
    }));

    if (sortBy === 'priority') {
      const priorityOrder = { URGENT: 1, HIGH: 2, MEDIUM: 3, LOW: 4 };
      sortedRequests.sort((a, b) => {
        const priorityDiff = priorityOrder[a.priority] - priorityOrder[b.priority];
        if (priorityDiff !== 0) return priorityDiff;
        return a.createdAt - b.createdAt;
      });
    }

    const priorityStats = await JobEditRequest.aggregate([
      { $match: { status: 'PENDING' } },
      { $group: { _id: '$priority', count: { $sum: 1 } } }
    ]);

    const statusStats = await JobEditRequest.aggregate([
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]);

    const byStatusMap = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
    statusStats.forEach(curr => {
      if (curr._id && byStatusMap.hasOwnProperty(curr._id)) {
        byStatusMap[curr._id] = curr.count;
      }
    });

    res.json({
      success: true,
      data: {
        editRequests: sortedRequests,
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(total / sanitizedLimit),
          total
        },
        stats: {
          total,
          stale: sortedRequests.filter(r => r.isStale).length,
          byPriority: priorityStats.reduce((acc, curr) => {
            acc[curr._id] = curr.count;
            return acc;
          }, {}),
          byStatus: byStatusMap
        }
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch edit requests',
      error: error.message
    });
  }
};

// @desc    Get single edit request details
// @route   GET /api/admin/edit-requests/:id
exports.getEditRequest = async (req, res) => {
  try {
    const JobEditRequest = require('../models/JobEditRequest');

    const editRequest = await JobEditRequest.findById(req.params.id)
      .populate('job')
      .populate('company', 'companyName kyc user')
      .populate('requestedBy', 'email')
      .populate('reviewedBy', 'email');

    if (!editRequest) {
      return res.status(404).json({
        success: false,
        message: 'Edit request not found'
      });
    }

    // Restrict sub-admins
    // Sub-admins can view details of any edit request

    const allEditRequests = await JobEditRequest.find({
      job: editRequest.job._id
    }).sort({ createdAt: -1 });

    res.json({
      success: true,
      data: {
        editRequest: {
          ...editRequest.toObject(),
          ageHours: Math.floor((Date.now() - editRequest.createdAt) / (1000 * 60 * 60)),
          isStale: editRequest.isStale()
        },
        jobEditHistory: allEditRequests,
        jobStats: editRequest.job.getEditStats()
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch edit request',
      error: error.message
    });
  }
};

// @desc    Approve edit request
// @route   PUT /api/admin/edit-requests/:id/approve
exports.approveEditRequest = async (req, res) => {
  try {
    const JobEditRequest = require('../models/JobEditRequest');
    const { notes } = req.body;

    const editRequest = await JobEditRequest.findById(req.params.id)
      .populate('job')
      .populate({
        path: 'company',
        select: 'companyName user',
        populate: { path: 'user', select: 'email firstName lastName' }
      });

    if (!editRequest) {
      return res.status(404).json({
        success: false,
        message: 'Edit request not found'
      });
    }

    // Restrict sub-admins
    // Sub-admins can approve any edit request

    if (editRequest.status !== 'PENDING') {
      return res.status(400).json({
        success: false,
        message: `Edit request is already ${editRequest.status.toLowerCase()}`,
        currentStatus: editRequest.status
      });
    }

    const job = editRequest.job;
    const changes = editRequest.requestedChanges;
    const appliedChanges = {};

    for (const [field, change] of Object.entries(changes)) {
      try {
        // ✅ Use Mongoose's built-in getter to safely fetch deeply nested/array old values
        const oldValue = job.get(field);
        const parsedOldValue = JSON.parse(JSON.stringify(oldValue ?? null));

        let newValue = change.new;
        const pathType = job.schema.path(field);
        if (pathType) {
          if (pathType.instance === 'Boolean') {
            if (newValue === '' || newValue === null || newValue === undefined) {
              newValue = false;
            } else if (typeof newValue === 'string') {
              newValue = newValue.toLowerCase() === 'true' || newValue === '1';
            } else {
              newValue = Boolean(newValue);
            }
          } else if (pathType.instance === 'Number' && (newValue === '' || newValue === null)) {
            newValue = null;
          }
        }

        // ✅ Prevent clearing required string fields such as category
        if (field === 'category') {
          const validNew = (typeof newValue === 'string' && newValue.trim()) ? newValue.trim() : null;
          const validOld = (typeof change.old === 'string' && change.old.trim()) ? change.old.trim() : null;
          const validJobCat = (typeof job.category === 'string' && job.category.trim()) ? job.category.trim() : null;

          newValue = validNew || validJobCat || validOld || 'Other';
        }

        job.set(field, newValue);

        appliedChanges[field] = {
          old: parsedOldValue,
          new: newValue
        };

        // ✅ Tell Mongoose directly that this specific path was modified (fixes Array staleness)
        job.markModified(field);

      } catch (err) {
        console.error(`Failed to apply change for field ${field}:`, err);
      }
    }

    // ✅ REMOVED: topLevelKeys loop (was causing double-mark issues)

    // If screeningQuestions were requested to change, update ScreeningQuestion model
    if (changes.screeningQuestions && Array.isArray(changes.screeningQuestions.new)) {
      try {
        const ScreeningQuestion = require('../models/ScreeningQuestion');
        await ScreeningQuestion.deleteMany({ job: job._id });
        if (changes.screeningQuestions.new.length > 0) {
          await ScreeningQuestion.insertMany(
            changes.screeningQuestions.new.map((q, idx) => ({
              job: job._id,
              questionText: q.questionText?.trim() || '',
              answerType: q.answerType,
              idealAnswer: String(q.idealAnswer ?? ''),
              isRequired: q.isRequired !== false,
              createdBy: req.user._id,
              order: idx
            }))
          );
        }
      } catch (sqErr) {
        console.error('Failed to apply screeningQuestions on edit approval:', sqErr);
      }
    }

    job.applyEditChanges(appliedChanges);

    // ✅ Ensure required category field is never empty or missing on the job document
    if (!job.category || typeof job.category !== 'string' || !job.category.trim()) {
      job.category = (typeof editRequest.requestedChanges?.category?.new === 'string' && editRequest.requestedChanges.category.new.trim())
        ? editRequest.requestedChanges.category.new.trim()
        : (typeof editRequest.requestedChanges?.category?.old === 'string' && editRequest.requestedChanges.category.old.trim())
        ? editRequest.requestedChanges.category.old.trim()
        : 'Other';
      job.markModified('category');
    }

    job.status = 'ACTIVE';
    job.approvedEditCount += 1;
    job.addToHistory(
      'EDIT_APPROVED',
      req.user._id,
      appliedChanges,
      notes || 'Edit request approved'
    );
    await job.save();

    // ✅ Sync candidates if pipelineTemplate was updated on edit approval
    if (appliedChanges.pipelineTemplate && Array.isArray(appliedChanges.pipelineTemplate.new)) {
      try {
        const Candidate = require('../models/Candidate');
        const { getInitialRoundState } = require('../services/pipelineStateMachine');
        const normalized = appliedChanges.pipelineTemplate.new
          .filter(r => r && r.roundType && typeof r.roundType === 'string' && r.roundType.trim().length > 0)
          .map((r, i) => ({
            roundType: r.roundType.trim(),
            order: r.order ?? i + 1,
          }));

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
            await cand.save();
          }
        }
      } catch (ptSyncErr) {
        console.error('Failed to sync candidates on pipelineTemplate edit approval:', ptSyncErr);
      }
    }

    // ✅ Sync talent partner slot sizes (submissionLimit) if vacancies were updated (1 vacancy = 5 slots)
    if (appliedChanges.vacancies) {
      try {
        const { syncJobInterestSlots } = require('../services/slotService');
        const oldVac = Number(appliedChanges.vacancies.old) || 1;
        const newVac = Number(appliedChanges.vacancies.new) || job.vacancies;
        await syncJobInterestSlots(job._id, oldVac, newVac);
      } catch (slotErr) {
        console.error('Failed to sync partner slots on edit approval:', slotErr);
      }
    }

    // Trigger asynchronous JD parsing for JobPosition structure
    parseJobPosition(job).catch(err => {
      console.error(`[JD-PARSER] Asynchronous parsing error on edit approval: ${err.message}`);
    });

    editRequest.status = 'APPROVED';
    editRequest.reviewedBy = req.user._id;
    editRequest.reviewedAt = new Date();
    editRequest.adminResponse = notes;
    editRequest.appliedAt = new Date();
    editRequest.appliedChanges = appliedChanges;
    await editRequest.save();

    // Emit Developer Webhook events
    try {
      const webhookService = require('../services/webhookService');
      webhookService.emitEvent(job.company?._id || job.company, 'job.edit_approved', {
        job_id: job.uniqueId,
        external_job_id: job.external_job_id || null,
        edit_request_id: editRequest._id,
        applied_changes: appliedChanges,
        status: 'ACTIVE'
      }, { entity_type: 'JOB', entity_id: job._id });

      webhookService.emitEvent(job.company?._id || job.company, 'job.updated', {
        job_id: job.uniqueId,
        external_job_id: job.external_job_id || null,
        title: job.title,
        status: 'ACTIVE'
      }, { entity_type: 'JOB', entity_id: job._id });
    } catch (whErr) {
      console.error('[Admin approveEditRequest] Webhook emit error:', whErr.message);
    }

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'EDIT_REQUEST_APPROVED',
      entityType: 'JobEditRequest',
      entityId: editRequest._id,
      description: `Edit request approved for job: ${job.title}`,
      notes,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    const notificationEngine = require('../services/notificationEngine');

    const companyUserObj = editRequest.company?.user;
    // Guard: if populate failed (user deleted), companyUserObj is a raw ObjectId with no .email
    const isPopulated = companyUserObj && typeof companyUserObj === 'object' && companyUserObj.email;
    const recipientUserId = isPopulated ? companyUserObj._id : (companyUserObj || null);
    const recipientEmail  = isPopulated ? companyUserObj.email : null;

    if (!isPopulated) {
      console.warn(`[EMAIL] Company user not populated for edit request ${editRequest._id} — email notification skipped`);
    }

    if (recipientUserId) {
      await notificationEngine.send({
        recipientId: recipientUserId,
        type: 'JOB_EDIT_APPROVED',
        title: `Edit approved for "${job.title}"`,
        message: `Your requested changes to "${job.title}" have been approved and applied.${notes ? `\n\nAdmin note: ${notes}` : ''
          }`,
        data: {
          entityType: 'Job',
          entityId: job._id,
          actionUrl: `/company/jobs/${job._id}`,
          metadata: {
            jobTitle: job.title,
            appliedChanges: Object.keys(appliedChanges),
            changeCount: Object.keys(appliedChanges).length
          }
        },
        channels: { inApp: true, email: true },
        priority: 'high'
      });

      if (recipientEmail) {
        await emailService.sendEditRequestApproved(
          recipientEmail,
          editRequest.company.companyName,
          job.title,
          appliedChanges,
          notes,
          job._id
        );
      }
    }

    res.json({
      success: true,
      message: 'Edit request approved and changes applied successfully',
      data: {
        editRequestId: editRequest._id,
        jobId: job._id,
        appliedChanges,
        changeCount: Object.keys(appliedChanges).length,
        jobStats: job.getEditStats()
      }
    });

  } catch (error) {
    console.error('Approve edit request error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to approve edit request',
      error: error.message
    });
  }
};

// @desc    Reject edit request
// @route   PUT /api/admin/edit-requests/:id/reject
exports.rejectEditRequest = async (req, res) => {
  try {
    const JobEditRequest = require('../models/JobEditRequest');
    const { reason } = req.body;

    if (!reason || reason.trim().length < 10) {
      return res.status(400).json({
        success: false,
        message: 'Please provide detailed rejection reason (minimum 10 characters)'
      });
    }

    const editRequest = await JobEditRequest.findById(req.params.id)
      .populate('job')
      .populate({
        path: 'company',
        select: 'companyName user',
        populate: { path: 'user', select: 'email firstName lastName' }
      });

    if (!editRequest) {
      return res.status(404).json({
        success: false,
        message: 'Edit request not found'
      });
    }

    // Restrict sub-admins
    // Sub-admins can reject any edit request

    if (editRequest.status !== 'PENDING') {
      return res.status(400).json({
        success: false,
        message: `Edit request is already ${editRequest.status.toLowerCase()}`
      });
    }

    const job = editRequest.job;

    editRequest.status = 'REJECTED';
    editRequest.reviewedBy = req.user._id;
    editRequest.reviewedAt = new Date();
    editRequest.adminResponse = reason.trim();
    await editRequest.save();

    job.status = 'ACTIVE';
    job.rejectedEditCount += 1;
    job.addToHistory('EDIT_REJECTED', req.user._id, editRequest.requestedChanges, reason);
    await job.save();

    // Emit developer webhook: job.edit_rejected
    try {
      const webhookService = require('../services/webhookService');
      webhookService.emitEvent(job.company?._id || job.company, 'job.edit_rejected', {
        job_id: job.uniqueId,
        external_job_id: job.external_job_id || null,
        edit_request_id: editRequest._id,
        reason: reason.trim(),
        status: 'ACTIVE'
      }, { entity_type: 'JOB', entity_id: job._id });
    } catch (whErr) {
      console.error('[Admin rejectEditRequest] Webhook emit error:', whErr.message);
    }

    const jobStats = job.getEditStats();
    const shouldWarn = job.rejectedEditCount >= 3;
    const shouldDiscontinue = job.rejectedEditCount >= 5;

    const notificationEngine = require('../services/notificationEngine');

    let warningMessage = '';
    if (shouldDiscontinue) {
      warningMessage = '\n\n🚨 CRITICAL: This job has 5+ rejected edit requests. It may be discontinued. Please create a new job posting with finalized requirements.';
    } else if (shouldWarn) {
      warningMessage = '\n\n⚠️ Warning: This job has 3+ rejected edit requests. Further rejections may result in discontinuation.';
    }

    const companyUserObj = editRequest.company?.user;
    const recipientUserId = companyUserObj?._id || companyUserObj;
    const recipientEmail = companyUserObj?.email;

    if (recipientUserId) {
      await notificationEngine.send({
        recipientId: recipientUserId,
        type: 'JOB_EDIT_REJECTED',
        title: `Edit request rejected for "${job.title}"`,
        message: `Your edit request for "${job.title}" could not be approved.\n\nReason: ${reason}${warningMessage}`,
        data: {
          entityType: 'Job',
          entityId: job._id,
          actionUrl: `/company/jobs/${job._id}`,
          metadata: {
            jobTitle: job.title,
            rejectionReason: reason,
            rejectedEditCount: job.rejectedEditCount,
            warning: shouldWarn,
            critical: shouldDiscontinue,
            jobStats
          }
        },
        channels: { inApp: true, email: true },
        priority: shouldDiscontinue ? 'urgent' : (shouldWarn ? 'high' : 'medium')
      });

      if (recipientEmail) {
        await emailService.sendEditRequestRejected(
          recipientEmail,
          editRequest.company.companyName,
          job.title,
          reason,
          job.rejectedEditCount,
          shouldWarn,
          job._id
        );
      }
    }

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'EDIT_REQUEST_REJECTED',
      entityType: 'JobEditRequest',
      entityId: editRequest._id,
      description: `Edit request rejected for job: ${job.title} (Company: ${editRequest.company.companyName})`,
      notes: reason,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.json({
      success: true,
      message: 'Edit request rejected',
      data: {
        editRequestId: editRequest._id,
        jobId: job._id,
        rejectionReason: reason,
        jobStats,
        warning: shouldWarn ? {
          level: shouldDiscontinue ? 'CRITICAL' : 'WARNING',
          message: shouldDiscontinue
            ? '5+ rejected edits. Consider discontinuing this job.'
            : '3+ rejected edits. Monitor for excessive edit requests.',
          rejectedEditCount: job.rejectedEditCount
        } : null
      }
    });
  } catch (error) {
    console.error('Reject edit request error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to reject edit request',
      error: error.message
    });
  }
};

// @desc    Discontinue job
// @route   POST /api/admin/jobs/:id/discontinue
exports.discontinueJob = async (req, res) => {
  try {
    const { reason } = req.body;

    if (!reason || reason.trim().length < 20) {
      return res.status(400).json({
        success: false,
        message: 'Please provide detailed discontinuation reason (minimum 20 characters)'
      });
    }

    const job = await Job.findById(req.params.id)
      .populate({
        path: 'company',
        select: 'companyName user',
        populate: { path: 'user', select: 'email firstName lastName' }
      });

    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    // Sub-admins can discontinue any job

    if (job.status === 'DISCONTINUED') {
      return res.status(400).json({
        success: false,
        message: 'Job is already discontinued'
      });
    }

    job.status = 'DISCONTINUED';
    job.discontinuedReason = reason.trim();
    job.discontinuedBy = req.user._id;
    job.discontinuedAt = new Date();
    job.addToHistory('DISCONTINUED', req.user._id, {}, reason);
    await job.save();

    const companyName = job.company?.companyName || 'Unknown Company';
    const companyUserObj = job.company?.user;
    const recipientUserId = companyUserObj?._id || companyUserObj;
    const recipientEmail = companyUserObj?.email;

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'JOB_DISCONTINUED',
      entityType: 'Job',
      entityId: job._id,
      description: `Job discontinued: ${job.title} (Company: ${companyName})`,
      notes: reason,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    const JobEditRequest = require('../models/JobEditRequest');
    await JobEditRequest.updateMany(
      { job: job._id, status: 'PENDING' },
      { status: 'SUPERSEDED' }
    );

    const notificationEngine = require('../services/notificationEngine');

    if (recipientUserId) {
      await notificationEngine.send({
        recipientId: recipientUserId,
        type: 'JOB_DISCONTINUED',
        title: `Job discontinued: "${job.title}"`,
        message: `Your job posting "${job.title}" has been discontinued.\n\nReason: ${reason}\n\n📝 Next steps: Please create a new job posting with finalized and clear requirements.`,
        data: {
          entityType: 'Job',
          entityId: job._id,
          actionUrl: `/company/jobs/create`,
          metadata: {
            jobTitle: job.title,
            discontinuedReason: reason,
            discontinuedAt: job.discontinuedAt,
            editStats: job.getEditStats()
          }
        },
        channels: { inApp: true, email: true },
        priority: 'urgent'
      });

      if (recipientEmail) {
        await emailService.sendJobDiscontinued(
          recipientEmail,
          companyName,
          job.title,
          reason,
          job.getEditStats()
        );
      }
    }

    res.json({
      success: true,
      message: 'Job discontinued successfully. Company has been notified.',
      data: {
        jobId: job._id,
        title: job.title,
        status: 'DISCONTINUED',
        discontinuedReason: reason,
        discontinuedAt: job.discontinuedAt,
        pendingEditRequestsCancelled: await JobEditRequest.countDocuments({
          job: job._id,
          status: 'SUPERSEDED'
        })
      }
    });
  } catch (error) {
    console.error('Discontinue job error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to discontinue job',
      error: error.message
    });
  }
};

// @desc    Get job edit history
// @route   GET /api/admin/jobs/:id/edit-history
exports.getJobEditHistory = async (req, res) => {
  try {
    const JobEditRequest = require('../models/JobEditRequest');

    const job = await Job.findById(req.params.id)
      .populate('company', 'companyName')
      .populate('approvedBy', 'email')
      .populate('rejectedBy', 'email')
      .populate('discontinuedBy', 'email');

    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    const editRequests = await JobEditRequest.find({ job: job._id })
      .populate('requestedBy', 'email')
      .populate('reviewedBy', 'email')
      .sort({ createdAt: -1 });

    const changeHistory = job.changeHistory.sort((a, b) => b.changedAt - a.changedAt);

    res.json({
      success: true,
      data: {
        job: {
          id: job._id,
          title: job.title,
          status: job.status,
          createdAt: job.createdAt,
          approvedAt: job.approvedAt,
          discontinuedAt: job.discontinuedAt
        },
        stats: job.getEditStats(),
        editRequests,
        changeHistory,
        timeline: exports._buildTimeline(job, editRequests, changeHistory)
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch edit history',
      error: error.message
    });
  }
};

// Helper: Build combined timeline
exports._buildTimeline = (job, editRequests, changeHistory) => {
  const events = [];

  events.push({
    type: 'CREATED',
    timestamp: job.createdAt,
    description: 'Job created'
  });

  changeHistory.forEach(change => {
    events.push({
      type: change.changeType,
      timestamp: change.changedAt,
      description: change.notes || `Job ${change.changeType.toLowerCase()}`,
      changes: change.changes
    });
  });

  editRequests.forEach(req => {
    events.push({
      type: 'EDIT_REQUEST_CREATED',
      timestamp: req.createdAt,
      description: `Edit request created (${req.priority})`,
      editRequestId: req._id,
      status: req.status
    });

    if (req.reviewedAt) {
      events.push({
        type: `EDIT_REQUEST_${req.status}`,
        timestamp: req.reviewedAt,
        description: `Edit request ${req.status.toLowerCase()}`,
        editRequestId: req._id
      });
    }
  });

  return events.sort((a, b) => b.timestamp - a.timestamp);
};

// ==================== ADMIN REGISTRY ENDPOINTS ====================

// @desc    Get all jobs (admin full registry)
// @route   GET /api/admin/jobs
exports.getAllJobs = async (req, res) => {
  try {
    const {
      status,
      company,
      partner,
      page = 1,
      limit = 20,
      search
    } = req.query;

    const query = {};
    if (status) {
      query.status = String(status).toUpperCase().trim().replace(/[\s-]+/g, '_');
    }
    if (company) {
      if (typeof company === 'string' && company.includes(',')) {
        const ids = company.split(',').map(id => id.trim()).filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
        if (ids.length > 0) {
          query.company = { $in: ids };
        }
      } else if (Array.isArray(company)) {
        const ids = company.map(id => String(id).trim()).filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
        if (ids.length > 0) {
          query.company = { $in: ids };
        }
      } else if (mongoose.Types.ObjectId.isValid(company)) {
        query.company = new mongoose.Types.ObjectId(company);
      }
      console.log('getAllJobs company query:', query.company);
    }
    // When filtering by partner, find distinct job IDs from candidates submitted by that partner
    if (partner) {
      const Candidate = require('../models/Candidate');
      const partnerIds = (typeof partner === 'string' && partner.includes(','))
        ? partner.split(',').map(id => id.trim()).filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id))
        : (Array.isArray(partner)
          ? partner.map(id => String(id).trim()).filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id))
          : (mongoose.Types.ObjectId.isValid(partner) ? [new mongoose.Types.ObjectId(partner)] : []));
      if (partnerIds.length > 0) {
        const partnerJobIds = await Candidate.distinct('job', { submittedBy: { $in: partnerIds } });
        query._id = { $in: partnerJobIds };
      }
    }
    // Sub-admins can see all jobs
    if (search) {
      query.$or = [
        { title: new RegExp(search, 'i') },
        { category: new RegExp(search, 'i') },
        { uniqueId: new RegExp(search, 'i') },
        { 'location.city': new RegExp(search, 'i') },
        { 'location.state': new RegExp(search, 'i') }
      ];
    }

    const sanitizedPage = Math.max(1, Math.min(1000, parseInt(page)));
    const sanitizedLimit = Math.max(1, Math.min(100, parseInt(limit)));
    const skip = (sanitizedPage - 1) * sanitizedLimit;

    const [jobs, total] = await Promise.all([
      Job.find(query)
        .populate('company', 'companyName kyc.industry uniqueId')
        .populate('postedBy', 'email')
        .populate('assignedTo', 'email role')
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(sanitizedLimit),
      Job.countDocuments(query)
    ]);

    // Build scoped summary match (same filters except status/search for global tab counts)
    const summaryMatch = {};
    // Sub-admins stats can see all jobs
    if (query.company) summaryMatch.company = query.company;

    const [statusSummary, totalJobs] = await Promise.all([
      Job.aggregate([
        { $match: summaryMatch },
        { $group: { _id: '$status', count: { $sum: 1 } } }
      ]),
      Job.countDocuments(summaryMatch)
    ]);

    res.json({
      success: true,
      data: {
        jobs,
        summary: {
          ...statusSummary.reduce((acc, item) => {
            acc[item._id] = item.count;
            return acc;
          }, {}),
          TOTAL: totalJobs
        },
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(total / sanitizedLimit),
          total
        }
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch jobs',
      error: error.message
    });
  }
};

// @desc    Get single job full detail (admin)
// @route   GET /api/admin/jobs/:id/detail
exports.getJobDetail = async (req, res) => {
  try {
    const JobEditRequest = require('../models/JobEditRequest');

    const job = await Job.findById(req.params.id)
      .populate('company', 'companyName kyc billing uniqueId verificationStatus')
      .populate('postedBy', 'email mobile')
      .populate('approvedBy', 'email role')
      .populate('rejectedBy', 'email role')
      .populate('discontinuedBy', 'email role')
      .populate('changeHistory.changedBy', 'email role')
      .populate('assignedTo', 'email role')
      .populate('reportTracker.setBy', 'email role firstName lastName')
      .populate('reportTracker.createdBy', 'email role firstName lastName')
      .populate('reportTracker.updatedBy', 'email role firstName lastName')
      .populate('reportTracker.history.performedBy', 'email role firstName lastName');

    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    // Sub-admins can view details of any job

    const candidates = await Candidate.find({ job: job._id })
      .populate('submittedBy', 'firmName firstName lastName')
      .sort({ createdAt: -1 })
      .select('firstName lastName email phone status createdAt submittedBy screeningAnswers screeningScore');

    const editRequests = await JobEditRequest.find({ job: job._id })
      .populate('requestedBy', 'email')
      .populate('reviewedBy', 'email')
      .sort({ createdAt: -1 });

    // Strip change history if sub-admin lacks VIEW_JOB_EDIT_HISTORY permission
    const jobData = job.toObject();
    if (req.user.role === 'sub_admin' && !req.user.permissions?.includes('VIEW_JOB_EDIT_HISTORY')) {
      delete jobData.changeHistory;
    }

    const JobPosition = require('../models/JobPosition');
    const jobPosition = await JobPosition.findOne({ jobId: job._id });

    res.json({
      success: true,
      data: {
        job: jobData,
        jobPosition,
        candidates: {
          total: candidates.length,
          list: candidates
        },
        editRequests,
        stats: job.getEditStats()
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch job detail',
      error: error.message
    });
  }
};

// @desc    Download Job Position / JD as PDF (Admin)
// @route   GET /api/admin/jobs/:id/download-jd
exports.adminDownloadJobPositionPdf = async (req, res) => {
  try {
    const Job = require('../models/Job');
    const JobPosition = require('../models/JobPosition');
    const jobPositionPdfService = require('../services/jobPositionPdfService');

    const job = await Job.findById(req.params.id).populate('company');
    if (!job) {
      return res.status(404).json({ success: false, message: 'Job position not found' });
    }

    const jobPosition = await JobPosition.findOne({ jobId: job._id });
    const pdfBuffer = await jobPositionPdfService.generateJobPdf(job, jobPosition, { isAdmin: true });

    const safeTitle = (job.title || 'Job_Description').replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `JD_${job.uniqueId || safeTitle}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);

    res.end(pdfBuffer);
  } catch (error) {
    console.error('[ADMIN_DOWNLOAD_JD] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate Job Description PDF',
      error: error.message
    });
  }
};

// @desc    Set / update report tracker for a job (Admin)
// @route   PATCH /api/admin/jobs/:id/report-tracker
// @access  Admin / Sub-admin
exports.setJobReportTrackerByAdmin = async (req, res) => {
  try {
    const Job = require('../models/Job');
    const job = await Job.findById(req.params.id);
    if (!job) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    const { reportType, selectedFields, selectedFilters, templateId, templateName } = req.body;
    const actorName = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ') || req.user.email;
    const actorRole = req.user.role || 'admin';
    const now = new Date();

    const hadExistingTracker = Boolean(
      job.reportTracker &&
      Array.isArray(job.reportTracker.selectedFields) &&
      job.reportTracker.selectedFields.length > 0
    );

    const existingCreatedBy = job.reportTracker?.createdBy || req.user._id;
    const existingCreatedAt = job.reportTracker?.createdAt || job.reportTracker?.setAt || now;
    const existingCreatedByName = job.reportTracker?.createdByName || actorName;
    const existingCreatedByRole = job.reportTracker?.createdByRole || actorRole;
    const existingHistory = Array.isArray(job.reportTracker?.history) ? job.reportTracker.history : [];

    const isClearRequest = reportType === null || reportType === undefined || (Array.isArray(selectedFields) && selectedFields.length === 0);

    let action;
    let newFields = [];

    if (isClearRequest) {
      action = 'CLEARED';
      const historyEntry = {
        action: 'CLEARED',
        performedBy: req.user._id,
        performedByName: actorName,
        performedByRole: actorRole,
        selectedFieldsCount: 0,
        selectedFields: [],
        timestamp: now,
        details: `Report tracker cleared by Admin: ${actorName} (${actorRole})`
      };

      job.reportTracker = {
        reportType: null,
        selectedFields: [],
        selectedFilters: {},
        templateId: null,
        templateName: null,
        setAt: now,
        setBy: req.user._id,
        createdBy: existingCreatedBy,
        createdAt: existingCreatedAt,
        createdByName: existingCreatedByName,
        createdByRole: existingCreatedByRole,
        updatedBy: req.user._id,
        updatedAt: now,
        updatedByName: actorName,
        updatedByRole: actorRole,
        history: [...existingHistory, historyEntry]
      };
    } else {
      action = hadExistingTracker ? 'UPDATED' : 'CREATED';
      newFields = Array.isArray(selectedFields) ? selectedFields : [];

      const historyEntry = {
        action,
        performedBy: req.user._id,
        performedByName: actorName,
        performedByRole: actorRole,
        selectedFieldsCount: newFields.length,
        selectedFields: newFields,
        timestamp: now,
        details: `Report tracker ${action.toLowerCase()} with ${newFields.length} columns by Admin: ${actorName} (${actorRole})`
      };

      job.reportTracker = {
        reportType: reportType || 'JOB_WITH_CANDIDATES',
        selectedFields: newFields,
        selectedFilters: selectedFilters && typeof selectedFilters === 'object' ? selectedFilters : {},
        templateId: templateId || null,
        templateName: templateName || null,
        setAt: now,
        setBy: req.user._id,
        createdBy: hadExistingTracker ? existingCreatedBy : req.user._id,
        createdAt: hadExistingTracker ? existingCreatedAt : now,
        createdByName: hadExistingTracker ? existingCreatedByName : actorName,
        createdByRole: hadExistingTracker ? existingCreatedByRole : actorRole,
        updatedBy: req.user._id,
        updatedAt: now,
        updatedByName: actorName,
        updatedByRole: actorRole,
        history: [...existingHistory, historyEntry]
      };
    }

    job.markModified('reportTracker');
    await Job.findByIdAndUpdate(
      req.params.id,
      { $set: { reportTracker: job.reportTracker } },
      { new: false, runValidators: false }
    );

    // Centralized Audit Log
    try {
      const auditService = require('../services/auditService');
      await auditService.log({
        actor: req.user._id,
        actorRole: req.user.role,
        actorEmail: req.user.email,
        action: `REPORT_TRACKER_${action}`,
        entityType: 'Job',
        entityId: job._id,
        description: `Report tracker ${action.toLowerCase()} by admin for job "${job.title}" (${newFields.length} columns) by ${actorName}`,
        before: { selectedFields: job.reportTracker?.selectedFields || [] },
        after: { selectedFields: newFields },
        ipAddress: auditService.getIp(req),
        userAgent: auditService.getUserAgent(req)
      });
    } catch (auditErr) {
      console.error('[REPORT_TRACKER_AUDIT] Audit service error:', auditErr.message);
    }

    // Structured Console Log
    console.log(`[REPORT_TRACKER_AUDIT] Action: ${action} | Job: ${job._id} ("${job.title}") | By: Admin ${actorName} (${req.user.email}, ${actorRole}) | Fields: ${newFields.length} | At: ${now.toISOString()}`);

    res.json({
      success: true,
      message: 'Report tracker updated successfully',
      data: { reportTracker: job.reportTracker },
    });
  } catch (error) {
    console.error('[ADMIN] Set report tracker error:', error);
    res.status(500).json({ success: false, message: 'Failed to update report tracker', error: error.message });
  }
};

// Single source of truth for the "Active Candidates Interview" stat card.
// Assessment and interview stages only: excludes Client Screen Select (merely
// shortlisted), every offer/onboarding/placed state, and all rejections.
// Consumed in two places, which is the point of hoisting it here:
//   1. resolveAdminStatusQuery('ACTIVE_INTERVIEW_ASSESSMENT') -> table filter
//   2. getAllCandidates -> stats.activeInterviews (the number on the card)
// Editing this list moves the count and the filter together, so they cannot drift.
const ACTIVE_INTERVIEW_ASSESSMENT_STATUSES = [
  // Assessment stage
  'ASSESSMENT_PENDING',
  'ASSESSMENT_LINK_SENT',
  'ASSESSMENT_LINK_COMPLETE',
  'ASSESSMENT_PASSED',
  // Slot / scheduling stage
  'SLOTS_NOT_PUBLISHED',
  'SLOTS_PUBLISHED',
  'SLOT_ASSIGNED',
  'SLOT_DETAILS_SHARED',
  // Interview stage
  'INTERVIEW_SCHEDULED',
  'INTERVIEW_CONFIRMED',
  'ACTIVE_INTERVIEWS',
  'INTERVIEWED',
  'INTERVIEW_CONDUCTED',
  // Round outcomes that keep the candidate in process
  'ROUND_SELECTED_NEXT',
  'ROUND_SELECTED_DIRECT_HR',
  'ROUND_ON_HOLD',
  // HR round
  'HR_ROUND_PENDING',
  'HR_SELECTED',
  'HR_ON_HOLD'
];

const resolveAdminStatusQuery = (rawStatus) => {
  if (!rawStatus || rawStatus === 'all' || rawStatus === 'ALL') {
    return null;
  }
  const s = String(rawStatus).trim().toUpperCase();

  // 1. S1 Review (Awaiting internal S1 evaluation)
  if (
    s === 'S1_REVIEW' ||
    s === 'ADMIN_REVIEW' ||
    s === 'PENDING_REVIEW' ||
    s === 'PENDING_ADMIN_APPROVAL' ||
    s === 'ADMIN_PENDING' ||
    s === 'CONSENT_CONFIRMED' ||
    s === 'PRESCREEN_PENDING' ||
    (s.includes('S1') && s.includes('REVIEW'))
  ) {
    return [
      'S1_REVIEW',
      'ADMIN_REVIEW',
      'PENDING_REVIEW',
      'PENDING_ADMIN_APPROVAL',
      'ADMIN_PENDING',
      'CONSENT_CONFIRMED',
      'PRESCREEN_PENDING'
    ];
  }

  // 2. S1 Screen Select (Passed internal S1 screening)
  if (
    s === 'S1_SCREEN_SELECT' ||
    s === 'S1_SELECT' ||
    s === 'SCREEN_SELECT' ||
    s === 'SELECT_SCREEN' ||
    s === 'S1_SCREEN_SELECTED' ||
    s === 'ADMIN_APPROVED' ||
    s === 'S1_SELECT_SELECT' ||
    (s.includes('S1') && s.includes('SELECT')) ||
    (s.includes('SCREEN') && s.includes('SELECT') && !s.includes('CLIENT') && !s.includes('COMPANY'))
  ) {
    return [
      'S1_SCREEN_SELECT',
      'S1_SELECTED',
      'ADMIN_APPROVED',
      'SCREEN_SELECTED',
      'SCREEN_SELECT',
      'SELECT_SCREEN',
      'S1_SCREEN_SELECTED'
    ];
  }

  // 3. S1 Screen Reject
  if (
    s === 'S1_SCREEN_REJECT' ||
    s === 'S1_SCREEN_REJECTED' ||
    s === 'S1_REJECTED' ||
    s === 'ADMIN_REJECTED' ||
    s === 'ADMIN_SCREEN_REJECT' ||
    (s.includes('S1') && s.includes('REJECT'))
  ) {
    return [
      'S1_SCREEN_REJECT',
      'S1_SCREEN_REJECTED',
      'S1_REJECTED',
      'ADMIN_REJECTED',
      'ADMIN_SCREEN_REJECT'
    ];
  }

  // 4. Consent Pending
  if (s === 'CONSENT_PENDING' || s === 'CONSENT_SENT' || s.includes('CONSENT_PENDING')) {
    return ['CONSENT_PENDING', 'CONSENT_SENT'];
  }

  // 5. Consent Denied
  if (s === 'CONSENT_DENIED' || s.includes('CONSENT_DENIED')) {
    return ['CONSENT_DENIED'];
  }

  // 6. Sent to Client / Company Review
  if (
    s === 'SENT_TO_CLIENT' ||
    s === 'SENT_TO_COMPANY' ||
    s === 'SUBMITTED' ||
    s === 'SUBMITTED_TO_COMPANY' ||
    s === 'SUBMITTED_TO_CLIENT' ||
    s === 'COMPANY_REVIEW' ||
    s === 'CLIENT_REVIEW' ||
    s === 'UNDER_REVIEW' ||
    s === 'REVIEWING'
  ) {
    return [
      'SENT_TO_CLIENT',
      'SENT_TO_COMPANY',
      'SUBMITTED',
      'SUBMITTED_TO_COMPANY',
      'SUBMITTED_TO_CLIENT',
      'COMPANY_REVIEW',
      'CLIENT_REVIEW',
      'UNDER_REVIEW',
      'REVIEWING'
    ];
  }

  // 7. Client Screen Select / Shortlisted
  if (
    s === 'CLIENT_SCREEN_SELECT' ||
    s === 'COMPANY_SCREEN_SELECT' ||
    s === 'CLIENT_SHORTLISTED' ||
    s === 'COMPANY_SHORTLISTED' ||
    ((s.includes('CLIENT') || s.includes('COMPANY')) && s.includes('SELECT'))
  ) {
    return [
      'CLIENT_SCREEN_SELECT',
      'COMPANY_SCREEN_SELECT',
      'SHORTLISTED',
      'COMPANY_SHORTLISTED',
      'CLIENT_SHORTLISTED'
    ];
  }

  // 8. Client Screen Reject
  if (
    s === 'CLIENT_SCREEN_REJECT' ||
    s === 'COMPANY_SCREEN_REJECT' ||
    s === 'CLIENT_REJECTED' ||
    s === 'COMPANY_REJECTED' ||
    ((s.includes('CLIENT') || s.includes('COMPANY')) && s.includes('REJECT'))
  ) {
    return [
      'CLIENT_SCREEN_REJECT',
      'COMPANY_SCREEN_REJECT',
      'CLIENT_REJECTED',
      'COMPANY_REJECTED'
    ];
  }

  // 8b. Active Interview + Assessment (powers the "Active Candidates Interview"
  // stat card). Assessment and interview stages only: excludes Client Screen
  // Select, every offer/onboarding/placed state, and all rejections. Kept as its
  // own key so the narrower ACTIVE_INTERVIEWS option above keeps its meaning.
  if (s === 'ACTIVE_INTERVIEW_ASSESSMENT') {
    return [...ACTIVE_INTERVIEW_ASSESSMENT_STATUSES];
  }

  // 9. Active Interviews Group
  if (s === 'ACTIVE_INTERVIEWS' || s === 'INTERVIEW') {
    return [
      'INTERVIEW_SCHEDULED',
      'INTERVIEW_CONFIRMED',
      'ACTIVE_INTERVIEWS',
      'SLOT_ASSIGNED',
      'SLOT_DETAILS_SHARED',
      'INTERVIEWED',
      'INTERVIEW_CONDUCTED',
      'ROUND_ON_HOLD',
      'ROUND_SELECTED_NEXT',
      'ROUND_SELECTED_DIRECT_HR',
      'HR_ROUND_PENDING',
      'HR_SELECTED',
      'HR_ON_HOLD'
    ];
  }

  // 10. Active Pipelines / Placed (All stages past screening up to placed)
  if (s === 'ACTIVE_PIPELINE' || s === 'PIPELINE_ACTIVE') {
    return [
      'SHORTLISTED',
      'CLIENT_SCREEN_SELECT',
      'COMPANY_SCREEN_SELECT',
      'ASSESSMENT_PENDING',
      'ASSESSMENT_LINK_SENT',
      'ASSESSMENT_LINK_COMPLETE',
      'ASSESSMENT_PASSED',
      'SLOTS_NOT_PUBLISHED',
      'SLOTS_PUBLISHED',
      'SLOT_ASSIGNED',
      'SLOT_DETAILS_SHARED',
      'INTERVIEW_SCHEDULED',
      'INTERVIEW_CONFIRMED',
      'ACTIVE_INTERVIEWS',
      'INTERVIEWED',
      'INTERVIEW_CONDUCTED',
      'ROUND_SELECTED_NEXT',
      'ROUND_SELECTED_DIRECT_HR',
      'ROUND_ON_HOLD',
      'HR_ROUND_PENDING',
      'HR_SELECTED',
      'HR_ON_HOLD',
      'OFFERED',
      'OFFER_SENT',
      'OFFER_ACCEPTED',
      'ONBOARDING',
      'HIRED',
      'JOINED'
    ];
  }

  // 11. Shortlisted (broad)
  if (s === 'SHORTLISTED') {
    return [
      'SHORTLISTED',
      'CLIENT_SCREEN_SELECT',
      'COMPANY_SCREEN_SELECT',
      'SLOTS_NOT_PUBLISHED',
      'SLOTS_PUBLISHED',
      'ROUND_SELECTED_NEXT',
      'ROUND_SELECTED_DIRECT_HR',
      'ROUND_ON_HOLD'
    ];
  }

  // 12. Assessment stages
  if (s === 'ASSESSMENT_PENDING' || s === 'ASSESSMENT') {
    return ['ASSESSMENT_PENDING', 'ASSESSMENT_LINK_SENT', 'ASSESSMENT'];
  }
  if (s === 'ASSESSMENT_FAILED') {
    return ['ASSESSMENT_FAILED'];
  }
  if (s === 'ASSESSMENT_PASSED') {
    return ['ASSESSMENT_PASSED', 'ASSESSMENT_LINK_COMPLETE'];
  }

  // 13. Slots stages
  if (s === 'SLOTS_NOT_PUBLISHED' || s === 'SLOTS_PENDING') {
    return ['SLOTS_NOT_PUBLISHED', 'SLOTS_PENDING', 'RESCHEDULE_REQUESTED'];
  }
  if (s === 'SLOTS_PUBLISHED') {
    return ['SLOTS_PUBLISHED'];
  }
  if (s === 'SLOT_ASSIGNED' || s === 'SLOT_DETAILS_SHARED') {
    return ['SLOT_ASSIGNED', 'SLOT_DETAILS_SHARED'];
  }

  // 14. Interview specific statuses
  if (s === 'INTERVIEW_SCHEDULED') {
    return ['INTERVIEW_SCHEDULED'];
  }
  if (s === 'INTERVIEW_CONFIRMED') {
    return ['INTERVIEW_CONFIRMED'];
  }
  if (s === 'INTERVIEW_CONDUCTED' || s === 'INTERVIEWED') {
    return ['INTERVIEW_CONDUCTED', 'INTERVIEWED'];
  }
  if (s === 'RESCHEDULE_REQUESTED') {
    return ['RESCHEDULE_REQUESTED'];
  }
  if (s === 'ROUND_ON_HOLD') {
    return ['ROUND_ON_HOLD'];
  }
  if (s === 'ROUND_REJECTED') {
    return ['ROUND_REJECTED'];
  }
  if (s === 'ROUND_SELECTED_NEXT') {
    return ['ROUND_SELECTED_NEXT'];
  }
  if (s === 'ROUND_SELECTED_DIRECT_HR') {
    return ['ROUND_SELECTED_DIRECT_HR'];
  }

  // 15. HR round statuses
  if (s === 'HR_ROUND_PENDING') {
    return ['HR_ROUND_PENDING'];
  }
  if (s === 'HR_SELECTED') {
    return ['HR_SELECTED'];
  }
  if (s === 'HR_ON_HOLD') {
    return ['HR_ON_HOLD'];
  }
  if (s === 'HR_REJECTED') {
    return ['HR_REJECTED'];
  }

  // 16. Offer statuses
  if (s === 'OFFER_SENT' || s === 'OFFERED') {
    return ['OFFERED', 'OFFER_SENT'];
  }
  if (s === 'OFFER_ACCEPTED') {
    return ['OFFER_ACCEPTED'];
  }
  if (s === 'OFFER_REJECTED' || s === 'OFFER_DECLINED') {
    return ['OFFER_REJECTED', 'OFFER_DECLINED'];
  }

  // 17. Placed / Joined
  if (s === 'JOINED' || s === 'HIRED' || s === 'PLACED' || s === 'ONBOARDING') {
    return ['JOINED', 'HIRED', 'PLACED', 'ONBOARDING'];
  }

  // 18. Rejected (Broad)
  if (s === 'REJECTED') {
    return [
      'REJECTED',
      'CLIENT_REJECTED',
      'COMPANY_REJECTED',
      'S1_REJECTED',
      'S1_SCREEN_REJECT',
      'ADMIN_REJECTED',
      'ROUND_REJECTED',
      'HR_REJECTED',
      'OFFER_REJECTED',
      'OFFER_DECLINED'
    ];
  }

  // 19. Other Inactive
  if (s === 'CANDIDATE_DROP') {
    return ['CANDIDATE_DROP'];
  }
  if (s === 'WITHDRAWN') {
    return ['WITHDRAWN'];
  }
  if (s === 'NOT_JOINED') {
    return ['NOT_JOINED'];
  }
  if (s === 'CLIENT_PORTAL_DUPLICATE' || s === 'COMPANY_PORTAL_DUPLICATE') {
    return ['CLIENT_PORTAL_DUPLICATE', 'COMPANY_PORTAL_DUPLICATE'];
  }
  if (s === 'DRAFT') {
    return ['DRAFT'];
  }

  return [s];
};

const buildStatusRegexArray = (statuses) => {
  if (!Array.isArray(statuses) || statuses.length === 0) return [];
  return statuses.map(st => {
    const escaped = String(st).replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const pattern = escaped.replace(/_/g, '[\\s_-]*');
    return new RegExp(`^\\s*${pattern}\\s*$`, 'i');
  });
};

// @desc    Get all candidates (admin registry)
// @route   GET /api/admin/candidates
exports.getAllCandidates = async (req, res) => {
  try {
    const {
      status,
      job,
      jobId,
      company,
      partner,
      submittedBy,
      page = 1,
      limit = 20,
      search,
      score,
      scoreFilter,
      scoreMin,
      scoreMax,
      sortBy,
      sortOrder,
      sort: sortParam
    } = req.query;

    const andConditions = [];

    // 1. Status Filter
    const resolvedStatuses = resolveAdminStatusQuery(status);
    if (resolvedStatuses && resolvedStatuses.length > 0) {
      const statusRegexes = buildStatusRegexArray(resolvedStatuses);
      andConditions.push({ status: { $in: statusRegexes } });
    }

    // 2. Job Filter
    const effectiveJob = job || jobId;
    if (effectiveJob) {
      if (mongoose.Types.ObjectId.isValid(effectiveJob)) {
        andConditions.push({ job: new mongoose.Types.ObjectId(effectiveJob) });
      } else {
        andConditions.push({ job: effectiveJob });
      }
    }

    // 3. Company Filter
    if (company) {
      if (mongoose.Types.ObjectId.isValid(company)) {
        andConditions.push({ company: new mongoose.Types.ObjectId(company) });
      } else {
        andConditions.push({ company: company });
      }
    }

    // 4. Partner Filter
    const effectivePartner = partner || submittedBy;
    if (effectivePartner) {
      if (mongoose.Types.ObjectId.isValid(effectivePartner)) {
        andConditions.push({ submittedBy: new mongoose.Types.ObjectId(effectivePartner) });
      } else {
        andConditions.push({ submittedBy: effectivePartner });
      }
    }

    // 5. Score Filter
    const activeScore = String(score || scoreFilter || '').toLowerCase().trim();
    if (activeScore === 'strong') {
      andConditions.push({
        $or: [
          { 'resumeAnalysis.profileScore': { $gte: 80 } },
          { 'resumeAnalysis.score': { $gte: 80 } },
          { 'resumeAnalysis.overallScore': { $gte: 80 } },
          { score: { $gte: 80 } },
          { profileScore: { $gte: 80 } },
          { matchScore: { $gte: 80 } },
          { aiScore: { $gte: 80 } },
          { 'resumeAnalysis.matchLevel': /strong/i },
          { matchLevel: /strong/i }
        ]
      });
    } else if (activeScore === 'good') {
      andConditions.push({
        $or: [
          { 'resumeAnalysis.profileScore': { $gte: 60, $lt: 80 } },
          { 'resumeAnalysis.score': { $gte: 60, $lt: 80 } },
          { 'resumeAnalysis.overallScore': { $gte: 60, $lt: 80 } },
          { score: { $gte: 60, $lt: 80 } },
          { profileScore: { $gte: 60, $lt: 80 } },
          { matchScore: { $gte: 60, $lt: 80 } },
          { aiScore: { $gte: 60, $lt: 80 } },
          { 'resumeAnalysis.matchLevel': /good/i },
          { matchLevel: /good/i }
        ]
      });
    } else if (activeScore === 'partial') {
      andConditions.push({
        $or: [
          { 'resumeAnalysis.profileScore': { $gte: 40, $lt: 60 } },
          { 'resumeAnalysis.score': { $gte: 40, $lt: 60 } },
          { 'resumeAnalysis.overallScore': { $gte: 40, $lt: 60 } },
          { score: { $gte: 40, $lt: 60 } },
          { profileScore: { $gte: 40, $lt: 60 } },
          { matchScore: { $gte: 40, $lt: 60 } },
          { aiScore: { $gte: 40, $lt: 60 } },
          { 'resumeAnalysis.matchLevel': /partial/i },
          { matchLevel: /partial/i }
        ]
      });
    } else if (activeScore === 'weak') {
      andConditions.push({
        $or: [
          { 'resumeAnalysis.profileScore': { $gt: 0, $lt: 40 } },
          { 'resumeAnalysis.score': { $gt: 0, $lt: 40 } },
          { 'resumeAnalysis.overallScore': { $gt: 0, $lt: 40 } },
          { score: { $gt: 0, $lt: 40 } },
          { profileScore: { $gt: 0, $lt: 40 } },
          { matchScore: { $gt: 0, $lt: 40 } },
          { aiScore: { $gt: 0, $lt: 40 } },
          { 'resumeAnalysis.matchLevel': /weak/i },
          { matchLevel: /weak/i }
        ]
      });
    } else if (scoreMin !== undefined || scoreMax !== undefined) {
      const minVal = scoreMin !== undefined ? Number(scoreMin) : 0;
      const maxVal = scoreMax !== undefined ? Number(scoreMax) : 100;
      andConditions.push({
        $or: [
          { 'resumeAnalysis.profileScore': { $gte: minVal, $lte: maxVal } },
          { score: { $gte: minVal, $lte: maxVal } },
          { profileScore: { $gte: minVal, $lte: maxVal } },
          { matchScore: { $gte: minVal, $lte: maxVal } }
        ]
      });
    }

    // 6. Search across candidate details + Job title + Company name + Partner firm name
    if (search && search.trim()) {
      const sanitizedSearch = search.trim().replace(/[-[\]{}()*+?.,\\^$|#\\s]/g, '\\$&');
      const rx = new RegExp(sanitizedSearch, 'i');
      const words = search.trim().split(/\s+/).filter(Boolean).map(w => w.replace(/[-[\]{}()*+?.,\\^$|#\\s]/g, '\\$&'));

      const [matchedJobs, matchedCompanies, matchedPartners] = await Promise.all([
        Job.find({ $or: [{ title: rx }, { uniqueId: rx }] }).select('_id'),
        Company.find({ $or: [{ companyName: rx }, { uniqueId: rx }] }).select('_id'),
        StaffingPartner.find({ $or: [{ firmName: rx }, { firstName: rx }, { lastName: rx }, { uniqueId: rx }] }).select('_id')
      ]);

      const searchOr = [
        { firstName: rx },
        { lastName: rx },
        { email: rx },
        { mobile: rx },
        { uniqueId: rx }
      ];

      if (words.length > 1) {
        searchOr.push({
          $and: words.map(w => ({
            $or: [
              { firstName: new RegExp(w, 'i') },
              { lastName: new RegExp(w, 'i') }
            ]
          }))
        });
      }

      if (matchedJobs.length > 0) searchOr.push({ job: { $in: matchedJobs.map(j => j._id) } });
      if (matchedCompanies.length > 0) searchOr.push({ company: { $in: matchedCompanies.map(c => c._id) } });
      if (matchedPartners.length > 0) searchOr.push({ submittedBy: { $in: matchedPartners.map(p => p._id) } });

      andConditions.push({ $or: searchOr });
    }

    const finalQuery = andConditions.length > 0 ? { $and: andConditions } : {};

    const sanitizedPage = Math.max(1, Math.min(1000, parseInt(page)));
    const sanitizedLimit = Math.max(1, Math.min(100, parseInt(limit)));
    const skip = (sanitizedPage - 1) * sanitizedLimit;

    // 7. Sort Order
    let sortObj = { createdAt: -1 };
    if (sortBy === 'candidateName' || sortParam === 'name_asc') {
      sortObj = { firstName: sortOrder === 'desc' ? -1 : 1, lastName: sortOrder === 'desc' ? -1 : 1 };
    } else if (sortBy === 'score' || sortParam === 'score_desc') {
      sortObj = { 'resumeAnalysis.profileScore': -1, score: -1, profileScore: -1 };
    } else if (sortParam === 'oldest' || (sortBy === 'createdAt' && sortOrder === 'asc')) {
      sortObj = { createdAt: 1 };
    } else if (sortParam === 'newest' || (sortBy === 'createdAt' && sortOrder === 'desc')) {
      sortObj = { createdAt: -1 };
    }

    // 8. Execute candidate query
    const [candidates, totalFiltered, totalPlatformCandidates] = await Promise.all([
      Candidate.find(finalQuery)
        .populate('submittedBy', 'firmName firstName lastName uniqueId')
        .populate({
          path: 'job',
          select: 'title uniqueId company status',
          populate: { path: 'company', select: 'companyName uniqueId' }
        })
        .populate('company', 'companyName uniqueId')
        .sort(sortObj)
        .skip(skip)
        .limit(sanitizedLimit)
        .select('-statusHistory -notes -qualityCheck'),
      Candidate.countDocuments(finalQuery),
      Candidate.countDocuments({})
    ]);

    if (sortBy === 'jobTitle' || sortParam === 'job_asc' || sortParam === 'job_desc') {
      candidates.sort((a, b) => {
        const titleA = (a.job?.title || '').toLowerCase();
        const titleB = (b.job?.title || '').toLowerCase();
        return (sortOrder === 'desc' || sortParam === 'job_desc')
          ? titleB.localeCompare(titleA)
          : titleA.localeCompare(titleB);
      });
    }

    // 9. Scoped Registry Total (scoped by Job/Partner/Company if specified, but NOT by status/page/score/search)
    const registryScopeConditions = [];
    if (effectiveJob) {
      if (mongoose.Types.ObjectId.isValid(effectiveJob)) {
        registryScopeConditions.push({ job: new mongoose.Types.ObjectId(effectiveJob) });
      } else {
        registryScopeConditions.push({ job: effectiveJob });
      }
    }
    if (effectivePartner) {
      if (mongoose.Types.ObjectId.isValid(effectivePartner)) {
        registryScopeConditions.push({ submittedBy: new mongoose.Types.ObjectId(effectivePartner) });
      } else {
        registryScopeConditions.push({ submittedBy: effectivePartner });
      }
    }
    if (company) {
      if (mongoose.Types.ObjectId.isValid(company)) {
        registryScopeConditions.push({ company: new mongoose.Types.ObjectId(company) });
      } else {
        registryScopeConditions.push({ company: company });
      }
    }
    const registryScopeQuery = registryScopeConditions.length > 0 ? { $and: registryScopeConditions } : {};

    const [statusSummary, totalRegistryCandidates] = await Promise.all([
      Candidate.aggregate([
        { $match: registryScopeQuery },
        { $group: { _id: '$status', count: { $sum: 1 } } }
      ]),
      Candidate.countDocuments(registryScopeQuery)
    ]);

    const sMap = {};
    for (const item of statusSummary) {
      if (!item._id) continue;
      const norm = String(item._id).trim().toUpperCase().replace(/[\s-]+/g, '_');
      sMap[norm] = (sMap[norm] || 0) + item.count;
    }

    // Canonical Group Computations
    const pendingReviewCount = 
      (sMap.S1_REVIEW || 0) + 
      (sMap.ADMIN_REVIEW || 0) + 
      (sMap.PENDING_REVIEW || 0) + 
      (sMap.PENDING_ADMIN_APPROVAL || 0) + 
      (sMap.ADMIN_PENDING || 0) + 
      (sMap.CONSENT_CONFIRMED || 0) + 
      (sMap.PRESCREEN_PENDING || 0);

    const s1ScreenSelectCount =
      (sMap.S1_SCREEN_SELECT || 0) +
      (sMap.S1_SELECTED || 0) +
      (sMap.ADMIN_APPROVED || 0) +
      (sMap.SCREEN_SELECTED || 0) +
      (sMap.SCREEN_SELECT || 0) +
      (sMap.SELECT_SCREEN || 0) +
      (sMap.S1_SCREEN_SELECTED || 0) +
      (sMap.S1_SELECT_SELECT || 0);

    const sentToClientCount =
      (sMap.SENT_TO_CLIENT || 0) +
      (sMap.SENT_TO_COMPANY || 0) +
      (sMap.SUBMITTED || 0) +
      (sMap.SUBMITTED_TO_COMPANY || 0) +
      (sMap.SUBMITTED_TO_CLIENT || 0) +
      (sMap.COMPANY_REVIEW || 0) +
      (sMap.CLIENT_REVIEW || 0) +
      (sMap.UNDER_REVIEW || 0) +
      (sMap.REVIEWING || 0);

    const clientScreenSelectCount =
      (sMap.CLIENT_SCREEN_SELECT || 0) +
      (sMap.COMPANY_SCREEN_SELECT || 0) +
      (sMap.SHORTLISTED || 0) +
      (sMap.CLIENT_SHORTLISTED || 0) +
      (sMap.COMPANY_SHORTLISTED || 0);

    const activePipelinesCount =
      clientScreenSelectCount +
      (sMap.ASSESSMENT_PENDING || 0) +
      (sMap.ASSESSMENT_LINK_SENT || 0) +
      (sMap.ASSESSMENT_LINK_COMPLETE || 0) +
      (sMap.ASSESSMENT_PASSED || 0) +
      (sMap.SLOTS_NOT_PUBLISHED || 0) +
      (sMap.SLOTS_PUBLISHED || 0) +
      (sMap.SLOT_ASSIGNED || 0) +
      (sMap.SLOT_DETAILS_SHARED || 0) +
      (sMap.INTERVIEW_SCHEDULED || 0) +
      (sMap.INTERVIEW_CONFIRMED || 0) +
      (sMap.ACTIVE_INTERVIEWS || 0) +
      (sMap.INTERVIEWED || 0) +
      (sMap.INTERVIEW_CONDUCTED || 0) +
      (sMap.ROUND_SELECTED_NEXT || 0) +
      (sMap.ROUND_SELECTED_DIRECT_HR || 0) +
      (sMap.ROUND_ON_HOLD || 0) +
      (sMap.HR_ROUND_PENDING || 0) +
      (sMap.HR_SELECTED || 0) +
      (sMap.HR_ON_HOLD || 0) +
      (sMap.OFFERED || 0) +
      (sMap.OFFER_SENT || 0) +
      (sMap.OFFER_ACCEPTED || 0) +
      (sMap.ONBOARDING || 0) +
      (sMap.HIRED || 0) +
      (sMap.JOINED || 0);

    // Powers the "Active Candidates Interview" card. Derived from the same list
    // the ACTIVE_INTERVIEW_ASSESSMENT filter uses, so the number on the card and
    // the rows it filters to are always the same set.
    const activeInterviewsCount = ACTIVE_INTERVIEW_ASSESSMENT_STATUSES.reduce(
      (sum, key) => sum + (sMap[key] || 0),
      0
    );

    const consentPendingCount = 
      (sMap.CONSENT_PENDING || 0) + 
      (sMap.CONSENT_SENT || 0);

    const combinedRejectedCount = 
      (sMap.REJECTED || 0) + 
      (sMap.CLIENT_REJECTED || 0) + 
      (sMap.COMPANY_REJECTED || 0) + 
      (sMap.S1_REJECTED || 0) + 
      (sMap.S1_SCREEN_REJECT || 0) + 
      (sMap.ADMIN_REJECTED || 0) + 
      (sMap.ROUND_REJECTED || 0) + 
      (sMap.HR_REJECTED || 0) + 
      (sMap.OFFER_REJECTED || 0);

    sMap.S1_REVIEW = pendingReviewCount;
    sMap.S1_SCREEN_SELECT = s1ScreenSelectCount;
    sMap.SENT_TO_CLIENT = sentToClientCount;
    sMap.COMPANY_REVIEW = sentToClientCount;
    sMap.CLIENT_SCREEN_SELECT = clientScreenSelectCount;
    sMap.ACTIVE_PIPELINE = activePipelinesCount;
    sMap.CONSENT_PENDING = consentPendingCount;
    sMap.REJECTED = combinedRejectedCount;
    sMap.totalAll = totalRegistryCandidates;

    res.json({
      success: true,
      data: {
        candidates,
        stats: {
          totalAll: totalRegistryCandidates,
          platformTotal: totalPlatformCandidates,
          pendingReview: pendingReviewCount,
          activePipelines: activePipelinesCount,
          activeInterviews: activeInterviewsCount,
          consentPending: consentPendingCount,
          s1ScreenSelect: s1ScreenSelectCount,
          sentToClient: sentToClientCount,
          byStatus: sMap
        },
        summary: sMap,
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(totalFiltered / sanitizedLimit) || 1,
          total: totalFiltered
        }
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch candidates',
      error: error.message
    });
  }
};

async function checkAndElevateCandidateStatus(candidate, userId) {
  // Disabled: viewing candidate must not silently mutate their status to SLOTS_PUBLISHED in DB
  return;
}

// @desc    Get single candidate full detail (admin)
// @route   GET /api/admin/candidates/:id
exports.getCandidateDetail = async (req, res) => {
  try {
    const candidate = await Candidate.findById(req.params.id)
      .populate('submittedBy', 'firmName firstName lastName uniqueId commercialDetails')
      .populate({
        path: 'job',
        select: 'title uniqueId company education assignedTo salary commission',
        populate: [
          { path: 'assignedTo', select: 'email role' },
          { path: 'company', select: 'companyName uniqueId' }
        ]
      })
      .populate('company', 'companyName uniqueId')
      .populate('statusHistory.changedBy', 'email role')
      .populate('notes.addedBy', 'email role');

    if (!candidate) {
      return res.status(404).json({
        success: false,
        message: 'Candidate not found'
      });
    }

    // Sub-admins can view any candidate details
    res.json({
      success: true,
      data: candidate
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch candidate',
      error: error.message
    });
  }
};

// @desc    Get all partners (admin registry)
// @route   GET /api/admin/partners
exports.getAllPartners = async (req, res) => {
  try {
    const {
      verificationStatus,
      page = 1,
      limit = 20,
      search
    } = req.query;

    const query = {};
    if (verificationStatus) query.verificationStatus = verificationStatus;
    if (search) {
      query.$or = [
        { firmName: new RegExp(search, 'i') },
        { firstName: new RegExp(search, 'i') },
        { lastName: new RegExp(search, 'i') }
      ];
    }

    // Sub-admins can see all partners

    const sanitizedPage = Math.max(1, Math.min(1000, parseInt(page)));
    const sanitizedLimit = Math.max(1, Math.min(100, parseInt(limit)));
    const skip = (sanitizedPage - 1) * sanitizedLimit;

    const [partners, total] = await Promise.all([
      StaffingPartner.find(query)
        .populate('user', 'email mobile status lastLogin')
        .populate('verifiedBy', 'email role')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(sanitizedLimit)
        .select('-documents -compliance'),
      StaffingPartner.countDocuments(query)
    ]);

    const matchStage = {};
    // Sub-admins stats can see all partners

    const statusSummary = await StaffingPartner.aggregate([
      { $match: matchStage },
      { $group: { _id: '$verificationStatus', count: { $sum: 1 } } }
    ]);

    res.json({
      success: true,
      data: {
        partners,
        summary: (() => {
          const sMap = statusSummary.reduce((acc, item) => {
            acc[item._id] = item.count;
            return acc;
          }, {});
          const combinedReview = (sMap.S1_REVIEW || 0) + (sMap.ADMIN_REVIEW || 0);
          sMap.S1_REVIEW = combinedReview;
          const combinedRejected = (sMap.S1_REJECTED || 0) + (sMap.ADMIN_REJECTED || 0);
          sMap.S1_REJECTED = combinedRejected;
          const combinedCompanyReview = (sMap.COMPANY_REVIEW || 0) + (sMap.UNDER_REVIEW || 0) + (sMap.REVIEWING || 0);
          if (combinedCompanyReview > 0) sMap.COMPANY_REVIEW = combinedCompanyReview;
          delete sMap.ADMIN_REVIEW;
          delete sMap.ADMIN_REJECTED;
          delete sMap.UNDER_REVIEW;
          delete sMap.REVIEWING;
          return sMap;
        })(),
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(total / sanitizedLimit),
          total
        }
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch partners',
      error: error.message
    });
  }
};

// @desc    Get single partner full detail (admin)
// @route   GET /api/admin/partners/:id
exports.getPartnerDetail = async (req, res) => {
  try {
    let partner = await StaffingPartner.findById(req.params.id)
      .populate('user', 'email mobile status lastLogin createdAt updatedAt emailVerified emailVerifiedAt mobileVerified mobileVerifiedAt isPasswordChanged passwordChangedAt tempPasswordSentAt leadValidity leadValidityUpdatedAt suspendedAt')
      .populate('verifiedBy', 'email role')
      .populate('assignedTo', 'email role');

    if (!partner) {
      partner = await StaffingPartner.findOne({ user: req.params.id })
        .populate('user', 'email mobile status lastLogin createdAt updatedAt emailVerified emailVerifiedAt mobileVerified mobileVerifiedAt isPasswordChanged passwordChangedAt tempPasswordSentAt leadValidity leadValidityUpdatedAt suspendedAt')
        .populate('verifiedBy', 'email role')
        .populate('assignedTo', 'email role');
    }

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Partner not found'
      });
    }

    // Self-heal: unapproved partner must not have user.status === 'ACTIVE'
    if (partner.user && String(partner.user.status || '').toUpperCase() === 'ACTIVE' && !['APPROVED', 'VERIFIED'].includes(partner.verificationStatus)) {
      partner.user.status = 'ONBOARDING_UNDERPROGRESS';
      await User.updateOne({ _id: partner.user._id }, { $set: { status: 'ONBOARDING_UNDERPROGRESS' } });
    }

    // Sub-admins can view any partner details

    // Get submission and placement stats
    const submissionStats = await Candidate.aggregate([
      { $match: { submittedBy: partner._id } },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]);

    // Get recent submissions
    const recentSubmissions = await Candidate.find({ submittedBy: partner._id })
      .populate('job', 'title')
      .populate('company', 'companyName')
      .sort({ createdAt: -1 })
      .limit(10)
      .select('firstName lastName status job company createdAt');

    // Get payout info
    const Payout = require('../models/Payout');
    const payoutSummary = await Payout.aggregate([
      { $match: { staffingPartner: partner._id } },
      { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount.netPayable' } } }
    ]);

    const AdminActionLog = require('../models/AdminActionLog');
    const historyLogs = await AdminActionLog.find({
      $or: [
        { entityId: partner._id },
        { entityId: partner.user?._id || partner.user }
      ]
    })
      .populate('actor', 'firstName lastName email')
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      data: {
        partner,
        submissionStats: submissionStats.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {}),
        payoutSummary: payoutSummary.reduce((acc, item) => {
          acc[item._id] = { count: item.count, amount: item.amount };
          return acc;
        }, {}),
        recentSubmissions,
        historyLogs
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch partner detail',
      error: error.message
    });
  }
};

// @desc    Get all companies (admin registry)
// @route   GET /api/admin/companies
exports.getAllCompanies = async (req, res) => {
  try {
    const {
      verificationStatus,
      page = 1,
      limit = 20,
      search,
      hasJobsOnly
    } = req.query;

    const query = {};
    if (verificationStatus) query.verificationStatus = verificationStatus;
    if (search) {
      query.$or = [
        { companyName: new RegExp(search, 'i') },
        { 'kyc.industry': new RegExp(search, 'i') }
      ];
    }

    if (hasJobsOnly === 'true') {
      const activeCompanyIds = await Job.distinct('company');
      query._id = { $in: activeCompanyIds };
    }

    // Sub-admins can see all companies

    const sanitizedPage = Math.max(1, Math.min(1000, parseInt(page)));
    const sanitizedLimit = Math.max(1, Math.min(100, parseInt(limit)));
    const skip = (sanitizedPage - 1) * sanitizedLimit;

    const [companies, total] = await Promise.all([
      Company.find(query)
        .populate('user', 'email mobile status lastLogin')
        .populate('verifiedBy', 'email role')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(sanitizedLimit)
        .select('-documents -legalConsents -billing'),
      Company.countDocuments(query)
    ]);

    const matchStage = {};
    // Sub-admins stats can see all companies

    const statusSummary = await Company.aggregate([
      { $match: matchStage },
      { $group: { _id: '$verificationStatus', count: { $sum: 1 } } }
    ]);

    res.json({
      success: true,
      data: {
        companies,
        summary: (() => {
          const sMap = statusSummary.reduce((acc, item) => {
            acc[item._id] = item.count;
            return acc;
          }, {});
          const combinedReview = (sMap.S1_REVIEW || 0) + (sMap.ADMIN_REVIEW || 0);
          sMap.S1_REVIEW = combinedReview;
          const combinedRejected = (sMap.S1_REJECTED || 0) + (sMap.ADMIN_REJECTED || 0);
          sMap.S1_REJECTED = combinedRejected;
          const combinedCompanyReview = (sMap.COMPANY_REVIEW || 0) + (sMap.UNDER_REVIEW || 0) + (sMap.REVIEWING || 0);
          if (combinedCompanyReview > 0) sMap.COMPANY_REVIEW = combinedCompanyReview;
          delete sMap.ADMIN_REVIEW;
          delete sMap.ADMIN_REJECTED;
          delete sMap.UNDER_REVIEW;
          delete sMap.REVIEWING;
          return sMap;
        })(),
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(total / sanitizedLimit),
          total
        }
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch companies',
      error: error.message
    });
  }
};

// @desc    Get single company full detail (admin)
// @route   GET /api/admin/companies/:id
exports.getCompanyDetail = async (req, res) => {
  try {
    let company = await Company.findById(req.params.id)
      .populate('user', 'email mobile status lastLogin createdAt updatedAt emailVerified emailVerifiedAt mobileVerified mobileVerifiedAt isPasswordChanged passwordChangedAt tempPasswordSentAt leadValidity leadValidityUpdatedAt suspendedAt')
      .populate('verifiedBy', 'email role')
      .populate('assignedTo', 'email role');

    if (!company) {
      company = await Company.findOne({ user: req.params.id })
        .populate('user', 'email mobile status lastLogin createdAt updatedAt emailVerified emailVerifiedAt mobileVerified mobileVerifiedAt isPasswordChanged passwordChangedAt tempPasswordSentAt leadValidity leadValidityUpdatedAt suspendedAt')
        .populate('verifiedBy', 'email role')
        .populate('assignedTo', 'email role');
    }

    if (!company) {
      return res.status(404).json({
        success: false,
        message: 'Company not found'
      });
    }

    // Self-heal: unapproved company must not have user.status === 'ACTIVE'
    if (company.user && String(company.user.status || '').toUpperCase() === 'ACTIVE' && !['APPROVED', 'VERIFIED'].includes(company.verificationStatus)) {
      company.user.status = 'ONBOARDING_UNDERPROGRESS';
      await User.updateOne({ _id: company.user._id }, { $set: { status: 'ONBOARDING_UNDERPROGRESS' } });
    }

    // Sub-admins can view any company details

    // Get job stats
    const jobStats = await Job.aggregate([
      { $match: { company: company._id } },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]);

    // Get recent jobs
    const recentJobs = await Job.find({ company: company._id })
      .sort({ createdAt: -1 })
      .limit(5)
      .select('title status status createdAt vacancies');

    // Get candidate pipeline
    const candidateStats = await Candidate.aggregate([
      { $match: { company: company._id } },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]);

    const AdminActionLog = require('../models/AdminActionLog');
    const historyLogs = await AdminActionLog.find({
      $or: [
        { entityId: company._id },
        { entityId: company.user?._id || company.user }
      ]
    })
      .populate('actor', 'firstName lastName email')
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      data: {
        company,
        jobStats: jobStats.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {}),
        candidateStats: candidateStats.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {}),
        recentJobs,
        historyLogs
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch company detail',
      error: error.message
    });
  }
};

// ==================== ENHANCED JOB + CANDIDATE VIEWS ====================

// @desc    Get all jobs WITH candidate counts
// @route   GET /api/admin/jobs/with-candidates
exports.getAllJobsWithCandidates = async (req, res) => {
  try {
    const {
      status,
      company,
      page = 1,
      limit = 20,
      search,
      needsAdminReview,
      stage,
      hasCandidates,
      assignedTo
    } = req.query;

    const query = {};
    if (status) {
      if (status === 'S1_REVIEW' || status === 'ADMIN_REVIEW') {
        query.status = 'S1_REVIEW';
      } else if (status === 'S1_SCREEN_SELECT') {
        query.status = 'S1_SCREEN_SELECT';
      } else if (status === 'S1_SCREEN_REJECT' || status === 'S1_REJECTED' || status === 'ADMIN_REJECTED') {
        query.status = { $in: ['S1_SCREEN_REJECT', 'S1_REJECTED'] };
      } else if (status === 'SENT_TO_CLIENT' || status === 'SUBMITTED' || status === 'COMPANY_REVIEW' || status === 'CLIENT_REVIEW' || status === 'UNDER_REVIEW' || status === 'REVIEWING') {
        query.status = { $in: ['SENT_TO_CLIENT', 'SUBMITTED', 'COMPANY_REVIEW', 'CLIENT_REVIEW'] };
      } else {
        query.status = status;
      }
    }
    if (company) {
      if (typeof company === 'string' && company.includes(',')) {
        const ids = company.split(',').map(id => id.trim()).filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
        if (ids.length > 0) {
          query.company = { $in: ids };
        }
      } else if (Array.isArray(company)) {
        const ids = company.map(id => String(id).trim()).filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
        if (ids.length > 0) {
          query.company = { $in: ids };
        }
      } else if (mongoose.Types.ObjectId.isValid(company)) {
        query.company = new mongoose.Types.ObjectId(company);
      }
      console.log("getAllJobsWithCandidates company query:", query.company);
    }
    if (assignedTo) {
      if (assignedTo === 'unassigned') {
        query.assignedTo = null;
      } else if (mongoose.Types.ObjectId.isValid(assignedTo)) {
        query.assignedTo = new mongoose.Types.ObjectId(assignedTo);
      }
    }
    // Sub-admins can see all jobs with candidates
    if (search && search.trim()) {
      const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { uniqueId: rx },
        { title: rx },
        { category: rx }
      ];
    }

    const sanitizedPage = Math.max(1, Math.min(1000, parseInt(page)));
    const sanitizedLimit = Math.max(1, Math.min(100, parseInt(limit)));
    const skip = (sanitizedPage - 1) * sanitizedLimit;

    // ✅ Pre-HR interview statuses & HR+ statuses
    const PRE_HR_STATUSES = [
      'INTERVIEW_SCHEDULED', 'SLOT_DETAILS_SHARED', 'SLOTS_PUBLISHED', 'SLOT_ASSIGNED',
      'INTERVIEW_CONFIRMED', 'RESCHEDULE_REQUESTED', 'INTERVIEW_CONDUCTED', 'INTERVIEWED',
      'ROUND_SELECTED_NEXT', 'ROUND_ON_HOLD', 'ASSESSMENT_PENDING', 'ASSESSMENT_LINK_SENT', 'ASSESSMENT_LINK_COMPLETE', 'ASSESSMENT_PASSED', 'SLOTS_NOT_PUBLISHED'
    ];

    const HR_AND_ABOVE_STATUSES = [
      'ROUND_SELECTED_DIRECT_HR', 'HR_ROUND_PENDING', 'HR_SELECTED', 'HR_REJECTED',
      'HR_ON_HOLD', 'OFFERED', 'OFFER_SENT', 'OFFER_ACCEPTED', 'OFFER_DECLINED', 'JOINED', 'ONBOARDING'
    ];

    // ✅ Aggregate jobs with candidate counts and details
    const jobs = await Job.aggregate([
      { $match: query },
      { $sort: { createdAt: -1 } },

      // ✅ Lookup company info
      {
        $lookup: {
          from: 'companies',
          localField: 'company',
          foreignField: '_id',
          as: 'companyInfo',
          pipeline: [
            { $project: { companyName: 1, 'kyc.industry': 1, city: 1, state: 1 } }
          ]
        }
      },
      { $unwind: { path: '$companyInfo', preserveNullAndEmptyArrays: true } },

      // ✅ Lookup assignedTo info
      {
        $lookup: {
          from: 'users',
          localField: 'assignedTo',
          foreignField: '_id',
          as: 'assignedToInfo',
          pipeline: [
            { $project: { email: 1, role: 1 } }
          ]
        }
      },
      { $unwind: { path: '$assignedToInfo', preserveNullAndEmptyArrays: true } },

      // ✅ Lookup ALL candidates for this job
      {
        $lookup: {
          from: 'candidates',
          localField: '_id',
          foreignField: 'job',
          as: 'candidates',
          pipeline: [
            {
              $project: {
                firstName: 1,
                lastName: 1,
                email: 1,
                mobile: 1,
                status: 1,
                'profile.totalExperience': 1,
                'profile.expectedSalary': 1,
                'profile.location': 1,
                'profile.noticePeriod': 1,
                'resumeAnalysis.profileScore': 1,
                'resumeAnalysis.matchLevel': 1,
                'resumeAnalysis.recommendation': 1,
                submittedBy: 1,
                createdAt: 1
              }
            },
            { $sort: { createdAt: -1 } }
          ]
        }
      },

      // ✅ Lookup partner info for each candidate
      {
        $lookup: {
          from: 'staffingpartners',
          localField: 'candidates.submittedBy',
          foreignField: '_id',
          as: 'partnerDetails',
          pipeline: [
            { $project: { firmName: 1, firstName: 1, lastName: 1 } }
          ]
        }
      },

      // ✅ Count interested partners
      {
        $lookup: {
          from: 'jobinterests',
          localField: '_id',
          foreignField: 'job',
          as: 'interests',
          pipeline: [
            { $match: { status: 'ACTIVE' } },
            {
              $project: {
                partner: 1,
                submissionCount: 1,
                submissionLimit: 1
              }
            }
          ]
        }
      },

      // ✅ Compute counts and stats
      {
        $addFields: {
          // Total candidates submitted for this job
          totalCandidates: { $size: '$candidates' },

          // Candidate status breakdown
          candidateStatusBreakdown: {
            draft: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'DRAFT'] } } } },
            consentPending: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'CONSENT_PENDING'] } } } },
            s1Review: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'S1_REVIEW'] } } } },
            s1ScreenSelect: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'S1_SCREEN_SELECT'] } } } },
            sentToClient: { $size: { $filter: { input: '$candidates', cond: { $in: ['$$this.status', ['SENT_TO_CLIENT', 'SUBMITTED']] } } } },
            sentToCompany: { $size: { $filter: { input: '$candidates', cond: { $in: ['$$this.status', ['SENT_TO_CLIENT', 'SUBMITTED']] } } } },
            submitted: { $size: { $filter: { input: '$candidates', cond: { $in: ['$$this.status', ['SENT_TO_CLIENT', 'SUBMITTED']] } } } },
            shortlisted: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'SHORTLISTED'] } } } },
            interviewScheduled: { $size: { $filter: { input: '$candidates', cond: { $in: ['$$this.status', PRE_HR_STATUSES] } } } },
            interviewRounds: { $size: { $filter: { input: '$candidates', cond: { $in: ['$$this.status', PRE_HR_STATUSES] } } } },
            hrRounds: { $size: { $filter: { input: '$candidates', cond: { $in: ['$$this.status', HR_AND_ABOVE_STATUSES] } } } },
            interviewed: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'INTERVIEWED'] } } } },
            offered: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'OFFERED'] } } } },
            offerAccepted: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'OFFER_ACCEPTED'] } } } },
            joined: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'JOINED'] } } } },
            rejected: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'REJECTED'] } } } },
            withdrawn: { $size: { $filter: { input: '$candidates', cond: { $eq: ['$$this.status', 'WITHDRAWN'] } } } }
          },

          // ✅ Slot calculation: Sum of all partner submission limits (falling back to vacancies * 5)
          totalSlots: {
            $cond: {
              if: { $gt: [{ $size: '$interests' }, 0] },
              then: { $sum: '$interests.submissionLimit' },
              else: { $multiply: ['$vacancies', 5] }
            }
          },

          // Slots used = total candidates (excluding withdrawn)
          slotsUsed: {
            $size: {
              $filter: {
                input: '$candidates',
                cond: { $not: { $in: ['$$this.status', ['WITHDRAWN', 'S1_SCREEN_REJECT', 'S1_REJECTED', 'CONSENT_DENIED']] } }
              }
            }
          },

          // Interested partners count
          interestedPartnersCount: { $size: '$interests' }
        }
      },

      // Add remaining slots
      {
        $addFields: {
          slotsRemaining: { $subtract: ['$totalSlots', '$slotsUsed'] }
        }
      },

      // Filter if needsAdminReview, stage, or hasCandidates is requested
      ...(needsAdminReview === 'true' ? [{ $match: { $or: [{ 'candidateStatusBreakdown.s1Review': { $gt: 0 } }, { 'candidateStatusBreakdown.adminReview': { $gt: 0 } }] } }] : []),
      ...(stage === 'interviews' ? [{ $match: { 'candidateStatusBreakdown.interviewRounds': { $gt: 0 } } }] : []),
      ...(stage === 'hr_round' ? [{ $match: { 'candidateStatusBreakdown.hrRounds': { $gt: 0 } } }] : []),
      ...(hasCandidates === 'true' || hasCandidates === 'yes' ? [{ $match: { totalCandidates: { $gt: 0 } } }] : []),
      ...(hasCandidates === 'false' || hasCandidates === 'no' ? [{ $match: { totalCandidates: 0 } }] : []),

      // Pagination
      { $skip: skip },
      { $limit: sanitizedLimit },

      // ✅ Clean output — remove raw lookup arrays
      {
        $project: {
          // Job info
          title: 1,
          slug: 1,
          uniqueId: 1,
          category: 1,
          subCategory: 1,
          employmentType: 1,
          experienceLevel: 1,
          experienceRange: 1,
          salary: 1,
          location: 1,
          skills: 1,
          vacancies: 1,
          filledPositions: 1,
          status: 1,
          status: 1,
          isUrgent: 1,
          isFeatured: 1,
          eligiblePlans: 1,
          createdAt: 1,
          assignedTo: '$assignedToInfo',

          // Company
          company: {
            _id: '$companyInfo._id',
            companyName: '$companyInfo.companyName',
            industry: '$companyInfo.kyc.industry',
            city: '$companyInfo.city',
            state: '$companyInfo.state'
          },

          // ✅ Candidates array with partner info
          candidates: {
            $map: {
              input: '$candidates',
              as: 'c',
              in: {
                _id: '$$c._id',
                firstName: '$$c.firstName',
                lastName: '$$c.lastName',
                email: '$$c.email',
                mobile: '$$c.mobile',
                status: '$$c.status',
                totalExperience: '$$c.profile.totalExperience',
                expectedSalary: '$$c.profile.expectedSalary',
                location: '$$c.profile.location',
                noticePeriod: '$$c.profile.noticePeriod',
                profileScore: '$$c.resumeAnalysis.profileScore',
                matchLevel: '$$c.resumeAnalysis.matchLevel',
                aiDecision: '$$c.resumeAnalysis.recommendation',
                resume: '$$c.resume',
                interviewConfig: '$$c.interviewConfig',
                submittedBy: '$$c.submittedBy',
                submittedAt: '$$c.createdAt'
              }
            }
          },

          // ✅ Stats
          totalCandidates: 1,
          candidateStatusBreakdown: 1,
          totalSlots: 1,
          slotsUsed: 1,
          slotsRemaining: 1,
          interestedPartnersCount: 1,
          metrics: 1
        }
      }
    ]);

    // ✅ Map partner names into candidates
    const StaffingPartner = require('../models/StaffingPartner');
    const partnerIds = [...new Set(
      jobs.flatMap(j => j.candidates.map(c => c.submittedBy?.toString()))
    )].filter(Boolean);

    const partners = await StaffingPartner.find(
      { _id: { $in: partnerIds } },
      { firmName: 1, firstName: 1, lastName: 1 }
    ).lean();

    const partnerMap = {};
    partners.forEach(p => {
      partnerMap[p._id.toString()] = {
        firmName: p.firmName,
        name: `${p.firstName} ${p.lastName}`
      };
    });

    // Enrich each job's candidates with partner names
    const enrichedJobs = jobs.map(job => {
      let jobCandidates = job.candidates.map(c => ({
        ...c,
        partner: partnerMap[c.submittedBy?.toString()] || {
          firmName: 'Unknown',
          name: 'Unknown'
        }
      }));

      let jobStats = {
        totalCandidates: job.totalCandidates,
        candidateStatusBreakdown: job.candidateStatusBreakdown,
        slotsUsed: job.slotsUsed,
        slotsRemaining: job.slotsRemaining
      };

      return {
        ...job,
        candidates: jobCandidates,
        ...jobStats
      };
    });

    let total;
    if (needsAdminReview === 'true') {
      const countResult = await Job.aggregate([
        { $match: query },
        {
          $lookup: {
            from: 'candidates',
            localField: '_id',
            foreignField: 'job',
            as: 'candidates'
          }
        },
        {
          $project: {
            adminReviewCount: {
              $size: {
                $filter: {
                  input: '$candidates',
                  cond: { $eq: ['$$this.status', 'S1_REVIEW'] }
                }
              }
            }
          }
        },
        { $match: { adminReviewCount: { $gt: 0 } } },
        { $count: 'count' }
      ]);
      total = countResult[0]?.count || 0;
    } else if (stage === 'interviews') {
      const countResult = await Job.aggregate([
        { $match: query },
        {
          $lookup: {
            from: 'candidates',
            localField: '_id',
            foreignField: 'job',
            as: 'candidates'
          }
        },
        {
          $project: {
            count: {
              $size: {
                $filter: {
                  input: '$candidates',
                  cond: { $in: ['$$this.status', PRE_HR_STATUSES] }
                }
              }
            }
          }
        },
        { $match: { count: { $gt: 0 } } },
        { $count: 'total' }
      ]);
      total = countResult[0]?.total || 0;
    } else if (stage === 'hr_round') {
      const countResult = await Job.aggregate([
        { $match: query },
        {
          $lookup: {
            from: 'candidates',
            localField: '_id',
            foreignField: 'job',
            as: 'candidates'
          }
        },
        {
          $project: {
            count: {
              $size: {
                $filter: {
                  input: '$candidates',
                  cond: { $in: ['$$this.status', HR_AND_ABOVE_STATUSES] }
                }
              }
            }
          }
        },
        { $match: { count: { $gt: 0 } } },
        { $count: 'total' }
      ]);
      total = countResult[0]?.total || 0;
    } else if (hasCandidates === 'true' || hasCandidates === 'yes') {
      const countResult = await Job.aggregate([
        { $match: query },
        {
          $lookup: {
            from: 'candidates',
            localField: '_id',
            foreignField: 'job',
            as: 'candidates'
          }
        },
        {
          $project: {
            candCount: { $size: '$candidates' }
          }
        },
        { $match: { candCount: { $gt: 0 } } },
        { $count: 'total' }
      ]);
      total = countResult[0]?.total || 0;
    } else if (hasCandidates === 'false' || hasCandidates === 'no') {
      const countResult = await Job.aggregate([
        { $match: query },
        {
          $lookup: {
            from: 'candidates',
            localField: '_id',
            foreignField: 'job',
            as: 'candidates'
          }
        },
        {
          $project: {
            candCount: { $size: '$candidates' }
          }
        },
        { $match: { candCount: 0 } },
        { $count: 'total' }
      ]);
      total = countResult[0]?.total || 0;
    } else {
      total = await Job.countDocuments(query);
    }

    res.json({
      success: true,
      data: {
        jobs: enrichedJobs,
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(total / sanitizedLimit),
          total,
          limit: sanitizedLimit
        }
      }
    });

  } catch (error) {
    console.error('[ADMIN] Get jobs with candidates error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch jobs with candidates',
      error: error.message
    });
  }
};


// @desc    Get single job with ALL candidates details
// @route   GET /api/admin/jobs/:id/candidates
exports.getJobWithCandidates = async (req, res) => {
  try {
    const JobEditRequest = require('../models/JobEditRequest');

    // Get job
    const job = await Job.findById(req.params.id)
      .populate('company', 'companyName kyc.industry kyc.logo city state verificationStatus')
      .populate('postedBy', 'email')
      .populate('approvedBy', 'email')
      .populate('rejectedBy', 'email');

    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    // Sub-admins can view candidates for any job

    // ✅ Get ALL candidates for this job with full details including prescreen
    const candidates = await Candidate.find({ job: job._id })
      .populate('submittedBy', 'firmName firstName lastName uniqueId metrics user')
      .populate('adminQueue.reviewedBy', 'email role firstName lastName')
      .populate('adminQueue.dispatchedBy', 'email role firstName lastName')
      .populate('statusHistory.changedBy', 'email role firstName lastName')
      .sort({ createdAt: -1 })
      .select(
        'firstName lastName email mobile status profile resume interviewConfig ' +
        'prescreen prescreenScore resumeAnalysis ' +
        'whatsappConsent.status consent.consentStatus ' +
        'offer interviews statusHistory adminQueue pipelineTemplate rounds ' +
        'submittedBy createdAt updatedAt'
      );

    // ✅ Dynamic Domain Match backfill for legacy/existing candidate records (matching adminRoutes.js)
    const candidateScoringService = require('../services/candidateScoringService');
    candidates.forEach(c => {
      if (c.resumeAnalysis) {
        if (!c.resumeAnalysis.scoreBreakdown) {
          c.resumeAnalysis.scoreBreakdown = {};
        }
        const sb = c.resumeAnalysis.scoreBreakdown;
        if (!sb.domain || sb.domain.score == null || sb.domain.score === 0) {
          const status = sb.domain?.status || c.resumeAnalysis?.fullAnalysis?.screening?.domainMatch?.status;
          let dScore = status === 'EXACT' ? 100 : status === 'RELATED' ? 70 : status === 'UNRELATED' ? 20 : 0;
          let jobDom = sb.domain?.jobDomain || job?.category || 'Not specified';
          let candDom = sb.domain?.candidateDomain || c.profile?.domain || c.profile?.currentDesignation || c.designation || 'Not specified';

          if (dScore === 0) {
            try {
              const dRes = candidateScoringService._scoreDomain(c.profile || {}, job || {});
              dScore = dRes.score || (c.resumeAnalysis.profileScore >= 60 ? 80 : 50);
              jobDom = dRes.jobDomain || jobDom;
              candDom = dRes.candidateDomain || candDom;
            } catch (err) {
              dScore = c.resumeAnalysis.profileScore >= 60 ? 80 : 50;
            }
          }

          sb.domain = {
            score: dScore,
            weight: 0.05,
            jobDomain: jobDom,
            candidateDomain: candDom,
            status: status || (dScore >= 80 ? 'EXACT' : dScore >= 50 ? 'RELATED' : 'UNRELATED')
          };
        }
      }
    });

    // ✅ Status breakdown
    const statusBreakdown = {};
    candidates.forEach(c => {
      statusBreakdown[c.status] = (statusBreakdown[c.status] || 0) + 1;
    });

    // ✅ Per-partner submission count
    const partnerSubmissions = {};
    candidates.forEach(c => {
      const partnerId = c.submittedBy?._id?.toString();
      if (partnerId) {
        if (!partnerSubmissions[partnerId]) {
          partnerSubmissions[partnerId] = {
            partnerId,
            firmName: c.submittedBy?.firmName || 'Unknown',
            partnerName: `${c.submittedBy?.firstName || ''} ${c.submittedBy?.lastName || ''}`.trim(),
            count: 0,
            statuses: {}
          };
        }
        partnerSubmissions[partnerId].count++;
        partnerSubmissions[partnerId].statuses[c.status] =
          (partnerSubmissions[partnerId].statuses[c.status] || 0) + 1;
      }
    });

    // ✅ Get interested partners with slot info
    const JobInterest = require('../models/JobInterest');
    const interests = await JobInterest.find({
      job: job._id,
      status: 'ACTIVE'
    })
      .populate('partner', 'firmName firstName lastName')
      .select('partner submissionCount submissionLimit createdAt');

    // ✅ Slot calculation: Sum of all partner submission limits (falling back to vacancies * 5)
    const totalSlots = interests.reduce((sum, i) => sum + (i.submissionLimit || 5), 0) || (job.vacancies * 5);
    const activeCandidates = candidates.filter(
      c => !['WITHDRAWN', 'S1_SCREEN_REJECT', 'S1_REJECTED', 'CONSENT_DENIED'].includes(c.status)
    );
    const slotsUsed = activeCandidates.length;
    const slotsRemaining = Math.max(0, totalSlots - slotsUsed);

    // ✅ Enrich candidates with additional computed fields including prescreen
    const prescreenService = require('../services/prescreenService');
    const enrichedCandidates = candidates.map(c => {
      let cObj = c.toObject();
      const unprescreenedStatuses = ['CONSENT_PENDING', 'DRAFT', 'CONSENT_DENIED'];
      if (!unprescreenedStatuses.includes(cObj.status) && (!cObj.prescreen || !cObj.prescreen.status)) {
        try {
          cObj.prescreen = prescreenService.runPreScreen(cObj, job.toObject ? job.toObject() : job);
        } catch (psErr) {
          console.warn('[AdminController] PreScreen compute error:', psErr.message);
        }
      } else if (unprescreenedStatuses.includes(cObj.status)) {
        cObj.prescreen = null;
      }
      return {
        ...cObj,
        prescreen: cObj.prescreen,
        _meta: {
          profileScore: c.resumeAnalysis?.profileScore || 0,
          prescreen: cObj.prescreen,
          prescreenScore: cObj.prescreen?.prescreen_score,
          matchLevel: c.resumeAnalysis?.matchLevel || 'UNKNOWN',
          aiDecision: c.resumeAnalysis?.recommendation || 'HOLD',
          aiParsed: c.resumeAnalysis?.parsed || false,
          hasResume: !!c.resume?.url,
          consentStatus: c.whatsappConsent?.status || c.consent?.consentStatus || 'UNKNOWN',
          daysInPipeline: Math.floor(
            (Date.now() - new Date(c.createdAt)) / (1000 * 60 * 60 * 24)
          ),
          partner: {
            firmName: c.submittedBy?.firmName || 'Unknown',
            name: `${c.submittedBy?.firstName || ''} ${c.submittedBy?.lastName || ''}`.trim()
          }
        }
      };
    });

    res.json({
      success: true,
      data: {
        job: {
          ...job.toObject(),
          // ✅ Slot info
          slots: {
            vacancies: job.vacancies,
            slotsPerVacancy: 5,
            totalSlots,
            slotsUsed,
            slotsRemaining,
            filledPositions: job.filledPositions || 0
          }
        },

        // ✅ All candidates with AI scores
        candidates: enrichedCandidates,

        // ✅ Summary stats
        stats: {
          totalCandidates: candidates.length,
          activeCandidates: activeCandidates.length,
          statusBreakdown,
          averageScore: activeCandidates.length > 0
            ? Math.round(
              activeCandidates.reduce(
                (sum, c) => sum + (c.resumeAnalysis?.profileScore || 0), 0
              ) / activeCandidates.length
            )
            : 0,
          scoreDistribution: {
            strong: activeCandidates.filter(c => (c.resumeAnalysis?.profileScore || 0) >= 80).length,
            good: activeCandidates.filter(c => {
              const s = c.resumeAnalysis?.profileScore || 0;
              return s >= 65 && s < 80;
            }).length,
            partial: activeCandidates.filter(c => {
              const s = c.resumeAnalysis?.profileScore || 0;
              return s >= 50 && s < 65;
            }).length,
            weak: activeCandidates.filter(c => (c.resumeAnalysis?.profileScore || 0) < 50).length
          }
        },

        // ✅ Per-partner breakdown
        partnerSubmissions: Object.values(partnerSubmissions),

        // ✅ Interested partners with slot usage
        interestedPartners: interests.map(i => ({
          partnerId: i.partner?._id,
          firmName: i.partner?.firmName,
          partnerName: `${i.partner?.firstName || ''} ${i.partner?.lastName || ''}`.trim(),
          submissionCount: i.submissionCount,
          submissionLimit: i.submissionLimit,
          slotsRemaining: i.submissionLimit - i.submissionCount,
          registeredAt: i.createdAt
        }))
      }
    });

  } catch (error) {
    console.error('[ADMIN] Get job with candidates error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch job with candidates',
      error: error.message
    });
  }
};

// ==================== ADMIN CANDIDATE WITHDRAWAL ====================

// @desc    Admin withdraws a submitted candidate at ANY pipeline level
// @route   PUT /api/admin/candidates/:id/withdraw
// @access  Admin / Sub-admin (VIEW_ALL_CANDIDATES permission)
exports.withdrawCandidateByAdmin = async (req, res) => {
  try {
    const { reason } = req.body;

    const candidate = await Candidate.findById(req.params.id)
      .populate('job', 'title')
      .populate('company', 'companyName user')
      .populate('submittedBy', 'firmName firstName lastName user');

    if (!candidate) {
      return res.status(404).json({
        success: false,
        message: 'Candidate not found'
      });
    }

    // Sub-admins can withdraw candidates of any job

    // Admin can withdraw from any status except already terminal ones
    const terminalStatuses = ['WITHDRAWN', 'JOINED'];
    if (terminalStatuses.includes(candidate.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot withdraw: candidate is already in status "${candidate.status}"`
      });
    }

    const previousStatus = candidate.status;
    const withdrawalNote = reason?.trim() || 'Withdrawn by admin';

    candidate.status = 'WITHDRAWN';
    candidate.statusHistory.push({
      status: 'WITHDRAWN',
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: withdrawalNote
    });

    await candidate.save();

    // Audit log
    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'CANDIDATE_WITHDRAWN_BY_ADMIN',
      entityType: 'Candidate',
      entityId: candidate._id,
      description: `Admin withdrew candidate "${candidate.firstName} ${candidate.lastName}" from status "${previousStatus}". Reason: ${withdrawalNote}`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    // Notify the talent partner (fire-and-forget)
    try {
      const notificationEngine = require('../services/notificationEngine');
      // Resolve partner user ID
      let partnerUserId;
      if (candidate.submittedBy?.user?._id) {
        partnerUserId = candidate.submittedBy.user._id;
      } else if (candidate.submittedBy?.user) {
        partnerUserId = candidate.submittedBy.user;
      } else {
        const StaffingPartner = require('../models/StaffingPartner');
        const partnerId = candidate.submittedBy?._id || candidate.submittedBy;
        const partner = partnerId ? await StaffingPartner.findById(partnerId).select('user') : null;
        partnerUserId = partner?.user;
      }

      if (partnerUserId) {
        await notificationEngine.send({
          recipientId: partnerUserId,
          type: 'CANDIDATE_WITHDRAWN',
          title: '⚠️ Candidate withdrawn by Admin',
          message: `Admin has withdrawn ${candidate.firstName} ${candidate.lastName}'s application for "${candidate.job?.title}" at ${candidate.company?.companyName}.${reason ? ` Reason: ${reason}` : ''}`,
          data: {
            entityType: 'Candidate',
            entityId: candidate._id,
            actionUrl: `/partner/submissions/${candidate._id}`,
            metadata: {
              candidateName: `${candidate.firstName} ${candidate.lastName}`,
              jobTitle: candidate.job?.title,
              companyName: candidate.company?.companyName,
              previousStatus,
              reason: reason || null
            }
          },
          channels: { inApp: true, email: true },
          priority: 'high'
        });
      }
    } catch (notifErr) {
      console.error('[ADMIN] Withdrawal notification failed:', notifErr.message);
    }

    return res.json({
      success: true,
      message: `Candidate ${candidate.firstName} ${candidate.lastName} withdrawn successfully`,
      data: {
        candidateId: candidate._id,
        previousStatus,
        newStatus: 'WITHDRAWN'
      }
    });

  } catch (error) {
    console.error('[ADMIN] Withdraw candidate error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to withdraw candidate',
      error: error.message
    });
  }
};


// @desc    Update job status by admin/sub-admin
// @route   PUT /api/admin/jobs/:id/status
exports.updateJobStatusByAdmin = async (req, res) => {
  try {
    const { status } = req.body;
    const allowedStatuses = ['ACTIVE', 'PAUSED', 'ON_HOLD', 'FILLED', 'CLOSED'];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status: ${status}. Allowed values are: ${allowedStatuses.join(', ')}`
      });
    }

    const job = await Job.findById(req.params.id);
    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    // Sub-admins can update status of any job

    const oldStatus = job.status;
    job.status = status;

    // Sync status based on active/closed status
    if (status === 'CLOSED') {
      job.status = 'DISCONTINUED';
    } else if (status === 'ACTIVE') {
      job.status = 'ACTIVE';
    }

    job.addToHistory('UPDATED', req.user._id, { status: { old: oldStatus, new: status } }, `Job status updated to ${status} by admin`);
    await job.save();

    const companyDoc = await Company.findById(job.company);
    const companyName = companyDoc ? companyDoc.companyName : 'Unknown Company';

    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'JOB_STATUS_UPDATED',
      entityType: 'Job',
      entityId: job._id,
      description: `Job status updated to ${status} (Job: ${job.title}, Company: ${companyName})`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.json({
      success: true,
      message: `Job status updated to ${status} successfully`,
      data: job
    });
  } catch (error) {
    console.error('[ADMIN] Update job status error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update job status',
      error: error.message
    });
  }
};

// @desc    Assign job to a sub-admin
// @route   PUT /api/admin/jobs/:id/assign
exports.assignJob = async (req, res) => {
  try {
    const { subAdminId } = req.body;

    // Only main admin can assign
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only main admin can assign job posts'
      });
    }

    const job = await Job.findById(req.params.id);
    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }
    if (job.assignedTo) {
      return res.status(400).json({
        success: false,
        message: 'This job is already assigned to a sub-admin. Please revoke the assignment first.'
      });
    }

    const subAdmin = await User.findOne({ _id: subAdminId, role: 'sub_admin', status: 'ACTIVE' });
    if (!subAdmin) {
      return res.status(404).json({
        success: false,
        message: 'Active sub-admin not found'
      });
    }

    job.assignedTo = subAdmin._id;
    job.addToHistory('UPDATED', req.user._id, {}, `Job assigned to sub-admin: ${subAdmin.email}`);
    await job.save();

    const companyDoc = await Company.findById(job.company);
    const companyName = companyDoc ? companyDoc.companyName : 'Unknown Company';

    // Log audit
    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'JOB_ASSIGNED',
      entityType: 'Job',
      entityId: job._id,
      description: `Job assigned to sub-admin ${subAdmin.email} (Job: ${job.title}, Company: ${companyName})`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    // Send email/notification to assignee only!
    const notificationEngine = require('../services/notificationEngine');
    await notificationEngine.send({
      recipientId: subAdmin._id,
      type: 'JOB_ASSIGNED',
      title: `Job assigned to you: "${job.title}"`,
      message: `You have been assigned to verify and manage candidate submissions for job: "${job.title}".`,
      data: {
        entityType: 'Job',
        entityId: job._id,
        actionUrl: `/admin/jobs/${job._id}`
      },
      channels: { inApp: true, email: true },
      priority: 'high'
    });

    res.json({
      success: true,
      message: `Job successfully assigned to ${subAdmin.email}`,
      data: {
        jobId: job._id,
        assignedTo: {
          _id: subAdmin._id,
          email: subAdmin.email
        }
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to assign job'
    });
  }
};

// @desc    Revoke job assignment
// @route   PUT /api/admin/jobs/:id/revoke
exports.revokeJobAssignment = async (req, res) => {
  try {
    // Only main admin can revoke
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only main admin can revoke job assignments'
      });
    }

    const job = await Job.findById(req.params.id).populate('assignedTo', 'email');
    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    const previousAssignee = job.assignedTo;
    job.assignedTo = null;
    job.addToHistory('UPDATED', req.user._id, {}, 'Job assignment revoked');
    await job.save();

    const companyDoc = await Company.findById(job.company);
    const companyName = companyDoc ? companyDoc.companyName : 'Unknown Company';

    // Log audit
    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'JOB_ASSIGNMENT_REVOKED',
      entityType: 'Job',
      entityId: job._id,
      description: `Job assignment revoked for sub-admin ${previousAssignee ? previousAssignee.email : 'N/A'} (Job: ${job.title}, Company: ${companyName})`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.json({
      success: true,
      message: 'Job assignment revoked successfully',
      data: {
        jobId: job._id,
        assignedTo: null
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to revoke job assignment'
    });
  }
};

// @desc    Bulk assign jobs to a sub-admin
// @route   POST /api/admin/jobs/bulk-assign
exports.bulkAssignJobs = async (req, res) => {
  try {
    const { jobIds, subAdminId } = req.body;

    // Only main admin can assign
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only main admin can assign job posts'
      });
    }

    if (!Array.isArray(jobIds) || jobIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please provide an array of jobIds'
      });
    }

    const subAdmin = await User.findOne({ _id: subAdminId, role: 'sub_admin', status: 'ACTIVE' });
    if (!subAdmin) {
      return res.status(404).json({
        success: false,
        message: 'Active sub-admin not found'
      });
    }

    const jobs = await Job.find({ _id: { $in: jobIds } });
    if (jobs.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No matching jobs found'
      });
    }
    const alreadyAssigned = jobs.filter(job => job.assignedTo);
    if (alreadyAssigned.length > 0) {
      const titles = alreadyAssigned.map(j => `"${j.title}"`).join(', ');
      return res.status(400).json({
        success: false,
        message: `The following job(s) are already assigned: ${titles}. Please revoke their assignments first.`
      });
    }

    const notificationEngine = require('../services/notificationEngine');

    for (const job of jobs) {
      job.assignedTo = subAdmin._id;
      job.addToHistory('UPDATED', req.user._id, {}, `Job assigned to sub-admin: ${subAdmin.email}`);
      await job.save();

      const companyDoc = await Company.findById(job.company);
      const companyName = companyDoc ? companyDoc.companyName : 'Unknown Company';

      // Log audit
      await auditService.log({
        actor: req.user._id,
        actorRole: req.user.role,
        actorEmail: req.user.email,
        action: 'JOB_ASSIGNED',
        entityType: 'Job',
        entityId: job._id,
        description: `Job assigned to sub-admin ${subAdmin.email} via bulk assignment (Job: ${job.title}, Company: ${companyName})`,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent']
      });

      // Send email/notification
      await notificationEngine.send({
        recipientId: subAdmin._id,
        type: 'JOB_ASSIGNED',
        title: `Job assigned to you: "${job.title}"`,
        message: `You have been assigned to verify and manage candidate submissions for job: "${job.title}".`,
        data: {
          entityType: 'Job',
          entityId: job._id,
          actionUrl: `/admin/jobs/${job._id}`
        },
        channels: { inApp: true, email: true },
        priority: 'high'
      });
    }

    res.json({
      success: true,
      message: `Successfully assigned ${jobs.length} jobs to ${subAdmin.email}`
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Failed bulk job assignment'
    });
  }
};

// @desc    Bulk revoke job assignments
// @route   POST /api/admin/jobs/bulk-revoke
exports.bulkRevokeJobs = async (req, res) => {
  try {
    const { jobIds } = req.body;

    // Only main admin can revoke
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only main admin can revoke job assignments'
      });
    }

    if (!Array.isArray(jobIds) || jobIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please provide an array of jobIds'
      });
    }

    const jobs = await Job.find({ _id: { $in: jobIds } }).populate('assignedTo', 'email');
    if (jobs.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No matching jobs found'
      });
    }

    for (const job of jobs) {
      const previousAssignee = job.assignedTo;
      job.assignedTo = null;
      job.addToHistory('UPDATED', req.user._id, {}, 'Job assignment revoked');
      await job.save();

      const companyDoc = await Company.findById(job.company);
      const companyName = companyDoc ? companyDoc.companyName : 'Unknown Company';

      // Log audit
      await auditService.log({
        actor: req.user._id,
        actorRole: req.user.role,
        actorEmail: req.user.email,
        action: 'JOB_ASSIGNMENT_REVOKED',
        entityType: 'Job',
        entityId: job._id,
        description: `Job assignment revoked for sub-admin ${previousAssignee ? previousAssignee.email : 'N/A'} via bulk revocation (Job: ${job.title}, Company: ${companyName})`,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent']
      });
    }

    res.json({
      success: true,
      message: `Successfully revoked assignment for ${jobs.length} jobs`
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Failed bulk job revocation'
    });
  }
};

// @desc    Assign verification application to a sub-admin
// @route   PUT /api/admin/verifications/:type/:id/assign
exports.assignVerification = async (req, res) => {
  try {
    const { type, id } = req.params;
    const { subAdminId } = req.body;

    // Only main admin can assign
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only main admin can assign user applications'
      });
    }

    let model;
    let label;
    if (type === 'partner' || type === 'partners' || type === 'freelancer' || type === 'freelancers') {
      model = StaffingPartner;
      label = (type === 'freelancer' || type === 'freelancers') ? 'Freelancer' : 'Talent Partner';
    } else if (type === 'company' || type === 'companies') {
      model = Company;
      label = 'Company';
    } else {
      return res.status(400).json({
        success: false,
        message: 'Invalid application type'
      });
    }

    let application = await model.findById(id);
    if (!application) {
      application = await model.findOne({ user: id });
    }
    if (!application) {
      return res.status(404).json({
        success: false,
        message: `${label} application not found`
      });
    }

    if (application.assignedTo) {
      return res.status(400).json({
        success: false,
        message: 'This application is already assigned to a sub-admin. Please revoke the assignment first.'
      });
    }

    const subAdmin = await User.findOne({ _id: subAdminId, role: 'sub_admin', status: 'ACTIVE' });
    if (!subAdmin) {
      return res.status(404).json({
        success: false,
        message: 'Active sub-admin not found'
      });
    }

    application.assignedTo = subAdmin._id;
    await application.save();

    const nameOrFirm = label === 'Company' ? application.companyName : `${application.firmName} (${application.firstName} ${application.lastName})`;

    // Log audit
    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'APPLICATION_ASSIGNED',
      entityType: label === 'Company' ? 'Company' : 'StaffingPartner',
      entityId: application._id,
      description: `${label} verification application assigned to sub-admin ${subAdmin.email} (Name/Firm: ${nameOrFirm})`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    // Send email/notification to assignee
    const notificationEngine = require('../services/notificationEngine');
    await notificationEngine.send({
      recipientId: subAdmin._id,
      type: 'APPLICATION_ASSIGNED',
      title: `${label} Application assigned: "${label === 'Company' ? application.companyName : (application.firstName + ' ' + application.lastName)}"`,
      message: `You have been assigned to verify the registration application for ${label}: "${label === 'Company' ? application.companyName : (application.firstName + ' ' + application.lastName)}".`,
      data: {
        entityType: label === 'Company' ? 'Company' : 'StaffingPartner',
        entityId: application._id,
        actionUrl: `/admin/pending-verification/${type}/${application._id}`
      },
      channels: { inApp: true, email: true },
      priority: 'high'
    });

    res.json({
      success: true,
      message: `${label} application successfully assigned to ${subAdmin.email}`,
      data: {
        id: application._id,
        assignedTo: {
          _id: subAdmin._id,
          email: subAdmin.email
        }
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to assign application'
    });
  }
};

// @desc    Revoke verification assignment
// @route   PUT /api/admin/verifications/:type/:id/revoke
exports.revokeVerificationAssignment = async (req, res) => {
  try {
    const { type, id } = req.params;

    // Only main admin can revoke
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only main admin can revoke assignments'
      });
    }

    let model;
    let label;
    if (type === 'partner' || type === 'partners' || type === 'freelancer' || type === 'freelancers') {
      model = StaffingPartner;
      label = (type === 'freelancer' || type === 'freelancers') ? 'Freelancer' : 'Talent Partner';
    } else if (type === 'company' || type === 'companies') {
      model = Company;
      label = 'Company';
    } else {
      return res.status(400).json({
        success: false,
        message: 'Invalid application type'
      });
    }

    let application = await model.findById(id).populate('assignedTo', 'email');
    if (!application) {
      application = await model.findOne({ user: id }).populate('assignedTo', 'email');
    }
    if (!application) {
      return res.status(404).json({
        success: false,
        message: `${label} application not found`
      });
    }

    const previousAssignee = application.assignedTo;
    application.assignedTo = null;
    await application.save();

    const nameOrFirm = label === 'Company' ? application.companyName : `${application.firmName} (${application.firstName} ${application.lastName})`;

    // Log audit
    await auditService.log({
      actor: req.user._id,
      actorRole: req.user.role,
      actorEmail: req.user.email,
      action: 'APPLICATION_ASSIGNMENT_REVOKED',
      entityType: label === 'Company' ? 'Company' : 'StaffingPartner',
      entityId: application._id,
      description: `${label} verification application assignment revoked for sub-admin ${previousAssignee ? previousAssignee.email : 'N/A'} (Name/Firm: ${nameOrFirm})`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    res.json({
      success: true,
      message: 'Assignment revoked successfully',
      data: {
        id: application._id,
        assignedTo: null
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to revoke assignment'
    });
  }
};

// @desc    Bulk assign verification applications to a sub-admin
// @route   POST /api/admin/verifications/bulk-assign
exports.bulkAssignVerification = async (req, res) => {
  try {
    const { subAdminId, assignments } = req.body; // assignments is an array of { id, type }

    // Only main admin can bulk assign
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only main admin can bulk assign applications'
      });
    }

    if (!assignments || !Array.isArray(assignments) || assignments.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No assignments provided'
      });
    }

    const subAdmin = await User.findOne({ _id: subAdminId, role: 'sub_admin', status: 'ACTIVE' });
    if (!subAdmin) {
      return res.status(404).json({
        success: false,
        message: 'Active sub-admin not found'
      });
    }

    const notificationEngine = require('../services/notificationEngine');

    // Check if any of the target applications are already assigned
    const alreadyAssignedList = [];
    for (const item of assignments) {
      const { id, type } = item;
      let model;
      let label;
      if (type === 'partner' || type === 'partners' || type === 'freelancer' || type === 'freelancers') {
        model = StaffingPartner;
        label = (type === 'freelancer' || type === 'freelancers') ? 'Freelancer' : 'Talent Partner';
      } else if (type === 'company' || type === 'companies') {
        model = Company;
        label = 'Company';
      } else {
        continue;
      }
      const application = await model.findById(id);
      if (application && application.assignedTo) {
        const name = label === 'Company' ? application.companyName : `${application.firstName} ${application.lastName}`;
        alreadyAssignedList.push(`"${name}" (${label})`);
      }
    }

    if (alreadyAssignedList.length > 0) {
      return res.status(400).json({
        success: false,
        message: `The following application(s) are already assigned: ${alreadyAssignedList.join(', ')}. Please revoke their assignments first.`
      });
    }

    for (const item of assignments) {
      const { id, type } = item;
      let model;
      let label;
      if (type === 'partner' || type === 'partners' || type === 'freelancer' || type === 'freelancers') {
        model = StaffingPartner;
        label = (type === 'freelancer' || type === 'freelancers') ? 'Freelancer' : 'Talent Partner';
      } else if (type === 'company' || type === 'companies') {
        model = Company;
        label = 'Company';
      } else {
        continue;
      }

      const application = await model.findById(id);
      if (application) {
        application.assignedTo = subAdmin._id;
        await application.save();

        const nameOrFirm = label === 'Company' ? application.companyName : `${application.firmName} (${application.firstName} ${application.lastName})`;

        // Log audit
        await auditService.log({
          actor: req.user._id,
          actorRole: req.user.role,
          actorEmail: req.user.email,
          action: 'APPLICATION_ASSIGNED',
          entityType: label === 'Company' ? 'Company' : 'StaffingPartner',
          entityId: application._id,
          description: `${label} verification application assigned to sub-admin ${subAdmin.email} via bulk assignment (Name/Firm: ${nameOrFirm})`,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent']
        });

        // Send notification
        await notificationEngine.send({
          recipientId: subAdmin._id,
          type: 'APPLICATION_ASSIGNED',
          title: `${label} Application assigned: "${label === 'Company' ? application.companyName : (application.firstName + ' ' + application.lastName)}"`,
          message: `You have been assigned to verify the registration application for ${label}: "${label === 'Company' ? application.companyName : (application.firstName + ' ' + application.lastName)}".`,
          data: {
            entityType: label === 'Company' ? 'Company' : 'StaffingPartner',
            entityId: application._id,
            actionUrl: `/admin/pending-verification/${type}/${application._id}`
          },
          channels: { inApp: true, email: true },
          priority: 'high'
        });
      }
    }

    res.json({
      success: true,
      message: `Successfully assigned ${assignments.length} applications to ${subAdmin.email}`
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Failed bulk application assignment'
    });
  }
};

// @desc    Bulk revoke verification assignments
// @route   POST /api/admin/verifications/bulk-revoke
exports.bulkRevokeVerificationAssignment = async (req, res) => {
  try {
    const { assignments } = req.body; // assignments is an array of { id, type }

    // Only main admin can bulk revoke
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Only main admin can bulk revoke assignments'
      });
    }

    if (!assignments || !Array.isArray(assignments) || assignments.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No assignments provided'
      });
    }

    for (const item of assignments) {
      const { id, type } = item;
      let model;
      let label;
      if (type === 'partner' || type === 'partners' || type === 'freelancer' || type === 'freelancers') {
        model = StaffingPartner;
        label = (type === 'freelancer' || type === 'freelancers') ? 'Freelancer' : 'Talent Partner';
      } else if (type === 'company' || type === 'companies') {
        model = Company;
        label = 'Company';
      } else {
        continue;
      }

      const application = await model.findById(id).populate('assignedTo', 'email');
      if (application) {
        const previousAssignee = application.assignedTo;
        application.assignedTo = null;
        await application.save();

        const nameOrFirm = label === 'Company' ? application.companyName : `${application.firmName} (${application.firstName} ${application.lastName})`;

        // Log audit
        await auditService.log({
          actor: req.user._id,
          actorRole: req.user.role,
          actorEmail: req.user.email,
          action: 'APPLICATION_ASSIGNMENT_REVOKED',
          entityType: label === 'Company' ? 'Company' : 'StaffingPartner',
          entityId: application._id,
          description: `${label} verification application assignment revoked for sub-admin ${previousAssignee ? previousAssignee.email : 'N/A'} via bulk revocation (Name/Firm: ${nameOrFirm})`,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent']
        });
      }
    }

    res.json({
      success: true,
      message: `Successfully revoked assignment for ${assignments.length} applications`
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Failed bulk application revocation'
    });
  }
};

// ADMIN: Assign a shortlisted candidate to a slot (on behalf of talent partner/candidate)
// POST /api/admin/jobs/:jobId/interview-slots/:slotId/assign
exports.adminAssignCandidateToSlot = async (req, res) => {
  try {
    const { candidateId, sendConsent = true } = req.body;
    const Candidate = require('../models/Candidate');
    const InterviewSlot = require('../models/InterviewSlot');
    const { transition, ACTIONS } = require('../services/pipelineStateMachine');

    if (!candidateId) {
      return res.status(400).json({ success: false, message: 'Please provide candidateId' });
    }

    const candidate = await Candidate.findById(candidateId).populate('job submittedBy');
    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Candidate not found' });
    }

    const jobRefId = candidate.job?._id ? candidate.job._id.toString() : candidate.job.toString();
    if (jobRefId !== req.params.jobId) {
      return res.status(400).json({ success: false, message: 'Candidate is not applied for this job' });
    }

    const allowedStatuses = [
      'CLIENT_SCREEN_SELECT',
      'SHORTLISTED',
      'SLOTS_PUBLISHED',
      'SLOTS_NOT_PUBLISHED',
      'RESCHEDULE_REQUESTED',
      'SLOT_ASSIGNED',
      'SLOT_DETAILS_SHARED',
      'INTERVIEW_CONDUCTED',
      'INTERVIEWED',
      'ROUND_SELECTED_NEXT',
      'ROUND_SELECTED_DIRECT_HR',
      'HR_ROUND_PENDING',
      'HR_SELECTED'
    ];
    const REJECTED_STATUSES = [
      'CLIENT_SCREEN_REJECT',
      'REJECTED',
      'ROUND_REJECTED',
      'HR_REJECTED',
      'S1_SCREEN_REJECT',
      'S1_REJECTED',
      'ASSESSMENT_FAILED',
      'CANDIDATE_DROP',
      'WITHDRAWN',
      'OFFER_REJECTED',
      'CONSENT_DENIED'
    ];
    if (REJECTED_STATUSES.includes(candidate.status)) {
      return res.status(400).json({
        success: false,
        message: `Candidate ${candidate.firstName} ${candidate.lastName} is rejected/dropped and cannot be assigned to an interview slot.`
      });
    }

    if (
      candidate.status === 'CONSENT_DENIED' ||
      candidate.whatsappConsent?.status === 'DENIED' ||
      candidate.consent?.consentStatus === 'DENIED' ||
      ((candidate.status === 'CONSENT_PENDING' || candidate.status === 'CONSENT_SENT' || candidate.status === 'DRAFT') && candidate.status !== 'CLIENT_SCREEN_SELECT')
    ) {
      return res.status(400).json({
        success: false,
        message: `Candidate ${candidate.firstName} ${candidate.lastName} is pending consent or consent denied and cannot be assigned to an interview slot.`
      });
    }

    if (!allowedStatuses.includes(candidate.status)) {
      return res.status(400).json({ success: false, message: `Candidate current status: ${candidate.status} does not allow assignment.` });
    }

    if (candidate.assignedSlot && candidate.assignedSlot.toString() === req.params.slotId) {
      return res.status(400).json({ success: false, message: 'Candidate is already assigned to this interview slot.' });
    }

    const slot = await InterviewSlot.findById(req.params.slotId);
    if (!slot) {
      return res.status(404).json({ success: false, message: 'Interview slot not found' });
    }
    if (slot.status !== 'ACTIVE') {
      return res.status(400).json({ success: false, message: 'Selected slot is not active' });
    }
    if (slot.availableSpots <= 0) {
      return res.status(400).json({ success: false, message: 'Selected slot is fully booked' });
    }

    const getActiveRoundInfoLocal = (cand) => {
      const status = cand.status;
      if (status === 'REJECTED') return null;
      for (let i = 0; i < cand.rounds.length; i++) {
        const r = cand.rounds[i];
        const L_STATES = [
          'SLOTS_NOT_PUBLISHED',
          'SLOTS_PUBLISHED',
          'SLOT_ASSIGNED',
          'RESCHEDULE_REQUESTED',
          'SLOT_DETAILS_SHARED',
          'INTERVIEW_CONDUCTED',
          'INTERVIEWED',
          'ROUND_SELECTED_NEXT',
          'ROUND_SELECTED_DIRECT_HR',
          'HR_ROUND_PENDING',
          'ROUND_ON_HOLD'
        ];
        if (L_STATES.includes(r.status)) return { index: i, round: r };
      }
      for (let i = 0; i < cand.rounds.length; i++) {
        const r = cand.rounds[i];
        if (r.status !== 'PASSED' && r.status !== 'REJECTED') return { index: i, round: r };
      }
      return null;
    };

    // ── STRICT PREVENT REGRESSION: Find candidate's current uncleared active round index ──
    const getCurrentActiveRoundIndex = (cand) => {
      if (!cand.rounds || cand.rounds.length === 0) return 0;
      for (let i = 0; i < cand.rounds.length; i++) {
        const r = cand.rounds[i];
        const isCleared = r.status === 'PASSED' || r.status === 'ROUND_SELECTED_NEXT' || r.status === 'ROUND_SELECTED_DIRECT_HR' ||
          r.outcome?.decision === 'SELECTED_NEXT_ROUND' || r.outcome?.decision === 'SELECTED_DIRECT_HR' || r.outcome?.decision === 'SKIPPED_TO_HR';
        if (!isCleared) {
          return i;
        }
      }
      return cand.rounds.length - 1;
    };

    const currentActiveIndex = getCurrentActiveRoundIndex(candidate);

    // ── Find target slot round index ──
    let targetSlotIndex = -1;
    if (slot.roundType && candidate.rounds && candidate.rounds.length > 0) {
      const sType = slot.roundType.trim().toLowerCase();
      const validHrNames = ['hr', 'hr round', 'hr_round', 'human resource', 'human resource round'];
      const isSlotHr = validHrNames.includes(sType);

      targetSlotIndex = candidate.rounds.findIndex(r => {
        const rName = (r.roundType || '').trim().toLowerCase();
        if (isSlotHr) return validHrNames.includes(rName);
        return rName === sType;
      });
    }

    if (targetSlotIndex === -1 && (!slot.roundType || slot.roundType === '')) {
      targetSlotIndex = 0;
    }

    // ── STRICT BLOCK 1: Prevent assigning candidate to an earlier cleared round index ──
    if (targetSlotIndex !== -1 && targetSlotIndex < currentActiveIndex) {
      const clearedRoundName = candidate.rounds[targetSlotIndex]?.roundType || `Round ${targetSlotIndex + 1}`;
      const currentRoundName = candidate.rounds[currentActiveIndex]?.roundType || `Round ${currentActiveIndex + 1}`;
      return res.status(400).json({
        success: false,
        message: `Candidate has already cleared ${clearedRoundName} and is shortlisted for ${currentRoundName}. Assignment to previous rounds is strictly forbidden.`
      });
    }

    // ── Set activeRoundInfo ──
    let activeRoundInfo = null;
    if (targetSlotIndex !== -1 && candidate.rounds[targetSlotIndex]) {
      activeRoundInfo = { index: targetSlotIndex, round: candidate.rounds[targetSlotIndex] };
    } else {
      activeRoundInfo = { index: currentActiveIndex, round: candidate.rounds[currentActiveIndex] || candidate.rounds[0] };
    }

    if (!activeRoundInfo) {
      return res.status(400).json({ success: false, message: 'Could not determine active pipeline round for assignment' });
    }

    // ── STRICT BLOCK 2: Prevent assigning candidate to PASSED or REJECTED round ──
    if (activeRoundInfo.round) {
      const rStatus = activeRoundInfo.round.status;
      if (rStatus === 'PASSED' || rStatus === 'ROUND_SELECTED_NEXT' || rStatus === 'ROUND_SELECTED_DIRECT_HR' ||
          activeRoundInfo.round.outcome?.decision === 'SELECTED_NEXT_ROUND' || activeRoundInfo.round.outcome?.decision === 'SELECTED_DIRECT_HR' || activeRoundInfo.round.outcome?.decision === 'SKIPPED_TO_HR') {
        return res.status(400).json({
          success: false,
          message: `Candidate has already cleared/passed the "${activeRoundInfo.round.roundType}" round and cannot be assigned to a slot for it.`
        });
      }
      if (rStatus === 'REJECTED') {
        return res.status(400).json({
          success: false,
          message: `Candidate was rejected in the "${activeRoundInfo.round.roundType}" round and cannot be assigned to a slot for it.`
        });
      }
    }

    // ── STRICT BLOCK 3: Prevent slot rescheduling if candidate consent is confirmed OR interview is completed ──
    const isReschedule = !!(candidate.assignedSlot && candidate.assignedSlot.toString() !== req.params.slotId);
    if (isReschedule) {
      if (candidate.interviewConfig?.candidateResponse === 'ACCEPTED' || candidate.interviewConfig?.candidateResponse === 'CONFIRMED') {
        return res.status(400).json({
          success: false,
          message: 'Candidate has already confirmed consent for their slot. Slot change is locked after candidate consent is confirmed.'
        });
      }
      if (candidate.status === 'INTERVIEW_CONDUCTED' || candidate.status === 'INTERVIEWED') {
        return res.status(400).json({
          success: false,
          message: 'Interview is already completed for this candidate. Cannot change slot after interview completion.'
        });
      }
    }
    if (isReschedule) {
      try {
        const oldSlot = await InterviewSlot.findById(candidate.assignedSlot);
        if (oldSlot) {
          const initialCount = oldSlot.bookedCandidates.length;
          oldSlot.bookedCandidates = oldSlot.bookedCandidates.filter(
            b => b.candidate && b.candidate.toString() !== candidate._id.toString()
          );
          const removedCount = initialCount - oldSlot.bookedCandidates.length;
          oldSlot.availableSpots += (removedCount > 0 ? removedCount : 1);
          if (oldSlot.status === 'FULL') oldSlot.status = 'ACTIVE';
          await oldSlot.save();
        }
      } catch (oldSlotErr) {
        console.warn('[ADMIN ASSIGN] Failed to release old slot during reschedule:', oldSlotErr.message);
      }
    }

    const partnerId = candidate.submittedBy ? (candidate.submittedBy._id || candidate.submittedBy) : (candidate.partner ? (candidate.partner._id || candidate.partner) : null);

    // ── Book new slot ──
    slot.bookedCandidates.push({
      candidate: candidate._id,
      partner: partnerId,
      bookedAt: new Date(),
      bookingStatus: 'BOOKED',
    });

    slot.availableSpots -= 1;
    if (slot.availableSpots === 0) slot.status = 'FULL';
    await slot.save();

    // ── Update candidate ──
    candidate.assignedSlot = slot._id;
    const oldStatus = candidate.status;

    if (oldStatus === 'SLOTS_PUBLISHED') {
      const fsmResult = transition({
        currentState: oldStatus,
        action: ACTIONS.BOOK_SLOT,
        role: 'admin',
      });
      if (fsmResult.ok) {
        candidate.status = fsmResult.nextState;
      } else {
        candidate.status = 'SLOT_DETAILS_SHARED';
      }
    } else if (oldStatus === 'RESCHEDULE_REQUESTED' || isReschedule) {
      const fsmResult = transition({
        currentState: oldStatus === 'SLOT_DETAILS_SHARED' ? 'RESCHEDULE_REQUESTED' : oldStatus,
        action: ACTIONS.CONFIRM_RESCHEDULE,
        role: 'admin',
      });
      if (fsmResult.ok) {
        candidate.status = fsmResult.nextState;
      } else {
        candidate.status = 'SLOT_DETAILS_SHARED';
      }
    } else {
      candidate.status = 'SLOT_DETAILS_SHARED';
    }

    const crypto = require('crypto');
    const confirmationToken = crypto.randomBytes(32).toString('hex');
    const detailsVal = slot.interviewDetails || '';

    if (activeRoundInfo) {
      const { round } = activeRoundInfo;
      round.status = candidate.status;
      if (oldStatus === 'RESCHEDULE_REQUESTED' && round.rescheduleRequest) {
        round.rescheduleRequest.status = 'ACCEPTED';
        round.rescheduleRequest.selectedSlotId = slot._id;
        round.rescheduleRequest.actionedAt = new Date();
        round.rescheduleRequest.actionedBy = req.user._id;
      }
      round.slots = [{
        date: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
        timezone: slot.timezone || 'Asia/Kolkata',
        mode: slot.interviewMode === 'Face-to-Face' ? 'FACE_TO_FACE' : 'VIRTUAL',
        interviewerName: slot.interviewerName || '',
        capacity: 1,
        bookedBy: partnerId,
        bookedAt: new Date(),
        details: {
          meetingLink: slot.interviewMode === 'Virtual' ? detailsVal : '',
          address: slot.interviewMode === 'Face-to-Face' ? detailsVal : '',
          pointOfContact: {
            name: slot.interviewerName || '',
            phone: '',
            email: ''
          }
        }
      }];
    }

    candidate.interviewConfig = {
      mode: slot.interviewMode === 'Face-to-Face' ? 'Face-to-Face' : 'Virtual',
      details: detailsVal,
      interviewer: slot.interviewerName || '',
      isConfirmedByCompany: true,
      confirmedAt: new Date(),
      confirmationToken,
      candidateResponse: 'PENDING'
    };

    candidate.interviews.push({
      round: candidate.interviews.length + 1,
      slot: slot._id,
      scheduledAt: slot.date,
      type: slot.interviewMode === 'Face-to-Face' ? 'Face-to-Face' : 'Video',
      result: 'PENDING'
    });

    candidate.statusHistory.push({
      status: candidate.status,
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: `Admin booked interview slot on ${new Date(slot.date).toDateString()} ${slot.startTime} - ${slot.endTime} (on behalf of candidate/talent partner)`
    });

    candidate.auditTrail = candidate.auditTrail || [];
    candidate.auditTrail.push({
      actorId: req.user._id,
      actorRole: req.user.role || 'admin',
      action: ACTIONS.BOOK_SLOT,
      fromState: oldStatus,
      toState: candidate.status,
      reason: 'Admin booked interview slot on behalf of talent partner/candidate',
      roundIndex: activeRoundInfo.index,
      timestamp: new Date()
    });

    await candidate.save();

    // Trigger WhatsApp & Email consent notifications asynchronously
    const notifyCandidate = async () => {
      try {
        const Company = require('../models/Company');
        const companyDoc = await Company.findById(candidate.company);
        const companyName = companyDoc ? companyDoc.companyName : 'Syncro1 Employer';

        const interviewDateStr = new Date(slot.date).toLocaleDateString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
        });

        const mode = slot.interviewMode === 'Virtual' ? 'Online' : 'Offline';
        const detailsStr = slot.interviewDetails || '';
        const interviewer = slot.interviewerName || 'Hiring Team';

        const whatsappService = require('../services/whatsappService');
        const emailService = require('../services/emailService');
        const token = confirmationToken;

        if (candidate.mobile) {
          await whatsappService.sendInterviewInvitation(
            candidate.mobile,
            candidate.firstName,
            companyName,
            interviewDateStr,
            slot.startTime,
            candidate.job?.title || 'Job Interview',
            mode,
            detailsStr,
            interviewer,
            token
          );
        }

        if (candidate.email) {
          const jobTitle = candidate.job?.title || 'Job Application';
          const mailSubject = `Interview Scheduled: ${jobTitle}`;
          const confirmUrl = `https://syncro1.com/interview-confirmation?token=${token}&action=agree`;
          const declineUrl = `https://syncro1.com/interview-confirmation?token=${token}&action=disagree`;

          const mailHtml = `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333; line-height: 1.6;">
              <h2 style="color: #2563eb;">Interview Scheduled for ${jobTitle}</h2>
              <p>Dear ${candidate.firstName},</p>
              <p>Your interview for <strong>${jobTitle}</strong> at <strong>${companyName}</strong> has been scheduled by our recruitment team.</p>
              <div style="background-color: #f3f4f6; padding: 16px; border-radius: 8px; margin: 20px 0;">
                <p style="margin: 4px 0;"><strong>Date:</strong> ${interviewDateStr}</p>
                <p style="margin: 4px 0;"><strong>Time:</strong> ${slot.startTime} - ${slot.endTime}</p>
                <p style="margin: 4px 0;"><strong>Mode:</strong> ${slot.interviewMode}</p>
                ${slot.interviewerName ? `<p style="margin: 4px 0;"><strong>Interviewer:</strong> ${slot.interviewerName}</p>` : ''}
                ${detailsStr ? `<p style="margin: 4px 0;"><strong>Details / Meeting Link:</strong> ${detailsStr}</p>` : ''}
              </div>
              <p>Please confirm your availability by clicking one of the options below:</p>
              <div style="margin: 25px 0;">
                <a href="${confirmUrl}" style="background-color: #16a34a; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; margin-right: 10px; display: inline-block;">Accept & Confirm Attendance</a>
                <a href="${declineUrl}" style="background-color: #dc2626; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Decline / Request Reschedule</a>
              </div>
              <p>Best regards,<br/>Recruitment Team</p>
            </div>
          `;
          await emailService.sendEmail({ to: candidate.email, subject: mailSubject, html: mailHtml });
        }
      } catch (err) {
        console.error('[ADMIN ASSIGN] Notification error:', err.message);
      }
    };
    const shouldSendConsent = sendConsent !== false && sendConsent !== 'false';
    if (shouldSendConsent) {
      notifyCandidate();
    } else {
      console.log(`[ADMIN ASSIGN] sendConsent is false for candidate ${candidate._id}, skipping candidate consent notification.`);
    }

    res.json({
      success: true,
      message: 'Candidate assigned to interview slot successfully',
      data: { candidate, slot }
    });
  } catch (error) {
    console.error('Admin assign candidate to slot error:', error);
    res.status(500).json({ success: false, message: 'Failed to assign candidate to slot', error: error.message });
  }
};

// ADMIN: Remove candidate from an interview slot
// DELETE /api/admin/jobs/:jobId/interview-slots/:slotId/assign/:candidateId
exports.adminRemoveCandidateFromSlot = async (req, res) => {
  try {
    const Candidate = require('../models/Candidate');
    const InterviewSlot = require('../models/InterviewSlot');

    const slot = await InterviewSlot.findOne({
      _id: req.params.slotId,
      job: req.params.jobId,
    });

    if (!slot) {
      return res.status(404).json({ success: false, message: 'Slot not found' });
    }

    const initialCount = slot.bookedCandidates.length;
    slot.bookedCandidates = slot.bookedCandidates.filter(
      (b) => b.candidate && b.candidate.toString() !== req.params.candidateId
    );

    const removedCount = initialCount - slot.bookedCandidates.length;
    if (removedCount === 0) {
      return res.status(404).json({ success: false, message: 'Candidate booking not found in this slot' });
    }

    slot.availableSpots += removedCount;
    if (slot.status === 'FULL') {
      slot.status = 'ACTIVE';
    }
    await slot.save();

    const candidate = await Candidate.findById(req.params.candidateId);
    if (candidate) {
      if (candidate.assignedSlot && candidate.assignedSlot.toString() === slot._id.toString()) {
        candidate.assignedSlot = null;
        candidate.status = 'SHORTLISTED';
      }
      candidate.statusHistory.push({
        status: candidate.status,
        changedBy: req.user._id,
        changedAt: new Date(),
        notes: `Admin unassigned candidate from slot on ${new Date(slot.date).toDateString()} ${slot.startTime}`
      });
      await candidate.save();
    }

    res.json({ success: true, message: 'Candidate removed from slot successfully' });
  } catch (error) {
    console.error('Admin remove candidate from slot error:', error);
    res.status(500).json({ success: false, message: 'Failed to remove candidate from slot', error: error.message });
  }
};
// @desc   Get screening questions for a job (admin side)
// @route  GET /api/admin/jobs/:jobId/screening-questions
// @access Admin / SubAdmin
exports.getJobScreeningQuestionsForAdmin = async (req, res) => {
  try {
    const { jobId } = req.params;
    const ScreeningQuestion = require('../models/ScreeningQuestion');
    const questions = await ScreeningQuestion.find({ job: jobId }).sort({ order: 1 });
    return res.json({
      success: true,
      data: { questions, hasQuestions: questions.length > 0 }
    });
  } catch (error) {
    console.error('getJobScreeningQuestionsForAdmin error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch screening questions', error: error.message });
  }
};

// @desc    Set or update report tracker configuration for a job (admin side)
// @route   PATCH /api/admin/jobs/:jobId/report-tracker
// @access  Admin / SubAdmin
exports.updateJobReportTrackerByAdmin = async (req, res) => {
  try {
    const jobId = req.params.jobId || req.params.id;
    const Job = require('../models/Job');
    const job = await Job.findById(jobId);

    if (!job) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    const { reportType, selectedFields, selectedFilters, templateId, templateName, clear } = req.body || {};

    if (clear === true || reportType === null) {
      job.reportTracker = null;
    } else {
      job.reportTracker = {
        reportType: reportType || 'JOB_WITH_CANDIDATES',
        selectedFields: Array.isArray(selectedFields) ? selectedFields : [],
        selectedFilters: selectedFilters || {},
        templateId: templateId || null,
        templateName: templateName || (job.uniqueId ? `${job.uniqueId} Tracker` : 'Job Tracker'),
        updatedAt: new Date()
      };
    }

    await job.save();

    return res.json({
      success: true,
      message: 'Excel column sequence saved successfully',
      data: {
        reportTracker: job.reportTracker,
        job
      }
    });
  } catch (error) {
    console.error('updateJobReportTrackerByAdmin error:', error);
    res.status(500).json({ success: false, message: 'Failed to update report tracker', error: error.message });
  }
};

// @desc    Get report tracker configuration for a job (admin side)
// @route   GET /api/admin/jobs/:jobId/report-tracker
// @access  Admin / SubAdmin
exports.getJobReportTrackerByAdmin = async (req, res) => {
  try {
    const jobId = req.params.jobId || req.params.id;
    const Job = require('../models/Job');
    const job = await Job.findById(jobId).select('reportTracker title uniqueId');

    if (!job) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    return res.json({
      success: true,
      data: {
        reportTracker: job.reportTracker || null
      }
    });
  } catch (error) {
    console.error('getJobReportTrackerByAdmin error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch report tracker', error: error.message });
  }
};

/* =========================================================================
   ADMIN INTEGRATION OVERSIGHT
========================================================================= */

const IntegrationModel = require('../models/Integration');
const ApiClientModel = require('../models/ApiClient');
const WebhookEndpointModel = require('../models/WebhookEndpoint');
const WebhookDeliveryModel = require('../models/WebhookDelivery');
const ApiLogModel = require('../models/ApiLog');

/**
 * @desc    Get all integrations across companies
 * @route   GET /api/admin/integrations
 * @access  Admin / SubAdmin
 */
exports.getAllIntegrations = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const query = {};
    if (req.query.status) {
      query.status = req.query.status.toUpperCase();
    }

    const [integrations, total] = await Promise.all([
      IntegrationModel.find(query)
        .populate('company_id', 'companyName location logo industry website')
        .populate('user_id', 'firstName lastName email')
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit),
      IntegrationModel.countDocuments(query)
    ]);

    // Enhance each integration with active keys and webhook counts
    const enhanced = await Promise.all(
      integrations.map(async (item) => {
        const [activeKeys, webhooksCount, totalApiCalls] = await Promise.all([
          ApiClientModel.countDocuments({ company_id: item.company_id?._id, status: 'ACTIVE' }),
          WebhookEndpointModel.countDocuments({ company_id: item.company_id?._id }),
          ApiLogModel.countDocuments({ company_id: item.company_id?._id })
        ]);
        return {
          ...item.toObject(),
          active_keys_count: activeKeys,
          webhooks_count: webhooksCount,
          total_api_calls: totalApiCalls
        };
      })
    );

    return res.json({
      success: true,
      data: {
        integrations: enhanced,
        pagination: {
          current: page,
          pages: Math.ceil(total / limit) || 1,
          total,
          limit
        }
      }
    });
  } catch (error) {
    console.error('getAllIntegrations error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch integrations', error: error.message });
  }
};

/**
 * @desc    Get single integration detail
 * @route   GET /api/admin/integrations/:id
 * @access  Admin / SubAdmin
 */
exports.getIntegrationDetail = async (req, res) => {
  try {
    const integration = await IntegrationModel.findById(req.params.id)
      .populate('company_id', 'companyName legalName location logo industry website contact')
      .populate('user_id', 'firstName lastName email');

    if (!integration) {
      return res.status(404).json({ success: false, message: 'Integration not found' });
    }

    const companyId = integration.company_id?._id;

    const [apiKeys, webhooks, recentLogs, recentDeliveries] = await Promise.all([
      ApiClientModel.find({ company_id: companyId }).select('client_id label scopes status last_used_at created_at').sort({ created_at: -1 }),
      WebhookEndpointModel.find({ company_id: companyId }).sort({ created_at: -1 }),
      ApiLogModel.find({ company_id: companyId }).sort({ created_at: -1 }).limit(10),
      WebhookDeliveryModel.find({ company_id: companyId }).sort({ created_at: -1 }).limit(10)
    ]);

    return res.json({
      success: true,
      data: {
        integration,
        api_keys: apiKeys,
        webhooks,
        recent_logs: recentLogs,
        recent_deliveries: recentDeliveries
      }
    });
  } catch (error) {
    console.error('getIntegrationDetail error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch integration detail', error: error.message });
  }
};

/**
 * @desc    Update integration status (ACTIVE, SUSPENDED, INACTIVE)
 * @route   PUT /api/admin/integrations/:id/status
 * @access  Admin / SubAdmin
 */
exports.updateIntegrationStatus = async (req, res) => {
  try {
    const { status, reason } = req.body;
    if (!['ACTIVE', 'SUSPENDED', 'INACTIVE'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const integration = await IntegrationModel.findById(req.params.id);
    if (!integration) {
      return res.status(404).json({ success: false, message: 'Integration not found' });
    }

    integration.status = status;
    if (reason) {
      integration.suspended_reason = reason;
    }
    await integration.save();

    return res.json({
      success: true,
      message: `Integration status updated to ${status}`,
      data: { integration }
    });
  } catch (error) {
    console.error('updateIntegrationStatus error:', error);
    res.status(500).json({ success: false, message: 'Failed to update integration status', error: error.message });
  }
};

// ============================================================
// ADMIN ACTIONS FOR TAGGED INTERVIEW SLOTS
// ============================================================

// Helper to get active round info for candidate
const getCandidateActiveRound = (c) => {
  const status = c.status;
  if (['SHORTLISTED', 'REJECTED', 'ROUND_REJECTED', 'ASSESSMENT_FAILED', 'CANDIDATE_DROP'].includes(status)) return null;
  const hrStates = ['HR_ROUND_PENDING', 'HR_SELECTED', 'HR_REJECTED', 'HR_ON_HOLD'];
  if (hrStates.includes(status)) {
    const idx = (c.rounds || []).findIndex(r => r.roundType === 'HR_ROUND');
    if (idx !== -1) return { index: idx, round: c.rounds[idx] };
  }
  for (let i = 0; i < (c.rounds || []).length; i++) {
    const r = c.rounds[i];
    const L_STATES = [
      'SLOTS_NOT_PUBLISHED',
      'SLOTS_PUBLISHED',
      'SLOT_ASSIGNED',
      'RESCHEDULE_REQUESTED',
      'SLOT_DETAILS_SHARED',
      'INTERVIEW_CONDUCTED',
      'ROUND_ON_HOLD'
    ];
    if (L_STATES.includes(r.status)) return { index: i, round: r };
  }
  return null;
};

/**
 * @desc    Admin: Confirm pre-allotted tagged slot & send consent to candidate
 * @route   POST /api/admin/jobs/:jobId/tagged-slot/confirm
 * @access  Admin / SubAdmin
 */
exports.adminConfirmTaggedSlot = async (req, res) => {
  try {
    const { candidateId, slotId } = req.body;
    if (!candidateId) {
      return res.status(400).json({ success: false, message: 'candidateId is required' });
    }

    const Candidate = require('../models/Candidate');
    const InterviewSlot = require('../models/InterviewSlot');
    const crypto = require('crypto');

    const candidate = await Candidate.findOne({
      _id: candidateId,
      job: req.params.jobId
    }).populate('job company');

    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Candidate not found for this job' });
    }

    const targetSlotId = slotId || candidate.assignedSlot;
    if (!targetSlotId) {
      return res.status(400).json({ success: false, message: 'Candidate does not have an assigned slot' });
    }

    const slot = await InterviewSlot.findById(targetSlotId);
    if (!slot) {
      return res.status(404).json({ success: false, message: 'Interview slot not found' });
    }

    const confirmationToken = crypto.randomBytes(32).toString('hex');
    const detailsVal = slot.interviewDetails || '';

    candidate.assignedSlot = slot._id;
    const oldStatus = candidate.status;
    candidate.status = 'SLOT_DETAILS_SHARED';

    const activeInfo = getCandidateActiveRound(candidate);
    if (activeInfo) {
      const { round } = activeInfo;
      round.status = 'SLOT_DETAILS_SHARED';
      round.slots = [{
        date: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
        timezone: slot.timezone || 'Asia/Kolkata',
        mode: slot.interviewMode === 'Face-to-Face' ? 'FACE_TO_FACE' : 'VIRTUAL',
        interviewerName: slot.interviewerName || '',
        capacity: 1,
        bookedBy: candidate.submittedBy,
        bookedAt: new Date(),
        details: {
          meetingLink: slot.interviewMode === 'Virtual' ? detailsVal : '',
          address: slot.interviewMode === 'Face-to-Face' ? detailsVal : '',
          pointOfContact: {
            name: slot.interviewerName || '',
            phone: '',
            email: ''
          }
        }
      }];
    }

    candidate.interviewConfig = {
      mode: slot.interviewMode === 'Face-to-Face' ? 'Face-to-Face' : 'Virtual',
      details: detailsVal,
      interviewer: slot.interviewerName || '',
      isConfirmedByCompany: true,
      confirmedAt: new Date(),
      confirmationToken,
      candidateResponse: 'PENDING'
    };

    candidate.statusHistory.push({
      status: 'SLOT_DETAILS_SHARED',
      changedBy: req.user._id,
      changedAt: new Date(),
      changedByRole: 'ADMIN',
      notes: `Admin confirmed allotted slot on ${new Date(slot.date).toDateString()} ${slot.startTime} - ${slot.endTime}. Interview consent sent to candidate.`,
      metadata: {
        slotId: slot._id,
        slotDate: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
      }
    });

    if (activeInfo) {
      candidate.auditTrail = candidate.auditTrail || [];
      candidate.auditTrail.push({
        actorId: req.user._id,
        actorRole: 'admin',
        action: 'CONFIRM_TAGGED_SLOT',
        fromState: oldStatus,
        toState: 'SLOT_DETAILS_SHARED',
        reason: `Admin confirmed allotted slot. Interview consent sent to candidate.`,
        roundIndex: activeInfo.index,
        timestamp: new Date()
      });
    }

    // Ensure slot's bookedCandidates contains candidate
    const isBooked = (slot.bookedCandidates || []).some(
      b => b.candidate && b.candidate.toString() === candidate._id.toString()
    );
    if (!isBooked) {
      slot.bookedCandidates = slot.bookedCandidates || [];
      slot.bookedCandidates.push({
        candidate: candidate._id,
        partner: candidate.submittedBy,
        bookedAt: new Date(),
        bookingStatus: 'BOOKED'
      });
      slot.availableSpots = 0;
      slot.status = 'FULL';
      await slot.save();
    }

    await candidate.save();

    // Trigger WhatsApp notification to candidate asynchronously
    const Company = require('../models/Company');
    const whatsappService = require('../services/whatsappService');
    const companyDoc = await Company.findById(candidate.company?._id || candidate.company);
    const companyName = companyDoc ? companyDoc.companyName : 'Syncro1 Employer';
    const interviewDateStr = new Date(slot.date).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    });

    try {
      await whatsappService.sendInterviewInvitation(
        candidate.mobile,
        candidate.firstName,
        companyName,
        interviewDateStr,
        slot.startTime,
        candidate.job?.title || 'Job Interview',
        slot.interviewMode === 'Virtual' ? 'Online' : 'Offline',
        detailsVal,
        slot.interviewerName || 'Hiring Team',
        confirmationToken
      );
    } catch (waErr) {
      console.warn('[ADMIN CONFIRM SLOT] WhatsApp error:', waErr.message);
    }

    res.json({
      success: true,
      message: 'Interview consent sent to candidate and slot confirmed successfully.',
      data: {
        candidateId: candidate._id,
        status: candidate.status,
        slotId: slot._id
      }
    });
  } catch (error) {
    console.error('[ADMIN] Confirm tagged slot error:', error);
    res.status(500).json({ success: false, message: 'Failed to confirm slot', error: error.message });
  }
};

/**
 * @desc    Admin: Candidate Reject / Drop - candidate does not want to proceed
 * @route   POST /api/admin/jobs/:jobId/tagged-slot/reject
 * @access  Admin / SubAdmin
 */
exports.adminRejectTaggedSlot = async (req, res) => {
  try {
    const { candidateId, slotId, reason } = req.body;
    if (!candidateId) {
      return res.status(400).json({ success: false, message: 'candidateId is required' });
    }
    if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
      return res.status(400).json({
        success: false,
        message: 'A rejection reason is mandatory (minimum 5 characters).'
      });
    }

    const Candidate = require('../models/Candidate');
    const InterviewSlot = require('../models/InterviewSlot');

    const candidate = await Candidate.findOne({
      _id: candidateId,
      job: req.params.jobId
    });

    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Candidate not found for this job' });
    }

    const targetSlotId = slotId || candidate.assignedSlot;
    if (targetSlotId) {
      const slot = await InterviewSlot.findById(targetSlotId);
      if (slot) {
        slot.bookedCandidates = (slot.bookedCandidates || []).filter(
          b => b.candidate && b.candidate.toString() !== candidate._id.toString()
        );
        slot.isTagged = false;
        slot.candidateId = null;
        slot.maxCandidates = slot.maxCandidates || 1;
        slot.availableSpots = slot.maxCandidates;
        slot.status = 'ACTIVE';
        slot.activityLogs = slot.activityLogs || [];
        slot.activityLogs.push({
          action: 'SLOT_OPENED_ON_REJECT',
          performedBy: req.user._id,
          performedByRole: 'admin',
          performedByName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || 'Admin',
          details: `Candidate ${candidate.firstName} ${candidate.lastName} was rejected by Admin. Slot opened to candidate pool. Reason: ${reason.trim()}`,
          timestamp: new Date()
        });
        await slot.save();
      }
    }

    const oldStatus = candidate.status;
    candidate.status = 'REJECTED';
    candidate.assignedSlot = null;
    candidate.rejectionReason = reason.trim();
    candidate.rejectionStage = 'INTERVIEW';

    // Update active round
    for (let i = 0; i < (candidate.rounds || []).length; i++) {
      const r = candidate.rounds[i];
      if (['SLOT_ASSIGNED', 'SLOTS_PUBLISHED', 'SLOTS_NOT_PUBLISHED', 'SLOT_DETAILS_SHARED', 'RESCHEDULE_REQUESTED'].includes(r.status)) {
        r.status = 'REJECTED';
        r.slots = [];
        break;
      }
    }

    candidate.statusHistory.push({
      status: 'REJECTED',
      changedBy: req.user._id,
      changedAt: new Date(),
      changedByRole: 'ADMIN',
      notes: reason.trim()
    });

    candidate.auditTrail = candidate.auditTrail || [];
    candidate.auditTrail.push({
      actorId: req.user._id,
      actorRole: 'admin',
      action: 'REJECT_CANDIDATE',
      fromState: oldStatus,
      toState: 'REJECTED',
      reason: reason.trim(),
      timestamp: new Date()
    });

    await candidate.save();

    res.json({
      success: true,
      message: 'Candidate rejected successfully and slot cancelled.',
      data: {
        candidateId: candidate._id,
        status: candidate.status
      }
    });
  } catch (error) {
    console.error('[ADMIN] Reject tagged slot error:', error);
    res.status(500).json({ success: false, message: 'Failed to reject slot', error: error.message });
  }
};

/**
 * @desc    Admin: Reschedule tagged candidate interview slot
 * @route   POST /api/admin/jobs/:jobId/tagged-slot/reschedule
 * @access  Admin / SubAdmin
 */
exports.adminRescheduleTaggedSlot = async (req, res) => {
  try {
    const { candidateId, slotId, reason, suggestedSlots } = req.body;
    if (!candidateId) {
      return res.status(400).json({ success: false, message: 'candidateId is required' });
    }
    if (!reason || reason.trim().length < 5) {
      return res.status(400).json({ success: false, message: 'Please provide a valid reason (min 5 characters) for rescheduling.' });
    }

    const slots = Array.isArray(suggestedSlots) ? suggestedSlots : [];
    if (slots.length > 2) {
      return res.status(400).json({ success: false, message: 'You can suggest at most 2 slots for rescheduling.' });
    }

    const Candidate = require('../models/Candidate');
    const InterviewSlot = require('../models/InterviewSlot');

    const candidate = await Candidate.findOne({
      _id: candidateId,
      job: req.params.jobId
    }).populate('job company');

    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Candidate not found for this job' });
    }

    const targetSlotId = slotId || candidate.assignedSlot;
    if (targetSlotId) {
      const slot = await InterviewSlot.findById(targetSlotId);
      if (slot) {
        slot.bookedCandidates = (slot.bookedCandidates || []).filter(
          b => b.candidate && b.candidate.toString() !== candidate._id.toString()
        );
        slot.isTagged = false;
        slot.candidateId = null;
        slot.maxCandidates = slot.maxCandidates || 1;
        slot.availableSpots = slot.maxCandidates;
        slot.status = 'ACTIVE';
        slot.activityLogs = slot.activityLogs || [];
        slot.activityLogs.push({
          action: 'RESCHEDULED_AND_OPENED',
          performedBy: req.user._id,
          performedByRole: req.user.role || 'admin',
          performedByName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || 'Admin',
          details: `Tagged candidate ${candidate.firstName} ${candidate.lastName} was rescheduled. Slot is now opened to other candidates in pool. Reason: ${reason.trim()}`,
          timestamp: new Date()
        });
        await slot.save();
      }
    }

    const oldStatus = candidate.status;
    candidate.status = 'RESCHEDULE_REQUESTED';
    candidate.assignedSlot = null;

    const activeInfo = getCandidateActiveRound(candidate);
    if (activeInfo) {
      activeInfo.round.slots = [];
      activeInfo.round.status = 'RESCHEDULE_REQUESTED';
      activeInfo.round.rescheduleRequest = {
        status: 'PENDING',
        requestedBy: 'ADMIN',
        reason: reason.trim(),
        requestedAt: new Date(),
        suggestedSlots: slots.map(s => ({
          slotId: s.slotId || s._id || s.id,
          date: s.date,
          startTime: s.startTime,
          endTime: s.endTime,
          timezone: s.timezone || 'Asia/Kolkata',
          mode: s.mode || 'VIRTUAL',
          interviewerName: s.interviewerName || ''
        }))
      };
    }

    candidate.statusHistory.push({
      status: 'RESCHEDULE_REQUESTED',
      changedBy: req.user._id,
      changedAt: new Date(),
      changedByRole: 'ADMIN',
      notes: `Reschedule requested by Admin. Reason: ${reason.trim()}`
    });

    candidate.auditTrail = candidate.auditTrail || [];
    candidate.auditTrail.push({
      actorId: req.user._id,
      actorRole: 'admin',
      action: 'REQUEST_RESCHEDULE',
      fromState: oldStatus,
      toState: 'RESCHEDULE_REQUESTED',
      reason: reason.trim(),
      roundIndex: activeInfo ? activeInfo.index : 0,
      timestamp: new Date()
    });

    await candidate.save();

    res.json({
      success: true,
      message: 'Reschedule requested successfully.',
      data: {
        candidateId: candidate._id,
        status: candidate.status
      }
    });
  } catch (error) {
    console.error('[ADMIN] Reschedule tagged slot error:', error);
    res.status(500).json({ success: false, message: 'Failed to reschedule slot', error: error.message });
  }
};


