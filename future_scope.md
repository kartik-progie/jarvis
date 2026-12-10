# Future Scope Blueprint: Full-Control Personal AI Assistant

> [!NOTE]
> This blueprint is tailored to your exact stack (**Electron tray app + React/Three.js HUD + Node bridge + Claude Agent SDK + MCP + MediaPipe + ElevenLabs/Kokoro**) on **Windows**. It skips what you already have (wake word, voice loop, screen vision, app launching, Playwright browser, conversational consent gate) and maps out **everything else that is possible**, grouped by complexity so you can pick one item at a time.

---

## Tier 1 — Quick Wins (Hours to a Weekend)
*Low complexity. Mostly prompt wiring, PowerShell one-liners, or small config changes.*

### 1. Rebrand & Custom Identity
* **Custom Name & Wake Word:** Rename the assistant everywhere (wake regex in `src/lib/voice.ts`, barge-in stripper in `src/App.tsx`, HUD title/copy, tray icon, and custom Porcupine `.ppn` wake-word file trained on your chosen name).
* **Custom Voice & Persona Modes:** Clone or pick a signature voice (ElevenLabs / Kokoro) and add switchable modes — e.g. *"Focus mode"* (ultra-brief, zero banter), *"Normal mode"* (witty/sarcastic), *"Study mode"* (patient explainer).
* **Auto-Start & Crash Resilience:** Enable **Start at login** + auto-restart the bridge silently if it crashes so the assistant never quietly dies in the background.

### 2. Core Windows System Controls
* **Hardware & Audio:** Set exact volume, mute/unmute, switch audio output devices (headphones ↔ speakers), adjust screen brightness, toggle Night Light / Dark Mode.
* **Connectivity & Focus:** Toggle Wi-Fi, Bluetooth (connect/disconnect specific earbuds), Airplane Mode, and Windows Focus Assist / Do Not Disturb.
* **Power & Session:** Lock PC, sleep, hibernate, restart, shut down (with spoken confirmation), or *"Shut down in 30 minutes"* timer.
* **System Telemetry:** Instant voice readout of CPU/GPU temps, RAM hogs, battery percentage + time left, disk space, and *"What's eating my RAM/network right now?"* (optionally kill hung processes).
* **Universal Media Keys:** Play, pause, next, previous, volume-duck — works on Spotify, YouTube, VLC, or anything playing without needing any API.

### 3. Everyday Friction Killers
* **Clipboard Copilot:** *"Summarize what I just copied"*, *"Fix the grammar in my clipboard and paste it back"*, *"Save this snippet to notes"*, or searchable clipboard history.
* **Smart File Hygiene:** *"Clean up my Downloads folder into categories"*, *"Find that PDF about thermodynamics from last month"*, *"Rename these 40 screenshots by what's inside them"*.
* **Chrome Profile Switcher:** Read Chrome's `Local State` at runtime so *"Open YouTube in my personal profile"* or *"Open college mail in my IIT profile"* launches the right profile immediately.
* **Custom Routines ("Macros by Voice"):** Single phrases that chain actions — e.g. *"Study mode"* (close distracting tabs, enable Do Not Disturb, open VS Code + PDFs, start lo-fi music, dim screen) or *"Gaming mode"* (close heavy background apps, switch audio to headset, launch game).

---

## Tier 2 — Connected Life & MCP Integrations (A Few Days Each)
*Medium-low complexity. Plugging in existing MCP servers or OAuth APIs so the assistant can read/act across your accounts.*

| Domain | What It Unlocks | How It's Built |
|---|---|---|
| **Email (Gmail / Outlook)** | Read unread important mail, search attachments, draft & send replies (gated by confirmation), unsubscribe/archive junk. | Official Gmail/Outlook MCP or logged-in Brave profile. |
| **Calendar & Tasks** | *"What's my day look like?"*, *"Block 2 hours tomorrow for assignment"*, conflict checks, smart reminders. | Google Calendar / Outlook / Todoist / Notion MCP. |
| **Spotify / Music** | *"Play something chill"*, *"Queue this song"*, *"Add this track to my gym playlist"*, control playback on PC or phone. | Community `spotify-mcp` (Spotify Web API). |
| **WhatsApp & Messaging** | Read unread chats, summarize chaotic group chats, draft & send replies hands-free (*"Tell Mom I'll call in 10"*). | `whatsapp-mcp` (local Go bridge + SQLite cache). |
| **Notes & Second Brain** | Query and update an Obsidian vault / Notion / local Markdown folder — *"Add this idea to my project notes"*, *"What did I write about X?"* | Local Filesystem / Obsidian / Notion MCP. |
| **College / Dev Workflow** | Git status/PR summaries, run tests, inspect logs, explain errors on screen, scaffold repos, convert/merge/summarize lecture PDFs & slides. | Already half-there via Claude Code + PDF/OCR tools. |

---

## Tier 3 — Deep OS Control, Window Management & Remote Access (1–2 Weeks)
*Medium complexity. Giving it real hands on Windows and letting you reach it from anywhere.*

### 1. Window & Workspace Management
* **Win32 Window Control:** *"Put VS Code on the left and Chrome on the right"*, *"Minimize everything except this"*, *"Move this window to Desktop 2"*, *"Switch to my work virtual desktop"*.
* **Active App Awareness:** Always know which window/app is currently focused so *"Close this"*, *"Mute this tab"*, or *"What does this error mean?"* works without you naming the app.

### 2. Control Your PC From Your Phone (Anywhere in the World)
* **Telegram / WhatsApp / Discord Bot Bridge:** Connect your Node bridge to a private Telegram bot (locked to your user ID only).
* **What you can do away from home:**
  * Text or send a voice note from your phone: *"Grab my resume PDF from Documents and send it to me here."*
  * *"Check if my render / download / training script finished."*
  * *"Lock my laptop"* or *"Put my PC to sleep."*
  * *"Run a quick search on my local notes for X."*
* **Zero-Config Networking:** Use **Tailscale** so your phone and PC talk over a private encrypted mesh without exposing ports to the public internet.

### 3. Android / Phone Control From Your PC
* **ADB / KDE Connect / Phone Link Bridge:** From your laptop voice, *"Find my phone (ring it)"*, *"Read my latest phone notifications"*, *"Send an SMS"*, *"Share this link/file to my phone"*, or check phone battery.

### 4. Persistent Long-Term Memory (Beyond One Chat)
* **Structured Personal Memory (SQLite + Embeddings):** Remember your preferences, people in your life, ongoing projects, deadlines, and habits across weeks/months.
* **Example:** *"Book my usual train"* or *"Remind me what I was working on before I went on break."*

---

## Tier 4 — Proactive Brain, Vision & Full GUI "Computer Use" (2–4 Weeks)
*High complexity. Moving from "waits for your command" to "sees, anticipates, and operates ANY software like a human."*

### 1. Full GUI "Computer Use" (Operate Any App Without an API)
* **Windows UI Automation (UIA) + Vision-Language Grounding:** Combine screenshot vision with Windows Accessibility Tree + mouse/keyboard injection (`click`, `type`, `scroll`, `drag`).
* **Why it's huge:** Lets the assistant use *any* legacy Windows app, college portal, desktop software, or un-APIfied website — filling forms, clicking through multi-step UIs, exporting files, or automating repetitive tasks.
* **Best practice:** Use fast APIs/PowerShell/MCP whenever available, and fall back to GUI Computer Use only when no API exists.

### 2. Proactive Background Daemon (True "JARVIS" Feel)
Instead of only reacting when you say its name, run lightweight background watchers + cron triggers:
* **Morning / Login Briefing:** When you unlock your PC in the morning, a 15-second spoken brief: weather, top calendar events, urgent emails, pending deadlines.
* **Event-Driven Alerts:** *"Battery is at 15%"*, *"Your meeting starts in 5 minutes — want me to open the link?"*, *"CPU has been pinned at 98% for 10 minutes."*
* **Contextual Nudges:** Uses long-term memory to surface relevant reminders at the right moment (not dumb rigid timers).
* **Overnight Autonomous Runs:** *"While I sleep, research these 5 topics, organize the papers into a folder, and have a summary ready by 8 AM."*

### 3. Always-On Multimodal Vision & Presence
* **Live Screen Copilot:** *"Watch my screen while I debug / study / design — tell me if I miss something."*
* **Webcam & Physical World:** Hold up a handwritten math problem, circuit, book page, or product to the webcam and ask *"Explain this"* or *"Check my steps."*
* **Presence & Biometrics:**
  * Face recognition / speaker verification so **only your voice/face** can unlock sensitive actions.
  * Auto-lock PC when you walk away; greet you softly when you sit back down; optional posture/eye-strain break nudges.
* **Gesture Shortcuts (Building on Your Existing MediaPipe Hands):** Quick silent hand gestures when you don't want to talk — pinch to mute/pause, swipe to switch virtual desktops, open palm to stop it speaking.

### 4. Local Semantic Search ("Everything on My PC")
* **On-Device RAG Index:** Locally index your `Documents`, `Desktop`, `OneDrive`, PDFs, code repos, and notes with local embeddings.
* **What it unlocks:** *"Find that assignment where I plotted heat transfer"* or *"Compare my notes from Lecture 4 and Lecture 9"* — answered in seconds without uploading your whole hard drive to the cloud.

---

## Tier 5 — The Iron Man Endgame (Ongoing / Hardware & Architecture)
*Very high complexity. Turning your whole physical environment and multi-device life into one system.*

### 1. Smart Home & Physical Room Control
* **Home Assistant / Google Home / MQTT MCP:** Control smart bulbs, LED strips, smart plugs, AC/fan/thermostat, door sensors, and TVs.
* **Context-Aware Scenes:** *"I'm done for the night"* → dims room lights, turns off desk monitor/plug, locks PC, sets morning alarm, switches phone to Do Not Disturb.
* **Wake-on-LAN:** Turn your PC on remotely via a Raspberry Pi / phone trigger.

### 2. Hybrid Local + Cloud Brain (Offline & Private Mode)
* **Local LLM Fallback (Ollama + Qwen/Llama) + Local Whisper STT + Kokoro TTS:**
  * If Wi-Fi drops, your assistant still works offline for OS control, files, timers, and quick Q&A.
  * **Privacy Router:** Automatically routes sensitive files (bank statements, passwords, private journals) to the local model so they never leave your laptop, while sending complex reasoning to Claude.

### 3. Self-Extending "Write Its Own Tools" Loop
* **Dynamic Tool Creation:** When you ask for something it doesn't have a tool for yet (e.g., *"Track the price of this item daily"*), it writes a small script/MCP tool, tests it in a sandbox, asks your approval, and permanently adds it to its own skill library.

### 4. Multi-Agent Delegation
* **Main Voice Brain + Background Workers:** Your voice assistant stays instant and conversational while spawning background sub-agents to do heavy 5-minute tasks (deep web research, refactoring a codebase, batch-editing files) and announces when done.

### 5. Spatial / Always-Visible HUD Overlay
* **Transparent Click-Through Overlay Mode:** Instead of a full window, project minimal glowing HUD cards (notifications, live telemetry, timer, active task progress) floating unobtrusively on your desktop corner or second monitor.

---

## Safety Architecture: Required Before Giving Full Device Control

> [!CAUTION]
> Because `Bash` / PowerShell on Windows can reach everything your user account can reach, giving an AI "almost all control" **requires layered guardrails** — not just prompt instructions.

1. **4-Tier Permission Matrix:**
   * **Tier A — Auto-run (silent):** Read-only queries, volume/brightness, media keys, opening apps, window tiling.
   * **Tier B — Spoken Confirmation (already built!):** Sending emails/WhatsApp, editing/moving files outside workspace, closing apps, running shell commands.
   * **Tier C — Explicit Verification (Voice + PIN / Face / Click):** Deleting files permanently, changing system settings/registry, financial/checkout pages, installing software.
   * **Tier D — Hard Blocked (Never Allowed):** Formatting drives, reading password managers / SSH keys / `.env` credentials, disabling Windows Defender/firewall, modifying its own policy file.
2. **Global Hardware Kill Switch:** A dedicated hotkey (e.g. `Ctrl+Alt+Shift+K`) that immediately aborts any running shell/GUI action and mutes the agent.
3. **Immutable Action Audit Log:** Every tool call, command, and file touched logged locally with timestamp so you can always see (and undo) what it did.
4. **Prompt-Injection Firewall:** Untrusted text from web pages, emails, or PDFs can *never* trigger Tier B/C actions directly without fresh spoken consent from you (you already started this in `bridge/consent.mjs` — keep it strict!).
5. **Voice / Speaker Biometrics:** Ensure a YouTube video or someone else in the room saying *"Hey [Name], delete my files"* cannot trigger anything.

---

## Reality Check: What Actually Sticks vs. What Dies Out

From real builders on Reddit / Hacker News who built personal JARVIS systems:
* **What people stop using after 2 weeks:** Vague "life coach" features, manual expense/calorie logging, overly chatty briefings with no trigger.
* **What people use every single day:**
  1. **Zero-friction OS & media control** (volume, apps, windows, routines, timers).
  2. **Phone-to-PC remote bridge** (grabbing files / running tasks while away).
  3. **Instant screen/clipboard copilot** (*"Explain this"*, *"Fix what I copied"*).
  4. **Real communication & calendar triage** (WhatsApp/mail summaries + quick calendar blocks).
  5. **Triggered daily routines** (*"Morning brief"*, *"Study mode"*, *"Goodnight"*).

---

## Suggested Build Order (One Step at a Time)

| Phase | Focus | Effort |
|---|---|---|
| **Phase 1** | Rebrand (new name + wake word + persona) + Core Windows controls (volume, brightness, media, power, routines) | 1–2 days |
| **Phase 2** | Safety upgrades (4-tier permissions, audit log, kill-switch hotkey) + Chrome profiles + Clipboard & File hygiene | 2–3 days |
| **Phase 3** | Connect your daily life via MCP (Calendar, Mail, Spotify, WhatsApp, Notes) | 1 week |
| **Phase 4** | Telegram/Tailscale remote phone bridge + Persistent long-term memory + Proactive morning/meeting briefs | 1–2 weeks |
| **Phase 5** | Local PC semantic search + GUI Computer Use (for non-API apps) + Offline local LLM fallback | 2–3 weeks |
| **Phase 6** | Smart home (Home Assistant) + Voice/face biometrics + Transparent desktop HUD overlay | Ongoing |
