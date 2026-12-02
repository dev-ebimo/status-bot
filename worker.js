// One Cloudflare Worker that does everything:
//  - serves the dashboard at "/"
//  - /ask : AI brain (question detection, typo fix, answer)
//  - /api/* : dashboard + bot communication (state stored in KV)

const FAST_MODEL = "@cf/meta/llama-3.1-8b-instruct";
const SMART_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

const DEFAULT_CONFIG = {
  targetNumber: "",
  botPhone: "",
  runMinutes: 28,
  maxAgeMin: 45,
  replyEnabled: true, // false = log answers only, don't send (test mode)
};

const ts = () => new Date().toISOString().slice(11, 19) + " ";
const json = (o, s = 200) => Response.json(o, { status: s });

async function getConfig(env) {
  return { ...DEFAULT_CONFIG, ...((await env.KV.get("config", "json")) || {}) };
}
// Logs are stored as {t: time, l: line}. "Clear" records a cutoff time, and anything older than
// the cutoff is hidden, so a stale KV copy can never bring cleared logs back.
const norm = (x) => (typeof x === "string" ? { t: 0, l: x } : x);
async function getLogEntries(env) {
  const cutoff = Number(await env.KV.get("logsClearedAt")) || 0;
  const cur = ((await env.KV.get("logs", "json")) || []).map(norm);
  return cur.filter((e) => e.t >= cutoff);
}
async function getLogs(env) {
  return (await getLogEntries(env)).map((e) => e.l);
}
async function addLogs(env, lines) {
  const now = Date.now();
  const cur = await getLogEntries(env);
  const add = lines.map((l) => ({ t: now, l }));
  await env.KV.put("logs", JSON.stringify(cur.concat(add).slice(-300)));
}

// ---------- GitHub helpers ----------
function gh(env, path, method = "GET", body) {
  return fetch("https://api.github.com/repos/" + env.GH_REPO + path, {
    method,
    headers: {
      Authorization: "Bearer " + env.GH_TOKEN,
      Accept: "application/vnd.github+json",
      "User-Agent": "status-bot-dashboard",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function latestRun(env) {
  if (!env.GH_TOKEN || !env.GH_REPO) return null;
  try {
    const r = await gh(env, "/actions/workflows/bot.yml/runs?per_page=1");
    const d = await r.json();
    const run = d.workflow_runs && d.workflow_runs[0];
    return run ? { status: run.status, conclusion: run.conclusion, created_at: run.created_at } : { status: "none" };
  } catch {
    return null;
  }
}

// ---------- AI brain ----------
function parseJSON(out) {
  if (out && typeof out === "object") return out;
  const m = String(out || "").match(/\{[\s\S]*\}/);
  try { return m ? JSON.parse(m[0]) : null; } catch { return null; }
}
// Gemini with Google Search grounding: gives live, current-affairs answers.
async function geminiAnswer(env, q, trace, meta) {
  if (!env.GEMINI_KEY) {
    trace.push("Gemini skipped: GEMINI_KEY is not set in Cloudflare");
    return null;
  }
  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
  try {
    trace.push("Gemini API is active. Asking " + model + " (with Google Search)...");
    const t0 = Date.now();
    const r = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_KEY },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{
              text:
                "Today's date is " + new Date().toDateString() +
                ". Answer the question directly and briefly (1-3 sentences). Give ONLY the answer, no greetings, no restating the question, no citations or links. Use Google Search for current facts.",
            }],
          },
          contents: [{ role: "user", parts: [{ text: q }] }],
          tools: [{ google_search: {} }],
        }),
      }
    );
    const d = await r.json();
    if (!r.ok || d.error) {
      trace.push("Gemini FAILED: HTTP " + r.status + " " + ((d.error && d.error.message) || "no details"));
      return null;
    }
    const parts = (d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts) || [];
    const out = parts.map((p) => p.text || "").join("").trim();
    if (!out) {
      trace.push("Gemini returned an empty answer" + (d.promptFeedback ? " (blocked: " + JSON.stringify(d.promptFeedback) + ")" : ""));
      return null;
    }
    trace.push("Gemini answered in " + (Date.now() - t0) + " ms.");
    meta.via = "Gemini (" + model + ")";
    return out;
  } catch (e) {
    trace.push("Gemini FAILED: " + e.message);
    return null;
  }
}
async function answer(env, text, trace, meta) {
  if (!text || text.length < 3) {
    trace.push("Text too short (under 3 characters), skipped");
    return null;
  }
  trace.push("Checking if the status is a question (Llama 8B)...");
  const step1 = await env.AI.run(FAST_MODEL, {
    messages: [
      {
        role: "system",
        content:
          'You analyse a WhatsApp status text. Decide if it is asking a question (with or without a question mark, ignoring typos). Also rewrite it with spelling/typing errors fixed. Reply ONLY with JSON: {"is_question": true|false, "corrected": "..."}',
      },
      { role: "user", content: text },
    ],
    max_tokens: 150,
  });
  const a = parseJSON(step1.response);
  if (!a) {
    trace.push("Question check returned unreadable output: " + String(step1.response).slice(0, 100));
    return null;
  }
  trace.push("Question check: is_question=" + !!a.is_question);
  if (!a.is_question) return null;
  const q = a.corrected || text;
  trace.push("Corrected question: " + q);
  const g = await geminiAnswer(env, q, trace, meta);
  if (g) return g;
  trace.push("Falling back to Llama 70B...");
  const step2 = await env.AI.run(SMART_MODEL, {
    messages: [
      {
        role: "system",
        content:
          "Today's date is " + new Date().toDateString() + ". Answer the question directly and briefly (1-3 sentences). Give ONLY the answer, no greetings, no restating the question. If it needs very recent info you can't be sure of, say so briefly.",
      },
      { role: "user", content: q },
    ],
    max_tokens: 250,
  });
  const out = (step2.response || "").trim();
  trace.push(out ? "Llama 70B answered (fallback, NOT Gemini)." : "Llama 70B returned an empty answer");
  if (out) meta.via = "Llama 70B fallback";
  return out || null;
}

// ---------- Router ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (request.method === "GET" && p === "/")
      return new Response(HTML, { headers: { "content-type": "text/html;charset=utf-8" } });

    // ----- Bot-only endpoints -----
    if (p === "/ask" || p.startsWith("/api/bot/")) {
      if (request.headers.get("x-secret") !== env.BOT_SECRET) return json({ error: "unauthorized" }, 401);

      if (p === "/ask") {
        const { text } = await request.json();
        const trace = [];
        const meta = { via: "" };
        try {
          return json({ reply: await answer(env, text, trace, meta), trace, via: meta.via });
        } catch (e) {
          trace.push("Worker error: " + e.message);
          return json({ error: e.message, trace }, 500);
        }
      }
      if (p === "/api/bot/config")
        return json({
          config: await getConfig(env),
          stop: !!(await env.KV.get("stop")),
          gemini: { configured: !!env.GEMINI_KEY, model: env.GEMINI_MODEL || "gemini-2.5-flash" },
        });
      if (p === "/api/bot/log") {
        const { lines } = await request.json();
        await addLogs(env, (lines || []).slice(0, 100));
        return json({ ok: true });
      }
      return json({ error: "not found" }, 404);
    }

    // ----- Dashboard endpoints -----
    if (p.startsWith("/api/")) {
      if (request.headers.get("Authorization") !== "Bearer " + env.DASH_PASSWORD)
        return json({ error: "unauthorized" }, 401);

      if (p === "/api/state")
        return json({
          config: await getConfig(env),
          logs: await getLogs(env),
          run: await latestRun(env),
          stop: !!(await env.KV.get("stop")),
          githubLinked: !!(env.GH_TOKEN && env.GH_REPO),
        });

      if (p === "/api/config" && request.method === "POST") {
        const b = await request.json();
        const num = (v) => String(v || "").replace(/\D/g, "");
        const clamp = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Number(v) || d));
        const cfg = {
          targetNumber: num(b.targetNumber),
          botPhone: num(b.botPhone),
          runMinutes: clamp(b.runMinutes, 1, 30, 28),
          maxAgeMin: clamp(b.maxAgeMin, 1, 720, 45),
          replyEnabled: !!b.replyEnabled,
        };
        await env.KV.put("config", JSON.stringify(cfg));
        await addLogs(env, [ts() + "[dashboard] Settings saved"]);
        return json({ config: cfg });
      }

      if (p === "/api/start" && request.method === "POST") {
        if (!env.GH_TOKEN || !env.GH_REPO) return json({ error: "GH_TOKEN / GH_REPO not set in Cloudflare" }, 400);
        const run = await latestRun(env);
        if (run && (run.status === "in_progress" || run.status === "queued"))
          return json({ error: "Bot is already running or starting" }, 400);
        await env.KV.delete("stop");
        const r = await gh(env, "/actions/workflows/bot.yml/dispatches", "POST", { ref: env.GH_BRANCH || "main" });
        if (r.status !== 204) return json({ error: "GitHub refused: " + (await r.text()) }, 400);
        await addLogs(env, [ts() + "[dashboard] Start requested. Bot takes ~30-60s to boot..."]);
        return json({ ok: true });
      }

      if (p === "/api/stop" && request.method === "POST") {
        await env.KV.put("stop", "1", { expirationTtl: 3600 });
        await addLogs(env, [ts() + "[dashboard] Stop requested (bot stops within ~20s)"]);
        return json({ ok: true });
      }

      if (p === "/api/clear-logs" && request.method === "POST") {
        await env.KV.put("logsClearedAt", String(Date.now()));
        await env.KV.put("logs", "[]");
        return json({ ok: true });
      }

      if (p === "/api/reset-login" && request.method === "POST") {
        if (!env.GH_TOKEN || !env.GH_REPO) return json({ error: "GitHub not linked" }, 400);
        // A running bot saves its login back to the cache when it stops, which would undo the reset
        const cur = await latestRun(env);
        if (cur && (cur.status === "in_progress" || cur.status === "queued" || cur.status === "waiting" || cur.status === "requested")) {
          const why = "The bot is still running or starting, so it would save the login again. Click Stop, wait until the status says Stopped, then click Reset.";
          await addLogs(env, [ts() + "[dashboard] Reset refused. " + why]);
          return json({ error: why }, 400);
        }
        // Cache keys are "wa-auth-<run id>", so list every cache with that prefix and delete each by id
        const lr = await gh(env, "/actions/caches?key=wa-auth-&per_page=100");
        const ld = await lr.json().catch(() => ({}));
        if (!lr.ok) {
          const why = "GitHub refused to list caches: HTTP " + lr.status + " " + (ld.message || "") + " (token needs Actions: Read and write)";
          await addLogs(env, [ts() + "[dashboard] Reset FAILED. " + why]);
          return json({ error: why }, 400);
        }
        const caches = ld.actions_caches || [];
        let deleted = 0;
        for (const c of caches) {
          const dr = await gh(env, "/actions/caches/" + c.id, "DELETE");
          if (dr.status === 204) deleted++;
        }
        const note = !caches.length
          ? "No saved WhatsApp login found on GitHub (nothing to delete). Next start will show a pairing code."
          : "Deleted " + deleted + " of " + caches.length + " saved login(s)." + (deleted < caches.length ? " Some could not be deleted, check GH_TOKEN permissions." : " Next start will show a new pairing code.");
        await addLogs(env, [ts() + "[dashboard] " + note]);
        return json({ ok: deleted === caches.length, note });
      }
    }
    return json({ error: "not found" }, 404);
  },
};

// ---------- Dashboard page ----------
const HTML = String.raw`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Status Bot</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--tx:#111;--mut:#667;--bd:#dde;--ac:#128c7e}
@media(prefers-color-scheme:dark){:root{--bg:#111418;--card:#1b1f26;--tx:#eee;--mut:#9aa;--bd:#2c323b}}
*{box-sizing:border-box}body{margin:0;font:15px system-ui,sans-serif;background:var(--bg);color:var(--tx);padding:14px;max-width:760px;margin:auto}
.card{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:14px;margin-bottom:14px}
h1{font-size:18px;margin:4px 0 12px}h2{font-size:14px;margin:0 0 10px;color:var(--mut);text-transform:uppercase;letter-spacing:.05em}
button{font:inherit;padding:9px 14px;border-radius:8px;border:1px solid var(--bd);background:var(--card);color:var(--tx);cursor:pointer}
button.p{background:var(--ac);color:#fff;border-color:var(--ac)}button.d{color:#c0392b}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
label{display:block;font-size:13px;color:var(--mut);margin:10px 0 4px}
input[type=text],input[type=number]{width:100%;padding:9px;border-radius:8px;border:1px solid var(--bd);background:var(--bg);color:var(--tx);font:inherit}
#logs{background:#0d1117;color:#c9d1d9;padding:10px;border-radius:8px;height:340px;overflow:auto;font:12px ui-monospace,monospace;white-space:pre-wrap;word-break:break-word;margin:0}
.badge{padding:3px 10px;border-radius:99px;font-size:13px;background:#888;color:#fff}.on{background:#1e9e5a}.wait{background:#d98e04}
.mut{color:var(--mut);font-size:13px}
</style></head><body>
<h1>WhatsApp Status Bot</h1>

<div class="card">
  <div class="row"><span>Status:</span><span id="badge" class="badge">...</span><span id="runinfo" class="mut"></span></div>
  <div class="row" style="margin-top:12px">
    <button class="p" id="start">Start bot</button>
    <button id="stop">Stop bot</button>
    <button class="d" id="reset">Reset WhatsApp login</button>
  </div>
  <div id="msg" class="mut" style="margin-top:8px"></div>
</div>

<div class="card">
  <h2>Settings</h2>
  <label>Target contact number (country code, digits only)</label>
  <input type="text" id="targetNumber" inputmode="numeric" placeholder="2348012345678">
  <label>Bot's own WhatsApp number (only used for first-time pairing)</label>
  <input type="text" id="botPhone" inputmode="numeric" placeholder="2349011111111">
  <div class="row">
    <div style="flex:1"><label>Run for (minutes, max 30)</label><input type="number" id="runMinutes" min="1" max="30"></div>
    <div style="flex:1"><label>Ignore statuses older than (min)</label><input type="number" id="maxAgeMin" min="1"></div>
  </div>
  <label><input type="checkbox" id="replyEnabled"> Send replies (untick = test mode: answers only appear in logs)</label>
  <div class="row" style="margin-top:12px"><button class="p" id="save">Save settings</button>
  <span class="mut">Changes apply to the next start; target number and test mode apply live.</span></div>
</div>

<div class="card">
  <div class="row" style="justify-content:space-between"><h2>Live logs (UTC)</h2><button id="clear">Clear</button></div>
  <pre id="logs"></pre>
</div>

<script>
var pw = localStorage.getItem("pw") || "";
var formLoaded = false;
function $(id){return document.getElementById(id)}
function say(t){$("msg").textContent=t}
async function api(path, method, body){
  var r = await fetch(path,{method:method||"GET",headers:{"Authorization":"Bearer "+pw,"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});
  if(r.status===401){
    var p = prompt("Dashboard password");
    if(p){pw=p;localStorage.setItem("pw",p);location.reload()}
    throw new Error("unauthorized");
  }
  return r.json();
}
function fillForm(c){
  $("targetNumber").value=c.targetNumber;$("botPhone").value=c.botPhone;
  $("runMinutes").value=c.runMinutes;$("maxAgeMin").value=c.maxAgeMin;$("replyEnabled").checked=c.replyEnabled;
}
async function refresh(){
  try{
    var s = await api("/api/state");
    if(!formLoaded){fillForm(s.config);formLoaded=true}
    var b=$("badge"), st=s.run?s.run.status:null;
    if(!s.githubLinked){b.textContent="GitHub not linked";b.className="badge"}
    else if(st==="in_progress"){b.textContent="Running";b.className="badge on"}
    else if(st==="queued"||st==="waiting"||st==="requested"){b.textContent="Starting";b.className="badge wait"}
    else{b.textContent="Stopped";b.className="badge"}
    $("runinfo").textContent = s.stop ? "stop requested" : "";
    var box=$("logs"), near = box.scrollHeight-box.scrollTop-box.clientHeight<60;
    box.textContent = s.logs.join("\n") || "No logs yet.";
    if(near) box.scrollTop=box.scrollHeight;
  }catch(e){}
}
async function act(path,okmsg,confirmMsg){
  if(confirmMsg && !confirm(confirmMsg)) return;
  var r = await api(path,"POST");
  say(r.error ? "Error: "+r.error : (r.note||okmsg)); refresh();
}
$("start").onclick=function(){act("/api/start","Start requested.")};
$("stop").onclick=function(){act("/api/stop","Stop requested.")};
$("reset").onclick=function(){act("/api/reset-login","Login deleted. Start the bot to get a new pairing code.","Delete the saved WhatsApp login? You will need to pair again.")};
$("clear").onclick=function(){act("/api/clear-logs","Logs cleared.")};
$("save").onclick=async function(){
  var r = await api("/api/config","POST",{
    targetNumber:$("targetNumber").value,botPhone:$("botPhone").value,
    runMinutes:$("runMinutes").value,maxAgeMin:$("maxAgeMin").value,replyEnabled:$("replyEnabled").checked});
  fillForm(r.config); say("Settings saved."); refresh();
};
refresh(); setInterval(refresh,4000);
</script></body></html>`;
