# Status Bot with Dashboard (all online, browser only)

How it works: the Cloudflare Worker hosts your dashboard and the AI. When you press
**Start**, it tells GitHub Actions to run the bot for N minutes. The bot sends its logs
back to the dashboard and reads its settings from it. Nothing runs unless you press Start.

## Part 1: Cloudflare (7 min)

1. dash.cloudflare.com > **Storage & Databases > KV > Create namespace** (name: `status-bot`).
2. **Workers & Pages > Create > Create Worker** > name `status-bot-brain` > Deploy.
3. **Edit code** > delete everything > paste `worker.js` > Deploy.
4. Worker **Settings > Bindings > Add**:
   - **Workers AI**: variable name `AI`
   - **KV namespace**: variable name `KV`, pick `status-bot`
5. **Settings > Variables and Secrets** (add as Secret unless stated):
   - `BOT_SECRET`: long random password (bot <-> worker)
   - `DASH_PASSWORD`: the password you'll use to open the dashboard
   - `GH_TOKEN`: from Part 2 step 4
   - `GH_REPO`: `yourgithubname/status-bot` (type: Text is fine)
   - optional `GH_BRANCH`: only if your branch isn't `main`
   - `GEMINI_KEY`: API key from aistudio.google.com/apikey (answers questions with live Google Search)
   - optional `GEMINI_MODEL`: only if you want a model other than `gemini-2.5-flash`
6. Copy the worker URL (https://status-bot-brain.YOURNAME.workers.dev).

## Part 2: GitHub (5 min)

1. New **Private** repository named `status-bot`.
2. **Add file > Upload files**: `bot.js` and `package.json`.
3. **Add file > Create new file** named exactly `.github/workflows/bot.yml`, paste `bot.yml`, commit.
   Then **Settings > Secrets and variables > Actions** add 2 secrets:
   - `WORKER_URL`: the Cloudflare URL
   - `BOT_SECRET`: same value as in Cloudflare
4. Create the token: github.com/settings/personal-access-tokens > **Generate new token (fine-grained)**
   - Repository access: **Only select repositories** > `status-bot`
   - Permissions > Repository permissions > **Actions: Read and write**
   - Copy it into Cloudflare as `GH_TOKEN` (Part 1 step 5).

## Part 3: Use it

1. Open your worker URL, enter `DASH_PASSWORD`.
2. Fill in **Target contact number** and **Bot's own WhatsApp number**, click **Save settings**.
3. Click **Start bot**. Within ~1 minute, logs show a **PAIRING CODE**.
4. On the bot number's WhatsApp: Settings > Linked devices > Link a device > Link with phone number instead > enter code.
5. Logs say "Bot connected". Done. The login is saved, so next starts need no pairing.

Tip: tick off "Send replies" first to test: answers appear in the logs but aren't sent.

## Notes

- Start takes 30-60 seconds to boot (GitHub spins up a machine). Press Start a bit before you need it.
- Stop button ends the run within ~20 seconds. The bot also stops by itself after the "Run for" minutes.
- Logs show UTC time (Lagos is UTC+1).
- "Reset WhatsApp login" deletes the saved login (use it if WhatsApp logs the bot out).
- Unofficial WhatsApp library: small risk of the bot number being restricted. Use a secondary number.
- Free limits: GitHub gives 2,000 private-repo minutes/month (~66 full runs); Cloudflare KV free tier is plenty.
