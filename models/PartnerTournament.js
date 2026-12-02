// backend/models/PartnerTournament.js
const mongoose = require('mongoose');

const partnerTournamentSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true,
    default: 'Syncro1 Vendor Performance & Delivery Challenge 🏆'
  },
  description: {
    type: String,
    trim: true,
    default: 'Quality + Speed + Consistency = Higher Score & Recognition 🏆'
  },
  bgImage: {
    type: String,
    trim: true,
    default: ''
  },
  recognitionBadges: [{
    icon: {
      type: String,
      default: '🥇'
    },
    title: {
      type: String,
      default: ''
    },
    // Short one-line criteria shown on every badge card.
    desc: {
      type: String,
      default: ''
    },
    // Optional long-form notes shown under the criteria on the badge card.
    details: {
      type: String,
      default: ''
    },
    // Percentile slice this badge covers, used when badgeRankingMode === 'PERCENT'.
    // A null `min` means "start where the badge above ended" - that is the normal
    // state and must NOT be backfilled, or ladders stop adjusting when an admin
    // edits a badge above. Only a deliberate gap sets it explicitly.
    minPercentile: {
      type: Number,
      default: null
    },
    maxPercentile: {
      type: Number,
      default: null
    },
    // Absolute rank slice, used when badgeRankingMode === 'RANK'.
    minRank: {
      type: Number,
      default: null
    },
    maxRank: {
      type: Number,
      default: null
    }
  }],
  startDate: {
    type: Date,
    required: true,
    default: Date.now
  },
  endDate: {
    type: Date,
    required: true
  },
  status: {
    type: String,
    enum: ['UPCOMING', 'ACTIVE', 'COMPLETED', 'PAUSED'],
    default: 'ACTIVE'
  },
  isActive: {
    type: Boolean,
    default: true
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  participants: [{
    partner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StaffingPartner'
    },
    joinedAt: {
      type: Date,
      default: Date.now
    }
  }],
  rules: {
    s1ReviewPoints: { type: Number, default: 10 },
    s1ScreenSelectPoints: { type: Number, default: 10 },
    clientScreenSelectPoints: { type: Number, default: 10 },
    round2Points: { type: Number, default: 10 },
    offeredPoints: { type: Number, default: 20 },
    joinedPoints: { type: Number, default: 20 },
    retention90Points: { type: Number, default: 20 },
    // backward compatibility
    screenedPoints: { type: Number, default: 10 },
    submittedPoints: { type: Number, default: 10 },
    interviewPoints: { type: Number, default: 10 },
    selectedPoints: { type: Number, default: 10 }
  },
  // How this program awards badges: by share of the leaderboard, or by absolute
  // position. Both sets of ranges live on every badge, so switching back and forth
  // never discards the numbers an admin already entered.
  badgeRankingMode: {
    type: String,
    enum: ['PERCENT', 'RANK'],
    default: 'PERCENT'
  },
  // Long-form "Description & Rules" shown on the program detail page only. Separate
  // from `description`, which is the short slogan shown on cards.
  programDetails: {
    // Nested path literally named `type`; the inner object is what makes Mongoose
    // read this as a sub-path rather than a type declaration for programDetails.
    type: {
      type: String,
      enum: ['TEXT', 'PDF'],
      default: 'TEXT'
    },
    text: {
      type: String,
      default: '',
      trim: true
    },
    pdfUrl: {
      type: String,
      default: '',
      trim: true
    },
    pdfName: {
      type: String,
      default: '',
      trim: true
    }
  }
}, {
  timestamps: true
});

// Helper virtual to compute live status based on dates
partnerTournamentSchema.virtual('liveStatus').get(function () {
  if (!this.isActive) return 'PAUSED';
  const now = new Date();
  if (now < this.startDate) return 'UPCOMING';
  if (now > this.endDate) return 'COMPLETED';
  return 'ACTIVE';
});

partnerTournamentSchema.set('toJSON', { virtuals: true });
partnerTournamentSchema.set('toObject', { virtuals: true });

module.exports = mongoose.model('PartnerTournament', partnerTournamentSchema);

