/**
 * Convert phone numbers written before international support into E.164.
 *
 * Dry run by default - prints what it would change and writes nothing:
 *   node scripts/migratePhonesToE164.js
 *   ENV_FILE=.env.production node scripts/migratePhonesToE164.js
 * Apply:
 *   node scripts/migratePhonesToE164.js --apply
 *
 * Nothing depends on this having run: phoneLookupVariants() matches both the
 * old and new shapes, and splitPhone() reads a bare 10-digit number as +91.
 * It exists so the collection converges on one format.
 *
 * Connects with plain mongoose rather than config/db.js, so the self-heal
 * updateMany() calls in that file do not run alongside the migration.
 */
require('dotenv').config({ path: process.env.ENV_FILE || '.env.development' });
const mongoose = require('mongoose');
const User = require('../models/User');
const { normalizePhone, phoneLookupVariants } = require('../utils/phone');

const APPLY = process.argv.includes('--apply');

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`\ncluster : ${mongoose.connection.host}`);
  console.log(`database: ${mongoose.connection.name}`);
  console.log(`mode    : ${APPLY ? 'APPLY (writes)' : 'DRY RUN (no writes)'}\n`);

  // ---- User.mobile ------------------------------------------------------
  const users = await User.find({ mobile: { $exists: true, $ne: null, $not: /^\+/ } })
    .select('email mobile').lean();

  let migrated = 0, conflicts = 0, unreadable = 0;
  for (const u of users) {
    const target = normalizePhone(u.mobile);
    if (!target) {
      unreadable++;
      console.log(`  SKIP  ${u.email} - cannot read "${u.mobile}" as a phone number`);
      continue;
    }

    // mobile is a unique index, so a row already holding the E.164 form of the
    // same number would collide. Report it instead of failing the run.
    const clash = await User.findOne({
      _id: { $ne: u._id },
      mobile: { $in: phoneLookupVariants(target) },
    }).select('email mobile').lean();

    if (clash) {
      conflicts++;
      console.log(`  CLASH ${u.email} "${u.mobile}" -> "${target}" already held by ${clash.email} ("${clash.mobile}")`);
      continue;
    }

    if (APPLY) await User.updateOne({ _id: u._id }, { $set: { mobile: target } });
    migrated++;
    if (migrated <= 10) console.log(`  ${APPLY ? 'WROTE' : 'would'} ${u.email}: "${u.mobile}" -> "${target}"`);
  }
  if (migrated > 10) console.log(`  ... and ${migrated - 10} more`);

  // Landlines are not E.164: they keep their STD code as a national number
  // ("011-23456789"), so nothing to migrate here. normalizeLandline() reads
  // every legacy shape already.

  console.log(`\nUsers      : ${users.length} legacy, ${migrated} ${APPLY ? 'migrated' : 'to migrate'}, ${conflicts} conflicts, ${unreadable} unreadable`);
  if (!APPLY) console.log('\nNothing was written. Re-run with --apply once the output looks right.');

  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });
