// backend/controllers/staffingPartnerController.js
const mongoose = require('mongoose');
const StaffingPartner = require('../models/StaffingPartner');
const User = require('../models/User');
const Job = require('../models/Job');
const Candidate = require('../models/Candidate');
const ScreeningQuestion = require('../models/ScreeningQuestion');
const Company = require('../models/Company');
const duplicateDetection = require('../services/duplicateDetectionService');
const notificationEngine = require('../services/notificationEngine');
const jobAccessService = require('../services/jobAccessService');
const JobInterest = require('../models/JobInterest');
const InterviewSlot = require('../models/InterviewSlot');
const candidateQueueService = require('../services/candidateQueueService');
const whatsappService = require('../services/whatsappService');

// UIDAI Pehchaan Aadhaar verification switch. Off unless explicitly enabled, so
// a missing env var cannot block freelancer profile submission.
const AADHAAR_VERIFICATION_ENABLED =
  String(process.env.AADHAAR_VERIFICATION_ENABLED).toLowerCase() === 'true';
const notifyCRM = require('../utils/notifyCRM');
const auditService = require('../services/auditService');
const { transition, ACTIONS, PIPELINE_STATES } = require('../services/pipelineStateMachine');
const { phoneLookupVariants } = require('../utils/phone');

// ============================================================
// PROFILE ROUTES
// ============================================================

// @desc    Get Talent Partner Profile
// @route   GET /api/talent-partners/profile
exports.getProfile = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({
      user: partnerUserId
    }).populate('user', 'email mobile status emailVerified emailVerifiedAt mobileVerified');

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    // Self-healing migration for existing test accounts:
    // If user is in pre-onboarding / Step 1 and has not legitimately verified email via token, ensure emailVerified is false
    const isPreOnboarding = ['REGISTERED', 'TEMP_PASS_SENT', 'PASS_CHANGED'].includes(partner.user?.status) ||
      (!partner.profileCompletion?.basicInfo && partner.user?.status === 'ONBOARDING_UNDERPROGRESS');

    if (partner.user && isPreOnboarding && !partner.user.emailVerifiedAt && partner.user.emailVerified) {
      partner.user.emailVerified = false;
      await User.updateOne({ _id: partner.user._id }, { $set: { emailVerified: false } });
    }

    res.json({
      success: true,
      data: partner
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch profile',
      error: error.message
    });
  }
};

// @desc    Update Basic Info
// @route   PUT /api/talent-partners/profile/basic-info
exports.updateBasicInfo = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const {
      firstName,
      lastName,
      firmName,
      designation,
      linkedinProfile,
      city,
      state,
      email,
      mobile
    } = req.body;

    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // If email is not verified, allow updating it
    if (email && !user.emailVerified) {
      const normalizedEmail = email.toLowerCase().trim();
      if (normalizedEmail !== user.email) {
        const emailExists = await User.findOne({ email: normalizedEmail });
        if (emailExists) {
          return res.status(400).json({
            success: false,
            message: 'Email is already registered by another user'
          });
        }

        // Custom domain check: only one talent partner allowed per custom domain
        const domain = normalizedEmail.split('@')[1];
        const genericEmailDomains = new Set([
          'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com',
          'icloud.com', 'zoho.com', 'protonmail.com', 'yandex.com', 'proton.me',
          'mail.com', 'gmx.com', 'live.com', 'msn.com'
        ]);
        if (!genericEmailDomains.has(domain)) {
          const domainExists = await User.findOne({
            role: 'talent_partner',
            email: new RegExp(`@${domain}$`, 'i'),
            _id: { $ne: req.user._id }
          });
          if (domainExists) {
            return res.status(400).json({
              success: false,
              message: `The email domain ${domain} is already registered by another Talent partner.`
            });
          }
        }

        user.email = normalizedEmail;
      }
    }

    // If mobile/WhatsApp is not verified, allow updating it
    if (mobile && !user.mobileVerified) {
      const normalizedMobile = mobile.trim();
      if (normalizedMobile !== user.mobile) {
        // Variants so a number already held in E.164 by another account is still seen.
        const mobileExists = await User.findOne({
          mobile: { $in: phoneLookupVariants(normalizedMobile) },
          _id: { $ne: user._id },
        });
        if (mobileExists) {
          return res.status(400).json({
            success: false,
            message: 'Mobile/WhatsApp number is already registered by another user'
          });
        }
        user.mobile = normalizedMobile;
      }
    }

    await user.save();

    if (firstName) partner.firstName = firstName;
    if (lastName) partner.lastName = lastName;
    if (firmName) partner.firmName = firmName;
    if (designation) partner.designation = designation;
    else if (partner.partnerType === 'freelancer' && !partner.designation) {
      partner.designation = 'Freelancer';
    }
    if (linkedinProfile !== undefined) partner.linkedinProfile = linkedinProfile;
    if (city) partner.city = city;
    if (state) partner.state = state;

    const isBasicInfoComplete = Boolean(
      partner.firstName &&
      partner.lastName &&
      partner.firmName &&
      (partner.partnerType === 'freelancer' || partner.designation) &&
      partner.city &&
      partner.state &&
      user.emailVerified &&
      user.mobileVerified
    );

    partner.profileCompletion.basicInfo = isBasicInfoComplete;
    await partner.save();

    if (isBasicInfoComplete) {
      if (!partner.basicInfoCompletedAt) {
        partner.basicInfoCompletedAt = new Date();
        await partner.save();
      }
      if (['REGISTERED', 'TEMP_PASS_SENT', 'PASS_CHANGED', 'PROFILE_INCOMPLETE', 'ACTIVE'].includes(user.status)) {
        user.status = 'ONBOARDING_UNDERPROGRESS';
        await user.save();

        await auditService.log({
          actor: user._id,
          actorRole: user.role || 'talent_partner',
          actorEmail: user.email,
          action: 'ONBOARDING_UNDERPROGRESS',
          entityType: 'StaffingPartner',
          entityId: partner._id,
          description: `Basic Information completed, onboarding started with status ONBOARDING_UNDERPROGRESS`,
          after: { status: 'ONBOARDING_UNDERPROGRESS' },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent']
        });
      }
    }

    res.json({
      success: true,
      message: 'Basic info updated',
      data: partner
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Update failed',
      error: error.message
    });
  }
};

// @desc    Update Firm Details
// @route   PUT /api/talent-partners/profile/firm-details
exports.updateFirmDetails = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const {
      registeredName,
      tradeName,
      entityType,
      yearEstablished,
      website,
      registeredOfficeAddress,
      operatingAddress,
      panNumber,
      aadharNumber,
      gstNumber,
      cinNumber,
      llpinNumber,
      employeeCount
    } = req.body;

    let finalOperatingAddress = operatingAddress;
    if (operatingAddress?.sameAsRegistered && registeredOfficeAddress) {
      finalOperatingAddress = {
        ...registeredOfficeAddress,
        sameAsRegistered: true
      };
    }

    partner.firmDetails = {
      ...partner.firmDetails,
      registeredName,
      tradeName,
      entityType,
      yearEstablished,
      website,
      registeredOfficeAddress,
      operatingAddress: finalOperatingAddress,
      panNumber,
      aadharNumber,
      gstNumber,
      cinNumber,
      llpinNumber,
      employeeCount
    };

    partner.profileCompletion.firmDetails = true;
    await partner.save();

    res.json({
      success: true,
      message: 'Firm details updated',
      data: partner.firmDetails
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Update failed',
      error: error.message
    });
  }
};

// @desc    Update Syncro1 Competency
// @route   PUT /api/talent-partners/profile/Syncro1-competency
exports.updateSyncro1Competency = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    partner.Syncro1Competency = { ...partner.Syncro1Competency, ...req.body };
    partner.profileCompletion.Syncro1Competency = true;
    await partner.save();

    res.json({
      success: true,
      message: 'Syncro1 competency updated',
      data: partner.Syncro1Competency
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Update failed',
      error: error.message
    });
  }
};

// @desc    Update Geographic Reach
// @route   PUT /api/talent-partners/profile/geographic-reach
exports.updateGeographicReach = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    partner.geographicReach = { ...partner.geographicReach, ...req.body };
    partner.profileCompletion.geographicReach = true;
    await partner.save();

    res.json({
      success: true,
      message: 'Geographic reach updated',
      data: partner.geographicReach
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Update failed',
      error: error.message
    });
  }
};

// @desc    Update Compliance & Ethical Declarations
// @route   PUT /api/talent-partners/profile/compliance
exports.updateCompliance = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const { syncrotechAgreement, digitalSignature } = req.body;

    const ipAddress =
      req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    const timestamp = new Date();

    const requiredClauses = [
      'noCvRecycling',
      'noFakeProfiles',
      'noDoubleRepresentation',
      'vendorCodeOfConduct',
      'dataPrivacyPolicy',
      'candidateConsentPolicy',
      'nonCircumventionClause',
      'commissionPayoutTerms',
      'replacementBackoutLiability'
    ];

    const allAccepted = requiredClauses.every(
      clause => syncrotechAgreement && syncrotechAgreement[clause] === true
    );

    if (!allAccepted) {
      return res.status(400).json({
        success: false,
        message: 'All compliance clauses must be accepted',
        data: {
          required: requiredClauses,
          received: syncrotechAgreement
        }
      });
    }

    const complianceData = { syncrotechAgreement: {} };

    requiredClauses.forEach(clause => {
      complianceData.syncrotechAgreement[clause] = {
        accepted: true,
        acceptedAt: timestamp,
        acceptedIp: ipAddress
      };
    });

    complianceData.allClausesAccepted = true;
    complianceData.agreementAcceptedAt = timestamp;
    complianceData.agreementAcceptedIp = ipAddress;
    complianceData.digitalSignature = digitalSignature;
    complianceData.termsAccepted = true;
    complianceData.privacyPolicyAccepted = true;
    complianceData.cookiePolicyAccepted = true;
    complianceData.ndaSigned = true;
    complianceData.agreementSigned = true;
    complianceData.agreementSignedAt = timestamp;

    partner.compliance = complianceData;
    partner.profileCompletion.compliance = true;
    await partner.save();

    res.json({
      success: true,
      message: 'Compliance updated successfully',
      data: partner.compliance
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Update failed',
      error: error.message
    });
  }
};

// @desc    Update Commercial & Payout Details
// @route   PUT /api/talent-partners/profile/commercial-details
exports.updateCommercialDetails = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const {
      payoutEntityName,
      gstRegistration,
      tdsApplicable,
      bankAccountHolderName,
      bankName,
      accountNumber,
      ifscCode
    } = req.body;

    partner.commercialDetails = {
      ...partner.commercialDetails,
      payoutEntityName: payoutEntityName || bankAccountHolderName || partner.firmName || '',
      gstRegistration,
      tdsApplicable,
      bankAccountHolderName,
      bankName,
      accountNumber,
      ifscCode
    };

    partner.profileCompletion.commercialDetails = true;
    await partner.save();

    res.json({
      success: true,
      message: 'Commercial details updated successfully',
      data: partner.commercialDetails
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Update failed',
      error: error.message
    });
  }
};

// @desc    Update Team Access
// @route   PUT /api/talent-partners/profile/team-access
exports.updateTeamAccess = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    if (partner.verificationStatus !== 'APPROVED') {
      return res.status(403).json({
        success: false,
        message: 'Partner must be verified to manage team members'
      });
    }

    const { isTeamEnabled } = req.body;

    partner.teamAccess.isTeamEnabled = isTeamEnabled || false;
    await partner.save();

    res.json({
      success: true,
      message: 'Team access updated',
      data: partner.teamAccess
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Update failed',
      error: error.message
    });
  }
};

// @desc    Add Team Member
// @route   POST /api/talent-partners/profile/team-access/member
exports.addTeamMember = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    if (partner.verificationStatus !== 'APPROVED') {
      return res.status(403).json({
        success: false,
        message: 'Partner must be verified to add team members'
      });
    }

    const { name, email, mobile, role, permissions } = req.body;

    if (!name || !email) {
      return res.status(400).json({
        success: false,
        message: 'Name and email are required'
      });
    }

    const existingMember = partner.teamAccess.teamMembers.find(
      m => m.email === email
    );

    if (existingMember) {
      return res.status(400).json({
        success: false,
        message: 'Team member with this email already exists'
      });
    }

    partner.teamAccess.isTeamEnabled = true;
    partner.teamAccess.teamMembers.push({
      name,
      email,
      mobile,
      role: role || 'Recruiter',
      permissions: permissions || {
        canViewJobs: true,
        canSubmitCandidates: true,
        canViewEarnings: false,
        canManageTeam: false
      },
      addedAt: new Date(),
      isActive: true
    });

    await partner.save();

    res.json({
      success: true,
      message: 'Team member added successfully',
      data: partner.teamAccess
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to add team member',
      error: error.message
    });
  }
};

// @desc    Update Team Member
// @route   PUT /api/talent-partners/profile/team-access/member/:memberId
exports.updateTeamMember = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    if (partner.verificationStatus !== 'APPROVED') {
      return res.status(403).json({
        success: false,
        message: 'Partner must be verified to update team members'
      });
    }

    const { memberId } = req.params;
    const { name, email, mobile, role, permissions, isActive } = req.body;

    const memberIndex = partner.teamAccess.teamMembers.findIndex(
      m => m._id.toString() === memberId
    );

    if (memberIndex === -1) {
      return res.status(404).json({
        success: false,
        message: 'Team member not found'
      });
    }

    if (email) {
      const existingMember = partner.teamAccess.teamMembers.find(
        m => m.email === email && m._id.toString() !== memberId
      );

      if (existingMember) {
        return res.status(400).json({
          success: false,
          message: 'Another team member with this email already exists'
        });
      }
    }

    if (name) partner.teamAccess.teamMembers[memberIndex].name = name;
    if (email) partner.teamAccess.teamMembers[memberIndex].email = email;
    if (mobile) partner.teamAccess.teamMembers[memberIndex].mobile = mobile;
    if (role) partner.teamAccess.teamMembers[memberIndex].role = role;
    if (permissions) partner.teamAccess.teamMembers[memberIndex].permissions = permissions;
    if (typeof isActive === 'boolean') {
      partner.teamAccess.teamMembers[memberIndex].isActive = isActive;
    }

    await partner.save();

    res.json({
      success: true,
      message: 'Team member updated successfully',
      data: partner.teamAccess
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to update team member',
      error: error.message
    });
  }
};

// @desc    Remove Team Member
// @route   DELETE /api/talent-partners/profile/team-access/member/:memberId
exports.removeTeamMember = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    if (partner.verificationStatus !== 'APPROVED') {
      return res.status(403).json({
        success: false,
        message: 'Partner must be verified to remove team members'
      });
    }

    const { memberId } = req.params;

    const memberExists = partner.teamAccess.teamMembers.some(
      m => m._id.toString() === memberId
    );

    if (!memberExists) {
      return res.status(404).json({
        success: false,
        message: 'Team member not found'
      });
    }

    partner.teamAccess.teamMembers = partner.teamAccess.teamMembers.filter(
      m => m._id.toString() !== memberId
    );

    if (partner.teamAccess.teamMembers.length === 0) {
      partner.teamAccess.isTeamEnabled = false;
    }

    await partner.save();

    res.json({
      success: true,
      message: 'Team member removed successfully',
      data: partner.teamAccess
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to remove team member',
      error: error.message
    });
  }
};

// @desc    Get Team Members
// @route   GET /api/talent-partners/profile/team-access/members
exports.getTeamMembers = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    res.json({
      success: true,
      data: {
        isTeamEnabled: partner.teamAccess.isTeamEnabled,
        teamMembers: partner.teamAccess.teamMembers,
        totalMembers: partner.teamAccess.teamMembers.length,
        activeMembers: partner.teamAccess.teamMembers.filter(m => m.isActive).length
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch team members',
      error: error.message
    });
  }
};

// @desc    Get Profile Completion Status
// @route   GET /api/talent-partners/profile/completion
exports.getProfileCompletion = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id }).populate(
      'user',
      'emailVerified mobileVerified'
    );

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const completion = partner.profileCompletion ? (partner.profileCompletion.toObject ? partner.profileCompletion.toObject() : partner.profileCompletion) : {};

    // Force basicInfo to false if email or mobile is not verified
    if (!partner.user?.emailVerified || !partner.user?.mobileVerified) {
      completion.basicInfo = false;
    }

    const completionKeys = Object.keys(completion).filter(k => !k.startsWith('$') && k !== '_id' && k !== 'id');
    const total = completionKeys.length;
    const completed = completionKeys.filter(k => !!completion[k]).length;
    const percentage = total > 0 ? Math.round((completed / total) * 100) : 0;

    res.json({
      success: true,
      data: {
        completion,
        percentage,
        completed,
        total,
        canSubmit:
          completion.basicInfo &&
          completion.firmDetails &&
          completion.Syncro1Competency &&
          completion.geographicReach &&
          completion.compliance
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch completion status',
      error: error.message
    });
  }
};

// @desc    Submit Profile for Verification
// @route   POST /api/talent-partners/profile/submit
exports.submitProfile = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });
    const user = await User.findById(req.user._id);

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Partner profile not found'
      });
    }

    // Check email and mobile verification
    if (!user.emailVerified || !user.mobileVerified) {
      const missing = [];
      if (!user.emailVerified) missing.push("Email");
      if (!user.mobileVerified) missing.push("WhatsApp Number");
      return res.status(400).json({
        success: false,
        message: `Please verify your ${missing.join(" and ")} first to complete registration.`,
      });
    }

    if (['VERIFIED', 'UNDER_REVIEW', 'APPROVED'].includes(partner.verificationStatus)) {
      return res.status(400).json({
        success: false,
        message: 'Profile already submitted for verification'
      });
    }

    const required = [
      'basicInfo',
      'firmDetails',
      'Syncro1Competency',
      'geographicReach',
      'compliance',
      'commercialDetails',
      'documents'
    ];

    const incomplete = required.filter(
      section => !partner.profileCompletion?.[section]
    );

    if (incomplete.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Please complete all required sections before submitting',
        incompleteSections: incomplete,
        hint: `Missing: ${incomplete.join(', ')}`
      });
    }

    if (!partner.commercialDetails?.accountNumber) {
      return res.status(400).json({
        success: false,
        message: 'Bank account details are required for payouts'
      });
    }

    const isFreelancer = partner.partnerType === 'freelancer' || user.role === 'freelancer';
    const requiredDocs = isFreelancer
      ? [
          'panCard',
          'aadharCard',
          'authorizedSignatoryProof',
          'cancelledCheque',
          'addressProof'
        ]
      : [
          'panCard',
          'gstCertificate',
          'incorporationCertificate',
          'authorizedSignatoryProof',
          'cancelledCheque',
          'addressProof'
        ];
    const missingDocs = requiredDocs.filter(doc => !partner.documents?.[doc]);

    if (missingDocs.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Required documents missing',
        missingDocuments: missingDocs,
        hint: `Missing: ${missingDocs.join(', ')}`
      });
    }

    // Aadhaar identity verification (UIDAI Pehchaan) is mandatory for
    // freelancers - step 9 of onboarding, after the Master Agreement.
    // The wizard already blocks this, but enforce it server-side too so the
    // submit endpoint cannot be called directly to bypass KYC.
    // Sub-admins are exempt: they inherit the parent account's verification.
    // Gated off while UIDAI registers our Intent Request signing key: until then
    // no freelancer can complete the step, so enforcing it would block every
    // submission. Re-enable with AADHAAR_VERIFICATION_ENABLED=true (and the
    // matching frontend flag in src/config/featureFlags.js).
    if (AADHAAR_VERIFICATION_ENABLED && isFreelancer && !user.createdBy && !partner.aadhaarVerification?.verified) {
      return res.status(400).json({
        success: false,
        code: 'AADHAAR_NOT_VERIFIED',
        message: 'Please complete Aadhaar verification before submitting your profile.'
      });
    }

    if (!partner.agreement?.agreed) {
      const isFreelancer = partner.partnerType === 'freelancer' || user.role === 'freelancer';
      return res.status(400).json({
        success: false,
        message: `Please read and accept the ${isFreelancer ? 'Master Freelancer Agreement' : 'Master Talent Partner Agreement'} before submitting`
      });
    }

    if (!partner.agreement?.pdfUrl) {
      return res.status(400).json({
        success: false,
        message: 'Agreement PDF not found. Please accept the agreement again.'
      });
    }

    partner.verificationStatus = 'UNDER_REVIEW';
    partner.submittedAt = new Date();
    await partner.save();
    user.status = 'UNDER_VERIFICATION';
    await user.save();

    await auditService.log({
      actor: user._id,
      actorRole: user.role || 'talent_partner',
      actorEmail: user.email,
      action: 'PROFILE_SUBMITTED',
      entityType: 'StaffingPartner',
      entityId: partner._id,
      description: `Application and signed agreement submitted for review, status changed to UNDER_REVIEW`,
      after: { verificationStatus: partner.verificationStatus, status: user.status },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });

    // ── CRM: Partner Profile Submitted ─────────────────────────────
    try {
      notifyCRM.partnerProfileSubmitted(user, partner)
    } catch (e) { /* non-critical */ }
    // ─────────────────────────────────────────────────────────

    // Send agreement copy email (fire and forget)
    const sendAgreementEmail = async () => {
      try {
        const isFreelancer = partner.partnerType === 'freelancer' || user.role === 'freelancer';
        const agreementName = isFreelancer ? 'Master Freelancer Agreement' : 'Master Talent Partner Agreement';
        const emailService = require('../services/emailService');
        await emailService.sendEmail({
          to: user.email,
          subject: '📋 Syncro1 — Your Signed Agreement Copy',
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
              <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                          color: white; padding: 30px; border-radius: 10px 10px 0 0;">
                <h1 style="margin: 0; font-size: 22px;">Syncro1</h1>
                <p style="margin: 5px 0 0 0; opacity: 0.9;">${agreementName}</p>
              </div>
              <div style="padding: 30px; background: #f9fafb; border: 1px solid #e5e7eb;">
                <p>Dear ${partner.firstName} ${partner.lastName},</p>
                <p>Thank you for accepting the ${agreementName}
                   and submitting your profile for verification.</p>
                <div style="text-align: center; margin: 30px 0;">
                  <a href="${partner.agreement.pdfUrl}"
                     style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
                            color: white; padding: 14px 28px;
                            text-decoration: none; border-radius: 8px;
                            font-weight: bold; display: inline-block;">
                    📥 Download Agreement
                  </a>
                </div>
                <div style="background: #fef3c7; border-left: 4px solid #f59e0b;
                            padding: 15px; margin: 20px 0; border-radius: 4px;">
                  <strong>What happens next?</strong><br>
                  Our verification team will review your profile within 24–48 hours.
                </div>
                <p>Best regards,<br><strong>Team Syncro1</strong></p>
              </div>
              <div style="text-align: center; padding: 20px;
                          color: #6b7280; font-size: 12px;
                          background: #f3f4f6; border-radius: 0 0 10px 10px;">
                <p>© ${new Date().getFullYear()} Syncro1 Technologies Pvt Ltd.</p>
              </div>
            </div>
          `
        });
        console.log(`[AGREEMENT] Email sent → ${user.email}`);
      } catch (err) {
        console.error(`[AGREEMENT] Email failed: ${err.message}`);
      }
    };

    sendAgreementEmail();

    return res.json({
      success: true,
      message: 'Profile submitted for verification. Agreement copy sent to email.',
      data: {
        verificationStatus: partner.verificationStatus,
        submittedAt: partner.submittedAt,
        agreementAccepted: true
      }
    });

  } catch (error) {
    console.error('[PARTNER] Submit profile error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to submit profile',
      error: error.message
    });
  }
};

// ============================================================
// JOBS ROUTES
// ============================================================

// @desc    Get Available Jobs
// @route   GET /api/talent-partners/jobs
exports.getAvailableJobs = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const partnerPlan = partner.subscription?.plan || 'FREE';

    const result = await jobAccessService.getAccessibleJobs(
      partner._id,
      partnerPlan,
      {
        page: req.query.page,
        limit: req.query.limit,
        category: req.query.category,
        location: req.query.location,
        experienceLevel: req.query.experienceLevel,
        employmentType: req.query.employmentType,
        salaryMin: req.query.salaryMin,
        salaryMax: req.query.salaryMax,
        search: req.query.search,
        sortBy: req.query.sortBy,
        isUrgent: req.query.isUrgent || req.query.urgentOnly,
        isFeatured: req.query.isFeatured,
        companyName: req.query.companyName,
        workMode: req.query.workMode
      }
    );

    if (result.jobs.length === 0) {
      const totalActiveJobs = await Job.countDocuments({ status: 'ACTIVE' });
      const jobsForPlan = await Job.countDocuments({
        status: 'ACTIVE',
        eligiblePlans: { $in: result.partnerAccess.accessiblePlans }
      });

      return res.json({
        success: true,
        data: {
          ...result,
          debug: {
            totalActiveJobsOnPlatform: totalActiveJobs,
            jobsAccessibleByYourPlan: jobsForPlan,
            yourPlan: partnerPlan,
            plansYouCanAccess: result.partnerAccess.accessiblePlans,
            filtersApplied: Object.keys(req.query).filter(
              k => !['page', 'limit'].includes(k) && req.query[k]
            ),
            suggestion:
              totalActiveJobs > 0 && jobsForPlan === 0
                ? `There are ${totalActiveJobs} active jobs, but none are available for the ${partnerPlan} plan.`
                : jobsForPlan > 0
                  ? 'Jobs exist for your plan but filters are too restrictive. Try removing some filters.'
                  : 'No active jobs on the platform at the moment. Check back later.'
          }
        }
      });
    }

    res.json({
      success: true,
      data: result
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch jobs',
      error: error.message
    });
  }
};

// @desc    Get Job Details
// @route   GET /api/talent-partners/jobs/:id
exports.getJobDetails = async (req, res) => {
  try {
    const job = await Job.findById(req.params.id)
      .populate(
        'company',
        [
          'companyName',
          'kyc.logo',
          'kyc.industry',
          'kyc.companyType',
          'kyc.yearEstablished',
          'kyc.employeeCount',
          'kyc.description',
          'kyc.website',
          'city',
          'state',
          'hiringPreferences.workModePreference',
          'hiringPreferences.typicalCtcBand',
          'hiringPreferences.avgMonthlyHiringVolume',
          'metrics.totalHires',
          'metrics.totalJobsPosted'
        ].join(' ')
      )
      .populate('assignedTo', 'firstName lastName email mobile');

    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    // Check plan eligibility
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });
    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Partner profile not found'
      });
    }

    const partnerPlan = partner.subscription?.plan || 'FREE';
    const isEligible = await jobAccessService.isPlanEligibleForJob(partnerPlan, job);
    if (!isEligible) {
      return res.status(403).json({
        success: false,
        message: `This job is not accessible on your ${partnerPlan} plan. Please upgrade your subscription.`,
        requiredPlans: job.eligiblePlans,
        currentPlan: partnerPlan
      });
    }

    job.metrics.views += 1;
    await job.save();

    const company = job.company;
    const safeCompanyInfo = company
      ? {
        companyName: company.companyName,
        logo: company.kyc?.logo || null,
        industry: company.kyc?.industry || null,
        companyType: company.kyc?.companyType || null,
        yearEstablished: company.kyc?.yearEstablished || null,
        employeeCount: company.kyc?.employeeCount || null,
        description: company.kyc?.description || null,
        website: company.kyc?.website || null,
        location: {
          city: company.city || null,
          state: company.state || null
        },
        workMode: company.hiringPreferences?.workModePreference || null,
        typicalCtcBand: company.hiringPreferences?.typicalCtcBand || null,
        hiringVolume: company.hiringPreferences?.avgMonthlyHiringVolume || null,
        platformStats: {
          totalHires: company.metrics?.totalHires || 0,
          totalJobsPosted: company.metrics?.totalJobsPosted || 0
        }
      }
      : null;

    const jobData = job.toObject();
    delete jobData.company;

    const JobPosition = require('../models/JobPosition');
    const jobPosition = await JobPosition.findOne({ jobId: job._id });

    res.json({
      success: true,
      data: {
        job: { ...jobData, company: safeCompanyInfo, jobPosition },
        shareableLink: job.shareableLink
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch job',
      error: error.message
    });
  }
};

// @desc    Download Job Position / JD as PDF
// @route   GET /api/talent-partners/jobs/:id/download-jd
exports.downloadJobPositionPdf = async (req, res) => {
  try {
    const Job = require('../models/Job');
    const JobPosition = require('../models/JobPosition');
    const jobPositionPdfService = require('../services/jobPositionPdfService');

    const job = await Job.findById(req.params.id).populate('company');
    if (!job) {
      return res.status(404).json({ success: false, message: 'Job position not found' });
    }

    const jobPosition = await JobPosition.findOne({ jobId: job._id });
    const pdfBuffer = await jobPositionPdfService.generateJobPdf(job, jobPosition, { isAdmin: false });

    const safeTitle = (job.title || 'Job_Description').replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `JD_${job.uniqueId || safeTitle}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);

    res.end(pdfBuffer);
  } catch (error) {
    console.error('[PARTNER_DOWNLOAD_JD] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate Job Description PDF',
      error: error.message
    });
  }
};

// ============================================================
// CANDIDATE SUBMISSION
// ============================================================

// @desc    Submit candidate WITH resume — single multipart/form-data request
// @route   POST /api/talent-partners/jobs/:jobId/candidates
//
// Request:  multipart/form-data
// Required fields:
//   firstName, lastName, email, mobile, location,
//   totalExperience, relevantExperience, noticePeriod,
//   currentSalary, expectedSalary
//   resume  ← file (PDF / DOC / DOCX, max 10MB)
// Optional fields:
//   middleName, writeup, profile (JSON), forceSubmit
//
// Flow:
//   multer uploads file → Cloudinary
//   req.file.path = Cloudinary URL
//   req.file.originalname = original filename
exports.submitCandidate = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });
    const job = await Job.findById(req.params.jobId).populate('company', 'companyName');

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Partner profile not found'
      });
    }

    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    if (job.status === 'PAUSED') {
      return res.status(400).json({
        success: false,
        message: 'This job is currently paused. Candidate submissions cannot be uploaded until it is active.'
      });
    }

    if (job.status !== 'ACTIVE') {
      return res.status(400).json({
        success: false,
        message: 'This job is no longer accepting applications'
      });
    }

    // ✅ STEP 1: Check partner has shown interest in this job
    const interest = await JobInterest.findOne({
      partner: partner._id,
      job: job._id,
      status: 'ACTIVE'
    });

    if (!interest) {
      return res.status(403).json({
        success: false,
        message: 'Please show interest in this job before submitting candidates',
        action: 'SHOW_INTEREST_FIRST'
      });
    }

    // ✅ Ensure partner slot size matches current job vacancies (1 vacancy = 5 slots)
    const { ensureMinJobInterestSlots } = require('../services/slotService');
    await ensureMinJobInterestSlots(interest, job);

    // ✅ STEP 2: Check submission limit
    if (interest.submissionCount >= interest.submissionLimit) {
      return res.status(403).json({
        success: false,
        message: `You have reached your submission limit of ${interest.submissionLimit} for this job`,
        data: {
          submissionCount: interest.submissionCount,
          submissionLimit: interest.submissionLimit,
          action: 'REQUEST_EXTENSION'
        }
      });
    }

    // ✅ STEP 3: Check plan eligibility
    const partnerPlan = partner.subscription?.plan || 'FREE';
    const isEligible = await jobAccessService.isPlanEligibleForJob(partnerPlan, job);
    if (!isEligible) {
      return res.status(403).json({
        success: false,
        message: `This job is not accessible on your ${partnerPlan} plan. Please upgrade your subscription.`,
        requiredPlans: job.eligiblePlans,
        currentPlan: partnerPlan
      });
    }

    // ✅ STEP 4: Extract form fields
    // NOTE: Request is multipart/form-data — text fields come from req.body
    //       Resume file comes from req.file (processed by multer middleware)
    const {
      firstName,
      middleName,
      lastName,
      email,
      mobile,
      location,
      totalExperience,
      relevantExperience,
      noticePeriod,
      currentSalary,
      expectedSalary,
      writeup,
      profile,
      forceSubmit,
      lastWorkingDay,
      willingToRelocate,
      currentCompany,
      currentDesignation,
      education
    } = req.body;

    // Resume comes from multer (uploaded to Cloudinary before this runs)
    const resumeFile = req.file;
    const resumeUrl = resumeFile?.path || null;           // Cloudinary URL
    const resumeFileName = resumeFile?.originalname || null;

    // ✅ STEP 5: Validate required text fields
    const missingFields = [];
    if (!firstName || !firstName.trim()) missingFields.push('firstName');
    if (!lastName || !lastName.trim()) missingFields.push('lastName');
    if (!email || !email.trim()) missingFields.push('email');
    if (!mobile || !mobile.trim()) missingFields.push('mobile');

    // ✅ FIX: Location validation — trim and check properly
    if (!location || !location.trim()) missingFields.push('location');

    // ✅ FIX: Experience — comes as string from form-data
    if (totalExperience === undefined || totalExperience === null || totalExperience === '') {
      missingFields.push('totalExperience');
    }
    if (relevantExperience === undefined || relevantExperience === null || relevantExperience === '') {
      missingFields.push('relevantExperience');
    }

    if (!noticePeriod || !noticePeriod.trim()) missingFields.push('noticePeriod');

    // ✅ FIX: Salary — comes as string, check for empty string too
    if (currentSalary === undefined || currentSalary === null || currentSalary === '') {
      missingFields.push('currentSalary');
    }
    if (expectedSalary === undefined || expectedSalary === null || expectedSalary === '') {
      missingFields.push('expectedSalary');
    }

    if (missingFields.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Please fill all required fields',
        missingFields
      });
    }

    // ✅ STEP 6: Validate resume file (uploaded via multer)
    if (!resumeFile || !resumeUrl) {
      return res.status(400).json({
        success: false,
        message: 'Resume is required. Please attach a PDF, DOC or DOCX file.',
        hint: 'Send request as multipart/form-data with field name "resume"'
      });
    }

    // Validate file type via mimetype
    const allowedMimes = [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ];

    if (!allowedMimes.includes(resumeFile.mimetype)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid file type. Only PDF, DOC and DOCX are allowed.',
        receivedType: resumeFile.mimetype
      });
    }

    // Validate file size (max 10MB)
    const maxSize = 10 * 1024 * 1024;
    if (resumeFile.size > maxSize) {
      return res.status(400).json({
        success: false,
        message: 'File too large. Maximum size is 10MB.',
        receivedSize: `${(resumeFile.size / (1024 * 1024)).toFixed(2)} MB`
      });
    }

    // ✅ STEP 7: Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid email format'
      });
    }

    // ✅ STEP 8: Validate and normalize mobile (keep last 10 digits)
    const normalizedMobile = mobile.replace(/\D/g, '').slice(-10);
    if (normalizedMobile.length !== 10) {
      return res.status(400).json({
        success: false,
        message: 'Invalid mobile number. Must be 10 digits.'
      });
    }

    // ✅ FIX: Parse numbers correctly from form-data strings

    // Experience validation
    const parsedTotalExp = parseFloat(String(totalExperience).trim());
    const parsedRelevantExp = parseFloat(String(relevantExperience).trim());

    if (isNaN(parsedTotalExp) || parsedTotalExp < 0) {
      return res.status(400).json({
        success: false,
        message: 'Total experience must be a valid number (years)'
      });
    }

    if (isNaN(parsedRelevantExp) || parsedRelevantExp < 0) {
      return res.status(400).json({
        success: false,
        message: 'Relevant experience must be a valid number (years)'
      });
    }

    if (parsedRelevantExp > parsedTotalExp) {
      return res.status(400).json({
        success: false,
        message: 'Relevant experience cannot be greater than total experience'
      });
    }

    // ✅ FIX: Salary validation — parse from string properly
    const parsedCurrentSalary = parseFloat(String(currentSalary).trim().replace(/,/g, ''));
    const parsedExpectedSalary = parseFloat(String(expectedSalary).trim().replace(/,/g, ''));

    if (isNaN(parsedCurrentSalary) || parsedCurrentSalary < 0) {
      return res.status(400).json({
        success: false,
        message: 'Current salary must be a valid number'
      });
    }

    if (isNaN(parsedExpectedSalary) || parsedExpectedSalary < 0) {
      return res.status(400).json({
        success: false,
        message: 'Expected salary must be a valid number'
      });
    }

    // ✅ STEP 11: Validate notice period
    const validNoticePeriods = [
      'Any',
      'Immediate',
      '0-15 Days',
      '15-30 Days',
      '30-45 Days',
      '45-60 Days',
      '60-75 Days',
      '75-90 Days',
      'Currently Serving',
      '15 days',
      '30 days',
      '45 days',
      '60 days',
      '90 days',
      'More than 90 days'
    ];

    if (!validNoticePeriods.includes(noticePeriod)) {
      return res.status(400).json({
        success: false,
        message: `Invalid notice period. Must be one of: ${validNoticePeriods.join(', ')}`
      });
    }

    // ✅ STEP 12: Validate writeup length if provided
    if (writeup && writeup.trim().length > 1000) {
      return res.status(400).json({
        success: false,
        message: 'Writeup cannot exceed 1000 characters'
      });
    }

    // Normalize email
    const normalizedEmail = email.toLowerCase().trim();

    // ✅ STEP 13: Duplicate check
    const duplicateCheck = await duplicateDetection.checkBeforeSubmission(
      { email: normalizedEmail, mobile: normalizedMobile },
      job._id,
      partner._id
    );

    if (!duplicateCheck.canSubmit) {
      return res.status(409).json({
        success: false,
        message: duplicateCheck.blocks[0]?.message || 'Duplicate submission blocked',
        data: {
          blocks: duplicateCheck.blocks,
          warnings: duplicateCheck.warnings
        }
      });
    }

    // High severity warnings block unless forceSubmit is true
    const highWarnings = duplicateCheck.warnings.filter(w => w.severity === 'high');
    if (highWarnings.length > 0 && !forceSubmit) {
      return res.status(200).json({
        success: true,
        requiresConfirmation: true,
        message: 'Potential issues detected. Set forceSubmit: true to proceed.',
        data: { warnings: duplicateCheck.warnings }
      });
    }

    // ✅ STEP 14: Generate WhatsApp consent token (valid 48 hours)
    const crypto = require('crypto');
    const consentToken = crypto.randomBytes(32).toString('hex');
    const consentExpiry = new Date(Date.now() + 48 * 60 * 60 * 1000);

    // Parse profile JSON string if sent as string from form-data
    let parsedProfile = {};
    if (profile) {
      try {
        parsedProfile = typeof profile === 'string' ? JSON.parse(profile) : profile;
      } catch {
        parsedProfile = {};
      }
    }

    // ✅ STEP 14b: Parse screening answers from FormData
    let parsedScreeningAnswers = [];
    const rawScreeningAnswers = req.body.screeningAnswers;
    if (rawScreeningAnswers) {
      try {
        parsedScreeningAnswers = typeof rawScreeningAnswers === 'string'
          ? JSON.parse(rawScreeningAnswers)
          : rawScreeningAnswers;
      } catch {
        parsedScreeningAnswers = [];
      }
    }

    // Fetch job's screening questions to compute isMatch
    const screeningQuestions = await ScreeningQuestion.find({ job: job._id }).sort({ order: 1 });

    // Build screeningAnswers with match evaluation
    const builtScreeningAnswers = screeningQuestions.map(q => {
      const provided = parsedScreeningAnswers.find(a => String(a.questionId) === String(q._id));
      const candidateAnswer = provided?.candidateAnswer !== undefined ? String(provided.candidateAnswer) : '';

      let isMatch = false;
      if (candidateAnswer !== '') {
        if (q.answerType === 'yes_no') {
          isMatch = candidateAnswer.toLowerCase() === q.idealAnswer.toLowerCase();
        } else if (q.answerType === 'numeric') {
          isMatch = Number(candidateAnswer) >= Number(q.idealAnswer);
        }
      }

      return {
        question: q._id,
        questionText: q.questionText,
        answerType: q.answerType,
        candidateAnswer,
        idealAnswer: q.idealAnswer,
        isMatch
      };
    });

    // Parse and normalize education
    let normalizedEducation = parsedProfile?.education || [];
    const eduInput = education !== undefined ? education : parsedProfile?.education;
    if (typeof eduInput === 'string' && eduInput.trim()) {
      try {
        const parsed = JSON.parse(eduInput);
        normalizedEducation = Array.isArray(parsed) ? parsed : [{ degree: eduInput.trim() }];
      } catch {
        normalizedEducation = [{ degree: eduInput.trim() }];
      }
    } else if (Array.isArray(eduInput)) {
      normalizedEducation = eduInput;
    }

    // ✅ STEP 15: Create candidate in DRAFT status with resume from Cloudinary
    const candidate = await Candidate.create({
      submittedBy: partner._id,
      submittedByUser: req.user._id,
      job: job._id,
      company: job.company,

      firstName: firstName.trim(),
      middleName: middleName?.trim() || '',
      lastName: lastName.trim(),
      email: normalizedEmail,
      mobile: normalizedMobile,

      // Resume URL comes from Cloudinary via multer
      resume: {
        url: resumeUrl,
        fileName: resumeFileName,
        uploadedAt: new Date()
      },

      // Build profile from individual form fields
      profile: {
        middleName: middleName?.trim() || '',
        location: location.trim(),           // ✅ trimmed
        currentLocation: location.trim(),    // ✅ trimmed
        totalExperience: parsedTotalExp,     // ✅ parsed float
        relevantExperience: parsedRelevantExp, // ✅ parsed float
        noticePeriod,
        lastWorkingDay: lastWorkingDay ? new Date(lastWorkingDay) : null,
        currentSalary: parsedCurrentSalary,  // ✅ parsed int (no comma issue)
        expectedSalary: parsedExpectedSalary, // ✅ parsed int (no comma issue)
        writeup: writeup?.trim() || '',
        currentCompany: currentCompany?.trim() || parsedProfile?.currentCompany || '',
        currentDesignation: currentDesignation?.trim() || parsedProfile?.currentDesignation || '',
        skills: parsedProfile?.skills || [],
        education: normalizedEducation,
        experience: parsedProfile?.experience || [],
        totalExperienceMonths: parsedProfile?.totalExperienceMonths || null,
        experienceYears: parsedProfile?.experienceYears || null,
        preferredLocations: parsedProfile?.preferredLocations || [],
        willingToRelocate: willingToRelocate === 'true' || willingToRelocate === true || parsedProfile?.willingToRelocate || parsedProfile?.canRelocate || false,
        linkedinProfile: parsedProfile?.linkedinProfile || '',
        portfolioUrl: parsedProfile?.portfolioUrl || ''
      },


      consent: {
        given: false,
        consentStatus: 'PENDING_CONFIRMATION'
      },

      whatsappConsent: {
        sentAt: new Date(),
        sentTo: normalizedMobile,
        token: consentToken,
        expiresAt: consentExpiry,
        status: 'PENDING'
      },

      status: 'DRAFT',

      statusHistory: [{
        status: 'DRAFT',
        changedBy: req.user._id,
        notes: 'Candidate profile created by partner'
      }],

      screeningAnswers: builtScreeningAnswers
    });

    // ✅ STEP 16: Increment interest submission count
    await JobInterest.findByIdAndUpdate(interest._id, {
      $inc: { submissionCount: 1 }
    });

    // ✅ STEP 17: Update job metrics
    await Job.findByIdAndUpdate(job._id, {
      $inc: { 'metrics.applications': 1 }
    });

    // ✅ STEP 18: Update partner metrics
    await StaffingPartner.findByIdAndUpdate(partner._id, {
      $inc: { 'metrics.totalSubmissions': 1 }
    });

    // ✅ STEP 19: Send WhatsApp consent message (fire and forget)
    // Uses approved template: candidate_consent
    // Button URLs use consentToken as dynamic suffix
    const sendWhatsAppConsent = async () => {
      try {
        const whatsappService = require('../services/whatsappService');

        const company = await Company.findById(job.company).select('companyName');
        const companyName = company?.companyName || 'a leading company';

        const result = await whatsappService.sendCandidateConsent(
          normalizedMobile,
          firstName.trim(),   // {{1}} candidate name
          job.title,          // {{2}} job role
          companyName,        // {{3}} company name
          consentToken        // dynamic URL suffix for both buttons
        );

        if (result.success) {
          // Move candidate to CONSENT_PENDING after WhatsApp sent
          await Candidate.findByIdAndUpdate(candidate._id, {
            status: 'CONSENT_PENDING',
            $push: {
              statusHistory: {
                status: 'CONSENT_PENDING',
                changedAt: new Date(),
                notes: `WhatsApp consent template sent to +91${normalizedMobile}`
              }
            }
          });
          console.log(`[CONSENT] ✅ Sent to +91${normalizedMobile}`);
        } else {
          console.error(`[CONSENT] ❌ Failed: ${result.error}`);
          // Candidate stays in DRAFT — admin can manually follow up
        }
      } catch (err) {
        console.error('[CONSENT] WhatsApp error:', err.message);
      }
    };

    sendWhatsAppConsent().catch(err =>
      console.error('[CONSENT] Unhandled error in sendWhatsAppConsent:', err?.message || String(err))
    );

    // ✅ STEP 20: Notify partner in-app (fire and forget)
    const notifyPartner = async () => {
      try {
        await notificationEngine.send({
          recipientId: req.user._id,
          type: 'SYSTEM_ANNOUNCEMENT',
          title: '✅ Candidate profile created',
          message: `${firstName} ${lastName}'s profile has been created for "${job.title}". WhatsApp consent sent. Profile will be processed once candidate confirms.`,
          data: {
            entityType: 'Candidate',
            entityId: candidate._id,
            actionUrl: `/partner/submissions/${candidate._id}`
          },
          channels: { inApp: true },
          priority: 'medium'
        });
      } catch (err) {
        console.error('[NOTIFY] Partner notification failed:', err.message);
      }
    };

    notifyPartner().catch(err =>
      console.error('[NOTIFY] Unhandled error in notifyPartner:', err?.message || String(err))
    );

    // ✅ STEP 21: Notify company via email (fire and forget)
    const notifyCompany = async () => {
      try {
        const companyDoc = await Company.findById(job.company).populate('user', 'email');
        if (companyDoc && companyDoc.user && companyDoc.user.email) {
          const emailService = require('../services/emailService');
          await emailService.sendEmail({
            to: companyDoc.user.email,
            subject: `🚀 New Candidate Submitted - ${job.title}`,
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
                <div style="background: linear-gradient(135deg, #3b82f6 0%, #2563eb 100%); color: white; padding: 24px; border-radius: 10px 10px 0 0; text-align: center;">
                  <h2 style="margin: 0; font-size: 20px;">🚀 New Candidate Submitted</h2>
                </div>
                <div style="padding: 24px; background: #f9fafb; border: 1px solid #e5e7eb;">
                  <p>Hello Team,</p>
                  <p>A new candidate, <strong>${firstName.trim()} ${lastName.trim()}</strong>, has been submitted for the <strong>${job.title}</strong> position.</p>
                  <p>Please log in to your dashboard to review the profile once the candidate gives consent.</p>
                </div>
              </div>
            `
          });
        }
      } catch (err) {
        console.error('[NOTIFY] Company email notification failed:', err.message);
      }
    };
    notifyCompany().catch(err =>
      console.error('[NOTIFY] Unhandled error in notifyCompany:', err?.message || String(err))
    );

    // NOTE: AI parse + scoring + admin queue is triggered ONLY after candidate
    // confirms WhatsApp consent via GET /api/candidates/consent/agree/:token
    // DO NOT call processAfterConsent() here — candidate has not consented yet.

    // ✅ Success response
    res.status(201).json({
      success: true,
      message: 'Candidate profile created. WhatsApp consent request sent to candidate.',
      data: {
        candidateId: candidate._id,
        candidateName: `${firstName.trim()} ${lastName.trim()}`,
        status: 'CONSENT_PENDING',
        resume: {
          fileName: resumeFileName,
          uploadedAt: candidate.resume.uploadedAt
        },
        whatsapp: {
          sentTo: normalizedMobile,
          expiresAt: consentExpiry
        },
        nextStep: 'Waiting for candidate WhatsApp consent',
        warnings: duplicateCheck.warnings
      }
    });

  } catch (error) {
    console.error('[PARTNER] Submit candidate error:', error);
    res.status(500).json({
      success: false,
      message: 'Submission failed',
      error: error.message
    });
  }
};

// PARTNER: Get all available slots for a job
// GET /api/partners/jobs/:jobId/interview-slots
exports.getAvailableSlotsForPartner = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });
    if (!partner) {
      return res.status(404).json({ success: false, message: 'Partner not found' });
    }

    const job = await Job.findById(req.params.jobId).populate('company', 'companyName');
    if (!job) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    // Get all ACTIVE slots for this job that are NOT tagged for a specific candidate
    const slots = await InterviewSlot.find({
      job: req.params.jobId,
      status: 'ACTIVE',
      isTagged: { $ne: true },
      candidateId: null,
    }).sort({ date: 1, startTime: 1 });

    const now = new Date();

    // Helper to combine date and time string
    const getSlotDateTime = (date, timeStr) => {
      const d = new Date(date);
      const [time, modifier] = timeStr.split(' ');
      let [hours, minutes] = time.split(':');
      hours = parseInt(hours);
      minutes = parseInt(minutes);
      if (modifier === 'PM' && hours < 12) hours += 12;
      if (modifier === 'AM' && hours === 12) hours = 0;
      d.setHours(hours, minutes, 0, 0);
      return d;
    };

    // Get partner's shortlisted / slots published candidates for this job
    const partnerCandidates = await Candidate.find({
      job: req.params.jobId,
      submittedBy: partner._id,
      status: { $in: ['SHORTLISTED', 'CLIENT_SCREEN_SELECT', 'SLOTS_PUBLISHED', 'SLOTS_NOT_PUBLISHED', 'SLOT_ASSIGNED', 'INTERVIEW_SCHEDULED', 'INTERVIEW_CONFIRMED', 'SLOT_DETAILS_SHARED', 'RESCHEDULE_REQUESTED'] },
    })
      .populate('assignedSlot')
      .select('firstName lastName email mobile status assignedSlot profile.currentDesignation rounds');

    // For each slot show what partner needs to know
    const formattedSlots = slots.map((slot) => {
      // Which of THIS partner's candidates are already in this slot
      const partnerBookingsInSlot = slot.bookedCandidates.filter(
        (b) =>
          b.partner.toString() === partner._id.toString() &&
          b.bookingStatus === 'BOOKED'
      );

      return {
        slotId: slot._id,
        date: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
        maxCandidates: slot.maxCandidates,
        availableSpots: slot.availableSpots,
        isFull: slot.availableSpots === 0,
        notes: slot.notes,
        interviewMode: slot.interviewMode || '',
        roundType: slot.roundType || '',
        interviewDetails: slot.interviewDetails || '',
        interviewerName: slot.interviewerName || '',
        // How many of YOUR candidates are in this slot
        yourCandidatesBooked: partnerBookingsInSlot.length,
        isPast: getSlotDateTime(slot.date, slot.startTime) < now
      };
    });

    // Only show slots that are NOT in the past
    const futureSlots = formattedSlots.filter(s => !s.isPast);

    res.json({
      success: true,
      data: {
        jobId: job._id,
        jobTitle: job.title,
        jobStatus: job.status,
        company: job.company?.companyName,
        jobDeadline: job.applicationDeadline,

        // Slots available for booking
        availableSlots: futureSlots.filter((s) => !s.isFull),
        fullSlots: futureSlots.filter((s) => s.isFull),
        totalSlots: futureSlots.length,

        // Partner's candidates eligible for slot assignment
        yourShortlistedCandidates: partnerCandidates.map((c) => {
          // Helper to identify the current active round info based on candidate status
          const getActiveRoundInfo = (cand) => {
            const status = cand.status;
            if (['SHORTLISTED', 'REJECTED', 'ROUND_REJECTED', 'ASSESSMENT_FAILED'].includes(status)) return null;
            const hrStates = ['HR_ROUND_PENDING', 'HR_SELECTED', 'HR_REJECTED', 'HR_ON_HOLD'];
            if (hrStates.includes(status)) {
              const idx = cand.rounds.findIndex(r => r.roundType === 'HR_ROUND');
              if (idx !== -1) return { index: idx, round: cand.rounds[idx] };
            }
            const assessmentStates = ['ASSESSMENT_PENDING', 'ASSESSMENT_LINK_SENT', 'ASSESSMENT_LINK_COMPLETE'];
            if (assessmentStates.includes(status)) {
              const idx = cand.rounds.findIndex(r => r.roundType === 'ASSESSMENT');
              if (idx !== -1) return { index: idx, round: cand.rounds[idx] };
            }
            const offerStates = ['OFFER_SENT', 'OFFER_ACCEPTED', 'OFFER_REJECTED', 'ONBOARDING'];
            if (offerStates.includes(status)) return null;
            for (let i = 0; i < cand.rounds.length; i++) {
              const r = cand.rounds[i];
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

          const activeRoundInfo = getActiveRoundInfo(c);
          const slotDoc = c.assignedSlot;
          const isSlotTagged = Boolean(
            slotDoc && (slotDoc.isTagged || slotDoc.candidateId || c.status === 'SLOT_ASSIGNED')
          );

          return {
            candidateId: c._id,
            name: `${c.firstName} ${c.lastName}`,
            email: c.email,
            designation: c.profile?.currentDesignation,
            status: c.status,
            alreadyAssigned: !!c.assignedSlot,
            assignedSlotId: slotDoc?._id || c.assignedSlot,
            isSlotTagged,
            taggedSlot: isSlotTagged && slotDoc ? {
              slotId: slotDoc._id,
              date: slotDoc.date,
              startTime: slotDoc.startTime,
              endTime: slotDoc.endTime,
              interviewMode: slotDoc.interviewMode,
              roundType: slotDoc.roundType || (activeRoundInfo ? activeRoundInfo.round.roundType : null),
              isTagged: true,
            } : null,
            activeRoundType: activeRoundInfo ? activeRoundInfo.round.roundType : (slotDoc?.roundType || null),
            activeRoundName: activeRoundInfo ? (activeRoundInfo.round.name || activeRoundInfo.round.roundType) : (slotDoc?.roundType || null),
            rescheduleRequest: activeRoundInfo && activeRoundInfo.round.rescheduleRequest ? activeRoundInfo.round.rescheduleRequest : null
          };
        }),
      },
    });
  } catch (error) {
    console.error('[PARTNER] Get available slots error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get interview slots',
      error: error.message,
    });
  }
};

// PARTNER: Assign a shortlisted candidate to a slot
// POST /api/partners/jobs/:jobId/interview-slots/:slotId/assign
exports.assignCandidateToSlot = async (req, res) => {
  try {
    const { candidateId } = req.body;

    if (!candidateId) {
      return res.status(400).json({
        success: false,
        message: 'Please provide candidateId',
      });
    }

    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });
    if (!partner) {
      return res.status(404).json({ success: false, message: 'Partner not found' });
    }

    // ── Validate candidate ────────────────────────────────────────────
    const candidate = await Candidate.findById(candidateId);
    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Candidate not found' });
    }

    // Candidate must belong to this partner
    if (candidate.submittedBy.toString() !== partner._id.toString()) {
      return res.status(403).json({
        success: false,
        message: 'This candidate does not belong to you',
      });
    }

    // Candidate must be for this job
    if (candidate.job.toString() !== req.params.jobId) {
      return res.status(400).json({
        success: false,
        message: 'Candidate is not applied for this job',
      });
    }

    // Block candidates with a pending reschedule request — talent partner must wait for company confirmation
    if (candidate.status === 'RESCHEDULE_REQUESTED') {
      return res.status(400).json({
        success: false,
        message: 'Candidate has a pending reschedule request. Please wait for company confirmation before assigning slots.',
      });
    }

    // Candidate must be SHORTLISTED (legacy), CLIENT_SCREEN_SELECT, SLOTS_PUBLISHED (pipeline), or SLOTS_NOT_PUBLISHED
    if (candidate.status !== 'SHORTLISTED' && candidate.status !== 'CLIENT_SCREEN_SELECT' && candidate.status !== 'SLOTS_PUBLISHED' && candidate.status !== 'SLOTS_NOT_PUBLISHED') {
      return res.status(400).json({
        success: false,
        message: `Only SHORTLISTED, CLIENT_SCREEN_SELECT, SLOTS_PUBLISHED, or SLOTS_NOT_PUBLISHED candidates can be assigned to slots. Current status: ${candidate.status}`,
      });
    }

    // Auto-unassign from previous slot if candidate is re-booking / changing slot in this round
    if (candidate.assignedSlot) {
      if (candidate.assignedSlot.toString() === req.params.slotId.toString()) {
        return res.json({
          success: true,
          message: 'Candidate is already assigned to this slot',
          data: { candidateId: candidate._id, slotId: candidate.assignedSlot }
        });
      }
      const assignedSlotDoc = await InterviewSlot.findById(candidate.assignedSlot);
      if (assignedSlotDoc) {
        assignedSlotDoc.bookedCandidates = assignedSlotDoc.bookedCandidates.filter(
          b => b.candidate.toString() !== candidate._id.toString()
        );
        assignedSlotDoc.availableSpots += 1;
        if (assignedSlotDoc.status === 'FULL') {
          assignedSlotDoc.status = 'ACTIVE';
        }
        await assignedSlotDoc.save();
      }
      candidate.assignedSlot = null;
    }

    // ── Validate slot ─────────────────────────────────────────────────
    const slot = await InterviewSlot.findOne({
      _id: req.params.slotId,
      job: req.params.jobId,
    });

    if (!slot) {
      return res.status(404).json({ success: false, message: 'Slot not found' });
    }

    if (slot.status !== 'ACTIVE') {
      return res.status(400).json({
        success: false,
        message: `Slot is not available. Status: ${slot.status}`,
      });
    }

    // ── Check if slot is in the past ──────────────────────────────────
    const getSlotDateTime = (date, timeStr) => {
      const d = new Date(date);
      const [time, modifier] = timeStr.split(' ');
      let [hours, minutes] = time.split(':');
      hours = parseInt(hours);
      minutes = parseInt(minutes);
      if (modifier === 'PM' && hours < 12) hours += 12;
      if (modifier === 'AM' && hours === 12) hours = 0;
      d.setHours(hours, minutes, 0, 0);
      return d;
    };

    if (getSlotDateTime(slot.date, slot.startTime) < new Date()) {
      return res.status(400).json({
        success: false,
        message: 'Cannot assign candidate to a past interview slot',
      });
    }

    if (slot.availableSpots <= 0) {
      return res.status(400).json({
        success: false,
        message: 'This slot is full. Please choose another slot.',
        availableSpots: 0,
      });
    }

    // ── Check if candidate already in this slot (duplicate check) ─────
    const alreadyInSlot = slot.bookedCandidates.some(
      (b) =>
        b.candidate.toString() === candidateId &&
        b.bookingStatus === 'BOOKED'
    );

    if (alreadyInSlot) {
      return res.status(400).json({
        success: false,
        message: 'Candidate is already booked in this slot',
      });
    }

    // ── Check if candidate active round matches slot roundType ──────────
    const getActiveRoundInfoForValidation = (cand) => {
      const status = cand.status;
      if (['SHORTLISTED', 'REJECTED', 'ROUND_REJECTED', 'ASSESSMENT_FAILED'].includes(status)) return null;
      const hrStates = ['HR_ROUND_PENDING', 'HR_SELECTED', 'HR_REJECTED', 'HR_ON_HOLD'];
      if (hrStates.includes(status)) {
        const idx = cand.rounds.findIndex(r => r.roundType === 'HR_ROUND');
        if (idx !== -1) return { index: idx, round: cand.rounds[idx] };
      }
      const assessmentStates = ['ASSESSMENT_PENDING', 'ASSESSMENT_LINK_SENT', 'ASSESSMENT_LINK_COMPLETE'];
      if (assessmentStates.includes(status)) {
        const idx = cand.rounds.findIndex(r => r.roundType === 'ASSESSMENT');
        if (idx !== -1) return { index: idx, round: cand.rounds[idx] };
      }
      const offerStates = ['OFFER_SENT', 'OFFER_ACCEPTED', 'OFFER_REJECTED', 'ONBOARDING'];
      if (offerStates.includes(status)) return null;
      for (let i = 0; i < cand.rounds.length; i++) {
        const r = cand.rounds[i];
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

    const activeInfo = getActiveRoundInfoForValidation(candidate);
    if (activeInfo && slot.roundType) {
      const sType = slot.roundType.trim().toUpperCase();
      const cType = (activeInfo.round.roundType || '').trim().toUpperCase();

      const hrNames = ['HR', 'HR ROUND', 'HR_ROUND', 'HUMAN RESOURCE', 'HUMAN RESOURCE ROUND'];
      const isSlotHr = hrNames.includes(sType);
      const isCandHr = hrNames.includes(cType);

      if (!(isSlotHr && isCandHr) && sType !== cType) {
        return res.status(400).json({
          success: false,
          message: `This slot is for ${slot.roundType.replace('_', ' ')}, but the candidate's current round is ${activeInfo.round.roundType.replace('_', ' ')}.`,
        });
      }
    }

    // ── Book the candidate ────────────────────────────────────────────
    slot.bookedCandidates.push({
      candidate: candidateId,
      partner: partner._id,
      bookedAt: new Date(),
      bookingStatus: 'BOOKED',
    });

    // Decrease available spots
    slot.availableSpots -= 1;

    // Mark slot as FULL if no spots remain
    if (slot.availableSpots === 0) {
      slot.status = 'FULL';
    }

    await slot.save();

    // Helper to identify the current active round info based on candidate status
    const getActiveRoundInfo = (c) => {
      const status = c.status;
      if (['SHORTLISTED', 'REJECTED', 'ROUND_REJECTED', 'ASSESSMENT_FAILED'].includes(status)) return null;
      const hrStates = ['HR_ROUND_PENDING', 'HR_SELECTED', 'HR_REJECTED', 'HR_ON_HOLD'];
      if (hrStates.includes(status)) {
        const idx = c.rounds.findIndex(r => r.roundType === 'HR_ROUND');
        if (idx !== -1) return { index: idx, round: c.rounds[idx] };
      }
      const assessmentStates = ['ASSESSMENT_PENDING', 'ASSESSMENT_LINK_SENT', 'ASSESSMENT_LINK_COMPLETE'];
      if (assessmentStates.includes(status)) {
        const idx = c.rounds.findIndex(r => r.roundType === 'ASSESSMENT');
        if (idx !== -1) return { index: idx, round: c.rounds[idx] };
      }
      const offerStates = ['OFFER_SENT', 'OFFER_ACCEPTED', 'OFFER_REJECTED', 'ONBOARDING'];
      if (offerStates.includes(status)) return null;
      for (let i = 0; i < c.rounds.length; i++) {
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

    // ── Update candidate ──────────────────────────────────────────────
    candidate.assignedSlot = slot._id;
    const oldStatus = candidate.status;

    if (oldStatus === 'SLOTS_PUBLISHED') {
      const fsmResult = transition({
        currentState: oldStatus,
        action: ACTIONS.BOOK_SLOT,
        role: 'talent_partner',
      });
      if (!fsmResult.ok) {
        return res.status(400).json({ success: false, message: fsmResult.error });
      }
      candidate.status = fsmResult.nextState;
    } else if (oldStatus === 'RESCHEDULE_REQUESTED') {
      const fsmResult = transition({
        currentState: oldStatus,
        action: ACTIONS.CONFIRM_RESCHEDULE,
        role: 'talent_partner',
      });
      if (!fsmResult.ok) {
        return res.status(400).json({ success: false, message: fsmResult.error });
      }
      candidate.status = fsmResult.nextState;
    } else {
      candidate.status = 'SLOT_DETAILS_SHARED';
    }

    const activeRoundInfo = getActiveRoundInfo(candidate);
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
        bookedBy: partner._id,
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

    // Set interviewConfig for dashboard and candidate compatibility
    candidate.interviewConfig = {
      mode: slot.interviewMode === 'Face-to-Face' ? 'Face-to-Face' : 'Virtual',
      details: detailsVal,
      interviewer: slot.interviewerName || '',
      isConfirmedByCompany: true,
      confirmedAt: new Date(),
      confirmationToken,
      candidateResponse: 'PENDING'
    };

    // Record in interviews array for history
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
      changedByRole: 'PARTNER',
      notes: `Assigned to interview slot on ${new Date(slot.date).toDateString()} ${slot.startTime} - ${slot.endTime} (Details auto-shared)`,
      metadata: {
        slotId: slot._id,
        slotDate: slot.date,
        startTime: slot.startTime,
        endTime: slot.endTime,
      },
    });

    // Write audit trail if candidate has pipeline
    if (activeRoundInfo) {
      candidate.auditTrail = candidate.auditTrail || [];
      candidate.auditTrail.push({
        actorId: req.user._id,
        actorRole: 'talent_partner',
        action: ACTIONS.BOOK_SLOT,
        fromState: oldStatus,
        toState: candidate.status,
        reason: `Slot booked and details auto-shared on ${new Date(slot.date).toDateString()} ${slot.startTime} - ${slot.endTime}`,
        roundIndex: activeRoundInfo.index,
        timestamp: new Date()
      });
    }

    await candidate.save();

    // Trigger WhatsApp notification to candidate asynchronously
    const notifyCandidate = async () => {
      try {
        const Company = require('../models/Company');
        const companyDoc = await Company.findById(candidate.company);
        const companyName = companyDoc ? companyDoc.companyName : 'Syncro1 Employer';

        const interviewDate = new Date(slot.date).toLocaleDateString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
        });

        const mode = slot.interviewMode === 'Virtual' ? 'Online' : 'Offline';
        const detailsStr = slot.interviewDetails || '';
        const interviewer = slot.interviewerName || 'Hiring Team';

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
        console.error('[PARTNER ASSIGN] WhatsApp notification failed:', waError.message);
      }
    };

    notifyCandidate();

    res.status(201).json({
      success: true,
      message: 'Candidate assigned to interview slot successfully',
      data: {
        candidate: {
          id: candidate._id,
          name: `${candidate.firstName} ${candidate.lastName}`,
          status: candidate.status,
        },
        slot: {
          slotId: slot._id,
          date: slot.date,
          startTime: slot.startTime,
          endTime: slot.endTime,
          remainingSpots: slot.availableSpots,
          slotStatus: slot.status,
        },
      },
    });
  } catch (error) {
    console.error('[PARTNER] Assign candidate to slot error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to assign candidate to slot',
      error: error.message,
    });
  }
};

// PARTNER: Remove candidate from a slot (unassign)
// DELETE /api/partners/jobs/:jobId/interview-slots/:slotId/assign/:candidateId
exports.removeCandidateFromSlot = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });
    if (!partner) {
      return res.status(404).json({ success: false, message: 'Partner not found' });
    }

    const slot = await InterviewSlot.findOne({
      _id: req.params.slotId,
      job: req.params.jobId,
    });

    if (!slot) {
      return res.status(404).json({ success: false, message: 'Slot not found' });
    }

    // Find the booking
    const booking = slot.bookedCandidates.find(
      (b) =>
        b.candidate.toString() === req.params.candidateId &&
        b.partner.toString() === partner._id.toString() &&
        b.bookingStatus === 'BOOKED'
    );

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found or already cancelled',
      });
    }

    // Cancel booking
    booking.bookingStatus = 'CANCELLED';
    booking.cancelledAt = new Date();
    booking.cancelReason = req.body.reason || 'Partner removed candidate';

    // Restore available spot
    slot.availableSpots += 1;

    // Reactivate slot if it was FULL
    if (slot.status === 'FULL') {
      slot.status = 'ACTIVE';
    }

    await slot.save();

    const candidate = await Candidate.findById(req.params.candidateId);
    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Candidate not found' });
    }

    const oldStatus = candidate.status;
    let nextStatus = 'SHORTLISTED';

    const getActiveRoundInfo = (c) => {
      const status = c.status;
      if (['SHORTLISTED', 'REJECTED', 'ROUND_REJECTED', 'ASSESSMENT_FAILED'].includes(status)) return null;
      const hrStates = ['HR_ROUND_PENDING', 'HR_SELECTED', 'HR_REJECTED', 'HR_ON_HOLD'];
      if (hrStates.includes(status)) {
        const idx = c.rounds.findIndex(r => r.roundType === 'HR_ROUND');
        if (idx !== -1) return { index: idx, round: c.rounds[idx] };
      }
      const assessmentStates = ['ASSESSMENT_PENDING', 'ASSESSMENT_LINK_SENT', 'ASSESSMENT_LINK_COMPLETE'];
      if (assessmentStates.includes(status)) {
        const idx = c.rounds.findIndex(r => r.roundType === 'ASSESSMENT');
        if (idx !== -1) return { index: idx, round: c.rounds[idx] };
      }
      const offerStates = ['OFFER_SENT', 'OFFER_ACCEPTED', 'OFFER_REJECTED', 'ONBOARDING'];
      if (offerStates.includes(status)) return null;
      for (let i = 0; i < c.rounds.length; i++) {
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

    const activeRoundInfo = getActiveRoundInfo(candidate);
    if (activeRoundInfo) {
      nextStatus = 'SLOTS_PUBLISHED';
      activeRoundInfo.round.status = nextStatus;
      activeRoundInfo.round.slots = [];
    }

    candidate.assignedSlot = null;
    candidate.status = nextStatus;
    candidate.statusHistory.push({
      status: nextStatus,
      changedBy: req.user._id,
      changedAt: new Date(),
      changedByRole: 'PARTNER',
      notes: 'Removed from interview slot by partner — slots available again',
      metadata: { removedFromSlot: slot._id },
    });

    if (activeRoundInfo) {
      candidate.auditTrail = candidate.auditTrail || [];
      candidate.auditTrail.push({
        actorId: req.user._id,
        actorRole: 'talent_partner',
        action: ACTIONS.REQUEST_RESCHEDULE,
        fromState: oldStatus,
        toState: nextStatus,
        reason: 'Removed from interview slot by partner',
        roundIndex: activeRoundInfo.index,
        timestamp: new Date()
      });
    }

    await candidate.save();

    res.json({
      success: true,
      message: 'Candidate removed from slot successfully',
      data: {
        slotId: slot._id,
        availableSpots: slot.availableSpots,
        slotStatus: slot.status,
      },
    });
  } catch (error) {
    console.error('[PARTNER] Remove candidate from slot error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to remove candidate from slot',
      error: error.message,
    });
  }
};

// PARTNER: Confirm pre-allotted tagged slot & send consent to candidate
// POST /api/talent-partners/jobs/:jobId/tagged-slot/confirm
exports.confirmTaggedSlot = async (req, res) => {
  try {
    const { candidateId, slotId } = req.body;
    if (!candidateId) {
      return res.status(400).json({ success: false, message: 'candidateId is required' });
    }

    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });
    if (!partner) {
      return res.status(404).json({ success: false, message: 'Partner not found' });
    }

    const candidate = await Candidate.findOne({
      _id: candidateId,
      submittedBy: partner._id,
      job: req.params.jobId
    }).populate('job company');

    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Candidate not found or unauthorized' });
    }

    const targetSlotId = slotId || candidate.assignedSlot;
    if (!targetSlotId) {
      return res.status(400).json({ success: false, message: 'Candidate does not have an assigned slot' });
    }

    const slot = await InterviewSlot.findById(targetSlotId);
    if (!slot) {
      return res.status(404).json({ success: false, message: 'Interview slot not found' });
    }

    const crypto = require('crypto');
    const confirmationToken = crypto.randomBytes(32).toString('hex');
    const detailsVal = slot.interviewDetails || '';

    candidate.assignedSlot = slot._id;
    const oldStatus = candidate.status;
    candidate.status = 'SLOT_DETAILS_SHARED';

    // Helper to get active round info
    const getActiveRoundInfo = (c) => {
      const status = c.status;
      if (['SHORTLISTED', 'REJECTED', 'ROUND_REJECTED', 'ASSESSMENT_FAILED'].includes(status)) return null;
      const hrStates = ['HR_ROUND_PENDING', 'HR_SELECTED', 'HR_REJECTED', 'HR_ON_HOLD'];
      if (hrStates.includes(status)) {
        const idx = c.rounds.findIndex(r => r.roundType === 'HR_ROUND');
        if (idx !== -1) return { index: idx, round: c.rounds[idx] };
      }
      for (let i = 0; i < c.rounds.length; i++) {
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

    const activeInfo = getActiveRoundInfo(candidate);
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
        bookedBy: partner._id,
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
      changedByRole: 'PARTNER',
      notes: `Talent partner confirmed allotted slot on ${new Date(slot.date).toDateString()} ${slot.startTime} - ${slot.endTime}. Interview consent sent to candidate.`,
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
        actorRole: 'talent_partner',
        action: 'CONFIRM_TAGGED_SLOT',
        fromState: oldStatus,
        toState: 'SLOT_DETAILS_SHARED',
        reason: `Talent partner confirmed allotted slot. Interview consent sent to candidate.`,
        roundIndex: activeInfo.index,
        timestamp: new Date()
      });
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
      console.warn('[PARTNER CONFIRM SLOT] WhatsApp error:', waErr.message);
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
    console.error('[PARTNER] Confirm tagged slot error:', error);
    res.status(500).json({ success: false, message: 'Failed to confirm slot', error: error.message });
  }
};

// PARTNER: Candidate Reject - candidate does not want to proceed with application
// POST /api/talent-partners/jobs/:jobId/tagged-slot/reject
exports.rejectTaggedSlotByCandidate = async (req, res) => {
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

    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });
    if (!partner) {
      return res.status(404).json({ success: false, message: 'Partner not found' });
    }

    const candidate = await Candidate.findOne({
      _id: candidateId,
      submittedBy: partner._id,
      job: req.params.jobId
    });

    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Candidate not found or unauthorized' });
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
          performedByRole: 'talent_partner',
          performedByName: `${partner.firstName || ''} ${partner.lastName || ''}`.trim() || 'Partner',
          details: `Candidate ${candidate.firstName} ${candidate.lastName} dropped application. Slot opened to candidate pool. Reason: ${reason || ''}`.trim(),
          timestamp: new Date()
        });
        await slot.save();
      }
    }

    candidate.status = 'CANDIDATE_DROP';
    candidate.assignedSlot = null;
    candidate.rejectionReason = reason || 'Candidate rejected / does not want to proceed with application';

    // Update active round
    for (let i = 0; i < (candidate.rounds || []).length; i++) {
      const r = candidate.rounds[i];
      if (r.status === 'SLOT_ASSIGNED' || r.status === 'SLOTS_PUBLISHED' || r.status === 'RESCHEDULE_REQUESTED') {
        r.status = 'CANDIDATE_DROP';
        r.slots = [];
        break;
      }
    }

    candidate.statusHistory.push({
      status: 'CANDIDATE_DROP',
      changedBy: req.user._id,
      changedAt: new Date(),
      changedByRole: 'PARTNER',
      notes: reason || 'Candidate rejected / opted not to proceed with application. Slot released.'
    });

    await candidate.save();

    res.json({
      success: true,
      message: 'Candidate application closed (Candidate rejected / dropped) and slot released.',
      data: {
        candidateId: candidate._id,
        status: candidate.status
      }
    });
  } catch (error) {
    console.error('[PARTNER] Reject tagged slot error:', error);
    res.status(500).json({ success: false, message: 'Failed to reject slot', error: error.message });
  }
};
// ============================================================
// RESUME UPDATE (after submission — separate route)
// ============================================================

// @desc    Update resume for an existing candidate
// @route   POST /api/talent-partners/candidates/:id/resume
// @body    multipart/form-data — field name: "resume"
// @note    Only the partner who submitted the candidate can update
exports.uploadResume = async (req, res) => {
  try {
    // Resume file must be attached (processed by multer before this runs)
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No file uploaded. Please attach a PDF, DOC or DOCX file.',
        hint: 'Send as multipart/form-data with field name "resume"'
      });
    }

    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Partner profile not found'
      });
    }

    // Ownership check — partner can only update their own submissions
    const candidate = await Candidate.findOne({
      _id: req.params.id,
      submittedBy: partner._id
    });

    if (!candidate) {
      return res.status(404).json({
        success: false,
        message: 'Candidate not found or does not belong to you'
      });
    }

    // Cloudinary URL from multer
    const resumeUrl = req.file.path;
    const fileName = req.file.originalname;

    if (!resumeUrl) {
      return res.status(500).json({
        success: false,
        message: 'File upload to Cloudinary failed. Please try again.'
      });
    }

    candidate.resume = {
      url: resumeUrl,
      fileName: fileName,
      uploadedAt: new Date()
    };

    await candidate.save();

    res.json({
      success: true,
      message: 'Resume updated successfully',
      data: {
        url: resumeUrl,
        fileName: fileName,
        uploadedAt: candidate.resume.uploadedAt
      }
    });

  } catch (error) {
    console.error('[RESUME] Upload error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Resume upload failed',
      error: error.message
    });
  }
};

// ============================================================
// SUBMISSIONS
// ============================================================

// A single definition of each talent-partner submission group. These groups
// power the tabs, their badges, dashboard cards, and deep links.
const TALENT_SUBMISSION_STATUS_GROUPS = Object.freeze({
  consent_pending: [
    'CONSENT_PENDING',
    'CONSENT_SENT',
    'CONSENT_INITIATED',
    'DRAFT'
  ],
  interview: [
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
  ],
  offer: [
    'OFFERED',
    'OFFER_SENT',
    'OFFER_ACCEPTED',
    'OFFER_DECLINED',
    'OFFER_REJECTED',
    'OFFER_EXTENDED'
  ],
  joined: [
    'JOINED',
    'HIRED',
    'PLACED',
    'ONBOARDING'
  ],
  slots_pending: [
    'SLOTS_NOT_PUBLISHED',
    'SLOTS_PUBLISHED',
    'SLOTS_PENDING',
    'RESCHEDULE_REQUESTED'
  ]
});

// Comprehensive talent partner status group resolution
const resolveTalentStatusQuery = (rawStatus, rawTab) => {
  const s = String(rawStatus || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  const t = String(rawTab || '').trim().toLowerCase();

  // 1. If explicit status filter is applied, it completely overrides any active tab
  if (s && s !== 'ALL') {
    // S1 Review (Pre-screening review queue)
    if (
      s === 'S1_REVIEW' ||
      s === 'ADMIN_REVIEW' ||
      s === 'PENDING_REVIEW' ||
      s === 'PENDING_ADMIN_APPROVAL' ||
      s === 'ADMIN_PENDING' ||
      s === 'PRESCREEN_PENDING' ||
      s === 'REVIEW' ||
      s.includes('S1_REVIEW') ||
      s.includes('ADMIN_REVIEW')
    ) {
      return ['S1_REVIEW', 'ADMIN_REVIEW', 'PENDING_REVIEW', 'PENDING_ADMIN_APPROVAL', 'ADMIN_PENDING', 'CONSENT_CONFIRMED', 'PRESCREEN_PENDING'];
    }

    // Client Screen Select (Check BEFORE general select to avoid conflict)
    if (
      s === 'CLIENT_SCREEN_SELECT' ||
      s === 'COMPANY_SCREEN_SELECT' ||
      ((s.includes('CLIENT') || s.includes('COMPANY')) && s.includes('SELECT'))
    ) {
      return ['CLIENT_SCREEN_SELECT', 'COMPANY_SCREEN_SELECT', 'SHORTLISTED', 'COMPANY_SHORTLISTED', 'CLIENT_SHORTLISTED'];
    }

    // S1 Screen Select (Passed internal S1 screening)
    if (
      s === 'S1_SCREEN_SELECT' ||
      s === 'S1_SELECT' ||
      s === 'SCREEN_SELECT' ||
      s === 'S1_SCREEN_SELECTED' ||
      s === 'ADMIN_APPROVED' ||
      (s.includes('S1') && s.includes('SELECT'))
    ) {
      return ['S1_SCREEN_SELECT', 'S1_SELECTED', 'ADMIN_APPROVED', 'SCREEN_SELECTED', 'SCREEN_SELECT', 'SELECT_SCREEN', 'S1_SCREEN_SELECTED'];
    }

    // Client Screen Reject (Check BEFORE general S1 or reject)
    if (
      s === 'CLIENT_SCREEN_REJECT' ||
      s === 'COMPANY_SCREEN_REJECT' ||
      s === 'CLIENT_REJECTED' ||
      s === 'COMPANY_REJECTED' ||
      ((s.includes('CLIENT') || s.includes('COMPANY')) && s.includes('REJECT'))
    ) {
      return ['CLIENT_SCREEN_REJECT', 'COMPANY_SCREEN_REJECT', 'CLIENT_REJECTED', 'COMPANY_REJECTED', 'REJECTED'];
    }

    // S1 Screen Reject (Rejected during S1 review)
    if (
      s === 'S1_SCREEN_REJECT' ||
      s === 'S1_SCREEN_REJECTED' ||
      s === 'S1_REJECT' ||
      s === 'S1_REJECTED' ||
      s === 'ADMIN_REJECTED' ||
      s === 'ADMIN_SCREEN_REJECT' ||
      (s.includes('S1') && s.includes('REJECT'))
    ) {
      return ['S1_SCREEN_REJECT', 'S1_SCREEN_REJECTED', 'S1_REJECTED', 'ADMIN_REJECTED', 'ADMIN_SCREEN_REJECT'];
    }

    // Consent Pending / Consent
    if (s === 'CONSENT_PENDING' || s === 'CONSENT_SENT' || s === 'CONSENT_INITIATED' || s.includes('CONSENT_PENDING')) {
      return ['CONSENT_PENDING', 'CONSENT_SENT', 'CONSENT_INITIATED', 'DRAFT'];
    }

    if (s === 'CONSENT_CONFIRMED') {
      return ['CONSENT_CONFIRMED', 'S1_REVIEW'];
    }

    if (s === 'CONSENT_DENIED') {
      return ['CONSENT_DENIED'];
    }

    if (s === 'DRAFT') {
      return ['DRAFT'];
    }

    // Sent to Client / Client Review
    if (
      s === 'SENT_TO_CLIENT' ||
      s === 'SENT_TO_COMPANY' ||
      s === 'SUBMITTED' ||
      s === 'SUBMITTED_TO_COMPANY' ||
      s === 'SUBMITTED_TO_CLIENT' ||
      s === 'COMPANY_REVIEW' ||
      s === 'CLIENT_REVIEW' ||
      s === 'UNDER_REVIEW' ||
      s === 'REVIEWING' ||
      s.includes('SENT_TO') ||
      s.includes('CLIENT_REVIEW') ||
      s.includes('COMPANY_REVIEW')
    ) {
      return ['SENT_TO_CLIENT', 'SENT_TO_COMPANY', 'SUBMITTED', 'SUBMITTED_TO_COMPANY', 'SUBMITTED_TO_CLIENT', 'COMPANY_REVIEW', 'CLIENT_REVIEW', 'UNDER_REVIEW', 'REVIEWING'];
    }

    // Shortlisted
    if (s === 'SHORTLISTED') {
      return ['SHORTLISTED', 'CLIENT_SCREEN_SELECT', 'COMPANY_SCREEN_SELECT', 'SLOTS_NOT_PUBLISHED', 'SLOTS_PUBLISHED', 'ROUND_SELECTED_NEXT', 'ROUND_SELECTED_DIRECT_HR', 'ROUND_ON_HOLD'];
    }

    // Assessment Pending & Assessment Failed (Must check BEFORE generic reject)
    if (s === 'ASSESSMENT_FAILED') {
      return ['ASSESSMENT_FAILED'];
    }
    if (s === 'ASSESSMENT_PENDING' || s === 'ASSESSMENT' || s.includes('ASSESSMENT')) {
      return ['ASSESSMENT_PENDING', 'ASSESSMENT_LINK_SENT', 'ASSESSMENT_LINK_COMPLETE', 'ASSESSMENT_PASSED'];
    }

    // Offer Rejected / Declined (Must check BEFORE generic offer and generic reject)
    if (s === 'OFFER_REJECTED' || s === 'OFFER_DECLINED' || (s.includes('OFFER') && (s.includes('REJECT') || s.includes('DECLIN')))) {
      return ['OFFER_REJECTED', 'OFFER_DECLINED'];
    }

    // Specific Interview Outcomes / Rounds (Check BEFORE broad interview or reject)
    if (s === 'ROUND_REJECTED') {
      return ['ROUND_REJECTED'];
    }
    if (s === 'HR_REJECTED') {
      return ['HR_REJECTED'];
    }
    if (s === 'ROUND_SELECTED_NEXT' || s === 'PASSED_TO_NEXT_ROUND') {
      return ['ROUND_SELECTED_NEXT', 'ROUND_SELECTED_DIRECT_HR'];
    }
    if (s === 'ROUND_SELECTED_DIRECT_HR' || s === 'SKIPPED_TO_HR') {
      return ['ROUND_SELECTED_DIRECT_HR', 'ROUND_SELECTED_NEXT'];
    }
    if (s === 'ROUND_ON_HOLD') {
      return ['ROUND_ON_HOLD', 'INTERVIEW_CONDUCTED', 'INTERVIEWED'];
    }
    if (s === 'HR_ROUND_PENDING') {
      return ['HR_ROUND_PENDING', 'HR_ON_HOLD'];
    }
    if (s === 'HR_SELECTED') {
      return ['HR_SELECTED'];
    }
    if (s === 'HR_ON_HOLD') {
      return ['HR_ON_HOLD', 'HR_ROUND_PENDING'];
    }
    if (s === 'INTERVIEW_CONDUCTED' || s === 'INTERVIEWED') {
      return ['INTERVIEW_CONDUCTED', 'INTERVIEWED', 'ROUND_ON_HOLD'];
    }
    if (s === 'RESCHEDULE_REQUESTED') {
      return ['RESCHEDULE_REQUESTED', 'SLOTS_PENDING', 'SLOTS_NOT_PUBLISHED'];
    }
    if (s === 'INTERVIEW_SCHEDULED' || s === 'INTERVIEW_CONFIRMED') {
      return ['INTERVIEW_SCHEDULED', 'INTERVIEW_CONFIRMED', 'SLOT_ASSIGNED', 'SLOT_DETAILS_SHARED'];
    }

    // Slots Pending / Slots Published (Check BEFORE broad interview)
    if (s === 'SLOTS_PENDING' || s === 'SLOTS_NOT_PUBLISHED' || s === 'PENDING_INTERVIEW_SLOTS' || (s.includes('SLOT') && !s.includes('ASSIGN') && !s.includes('SHARE'))) {
      return TALENT_SUBMISSION_STATUS_GROUPS.slots_pending;
    }
    if (s === 'SLOT_ASSIGNED' || s === 'SLOT_DETAILS_SHARED' || s.includes('SLOT_BOOKED')) {
      return ['SLOT_ASSIGNED', 'SLOT_DETAILS_SHARED'];
    }

    // Active Interviews (Broad group)
    if (s === 'ACTIVE_INTERVIEWS' || s === 'INTERVIEW' || s.includes('INTERVIEW')) {
      return TALENT_SUBMISSION_STATUS_GROUPS.interview;
    }

    // Specific Offer statuses
    if (s === 'OFFER_ACCEPTED') {
      return ['OFFER_ACCEPTED'];
    }
    if (s === 'OFFER_SENT' || s === 'OFFERED' || s === 'OFFER_EXTENDED') {
      return ['OFFERED', 'OFFER_SENT'];
    }
    if (s === 'OFFER' || s.includes('OFFER')) {
      return ['OFFERED', 'OFFER_SENT', 'OFFER_ACCEPTED', 'OFFER_EXTENDED'];
    }

    // Joined / Placed
    if (s === 'JOINED' || s === 'HIRED' || s === 'PLACED' || s === 'ONBOARDING' || s.includes('JOIN')) {
      return TALENT_SUBMISSION_STATUS_GROUPS.joined;
    }

    // General Rejection (Matches all rejection variants)
    if (s === 'REJECT' || s === 'REJECTED' || s.includes('REJECT')) {
      return [
        'REJECTED',
        'CLIENT_REJECTED',
        'COMPANY_REJECTED',
        'S1_REJECTED',
        'S1_SCREEN_REJECT',
        'S1_SCREEN_REJECTED',
        'ADMIN_REJECTED',
        'ADMIN_SCREEN_REJECT',
        'ROUND_REJECTED',
        'HR_REJECTED',
        'OFFER_REJECTED',
        'OFFER_DECLINED',
        'ASSESSMENT_FAILED',
        'CLIENT_SCREEN_REJECT',
        'COMPANY_SCREEN_REJECT'
      ];
    }

    // Duplicates and withdrawals
    if (s.includes('DUPLICATE')) {
      return ['CLIENT_PORTAL_DUPLICATE', 'COMPANY_PORTAL_DUPLICATE'];
    }
    if (s.includes('DROP')) {
      return ['CANDIDATE_DROP'];
    }
    if (s.includes('WITHDRAW')) {
      return ['WITHDRAWN'];
    }

    // Fallback: match normalized and original status
    return [s, rawStatus].filter(Boolean);
  }

  // 2. Tab-based grouping when no specific status filter is chosen
  if (t === 'consent_pending') return TALENT_SUBMISSION_STATUS_GROUPS.consent_pending;
  if (t === 'interview') return TALENT_SUBMISSION_STATUS_GROUPS.interview;
  if (t === 'offer') return TALENT_SUBMISSION_STATUS_GROUPS.offer;
  if (t === 'joined') return TALENT_SUBMISSION_STATUS_GROUPS.joined;

  return null;
};

const getTalentSubmissionCounts = async (baseQuery, existingStatusBreakdown) => {
  const statusBreakdown = existingStatusBreakdown || await Candidate.aggregate([
    { $match: baseQuery },
    { $group: { _id: '$status', count: { $sum: 1 } } }
  ]);

  const countByStatus = new Map();
  statusBreakdown.forEach(({ _id, count }) => {
    const rawKey = String(_id || '').trim();
    const normalizedKey = rawKey.toUpperCase().replace(/[\s-]+/g, '_');
    countByStatus.set(normalizedKey, (countByStatus.get(normalizedKey) || 0) + count);
    if (!countByStatus.has(rawKey)) {
      countByStatus.set(rawKey, count);
    }
  });

  const countGroup = (statuses) => statuses.reduce(
    (total, candidateStatus) => {
      const norm = String(candidateStatus).trim().toUpperCase().replace(/[\s-]+/g, '_');
      return total + (countByStatus.get(norm) || countByStatus.get(candidateStatus) || 0);
    },
    0
  );

  const byStatus = {};
  statusBreakdown.forEach(item => {
    byStatus[item._id || 'UNKNOWN'] = item.count;
  });

  return {
    all: statusBreakdown.reduce((total, item) => total + item.count, 0),
    consent_pending: countGroup(TALENT_SUBMISSION_STATUS_GROUPS.consent_pending),
    interview: countGroup(TALENT_SUBMISSION_STATUS_GROUPS.interview),
    offer: countGroup(TALENT_SUBMISSION_STATUS_GROUPS.offer),
    joined: countGroup(TALENT_SUBMISSION_STATUS_GROUPS.joined),
    slots_pending: countGroup(TALENT_SUBMISSION_STATUS_GROUPS.slots_pending),
    byStatus
  };
};

// @desc    Get My Submissions
// @route   GET /api/talent-partners/submissions
exports.getMySubmissions = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const { page = 1, limit = 10, status, search, isManual, isInterview, tab = 'all', jobId, job: jobParam, company: companyParam, client: clientParam } = req.query;
    const parsedPage = Math.max(parseInt(page, 10) || 1, 1);
    const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 100);
    const skip = (parsedPage - 1) * parsedLimit;

    const partnerIds = [partner._id, req.user._id].filter(Boolean);
    const partnerMatch = {
      $or: [
        { submittedBy: { $in: partnerIds } },
        { partner: { $in: partnerIds } }
      ]
    };

    const andConditions = [partnerMatch];
    const baseCountsConditions = [partnerMatch];

    const targetJobId = jobId || jobParam;
    if (targetJobId && targetJobId !== 'all' && targetJobId !== 'ALL') {
      const jobObjId = mongoose.Types.ObjectId.isValid(targetJobId)
        ? new mongoose.Types.ObjectId(targetJobId)
        : targetJobId;
      const jobCond = { job: jobObjId };
      andConditions.push(jobCond);
      baseCountsConditions.push(jobCond);
    }

    const targetCompanyId = companyParam || clientParam;
    if (targetCompanyId && targetCompanyId !== 'all' && targetCompanyId !== 'ALL') {
      if (mongoose.Types.ObjectId.isValid(targetCompanyId)) {
        const compObjId = new mongoose.Types.ObjectId(targetCompanyId);
        // Find jobs belonging to this company as fallback for older candidates where candidate.company was not set
        const companyJobs = await Job.find({ company: compObjId }).select('_id').lean();
        const companyJobIds = companyJobs.map(j => j._id);
        
        const compCond = {
          $or: [
            { company: compObjId },
            { job: { $in: companyJobIds } }
          ]
        };
        andConditions.push(compCond);
        baseCountsConditions.push(compCond);
      } else {
        const compCond = { company: targetCompanyId };
        andConditions.push(compCond);
        baseCountsConditions.push(compCond);
      }
    }

    const resolvedStatuses = resolveTalentStatusQuery(status, isInterview === 'true' ? 'interview' : tab);

    if (resolvedStatuses && resolvedStatuses.length > 0) {
      const statusRegexes = resolvedStatuses.map(s => {
        const escaped = String(s).replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
        const pattern = escaped.replace(/_/g, '[\\s_-]*');
        return new RegExp(`^\\s*${pattern}\\s*$`, 'i');
      });

      andConditions.push({
        $or: [
          { status: { $in: resolvedStatuses } },
          { status: { $in: statusRegexes } }
        ]
      });
    }

    if (isManual === 'true') {
      const manualCond = {
        $or: [
          { poolCandidateRef: null },
          { poolCandidateRef: { $exists: false } }
        ]
      };
      andConditions.push(manualCond);
      baseCountsConditions.push(manualCond);
    } else if (isManual === 'false') {
      const notManualCond = {
        poolCandidateRef: { $ne: null, $exists: true }
      };
      andConditions.push(notManualCond);
      baseCountsConditions.push(notManualCond);
    }

    if (search && search.trim()) {
      const escapedSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escapedSearch, 'i');

      // Find matching jobs
      const matchingJobs = await Job.find({ title: rx }).select('_id');
      const jobIds = matchingJobs.map(j => j._id);

      // Find matching companies
      const matchingCompanies = await Company.find({ companyName: rx }).select('_id');
      const companyIds = matchingCompanies.map(c => c._id);

      const searchCond = {
        $or: [
          { firstName: rx },
          { lastName: rx },
          { email: rx },
          { mobile: rx },
          { job: { $in: jobIds } },
          { company: { $in: companyIds } }
        ]
      };
      andConditions.push(searchCond);
      baseCountsConditions.push(searchCond);
    }

    const query = andConditions.length === 1 ? andConditions[0] : { $and: andConditions };
    const baseCountsQuery = baseCountsConditions.length === 1 ? baseCountsConditions[0] : { $and: baseCountsConditions };

    const [rawSubmissions, total, counts] = await Promise.all([
      Candidate.find(query)
        .populate('job', 'title company commission salary uniqueId')
        .populate('company', 'companyName')
        .sort({ _id: -1 })
        .skip(skip)
        .limit(parsedLimit)
        .select(
          'firstName middleName lastName email mobile status ' +
          'profile.location profile.totalExperience profile.relevantExperience ' +
          'profile.noticePeriod profile.currentSalary profile.expectedSalary ' +
          'profile.writeup profile.currentCompany profile.currentDesignation ' +
          'resume interviewConfig whatsappConsent.status resumeAnalysis.profileScore ' +
          'resumeAnalysis.matchLevel createdAt job company assignedSlot commission payout rounds statusHistory'
        )
        .populate('assignedSlot', 'date startTime endTime status interviewMode interviewDetails interviewerName notes isTagged candidateId')
        .lean(),
      Candidate.countDocuments(query),
      getTalentSubmissionCounts(baseCountsQuery)
    ]);

    const submissions = rawSubmissions.map(sub => {
      if (sub.status === 'ROUND_ON_HOLD') {
        sub.status = 'INTERVIEW_CONDUCTED';
      } else if (sub.status === 'HR_ON_HOLD') {
        sub.status = 'HR_ROUND_PENDING';
      }
      return sub;
    });

    res.json({
      success: true,
      data: {
        submissions,
        pagination: {
          total,
          page: parsedPage,
          current: parsedPage,
          limit: parsedLimit,
          pages: Math.ceil(total / parsedLimit)
        },
        counts
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch submissions',
      error: error.message
    });
  }
};

async function checkAndElevateCandidateStatus(candidate, userId) {
  // Disabled: viewing candidate must not silently mutate their status to SLOTS_PUBLISHED in DB
  return;
}

// @desc    Get Single Submission
// @route   GET /api/talent-partners/submissions/:id
exports.getSubmission = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    const submission = await Candidate.findOne({
      _id: req.params.id,
      submittedBy: partner._id
    })
      .populate('job', 'title company commission salary uniqueId pipelineTemplate')
      .populate('company', 'companyName')
      .populate('assignedSlot', 'date startTime endTime status interviewMode interviewDetails interviewerName notes isTagged candidateId roundType');

    if (!submission) {
      return res.status(404).json({
        success: false,
        message: 'Submission not found'
      });
    }

    const submissionObj = submission.toObject();
    if (submissionObj.status === 'ROUND_ON_HOLD') {
      submissionObj.status = 'INTERVIEW_CONDUCTED';
    } else if (submissionObj.status === 'HR_ON_HOLD') {
      submissionObj.status = 'HR_ROUND_PENDING';
    }

    res.json({
      success: true,
      data: submissionObj
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch submission',
      error: error.message
    });
  }
};

// @desc    Update Candidate Submission Details (Before Consent Confirmation)
// @route   PUT /api/talent-partners/submissions/:id
exports.updateSubmission = async (req, res) => {
  try {
    const partner = await StaffingPartner.findOne({ user: req.user._id });
    if (!partner) {
      return res.status(404).json({ success: false, message: 'Partner profile not found' });
    }

    const submission = await Candidate.findOne({
      _id: req.params.id,
      submittedBy: partner._id
    });

    if (!submission) {
      return res.status(404).json({ success: false, message: 'Submission not found' });
    }

    // Check status lock
    const CONSENT_LOCKED_STATUSES = ['CONSENT_CONFIRMED', 'S1_REVIEW', 'S1_SCREEN_SELECT', 'S1_SCREEN_REJECT', 'S1_REJECTED', 'SENT_TO_CLIENT', 'SUBMITTED', 'COMPANY_REVIEW', 'CLIENT_REVIEW', 'SHORTLISTED', 'INTERVIEW_SCHEDULED', 'INTERVIEW_CONFIRMED', 'INTERVIEWED', 'OFFERED', 'OFFER_ACCEPTED', 'JOINED'];
    if (CONSENT_LOCKED_STATUSES.includes(submission.status)) {
      return res.status(403).json({
        success: false,
        message: 'Editing is locked because the candidate has already confirmed consent or is in active stages.'
      });
    }

    // Update main identity info
    const {
      firstName,
      middleName,
      lastName,
      email,
      mobile,
      location,
      willingToRelocate,
      totalExperience,
      relevantExperience,
      noticePeriod,
      currentSalary,
      expectedSalary,
      writeup,
      lastWorkingDay,
      currentCompany,
      currentDesignation,
      education
    } = req.body;

    if (firstName) submission.firstName = firstName.trim();
    if (middleName !== undefined) submission.middleName = middleName.trim();
    if (lastName) submission.lastName = lastName.trim();

    if (email) {
      submission.email = email.trim().toLowerCase();
    }

    if (mobile) {
      submission.mobile = mobile.trim();
      // Update whatsappConsent sentTo if it was pending
      if (submission.whatsappConsent && submission.status === 'CONSENT_PENDING') {
        submission.whatsappConsent.sentTo = mobile.trim();
      }
    }

    // Update profile object
    if (!submission.profile) submission.profile = {};
    if (location !== undefined) submission.profile.location = location.trim();
    if (willingToRelocate !== undefined && willingToRelocate !== null && willingToRelocate !== '') {
      const val = willingToRelocate === 'true' || willingToRelocate === true;
      submission.profile.willingToRelocate = val;
    }
    if (totalExperience !== undefined && totalExperience !== '') submission.profile.totalExperience = Number(totalExperience);
    if (relevantExperience !== undefined && relevantExperience !== '') submission.profile.relevantExperience = Number(relevantExperience);
    if (noticePeriod !== undefined) submission.profile.noticePeriod = noticePeriod;
    if (lastWorkingDay !== undefined) {
      submission.profile.lastWorkingDay = lastWorkingDay ? new Date(lastWorkingDay) : null;
    }
    if (currentSalary !== undefined && currentSalary !== '') submission.profile.currentSalary = Number(currentSalary);
    if (expectedSalary !== undefined && expectedSalary !== '') submission.profile.expectedSalary = Number(expectedSalary);
    if (writeup !== undefined) submission.profile.writeup = writeup.trim();
    if (currentCompany !== undefined) submission.profile.currentCompany = currentCompany.trim();
    if (currentDesignation !== undefined) submission.profile.currentDesignation = currentDesignation.trim();
    if (education !== undefined) {
      if (typeof education === 'string') {
        submission.profile.education = education.trim() ? [{ degree: education.trim() }] : [];
      } else if (Array.isArray(education)) {
        submission.profile.education = education;
      }
    }

    // If new resume file uploaded
    if (req.file && req.file.path) {
      submission.resume = {
        url: req.file.path,
        fileName: req.file.originalname,
        uploadedAt: new Date()
      };
    }

    await submission.save();

    // Also update pool candidate if referenced
    if (submission.poolCandidateRef) {
      const PartnerCandidate = require('../models/PartnerCandidate');
      const poolCandidate = await PartnerCandidate.findOne({
        _id: submission.poolCandidateRef,
        partner: partner._id
      });

      if (poolCandidate) {
        if (firstName) poolCandidate.firstName = firstName.trim();
        if (middleName !== undefined) poolCandidate.middleName = middleName.trim();
        if (lastName) poolCandidate.lastName = lastName.trim();
        if (email) poolCandidate.email = email.trim().toLowerCase();
        if (mobile) poolCandidate.mobile = mobile.trim();
        if (location !== undefined) poolCandidate.location = location.trim();
        if (willingToRelocate !== undefined && willingToRelocate !== null && willingToRelocate !== '') {
          poolCandidate.willingToRelocate = willingToRelocate === 'true' || willingToRelocate === true;
        }
        if (totalExperience !== undefined && totalExperience !== '') poolCandidate.totalExperience = Number(totalExperience);
        if (relevantExperience !== undefined && relevantExperience !== '') poolCandidate.relevantExperience = Number(relevantExperience);
        if (noticePeriod !== undefined) poolCandidate.noticePeriod = noticePeriod;
        if (currentSalary !== undefined && currentSalary !== '') poolCandidate.currentSalary = Number(currentSalary);
        if (expectedSalary !== undefined && expectedSalary !== '') poolCandidate.expectedSalary = Number(expectedSalary);
        if (writeup !== undefined) poolCandidate.writeup = writeup.trim();
        if (currentCompany !== undefined) poolCandidate.currentCompany = currentCompany.trim();
        if (currentDesignation !== undefined) poolCandidate.currentDesignation = currentDesignation.trim();
        if (education !== undefined) {
          poolCandidate.education = typeof education === 'string' ? education.trim() : (education?.[0]?.degree || '');
        }

        if (req.file && req.file.path) {
          poolCandidate.resume = {
            url: req.file.path,
            fileName: req.file.originalname,
            uploadedAt: new Date()
          };
        }

        if (req.body.tags !== undefined) {
          let tagsArray = [];
          if (Array.isArray(req.body.tags)) {
            tagsArray = req.body.tags;
          } else if (typeof req.body.tags === 'string') {
            tagsArray = req.body.tags.split(',').map(t => t.trim()).filter(Boolean);
          }
          poolCandidate.tags = tagsArray;
        }

        await poolCandidate.save();
      }
    }

    res.json({
      success: true,
      message: 'Candidate details updated successfully',
      data: submission
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to update candidate details',
      error: error.message
    });
  }
};


// ============================================================
// RESEND WHATSAPP CONSENT
// ============================================================

// @desc    Resend WhatsApp consent to candidate
// @route   POST /api/talent-partners/submissions/:id/resend-consent
// @access  Talent Partner — only when candidate status is CONSENT_PENDING
exports.resendConsent = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });

    if (!partner) {
      return res.status(404).json({ success: false, message: 'Partner profile not found' });
    }

    const candidate = await Candidate.findOne({
      _id: req.params.id,
      submittedBy: partner._id
    }).populate('job', 'title company');

    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Submission not found' });
    }

    // Allow resend if:
    //  • consent is pending / never responded
    //  • draft (consent never sent)
    //  • WITHDRAWN (link expired or withdrawn)
    const allowedResendStatuses = ['CONSENT_PENDING', 'DRAFT', 'WITHDRAWN'];
    if (!allowedResendStatuses.includes(candidate.status)) {
      return res.status(400).json({
        success: false,
        message: candidate.status === 'CONSENT_CONFIRMED'
          ? 'Candidate has already confirmed consent. Resend is not allowed.'
          : `Cannot resend consent. Current status is: ${candidate.status}`
      });
    }

    const whatsappService = require('../services/whatsappService');
    const Company = require('../models/Company');
    const crypto = require('crypto');

    const company = await Company.findById(candidate.job?.company || candidate.company).select('companyName');
    const companyName = company?.companyName || 'a leading company';

    // Always generate a fresh token on resend to invalidate any old/expired WhatsApp links
    const consentToken = crypto.randomBytes(32).toString('hex');
    if (!candidate.whatsappConsent) candidate.whatsappConsent = {};
    candidate.whatsappConsent.token = consentToken;
    candidate.whatsappConsent.sentTo = candidate.mobile;

    // Set/refresh consent expiration to 48 hours from now
    const consentExpiry = new Date(Date.now() + 48 * 60 * 60 * 1000);
    candidate.whatsappConsent.expiresAt = consentExpiry;

    const result = await whatsappService.sendCandidateConsent(
      candidate.mobile,
      candidate.firstName,
      candidate.job?.title || 'the role',
      companyName,
      consentToken
    );

    if (!result.success) {
      return res.status(500).json({ success: false, message: 'Failed to resend WhatsApp consent', error: result.error });
    }

    // Update consent timestamps and promote DRAFT / WITHDRAWN → CONSENT_PENDING
    if (!candidate.whatsappConsent) candidate.whatsappConsent = {};
    candidate.whatsappConsent.status = 'PENDING';
    candidate.whatsappConsent.resentAt = new Date();
    candidate.whatsappConsent.sentAt = new Date();

    const previousStatus = candidate.status;
    candidate.status = 'CONSENT_PENDING';

    candidate.statusHistory.push({
      status: 'CONSENT_PENDING',
      changedBy: req.user._id,
      changedAt: new Date(),
      notes: previousStatus === 'DRAFT'
        ? 'WhatsApp consent sent for the first time (from DRAFT) by partner'
        : previousStatus === 'WITHDRAWN'
          ? 'WhatsApp consent resent after previous link expired (from WITHDRAWN) by partner'
          : 'WhatsApp consent resent by partner'
    });
    await candidate.save();

    console.log(`[CONSENT] 🔄 Resent to ${candidate.mobile} by partner ${partner._id}`);

    res.json({
      success: true,
      message: `WhatsApp consent resent to ${candidate.firstName} (${candidate.mobile})`
    });

  } catch (error) {
    console.error('[CONSENT] Resend error:', error);
    res.status(500).json({ success: false, message: 'Failed to resend consent', error: error.message });
  }
};

// ============================================================
// WITHDRAW CANDIDATE
// ============================================================

// @desc    Withdraw Candidate
// @route   PUT /api/talent-partners/submissions/:id/withdraw
exports.withdrawCandidate = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });
    const { reason } = req.body;

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Partner profile not found'
      });
    }

    const candidate = await Candidate.findOne({
      _id: req.params.id,
      submittedBy: partner._id
    });

    if (!candidate) {
      return res.status(404).json({
        success: false,
        message: 'Submission not found or does not belong to you'
      });
    }

    // Early-stage candidates bypass lifecycle service
    // These statuses haven't reached the company yet
    const earlyStageStatuses = [
      'DRAFT',
      'CONSENT_PENDING',
      'CONSENT_CONFIRMED',
      'S1_REVIEW',
      'S1_SCREEN_SELECT',
      'S1_SCREEN_REJECT',
      'S1_REJECTED',
      'CONSENT_DENIED'
    ];

    if (earlyStageStatuses.includes(candidate.status)) {
      const previousStatus = candidate.status;

      candidate.status = 'WITHDRAWN';
      candidate.statusHistory.push({
        status: 'WITHDRAWN',
        changedBy: req.user._id,
        changedAt: new Date(),
        notes: reason || 'Withdrawn by Talent Partner'
      });
      await candidate.save();

      return res.json({
        success: true,
        message: 'Candidate withdrawn successfully',
        data: {
          candidateId: candidate._id,
          previousStatus,
          newStatus: 'WITHDRAWN'
        }
      });
    }

    // For candidates already visible to company — use lifecycle service
    const candidateLifecycleService = require('../services/candidateLifecycleService');

    try {
      const updated = await candidateLifecycleService.updateStatus(
        candidate._id,
        'WITHDRAWN',
        req.user._id,
        'talent_partner',
        reason || 'Withdrawn by Talent Partner'
      );

      res.json({
        success: true,
        message: 'Candidate withdrawn successfully',
        data: {
          candidateId: updated._id,
          previousStatus: candidate.status,
          newStatus: 'WITHDRAWN'
        }
      });
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({
          success: false,
          message: error.message,
          currentStatus: candidate.status,
          allowedTransitions: error.allowedTransitions
        });
      }
      throw error;
    }

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Withdrawal failed',
      error: error.message
    });
  }
};

// ============================================================
// DASHBOARD
// ============================================================

// @desc    Get Dashboard Stats
// @route   GET /api/talent-partners/dashboard
exports.getDashboard = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId }).populate(
      'user',
      'emailVerified mobileVerified'
    );

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const PartnerCandidate = require('../models/PartnerCandidate');
    const JobInterest = require('../models/JobInterest');

    const isFreelancer = partner.partnerType === 'freelancer' || req.user.role === 'freelancer';
    const isSubAdmin = !isFreelancer && !!req.user.createdBy;
    const permissions = isSubAdmin ? (req.user.permissions || []) : [];
    const canViewMaster = isFreelancer || !isSubAdmin || permissions.includes('VIEW_DASHBOARD_MASTER');
    const canViewSelf = isFreelancer || !isSubAdmin || permissions.includes('VIEW_DASHBOARD_SELF');

    // Scope selection: 'self' or 'master' (freelancers are always master scope)
    let requestedScope = req.query.scope;
    if (isFreelancer) {
      requestedScope = 'master';
    } else if (requestedScope !== 'self' && requestedScope !== 'master') {
      requestedScope = canViewMaster ? 'master' : 'self';
    }
    const effectiveScope = isFreelancer ? 'master' : ((!canViewMaster) ? 'self' : requestedScope);

    let partnerBaseQuery;
    const partnerIds = [partner._id, partner.user, req.user._id].filter(Boolean);
    if (effectiveScope === 'self' && !isFreelancer) {
      partnerBaseQuery = {
        $or: [
          { submittedByUser: req.user._id },
          { submittedBy: req.user._id }
        ]
      };
    } else {
      partnerBaseQuery = {
        $or: [
          { submittedBy: { $in: partnerIds } },
          { partner: { $in: partnerIds } },
          { submittedByUser: { $in: partnerIds } }
        ]
      };
    }

    // 1. Worked Jobs Count (unique jobs partner has submitted candidate(s) to)
    const workedJobs = await Candidate.distinct('job', partnerBaseQuery);
    const totalWorkedJobs = workedJobs.length;

    // 2. Shortlisted Jobs Count (active jobs shortlisted by partner in JobInterest, matching /interested-jobs page)
    const interestedJobsCount = await JobInterest.countDocuments({
      partner: partner._id,
      status: 'ACTIVE'
    });
    const shortlistedCandidateJobs = await Candidate.distinct('job', {
      ...partnerBaseQuery,
      status: { $in: ['SHORTLISTED', 'INTERVIEW_SCHEDULED', 'INTERVIEW_CONFIRMED', 'INTERVIEWED', 'SLOT_ASSIGNED', 'SLOT_DETAILS_SHARED', 'OFFERED', 'OFFER_ACCEPTED', 'JOINED'] }
    });
    const totalShortlistedJobs = interestedJobsCount > 0 ? interestedJobsCount : shortlistedCandidateJobs.length;

    // 3. Total Candidates in Partner's Candidate Pool
    const totalPoolCandidates = await PartnerCandidate.countDocuments({ partner: partner._id });

    // 4. Total Manual Candidates submitted to jobs (where poolCandidateRef is null/undefined)
    const totalManualSubmissions = await Candidate.countDocuments({
      ...partnerBaseQuery,
      $and: [
        {
          $or: [
            { poolCandidateRef: null },
            { poolCandidateRef: { $exists: false } }
          ]
        }
      ]
    });

    // 5. Active Interviews count
    const activeInterviewsCount = await Candidate.countDocuments({
      ...partnerBaseQuery,
      status: { $in: TALENT_SUBMISSION_STATUS_GROUPS.interview }
    });

    // 6. Calculate monthly placements for the last 6 months dynamically
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 5);
    sixMonthsAgo.setDate(1);
    sixMonthsAgo.setHours(0, 0, 0, 0);

    const monthlyPlacements = await Candidate.aggregate([
      {
        $match: {
          ...partnerBaseQuery,
          status: { $in: ['JOINED', 'OFFER_ACCEPTED', 'HIRED', 'PLACED'] },
          createdAt: { $gte: sixMonthsAgo }
        }
      },
      {
        $group: {
          _id: {
            year: { $year: '$createdAt' },
            month: { $month: '$createdAt' }
          },
          count: { $sum: 1 }
        }
      },
      { $sort: { '_id.year': 1, '_id.month': 1 } }
    ]);

    const placementData = [];
    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

    for (let i = 5; i >= 0; i--) {
      const d = new Date();
      d.setMonth(d.getMonth() - i);
      const year = d.getFullYear();
      const monthIndex = d.getMonth(); // 0-11
      const label = `${monthNames[monthIndex]} ${year}`;

      const match = monthlyPlacements.find(item => item._id.year === year && item._id.month === (monthIndex + 1));
      placementData.push({
        month: label,
        placements: match ? match.count : 0
      });
    }

    const rawRecentSubmissions = await Candidate.find(partnerBaseQuery)
      .populate('job', 'title status')
      .populate('company', 'companyName')
      .sort({ createdAt: -1 })
      .limit(5)
      .lean();

    const recentSubmissions = rawRecentSubmissions.map(sub => {
      if (sub.status === 'ROUND_ON_HOLD') {
        sub.status = 'INTERVIEW_CONDUCTED';
      } else if (sub.status === 'HR_ON_HOLD') {
        sub.status = 'HR_ROUND_PENDING';
      }
      return sub;
    });

    const statusBreakdown = await Candidate.aggregate([
      { $match: partnerBaseQuery },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]);
    const counts = await getTalentSubmissionCounts(partnerBaseQuery, statusBreakdown);

    const mappedStatusBreakdown = [];
    statusBreakdown.forEach(item => {
      let mappedStatus = item._id;
      if (mappedStatus === 'ROUND_ON_HOLD') {
        mappedStatus = 'INTERVIEW_CONDUCTED';
      } else if (mappedStatus === 'HR_ON_HOLD') {
        mappedStatus = 'HR_ROUND_PENDING';
      }
      const existing = mappedStatusBreakdown.find(x => x._id === mappedStatus);
      if (existing) {
        existing.count += item.count;
      } else {
        mappedStatusBreakdown.push({ _id: mappedStatus, count: item.count });
      }
    });

    const availableJobsCount = await jobAccessService.getAccessibleJobsCount(partner.subscription?.plan || 'FREE');

    const profileCompletion = partner.profileCompletion ? (partner.profileCompletion.toObject ? partner.profileCompletion.toObject() : partner.profileCompletion) : {};

    // Force basicInfo to false if email or mobile is not verified
    if (!partner.user?.emailVerified || !partner.user?.mobileVerified) {
      profileCompletion.basicInfo = false;
    }

    const completionKeys = Object.keys(profileCompletion).filter(k => !k.startsWith('$') && k !== '_id' && k !== 'id');
    const totalSections = completionKeys.length;
    const completedSections = completionKeys.filter(k => !!profileCompletion[k]).length;
    const completionPercentage = totalSections > 0 ? Math.round((completedSections / totalSections) * 100) : 0;

    const Payout = require('../models/Payout');

    const isSelfScope = effectiveScope === 'self';

    // Calculate actual earnings from completed/eligible payouts if available
    let aggregatedEarnings = 0;
    try {
      const actualEarningsAgg = await Payout.aggregate([
        { $match: { staffingPartner: partner._id, status: { $in: ['PAID', 'ELIGIBLE', 'APPROVED'] } } },
        { $group: { _id: null, total: { $sum: '$amount.netPayable' } } }
      ]);
      aggregatedEarnings = actualEarningsAgg[0]?.total || 0;
    } catch (e) {
      console.warn('[DASHBOARD] Payout aggregation fallback:', e.message);
    }
    const finalEarnings = Math.max(aggregatedEarnings, partner.metrics?.totalEarnings || 0);

    const earningsSummary = isSelfScope ? {
      totalEarnings: 0,
      pendingPayouts: 0,
      eligiblePayouts: 0,
      paidOut: 0,
      totalPlacements: counts.joined || 0
    } : {
      totalEarnings: finalEarnings,
      pendingPayouts: partner.metrics?.pendingPayouts || 0,
      eligiblePayouts: partner.metrics?.eligiblePayouts || 0,
      paidOut: partner.metrics?.paidOut || 0,
      totalPlacements: counts.joined || partner.metrics?.totalPlacements || 0
    };

    const upcomingDate = new Date();
    upcomingDate.setDate(upcomingDate.getDate() + 30);

    const upcomingPayouts = isSelfScope ? [] : await Payout.find({
      staffingPartner: partner._id,
      status: 'PENDING',
      'replacementGuarantee.endDate': {
        $gte: new Date(),
        $lte: upcomingDate
      }
    })
      .populate('candidate', 'firstName lastName')
      .sort({ 'replacementGuarantee.endDate': 1 })
      .limit(5);

    const recentPayouts = isSelfScope ? [] : await Payout.find({
      staffingPartner: partner._id,
      status: { $in: ['PAID', 'ELIGIBLE', 'APPROVED'] }
    })
      .populate('candidate', 'firstName lastName')
      .sort({ updatedAt: -1 })
      .limit(5);

    res.json({
      success: true,
      data: {
        scope: effectiveScope,
        canViewMaster,
        canViewSelf,
        partner: {
          name: partner.firmName || `${partner.firstName} ${partner.lastName}`,
          firmName: partner.firmName,
          firstName: partner.firstName,
          lastName: partner.lastName,
          verificationStatus: partner.verificationStatus
        },
        metrics: {
          ...partner.metrics,
          totalWorkedJobs,
          totalShortlistedJobs,
          totalPoolCandidates,
          totalManualSubmissions,
          activeInterviewsCount: counts.interview || activeInterviewsCount,
          totalPlacements: counts.joined || partner.metrics.totalPlacements || 0
        },
        subscription: partner.subscription,
        profileCompletion: {
          ...profileCompletion,
          percentage: completionPercentage
        },
        earnings: {
          summary: earningsSummary,
          upcomingPayouts: upcomingPayouts.map(p => ({
            _id: p._id,
            candidate: p.candidate ? `${p.candidate.firstName || ''} ${p.candidate.lastName || ''}`.trim() || 'N/A' : 'N/A',
            amount: p.amount?.netPayable ?? 0,
            eligibleDate: p.replacementGuarantee?.endDate,
            daysRemaining: typeof p.getDaysRemaining === 'function' ? p.getDaysRemaining() : 0
          })),
          recentPayouts: recentPayouts.map(p => ({
            _id: p._id,
            candidate: p.candidate ? `${p.candidate.firstName || ''} ${p.candidate.lastName || ''}`.trim() || 'N/A' : 'N/A',
            amount: p.amount?.netPayable ?? 0,
            status: p.status,
            paidAt: p.payment?.paidAt
          }))
        },
        recentSubmissions,
        counts,
        statusBreakdown: mappedStatusBreakdown,
        availableJobsCount,
        placementData
      }
    });
  } catch (error) {
    console.error('[PARTNER] Dashboard error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch dashboard',
      error: error.message
    });
  }
};

// ============================================================
// EARNINGS & PAYOUTS
// ============================================================

// @desc    Get Earnings / Payouts list
// @route   GET /api/talent-partners/earnings
exports.getEarnings = async (req, res) => {
  try {
    const Payout = require('../models/Payout');
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const { page = 1, limit = 20, status } = req.query;
    const sanitizedPage = Math.max(1, parseInt(page));
    const sanitizedLimit = Math.min(50, Math.max(1, parseInt(limit)));
    const skip = (sanitizedPage - 1) * sanitizedLimit;

    const query = { staffingPartner: partner._id };
    if (status) query.status = status;

    const [payouts, total] = await Promise.all([
      Payout.find(query)
        .populate('candidate', 'firstName lastName')
        .populate('job', 'title')
        .populate('company', 'companyName')
        .populate('partnerInvoice', 'invoiceNumber status')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(sanitizedLimit),
      Payout.countDocuments(query)
    ]);

    const enrichedPayouts = payouts.map(p => ({
      ...(p.toObject ? p.toObject() : p),
      daysRemaining: typeof p.getDaysRemaining === 'function' ? p.getDaysRemaining() : 0,
      isEligible: typeof p.checkEligibility === 'function' ? p.checkEligibility() : false,
      candidateName: p.candidate ? `${p.candidate.firstName || ''} ${p.candidate.lastName || ''}`.trim() || 'N/A' : 'N/A'
    }));

    const summary = {
      totalEarnings: partner.metrics.totalEarnings || 0,
      pendingPayouts: partner.metrics.pendingPayouts || 0,
      eligiblePayouts: partner.metrics.eligiblePayouts || 0,
      paidOut: partner.metrics.paidOut || 0,
      forfeitedAmount: partner.metrics.forfeitedAmount || 0,
      totalPlacements: partner.metrics.totalPlacements || 0
    };

    const statusBreakdown = await Payout.aggregate([
      { $match: { staffingPartner: partner._id } },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          amount: { $sum: '$amount.netPayable' }
        }
      }
    ]);

    const upcomingDate = new Date();
    upcomingDate.setDate(upcomingDate.getDate() + 30);

    const upcomingEligible = await Payout.find({
      staffingPartner: partner._id,
      status: 'PENDING',
      'replacementGuarantee.endDate': {
        $gte: new Date(),
        $lte: upcomingDate
      }
    })
      .populate('candidate', 'firstName lastName')
      .populate('job', 'title')
      .sort({ 'replacementGuarantee.endDate': 1 })
      .limit(10);

    res.json({
      success: true,
      data: {
        summary,
        statusBreakdown: statusBreakdown.reduce((acc, item) => {
          acc[item._id] = { count: item.count, amount: item.amount };
          return acc;
        }, {}),
        payouts: enrichedPayouts,
        upcomingEligible: upcomingEligible.map(p => ({
          _id: p._id,
          candidate: p.candidate ? `${p.candidate.firstName || ''} ${p.candidate.lastName || ''}`.trim() || 'N/A' : 'N/A',
          job: p.job?.title || 'N/A',
          amount: p.amount?.netPayable ?? 0,
          eligibleDate: p.replacementGuarantee?.endDate,
          daysRemaining: typeof p.getDaysRemaining === 'function' ? p.getDaysRemaining() : 0
        })),
        pagination: {
          current: sanitizedPage,
          pages: Math.ceil(total / sanitizedLimit),
          total
        }
      }
    });
  } catch (error) {
    console.error('[PARTNER] Get earnings error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch earnings',
      error: error.message
    });
  }
};

// @desc    Get single payout details
// @route   GET /api/talent-partners/earnings/:id
exports.getPayoutDetails = async (req, res) => {
  try {
    const Payout = require('../models/Payout');
    const partner = await StaffingPartner.findOne({ user: req.user._id });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const payout = await Payout.findOne({
      _id: req.params.id,
      staffingPartner: partner._id
    })
      .populate('candidate', 'firstName lastName email offer joining')
      .populate('job', 'title company')
      .populate('company', 'companyName')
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
      message: 'Failed to fetch payout details',
      error: error.message
    });
  }
};

// ============================================================
// INVOICES
// ============================================================

// @desc    Get partner invoices list
// @route   GET /api/talent-partners/invoices
exports.getInvoices = async (req, res) => {
  try {
    const Invoice = require('../models/Invoice');
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const { page = 1, limit = 20, status } = req.query;
    const sanitizedPage = Math.max(1, parseInt(page));
    const sanitizedLimit = Math.min(50, Math.max(1, parseInt(limit)));
    const skip = (sanitizedPage - 1) * sanitizedLimit;

    const query = {
      staffingPartner: partner._id,
      invoiceType: 'PARTNER_TO_SYNCRO1'
    };
    if (status) query.status = status;

    const [invoices, total] = await Promise.all([
      Invoice.find(query)
        .populate('candidate', 'firstName lastName')
        .populate('job', 'title')
        .populate('company', 'companyName')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(sanitizedLimit),
      Invoice.countDocuments(query)
    ]);

    res.json({
      success: true,
      data: {
        invoices,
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
      message: 'Failed to fetch invoices',
      error: error.message
    });
  }
};

// @desc    Get single invoice
// @route   GET /api/talent-partners/invoices/:id
exports.getInvoice = async (req, res) => {
  try {
    const Invoice = require('../models/Invoice');
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });

    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const invoice = await Invoice.findOne({
      _id: req.params.id,
      staffingPartner: partner._id
    })
      .populate('candidate', 'firstName lastName email offer joining commission')
      .populate('job', 'title')
      .populate('company', 'companyName')
      .populate('linkedPayout');

    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Invoice not found'
      });
    }

    res.json({
      success: true,
      data: invoice
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch invoice',
      error: error.message
    });
  }
};

// @desc    Get Worked Jobs (Jobs the partner has submitted candidates to)
// @route   GET /api/talent-partners/worked-jobs
exports.getWorkedJobs = async (req, res) => {
  try {
    const partnerUserId = req.user.createdBy || req.user._id;
    const partner = await StaffingPartner.findOne({ user: partnerUserId });
    if (!partner) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const {
      limit = 10, page = 1, search,
      category, location, experienceLevel, companyName,
      salaryMin, salaryMax, workMode, isUrgent
    } = req.query;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Construct match object
    const filterMatch = {};
    const andConditions = [];

    if (search) {
      filterMatch['$or'] = [
        { 'jobDetails.title': { $regex: search, $options: 'i' } },
        { 'jobDetails.uniqueId': { $regex: search, $options: 'i' } },
        { 'companyDetails.companyName': { $regex: search, $options: 'i' } }
      ];
    }

    if (category) filterMatch['jobDetails.category'] = category;

    if (experienceLevel) filterMatch['jobDetails.experienceLevel'] = experienceLevel;

    if (isUrgent !== undefined && isUrgent !== '') {
      filterMatch['jobDetails.isUrgent'] = isUrgent === 'true';
    }

    if (salaryMin) filterMatch['jobDetails.salary.max'] = { $gte: Number(salaryMin) };
    if (salaryMax) filterMatch['jobDetails.salary.min'] = { $lte: Number(salaryMax) };

    if (location) {
      const cities = location.split(',').map(s => s.trim()).filter(Boolean);
      if (cities.length > 0) {
        const cityConditions = cities.map(city => {
          const escaped = city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return { 'jobDetails.location.city': new RegExp(escaped, 'i') };
        });
        andConditions.push({ $or: cityConditions });
      }
    }

    if (companyName) {
      const companies = companyName.split(',').map(s => s.trim()).filter(Boolean);
      if (companies.length > 0) {
        const companyConditions = companies.map(name => {
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return { 'companyDetails.companyName': new RegExp(escaped, 'i') };
        });
        andConditions.push({ $or: companyConditions });
      }
    }

    if (workMode) {
      const modes = workMode.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (modes.length > 0) {
        const modeConditions = [];
        if (modes.includes('remote')) modeConditions.push({ 'jobDetails.location.isRemote': true });
        if (modes.includes('hybrid')) modeConditions.push({ 'jobDetails.location.isHybrid': true });
        if (modes.includes('onsite')) modeConditions.push({ 'jobDetails.location.isOnSite\\\\\\\\\  ': true });
        if (modeConditions.length > 0) {
          andConditions.push({ $or: modeConditions });
        }
      }
    }

    if (andConditions.length > 0) {
      filterMatch['$and'] = andConditions;
    }

    // Aggregate unique jobs this partner has submitted candidates to
    const partnerIds = [partner._id, partner.user, req.user._id].filter(Boolean);
    const pipeline = [
      {
        $match: {
          $or: [
            { submittedBy: { $in: partnerIds } },
            { partner: { $in: partnerIds } },
            { submittedByUser: { $in: partnerIds } }
          ]
        }
      },
      {
        $group: {
          _id: "$job",
          submissionCount: { $sum: 1 },
          lastSubmittedAt: { $max: "$createdAt" },
          statusCounts: {
            $push: "$status"
          }
        }
      },
      {
        $lookup: {
          from: "jobs",
          localField: "_id",
          foreignField: "_id",
          as: "jobDetails"
        }
      },
      { $unwind: "$jobDetails" },
      {
        $lookup: {
          from: "companies",
          localField: "jobDetails.company",
          foreignField: "_id",
          as: "companyDetails"
        }
      },
      { $unwind: { path: "$companyDetails", preserveNullAndEmptyArrays: true } }
    ];

    if (Object.keys(filterMatch).length > 0) {
      pipeline.push({ $match: filterMatch });
    }

    pipeline.push(
      { $sort: { lastSubmittedAt: -1 } },
      {
        $facet: {
          metadata: [{ $count: "total" }],
          data: [{ $skip: skip }, { $limit: parseInt(limit) }],
          locations: [{ $unwind: "$jobDetails.location.city" }, { $group: { _id: "$jobDetails.location.city" } }],
          companies: [{ $match: { "companyDetails.companyName": { $ne: null } } }, { $group: { _id: "$companyDetails.companyName" } }]
        }
      }
    );

    const Candidate = require('../models/Candidate');
    const aggregationResult = await Candidate.aggregate(pipeline).allowDiskUse(true);

    const total = aggregationResult[0].metadata[0]?.total || 0;

    // Process filter options
    const uniqueLocations = aggregationResult[0].locations.map(l => l._id).filter(Boolean).sort();
    const uniqueCompanies = aggregationResult[0].companies.map(c => c._id).filter(Boolean).sort();
    const items = aggregationResult[0].data.map(item => {
      const statuses = item.statusCounts || [];
      const hired = statuses.filter(s => s === 'HIRED').length;
      const rejected = statuses.filter(s => s === 'REJECTED').length;
      const interviewing = statuses.filter(s => ['SLOT_ASSIGNED', 'INTERVIEW_SCHEDULED', 'INTERVIEWED', 'SLOT_DETAILS_SHARED'].includes(s)).length;
      const active = statuses.length - hired - rejected - interviewing;
      return {
        job: {
          _id: item.jobDetails._id,
          title: item.jobDetails.title,
          category: item.jobDetails.category,
          employmentType: item.jobDetails.employmentType,
          status: item.jobDetails.status,
          location: item.jobDetails.location,
          salary: item.jobDetails.salary,
          uniqueId: item.jobDetails.uniqueId
        },
        company: {
          _id: item.companyDetails?._id,
          companyName: item.companyDetails?.companyName || "N/A"
        },
        stats: {
          total: item.submissionCount,
          active,
          interviewing,
          hired,
          rejected
        },
        lastSubmittedAt: item.lastSubmittedAt
      };
    });

    res.json({
      success: true,
      data: {
        jobs: items,
        pagination: {
          page: parseInt(page),
          pages: Math.ceil(total / parseInt(limit)),
          total
        },
        filterOptions: {
          locations: uniqueLocations,
          companies: uniqueCompanies
        }
      }
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch worked jobs',
      error: error.message
    });
  }
};
// ==================== SCREENING QUESTIONS (Partner side) ====================

/**
 * @desc   Get screening questions for a job (partner fetches before submitting)
 * @route  GET /api/talent-partners/jobs/:jobId/screening-questions
 * @access StaffingPartner
 */
exports.getJobScreeningQuestionsForPartner = async (req, res) => {
  try {
    const { jobId } = req.params;

    // Verify job is active
    const job = await Job.findById(jobId);
    if (!job) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    const questions = await ScreeningQuestion.find({ job: jobId })
      .select('_id questionText answerType idealAnswer isRequired order')
      .sort({ order: 1 });

    return res.json({
      success: true,
      data: { questions, hasQuestions: questions.length > 0 }
    });
  } catch (error) {
    console.error('getJobScreeningQuestionsForPartner error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch screening questions', error: error.message });
  }
};

// ============================================================
// TALENT PARTNER SUB-ADMIN MANAGEMENT
// ============================================================

const crypto = require('crypto');
const {
  TALENT_PARTNER_ALL_PERMISSIONS,
  TALENT_PARTNER_PERMISSION_GROUPS,
  TALENT_PARTNER_SUB_ADMIN_BUNDLES
} = require('../utils/permissions');

// Generate a secure random password
const generatePassword = () => {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const special = '@#$!';
  const all = upper + lower + digits + special;
  const rand = (str) => str[crypto.randomInt(str.length)];
  const base = rand(upper) + rand(lower) + rand(digits) + rand(special);
  const rest = Array.from({ length: 8 }, () => rand(all)).join('');
  return (base + rest).split('').sort(() => crypto.randomInt(3) - 1).join('');
};

const isValidEmail = (email) => {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
};

const validateTalentPartnerPermissions = (permissions = []) => {
  if (!Array.isArray(permissions)) return false;
  return permissions.every((p) => TALENT_PARTNER_ALL_PERMISSIONS.includes(p));
};

// @desc    Create talent partner sub-admin
// @route   POST /api/talent-partners/sub-admins
// @access  Talent Partner (Main User only)
exports.createSubAdmin = async (req, res) => {
  try {
    const emailService = require('../services/emailService');
    const {
      firstName = '',
      lastName = '',
      email,
      mobile,
      permissions = [],
      bundle,
      status = 'ACTIVE'
    } = req.body;

    if (!email || !mobile) {
      return res.status(400).json({
        success: false,
        message: 'Email and WhatsApp number are required'
      });
    }

    if (!firstName.trim() || !lastName.trim()) {
      return res.status(400).json({
        success: false,
        message: 'First name and last name are required'
      });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const normalizedMobile = mobile.replace(/\D/g, '').slice(-10);

    if (!isValidEmail(normalizedEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid email address.'
      });
    }

    if (normalizedMobile.length !== 10) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid 10-digit WhatsApp/mobile number.'
      });
    }

    const existingUser = await User.findOne({
      $or: [
        { email: normalizedEmail },
        { mobile: normalizedMobile }
      ]
    });

    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'User with this email or WhatsApp number already exists'
      });
    }

    let finalPermissions = permissions;

    // If bundle provided and permissions not provided, use bundle
    if ((!permissions || permissions.length === 0) && bundle) {
      if (!TALENT_PARTNER_SUB_ADMIN_BUNDLES[bundle]) {
        return res.status(400).json({
          success: false,
          message: 'Invalid permission bundle'
        });
      }
      finalPermissions = TALENT_PARTNER_SUB_ADMIN_BUNDLES[bundle];
    }

    if (!validateTalentPartnerPermissions(finalPermissions)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid permissions provided'
      });
    }

    // Auto-generate a secure password
    const autoPassword = generatePassword();

    const subAdmin = await User.create({
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      email: normalizedEmail,
      mobile: normalizedMobile,
      password: autoPassword,
      role: 'talent_partner',
      status: status || 'DETAILS_SHARED',
      permissions: [...new Set(finalPermissions)],
      createdBy: req.user._id,
      isPartnerSubAdmin: true,
      emailVerified: true,
      mobileVerified: true,
      emailVerifiedAt: new Date(),
      mobileVerifiedAt: new Date(),
      isPasswordChanged: false // Must change on first login
    });

    // Send onboarding welcome email (fire-and-forget)
    emailService.sendSubAdminWelcome(
      normalizedEmail,
      firstName.trim(),
      lastName.trim(),
      autoPassword,
      [...new Set(finalPermissions)],
      'Talent Partner Team Member'
    ).catch(e => console.error('[TALENT-PARTNER-SUB-ADMIN] Welcome email failed:', e.message));

    const responseUser = await User.findById(subAdmin._id).select('-password');

    res.status(201).json({
      success: true,
      message: `Sub-admin created! Welcome email sent to ${normalizedEmail}`,
      data: responseUser
    });
  } catch (error) {
    console.error('[TALENT-PARTNER-SUB-ADMIN] Create error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to create sub-admin',
      error: error.message
    });
  }
};

// @desc    Get all talent partner sub-admins
// @route   GET /api/talent-partners/sub-admins
// @access  Talent Partner (Main User only)
exports.getSubAdmins = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const { status, search } = req.query;

    const query = {
      role: { $in: ['talent_partner', 'staffing', 'staffing_partner'] },
      createdBy: req.user._id
    };

    if (status) {
      query.status = status;
    }

    if (search) {
      query.$or = [
        { firstName: new RegExp(search, 'i') },
        { lastName: new RegExp(search, 'i') },
        { email: new RegExp(search, 'i') },
        { mobile: new RegExp(search, 'i') }
      ];
    }

    const skip = (page - 1) * limit;

    const [subAdmins, total] = await Promise.all([
      User.find(query)
        .select('-password')
        .populate('createdBy', 'email role firstName lastName')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      User.countDocuments(query)
    ]);

    res.json({
      success: true,
      data: {
        subAdmins,
        pagination: {
          current: page,
          pages: Math.ceil(total / limit),
          total,
          limit
        }
      }
    });
  } catch (error) {
    console.error('[TALENT-PARTNER-SUB-ADMIN] List error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch sub-admins',
      error: error.message
    });
  }
};

// @desc    Get single talent partner sub-admin
// @route   GET /api/talent-partners/sub-admins/:id
// @access  Talent Partner (Main User only)
exports.getSubAdminById = async (req, res) => {
  try {
    const subAdmin = await User.findOne({
      _id: req.params.id,
      role: { $in: ['talent_partner', 'staffing', 'staffing_partner'] },
      createdBy: req.user._id
    })
      .select('-password')
      .populate('createdBy', 'email role firstName lastName');

    if (!subAdmin) {
      return res.status(404).json({
        success: false,
        message: 'Sub-admin not found'
      });
    }

    res.json({
      success: true,
      data: subAdmin
    });
  } catch (error) {
    console.error('[TALENT-PARTNER-SUB-ADMIN] Get by id error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch sub-admin',
      error: error.message
    });
  }
};

// @desc    Update talent partner sub-admin
// @route   PUT /api/talent-partners/sub-admins/:id
// @access  Talent Partner (Main User only)
exports.updateSubAdmin = async (req, res) => {
  try {
    const {
      firstName,
      lastName,
      mobile,
      permissions,
      bundle,
      status
    } = req.body;

    const subAdmin = await User.findOne({
      _id: req.params.id,
      role: { $in: ['talent_partner', 'staffing', 'staffing_partner'] },
      createdBy: req.user._id
    });

    if (!subAdmin) {
      return res.status(404).json({
        success: false,
        message: 'Sub-admin not found'
      });
    }

    if (firstName !== undefined) subAdmin.firstName = firstName.trim();
    if (lastName !== undefined) subAdmin.lastName = lastName.trim();

    if (mobile) {
      const normalizedMobile = mobile.replace(/\D/g, '').slice(-10);

      const existingMobileUser = await User.findOne({
        mobile: normalizedMobile,
        _id: { $ne: subAdmin._id }
      });

      if (existingMobileUser) {
        return res.status(400).json({
          success: false,
          message: 'WhatsApp number already in use'
        });
      }

      subAdmin.mobile = normalizedMobile;
    }

    let finalPermissions = permissions;

    if ((!permissions || permissions.length === 0) && bundle) {
      if (!TALENT_PARTNER_SUB_ADMIN_BUNDLES[bundle]) {
        return res.status(400).json({
          success: false,
          message: 'Invalid permission bundle'
        });
      }
      finalPermissions = TALENT_PARTNER_SUB_ADMIN_BUNDLES[bundle];
    }

    if (finalPermissions !== undefined) {
      if (!validateTalentPartnerPermissions(finalPermissions)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid permissions provided'
        });
      }

      subAdmin.permissions = [...new Set(finalPermissions)];
    }

    if (status) {
      subAdmin.status = status;

      if (status === 'SUSPENDED') {
        subAdmin.suspendedBy = req.user._id;
        subAdmin.suspendedAt = new Date();
      } else {
        subAdmin.suspendedBy = null;
        subAdmin.suspendedAt = null;
      }
    }

    await subAdmin.save();

    const updatedSubAdmin = await User.findById(subAdmin._id)
      .select('-password')
      .populate('createdBy', 'email role firstName lastName');

    res.json({
      success: true,
      message: 'Sub-admin updated successfully',
      data: updatedSubAdmin
    });
  } catch (error) {
    console.error('[TALENT-PARTNER-SUB-ADMIN] Update error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update sub-admin',
      error: error.message
    });
  }
};

// @desc    Update talent partner sub-admin status
// @route   PUT /api/talent-partners/sub-admins/:id/status
// @access  Talent Partner (Main User only)
exports.updateSubAdminStatus = async (req, res) => {
  try {
    const { status } = req.body;

    if (!['ACTIVE', 'SUSPENDED'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status. Allowed: ACTIVE, SUSPENDED'
      });
    }

    const subAdmin = await User.findOne({
      _id: req.params.id,
      role: { $in: ['talent_partner', 'staffing', 'staffing_partner'] },
      createdBy: req.user._id
    });

    if (!subAdmin) {
      return res.status(404).json({
        success: false,
        message: 'Sub-admin not found'
      });
    }

    subAdmin.status = status;

    if (status === 'SUSPENDED') {
      subAdmin.suspendedBy = req.user._id;
      subAdmin.suspendedAt = new Date();
    } else {
      subAdmin.suspendedBy = null;
      subAdmin.suspendedAt = null;
    }

    await subAdmin.save();

    res.json({
      success: true,
      message: 'Sub-admin status updated successfully',
      data: {
        id: subAdmin._id,
        email: subAdmin.email,
        status: subAdmin.status,
        suspendedAt: subAdmin.suspendedAt
      }
    });
  } catch (error) {
    console.error('[TALENT-PARTNER-SUB-ADMIN] Status update error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update sub-admin status',
      error: error.message
    });
  }
};

// @desc    Get talent partner available permissions and bundles
// @route   GET /api/talent-partners/sub-admins/permissions
// @access  Talent Partner (Main User only)
exports.getPermissionsMeta = async (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        allPermissions: TALENT_PARTNER_ALL_PERMISSIONS,
        groups: TALENT_PARTNER_PERMISSION_GROUPS,
        bundles: TALENT_PARTNER_SUB_ADMIN_BUNDLES,
        totalPermissions: TALENT_PARTNER_ALL_PERMISSIONS.length
      }
    });
  } catch (error) {
    console.error('[TALENT-PARTNER-SUB-ADMIN] Get permissions meta error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch permissions metadata',
      error: error.message
    });
  }
};
