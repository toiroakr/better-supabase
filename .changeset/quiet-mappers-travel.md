---
"better-supabase": patch
---

With Content Mapper enabled, `gen` no longer writes a project-local marker. Existing app imports and runtime metadata stay unchanged. The next `gen` removes the old generated marker. Mapper setup errors now appear in the app's tsconfig.
