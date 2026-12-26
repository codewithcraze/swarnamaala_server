// Order photos and archiving, managed from the CRM:
//   POST   /api/orders/:id/images   upload photos (multipart "files") and add them to the order
//   DELETE /api/orders/:id/images   { url } remove one photo from the order and from storage
//   POST   /api/orders/archive      { ids: [...], archived: true|false } archive / restore orders
import mongoose from "mongoose";
import multer from "multer";
import { Order } from "./models.js";
import { requireAdmin } from "./auth.js";
import { uploadBuffer, keyFromImageUrl, deleteImagesByUrl } from "./s3.js";

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const MAX_FILES_PER_UPLOAD = 20;
const MAX_PHOTOS_PER_ORDER = 200;
const MAX_ARCHIVE_IDS = 500;

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: MAX_FILES_PER_UPLOAD },
});

const isId = (v) => mongoose.isValidObjectId(v);

// Checks the first bytes so a renamed non-image file is refused.
function looksLikeImage(buf, type) {
  if (!buf || buf.length < 12) return false;
  if (type === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8;
  if (type === "image/png") return buf.subarray(0, 4).toString("hex") === "89504e47";
  if (type === "image/gif") return buf.subarray(0, 3).toString("latin1") === "GIF";
  if (type === "image/webp") return buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP";
  return false;
}

export function registerOrderPhotoRoutes(app) {
  app.post("/api/orders/:id/images", requireAdmin, (req, res) => {
    photoUpload.array("files", MAX_FILES_PER_UPLOAD)(req, res, async (uploadErr) => {
      if (uploadErr) {
        const msg =
          uploadErr.code === "LIMIT_FILE_SIZE"
            ? "Each photo must be under 10 MB."
            : uploadErr.code === "LIMIT_FILE_COUNT" || uploadErr.code === "LIMIT_UNEXPECTED_FILE"
              ? `Upload at most ${MAX_FILES_PER_UPLOAD} photos at a time.`
              : "Upload failed.";
        return res.status(400).json({ error: msg });
      }
      try {
        if (!isId(req.params.id)) return res.status(404).json({ error: "Order not found." });
        const files = req.files || [];
        if (!files.length) return res.status(400).json({ error: "Choose at least one photo." });
        const bad = files.filter((f) => !IMAGE_TYPES.includes(f.mimetype) || !looksLikeImage(f.buffer, f.mimetype));
        if (bad.length) {
          return res.status(415).json({ error: `${bad.length === 1 ? "One file is" : `${bad.length} files are`} not a JPG, PNG, WEBP or GIF image.` });
        }

        const order = await Order.findById(req.params.id).select("images").lean();
        if (!order) return res.status(404).json({ error: "Order not found." });
        const have = order.images?.length || 0;
        if (have + files.length > MAX_PHOTOS_PER_ORDER) {
          return res.status(400).json({ error: `An order can have at most ${MAX_PHOTOS_PER_ORDER} photos (it has ${have}).` });
        }

        const urls = [];
        try {
          for (const f of files) urls.push(await uploadBuffer(f.buffer, f.mimetype));
        } catch (err) {
          // Don't leave half an upload in storage.
          if (urls.length) await deleteImagesByUrl(urls);
          throw err;
        }

        // $push with a size guard, so two uploads at once can't pass the limit.
        const updated = await Order.findOneAndUpdate(
          { _id: req.params.id, $expr: { $lte: [{ $add: [{ $size: { $ifNull: ["$images", []] } }, urls.length] }, MAX_PHOTOS_PER_ORDER] } },
          { $push: { images: { $each: urls } } },
          { new: true, projection: { images: 1 } }
        ).lean();
        if (!updated) {
          await deleteImagesByUrl(urls);
          return res.status(409).json({ error: `An order can have at most ${MAX_PHOTOS_PER_ORDER} photos.` });
        }
        console.log(`[crm] ${urls.length} photo(s) added to order ${req.params.id} by ${req.admin?.email}`);
        res.json({ ok: true, added: urls, images: updated.images });
      } catch (err) {
        console.error("order photo upload failed", err);
        res.status(500).json({ error: "Upload failed." });
      }
    });
  });

  app.delete("/api/orders/:id/images", requireAdmin, async (req, res) => {
    try {
      if (!isId(req.params.id)) return res.status(404).json({ error: "Order not found." });
      const url = String(req.body?.url || "");
      if (!url) return res.status(400).json({ error: "Which photo? (url missing)" });
      const updated = await Order.findOneAndUpdate(
        { _id: req.params.id, images: url },
        { $pull: { images: url } },
        { new: true, projection: { images: 1 } }
      ).lean();
      if (!updated) return res.status(404).json({ error: "That photo isn't on this order." });
      // Only delete files we uploaded; old external URLs are just unlinked.
      if (keyFromImageUrl(url)) {
        deleteImagesByUrl([url]).catch((e) => console.error("photo cleanup failed", e?.message || e));
      }
      console.log(`[crm] photo removed from order ${req.params.id} by ${req.admin?.email}`);
      res.json({ ok: true, images: updated.images });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to delete the photo." });
    }
  });

  // POST (not PATCH): PATCH /api/orders/:id is the "edit order" route and
  // would treat "archive" as an order id.
  app.post("/api/orders/archive", requireAdmin, async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
      if (!ids.length) return res.status(400).json({ error: "Choose at least one order." });
      if (ids.length > MAX_ARCHIVE_IDS) return res.status(400).json({ error: `At most ${MAX_ARCHIVE_IDS} orders at a time.` });
      if (!ids.every(isId)) return res.status(400).json({ error: "Invalid order id." });
      const archived = req.body?.archived !== false;
      const r = await Order.updateMany(
        { _id: { $in: ids } },
        archived ? { $set: { archived: true, archivedAt: new Date() } } : { $set: { archived: false }, $unset: { archivedAt: "" } }
      );
      console.log(`[crm] ${r.modifiedCount} order(s) ${archived ? "archived" : "restored"} by ${req.admin?.email}`);
      res.json({ ok: true, archived, updated: r.modifiedCount ?? 0 });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Failed to update orders." });
    }
  });
}
