import mongoose from "mongoose";

const { Schema, model, models } = mongoose;

// These schemas mirror the collections created by the main Next.js app so the
// CRM reads/writes the same data.

const UserSchema = new Schema(
  {
    name: String,
    email: { type: String, index: true },
    phone: String,
    passwordHash: String,
    role: { type: String, enum: ["user", "admin"], default: "user" },
    referralCode: { type: String, index: true },
    referredBy: { type: Schema.Types.ObjectId, ref: "User" },
    walletBalance: { type: Number, default: 0 },
  },
  { timestamps: true }
);

const ShippingAddressSchema = new Schema(
  {
    fullName: String,
    phone: String,
    line1: String,
    line2: String,
    city: String,
    state: String,
    pincode: String,
  },
  { _id: false }
);

const AdminNoteSchema = new Schema(
  {
    text: { type: String, required: true },
    author: String, // admin email
    createdAt: { type: Date, default: Date.now },
  }
);
const OrderSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", index: true },
    // Name from the photo page for Meesho/Flipkart/Amazon orders that have no
    // account yet (the admin creates one with "Generate credentials").
    customerName: String,
    product: String,
    quantity: Number,
    unitLabel: String,
    subtotal: Number,
    gst: Number,
    total: Number,
    amount: Number,
    currency: String,
    couponCode: String,
    discount: { type: Number, default: 0 },
    // "online" | "cod" | "marketplace"
    paymentMethod: String,
    codFee: { type: Number, default: 0 },
    // "website" or the selling platform (meesho, flipkart, amazon, ...).
    source: { type: String, default: "website" },
    // The platform's own order id, for marketplace orders.
    externalOrderId: String,
    // Sales agent who took this order (set from the CRM).
    agent: { type: Schema.Types.ObjectId, ref: "Agent", index: true, default: null },
    // "manual" for orders typed in from the CRM's Manual orders section. These
    // are kept out of the main Orders list.
    entry: { type: String, index: true },
    // Phone for manual orders without an account (name is in customerName).
    customerPhone: String,
    // Email a guest gave at checkout on the site's /ads page (entry "guest").
    customerEmail: String,
    // Shipping label PDF uploaded with a manual order (S3 proxy URL).
    labelUrl: String,
    // Fulfilment info pulled from the Meesho supplier panel (phase, AWB,
    // packet id, label status, dispatch date...). Refreshed by the sync in
    // meeshoSync.js; matched to this order by externalOrderId.
    orderInfoFromSupplier: Schema.Types.Mixed,
    // When the customer last sent photos through the site's send-photos page.
    photosSubmittedAt: Date,
    // Archived orders are hidden from the CRM order lists (unless asked for)
    // and left alone by the Meesho sync.
    archived: { type: Boolean, default: false, index: true },
    archivedAt: Date,
    // Admin email that created a manual order.
    createdBy: String,
    images: [String],
    note: String,
    // Legacy single internal note. Kept so old orders still show it; new notes
    // go into adminNotes and the legacy value is moved there on first edit.
    adminNote: String,
    // Internal notes added by CRM admins (not visible to the customer).
    adminNotes: [AdminNoteSchema],
    shippingAddress: ShippingAddressSchema,
    status: String,
    paymentStatus: String,

    // Razorpay payment tracking
    razorpayOrderId: { type: String, index: true, sparse: true },
    razorpayPaymentId: { type: String, sparse: true },
    razorpaySignature: String,
    paidAt: Date,

    // Failed payment tracking
    paymentFailedAt: Date,
    paymentFailureReason: String,

    referrer: { type: Schema.Types.ObjectId, ref: "User", index: true },
    referralReward: { type: Number, default: 0 },
    referralCredited: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const BlogSchema = new Schema(
  {
    title: { type: String, required: true },
    slug: { type: String, required: true, unique: true, index: true },
    description: String,
    content: String, // HTML from the rich text editor
    coverImage: String,
    metaTitle: String,
    metaDescription: String,
    metaKeywords: String,
    author: { type: String, default: "swarnamaala.in" },
    published: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);

const CouponSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true, index: true },
    type: { type: String, enum: ["percent", "flat"], required: true },
    value: { type: Number, required: true, min: 0 },
    maxDiscount: { type: Number, default: 0, min: 0 },
    minOrderValue: { type: Number, default: 0, min: 0 },
    usageLimit: { type: Number, default: 0, min: 0 },
    usedCount: { type: Number, default: 0, min: 0 },
    active: { type: Boolean, default: true, index: true },
    expiresAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// --- Email campaigns ---
const CampaignRecipientSchema = new Schema(
  {
    email: String,
    name: String,
    status: { type: String, enum: ["pending", "sent", "failed", "skipped"], default: "pending" },
    error: String,
    sentAt: Date,
  },
  { _id: false }
);
const CampaignSchema = new Schema(
  {
    name: { type: String, required: true },
    subject: { type: String, default: "" },
    preheader: { type: String, default: "" },
    html: { type: String, default: "" },
    // all | buyers | nonBuyers | custom
    audience: {
      type: { type: String, default: "all" },
      emails: [String],
    },
    status: { type: String, enum: ["draft", "sending", "paused", "sent"], default: "draft", index: true },
    // Snapshot of who gets it, taken when sending starts. Excluded from list
    // queries because it can be large.
    recipients: { type: [CampaignRecipientSchema], select: false },
    stats: {
      total: { type: Number, default: 0 },
      sent: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
    },
    // Stops two browser tabs from sending the same batch at once.
    lockedUntil: Date,
    createdBy: String,
    startedAt: Date,
    finishedAt: Date,
  },
  { timestamps: true }
);
// Images uploaded for campaigns, so they can be reused and copied as URLs.
const MediaSchema = new Schema(
  {
    url: { type: String, required: true },
    name: String,
    size: Number,
    contentType: String,
    uploadedBy: String,
  },
  { timestamps: true }
);
// People who unsubscribed from marketing email. Never sent campaigns again.
const SuppressionSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    reason: { type: String, default: "unsubscribe" },
  },
  { timestamps: true }
);

// Sales agents who take orders (phone/WhatsApp/marketplace). Managed in the CRM.
const AgentSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, trim: true },
    email: { type: String, trim: true, lowercase: true },
    notes: { type: String, trim: true },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
AgentSchema.index({ name: 1 }, { unique: true, collation: { locale: "en", strength: 2 } });

// API tokens used by the CRM to call Meesho's backend. The token itself is
// stored encrypted (AES-256-GCM, see meeshoTokens.js) and never sent back to
// the browser; the CRM only sees the label and the last 4 characters.
const MeeshoTokenSchema = new Schema(
  {
    label: { type: String, required: true, trim: true },
    tokenEnc: { type: String, required: true, select: false },
    last4: String,
    note: { type: String, trim: true },
    active: { type: Boolean, default: true },
    createdBy: String,
    lastUsedAt: Date,
    // Meesho supplier account the cookies belong to. If left empty, the sync
    // reads them from the cookies (s_id, current_az_identifier).
    supplierId: String,
    identifier: String,
    supplierName: String,
    // Result of the last order sync that used this token.
    lastSyncAt: Date,
    lastSyncCount: Number,
    lastError: String,
  },
  { timestamps: true }
);
MeeshoTokenSchema.index({ label: 1 }, { unique: true, collation: { locale: "en", strength: 2 } });

export const MeeshoToken = models.MeeshoToken || model("MeeshoToken", MeeshoTokenSchema);
export const Agent = models.Agent || model("Agent", AgentSchema);
export const User = models.User || model("User", UserSchema);
export const Campaign = models.Campaign || model("Campaign", CampaignSchema);
export const Media = models.Media || model("Media", MediaSchema);
export const Suppression = models.Suppression || model("Suppression", SuppressionSchema);
export const Order = models.Order || model("Order", OrderSchema);
export const Blog = models.Blog || model("Blog", BlogSchema);
export const Coupon = models.Coupon || model("Coupon", CouponSchema);
