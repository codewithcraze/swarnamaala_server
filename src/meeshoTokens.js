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

// Normalise what was pasted: trim, drop a leading "Bearer ", reject whitespace.
function cleanToken(raw) {
  let t = String(raw ?? "").trim().replace(/^bearer\s+/i, "");
  if (!t || t.length < 8 || t.length > 4096 || /\s/.test(t)) return null;
  return t;
}

const publicView = (t) => ({
  _id: t._id,
  label: t.label,
  last4: t.last4,
  note: t.note,
  active: t.active,
  createdBy: t.createdBy,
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
      out.push({ id: String(r._id), label: r.label, token: decrypt(r.tokenEnc) });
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
      if (!token) return res.status(400).json({ error: "Paste a valid token (no spaces, at least 8 characters)." });

      const doc = await MeeshoToken.create({
        label,
        tokenEnc: encrypt(token),
        last4: token.slice(-4),
        note: clip(b.note, 300) || undefined,
        active: b.active === undefined ? true : !!b.active,
        createdBy: req.admin?.email || "",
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
      if (b.active !== undefined) update.active = !!b.active;
      if (b.token) {
        const token = cleanToken(b.token);
        if (!token) return res.status(400).json({ error: "Paste a valid token (no spaces, at least 8 characters)." });
        update.tokenEnc = encrypt(token);
        update.last4 = token.slice(-4);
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
