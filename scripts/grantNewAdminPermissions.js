/**
 * Give existing sub-admins the permissions that were added when the sidebar
 * links became permission-driven.
 *
 * Several admin links used to be hardcoded as always-visible for sub-admins
 * (talent partners, clients, partner leads, freelancers). They are now gated by
 * real permissions, so without this backfill those sub-admins lose links they
 * can currently open. This grants exactly the permissions that preserve what
 * each sub-admin can already reach - it adds nothing else.
 *
 * Dry run by default:
 *   node scripts/grantNewAdminPermissions.js
 *   ENV_FILE=.env.production node scripts/grantNewAdminPermissions.js
 * Apply:
 *   node scripts/grantNewAdminPermissions.js --apply
 */
require('dotenv').config({ path: process.env.ENV_FILE || '.env.development' });
const mongoose = require('mongoose');
const User = require('../models/User');

const APPLY = process.argv.includes('--apply');

// What the sidebar used to show every sub-admin regardless of permissions.
const PREVIOUSLY_UNGATED = [
  'VIEW_ALL_PARTNERS',
  'VIEW_ALL_COMPANIES',
  'VIEW_PARTNER_LEADS',
  'VIEW_ALL_FREELANCERS',
  'VIEW_FREELANCER_LEADS',
];

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`\ncluster : ${mongoose.connection.host}`);
  console.log(`database: ${mongoose.connection.name}`);
  console.log(`mode    : ${APPLY ? 'APPLY (writes)' : 'DRY RUN (no writes)'}\n`);

  const subAdmins = await User.find({ role: { $in: ['sub_admin', 'admin'] }, createdBy: { $ne: null } })
    .select('email role permissions').lean();

  let changed = 0;
  for (const u of subAdmins) {
    const current = Array.isArray(u.permissions) ? u.permissions : [];
    const toAdd = PREVIOUSLY_UNGATED.filter(p => !current.includes(p));
    if (!toAdd.length) continue;

    changed++;
    console.log(`  ${APPLY ? 'WROTE' : 'would'} ${u.email}: + ${toAdd.join(', ')}`);
    if (APPLY) {
      await User.updateOne({ _id: u._id }, { $addToSet: { permissions: { $each: toAdd } } });
    }
  }

  console.log(`\nSub-admins: ${subAdmins.length} found, ${changed} ${APPLY ? 'updated' : 'to update'}`);
  if (!APPLY) console.log('Nothing was written. Re-run with --apply once the output looks right.');

  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
