// backend/models/Company.js
const mongoose = require('mongoose');

const companySchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true
  },

  // ✅ Added uniqueId field
  uniqueId: {
    type: String,
    unique: true,
    sparse: true,
    index: true
  },

  // ==================== 1. PRIMARY ACCOUNT (Decision Maker) ====================
  decisionMakerName: {
    type: String,
    required: [true, 'Decision maker name is required']
  },
  designation: {
    type: String,
    required: false,
    default: ''
  },
  department: {
    type: String,
    trim: true,
    required: false,
    default: ''
  },
  linkedinProfile: {
    type: String,
    default: ''
  },
  // Company landline. The primary number lives on the User document as
  // `mobile`, so the "at least one contact number" rule spans two documents and
  // is enforced in updateBasicInfo rather than by schema validation.
  landlineNumber: {
    type: String,
    trim: true,
    default: ''
  },
  city: {
    type: String,
    required: false,
    default: ''
  },
  state: {
    type: String,
    required: false,
    default: ''
  },

  // ==================== 2. COMPANY INFORMATION ====================
  companyName: {
    type: String,
    required: [true, 'Company name is required'],
    trim: true
  },
  kyc: {
    registeredName: String,
    tradeName: String,
    logo: String,
    description: String,
    website: String,
    companyType: {
      type: String,
      // First six are the current options offered in onboarding. The rest are
      // legacy values kept so existing company records still validate on save -
      // dropping them would make every older document unsaveable.
      enum: [
        'Partnership', 'Sole Proprietorship', 'LLP', 'Pvt Ltd', 'Public Ltd', 'Other',
        'Private Limited', 'Public Limited', 'Proprietorship', 'Startup', 'MNC'
      ]
    },
    // Free text captured when companyType is 'Other'. Kept separate because
    // companyType is enum-validated and cannot hold an arbitrary value.
    companyTypeOther: { type: String, trim: true, default: '' },
    yearEstablished: Number,
    cinNumber: String,
    llpinNumber: String,
    registeredAddress: {
      street: String,
      city: String,
      state: String,
      pincode: String,
      country: { type: String, default: 'India' }
    },
    operatingAddress: {
      street: String,
      city: String,
      state: String,
      pincode: String,
      country: { type: String, default: 'India' },
      sameAsRegistered: { type: Boolean, default: false }
    },
    gstNumber: String,
    panNumber: String,
    industry: String,
    employeeCount: {
      type: String,
      // '500+' is a legacy band kept valid so existing company records still
      // save; it is no longer offered in onboarding.
      enum: ['1-10', '11-50', '51-200', '201-500', '500-1000', '1000+', '500+']
    }
  },

  // ==================== 3. HIRING & BUSINESS PROFILE ====================
  hiringPreferences: {
    preferredIndustries: [String],
    functionalAreas: [String],
    experienceLevels: [String],
    hiringType: {
      type: String,
      enum: ['Permanent', 'Contract', 'Both'],
      default: 'Permanent'
    },
    avgMonthlyHiringVolume: {
      type: String,
      enum: ['1-5', '6-15', '16-30', '30+']
    },
    typicalCtcBand: mongoose.Schema.Types.Mixed,
    preferredLocations: [String],
    workModePreference: mongoose.Schema.Types.Mixed,
    urgencyLevel: {
      type: String,
      enum: ['Immediate', 'Within 30 days', 'Within 60 days', 'Ongoing']
    }
  },

  // ==================== 5. BILLING ====================
  billing: {
    billingEntityName: String,
    billingAddress: {
      street: String,
      city: String,
      state: String,
      pincode: String
    },
    gstRegistrationType: {
      type: String,
      enum: ['Regular', 'Composition', 'Unregistered'],
      default: 'Unregistered'
    },
    gstNumber: String,
    panNumber: String,
    poRequired: { type: Boolean, default: false },
    tdsApplicable: { type: Boolean, default: true },
    paymentTerms: {
      type: String,
      enum: ['Immediate', 'Net 15', 'Net 30', 'Net 45', 'Net 60'],
      default: 'Net 30'
    },
    preferredPaymentMethod: {
      type: String,
      enum: ['Bank Transfer', 'Cheque', 'Online Payment'],
      default: 'Bank Transfer'
    }
  },

  // ==================== 6. TEAM ====================
  teamAccess: {
    isTeamEnabled: { type: Boolean, default: false },
    teamMembers: [{
      name: String,
      email: String,
      mobile: String,
      role: {
        type: String,
        enum: ['Primary Admin', 'Hiring Manager', 'Recruiter', 'Finance', 'Viewer'],
        default: 'Recruiter'
      },
      addedAt: { type: Date, default: Date.now },
      isActive: { type: Boolean, default: true }
    }]
  },

  // ==================== 7. LEGAL ====================
  legalConsents: {
    termsAccepted: { type: Boolean, default: false },
    termsAcceptedAt: Date,
    termsAcceptedIp: String,
    privacyPolicyAccepted: { type: Boolean, default: false },
    privacyPolicyAcceptedAt: Date,
    privacyPolicyAcceptedIp: String,
    cookiePolicyAccepted: { type: Boolean, default: false },
    cookiePolicyAcceptedAt: Date,
    cookiePolicyAcceptedIp: String,
    dataStorageConsent: { type: Boolean, default: false },
    dataStorageConsentAt: Date,
    dataStorageConsentIp: String,
    vendorSharingConsent: { type: Boolean, default: false },
    vendorSharingConsentAt: Date,
    vendorSharingConsentIp: String,
    communicationConsent: {
      email: { type: Boolean, default: true },
      sms: { type: Boolean, default: false }
    },
    communicationConsentAt: Date,
    communicationConsentIp: String
  },

  // ==================== DOCUMENTS ====================
  documents: {
    gstCertificate: String,
    panCard: String,
    incorporationCertificate: String,
    authorizedSignatoryProof: String,
    addressProof: String,
    msme: String,
    udyamCertificate: String,
    cinNumber: String,
    otherCompanyDocument: String
  },

  // ==================== VERIFICATION ====================
  verificationStatus: {
    type: String,
    enum: ['PENDING', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'],
    default: 'PENDING'
  },
  verificationNotes: String,
  verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  verifiedAt: Date,
  submittedAt: Date,
  rejectionReason: String,
  assignedTo: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },

  // ==================== PROFILE COMPLETION ====================
  // The Hiring Profile and Billing Setup onboarding steps were removed, so
  // their completion flags are gone too - they would otherwise stay false
  // forever and hold the progress percentage below 100. The underlying
  // `hiringPreferences` and `billing` data fields are retained.
  profileCompletion: {
    basicInfo: { type: Boolean, default: false },
    kyc: { type: Boolean, default: false },
    legalConsents: { type: Boolean, default: false },
    documents: { type: Boolean, default: false },
    clientAgreement: { type: Boolean, default: false }
  },

  // ==================== CLIENT ONBOARDING AGREEMENT ====================
  // Accepted in the final onboarding step. The "For the Client" signature block
  // is captured from the signatory rather than derived, so the stored record
  // reflects exactly what was shown and agreed to.
  clientAgreement: {
    accepted: { type: Boolean, default: false },
    acceptedAt: Date,
    acceptedIp: String,
    agreementVersion: { type: String, default: 'client-onboarding-2026-11-25' },
    companyName: { type: String, trim: true, default: '' },
    signatoryName: { type: String, trim: true, default: '' },
    signatoryTitle: { type: String, trim: true, default: '' },
    acceptedUserAgent: { type: String, default: '' }
  },
  basicInfoCompletedAt: Date,

  // ==================== METRICS ====================
  metrics: {
    totalJobsPosted: { type: Number, default: 0 },
    activeJobs: { type: Number, default: 0 },
    totalHires: { type: Number, default: 0 },
    totalSpent: { type: Number, default: 0 }
  },

  isActive: { type: Boolean, default: true }
}, {
  timestamps: true
});

// ✅ Pre-save hook for uniqueId
companySchema.pre('save', function (next) {
  if (!this.uniqueId) {
    const now = new Date();
    const year = now.getFullYear();
    const date = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');
    const random = String(Math.floor(Math.random() * 1000)).padStart(3, '0');

    this.uniqueId = `${year}${date}${month}-${hours}${minutes}${seconds}-${random}`;
  }
  next();
});

module.exports = mongoose.model('Company', companySchema);