---
"better-supabase": patch
---

Ship the Content Mapper marker with better-supabase so `gen` no longer writes a project-local `schema.bsb`. Existing app imports and runtime metadata stay unchanged. The next `gen` removes the old generated marker, and mapper setup errors appear in the app's tsconfig.
