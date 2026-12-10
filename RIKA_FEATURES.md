# Rika — Coded Features & Test Tracker

> **Instructions for AI Assistants (Read Before Editing):**
> 1. **Coded features only:** Add a feature to this file **only after** it has been implemented in code. Never list planned, uncoded, or future ideas here (those belong in `future_scope.md`).
> 2. **Append in place:** When adding new features to Rika, append them under the matching tier/section (or add a new tier section) without removing existing test statuses (`✅` / `❌` / `⬜`) that the user already marked.
> 3. **Keep it testable:** Every entry must include the exact tool/file name and a short example prompt or action the user can test.

**Status Legend:** `⬜` Not tested yet · `✅` Works · `❌` Not working / needs fix

---

## Quick Start & Controls

- **Launch:** `npm run desktop` (run `npm run build` first after any `src/` edit)
- **Wake word (`STANDBY`):** Say **"Rika..."** or **"Hey Rika..."**
- **Follow-up window:** Stays in `LISTENING` for **11s** after an answer
- **Shortcuts:** `Ctrl+Alt+R` (Rika Terminal) · `Ctrl+Alt+J` (Rika Reactor)

---

## Tier 1.1 — Rebrand, Identity & Desktop Shell

- `⬜` **Rika Persona & Wake Word** (`src/lib/voice.ts`, `src/App.tsx`, `bridge/server.mjs`) — Say *"Hey Rika"* from `STANDBY` to wake her.
- `⬜` **Rika Terminal Window** (`desktop/terminal.html`, `desktop/main.mjs`) — Type a message in Rika Terminal, toggle `PIN`, click `STOP`, or press `Ctrl+Alt+R`.
- `⬜` **Rika Reactor HUD & Tray** (`desktop/main.mjs`, `src/ui/Boot.tsx`, `src/ui/Hud.tsx`) — Toggle 3D HUD via `Ctrl+Alt+J` or tray menu (**Start at login**, **Restart the brain**, **Quit**).
- `⬜` **Staged Voice Fillers & TTS** (`src/lib/fillers.ts`, `src/lib/tts.ts`) — Ask a multi-step question and confirm she speaks naturally without awkward silence.
- `⬜` **Voice / VAD / STT Fixes** (`src/lib/vad.ts`, `src/lib/voice.ts`, `bridge/llm.mjs`) — Confirm she ignores background hum/her own speaker playback, doesn't talk to herself, and transcribes `"Rika"` reliably.

---

## Tier 1.2 — Core Windows System Controls (`bridge/system.mjs`)

- `⬜` **Volume & Mute** (`system_volume`) — *"Rika, set volume to 35"*, *"Mute audio"*, *"Turn volume up"*
- `⬜` **Audio Output Switching** (`system_audio_device`) — *"List my audio devices"*, *"Switch audio to headphones"*
- `⬜` **Display, Brightness, Night Light & Dark Mode** (`system_display`) — *"Set brightness to 60%"*, *"Turn on Night Light"*, *"Switch to Dark Mode"*
- `⬜` **Connectivity & Do Not Disturb** (`system_connectivity`) — *"Turn on Do Not Disturb"*, *"Toggle Bluetooth"*, *"Turn Wi-Fi off"*
- `⬜` **Paired Bluetooth Devices** (`system_bluetooth_device`) — *"List my paired Bluetooth devices"*, *"Connect my earbuds"*
- `⬜` **Universal Media Keys** (`system_media`) — *"Pause music"*, *"Next track"*, *"Previous song"*
- `⬜` **System Telemetry** (`system_telemetry`) — *"What's eating my RAM?"*, *"Check CPU and battery"*, *"How much disk space is left?"*
- `⬜` **Session Lock & Cancel Timer** (`system_session`) — *"Lock my PC"*, *"Cancel the shutdown timer"*
- `⬜` **Power Actions (confirmed)** (`system_power`) — *"Shut down in 30 minutes"*, *"Put my laptop to sleep"*
- `⬜` **Kill Hung Process (confirmed)** (`system_kill_process`) — *"Close Notepad"*

---

## Tier 1.3 — Everyday Friction Killers (`bridge/friction.mjs`)

### Clipboard Copilot
- `⬜` **Read Clipboard** (`clipboard_read`) — *"Rika, summarize what I just copied."*
- `⬜` **Write & Paste Back** (`clipboard_write`) — *"Fix the grammar in my clipboard and paste it back."*
- `⬜` **Clipboard History Search** (`clipboard_history`) — *"What did I copy earlier about thermodynamics?"*
- `⬜` **Save Snippet to Notes** (`clipboard_save_note`) — *"Save this snippet to notes as Physics Formula."* (writes to `~/Documents/Rika Notes/`)

### Smart File Hygiene
- `⬜` **Find Files** (`files_find`) — *"Rika, find that PDF about thermodynamics from last month."*
- `⬜` **Organize Downloads** (`files_organize_downloads`) — *"Preview organizing my Downloads folder."* → confirm to move into category subfolders.
- `⬜` **Vision-Rename Screenshots** (`files_rename_screenshots`) — *"Rename my screenshots based on what's inside them."* → preview first, then confirm.

### Chrome Profile Switcher
- `⬜` **List & Switch Chrome Profiles** (`chrome_profiles`) — *"List my Chrome profiles"* / *"Open YouTube in my personal Chrome profile"* (asks when names collide).

### Custom Routines ("Macros by Voice")
- `⬜` **List Routines** (`routine_list`) — *"Rika, what routines do I have?"*
- `⬜` **Run Preset Routines** (`routine_run`) — *"Start study mode"*, *"Turn on gaming mode"*, *"Activate chill mode"*
- `⬜` **Create / Update Routine** (`routine_save`) — *"Create a routine called coding mode that turns on Do Not Disturb, sets brightness to 70, and opens VS Code."*
- `⬜` **Delete Routine (confirmed)** (`routine_delete`) — *"Delete my coding mode routine."*

---

## Existing Core Capabilities (`bridge/apps.mjs`, `bridge/chrome.mjs`, `bridge/screen.mjs`, `bridge/consent.mjs`)

- `⬜` **Launch Installed Apps** (`open_app`) — *"Rika, open Spotify"* / *"Open VS Code"*
- `⬜` **Conversational Confirmation Gate** (`confirm_action` / `bridge/consent.mjs`) — Approve or amend a held action naturally (*"Yes, go ahead"* / *"No, not that one"*).
- `⬜` **Screen & Camera Vision** (`bridge/screen.mjs`, `bridge/vision.mjs`) — *"What's on my screen?"*
- `⬜` **Browser & Web Fetching** (`bridge/chrome.mjs`, `bridge/net.mjs`) — *"Open YouTube"* / *"Look up..."*

---

## Tier 2.1 — Email (`bridge/email.mjs`)

> **Setup:** Add `JARVIS_EMAIL_USER` & `JARVIS_EMAIL_PASS` (App Password) to `.env.local`, or configure multiple accounts in `~/.jarvis/email-accounts.json`.

- `⬜` **List Configured Accounts** (`email_accounts`) — *"Rika, what email accounts do I have connected?"*
- `⬜` **Check Unread Mail** (`email_unread`) — *"Rika, tell me my unread emails."*
- `⬜` **Find & Search Mail** (`email_search`) — *"Find emails from Professor Sharma"* / *"Find emails with attachments from the last week"*
- `⬜` **Read Full Email** (`email_read`) — *"Read the full email from Amazon"*
- `⬜` **Summarize Inbox Digest** (`email_summarize_inbox`) — *"Rika, summarize all my recent emails and highlight anything urgent."*
- `⬜` **Save Email Draft** (`email_draft`) — *"Draft a reply to that email and save it."* (saves to `~/.jarvis/email-drafts/`)
- `⬜` **Send Email / Reply (confirmed)** (`email_send`) — *"Send a reply saying I'll be there at 5."* → asks for spoken confirmation first.
- `⬜` **Manage Mail Flags & Folders** (`email_manage`) — *"Mark that email as read"* / *"Archive this email"* / *"Move it to trash"* (archive & trash require confirmation).
