# Manage a waifu

Create, configure, connect, inspect and maintain a waifu's personality, model, Discord profile, life, notes, and wakeups.

1. Use list_waifus and get_waifu to resolve the exact ID and inspect current config. Use get_setting_help('waifu') to look up available keys, types and limits; update_waifu changes only requested fields.
2. Select model identifiers from list_models. For Discord connection use link_waifu_bot, then request_secret for the token, then runtime_reload. Never request credentials in ordinary chat.
3. Use get_life, list_files, read_file and list_wakeups to inspect her life without accessing private conversations. Use Glossary to find additional lifecycle and profile operations. A compact request preserves a summary; resetting life drops short-term context, not notes or wakeups.
4. Respect confirmation cards for file changes and other destructive changes. Do not reset, delete or dismiss anything without explicit owner intent. Report only verified changes and profile sync state.
