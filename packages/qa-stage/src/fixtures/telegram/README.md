# Synthetic Telegram protocol cards

All messages, users, chats, IDs, times and retry durations are authored fixtures.
No real Telegram messages or product renderers are used. The `alert-*` filenames
remain for existing readers; their contents describe an invented paper workshop.

Rebuild/check from the repository root with
`node apps/qa/scripts/synthetic-fixtures.mjs [--check]`.
The builder calculates entity offsets in JavaScript UTF-16 units, including an
surrogate-pair character before nested bold/blockquote spans. It also exercises rich inline nodes,
lists, code blocks, reply threads, received/edited updates and rate-limit handling.
All URLs use the reserved `example.test` domain; these files cannot contact a bot.
