import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { connectDB } from "./db.js";
import { Order } from "./models.js";

// Move existing Meesho orders out of the main Orders list into the CRM's
// separate Marketplace orders section by setting their `entry` field.
// Orders that came through the send-photos page get "photo-link", any others
// "manual". Only orders without an entry yet are touched.
//
// Usage:
//   node src/moveMeeshoOrders.js                 dry run: shows what would change
//   node src/moveMeeshoOrders.js --apply         makes the change, saves a backup file
//   node src/moveMeeshoOrders.js --revert <file> undoes a previous --apply

const args = process.argv.slice(2);
const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error("Missing MONGODB_URI");
  process.exit(1);
}
await connectDB(uri);

if (args[0] === "--revert") {
  const file = args[1];
  if (!file || !fs.existsSync(file)) {
    console.error("Usage: node src/moveMeeshoOrders.js --revert <backup-file.json>");
    process.exit(1);
  }
  const { ids } = JSON.parse(fs.readFileSync(file, "utf8"));
  const r = await Order.updateMany({ _id: { $in: ids } }, { $unset: { entry: "" } });
  console.log(`Reverted ${r.modifiedCount} of ${ids.length} orders back to the main Orders list.`);
  process.exit(0);
}

const filter = { source: "meesho", $or: [{ entry: { $exists: false } }, { entry: null }, { entry: "" }] };
const orders = await Order.find(filter).select("_id externalOrderId paymentMethod createdBy createdAt").lean();
const entryFor = (o) => (o.paymentMethod === "marketplace" && !o.createdBy ? "photo-link" : "manual");

console.log(`${orders.length} Meesho order(s) in the main Orders list:`);
for (const o of orders) {
  console.log(`  ${o._id}  ${o.externalOrderId || "(no order id)"}  -> ${entryFor(o)}`);
}

if (!args.includes("--apply")) {
  console.log("\nDry run. Nothing changed. Run again with --apply to move them.");
  process.exit(0);
}
if (orders.length === 0) process.exit(0);

const dir = path.resolve("migration-backups");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `meesho-entry-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
fs.writeFileSync(file, JSON.stringify({ ids: orders.map((o) => String(o._id)) }, null, 2));

let moved = 0;
for (const entry of ["photo-link", "manual"]) {
  const ids = orders.filter((o) => entryFor(o) === entry).map((o) => o._id);
  if (ids.length === 0) continue;
  const r = await Order.updateMany({ _id: { $in: ids } }, { $set: { entry } });
  moved += r.modifiedCount;
}
console.log(`\nMoved ${moved} order(s). Backup of the changed IDs: ${file}`);
console.log(`To undo: node src/moveMeeshoOrders.js --revert "${file}"`);
process.exit(0);
