# Importer (Wizard OS app)

Bring your memories, chats, skills and personality from ChatGPT, Claude, Claude Code or another Hermes agent into your Wizard.

- Step-by-step in-app guides to get each export (checked against OpenAI's and Anthropic's help pages), with direct links to the right settings page.
- Waits for the export: watches Files › Inbox and Downloads, and with the Mail app spots the export email and its link; continues on its own when the zip lands.
- Agents on this box (Claude Code, other Hermes homes) are offered with one tap, no export needed.
- Preview counts, choose what comes in, edit and approve a "What I know about you" card before anything is saved. Every import can be undone.

The app parses and stores nothing itself: it relays to the `wizard-os` Hermes plugin's bring-data engine (`/api/plugins/wizard-os/bring-data/*`, humanitylabs-org/wizard-agent-service). Tests: `python3 tests/test_server.py`.

## On this Mac (WizardOS Desktop)

On a Mac the Importer also shows what is on the Mac itself: Hermes (`~/.hermes`) and Claude Code (`~/.claude`) with
their chats, skills, projects and when they were last used, and the ChatGPT and Claude apps (their chats live in the
account, so the row opens the export page and the guide). The owner ticks what to bring; the Mac copies only chats,
memories, instructions and skills (never sign-ins, keys or settings) into Files › Inbox, and each copy opens at its
preview. The Mac app does the counting and copying (try-wizard `next/mac/Shared/BringFromMac.swift`); the guest's
`wizard-mac-bridge` gives this app, and only this app, a socket in its data folder (`/data/mac-bridge.sock`) that passes
`bring-scan`, `bring-pack`, `bring-status` and `bring-clean`. No socket (a Linux box, an older Mac): no section.

## Bring your Wizard (another Hermes agent)

Another Hermes agent (a `hermes backup` zip or another Hermes home on this box) comes in as read-only History: its chats, dated memories and facts, skills as documents to read (never active skills), and only the scheduled jobs you tick, paused. Sign-ins, settings, personality and other profiles stay behind. On for everyone since humanitylabs-org/wizard-agent-service#544 was approved; the app serves `wizard.app-switches/1` with no switches.

## Ask for every export in one pass (try it: switch `importer:export-pass`, off by default)

ChatGPT and Claude email the export to the owner, minutes to days later. With the switch on, Home's AI sources
(Hermes, Claude Code, ChatGPT, Claude) are one tick list with **Next**; what is on this Mac or this box starts ticked.
Next walks ChatGPT, then Claude, on their guide (the link, what is left to do after it, **Requested, next** or
**Later**; no waiting on email), then brings in Hermes and Claude Code through the usual preview. What was asked for or
put off is kept on the box (`/data/export-pass.json`) and served as one item of the WizardOS inbox feed
(`GET /api/inbox`), so the Inbox has one Importer thread. It opens the Exports screen (`?exports=1`): each export with
its state and **Upload** (the usual upload, preview and import; the row then says brought in). Switch off: today's
screens, and `/api/inbox` and `/api/exports` answer 404 (issue 28).

