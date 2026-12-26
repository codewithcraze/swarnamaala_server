// Manual orders: orders typed in from the CRM for Meesho / Flipkart / Amazon /
// self (direct) sales, with their photos, shipping-label PDF, customer name,
// phone and agent. They live in the same Order collection (so status, agent,
// notes, print sheet and photo ZIP all work) but carry entry: "manual" and are
// listed in their own CRM section instead of the main Orders list.
import mongoose from "mongoose";
import multer from "multer";
import { Agent, Order } from "./models.js";
import { requireAdmin } from "./auth.js";
import { uploadBuffer, keyFromImageUrl, deleteImagesByUrl } from "./s3.js";

export const MANUAL_SOURCES = ["meesho", "flipkart", "amazon", "self"];
// Orders shown in this section instead of the main Orders list:
// "manual" = typed in from the CRM, "photo-link" = sent through the site's
// public send-photos page.
export const SEPARATE_ENTRIES = ["manual", "photo-link", "meesho-sync"];

// Order-list filter for the ?archived= query: "only" = archived orders only,
// anything else = hide archived orders (the default view).
export function archivedFilter(value) {
  return String(value || "") === "only" ? { archived: true } : { archived: { $ne: true } };
}
const STATUSES = ["pending", "processing", "shipped", "delivered", "cancelled"];
const PAYMENTS = ["unpaid", "paid", "failed", "refunded"];
const MAX_PHOTOS = 200;

const PHONE_RX = /^\+?[0-9][0-9\s-]{6,16}$/;
const clip = (v, max) => String(v ?? "").trim().slice(0, max);
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pdfUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// A stored file URL must point at one of our own S3 uploads.
const isOurUpload = (url) => typeof url === "string" && Boolean(keyFromImageUrl(url));
const isOurPdf = (url) => isOurUpload(url) && keyFromImageUrl(url).endsWith(".pdf");

function parsePagination(query) {
  let page = parseInt(query.page, 10);
  let limit = parseInt(query.limit, 10);
  if (!Number.isFinite(page) || page < 1) page = 1;
  if (!Number.isFinite(limit) || limit < 1) limit = 20;
  if (limit > 100) limit = 100;
  return { page, limit, skip: (page - 1) * limit };
}

export function registerManualOrderRoutes(app) {
  // Upload a shipping label PDF; returns { url }.
  app.post("/api/upload/label", requireAdmin, pdfUpload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file provided." });
      const isPdf = req.file.buffer.subarray(0, 5).toString("latin1") === "%PDF-";
      if (req.file.mimetype !== "application/pdf" || !isPdf) {
        return res.status(415).json({ error: "The label must be a PDF file." });
      }
      const url = await uploadBuffer(req.file.buffer, "application/pdf");
      res.json({ url });
    } catch (err) {
      console.error("label upload error", err);
      res.status(500).json({ error: "Label upload failed." });
    }
  });

  // List manual orders (paginated) with per-source counts.
  app.get("/api/manual-orders", requireAdmin, async (req, res) => {
    try {
      const { page, limit, skip } = parsePagination(req.query);
      // Archived orders are left out unless ?archived=only.
      const filter = { entry: { $in: SEPARATE_ENTRIES }, ...archivedFilter(req.query.archived) };
      if (req.query.source) {
        const s = String(req.query.source);
        if (!/^[a-z0-9_-]{1,30}$/.test(s)) return res.status(400).json({ error: "Invalid source filter." });
        filter.source = s;
      }
      if (req.query.entry) {
        const e = String(req.query.entry);
        if (!SEPARATE_ENTRIES.includes(e)) return res.status(400).json({ error: "Invalid entry filter." });
        filter.entry = e;
      }
      if (req.query.status) filter.status = String(req.query.status);
      if (req.query.phase) {
        // Meesho supplier-panel phase; "none" = not found there (yet).
        const ph = String(req.query.phase);
        if (ph === "none") filter["orderInfoFromSupplier.phase"] = { $exists: false };
        else if (["hold", "pending", "ready-to-ship", "shipped"].includes(ph)) filter["orderInfoFromSupplier.phase"] = ph;
        else return res.status(400).json({ error: "Invalid phase filter." });
      }
      if (req.query.packet) {
        // Meesho packet ID: "yes" = has one, "no" = missing (also covers orders not synced yet).
        const pk = String(req.query.packet);
        if (pk === "yes") filter["orderInfoFromSupplier.packetId"] = { $nin: [null, ""] };
        else if (pk === "no") filter["orderInfoFromSupplier.packetId"] = { $in: [null, ""] };
        else return res.status(400).json({ error: "Invalid packet filter." });
      }
      if (req.query.supplier) {
        // Meesho supplier account the order was synced from (exact name).
        filter["orderInfoFromSupplier.supplierName"] = clip(req.query.supplier, 120);
      }
      if (req.query.agent) {
        const a = String(req.query.agent);
        if (a === "none") filter.agent = null;
        else if (mongoose.isValidObjectId(a)) filter.agent = a;
        else return res.status(400).json({ error: "Invalid agent filter." });
      }
      const search = clip(req.query.search, 80);
      if (search) {
        const rx = new RegExp(escapeRx(search), "i");
        filter.$or = [{ customerName: rx }, { customerPhone: rx }, { externalOrderId: rx }];
      }

      const [orders, total, counts, archivedCount] = await Promise.all([
        Order.find(filter)
          .select("-adminNotes -adminNote")
          .populate("user", "name email phone")
          .populate("agent", "name")
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Order.countDocuments(filter),
        Order.aggregate([
          // Tab counts follow the archived view being shown.
          { $match: { entry: { $in: SEPARATE_ENTRIES }, ...archivedFilter(req.query.archived) } },
          { $group: { _id: "$source", count: { $sum: 1 } } },
        ]),
        Order.countDocuments({ entry: { $in: SEPARATE_ENTRIES }, archived: true }),
      ]);
      const sourceCounts = {};
      counts.forEach((c) => (sourceCounts[c._id] = c.count));
      // Supplier accounts seen on synced orders, for the supplier filter.
      const suppliers = (
        await Order.distinct("orderInfoFromSupplier.supplierName", {
          entry: { $in: SEPARATE_ENTRIES },
          "orderInfoFromSupplier.supplierName": { $nin: [null, ""] },
        })
      ).sort();
      res.json({ orders, total, page, limit, pages: Math.ceil(total / limit) || 1, sourceCounts, suppliers, archivedCount });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to load manual orders." });
    }
  });

  // Create a manual order. Photos and the label are uploaded first (via
  // /api/upload and /api/upload/label) and passed here as URLs.
  app.post("/api/manual-orders", requireAdmin, async (req, res) => {
    const bad = (error, status = 400) => res.status(status).json({ error });
    try {
      const b = req.body || {};
      const source = clip(b.source, 30).toLowerCase();
      if (!MANUAL_SOURCES.includes(source)) return bad("Choose where the order came from.");
      const isSelf = source === "self";

      const externalOrderId = clip(b.externalOrderId, 80).toUpperCase();
      if (!isSelf && !externalOrderId) return bad("Enter the platform order ID.");

      const customerName = clip(b.customerName, 120);
      if (!customerName) return bad("Enter the customer's name.");
      const customerPhone = clip(b.customerPhone, 20);
      if (customerPhone && !PHONE_RX.test(customerPhone)) return bad("Enter a valid phone number.");

      const images = Array.isArray(b.images) ? b.images.map(String) : [];
      if (images.length < 1) return bad("Add at least one photo.");
      if (images.length > MAX_PHOTOS) return bad(`You can add up to ${MAX_PHOTOS} photos.`);
      if (!images.every(isOurUpload)) return bad("One or more photos are invalid. Please upload them again.");

      const labelUrl = b.labelUrl ? String(b.labelUrl) : "";
      if (labelUrl && !isOurPdf(labelUrl)) return bad("The label file is invalid. Please upload it again.");

      let agent = null;
      if (b.agentId) {
        if (!mongoose.isValidObjectId(b.agentId)) return bad("Invalid agent.");
        agent = await Agent.findById(b.agentId).select("_id").lean();
        if (!agent) return bad("That agent no longer exists.");
      }

      const quantity = b.quantity === undefined || b.quantity === "" ? images.length : Number(b.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
        return bad("Quantity must be a whole number from 1 to 1000.");
      }

      let total = 0;
      if (b.total !== undefined && b.total !== "") {
        total = Number(b.total);
        if (!Number.isFinite(total) || total < 0) return bad("Amount must be zero or more.");
        total = Math.round(total * 100) / 100;
      }

      const status = b.status ? String(b.status) : "pending";
      if (!STATUSES.includes(status)) return bad("Invalid status.");
      const paymentStatus = b.paymentStatus ? String(b.paymentStatus) : isSelf ? "unpaid" : "paid";
      if (!PAYMENTS.includes(paymentStatus)) return bad("Invalid payment status.");

      // Optional address (mostly for self orders, which we ship ourselves).
      const a = b.address || {};
      const address = {
        fullName: customerName,
        phone: customerPhone,
        line1: clip(a.line1, 200),
        line2: clip(a.line2, 200),
        city: clip(a.city, 100),
        state: clip(a.state, 100),
        pincode: clip(a.pincode, 10),
      };
      const hasAddress = Boolean(address.line1 || address.city || address.state || address.pincode);
      if (address.pincode && !/^\d{6}$/.test(address.pincode)) return bad("Pincode must be 6 digits.");

      if (externalOrderId) {
        const dup = await Order.findOne({ source, externalOrderId }).select("_id").lean();
        if (dup) return res.status(409).json({ error: "An order with this platform order ID already exists.", orderId: dup._id });
      }

      const platform = source.charAt(0).toUpperCase() + source.slice(1);
      const order = await Order.create({
        entry: "manual",
        createdBy: req.admin?.email || "",
        user: null,
        customerName,
        customerPhone: customerPhone || undefined,
        product: clip(b.product, 120) || "Custom Photo Magnet",
        quantity,
        unitLabel: `${quantity} Magnet${quantity > 1 ? "s" : ""} · ${platform}`,
        subtotal: total,
        gst: 0,
        total,
        amount: total,
        currency: "INR",
        paymentMethod: isSelf ? undefined : "marketplace",
        paymentStatus,
        status,
        source,
        externalOrderId: externalOrderId || undefined,
        agent: agent?._id ?? null,
        images,
        labelUrl: labelUrl || undefined,
        note: clip(b.note, 2000) || undefined,
        shippingAddress: hasAddress ? address : undefined,
      });
      res.json({ ok: true, order: { _id: order._id } });
    } catch (err) {
      if (err?.code === 11000) return bad("An order with this platform order ID already exists.", 409);
      console.error(err);
      res.status(500).json({ error: "Failed to create order." });
    }
  });

  // Replace or remove (labelUrl: null) the label PDF on an order. The old
  // file is deleted from storage.
  app.patch("/api/orders/:id/label", requireAdmin, async (req, res) => {
    try {
      if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Order not found." });
      const labelUrl = req.body?.labelUrl ? String(req.body.labelUrl) : null;
      if (labelUrl && !isOurPdf(labelUrl)) return res.status(400).json({ error: "The label file is invalid." });
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found." });
      const old = order.labelUrl;
      order.labelUrl = labelUrl || undefined;
      await order.save();
      if (old && old !== labelUrl) {
        deleteImagesByUrl([old]).catch((e) => console.error("label cleanup failed", e?.message || e));
      }
      res.json({ ok: true, labelUrl: order.labelUrl || null });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to update label." });
    }
  });
}
