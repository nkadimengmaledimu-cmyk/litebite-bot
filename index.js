const express = require("express");
const axios = require("axios");
const rateLimit = require("express-rate-limit");
const fs = require("fs");
const path = require("path");
const MENU_DATA = require("./menu.json");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const TG_WEBHOOK_SECRET = process.env.TG_WEBHOOK_SECRET;
const UPSTASH_REDIS_REST_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_REDIS_REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

// ---------------------------------------------------------------------------
// Canonical menu (B2): prices are recomputed server-side, never trusted
// from the client. Copy MENU/SIDES from the frontend into menu.json.
// ---------------------------------------------------------------------------
const MENU_BY_NAME = new Map();
for (const item of MENU_DATA.items || []) {
  MENU_BY_NAME.set(item.name, {
    name: item.name,
    price: item.price,
    nmu: !!item.nmu,
    emoji: item.emoji || "",
    extras: new Map((item.extras || []).map((e) => [e.name, e.cost || 0])),
  });
}
const SIDES_BY_NAME = new Map();
for (const side of MENU_DATA.sides || []) {
  SIDES_BY_NAME.set(side.name, {
    name: side.name,
    price: side.price,
    emoji: side.emoji || "",
  });
}

// ---------------------------------------------------------------------------
// Order store (B4/B5): Upstash Redis when configured, otherwise a JSON file
// (or in-memory if the filesystem is not writable). Reads/writes are wrapped
// in two small async functions so swapping the backend barely changes code.
// ---------------------------------------------------------------------------
const memoryOrders = new Map();
let fileOrders = null;
const DATA_FILE =
  process.env.ORDERS_FILE || path.join(__dirname, "orders.json");

function loadFileOrders() {
  // Re-read from disk on every call (small store, negligible cost) so that
  // retention deletions and any external edits take effect immediately
  // instead of serving a stale in-memory copy. persistFileOrders() writes
  // the Map it is given, so callers must persist after mutating the result.
  try {
    fileOrders = new Map(
      Object.entries(JSON.parse(fs.readFileSync(DATA_FILE, "utf8") || "{}"))
    );
  } catch (_) {
    fileOrders = new Map();
  }
  return fileOrders;
}
function persistFileOrders() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(Object.fromEntries(fileOrders)));
  } catch (err) {
    console.error("Could not persist orders file:", err.message);
  }
}

// Data retention (see Terms & Conditions clause 11): an order's personal
// details are kept for 90 days from the order date, then deleted. Expiry is
// checked lazily whenever an order is read or saved, so no background job is
// needed. The order-number counter is kept (it is not personal data) so
// numbers are never reused.
const ORDER_RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

function orderDateMs(order) {
  const t = order && order.date ? Date.parse(order.date) : NaN;
  return Number.isFinite(t) ? t : null;
}

function isExpiredOrder(order) {
  const t = orderDateMs(order);
  return t !== null && Date.now() - t > ORDER_RETENTION_MS;
}

async function deleteOrder(key) {
  const k = String(key || "").toUpperCase();
  if (useRedis()) {
    try {
      await redisCommand("DEL", `lb:order:${k}`);
      return;
    } catch (err) {
      console.error("Redis DEL failed:", err.message);
    }
  }
  if (process.env.ORDERS_FILE) {
    const store = loadFileOrders();
    if (store.delete(k)) persistFileOrders();
  } else {
    memoryOrders.delete(k);
  }
}

function useRedis() {
  return !!(UPSTASH_REDIS_REST_URL && UPSTASH_REDIS_REST_TOKEN);
}

async function redisCommand(...args) {
  const resp = await axios.post(
    UPSTASH_REDIS_REST_URL,
    args,
    {
      headers: {
        Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
        "Content-Type": "application/json",
      },
      timeout: 10000,
    }
  );
  if (resp.data && resp.data.error) throw new Error(resp.data.error);
  return resp.data ? resp.data.result : null;
}

async function getOrder(orderNum) {
  const key = String(orderNum || "").toUpperCase();
  let order = null;
  if (useRedis()) {
    try {
      const raw = await redisCommand("GET", `lb:order:${key}`);
      order = raw ? JSON.parse(raw) : null;
    } catch (err) {
      console.error("Redis GET failed, falling back to memory:", err.message);
      order = memoryOrders.get(key) || null;
    }
  } else if (process.env.ORDERS_FILE) {
    order = loadFileOrders().get(key) || null;
  } else {
    order = memoryOrders.get(key) || null;
  }
  // Retention: an order older than 90 days is deleted and treated as gone.
  if (order && isExpiredOrder(order)) {
    await deleteOrder(key);
    return null;
  }
  return order;
}

async function saveOrder(order) {
  const key = String(order.orderNum || "").toUpperCase();
  // Retention: never write back an expired order (e.g. a late admin update
  // must not resurrect personal details that should already be deleted).
  if (isExpiredOrder(order)) {
    await deleteOrder(key);
    return;
  }
  if (useRedis()) {
    try {
      await redisCommand("SET", `lb:order:${key}`, JSON.stringify(order));
      return;
    } catch (err) {
      console.error("Redis SET failed, falling back to memory:", err.message);
    }
  }
  if (process.env.ORDERS_FILE) {
    loadFileOrders().set(key, order);
    persistFileOrders();
  } else {
    memoryOrders.set(key, order);
  }
}

async function nextOrderNum() {
  if (useRedis()) {
    try {
      const n = await redisCommand("INCR", "lb:order_seq");
      return `LB${String(n).padStart(3, "0")}`;
    } catch (err) {
      console.error("Redis INCR failed, falling back to counter:", err.message);
    }
  }
  // File/in-memory fallback counter. The sequence is persisted in its own
  // small file (orders file minus ".json", plus ".seq.json") so it survives
  // restarts AND order deletions — order numbers are never reused even after
  // every order has expired. It holds no personal data.
  if (process.env.ORDERS_FILE) {
    const seqFile = DATA_FILE.replace(/\.json$/i, "") + ".seq.json";
    let seq = 0;
    try {
      seq = parseInt(JSON.parse(fs.readFileSync(seqFile, "utf8")).seq, 10) || 0;
    } catch (_) {
      // First run (or unreadable): seed from any existing orders, then save.
      for (const o of loadFileOrders().values()) {
        const m = /^LB(\d+)$/.exec(o.orderNum || "");
        if (m) seq = Math.max(seq, parseInt(m[1], 10));
      }
    }
    seq += 1;
    try {
      fs.writeFileSync(seqFile, JSON.stringify({ seq }));
    } catch (err) {
      console.error("Could not persist order sequence:", err.message);
    }
    return `LB${String(seq).padStart(3, "0")}`;
  }
  // In-memory only: keep the counter in module state so deletions (retention
  // expiry) can never cause a number to be reused within this process.
  memorySeq = (memorySeq || 0) + 1;
  return `LB${String(memorySeq).padStart(3, "0")}`;
}

// ---------------------------------------------------------------------------
// CORS (B8): only the live Netlify site (and localhost in dev).
// ---------------------------------------------------------------------------
const ALLOWED_ORIGINS = [
  "https://litebite.netlify.app",
  ...(process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean) : []),
];
function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  // Dev only: http://localhost:<port>
  return /^https?:\/\/localhost(:\d+)?$/.test(origin) || /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin);
}
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    if (origin) res.header("Access-Control-Allow-Origin", origin);
    res.header("Vary", "Origin");
  }
  res.header("Access-Control-Allow-Headers", "Content-Type");
  res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// ---------------------------------------------------------------------------
// Rate limiting (B1/B8)
// ---------------------------------------------------------------------------
const orderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "Too many requests — please wait a minute and try again." },
});
const statusLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: "Too many requests — please wait a minute and try again." },
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function normalizePhone(phone) {
  let p = String(phone || "").replace(/[\s\-()]/g, "");
  if (p.startsWith("+27")) p = "0" + p.slice(3);
  else if (p.startsWith("27") && p.length === 11) p = "0" + p.slice(2);
  return p;
}
function capStr(v, max) {
  return typeof v === "string" ? v.slice(0, max) : "";
}
function saNow() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Johannesburg",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  return {
    h: parseInt(parts.find((p) => p.type === "hour").value, 10),
    m: parseInt(parts.find((p) => p.type === "minute").value, 10),
  };
}
function isPastCutoffSA() {
  const { h, m } = saNow();
  return h > 12 || (h === 12 && m >= 30);
}

// Recompute a line server-side from the canonical menu (B2).
// Returns {ok:true, line} or {ok:false, error}.
function priceLine(raw) {
  if (!raw || typeof raw !== "object") return { ok: false, error: "Invalid item" };
  const qty = Number(raw.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
    return { ok: false, error: "Invalid quantity" };
  }
  const removed = Array.isArray(raw.removed)
    ? raw.removed.map((x) => capStr(String(x), 60)).filter(Boolean).slice(0, 20)
    : [];
  const extrasIn = Array.isArray(raw.extras)
    ? raw.extras.map((x) => capStr(String(x), 80)).filter(Boolean).slice(0, 20)
    : [];
  const note = capStr(typeof raw.note === "string" ? raw.note : "", 300);

  const menuItem = MENU_BY_NAME.get(raw.name);
  if (menuItem) {
    let unit = menuItem.price;
    for (const ex of extrasIn) {
      if (!menuItem.extras.has(ex)) {
        return { ok: false, error: `Unknown extra "${ex}" for ${raw.name}` };
      }
      unit += menuItem.extras.get(ex);
    }
    return {
      ok: true,
      line: {
        name: menuItem.name,
        emoji: menuItem.emoji,
        nmu: menuItem.nmu,
        qty,
        price: unit,
        removed,
        extras: extrasIn,
        note,
      },
    };
  }
  const side = SIDES_BY_NAME.get(raw.name);
  if (side) {
    if (extrasIn.length) return { ok: false, error: `Side "${raw.name}" cannot have extras` };
    return {
      ok: true,
      line: {
        name: side.name,
        emoji: side.emoji,
        nmu: false,
        qty,
        price: side.price,
        removed,
        extras: [],
        note,
      },
    };
  }
  return { ok: false, error: `Unknown item "${capStr(String(raw.name || ""), 60)}"` };
}

async function telegram(method, payload) {
  return axios.post(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/${method}`, payload, {
    timeout: 15000,
  });
}

// ---------------------------------------------------------------------------
// POST /order (B2, B5, B6, B8) — prices recomputed, orderNum generated here.
// Note: plain-text Telegram message (no parse_mode) so customer input with
// *, _, [, backticks cannot break the send (B6).
// ---------------------------------------------------------------------------
app.post("/order", orderLimiter, async (req, res) => {
  try {
    const body = req.body || {};
    const name = capStr(typeof body.name === "string" ? body.name : "", 80).trim();
    const phoneRaw = capStr(typeof body.phone === "string" ? body.phone : "", 30).trim();
    const residence = capStr(typeof body.residence === "string" ? body.residence : "", 80).trim();
    const payMethod = body.payMethod === "eft" ? "eft" : body.payMethod === "cash" ? "cash" : "";

    if (!name || !phoneRaw) {
      return res.status(400).json({ ok: false, error: "Name and phone are required" });
    }
    if (!payMethod) {
      return res.status(400).json({ ok: false, error: "Invalid payment method" });
    }
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
      return res.status(400).json({ ok: false, error: "Items must be a non-empty array" });
    }

    const lines = [];
    let total = 0;
    for (const raw of body.items) {
      const priced = priceLine(raw);
      if (!priced.ok) {
        return res.status(400).json({ ok: false, error: priced.error });
      }
      lines.push(priced.line);
      total += priced.line.price * priced.line.qty;
    }

    const hasNmu = lines.some((l) => l.nmu);
    if (hasNmu && isPastCutoffSA()) {
      // Rejected BEFORE an order number is consumed (A4/B5).
      return res.status(400).json({
        ok: false,
        error: "NMU orders closed after 12:30! Please order collect items or try tomorrow.",
        code: "nmu_cutoff",
      });
    }

    const orderNum = await nextOrderNum();
    const order = {
      orderNum,
      name,
      phone: phoneRaw,
      residence,
      items: lines,
      total,
      payMethod,
      status: "pending",
      date: new Date().toISOString(),
    };
    await saveOrder(order);

    const nowSA = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Johannesburg",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());

    let msg = `🍔 NEW LITEBITE ORDER\n`;
    msg += `📅 ${nowSA}\n`;
    msg += `────────────────\n`;
    msg += `🔢 Order #${orderNum}\n`;
    msg += `👤 ${name}\n`;
    msg += `📞 ${phoneRaw}\n`;
    if (residence) msg += `🎓 ${residence}\n`;
    msg += `💳 ${payMethod === "eft" ? "EFT (awaiting proof)" : "Cash on collection"}\n`;
    msg += `────────────────\n`;

    const nmuItems = lines.filter((i) => i.nmu);
    const colItems = lines.filter((i) => !i.nmu);
    const renderLine = (i) => {
      let s = `• ${i.emoji} ${i.name} x${i.qty} — R${i.price * i.qty}\n`;
      if (i.removed && i.removed.length) s += `  ❌ No: ${i.removed.join(", ")}\n`;
      if (i.extras && i.extras.length) s += `  ➕ Add: ${i.extras.join(", ")}\n`;
      if (i.note) s += `  📝 ${i.note}\n`;
      return s;
    };
    if (nmuItems.length) {
      msg += `🎓 NMU DELIVERY (13:30–14:20)\n`;
      nmuItems.forEach((i) => (msg += renderLine(i)));
    }
    if (colItems.length) {
      msg += `🏠 COLLECT AT RESTAURANT\n`;
      colItems.forEach((i) => (msg += renderLine(i)));
    }
    msg += `────────────────\n`;
    msg += `💰 TOTAL: R${total}\n`;
    msg += payMethod === "eft"
      ? `🏦 TymeBank: 5102 9549 181\n⚠️ Awaiting proof of payment`
      : `💵 Customer pays cash on collection`;
    msg += `\n────────────────\n`;
    msg += `⏳ Pending`;

    await telegram("sendMessage", {
      chat_id: CHAT_ID,
      text: msg,
      // No parse_mode: plain text cannot be broken by customer input (B6).
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Mark Ready", callback_data: `ready_${orderNum}` },
            { text: "📦 Mark Collected", callback_data: `collected_${orderNum}` },
          ],
        ],
      },
    });

    res.json({ ok: true, orderNum, total });
  } catch (err) {
    console.error("Order error:", err.response ? JSON.stringify(err.response.data) : err.message);
    res.status(500).json({ ok: false, error: "Could not place order. Please call 071 230 8271." });
  }
});

// ---------------------------------------------------------------------------
// POST /telegram (B3): verify the webhook secret + chat id.
// Owner setup: call setWebhook once with secret_token = TG_WEBHOOK_SECRET:
//   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
//     -d url=https://litebite-bot.onrender.com/telegram \
//     -d secret_token=<TG_WEBHOOK_SECRET>
// ---------------------------------------------------------------------------
app.post("/telegram", async (req, res) => {
  try {
    if (TG_WEBHOOK_SECRET) {
      const headerSecret = req.headers["x-telegram-bot-api-secret-token"];
      if (headerSecret !== TG_WEBHOOK_SECRET) {
        return res.status(403).send("Forbidden");
      }
    }
    const callback = req.body && req.body.callback_query;
    if (!callback) return res.sendStatus(200);

    const data = callback.data || "";
    const messageId = callback.message && callback.message.message_id;
    const chatId = callback.message && callback.message.chat && callback.message.chat.id;
    const originalMessageText = (callback.message && callback.message.text) || "";

    if (String(CHAT_ID) && String(chatId) !== String(CHAT_ID)) {
      return res.sendStatus(200);
    }

    if (data.startsWith("ready_") || data.startsWith("collected_")) {
      const [status, orderNum] = data.split("_");
      const order = await getOrder(orderNum);
      if (order) {
        const newStatus = status;
        order.status = newStatus;
        await saveOrder(order);
        const statusLabel =
          newStatus === "ready" ? "✅ READY for collection!" : "📦 COLLECTED";

        let updatedText = originalMessageText;
        const statusLineRegex = /(✅ READY for collection!|📦 COLLECTED|⏳ Pending).*\n?/;
        if (updatedText.match(statusLineRegex)) {
          updatedText = updatedText.replace(statusLineRegex, `${statusLabel}\n`);
        } else {
          updatedText += `\n${statusLabel}`;
        }

        await telegram("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: updatedText,
          // No parse_mode (B6).
          reply_markup: {
            inline_keyboard: [
              [
                { text: "✅ Mark Ready", callback_data: `ready_${orderNum}` },
                { text: "📦 Mark Collected", callback_data: `collected_${orderNum}` },
              ],
            ],
          },
        });

        await telegram("answerCallbackQuery", {
          callback_query_id: callback.id,
          text: `Order #${orderNum} marked as ${newStatus}`,
          show_alert: false,
        });
      }
    }
    res.sendStatus(200);
  } catch (err) {
    console.error("Callback error:", err.message);
    res.sendStatus(200);
  }
});

// Admin secret – read from environment variable
app.post("/admin/update", async (req, res) => {
  const { orderNum, status, secret } = req.body || {};
  if (!ADMIN_SECRET || secret !== ADMIN_SECRET) {
    return res.status(403).json({ error: "Unauthorized" });
  }
  if (!["pending", "ready", "collected"].includes(status)) {
    return res.status(400).json({ ok: false, error: "Invalid status" });
  }
  const order = await getOrder(orderNum);
  if (order) {
    order.status = status;
    await saveOrder(order);
    res.json({ ok: true });
  } else {
    res.json({ ok: false, error: "Order not found" });
  }
});

// ---------------------------------------------------------------------------
// GET /status/:orderNum (B1): phone required, name never returned.
// Usage: GET /status/LB001?phone=0712308271
// ---------------------------------------------------------------------------
app.get("/status/:orderNum", statusLimiter, async (req, res) => {
  const phone = normalizePhone(req.query.phone || "");
  if (!phone) {
    return res.status(400).json({ ok: false, status: "phone_required" });
  }
  const order = await getOrder(req.params.orderNum.toUpperCase());
  if (!order || normalizePhone(order.phone) !== phone) {
    return res.json({ ok: false, status: "not_found" });
  }
  res.json({ ok: true, status: order.status, orderNum: order.orderNum });
});

app.get("/", (req, res) => res.send("LiteBite Bot is running! 🍔"));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`LiteBite bot running on port ${PORT}`));
