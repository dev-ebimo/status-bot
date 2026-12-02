import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";

// Only 2 values come from GitHub secrets. Everything else is set in the dashboard.
const BASE = (process.env.WORKER_URL || "").replace(/\/$/, "");
const BOT_SECRET = process.env.BOT_SECRET;
const H = { "Content-Type": "application/json", "x-secret": BOT_SECRET };

let cfg = { targetNumber: "", botPhone: "", runMinutes: 28, maxAgeMin: 45, replyEnabled: true };
let queue = [];
const seen = new Set();
let pairingRequested = false;
let eventsSeen = 0;
let geminiInfo = null;
let heartbeatOn = false;
let loginNoticeShown = false;
const lidToPn = new Map();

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
let configFailing = false;
function errText(e) {
  return e.message + (e.cause ? " (" + (e.cause.code || e.cause.message) + ")" : "");
}
async function loadConfig() {
  try {
    const r = await fetch(BASE + "/api/bot/config", { headers: H });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error("HTTP " + r.status + (d.error ? " " + d.error : ""));
    if (configFailing) log("Dashboard connection restored.");
    configFailing = false;
    if (d.config) cfg = { ...cfg, ...d.config };
    if (d.gemini) geminiInfo = d.gemini;
    if (d.stop) await shutdown("Stop requested from dashboard. Shutting down.");
  } catch (e) {
    if (!configFailing) log("FAILED at stage 'loading dashboard config': " + errText(e) + " (check WORKER_URL and BOT_SECRET)");
    configFailing = true;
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

// WhatsApp may identify people by an internal "@lid" ID instead of a phone number: remember lid -> phone pairs
function learn(a, b) {
  if (!a || !b) return;
  a = String(a); b = String(b);
  const lid = a.includes("@lid") ? a : b.includes("@lid") ? b : "";
  const pn = a.includes("@lid") ? b : a;
  if (!lid || pn.includes("@lid")) return;
  const key = lid.split("@")[0].split(":")[0];
  const num = pn.split("@")[0].split(":")[0];
  if (lidToPn.get(key) === num) return;
  lidToPn.set(key, num);
  const t = String(cfg.targetNumber || "").replace(/\D/g, "");
  if (t && num.includes(t)) log("Target's WhatsApp ID learned: " + key + " belongs to " + num);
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

  // WhatsApp may identify people by an internal "@lid" ID instead of their phone number.
  // Learn the lid -> phone pairs from contacts and messages so the target can still be recognised.
  const learnContacts = (cs) => (cs || []).forEach((c) => { learn(c.lid, c.id); learn(c.id, c.phoneNumber); });
  sock.ev.on("contacts.upsert", learnContacts);
  sock.ev.on("contacts.update", learnContacts);
  sock.ev.on("messaging-history.set", (h) => learnContacts(h && h.contacts));
  sock.ev.on("lid-mapping.update", (m) => learn(m && m.lid, m && m.pn));

  // First-time login: pairing code (shown in the dashboard logs)
  if (!state.creds.registered && !pairingRequested) {
    pairingRequested = true;
    loginNoticeShown = true; // the reconnect after pairing is normal, so don't print the "saved login found" notice
    log("No saved WhatsApp login found. Starting first-time pairing...");
    if (!cfg.botPhone) {
      await shutdown("Not logged in and no 'Bot's own WhatsApp number' set in dashboard settings. Set it, save, and start again.", 1);
    }
    try {
      await new Promise((r) => setTimeout(r, 3000));
      log("Requesting pairing code for " + cfg.botPhone + "...");
      const code = await sock.requestPairingCode(cfg.botPhone);
      log("=========== PAIRING CODE: " + code + " ===========");
      log("WhatsApp > Linked devices > Link a device > Link with phone number instead");
      await flush();
    } catch (e) {
      await shutdown("FAILED at stage 'requesting pairing code': " + errText(e) + ". Check the bot number (country code, digits only), then start again.", 1);
    }
  } else if (state.creds.registered && !loginNoticeShown) {
    loginNoticeShown = true;
    log("Saved WhatsApp login found, so no pairing code is needed. To get a new code: Stop the bot, wait for 'Stopped', click Reset WhatsApp login, then Start.");
  }

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      log("WhatsApp connected successfully.");
      registerStatusListener(sock);
      log("Monitoring target: " + (cfg.targetNumber || "(not set)"));
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        // Remove the dead login so the workflow doesn't save it back to the cache
        try { fs.rmSync("auth", { recursive: true, force: true }); } catch {}
        shutdown("Logged out by WhatsApp. Saved login removed. Start the bot again to get a new pairing code.", 1);
      } else {
        log("WhatsApp connection closed (code " + code + ": " + (lastDisconnect?.error?.message || "unknown") + "). Reconnecting...");
        start().catch((e) => shutdown("FAILED at stage 'reconnecting to WhatsApp': " + errText(e), 1)); // reconnect
      }
    }
  });
}

// ---- status listener (registered once the WhatsApp connection is open) ----
function registerStatusListener(sock) {
  const jidNum = (j) => String(j).split("@")[0].split(":")[0];
  // Diagnostic: proves the bot is alive and shows whether WhatsApp is sending it ANYTHING
  if (!heartbeatOn) {
    heartbeatOn = true;
    setInterval(() => log("[diag] Still listening. WhatsApp events received so far: " + eventsSeen), 60000);
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const msg of messages) {
      let stage = "detecting status";
      try {
        eventsSeen++;
        learn(msg.key.remoteJid, msg.key.remoteJidAlt);
        learn(msg.key.participant, msg.key.participantAlt);
        if (msg.key.remoteJid !== "status@broadcast") {
          log("[diag] Non-status event (" + type + ") from " + jidNum(msg.key.remoteJid || "?") + (msg.pushName ? " (" + msg.pushName + ")" : "") + ". Ignored.");
        }
        if (msg.key.remoteJid !== "status@broadcast" || msg.key.fromMe) continue;
        if (seen.has(msg.key.id)) continue;
        seen.add(msg.key.id);

        log("New status detected.");
        const poster = msg.key.participant || msg.participant || "";
        const posterAlt = msg.key.participantAlt || msg.key.participantPn || "";
        learn(poster, posterAlt);
        log("[diag] Status key: " + JSON.stringify(msg.key));
        log("Status owner: " + jidNum(poster) + (posterAlt ? " (alt: " + jidNum(posterAlt) + ")" : "") + (msg.pushName ? " (name: " + msg.pushName + ")" : ""));

        stage = "matching target";
        const target = String(cfg.targetNumber || "").replace(/\D/g, "");
        const cands = [poster, posterAlt];
        const learned = lidToPn.get(jidNum(poster));
        if (learned) cands.push(learned + "@s.whatsapp.net");
        try {
          const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(poster);
          if (pn) cands.push(pn);
        } catch {}
                if (String(poster).includes("@lid") && cands.length > 2) log("Resolved owner phone: " + cands.slice(2).map(jidNum).join(", "));
        if (!target || !cands.join(" ").includes(target)) {
          log("Ignored: owner does not match target " + (target || "(not set)") +
            (String(poster).includes("@lid") && cands.length <= 2 ? ". Owner is an unresolved WhatsApp ID (@lid), so its phone number is unknown yet." : ""));
          continue;
        }
        const replyJid = cands.find((c) => String(c).endsWith("@s.whatsapp.net")) || poster;

        const ageMin = (Date.now() / 1000 - Number(msg.messageTimestamp || 0)) / 60;
        if (ageMin > cfg.maxAgeMin) {
          log("Skipped old status (" + Math.round(ageMin) + " min old)");
          continue;
        }

        stage = "downloading status media";
        const m = msg.message || {};
        const mediaType = ["imageMessage", "videoMessage", "audioMessage", "documentMessage"].find((k) => m[k]);
        if (mediaType) {
          log("Downloading status media...");
          log("Media type: " + mediaType + " (caption is read directly, file is not saved)");
        } else {
          log("No media attached (text status), nothing to download.");
        }

        stage = "extracting question";
        log("Extracting question...");
        const text = getText(msg.message).trim();
        if (!text) {
          log("No text or caption found in status (message types: " + Object.keys(m).join(", ") + "). Skipped.");
          continue;
        }
        log("Extracted text: " + text);

        stage = "AI generating response";
        log("AI generating response...");
        const t0 = Date.now();
        const res = await fetch(BASE + "/ask", { method: "POST", headers: H, body: JSON.stringify({ text }) });
        const data = await res.json().catch(() => null);
        for (const t of (data && data.trace) || []) log("  [worker] " + t);
        if (!res.ok) throw new Error("Worker /ask returned HTTP " + res.status + ": " + ((data && data.error) || "no details"));
        const reply = data && data.reply;
        log("AI finished in " + (Date.now() - t0) + " ms.");
        if (!reply) {
          log("Not a question, skipped.");
          continue;
        }
        log("Answer source: " + (data.via || "unknown"));
        if (geminiInfo && geminiInfo.configured && !String(data.via).startsWith("Gemini"))
          log("WARNING: Gemini is active but was NOT used for this answer. See the [worker] lines above for why.");
        log("Reply text: " + reply);

        if (!cfg.replyEnabled) {
          log("[TEST MODE] Reply not sent (Send replies is turned off).");
          continue;
        }

        stage = "sending WhatsApp reply";
        log("Sending WhatsApp reply...");
        await sock.sendMessage(replyJid, { text: reply }, { quoted: msg });
        log("Reply sent successfully.");
      } catch (e) {
        log("FAILED at stage '" + stage + "': " + errText(e));
      }
    }
  });
  log("Status listener registered.");
}

// ---- boot ----
if (!BASE || !BOT_SECRET) {
  console.log("WORKER_URL and BOT_SECRET GitHub secrets are missing.");
  process.exit(1);
}
await loadConfig();
log("Bot starting. Target: " + (cfg.targetNumber || "(not set)") + ", window: " + cfg.runMinutes + " min");
if (!geminiInfo) log("Gemini API: unknown (redeploy the latest worker.js to Cloudflare to see this).");
else if (geminiInfo.configured) log("Gemini API: active, key found in Cloudflare (model: " + geminiInfo.model + ").");
else log("Gemini API: NOT active. GEMINI_KEY is missing in Cloudflare, so answers will use the Llama fallback.");
setInterval(flush, 5000);
setInterval(loadConfig, 20000);
setTimeout(() => shutdown("Time window finished. Shutting down."), cfg.runMinutes * 60 * 1000);
start().catch((e) => shutdown("FAILED at stage 'starting WhatsApp': " + errText(e), 1));
