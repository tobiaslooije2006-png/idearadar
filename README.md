# IdeaRadar

Business ideas built from real complaints, for young first-time founders.
Same setup as Summit: GitHub → Cloudflare (auto-deploy) → Supabase (data, login, AI).

## Structure
- `public/index.html` — the app (HTML, CSS and app script)
- `public/platform.js` — connects the app to Supabase: database, login, AI
- `public/config.js` — Supabase address and publishable key (public by design)
- `public/sw.js`, `public/manifest.webmanifest`, `public/icons/` — installable app (desktop, phone)
- `supabase/setup.sql` — run once in Supabase → SQL Editor
- `wrangler.jsonc` — Cloudflare puts `public/` online on every push to `main`

## One-time setup
1. Supabase → SQL Editor → paste `supabase/setup.sql` → Run.
2. GitHub: create an empty repo `idearadar`.
3. Cloudflare → Workers & Pages → Create → Import a repository → `idearadar` → Deploy.

## Data
Everything lives in one table, `ir_docs` (path, col, data):
- `ideas/<id>` — an idea
- `proof/<id>` — a real post, comment or review (with its `url`)
- `claims/<ideaId>` — who claimed an idea (first come, first served)
- `orders/<id>` — ordered services (logo, website, TikToks, outreach)
- `data/users/<userId>/state` — saved ideas, route progress, streak

Only the owner email in `ir_is_owner()` and `config.js` can add or edit ideas and posts.
