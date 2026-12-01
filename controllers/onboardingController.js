// controllers/onboardingController.js
const StaffingPartner = require('../models/StaffingPartner');
const User = require('../models/User');
const { validateEmail, validateMobile, validateGST, validatePAN } = require('../utils/validators');
const notifyCRM = require('../utils/notifyCRM')
const { phoneLookupVariants } = require('../utils/phone');


// Helper function to get completed fields
const getCompletedFields = (partner, fields) => {
    return fields.filter(field => {
        const value = field.split('.').reduce((obj, key) => obj?.[key], partner);
        return value !== undefined && value !== null && value !== '';
    });
};

// @desc Get Onboarding Status
// @route GET /api/onboarding/status
exports.getOnboardingStatus = async (req, res) => {
    try {
        const partner = await StaffingPartner.findOne({ user: req.user._id }).populate(
            'user',
            'emailVerified mobileVerified'
        );

        if (!partner) {
            return res.status(404).json({
                success: false,
                message: 'Partner profile not found'
            });
        }

        const steps = [
            {
                step: 1,
                name: 'Basic Information',
                completed: !!(partner.profileCompletion?.basicInfo && partner.user?.emailVerified && partner.user?.mobileVerified),
                fields: ['firstName', 'lastName', 'firmName', 'designation', 'city', 'state'],
                completedFields: getCompletedFields(partner, ['firstName', 'lastName', 'firmName', 'designation', 'city', 'state']),
                required: true,
                canSkip: false
            },
            {
                step: 2,
                name: 'Firm Details',
                completed: partner.profileCompletion?.firmDetails || false,
                fields: ['firmDetails.gstNumber', 'firmDetails.panNumber', 'firmDetails.yearEstablished', 'firmDetails.teamSize'],
                completedFields: getCompletedFields(partner, ['firmDetails.gstNumber', 'firmDetails.panNumber', 'firmDetails.yearEstablished', 'firmDetails.teamSize']),
                required: true,
                canSkip: false
            },
            {
                step: 3,
                name: 'Syncro1 Competency',
                completed: partner.profileCompletion.Syncro1Competency,
                fields: ['Syncro1Competency.industries', 'Syncro1Competency.functionalDomains', 'Syncro1Competency.hiringTypes'],
                completedFields: getCompletedFields(partner, ['Syncro1Competency.industries', 'Syncro1Competency.functionalDomains', 'Syncro1Competency.hiringTypes']),
                required: true,
                canSkip: false
            },
            {
                step: 4,
                name: 'Geographic Reach',
                completed: partner.profileCompletion.geographicReach,
                fields: ['geographicReach.primaryRegions', 'geographicReach.cities'],
                completedFields: getCompletedFields(partner, ['geographicReach.primaryRegions', 'geographicReach.cities']),
                required: true,
                canSkip: false
            },
            {
                step: 5,
                name: 'Compliance',
                completed: partner.profileCompletion.compliance,
                fields: ['compliance.dataProtectionAgreed', 'compliance.termsAccepted'],
                completedFields: getCompletedFields(partner, ['compliance.dataProtectionAgreed', 'compliance.termsAccepted']),
                required: true,
                canSkip: false
            },
            {
                step: 6,
                name: 'Commercial Details',
                completed: partner.profileCompletion.commercialDetails,
                fields: ['commercialDetails.bankAccountNumber', 'commercialDetails.ifscCode', 'commercialDetails.bankName'],
                completedFields: getCompletedFields(partner, ['commercialDetails.bankAccountNumber', 'commercialDetails.ifscCode', 'commercialDetails.bankName']),
                required: true,
                canSkip: false
            },
            {
                step: 7,
                name: 'Documents',
                completed: partner.profileCompletion.documents,
                fields: partner.partnerType === 'freelancer' ? ['documents.panCard', 'documents.aadharCard'] : ['documents.panCard', 'documents.gstCertificate'],
                completedFields: getCompletedFields(partner, partner.partnerType === 'freelancer' ? ['documents.panCard', 'documents.aadharCard'] : ['documents.panCard', 'documents.gstCertificate']),
                required: true,
                canSkip: false
            }
        ];

        const currentStep = steps.findIndex(s => !s.completed) + 1;

        res.json({
            success: true,
            data: {
                currentStep: currentStep || steps.length + 1,
                totalSteps: steps.length,
                steps,
                canSubmit: steps.every(s => s.completed),
                nextAction: steps[currentStep - 1]?.name || 'Submit for Verification'
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to get onboarding status',
            error: error.message
        });
    }
};

// @desc Save Step Data
// @route PUT /api/onboarding/step/:stepNumber
exports.saveStep = async (req, res) => {
    try {
        const stepNumber = parseInt(req.params.stepNumber);

        let stepResult;

        switch (stepNumber) {
            case 1:
                stepResult = await exports.updateBasicInfo(req, res, true);
                break;
            case 2:
                stepResult = await exports.updateFirmDetails(req, res, true);
                break;
            case 3:
                stepResult = await exports.updateSyncro1Competency(req, res, true);
                break;
            case 4:
                stepResult = await exports.updateGeographicReach(req, res, true);
                break;
            case 5:
                stepResult = await exports.updateCompliance(req, res, true);
                break;
            case 6:
                stepResult = await exports.updateCommercialDetails(req, res, true);
                break;
            case 7:
                stepResult = await exports.updateDocuments(req, res, true);
                break;
            default:
                return res.status(400).json({
                    success: false,
                    message: 'Invalid step number'
                });
        }

        // ── CRM: Profile Step Saved ───────────────────────────────
        if (stepResult && stepResult.partner) {
            try {
                notifyCRM.partnerProfileStep(req.user, stepResult.partner)
            } catch (e) { /* non-critical */ }
        }
        // ─────────────────────────────────────────────────────────

    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to save step',
            error: error.message
        });
    }
};

// Step 1: Update Basic Info
exports.updateBasicInfo = async (req, res, internal = false) => {
    try {
        const { firstName, lastName, firmName, designation, linkedinProfile, city, state } = req.body;

        const partner = await StaffingPartner.findOneAndUpdate(
            { user: req.user._id },
            {
                firstName,
                lastName,
                firmName,
                designation,
                linkedinProfile,
                city,
                state,
                'profileCompletion.basicInfo': true
            },
            { new: true }
        );

        if (internal) {
            return { partner };
        }

        res.json({
            success: true,
            message: 'Basic information saved',
            data: partner
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to save basic info',
            error: error.message
        });
    }
};

// Step 2: Update Firm Details
exports.updateFirmDetails = async (req, res, internal = false) => {
    try {
        const partner = await StaffingPartner.findOneAndUpdate(
            { user: req.user._id },
            {
                firmDetails: req.body,
                'profileCompletion.firmDetails': true
            },
            { new: true }
        );

        if (internal) {
            return { partner };
        }

        res.json({
            success: true,
            message: 'Firm details saved',
            data: partner
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to save firm details',
            error: error.message
        });
    }
};

// Step 3: Update Syncro1 Competency
exports.updateSyncro1Competency = async (req, res, internal = false) => {
    try {
        const partner = await StaffingPartner.findOneAndUpdate(
            { user: req.user._id },
            {
                Syncro1Competency: req.body,
                'profileCompletion.Syncro1Competency': true
            },
            { new: true }
        );

        if (internal) {
            return { partner };
        }

        res.json({
            success: true,
            message: 'Syncro1 competency saved',
            data: partner
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to save Syncro1 competency',
            error: error.message
        });
    }
};

// Step 4: Update Geographic Reach
exports.updateGeographicReach = async (req, res, internal = false) => {
    try {
        const partner = await StaffingPartner.findOneAndUpdate(
            { user: req.user._id },
            {
                geographicReach: req.body,
                'profileCompletion.geographicReach': true
            },
            { new: true }
        );

        if (internal) {
            return { partner };
        }

        res.json({
            success: true,
            message: 'Geographic reach saved',
            data: partner
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to save geographic reach',
            error: error.message
        });
    }
};

// Step 5: Update Compliance
exports.updateCompliance = async (req, res, internal = false) => {
    try {
        const {
            syncrotechAgreement,
            digitalSignature,
            termsAccepted,
            privacyPolicyAccepted,
            cookiePolicyAccepted,
            allClausesAccepted,
            ndaSigned,
            agreementSigned,
        } = req.body;

        const now = new Date();

        // Build the flat update using dot notation so Mongoose strict mode keeps all fields
        const update = {
            'compliance.termsAccepted': !!termsAccepted,
            'compliance.privacyPolicyAccepted': !!privacyPolicyAccepted,
            'compliance.cookiePolicyAccepted': !!cookiePolicyAccepted,
            'compliance.allClausesAccepted': !!allClausesAccepted,
            'compliance.ndaSigned': !!ndaSigned,
            'compliance.agreementSigned': !!agreementSigned,
            'compliance.digitalSignature': digitalSignature || null,
            'compliance.agreementAcceptedAt': allClausesAccepted ? now : undefined,
            'profileCompletion.compliance': true,
        };

        // Map syncrotechAgreement flat booleans → schema structure {accepted, acceptedAt, acceptedIp}
        if (syncrotechAgreement && typeof syncrotechAgreement === 'object') {
            const AGREEMENT_KEYS = [
                'noCvRecycling', 'noFakeProfiles', 'noDoubleRepresentation',
                'vendorCodeOfConduct', 'dataPrivacyPolicy', 'candidateConsentPolicy',
                'nonCircumventionClause', 'commissionPayoutTerms', 'replacementBackoutLiability'
            ];
            AGREEMENT_KEYS.forEach(key => {
                if (key in syncrotechAgreement) {
                    const accepted = !!syncrotechAgreement[key];
                    update[`compliance.syncrotechAgreement.${key}.accepted`] = accepted;
                    if (accepted) {
                        update[`compliance.syncrotechAgreement.${key}.acceptedAt`] = now;
                    }
                }
            });
        }

        const partner = await StaffingPartner.findOneAndUpdate(
            { user: req.user._id },
            { $set: update },
            { new: true }
        );

        if (internal) {
            return { partner };
        }

        res.json({
            success: true,
            message: 'Compliance details saved',
            data: partner
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to save compliance',
            error: error.message
        });
    }
};

// Step 6: Update Commercial Details
exports.updateCommercialDetails = async (req, res, internal = false) => {
    try {
        const partner = await StaffingPartner.findOneAndUpdate(
            { user: req.user._id },
            {
                commercialDetails: req.body,
                'profileCompletion.commercialDetails': true
            },
            { new: true }
        );

        if (internal) {
            return { partner };
        }

        res.json({
            success: true,
            message: 'Commercial details saved',
            data: partner
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to save commercial details',
            error: error.message
        });
    }
};

// Step 7: Update Documents
exports.updateDocuments = async (req, res, internal = false) => {
    try {
        const partner = await StaffingPartner.findOneAndUpdate(
            { user: req.user._id },
            {
                documents: req.body,
                'profileCompletion.documents': true
            },
            { new: true }
        );

        if (internal) {
            return { partner };
        }

        res.json({
            success: true,
            message: 'Documents saved',
            data: partner
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Failed to save documents',
            error: error.message
        });
    }
};

// @desc Validate Field (Real-time validation)
// @route POST /api/onboarding/validate-field
exports.validateField = async (req, res) => {
    try {
        const { field, value } = req.body;

        const validators = {
            email: async (val) => {
                if (!validateEmail(val)) {
                    return { valid: false, message: 'Invalid email format' };
                }
                const exists = await User.findOne({ email: val });
                if (exists) {
                    return { valid: false, message: 'Email already registered' };
                }
                return { valid: true };
            },

            firmName: async (val) => {
                const exists = await StaffingPartner.findOne({
                    firmName: new RegExp(`^${val.trim()}$`, 'i')
                });
                if (exists) {
                    return { valid: false, message: 'Firm name already registered' };
                }
                return { valid: true };
            },

            gstNumber: async (val) => {
                if (!validateGST(val)) {
                    return { valid: false, message: 'Invalid GST format' };
                }
                const exists = await StaffingPartner.findOne({
                    'firmDetails.gstNumber': val
                });
                if (exists) {
                    return { valid: false, message: 'GST number already registered' };
                }
                return { valid: true };
            },

            panNumber: async (val) => {
                if (!validatePAN(val)) {
                    return { valid: false, message: 'Invalid PAN format' };
                }
                const exists = await StaffingPartner.findOne({
                    'firmDetails.panNumber': val
                });
                if (exists) {
                    return { valid: false, message: 'PAN number already registered' };
                }
                return { valid: true };
            },

            aadharNumber: async (val) => {
                const cleaned = String(val || '').replace(/\s+/g, '');
                if (!/^[2-9]\d{11}$/.test(cleaned)) {
                    return { valid: false, message: 'Invalid Aadhaar format (must be 12 digits, cannot start with 0 or 1)' };
                }
                const exists = await StaffingPartner.findOne({
                    'firmDetails.aadharNumber': cleaned
                });
                if (exists) {
                    return { valid: false, message: 'Aadhaar number already registered' };
                }
                return { valid: true };
            },

            mobile: async (val) => {
                if (!validateMobile(val)) {
                    return { valid: false, message: 'Invalid mobile number for the selected country code' };
                }
                const exists = await User.findOne({ mobile: { $in: phoneLookupVariants(val) } });
                if (exists) {
                    return { valid: false, message: 'Mobile number already registered' };
                }
                return { valid: true };
            }
        };

        const validator = validators[field];
        if (!validator) {
            return res.status(400).json({
                success: false,
                message: 'Unknown field'
            });
        }

        const result = await validator(value);
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Validation failed',
            error: error.message
        });
    }
};