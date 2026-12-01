// middleware/jobOnHoldGuard.js
// Blocks mutating pipeline actions when the parent job is ON_HOLD.
// Admin, sub_admin and company roles are EXEMPT — the hold only stops talent
// partners from feeding new candidates/bookings into the job. The hiring side
// (Syncro1 staff and the company that owns the job) keeps full control.

const Job = require('../models/Job');
const Candidate = require('../models/Candidate');

/**
 * Middleware that blocks any mutating action when the parent job is ON_HOLD.
 *
 * Resolves the job via:
 *   1. req.params.jobId  → direct job route
 *   2. req.params.id     → candidate route (looks up candidate.job)
 *
 * Exempt from the block:
 *   - admin / sub_admin  (Syncro1 staff)
 *   - company            (the hiring company that owns the job, incl. its sub-admins,
 *                         who carry role 'company' and are identified by createdBy)
 *   - req.developer      (the company's own /api/v1 integration — developerAuth does
 *                         not populate req.user, so it is matched on req.developer)
 *
 * Effectively this leaves only talent-partner roles blocked.
 *
 * Attach AFTER auth middleware and BEFORE the controller.
 */
const jobOnHoldGuard = async (req, res, next) => {
  try {
    // The company's own API integration (developerAuth sets req.developer, not
    // req.user) acts on behalf of the company — exempt, same as a company user.
    if (req.developer) {
      return next();
    }

    // Syncro1 staff and the hiring company are exempt from the backend block.
    const userRole = req.user?.role;
    if (userRole === 'admin' || userRole === 'sub_admin' || userRole === 'company') {
      return next();
    }

    let jobId = req.params.jobId;

    // For candidate-level routes, resolve job from candidate
    if (!jobId && req.params.id) {
      const candidate = await Candidate.findById(req.params.id).select('job').lean();
      if (!candidate) {
        return res.status(404).json({
          success: false,
          message: 'Candidate not found'
        });
      }
      jobId = candidate.job;
    }

    if (!jobId) {
      return next(); // No job context — skip guard
    }

    const job = await Job.findById(jobId).select('status').lean();
    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    if (job.status === 'ON_HOLD') {
      return res.status(403).json({
        success: false,
        code: 'JOB_ON_HOLD',
        message: 'This job is currently on hold. All actions are frozen until the job is reactivated.'
      });
    }

    next();
  } catch (error) {
    console.error('[JOB_ON_HOLD_GUARD] Error:', error.message);
    next(error);
  }
};

module.exports = jobOnHoldGuard;

