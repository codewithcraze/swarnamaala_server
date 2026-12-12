// Meesho API tokens: add several tokens, enable/disable, replace, delete.
// Tokens are encrypted at rest and never returned by the API (only the label
// and last 4 characters). Server code that calls Meesho gets the plain tokens
// through getMeeshoTokens().
import crypto from "node:crypto";
import mongoose from "mongoose";
import { MeeshoToken } from "./models.js";
import { requireAdmin } from "./auth.js";

const clip = (v, max) => String(v ?? "").trim().slice(0, max);
const isId = (v) => mongoose.isValidObjectId(v);

// Encryption key: TOKEN_ENC_KEY if set, else derived from CRM_JWT_SECRET.
// Changing either makes already-saved tokens unreadable (they'd need re-adding).
function key() {
  const secret = process.env.TOKEN_ENC_KEY || process.env.CRM_JWT_SECRET || "dev-crm-secret";
  return crypto.scryptSync(secret, "crm-meesho-tokens", 32);
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
}

function decrypt(stored) {
  const [iv, tag, data] = String(stored).split(".").map((s) => Buffer.from(s, "base64"));
  const d = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString("utf8");
}

// The token is saved exactly as pasted: no trimming, no format checks.
// Only an empty (or whitespace-only) value is rejected.
function cleanToken(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  return raw;
}

// Supplier account the token belongs to. These go into every Meesho request:
// supplier_details { id, identifier, name }, the body "identifier", and the
// "identifier" header. Returns { fields } or { error }. With partial=true
// (editing), only the fields present in the body are checked.
function supplierFields(b, partial = false) {
  const fields = {};
  const want = (k) => !partial || b[k] !== undefined;
  if (want("supplierId")) {
    const v = clip(b.supplierId, 30);
    if (!v) return { error: "Enter the Supplier ID (e.g. 53329636)." };
    if (!/^\d+$/.test(v)) return { error: "Supplier ID must be the number from Meesho (e.g. 53329636)." };
    fields.supplierId = v;
  }
  if (want("identifier")) {
    const v = clip(b.identifier, 60);
    if (!v) return { error: "Enter the identifier (e.g. hdar4)." };
    fields.identifier = v;
  }
  if (want("supplierName")) {
    const v = clip(b.supplierName, 120);
    if (!v) return { error: "Enter the supplier name (e.g. SWARNAMAsALA_HUB)." };
    fields.supplierName = v;
  }
  return { fields };
}

const publicView = (t) => ({
  _id: t._id,
  label: t.label,
  last4: t.last4,
  note: t.note,
  active: t.active,
  createdBy: t.createdBy,
  supplierId: t.supplierId,
  identifier: t.identifier,
  supplierName: t.supplierName,
  lastSyncAt: t.lastSyncAt,
  lastSyncCount: t.lastSyncCount,
  lastError: t.lastError,
  lastUsedAt: t.lastUsedAt,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});

// For server-side calls to Meesho: [{ id, label, token }] for active tokens.
// Call markMeeshoTokenUsed(id) after a call to record when it was last used.
export async function getMeeshoTokens({ onlyActive = true } = {}) {
  const rows = await MeeshoToken.find(onlyActive ? { active: true } : {}).select("+tokenEnc").sort({ createdAt: 1 }).lean();
  const out = [];
  for (const r of rows) {
    try {
      out.push({
        id: String(r._id),
        label: r.label,
        token: decrypt(r.tokenEnc),
        supplierId: r.supplierId,
        identifier: r.identifier,
        supplierName: r.supplierName,
      });
    } catch {
      console.error(`[meesho] token "${r.label}" can't be decrypted (key changed?). Re-add it.`);
    }
  }
  return out;
}

export function markMeeshoTokenUsed(id) {
  return MeeshoToken.updateOne({ _id: id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
}

export function registerMeeshoTokenRoutes(app) {
  app.get("/api/meesho-tokens", requireAdmin, async (_req, res) => {
    try {
      const tokens = await MeeshoToken.find({}).sort({ active: -1, createdAt: 1 }).lean();
      res.json({ tokens: tokens.map(publicView) });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to load tokens." });
    }
  });

  app.post("/api/meesho-tokens", requireAdmin, async (req, res) => {
    try {
      const b = req.body || {};
      const label = clip(b.label, 60);
      if (!label) return res.status(400).json({ error: "Give the token a name, e.g. the Meesho account it belongs to." });
      const token = cleanToken(b.token);
      if (!token) return res.status(400).json({ error: "Paste the token." });
      const supplier = supplierFields(b);
      if (supplier.error) return res.status(400).json({ error: supplier.error });

      const doc = await MeeshoToken.create({
        label,
        tokenEnc: encrypt(token),
        last4: token.slice(-4),
        note: clip(b.note, 300) || undefined,
        active: b.active === undefined ? true : !!b.active,
        createdBy: req.admin?.email || "",
        ...supplier.fields,
      });
      res.json({ token: publicView(doc.toObject()) });
    } catch (err) {
      if (err?.code === 11000) return res.status(409).json({ error: "A token with this name already exists." });
      console.error(err);
      res.status(500).json({ error: "Failed to save token." });
    }
  });

  // Rename, edit note, enable/disable, or replace the token value.
  app.patch("/api/meesho-tokens/:id", requireAdmin, async (req, res) => {
    try {
      if (!isId(req.params.id)) return res.status(404).json({ error: "Token not found." });
      const b = req.body || {};
      const update = {};
      if (b.label !== undefined) {
        update.label = clip(b.label, 60);
        if (!update.label) return res.status(400).json({ error: "Give the token a name." });
      }
      if (b.note !== undefined) update.note = clip(b.note, 300);
      const supplier = supplierFields(b, true);
      if (supplier.error) return res.status(400).json({ error: supplier.error });
      Object.assign(update, supplier.fields);
      if (b.active !== undefined) update.active = !!b.active;
      if (b.token) {
        const token = cleanToken(b.token);
        if (!token) return res.status(400).json({ error: "Paste the token." });
        update.tokenEnc = encrypt(token);
        update.last4 = token.slice(-4);
        update.lastError = "";
      }
      const doc = await MeeshoToken.findByIdAndUpdate(req.params.id, update, { new: true }).lean();
      if (!doc) return res.status(404).json({ error: "Token not found." });
      res.json({ token: publicView(doc) });
    } catch (err) {
      if (err?.code === 11000) return res.status(409).json({ error: "A token with this name already exists." });
      console.error(err);
      res.status(500).json({ error: "Failed to update token." });
    }
  });

  app.delete("/api/meesho-tokens/:id", requireAdmin, async (req, res) => {
    try {
      if (!isId(req.params.id)) return res.status(404).json({ error: "Token not found." });
      const doc = await MeeshoToken.findByIdAndDelete(req.params.id);
      if (!doc) return res.status(404).json({ error: "Token not found." });
      res.json({ ok: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to delete token." });
    }
  });
}
