# Changelog

## 0.1.0

- Initial release indexing local Antigravity CLI (`agy`) conversations from
  `~/.gemini/antigravity-cli/brain`.
- Enriches sessions with titles, workspace roots, and subagent linkage from
  `~/.gemini/antigravity-cli/annotations` and `conversation_summaries.db`.
- Supports incremental sync, optional tool call summaries, optional subagent
  indexing, and Gety 0.7.0+ sandbox permissions.
