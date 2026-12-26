// Pulls fulfilment info from the Meesho supplier panel for every active saved
// token and stores it on the matching CRM order (Order.orderInfoFromSupplier),
// matched by Meesho order number = Order.externalOrderId.
//
// Four lists are read per token: hold, pending, ready-to-ship and shipped.
// The list an order was found in is saved as its `phase`.
import mongoose from "mongoose";
import { Order, MeeshoToken } from "./models.js";
import { requireAdmin } from "./auth.js";
import { getMeeshoTokens, markMeeshoTokenUsed } from "./meeshoTokens.js";

const API_URL = "https://supplier.meesho.com/api/fulfillment/orders";
const PAGE_LIMIT = 50;
const MAX_PAGES_PER_PHASE = 40; // 2000 groups per list is plenty; stops runaway loops
const CLIENT_VERSION = process.env.MEESHO_CLIENT_VERSION || "1.0.11";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const COOLDOWN_MS = 60 * 1000;

// Order matters: if an order shows up in two lists, the first one wins.
export const MEESHO_PHASES = [
  { status: 4, type: "shipped" },
  { status: 3, type: "ready-to-ship" },
  { status: 1, type: "pending" },
  { status: 0, type: "hold" },
];
export const PHASE_NAMES = MEESHO_PHASES.map((p) => p.type);

// Turns the saved cookie string into the Cookie header Meesho needs.
// (Same function as supplied: keeps the 6 required cookies, throws if any is missing.)
export function parseMeeshoCookies(input) {
  const requiredCookies = ["connect.sid", "bm_s", "bm_sv", "ak_bmsc", "bm_sz", "_abck"];
  const cookies = {};
  // Split cookie string into individual key-value pairs
  input.split(/;\s*/).forEach((cookie) => {
    const separator = cookie.indexOf("=");
    if (separator === -1) return;
    const key = cookie.slice(0, separator).trim();
    const value = cookie.slice(separator + 1).trim();
    cookies[key] = value;
  });
  // Check and format required cookies
  const missing = requiredCookies.filter((key) => !cookies[key]);
  if (missing.length) {
    throw new Error("Missing cookies: " + missing.join(", "));
  }
  return requiredCookies.map((key) => `${key}=${cookies[key]}`).join("; ");
}

// Reads every cookie in the saved string (used only to find the supplier id,
// identifier and browser id for the request).
function splitCookies(input) {
  const cookies = {};
  String(input || "")
    .split(/;\s*/)
    .forEach((cookie) => {
      const sep = cookie.indexOf("=");
      if (sep === -1) return;
      cookies[cookie.slice(0, sep).trim()] = cookie.slice(sep + 1).trim();
    });
  return cookies;
}

// Supplier account details, as entered with the token in the CRM. They are
// used for supplier_details, the body "identifier", the "identifier" header
// and the Referer path. (Only browser-id still comes from the cookies.)
function supplierOf(t) {
  const cookies = splitCookies(t.token);
  const id = String(t.supplierId || "").trim();
  const identifier = String(t.identifier || "").trim();
  const name = String(t.supplierName || "").trim();
  if (!/^\d+$/.test(id)) throw new Error("Supplier ID is missing or not a number. Edit the token and enter it.");
  if (!identifier) throw new Error("Identifier is missing. Edit the token and enter it.");
  if (!name) throw new Error("Supplier name is missing. Edit the token and enter it.");
  let browserId = "";
  try {
    browserId = cookies.browser_id ? decodeURIComponent(cookies.browser_id) : "";
  } catch {
    browserId = cookies.browser_id || "";
  }
  return { id: Number(id), identifier, name, browserId };
}

async function fetchPage(cookieHeader, supplier, phase, cursor) {
  const headers = {
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Content-Type": "application/json",
    Origin: "https://supplier.meesho.com",
    Referer: `https://supplier.meesho.com/panel/v3/new/fulfillment/${supplier.identifier}/orders/${phase.type}`,
    "client-type": "m-web",
    "client-package-version": CLIENT_VERSION,
    identifier: supplier.identifier,
    "User-Agent": USER_AGENT,
    Cookie: cookieHeader,
  };
  if (supplier.browserId) headers["browser-id"] = supplier.browserId;

  const res = await fetch(API_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      enable_hold: true,
      supplier_details: { id: supplier.id, identifier: supplier.identifier, name: supplier.name },
      cursor: cursor ?? null,
      limit: PAGE_LIMIT,
      status: phase.status,
      type: phase.type,
      identifier: supplier.identifier,
      child_supplier_identifier: null,
      child_supplier_id: null,
    }),
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? " (session expired or blocked: paste fresh cookies)" : "";
    throw new Error(`Meesho returned ${res.status}${hint}. ${text.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Meesho returned a response that isn't JSON.");
  }
}

const subOrderView = (s) => ({
  subOrderNum: s.sub_order_num,
  name: s.name,
  image: s.image,
  quantity: s.quantity,
  variation: s.variation,
  sku: s.product_sku,
  productId: s.product_id,
  dispatchBy: s.expected_dispatch_date_iso,
  slaStatus: s.sla_status,
  isExpress: s.is_express,
  sellerDelay: s.seller_delay,
});

// Meesho carrier_id values seen in responses (fallback when the key has no name).
const CARRIER_NAMES = { 1: "Delhivery", 4: "Xpress Bees", 19: "Valmo" };
// Words in a grouping key that describe the shipment, not the courier.
const SHIPMENT_WORDS = new Set(["FORWARD", "REVERSE", "RETURN", "RTO"]);

// Courier names in grouping keys that should be shown under another name.
// Meesho's own logistics is Valmo.
const COURIER_ALIASES = {
  "MEESHO LOGISTICS": "Valmo",
  "MEESHO LOGISTIC": "Valmo",
  MEESHO: "Valmo",
  VALMO: "Valmo",
};

const titleCase = (s) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

// Courier of a shipment group, from its grouping_key:
//   1490844703131755_DELHIVERY_1_1    -> Delhivery
//   134096203817120_XPRESS_BEES_1_1   -> Xpress Bees
//   361040882822235460_1_FORWARD_1_1  -> Valmo (key has only FORWARD, no courier name)
// A FORWARD-only key is treated as Valmo once the label exists (AWB assigned);
// before that no courier has been picked yet, so it returns null.
export function courierFromGroup(g) {
  // Keep letter-only words: drops numbers and AWBs, which can mix letters and
  // digits (VL0086389015184, SF4676238027FPL).
  const words = String(g?.grouping_key || "")
    .toUpperCase()
    .split("_")
    .filter((p) => /^[A-Z]+$/.test(p));
  const nameWords = words.filter((w) => !SHIPMENT_WORDS.has(w));
  if (nameWords.length) {
    const name = nameWords.join(" ");
    return COURIER_ALIASES[name] || titleCase(name);
  }
  if (CARRIER_NAMES[g?.carrier_id]) return CARRIER_NAMES[g.carrier_id];
  if (words.includes("FORWARD") && g?.awb) return "Valmo";
  return null;
}

// One response page -> [[orderNum, info], ...]. Also used by the tests.
// `source` = { tokenLabel, supplierName, supplierIdentifier, supplierId } of
// the Meesho account the order came from.
export function mapGroups(data, phaseType, source, fetchedAt = new Date()) {
  const src = typeof source === "string" ? { tokenLabel: source } : source || {};
  const out = [];
  const groups = Array.isArray(data?.data?.groups) ? data.data.groups : [];
  for (const g of groups) {
    for (const o of g.orders || []) {
      if (!o?.order_num) continue;
      out.push([
        String(o.order_num),
        {
          phase: phaseType,
          awb: g.awb || null,
          packetId: g.packet_id || null,
          labelDownloaded: g.label_downloaded ?? null,
          showLabel: g.show_label ?? null,
          shipmentType: g.shipment_type || null,
          pickedUpFromSeller: g.picked_up_from_seller ?? null,
          isManifested: g.is_manifested ?? null,
          isPreManifested: g.is_pre_manifested ?? null,
          groupingKey: g.grouping_key || null,
          courier: courierFromGroup(g),
          carrierId: g.carrier_id ?? null,
          orderPlacedAt: o.created_iso || null,
          subOrders: (o.sub_orders || []).map(subOrderView),
          productImage: (o.sub_orders || []).find((s) => s.image)?.image || null,
          tokenLabel: src.tokenLabel || null,
          supplierName: src.supplierName || null,
          supplierIdentifier: src.supplierIdentifier || null,
          supplierId: src.supplierId || null,
          fetchedAt,
        },
      ]);
    }
  }
  return out;
}

// All four lists for one token. Returns { found: Map(orderNum -> info), perPhase }.
async function fetchToken(t) {
  const cookieHeader = parseMeeshoCookies(t.token);
  const supplier = supplierOf(t);
  const found = new Map();
  const perPhase = {};
  const fetchedAt = new Date();

  for (const phase of MEESHO_PHASES) {
    let cursor = null;
    let seen = 0;
    perPhase[phase.type] = 0;
    for (let page = 0; page < MAX_PAGES_PER_PHASE; page++) {
      const data = await fetchPage(cookieHeader, supplier, phase, cursor);
      const rows = mapGroups(
        data,
        phase.type,
        { tokenLabel: t.label, supplierName: supplier.name, supplierIdentifier: supplier.identifier, supplierId: supplier.id },
        fetchedAt
      );
      const groupCount = Array.isArray(data?.data?.groups) ? data.data.groups.length : 0;
      for (const [num, info] of rows) {
        if (!found.has(num)) {
          found.set(num, info);
          perPhase[phase.type] += 1;
        }
      }
      seen += groupCount;
      const total = Number(data?.total_count);
      cursor = data?.cursor || null;
      if (groupCount === 0 || !cursor || (Number.isFinite(total) && seen >= total)) break;
    }
  }
  return { found, perPhase };
}

// Same normalisation as the site's send-photos page (trim, no spaces, upper-case).
function normalizeOrderId(raw) {
  return String(raw ?? "").trim().replace(/\s+/g, "").toUpperCase();
}

// A CRM order for a Meesho order the CRM hasn't seen yet. It has no photos
// until the customer sends them on the send-photos page, which then adds them
// to this order. Listed in Marketplace orders as "From Meesho sync".
function newOrderFields(info) {
  const subs = info.subOrders || [];
  const qty = subs.reduce((n, s) => n + (Number(s.quantity) || 0), 0) || 1;
  const placed = info.orderPlacedAt ? new Date(info.orderPlacedAt) : null;
  return {
    entry: "meesho-sync",
    user: null,
    product: subs[0]?.name || "Custom Photo Magnet",
    quantity: qty,
    unitLabel: [subs[0]?.variation, "Meesho"].filter(Boolean).join(" · "),
    subtotal: 0,
    gst: 0,
    total: 0,
    amount: 0,
    currency: "INR",
    paymentMethod: "marketplace",
    // Paid on Meesho; nothing to collect here.
    paymentStatus: "paid",
    status: "pending",
    images: [],
    agent: null,
    adminNotes: [],
    // Meesho's order date, so the list sorts by when the customer ordered.
    createdAt: placed && !Number.isNaN(placed.getTime()) ? placed : new Date(),
  };
}

let running = null;
let lastFinished = 0;

async function runSync() {
  const startedAt = new Date();
  const tokens = await getMeeshoTokens();
  const report = [];
  const all = new Map();

  for (const t of tokens) {
    const entry = { id: t.id, label: t.label, ok: false, fetched: 0, perPhase: {}, error: "" };
    try {
      const { found, perPhase } = await fetchToken(t);
      entry.ok = true;
      entry.fetched = found.size;
      entry.perPhase = perPhase;
      for (const [num, info] of found) if (!all.has(num)) all.set(num, info);
      markMeeshoTokenUsed(t.id);
    } catch (err) {
      entry.error = String(err?.message || err).slice(0, 300);
    }
    await MeeshoToken.updateOne(
      { _id: t.id },
      { $set: { lastSyncAt: new Date(), lastSyncCount: entry.fetched, lastError: entry.error } }
    ).catch(() => {});
    report.push(entry);
  }

  // Save onto the matching CRM order, creating it if it doesn't exist yet.
  // Order IDs are stored upper-case, the same way the send-photos page saves
  // them, so a later upload for the same Meesho order lands on this order.
  let matched = 0;
  let created = 0;
  let failed = 0;
  let skippedArchived = 0;
  // Archived orders are left alone: not updated, and not created again.
  const archivedNums = new Set(
    (
      await Order.find({ source: "meesho", archived: true, externalOrderId: { $in: [...all.keys()].map(normalizeOrderId) } })
        .select("externalOrderId")
        .lean()
    ).map((o) => String(o.externalOrderId))
  );
  for (const num of [...all.keys()]) {
    if (archivedNums.has(normalizeOrderId(num))) {
      all.delete(num);
      skippedArchived++;
    }
  }
  if (all.size) {
    const ops = [...all].map(([num, info]) => ({
      updateOne: {
        filter: { source: "meesho", externalOrderId: normalizeOrderId(num) },
        update: { $set: { orderInfoFromSupplier: info, updatedAt: new Date() }, $setOnInsert: newOrderFields(info) },
        upsert: true,
      },
    }));
    try {
      // timestamps: false because createdAt/updatedAt are set above (Meesho's
      // order date on insert); Mongoose would otherwise overwrite createdAt.
      const r = await Order.bulkWrite(ops, { ordered: false, timestamps: false });
      created = r.upsertedCount ?? 0;
      matched = r.matchedCount ?? 0;
    } catch (err) {
      // A duplicate key here means the order was created at the same moment
      // (e.g. by a send-photos upload); the next sync will update it.
      const r = err?.result;
      created = r?.upsertedCount ?? r?.nUpserted ?? 0;
      matched = r?.matchedCount ?? r?.nMatched ?? 0;
      failed = all.size - created - matched;
      if (err?.code !== 11000 && !(err?.writeErrors || []).every((w) => w.code === 11000)) throw err;
    }
  }

  lastFinished = Date.now();
  return {
    skipped: false,
    startedAt,
    finishedAt: new Date(),
    tokens: report,
    fetched: all.size + skippedArchived,
    matched,
    created,
    failed,
    skippedArchived,
    // Kept for older CRM pages: everything is now matched or created.
    unmatched: failed,
  };
}

// The backend only calls Meesho when MEESHO_SYNC_ENABLED=true in the env.
// Leave it unset (or anything else) on servers Meesho blocks, e.g. production.
export function meeshoSyncEnabled() {
  return String(process.env.MEESHO_SYNC_ENABLED || "").trim().toLowerCase() === "true";
}

export function syncMeeshoOrders({ force = false } = {}) {
  if (!meeshoSyncEnabled()) {
    return Promise.resolve({ disabled: true, skipped: true, tokens: [], fetched: 0, matched: 0, unmatched: 0 });
  }
  if (running) return running;
  if (!force && Date.now() - lastFinished < COOLDOWN_MS) {
    return Promise.resolve({ skipped: true, tokens: [], fetched: 0, matched: 0, unmatched: 0 });
  }
  running = runSync().finally(() => {
    running = null;
  });
  return running;
}

export function registerMeeshoSyncRoutes(app) {
  // Lets the CRM know whether this server syncs with Meesho at all.
  app.get("/api/meesho/status", requireAdmin, (_req, res) => {
    res.json({ enabled: meeshoSyncEnabled() });
  });

  // POST /api/meesho/sync  { force?: boolean }
  // Without force, a sync that finished less than a minute ago is skipped.
  app.post("/api/meesho/sync", requireAdmin, async (req, res) => {
    try {
      res.json(await syncMeeshoOrders({ force: !!req.body?.force }));
    } catch (err) {
      console.error("meesho sync failed", err);
      res.status(500).json({ error: "Meesho sync failed." });
    }
  });
}
