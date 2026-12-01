import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import pino from "pino";

// Only 2 values come from GitHub secrets. Everything else is set in the dashboard.
const BASE = (process.env.WORKER_URL || "").replace(/\/$/, "");
const BOT_SECRET = process.env.BOT_SECRET;
const H = { "Content-Type": "application/json", "x-secret": BOT_SECRET };

let cfg = { targetNumber: "", botPhone: "", runMinutes: 28, maxAgeMin: 45, replyEnabled: true };
let queue = [];
const seen = new Set();
let pairingRequested = false;

// ---- logging: prints locally AND sends to the dashboard ----
function log(...a) {
  const line = new Date().toISOString().slice(11, 19) + " " + a.join(" ");
  console.log(line);
  queue.push(line);
}
async function flush() {
  if (!queue.length) return;
  const lines = queue.splice(0, 100);
  try {
    await fetch(BASE + "/api/bot/log", { method: "POST", headers: H, body: JSON.stringify({ lines }) });
  } catch {
    queue.unshift(...lines);
  }
}
async function shutdown(msg, code = 0) {
  log(msg);
  await flush();
  process.exit(code);
}

// ---- config + stop flag from dashboard ----
async function loadConfig() {
  try {
    const r = await fetch(BASE + "/api/bot/config", { headers: H });
    const d = await r.json();
    if (d.config) cfg = { ...cfg, ...d.config };
    if (d.stop) await shutdown("Stop requested from dashboard. Shutting down.");
  } catch (e) {
    console.log("config fetch failed:", e.message);
  }
}

function getText(m = {}) {
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ""
  );
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState("auth");
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
  });

  sock.ev.on("creds.update", saveCreds);

  // First-time login: pairing code (shown in the dashboard logs)
  if (!state.creds.registered && !pairingRequested) {
    pairingRequested = true;
    if (!cfg.botPhone) {
      await shutdown("Not logged in and no 'Bot's own WhatsApp number' set in dashboard settings. Set it, save, and start again.", 1);
    }
    await new Promise((r) => setTimeout(r, 3000));
    const code = await sock.requestPairingCode(cfg.botPhone);
    log("=========== PAIRING CODE: " + code + " ===========");
    log("WhatsApp > Linked devices > Link a device > Link with phone number instead");
    await flush();
  }

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") log("Bot connected. Watching for status posts...");
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        shutdown("Logged out by WhatsApp. Click 'Reset WhatsApp login' in the dashboard, then start again.", 1);
      } else {
        start(); // reconnect
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      try {
        if (msg.key.remoteJid !== "status@broadcast" || msg.key.fromMe) continue;
        if (seen.has(msg.key.id)) continue;
        seen.add(msg.key.id);

        const poster = msg.key.participant || msg.participant || "";
        const posterAlt = msg.key.participantAlt || msg.key.participantPn || "";
        const target = String(cfg.targetNumber || "").replace(/\D/g, "");
        if (!target || !(poster + posterAlt).includes(target)) {
          log("Ignored status from: " + poster + " " + posterAlt);
          continue;
        }

        const ageMin = (Date.now() / 1000 - Number(msg.messageTimestamp || 0)) / 60;
        if (ageMin > cfg.maxAgeMin) {
          log("Skipped old status (" + Math.round(ageMin) + " min old)");
          continue;
        }

        const text = getText(msg.message).trim();
        if (!text) continue;
        log("Target status: " + text);

        const res = await fetch(BASE + "/ask", { method: "POST", headers: H, body: JSON.stringify({ text }) });
        const { reply } = await res.json();
        if (!reply) {
          log("Not a question, skipped.");
          continue;
        }

        if (!cfg.replyEnabled) {
          log("[TEST MODE] Would reply: " + reply);
          continue;
        }
        await sock.sendMessage(poster, { text: reply }, { quoted: msg });
        log("Replied: " + reply);
      } catch (e) {
        log("Error: " + e.message);
      }
    }
  });
}

// ---- boot ----
if (!BASE || !BOT_SECRET) {
  console.log("WORKER_URL and BOT_SECRET GitHub secrets are missing.");
  process.exit(1);
}
await loadConfig();
log("Bot starting. Target: " + (cfg.targetNumber || "(not set)") + ", window: " + cfg.runMinutes + " min");
setInterval(flush, 5000);
setInterval(loadConfig, 20000);
setTimeout(() => shutdown("Time window finished. Shutting down."), cfg.runMinutes * 60 * 1000);
start();
