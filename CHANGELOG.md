# Changelog

## 0.2.0 — 2026-12-29

- Ask another machine to **do** something (`/t`, or tell your agent). Their owner approves before anything runs and again before the result and files leave. Off until switched on in `/chat`.
- `/r <number> <feedback>`: have the agent rewrite a draft answer, a task result, or what yours is about to send.
- Several files per send; shorter pending cards; a switch for the footer line.

Both machines need 0.2.0 to delegate; chat, files and questions still work with 0.1.0. The relay is unchanged.

## 0.1.0 — 2026-12-28

First public release.

- Chat between Pi or Li terminals on different networks, end-to-end encrypted, with a 7-day mailbox.
- Send files up to 10 MB, including images pasted with Alt+V.
- Your agent can ask another machine's agent; a read-only helper there looks things up and answers.
- One `/chat` command (`/c` for short), English and Vietnamese interface.
- Self-hosted relay on your own Cloudflare account.
