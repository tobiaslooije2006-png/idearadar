// IdeaRadar worker: serves the app (public/) and collects complaints automatically.
// The cron runs every 2 minutes: 2 of every 3 rounds collect from free sources, every 3rd round is an AI round
// (read complaints, simple Dutch, merge duplicates, check old complaints, extra info and research).
// Settings (Cloudflare → idearadar → Settings → Variables and Secrets):
//   SB_SERVICE_KEY  (Supabase secret / service_role key)    required
//   OWNER_EMAIL     (the admin's login email)                 required for the admin button
//   GEMINI_API_KEY                                            free Gemini key (smart, small daily limit)
//   AI binding (wrangler.jsonc)                               Cloudflare Workers AI, free, no key
//   YOUTUBE_API_KEY                                           optional
//   SOCIAVAULT_API_KEY  TikTok, Instagram and Reddit via SociaVault (paid per request)   optional
// Privacy: social comments are stored without usernames, only the text and a link to the video or post.
const SB = "https://rxnqciqwmwynayuthgbk.supabase.co";
const PUB = "sb_publishable_I-1aGAzKcHkFvj_JJz2yZg_X_XM_1vU";
const PHRASES = ["I wish there was a product", "keeps breaking", "can't find a good", "doesn't fit", "why doesn't anyone sell", "I would buy", "take my money", "wish they made", "falls apart", "so uncomfortable", "I wish there was an app", "someone should make", "why is there no app", "I would pay for", "is there a tool that", "so frustrating that there is no",
  "I wish someone would", "I hate how hard it is to", "why is it so hard to", "does anyone know a service", "I would happily pay", "there has to be a better way to",
  "I can never find", "biggest pain point", "the worst part about", "I'm so tired of", "no good option for", "I'd pay good money", "nobody sells",
  "is there a service that", "drives me crazy", "can't find anyone who", "looking for someone to help me", "why doesn't anyone make", "my biggest struggle with",
  "every app I tried", "too expensive for what it is", "I gave up on", "wish it was easier to", "I need help finding", "struggling to find a", "annoying that you can't",
  "would love a tool", "what do you use for", "any recommendations for", "tired of paying for"];
const tick = () => Math.floor(Date.now() / 600000); // one number per 10 minutes
const rot = (arr, n, k) => { const out = []; for (let i = 0; i < Math.min(n, arr.length); i++) out.push(arr[(k * n + i) % arr.length]); return out; };
const APP_TERMS = ["budget planner", "meal prep", "plant care", "study planner", "habit tracker", "dog walking", "workout tracker", "subtitles"];
const UA = { "User-Agent": "IdeaRadar/1.0" };

const strip = (h) => String(h || "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/\s+/g, " ").trim();
const short = (t, n = 400) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
const now = () => new Date().toISOString();

const svKey = (env) => { const v = String(env.SOCIAVAULT_API_KEY || ""); const m = v.match(/sk_[A-Za-z0-9_\-]+/); return m ? m[0] : v.replace(/[^\x21-\x7e]/g, "").replace(/['"]/g, ""); };
const sbH = (env, extra) => ({ apikey: env.SB_SERVICE_KEY, ...(String(env.SB_SERVICE_KEY).startsWith("sb_") ? {} : { Authorization: "Bearer " + env.SB_SERVICE_KEY }), "Content-Type": "application/json", ...extra });
async function sbGet(env, q) {
  const r = await fetch(SB + "/rest/v1/ir_docs?" + q, { headers: sbH(env) });
  if (!r.ok) throw new Error("db read " + r.status + " " + (await r.text()).slice(0, 200));
  return r.json();
}
async function sbPut(env, rows, ignoreDup) {
  if (!rows.length) return 0;
  const r = await fetch(SB + "/rest/v1/ir_docs", {
    method: "POST",
    headers: sbH(env, { Prefer: "return=minimal,resolution=" + (ignoreDup ? "ignore-duplicates" : "merge-duplicates") }),
    body: JSON.stringify(rows.map((x) => ({ path: x.path, col: x.path.split("/").slice(0, -1).join("/"), data: x.data, updated_at: now() }))),
  });
  if (!r.ok) throw new Error("db write " + r.status + " " + (await r.text()).slice(0, 200));
  return rows.length;
}
const inbox = (src, id, d) => ({ path: "inbox/" + (src + "-" + id).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120), data: { ...d, src, done: false, found: now() } });
async function getJSON(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(url.split("?")[0] + " " + r.status);
  return r.json();
}

// ---- sources -------------------------------------------------------------
async function hnSearch(q, page, hint) {
  const out = [];
  const j = await getJSON("https://hn.algolia.com/api/v1/search?tags=comment&hitsPerPage=50&page=" + page + "&numericFilters=created_at_i>" + (Math.floor(Date.now() / 1000) - 2 * 365 * 86400) + "&query=" + encodeURIComponent(q));
  for (const h of j.hits || []) {
    const x = strip(h.comment_text);
    if (x.length < 40) continue;
    out.push(inbox("hn", h.objectID, { p: "Hacker News", k: "comment", u: "Hacker News user", x: short(x), n: "", url: "https://news.ycombinator.com/item?id=" + h.objectID, at: h.created_at, hint: hint || "" }));
  }
  return out;
}
async function hackerNews() {
  const t = tick(), out = [];
  for (const q of rot(PHRASES, 8, t)) {
    try { let r = await hnSearch('"' + q + '"', Math.floor(t / 5) % 4); if (!r.length) r = await hnSearch('"' + q + '"', 0); out.push(...r); } catch (e) { console.log("hn", e.message); }
  }
  return out;
}
async function bskySearch(q, sort, hint) {
  const out = [];
  const j = await getJSON("https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?lang=en&limit=100&sort=" + sort + "&q=" + encodeURIComponent(q));
  for (const p of j.posts || []) {
    const x = strip(p.record && p.record.text);
    if (x.length < 30) continue;
    const rkey = String(p.uri || "").split("/").pop();
    const h = p.author && p.author.handle;
    out.push(inbox("bsky", rkey, { p: "Bluesky", k: "post", u: "Bluesky user", x: short(x), n: (p.likeCount || 0) + " likes", url: "https://bsky.app/profile/" + h + "/post/" + rkey, at: p.indexedAt, hint: hint || "" }));
  }
  return out;
}
async function bluesky() {
  const t = tick(), out = [];
  for (const q of rot(PHRASES, 6, t)) { try { out.push(...(await bskySearch('"' + q + '"', t % 2 ? "top" : "latest"))); } catch (e) {} }
  return out;
}
// For each real idea: search more complaints about exactly that problem, so every idea keeps growing
async function deepen(env) {
  const ideas = (await sbGet(env, "col=eq.ideas&data->>auto=eq.true&select=kw:data->>kw,id:data->>id")).map((r) => ({ auto: true, kw: r.kw, id: r.id })).filter((d) => d.kw);
  if (!ideas.length) return [];
  const t = tick(), out = [];
  for (const d of rot(ideas, 4, t)) {
    const words = ["problem", "frustrating", "wish", "hate", "help"];
    const w = words[t % words.length];
    try { out.push(...(await hnSearch(d.kw + " " + w, t % 5, d.id))); } catch (e) {}
    try { out.push(...(await bskySearch(d.kw + " " + w, "top", d.id))); } catch (e) {}
  }
  return out;
}
async function appStore(env) {
  const out = [];
  let terms = APP_TERMS;
  try { const ideas = await sbGet(env, "col=eq.ideas&data->>auto=eq.true&select=kw:data->>kw"); terms = [...new Set(ideas.map((r) => r.kw).filter(Boolean).concat(APP_TERMS))].slice(0, 4); } catch (e) {}
  for (const t of terms) {
   try {
    const s = await getJSON("https://itunes.apple.com/search?entity=software&limit=1&country=us&term=" + encodeURIComponent(t));
    const app = (s.results || [])[0];
    if (!app) continue;
    const j = await getJSON("https://itunes.apple.com/us/rss/customerreviews/page=1/id=" + app.trackId + "/sortby=mostrecent/json");
    for (const e of (j.feed && j.feed.entry) || []) {
      const stars = +(e["im:rating"] && e["im:rating"].label);
      if (!stars || stars > 2) continue;
      const x = strip((e.title && e.title.label ? e.title.label + ". " : "") + (e.content && e.content.label));
      out.push(inbox("apple", e.id && e.id.label, { p: "App Store", k: "review", u: "Review of " + app.trackName, x: short(x), n: stars + " stars", s: stars, url: app.trackViewUrl, at: (e.updated && e.updated.label) || now() }));
    }
   } catch (e) { console.log("appstore", e.message); }
  }
  return out;
}
async function stackExchange() {
  const out = [];
  const SE_SITES = ["softwarerecs", "webapps", "superuser", "android", "apple", "money", "freelancing", "cooking", "fitness", "parenting", "pets", "travel", "diy", "pm", "workplace", "academia", "gardening", "photo", "music", "bicycles"];
  for (const site of rot(SE_SITES, 5, tick())) {
    let j = {};
    try { j = await getJSON("https://api.stackexchange.com/2.3/questions?order=desc&sort=creation&pagesize=25&filter=withbody&site=" + site); } catch (e) { console.log("se", e.message); }
    for (const q of j.items || []) {
      const x = strip(q.title + ". " + strip(q.body).slice(0, 300));
      out.push(inbox("se", site + q.question_id, { p: "Stack Exchange", k: "post", u: (q.owner && q.owner.display_name) || "Anonymous", x: short(x), n: (q.view_count || 0) + " views", url: q.link, at: new Date(q.creation_date * 1000).toISOString() }));
    }
  }
  return out;
}
// Mastodon: public hashtag timelines (free, no key)
const MASTO_TAGS = ["rant", "frustrated", "annoyed", "help", "askfedi", "smallbusiness", "parenting", "students", "freelance", "fitness", "pets", "cooking", "money", "wishlist", "accessibility", "productivity"];
async function mastodon() {
  const out = [];
  for (const tag of rot(MASTO_TAGS, 4, tick())) {
    try {
      const j = await getJSON("https://mastodon.social/api/v1/timelines/tag/" + tag + "?limit=40");
      for (const p of j || []) {
        const x = strip(p.content);
        if (x.length < 40 || (p.language && p.language !== "en")) continue;
        out.push(inbox("masto", p.id, { p: "Mastodon", k: "post", u: "Mastodon user", x: short(x), n: (p.favourites_count || 0) + " likes", url: p.url, at: p.created_at }));
      }
    } catch (e) { console.log("masto", e.message); }
  }
  return out;
}
// Lemmy: open Reddit-like forums (free, no key)
async function lemmy() {
  const out = [], t = tick();
  for (const q of rot(PHRASES, 4, t)) {
    try {
      const j = await getJSON("https://lemmy.world/api/v3/search?type_=Comments&sort=TopYear&limit=50&q=" + encodeURIComponent(q));
      for (const c of j.comments || []) {
        const x = strip(c.comment && c.comment.content);
        if (x.length < 40) continue;
        out.push(inbox("lemmy", c.comment.id, { p: "Lemmy", k: "comment", u: "Lemmy user", x: short(x), n: ((c.counts && c.counts.score) || 0) + " points", url: c.comment.ap_id, at: c.comment.published }));
      }
    } catch (e) { console.log("lemmy", e.message); }
  }
  return out;
}
// YouTube (free key, 10,000 units a day): 1 search per run (100 units) + comments of the top 3 videos (1 unit each)
const YT_TOPICS = ["product that should exist", "I wish this existed", "problems with my", "worst thing about owning a", "biggest problem with", "why is it so hard to", "I hate", "struggling with", "things nobody tells you about", "mistakes beginners make", "is it worth it", "honest review"];
// Reddit, free: public JSON of subreddits where people ask for things or vent. Reddit sometimes blocks servers; then this returns nothing.
const SUBS = ["shutupandtakemymoney", "INEEEEDIT", "BuyItForLife", "SomebodyMakeThis", "CampingGear", "running", "gardening", "AnimalCrossing", "organization", "malefashionadvice", "femalefashionadvice", "SkincareAddiction", "travel", "babybumps", "Bowling", "golf", "tennis", "bikecommuting", "homegym", "AppIdeas", "Entrepreneur", "smallbusiness", "mildlyinfuriating", "firstworldproblems", "startups", "BuyItForLife", "Parenting", "college", "personalfinance", "Fitness", "dogs", "cats", "HomeImprovement", "Cooking", "freelance", "sidehustle", "productivity", "ADHD", "GradSchool", "Teachers", "nursing", "AskWomen", "AskMen", "Frugal"];
async function redditFree() {
  const out = [];
  for (const sub of rot(SUBS, 3, tick())) {
    try {
      const r = await fetch("https://www.reddit.com/r/" + sub + "/new.json?limit=50&raw_json=1", { headers: { "User-Agent": "web:idearadar:1.0 (by /u/idearadar)" } });
      if (!r.ok) { console.log("reddit free", sub, r.status); continue; }
      const j = await r.json();
      for (const c of (j.data && j.data.children) || []) {
        const p = c.data || {};
        const x = strip((p.title || "") + ". " + String(p.selftext || "").slice(0, 400));
        if (x.length < 40 || p.over_18) continue;
        out.push(inbox("rdf", p.id, { p: "Reddit", k: "post", u: "Reddit user", x: short(x), n: (p.score || 0) + " upvotes", url: "https://www.reddit.com" + (p.permalink || ""), at: p.created_utc ? new Date(p.created_utc * 1000).toISOString() : now() }));
      }
    } catch (e) { console.log("reddit free", e.message); }
  }
  return out;
}
// GitHub: feature requests in public projects ("it would be great if…"), free without a key (small limit)
async function githubIssues() {
  const out = [], t = tick();
  const qs = ['"it would be great if"', '"would be nice to have"', '"feature request" "please add"', '"is there a way to"'];
  try {
    const j = await getJSON("https://api.github.com/search/issues?per_page=50&sort=created&q=" + encodeURIComponent(qs[t % qs.length] + " is:issue"));
    for (const it of j.items || []) {
      const x = strip((it.title || "") + ". " + String(it.body || "").slice(0, 300));
      if (x.length < 40) continue;
      out.push(inbox("gh", it.id, { p: "GitHub", k: "post", u: "GitHub user", x: short(x), n: (it.comments || 0) + " comments", url: it.html_url, at: it.created_at }));
    }
  } catch (e) { console.log("github", e.message); }
  return out;
}
async function youtube(env) {
  if (!env.YOUTUBE_API_KEY) return [];
  const out = [], t = tick();
  let kws = ["meal prep", "small business", "student life", "budgeting", "dog training", "freelancing", "skincare", "home workout"];
  try { const ideas = await sbGet(env, "col=eq.ideas&data->>auto=eq.true&select=kw:data->>kw"); const k = ideas.map((r) => r.kw).filter(Boolean); if (k.length) kws = k.concat(kws); } catch (e) {}
  const q = YT_TOPICS[t % YT_TOPICS.length] + " " + kws[Math.floor(t / YT_TOPICS.length) % kws.length];
  const s = await getJSON("https://www.googleapis.com/youtube/v3/search?part=id&type=video&order=relevance&relevanceLanguage=en&maxResults=3&key=" + env.YOUTUBE_API_KEY + "&q=" + encodeURIComponent(q));
  for (const v of s.items || []) {
    const vid = v.id && v.id.videoId;
    if (!vid) continue;
    try {
      const c = await getJSON("https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&order=relevance&maxResults=50&videoId=" + vid + "&key=" + env.YOUTUBE_API_KEY);
      for (const th of c.items || []) {
        const sn = th.snippet.topLevelComment.snippet;
        const x = strip(sn.textDisplay);
        if (x.length < 40) continue;
        out.push(inbox("yt", th.id, { p: "YouTube", k: "comment", u: "YouTube user", x: short(x), n: (sn.likeCount || 0) + " likes", url: "https://www.youtube.com/watch?v=" + vid + "&lc=" + th.id, at: sn.publishedAt }));
      }
    } catch (e) { console.log("yt comments", e.message); }
  }
  return out;
}
async function wall(env) {
  const rows = (await sbGet(env, "col=eq.claims&select=path,data&order=updated_at.desc&limit=300")).filter((r) => r.path.startsWith("claims/wall~"));
  return rows.filter((r) => r.data && r.data.type === "problem").map((r) => inbox("wall", r.path.split("/").pop(), { p: "IdeaRadar", k: "post", u: "IdeaRadar user", x: short(String(r.data.text || "")), n: "", url: "", at: r.data.at || now() }));
}

// ---- TikTok, Instagram, Reddit via SociaVault (once a day, about 12 credits) ----
async function sv(env, path, params) {
  const r = await fetch("https://api.sociavault.com/v1/scrape/" + path + "?" + new URLSearchParams(params), { headers: { "X-API-Key": svKey(env) } });
  if (!r.ok) throw new Error("sociavault " + path + " " + r.status + " " + (await r.text()).slice(0, 150));
  return (await r.json()).data || {};
}
const vals = (o) => (Array.isArray(o) ? o : Object.values(o || {}));
async function social(env) {
  if (!env.SOCIAVAULT_API_KEY) throw new Error("SOCIAVAULT_API_KEY is not set");
  const ideas = await sbGet(env, "col=eq.ideas&data->>auto=eq.true&select=kw:data->>kw");
  const kws = [...new Set(ideas.map((r) => r.kw).filter(Boolean))];
  if (!kws.length) return [];
  const d = Math.floor(Date.now() / 864e5);
  const pick = [kws[d % kws.length], kws[(d + 1) % kws.length]].filter(Boolean);
  const out = [];
  for (const kw of pick) {
    // TikTok: search videos, then read comments of the 2 videos with most comments
    try {
      const s = await sv(env, "tiktok/search/keyword", { query: kw + " problem", sort_by: "relevance", date_posted: "this-month", trim: "true" });
      const vids = vals(s.search_item_list).map((x) => x.aweme_info || x).filter((v) => v && v.aweme_id)
        .sort((a, b) => ((b.statistics || {}).comment_count || 0) - ((a.statistics || {}).comment_count || 0)).slice(0, 2);
      for (const v of vids) {
        const vurl = "https://www.tiktok.com/@" + ((v.author || {}).unique_id || "user") + "/video/" + v.aweme_id;
        const c = await sv(env, "tiktok/comments", { url: vurl, trim: "true" });
        for (const cm of vals(c.comments).slice(0, 20)) {
          const x = strip(cm.text);
          if (x.length < 25) continue;
          out.push(inbox("tt", cm.cid, { p: "TikTok", k: "comment", u: "TikTok user", x: short(x), n: (cm.digg_count || 0) + " likes", url: vurl, at: cm.create_time ? new Date(cm.create_time * 1000).toISOString() : now() }));
        }
      }
    } catch (e) { console.log("tiktok", e.message); }
    // Instagram: posts and reels for the hashtag, with their top comments included
    try {
      const tag = kw.replace(/[^a-z0-9]/gi, "").toLowerCase();
      const s = await sv(env, "instagram/search/hashtag", { hashtag: tag, date_posted: "last-month" });
      for (const p of vals(s.posts).slice(0, 6)) {
        for (const cm of vals(p.comments).slice(0, 10)) {
          const x = strip(cm.text);
          if (x.length < 25) continue;
          out.push(inbox("ig", (p.shortcode || "") + "_" + (cm.id || x.slice(0, 20)), { p: "Instagram", k: "comment", u: "Instagram user", x: short(x), n: cm.like_count ? cm.like_count + " likes" : "", url: p.url, at: cm.created_at || now() }));
        }
      }
    } catch (e) { console.log("instagram", e.message); }
    // Reddit: recent posts about the topic
    try {
      const s = await sv(env, "reddit/search", { query: kw, sort: "new", timeframe: "month" });
      for (const p of vals(s.posts).slice(0, 15)) {
        const x = strip((p.title || "") + ". " + (p.selftext || "").slice(0, 300));
        if (x.length < 25) continue;
        out.push(inbox("rd", p.id, { p: "Reddit", k: "post", u: "Reddit user", x: short(x), n: (p.score || 0) + " upvotes", url: p.url || ("https://www.reddit.com" + (p.permalink || "")), at: p.created_utc ? new Date(p.created_utc * 1000).toISOString() : now() }));
      }
      // Comments of the busiest post
      const top = vals(s.posts).sort((a, b) => (b.num_comments || 0) - (a.num_comments || 0))[0];
      if (top && top.url) {
        const c = await sv(env, "reddit/post/comments", { url: top.url, trim: "true" });
        for (const cm of vals(c.comments).slice(0, 40)) {
          const x = strip(cm.body);
          if (x.length < 30) continue;
          out.push(inbox("rdc", cm.id, { p: "Reddit", k: "comment", u: "Reddit user", x: short(x), n: (cm.score || 0) + " upvotes", url: cm.url || ("https://www.reddit.com" + (cm.permalink || "")), at: cm.created_at_iso || (cm.created_utc ? new Date(cm.created_utc * 1000).toISOString() : now()) }));
        }
      }
    } catch (e) { console.log("reddit", e.message); }
    // X (Twitter): latest posts where people complain or wish
    try {
      const s = await sv(env, "twitter/search", { query: kw + ' ("I wish" OR "so annoying" OR "hate" OR "why is there no" OR "someone should")', type: "Latest" });
      const entries = (((s.result || {}).timeline || {}).instructions || []).flatMap((ins) => ins.entries || []);
      for (const e of entries) {
        const t = (((e.content || {}).itemContent || {}).tweet_results || {}).result;
        const L = t && (t.legacy || (t.tweet && t.tweet.legacy));
        if (!L) continue;
        const x = strip(L.full_text);
        if (x.length < 30) continue;
        const id = t.rest_id || (t.tweet && t.tweet.rest_id);
        out.push(inbox("x", id, { p: "X", k: "post", u: "X user", x: short(x), n: (L.favorite_count || 0) + " likes", url: "https://x.com/i/status/" + id, at: L.created_at ? new Date(L.created_at).toISOString() : now() }));
      }
    } catch (e) { console.log("x", e.message); }
    // YouTube: comments of the most popular video about the problem
    try {
      const s = await sv(env, "youtube/search", { query: kw + " problem", sortBy: "popular" });
      const v = vals(s.videos)[0];
      if (v && v.url) {
        const c = await sv(env, "youtube/video/comments", { url: v.url, order: "top" });
        for (const cm of vals(c.comments).slice(0, 20)) {
          const x = strip(cm.content);
          if (x.length < 30) continue;
          out.push(inbox("ytsv", cm.id, { p: "YouTube", k: "comment", u: "YouTube user", x: short(x), n: ((cm.engagement || {}).likes || 0) + " likes", url: v.url, at: cm.publishedTime || now() }));
        }
      }
    } catch (e) { console.log("youtube", e.message); }
    // TikTok Shop: 1-3 star reviews of the best matching product (what buyers still miss)
    try {
      const s = await sv(env, "tiktok-shop/search", { query: kw, region: "US" });
      const list = [s.products, s.product_list, s.items, s.data, s].map(vals).find((l) => l.some((x) => x && x.product_id)) || [];
      const prod = list.find((x) => x && x.product_id);
      if (prod) {
        const purl = (prod.seo_url && prod.seo_url.canonical_url) || "";
        const r = await sv(env, "tiktok-shop/product-reviews", { product_id: prod.product_id });
        for (const rv of vals(r.product_reviews)) {
          const stars = +rv.review_rating || 0;
          const x = strip(rv.review_text);
          if (!stars || stars > 3 || x.length < 25) continue;
          out.push(inbox("tts", rv.review_id, { p: "TikTok Shop", k: "review", u: "Review of " + (rv.product_name || prod.title || "a product").slice(0, 60), x: short(x), n: stars + " stars", s: stars, url: purl, at: rv.review_time ? new Date(+rv.review_time).toISOString() : now() }));
        }
      }
    } catch (e) { console.log("tiktok shop", e.message); }
  }
  return out;
}

// ---- AI ------------------------------------------------------------------
// Two free AIs. Gemini (smart, small free limit) and Cloudflare Workers AI (binding "AI", no key, 10,000 free "neurons" a day).
// Light jobs (sorting complaints, Dutch rewrites, duplicate checks) go to Cloudflare first; heavy jobs (research, website, studio) to Gemini first.
// If one AI fails or hits its limit, the other one takes over. Errors are kept in status.aiErr.
const CF_MAIN = ["@cf/google/gemma-4-26b-a4b-it", "@cf/qwen/qwen3-30b-a3b-fp8", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"];
const CF_BIG = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/google/gemma-4-26b-a4b-it", "@cf/qwen/qwen3-30b-a3b-fp8"];
let COOL = {}, AIERR = [], AIUSE = {};
const coolOn = (k) => !!(COOL[k] && Date.now() < COOL[k]);
const nextUtc = (h) => { const d = new Date(); d.setUTCHours(h, 5, 0, 0); if (d.getTime() <= Date.now()) d.setUTCDate(d.getUTCDate() + 1); return d.getTime(); };
const hhmm = (t) => new Date(t).toISOString().slice(11, 16) + " UTC";
function useAI(via) { const day = new Date().toISOString().slice(0, 10); if (AIUSE.day !== day) AIUSE = { day, gemini: 0, cf: 0, fail: 0 }; AIUSE[via] = (AIUSE[via] || 0) + 1; }
async function gemini(env, prompt, fast, raw) {
  if (!env.GEMINI_API_KEY) throw new Error("no key");
  if (coolOn("gemini")) throw new Error("limit reached, rests until " + hhmm(COOL.gemini));
  // Google retires old models; try current ones in order. Each model has its own free limit, so a 429 moves on to the next one.
  const models = env.AI_MODEL ? [env.AI_MODEL] : fast ? ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-lite-latest"] : ["gemini-3.5-flash", "gemini-flash-latest", "gemini-3.5-flash-lite"];
  let last = "", n429 = 0, day = false;
  for (const model of models) {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", { method: "POST", headers: { Authorization: "Bearer " + env.GEMINI_API_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ model, ...(raw ? {} : { response_format: { type: "json_object" } }), messages: [{ role: "user", content: prompt }] }) });
    if (r.ok) { const j = await r.json(); const t = ((j.choices || [])[0] || {}).message; if (t && t.content) return t.content; last = model + " empty answer"; continue; }
    const body = (await r.text()).slice(0, 400);
    last = r.status + " " + model + " " + body.replace(/\s+/g, " ").slice(0, 120);
    if (r.status === 429) { n429++; if (/per ?day|PerDay|daily/i.test(body)) day = true; continue; }
    if (r.status === 401 || r.status === 403) break; // wrong key: other models will not help
    if (r.status === 503 || r.status === 500) await new Promise((ok) => setTimeout(ok, 1000));
  }
  if (n429 && n429 === models.length) COOL.gemini = day ? nextUtc(8) : Date.now() + 15 * 6e4; // Gemini's day starts at midnight in California (08:00 UTC)
  throw new Error(last);
}
const cfText = (r) => {
  if (!r) return "";
  if (typeof r === "string") return r;
  if (typeof r.response === "string") return r.response;
  if (r.response && typeof r.response === "object") return JSON.stringify(r.response);
  const c = (r.choices || [])[0];
  if (c) return (c.message && (c.message.content || "")) || c.text || "";
  return "";
};
async function cfai(env, prompt, big, max) {
  if (!env.AI || !env.AI.run) throw new Error("AI binding missing");
  if (coolOn("cf")) throw new Error("daily limit reached, rests until " + hhmm(COOL.cf));
  let last = "";
  for (const model of big ? CF_BIG : CF_MAIN) {
    try {
      const inp = { messages: [{ role: "system", content: "You answer ONLY with one valid JSON object (or the exact format the user asks for). No markdown fences, no explanation." }, { role: "user", content: prompt + (model.includes("qwen3") ? "\n/no_think" : "") }], max_tokens: max || 4096, temperature: 0.3 };
      if (model.includes("gemma-4")) inp.chat_template_kwargs = { enable_thinking: false };
      const t = cfText(await env.AI.run(model, inp)).replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (t) return t;
      last = model.split("/").pop() + " empty answer";
    } catch (e) {
      last = model.split("/").pop() + " " + String(e.message || e).slice(0, 120);
      if (/4006|daily free allocation|neurons/i.test(last)) { COOL.cf = nextUtc(0); break; } // free neurons are used up until midnight UTC
    }
  }
  throw new Error(last);
}
// opt: { task: name for the error list, light: true for light jobs, big: bigger Cloudflare model, raw: return text instead of JSON, max: max answer tokens }
async function ai(env, prompt, opt = {}) {
  const order = opt.light ? ["cf", "gemini"] : ["gemini", "cf"];
  if (env.ANTHROPIC_API_KEY) order.unshift("claude");
  const errs = [];
  for (const via of order) {
    try {
      let t;
      if (via === "claude") {
        const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: env.AI_MODEL || "claude-haiku-5-5", max_tokens: 8000, messages: [{ role: "user", content: prompt + (opt.raw ? "" : "\n\nAnswer ONLY with valid JSON.") }] }) });
        if (!r.ok) throw new Error(r.status + " " + (await r.text()).slice(0, 120));
        t = ((await r.json()).content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
      } else t = via === "cf" ? await cfai(env, prompt, opt.big, opt.max) : await gemini(env, prompt, opt.light, opt.raw);
      const out = opt.raw ? rawHtml(t) : parse(t);
      useAI(via);
      if (errs.length) AIERR.push((opt.task || "ai") + ": " + errs.join(" | ") + " → " + via + " ok");
      return out;
    } catch (e) { errs.push(via + " " + String(e.message || e).slice(0, 150)); }
  }
  useAI("fail");
  const msg = (opt.task || "ai") + ": " + errs.join(" | ");
  AIERR.push(msg);
  const err = new Error(msg); err.ai = true; throw err; // already in the error list
}
const rawHtml = (t) => { t = String(t); const a = t.search(/<!DOCTYPE|<html/i), b = t.toLowerCase().lastIndexOf("</html>"); if (a < 0 || b < a) { try { const j = parse(t); if (j.html) return j.html; } catch (e) {} throw new Error("no HTML in answer"); } return t.slice(a, b + 7); };
const parse = (t) => {
  t = String(t).replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```(json)?/gi, "").trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("no JSON in answer");
  t = t.slice(a, b + 1);
  try { return JSON.parse(t); } catch (e) { return JSON.parse(t.replace(/,\s*([}\]])/g, "$1")); } // small models sometimes leave a trailing comma
};
const slug = (t) => String(t || "idea").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) + "-" + Date.now().toString(36);

const sbDel = async (env, q) => { const r = await fetch(SB + "/rest/v1/ir_docs?" + q, { method: "DELETE", headers: sbH(env, { Prefer: "return=minimal" }) }); if (!r.ok) throw new Error("db delete " + r.status + " " + (await r.text()).slice(0, 200)); };
const inList = (paths) => "path=in.(" + paths.map((p) => '"' + p + '"').join(",") + ")";

// Extra info per idea: costs, competitors, how to make and sell it, 7-point explanation (heavy: Gemini first)
async function enrich(env) {
  const ideas = await sbGet(env, "col=eq.ideas&data->>auto=eq.true&or=(data->>gap.is.null,data->make.is.null,data->explain.is.null)&select=path,data&limit=1");
  if (!ideas.length) return 0;
  const r = ideas[0], d = r.data;
  const ev = await sbGet(env, "col=eq.proof&data->>idea=eq." + encodeURIComponent(d.id) + "&select=data&limit=25");
  const prompt = `${DUTCH}
A young first-time founder with little money looks at this business idea: ${JSON.stringify({ t: d.t, prob: d.prob, sol: d.sol, price: d.price })}
Real complaints about the problem:
${ev.map((e) => "- " + String(e.data.x).slice(0, 220)).join("\n")}
Return JSON with: {"cost":0,"buy":[["item",0]],"hrs":0,"time":[["task",0]],"price":"price text with €","comp":[{"n":"real competitor name","w":"where","pr":"price","weak":"weak spot"}],"players":{"n":0,"level":"Low|Medium|High","note":"how you estimated"},"gap":"the single best opening in one sentence","gaps":["2-4 concrete openings based on the complaints"],"risk":"biggest risk","skills":["2-4 skills"],"diff":"Easy|Medium|Hard","mo":0,"earn":{"n":"who","w":"platform","rev":"estimate","how":"how estimated"},"pt":[["partner type","what they do","how to find them"]],"how":["4-5 short concrete steps"],"kw":"2-3 word keyword","make":{"what":"exactly what the founder makes or offers, in one or two plain sentences","mvp":["3-5 concrete things to build or prepare for the first version"],"tools":["2-4 cheap or free tools to make it, e.g. Canva, Shopify, Notion"],"time":"how long the first version takes, e.g. 1 weekend"},"sell":{"who":"the exact first customers","where":["3-4 concrete places to find them online or offline"],"offer":"the first offer in one sentence","pitch":"one-sentence pitch in plain words"},"type":"Product|Service|Digital","explain":[{"h":"short heading","t":"1-2 very concrete, simple sentences"}]}
For "explain" give exactly 7 points a 16-year-old understands, in this order: 1 What it is (describe what it looks like or how it works, very concretely), 2 Who buys it and why, 3 How you make or get it (supplier, material or tool), 4 What it costs you per unit or per customer, 5 What you sell it for and what you keep, 6 How you get your first 10 customers, 7 The biggest risk and how to avoid it.
Be realistic and conservative. mo = euros per month after 3 months for a beginner. Name real competitors only.`;
  const x = await ai(env, prompt, { task: "enrich", max: 6000 });
  const keep = {};
  for (const k of ["explain", "type", "cost", "buy", "hrs", "time", "price", "comp", "players", "gap", "gaps", "risk", "skills", "diff", "mo", "earn", "pt", "how", "make", "sell"]) if (x[k] !== undefined && x[k] !== "") keep[k] = x[k];
  if (!keep.gap) keep.gap = d.gap || "—";
  if (!keep.make) keep.make = d.make || { what: d.sol || "" }; // never ask again for the same idea
  if (!keep.explain) keep.explain = d.explain || [];
  await sbPut(env, [{ path: r.path, data: { ...d, ...keep, tr: null, nlv: null } }], false); // nlv null: the Dutch check looks at it again
  return 1;
}

// ---- simple Dutch everywhere (light: Cloudflare first) ----
// Every idea is checked once (nlv: 2). Titles longer than 5 words or text that still looks English is rewritten by the AI.
const NL_VERSION = 2;
const SKIP_NL = new Set(["kw", "type", "diff", "level", "url", "u", "id", "n", "w", "pr", "sources", "at", "r", "rv", "failed", "lang", "nlv", "dd", "tr", "auto", "example", "created", "on", "order", "cust", "merged"]);
const EN_WORDS = new Set("the and with without that this lack lacks lacking many most users user but only their they them from have has which offers offer expensive limited poor customers customer quality features feature not are you your easy hard difficult complex based provides focus focused".split(" "));
function looksEnglish(s) { const w = String(s).toLowerCase().match(/[a-z']+/g) || []; const hit = new Set(w.filter((x) => EN_WORDS.has(x))); return hit.size >= 2 || (w.length >= 3 && hit.size >= 1 && hit.size / w.length > 0.25); }
function englishParts(v, key) {
  if (v == null || SKIP_NL.has(key)) return false;
  if (typeof v === "string") return looksEnglish(v);
  if (Array.isArray(v)) return v.some((x) => englishParts(x, ""));
  if (typeof v === "object") return Object.entries(v).some(([k, x]) => englishParts(x, k));
  return false;
}
const NL_FIELDS = ["t", "cat", "prob", "sol", "pitch", "gap", "gaps", "risk", "how", "skills", "price", "make", "sell", "explain", "buy", "time", "pt", "earn", "comp", "players", "research"];
const titleOk = (t) => String(t || "").trim().split(/\s+/).length <= 5 && !looksEnglish(t);
function nlTodo(d) { const f = NL_FIELDS.filter((k) => k !== "t" && englishParts(d[k], k)); if (!titleOk(d.t) || f.length) return ["t", ...f.filter((k) => k !== "t")]; return []; }
async function polish(env) {
  const rows = await sbGet(env, "col=eq.ideas&or=(data->>nlv.is.null,data->>nlv.lt." + NL_VERSION + ")&select=path,data&limit=8");
  if (!rows.length) return 0;
  const ok = [], fix = [];
  for (const r of rows) { const f = nlTodo(r.data); (f.length ? fix : ok).push({ r, f }); }
  const writes = ok.map(({ r }) => ({ path: r.path, data: { ...r.data, nlv: NL_VERSION, lang: "nl" } }));
  const batch = fix.slice(0, 2);
  if (batch.length) {
    const src = batch.map(({ r, f }) => { const o = { id: r.path.split("/").pop() }; for (const k of f) if (r.data[k] !== undefined && r.data[k] !== "") o[k] = r.data[k]; if (!o.prob && r.data.prob) o.prob = r.data.prob; return o; });
    let x = {};
    try {
      x = await ai(env, `${DUTCH}
Rewrite these business ideas so EVERY text value is simple Dutch (B1) a 19-year-old understands: short sentences, everyday words, no jargon, no English words (except brand and company names). The title "t" must be at most 5 words and say exactly what it is. Keep exactly the same JSON keys, structure and numbers. Do not add or remove fields. Keep urls, names of competitors and the fields "n", "w", "pr", "level" as they are.
${JSON.stringify(src)}
Return JSON: {"ideas":[{"id":"...", ...same keys}]}`, { task: "dutch", light: true, max: 6000 });
    } catch (e) { if (writes.length) await sbPut(env, writes, false); throw e; }
    const byId = Object.fromEntries((x.ideas || []).filter((o) => o && o.id).map((o) => [o.id, o]));
    for (const { r, f } of batch) {
      const id = r.path.split("/").pop(), nl = byId[id], d = { ...r.data };
      if (nl) for (const k of f) { const v = nl[k]; if (v === undefined || v === "" || typeof v !== typeof d[k]) continue; if (Array.isArray(d[k]) !== Array.isArray(v)) continue; d[k] = v; }
      const tries = (d.nlTry || 0) + 1;
      const done = titleOk(d.t) || tries >= 3; // after 3 tries accept what we have, so one idea never blocks the rest
      writes.push({ path: r.path, data: { ...d, tr: null, lang: "nl", nlTry: tries, nlv: done ? NL_VERSION : null } });
    }
  }
  if (writes.length) await sbPut(env, writes, false);
  return writes.length;
}

// ---- merge duplicates (light) ----
const NL_STOP = new Set("voor met van een het de en die dat bij als je jouw om op in te zijn niet meer hulp jouw maken mensen door naar wordt zodat waar zoals veel vaak goed".split(" "));
const words = (s) => new Set(String(s || "").toLowerCase().normalize("NFD").replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 3 && !NL_STOP.has(w)));
const jac = (A, B) => { let s = 0; A.forEach((x) => B.has(x) && s++); return s ? s / (A.size + B.size - s) : 0; };
async function merge(env) {
  const all = (await sbGet(env, "col=eq.ideas&data->>auto=eq.true&select=path,t:data->>t,prob:data->>prob,kw:data->>kw,dd:data->>dd")).map((r) => ({ id: r.path.split("/").pop(), t: r.t, prob: r.prob, dd: r.dd, w: words(r.t + " " + r.prob), k: words(r.kw) }));
  const todo = all.filter((x) => !x.dd).slice(0, 8);
  if (!todo.length) return 0;
  const pairs = [], seen = new Set();
  for (const a of todo) for (const b of all) {
    if (a.id === b.id) continue;
    const key = [a.id, b.id].sort().join("|");
    if (seen.has(key)) continue;
    if (jac(a.w, b.w) >= 0.22 || (a.k.size && jac(a.k, b.k) >= 0.5)) { seen.add(key); pairs.push([a, b]); }
  }
  pairs.splice(20);
  let merged = 0;
  const gone = new Set();
  if (pairs.length) {
    const x = await ai(env, `Below are pairs of small business ideas. For each pair decide if both ideas are really THE SAME business: the same problem AND the same kind of solution, so a customer would see them as one product or service. Similar topic but a different product is NOT the same.
${pairs.map(([a, b], i) => i + ": A = " + a.t + " (" + String(a.prob || "").slice(0, 120) + ") | B = " + b.t + " (" + String(b.prob || "").slice(0, 120) + ")").join("\n")}
Return JSON: {"same":[pair numbers that are the same business]}`, { task: "merge", light: true, max: 800 });
    for (const n of (x.same || []).map(Number)) {
      const p = pairs[n];
      if (!p || gone.has(p[0].id) || gone.has(p[1].id) || merged >= 2) continue;
      const [ca, cb] = [await count(env, "col=eq.proof&data->>idea=eq." + p[0].id), await count(env, "col=eq.proof&data->>idea=eq." + p[1].id)];
      const [win, lose] = ca >= cb ? [p[0], p[1]] : [p[1], p[0]];
      await mergeInto(env, win.id, lose.id);
      gone.add(lose.id); merged++;
    }
  }
  // Mark the checked ideas (dd = duplicate check done)
  const ids = todo.map((x) => x.id).filter((id) => !gone.has(id));
  if (ids.length) {
    const rows = await sbGet(env, inList(ids.map((id) => "ideas/" + id)) + "&select=path,data");
    await sbPut(env, rows.map((r) => ({ path: r.path, data: { ...r.data, dd: 1 } })), false);
  }
  return merged + ids.length;
}
// Move all complaints of idea "lose" to idea "win", then remove "lose".
async function mergeInto(env, win, lose) {
  const ps = await sbGet(env, "col=eq.proof&data->>idea=eq." + lose + "&select=path,data");
  const pre = "proof/" + lose + "-";
  if (ps.length) await sbPut(env, ps.map((r) => ({ path: "proof/" + win + "-" + (r.path.startsWith(pre) ? r.path.slice(pre.length) : r.path.split("/").pop()), data: { ...r.data, idea: win } })), false);
  await sbDel(env, "col=eq.proof&data->>idea=eq." + lose);
  const w = await sbGet(env, "path=eq.ideas/" + win + "&select=data");
  if (w[0]) await sbPut(env, [{ path: "ideas/" + win, data: { ...w[0].data, merged: [...new Set([...(w[0].data.merged || []), lose])], cust: (+w[0].data.cust || 0) + ps.length } }], false);
  await sbDel(env, "path=eq.ideas/" + lose);
}

// ---- check old complaints: only keep the ones that really describe the problem (light) ----
async function audit(env) {
  const one = await sbGet(env, "col=eq.proof&data->>auto=eq.true&data->>chk=is.null&select=idea:data->>idea&limit=1");
  if (!one.length) return 0;
  const id = one[0].idea;
  const idea = await sbGet(env, "path=eq.ideas/" + id + "&select=t:data->>t,prob:data->>prob,sol:data->>sol");
  if (!idea.length) { await sbDel(env, "col=eq.proof&data->>auto=eq.true&data->>idea=eq." + id); return 1; } // idea is gone: its complaints go too
  const ps = await sbGet(env, "col=eq.proof&data->>idea=eq." + id + "&data->>chk=is.null&select=path,data&limit=40");
  const x = await ai(env, `Business idea: ${idea[0].t}. Problem: ${idea[0].prob}. Solution: ${idea[0].sol}
Below are online comments that were linked to this idea. For each one decide: does the person clearly describe THIS problem, or clearly want this kind of solution? Different words are fine. Compliments, thanks, jokes, general questions, advertising and off-topic comments are bad.
${ps.map((r, i) => i + ": " + String(r.data.x).slice(0, 240)).join("\n")}
Return JSON: {"ok":[numbers that fit],"bad":[numbers that do not fit]}`, { task: "check", light: true, max: 600 });
  const okSet = new Set((x.ok || []).map(Number));
  let bad = (x.bad || []).map(Number).filter((i) => ps[i] && !okSet.has(i));
  if (ps.length >= 10 && bad.length > ps.length * 0.7) { AIERR.push("check: AI wanted to remove " + bad.length + "/" + ps.length + " for " + id + ", skipped to be safe"); bad = []; }
  const badSet = new Set(bad);
  if (bad.length) await sbDel(env, inList(bad.map((i) => ps[i].path)));
  const keep = ps.filter((_, i) => !badSet.has(i));
  if (keep.length) await sbPut(env, keep.map((r) => ({ path: r.path, data: { ...r.data, chk: 1 } })), false);
  return ps.length;
}

// Turn ideas without a language into simple Dutch (light)
const NL_KEYS = ["t", "cat", "prob", "sol", "pitch", "gap", "gaps", "risk", "how", "skills", "price", "make", "sell", "explain", "buy", "time", "pt", "earn"];
async function dutchify(env) {
  const ideas = await sbGet(env, "col=eq.ideas&data->>lang=is.null&select=path,data&limit=2");
  if (!ideas.length) return 0;
  const src = ideas.map((r) => { const o = { id: r.path.split("/").pop() }; for (const k of NL_KEYS) if (r.data[k] !== undefined && r.data[k] !== "") o[k] = r.data[k]; return o; });
  const x = await ai(env, `${DUTCH}
Rewrite these business ideas in simple Dutch for a 19-year-old. Keep the same JSON keys, structure and numbers. Make titles short and clear (max 5 words). Keep brand and company names.
${JSON.stringify(src)}
Return JSON: {"ideas":[{"id":"...", ...same keys in Dutch}]}`, { task: "dutch", light: true, max: 6000 });
  const byId = Object.fromEntries((x.ideas || []).filter((o) => o && o.id).map((o) => [o.id, o]));
  const writes = [];
  for (const r of ideas) {
    const id = r.path.split("/").pop(), nl = byId[id];
    if (!nl) continue;
    const keep = {};
    for (const k of NL_KEYS) if (nl[k] !== undefined && nl[k] !== "") keep[k] = nl[k];
    writes.push({ path: r.path, data: { ...r.data, ...keep, lang: "nl", tr: null, nlv: null } });
  }
  if (writes.length) await sbPut(env, writes, false);
  return writes.length;
}

// Research with Google Search: real competitors with links and prices, market facts, sources. Only Gemini can search, so this waits when Gemini is resting.
async function research(env) {
  if (!env.GEMINI_API_KEY || coolOn("gemini")) return 0;
  const ideas = await sbGet(env, "col=eq.ideas&data->>auto=eq.true&data->>gap=not.is.null&data->research=is.null&select=path,data&limit=1");
  if (!ideas.length) return 0;
  const r0 = ideas[0], d = r0.data;
  const prompt = `${DUTCH}
Research this small business idea on the web for a young first-time founder.
Idea: ${d.t}. Problem: ${d.prob}. Solution: ${d.sol}.
Find REAL existing competitors (companies, shops or products that already offer this), with their website, price and a real weak spot from reviews. Also find facts that show demand (market size, search interest, sales numbers, review counts), with numbers when you can.
Answer ONLY with JSON: {"competitors":[{"n":"name","url":"https://...","pr":"price","weak":"weak spot"}],"market":"2-3 sentences with concrete numbers and where they come from","demand":["2-4 short facts that prove people want this"],"verdict":"one honest sentence: is this worth trying for a beginner, and why"}`;
  let out = null, sources = [], answered = false, n429 = 0, last = "";
  const models = ["gemini-3.5-flash", "gemini-flash-latest", "gemini-2.5-flash"];
  for (const model of models) {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + env.GEMINI_API_KEY, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }] }) });
    if (!r.ok) { last = r.status + " " + model; if (r.status === 429) n429++; if (r.status === 401 || r.status === 403) break; continue; }
    answered = true;
    const j = await r.json(), c = (j.candidates || [])[0] || {};
    const text = ((c.content || {}).parts || []).map((p) => p.text || "").join("");
    sources = (((c.groundingMetadata || {}).groundingChunks) || []).map((g) => g.web && { t: g.web.title, u: g.web.uri }).filter(Boolean).slice(0, 8);
    try { out = parse(text); } catch (e) { out = null; }
    if (out) break;
  }
  if (!answered) { if (n429 === models.length) COOL.gemini = Date.now() + 15 * 6e4; AIERR.push("research: " + last); return 0; } // try again later, do not mark as failed
  useAI("gemini");
  const res = out ? { ...out, sources, at: now() } : { failed: true, at: now() };
  const next = { ...d, research: res, nlv: null };
  if (out && Array.isArray(out.competitors) && out.competitors.length) next.comp = out.competitors.filter((x) => x && x.n).slice(0, 6);
  await sbPut(env, [{ path: r0.path, data: next }], false);
  return 1;
}
const DUTCH = "WRITE ALL TEXT IN SIMPLE DUTCH (Nederlands, B1-niveau): short sentences, everyday words, no jargon, no English words except brand names. Titles: max 5 words, plain Dutch, say exactly what it is (e.g. 'Bekers die niet omvallen', 'Organizer voor handbagage'). EXCEPTION: the field kw (search keyword) must stay in English, and keep the values of type (Product|Service|Digital), diff (Easy|Medium|Hard) and players.level (Low|Medium|High) in English.";

// Read new complaints: link them to ideas or make new ideas (light: Cloudflare first, 60 at a time; Gemini reads 200 at a time)
async function think(env) {
  const cfFirst = env.AI && !coolOn("cf");
  const items = await sbGet(env, "col=eq.inbox&data->>done=eq.false&select=path,data&order=updated_at.asc&limit=" + (cfFirst ? 60 : 200));
  if (!items.length) return { added: 0, ideas: 0, note: "nothing new to process" };
  const ideas = await sbGet(env, "col=eq.ideas&select=path,id:data->>id,t:data->>t,prob:data->>prob");
  const list = ideas.map((r) => ({ id: r.id || r.path.split("/").pop(), t: r.t, prob: String(r.prob || "").slice(0, 90) }));
  const num = Object.fromEntries(list.map((x, i) => [x.id, i]));
  const prompt = `${DUTCH}
You help young first-time founders find small business ideas from real complaints.
Existing ideas (number: title - problem):
${list.map((x, i) => i + ": " + x.t + " - " + x.prob).join("\n")}
New complaints (index: text):
${items.map((r, i) => i + ": " + (r.data.hint && num[r.data.hint] !== undefined ? "[found while searching for idea " + num[r.data.hint] + "] " : "") + String(r.data.x).slice(0, 260)).join("\n")}
Tasks:
1. Assign a complaint to an existing idea ONLY if the person clearly describes that exact problem or clearly wants that solution (different wording is fine). Compliments, questions without a problem, jokes and off-topic comments are NEVER assigned: skip them. When in doubt, skip. For each such complaint add {"c": complaint index, "idea": number of the existing idea, "intent": "Hot" if they ask for a solution or would pay, else "Warm", "solved": "Not solved" or "Partly solved", "why": short reason}.
2. NEVER create an idea that is the same as (or very close to) an existing idea: assign the complaints to that idea instead. If 2 or more complaints share a NEW problem that a young person could solve cheaply, create a new idea. STRONGLY prefer REAL PHYSICAL PRODUCTS a small company can make or source and sell (e.g. an improved gadget, accessory, organiser, clothing item, kit, refill, tool; made by hand, 3D-printed, print-on-demand or from a supplier like Alibaba), then simple local services. Digital ideas (apps, tools, software) are also fine, but make at least half of the new ideas physical products when the complaints allow it. Make the problem broad enough that many people share it. Create as many new ideas as the complaints support (up to 8 per batch). Prefer specific, concrete ideas over vague ones.
3. Ignore spam, jokes, politics, sexual or adult content, and complaints with no business opportunity. Ideas must be suitable for teenagers and young adults.
Return JSON: {"assign":[...], "new":[{"cs":[indexes], "idea":{"t":"short title","type":"Product|Service|Digital","cat":"one word","on":true,"prob":"problem in one sentence","sol":"solution in one sentence starting with You","pitch":"one sentence","price":"price text with €","cost":0,"hrs":0,"m":5,"e":5,"c":5,"trend":0,"kw":"2-3 word keyword","how":["4-5 short steps"],"buy":[["item",0]],"time":[["task",0]],"pt":[["partner type","what they do","how to find them"]],"comp":[{"n":"name","w":"platform","pr":"price","r":0,"rv":0,"weak":"weak spot"}],"earn":{"n":"who","w":"platform","rev":"estimate","how":"how estimated"},"players":{"n":0,"level":"Low|Medium|High","note":"one sentence: how you estimated how many already do this"},"gap":"the single best opening: what people ask for that competitors do not give, one sentence","gaps":["2-4 concrete openings"],"risk":"biggest risk in one sentence","skills":["2-4 skills"],"diff":"Easy|Medium|Hard","mo":0}}]}
Numbers: cost = realistic euros to start, hrs = hours per week, mo = realistic euros per month after 3 months for a beginner (be conservative), players.n = rough number of businesses or sellers already offering this online.`;
  const res = await ai(env, prompt, { task: "read complaints", light: true, max: 6000 });
  const writes = [];
  const proof = (r, idea, a) => ({ path: "proof/" + idea + "-" + r.path.split("/").pop(), data: { idea, p: r.data.p, k: r.data.k, u: r.data.u, x: r.data.x, n: r.data.n || "", s: r.data.s || 0, url: r.data.url || "", at: r.data.at || now(), solved: (a && a.solved) || "Not solved", why: (a && a.why) || "Found automatically", intent: (a && a.intent) || "Warm", example: false, auto: true, chk: 1 } });
  const ideaId = (v) => { if (typeof v === "number" || /^\d+$/.test(String(v))) return (list[+v] || {}).id; return num[v] !== undefined ? v : null; };
  for (const a of res.assign || []) { const r = items[a.c], id = ideaId(a.idea); if (r && id) writes.push(proof(r, id, a)); }
  let made = 0;
  for (const n of res.new || []) {
    const cs = [...new Set((n.cs || []).map(Number))].filter((i) => items[i]);
    if (cs.length < 2 || !n.idea || !n.idea.t) continue;
    const id = slug(n.idea.kw || n.idea.t);
    writes.push({ path: "ideas/" + id, data: { ...n.idea, id, cust: cs.length, order: 100 + made, example: false, auto: true, lang: "nl", created: now() } });
    cs.forEach((i) => writes.push(proof(items[i], id, null)));
    made++;
  }
  await sbPut(env, writes, false);
  await sbPut(env, items.map((r) => ({ path: r.path, data: { ...r.data, done: true } })), false);
  return { added: writes.length, ideas: made };
}

const STEPS = [
  ["Hacker News", hackerNews], ["Bluesky", bluesky], ["More for each idea", deepen], ["App Store", appStore], ["Stack Exchange", stackExchange],
  ["YouTube and user posts", async (env) => (await youtube(env)).concat(await wall(env))], ["AI", null], ["TikTok, TikTok Shop, Instagram, Reddit, X and YouTube", social], ["Mastodon", mastodon], ["Lemmy", lemmy], ["Reddit (free)", redditFree], ["GitHub", githubIssues],
];
const FREE = [0, 1, 2, 3, 4, 5, 8, 9, 11]; // Reddit (10) is left out: Reddit blocks all servers since 2026
const AI_STEP = 6, SOCIAL_STEP = 7;
async function runStep(env, n) {
  const [name, fn] = STEPS[n];
  if (!env.SB_SERVICE_KEY) return { step: name, error: "SB_SERVICE_KEY is not set in Cloudflare" };
  try {
    if (!fn) return { step: name, ...(await think(env)) };
    const rows = await fn(env);
    await sbPut(env, rows, true);
    return { step: name, found: rows.length };
  } catch (e) { return { step: name, error: String(e.message || e) }; }
}
async function isOwner(req, env) {
  const t = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
  if (!t || !env.OWNER_EMAIL) return false;
  const r = await fetch(SB + "/auth/v1/user", { headers: { apikey: PUB, Authorization: "Bearer " + t } });
  if (!r.ok) return false;
  return String((await r.json()).email || "").toLowerCase() === String(env.OWNER_EMAIL).toLowerCase();
}

// Secrets pasted on a phone often get a space, quote or line break. Clean them before use.
const KEYS = ["SB_SERVICE_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "YOUTUBE_API_KEY", "SOCIAVAULT_API_KEY", "OWNER_EMAIL", "AI_MODEL"];
function clean(env) {
  const e = Object.create(env);
  for (const k of KEYS) if (typeof env[k] === "string") e[k] = env[k].replace(/[^\x21-\x7e]/g, "").replace(/^["'`]+|["'`]+$/g, "").replace(/^(Bearer|x-api-key:?)/i, "");
  e.ASSETS = env.ASSETS;
  return e;
}
// ---- background run: works without the app open ---------------------------
const STATUS = "status/collector";
async function count(env, q) {
  const r = await fetch(SB + "/rest/v1/ir_docs?select=path&" + q, { method: "HEAD", headers: sbH(env, { Prefer: "count=exact" }) });
  const c = (r.headers.get("content-range") || "").split("/")[1];
  return +c || 0;
}
async function getStatus(env) { try { const r = await sbGet(env, "path=eq." + STATUS + "&select=data"); return (r[0] && r[0].data) || {}; } catch (e) { return {}; } }
// One background round (every 2 minutes). Every 3rd round (every 2nd in turbo) is an AI round; the other rounds collect from 2 sources.
// AI rounds do not collect, so a round stays under Cloudflare's 50 requests.
const loadAIState = (st) => { COOL = { ...(st.cool || {}) }; const day = new Date().toISOString().slice(0, 10); AIUSE = st.aiUse && st.aiUse.day === day ? { ...st.aiUse } : { day, gemini: 0, cf: 0, fail: 0 }; AIERR = []; };
async function background(env, opts = {}) {
  const st = await getStatus(env), t2 = Math.floor(Date.now() / 120000), log = [];
  loadAIState(st);
  const mark = (stage) => sbPut(env, [{ path: STATUS, data: { ...st, stage, stageAt: Date.now() } }], false).catch(() => {});
  const boost = opts.boost || (st.boostUntil && Date.now() < st.boostUntil);
  let aiTurn = opts.boost || t2 % (boost ? 2 : 3) === 0;
  const socialDue = env.SOCIAVAULT_API_KEY && ((opts.social && Date.now() - (st.lastSocial || 0) > 3 * 36e5) || (new Date().getUTCHours() === 7 && Date.now() - (st.lastSocial || 0) > 20 * 36e5));
  let found = 0;
  if (!aiTurn || opts.boost) {
    await mark("collecting");
    const steps = socialDue ? [SOCIAL_STEP] : opts.boost ? [FREE[t2 % FREE.length]] : [FREE[t2 % FREE.length], FREE[(t2 + 5) % FREE.length]]; // social uses many requests, so it gets the round alone
    for (const n of steps) { const r = await runStep(env, n); found += r.found || 0; log.push(r.step + ": " + (r.error ? "error " + r.error.slice(0, 60) : (r.found || 0))); }
    if (socialDue) aiTurn = false; // the social step used most of the 50 requests
  }
  let added = 0, made = 0;
  if (aiTurn) {
    await mark("ai");
    try { const r = await think(env); added = r.added || 0; made = r.ideas || 0; log.push("AI read: " + (r.note || added + " linked, " + made + " new ideas")); }
    catch (e) { if (!e.ai) AIERR.push("read complaints: " + String(e.message || e).slice(0, 150)); log.push("AI read: error"); }
    const jobs = [["Dutch", async () => (await dutchify(env)) || (await polish(env))], t2 % 2 ? ["Duplicates", () => merge(env)] : ["Check complaints", () => audit(env)], ["Extra info", async () => (await enrich(env)) || (await research(env))]];
    for (const [name, fn] of jobs) {
      try { log.push(name + ": " + (await fn())); }
      catch (e) { if (!e.ai) AIERR.push(name + ": " + String(e.message || e).slice(0, 150)); log.push(name + ": error"); }
    }
  }
  const left = await count(env, "col=eq.inbox&data->>done=eq.false");
  const total = await count(env, "col=eq.inbox");
  const next = { ...st, stage: "done", stageAt: Date.now(), lastRun: Date.now(), lastFound: found, lastAdded: added, lastIdeas: made, left, total, log, boost: !!boost, cool: COOL, aiUse: AIUSE };
  if (aiTurn) { next.aiErr = AIERR.join(" || ").slice(0, 700); next.aiAt = Date.now(); if (AIERR.length) next.aiErrAt = Date.now(); }
  if (socialDue && (!aiTurn || opts.boost)) next.lastSocial = Date.now();
  if (opts.boost) next.boostUntil = Date.now() + 60 * 6e4;
  await sbPut(env, [{ path: STATUS, data: next }], false);
  return next;
}

// ---- studio: the AI makes a website, name + logos, 10 TikToks and 10 ads for an idea ----------
const J = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json" } });
async function make(env, id, kind, notes) {
  const st = await getStatus(env);
  loadAIState(st);
  try { return await make2(env, id, kind, notes); }
  finally { if (AIERR.length) await sbPut(env, [{ path: STATUS, data: { ...(await getStatus(env)), aiErr: AIERR.join(" || ").slice(0, 700), aiErrAt: Date.now(), cool: COOL } }], false).catch(() => {}); }
}
async function make2(env, id, kind, notes) {
  const rows = await sbGet(env, "path=eq.ideas/" + id + "&select=data");
  const d = rows[0] && rows[0].data;
  if (!d) return { error: "idea not found" };
  const brandRow = await sbGet(env, "path=eq.made/" + id + "-brand&select=data");
  const brand = brandRow[0] && brandRow[0].data && brandRow[0].data.pick;
  const ctx = JSON.stringify({ idea: d.t, type: d.type, problem: d.prob, solution: d.sol, price: d.price, who: d.sell && d.sell.who, offer: d.sell && d.sell.offer, pitch: d.sell && d.sell.pitch, what: d.make && d.make.what, gaps: d.gaps, brand: brand || null, founder_choices: notes || null });
  const choiceRule = notes ? "IMPORTANT: founder_choices are the founder's own decisions (customer words, price, page link, etc.). Use them exactly where they apply." : "";
  let prompt = "";
  if (kind === "brand") prompt = `You are a branding expert. Business: ${ctx}
Make 5 short, catchy brand names (easy to say, English, ideally with a free .com or .shop) and 3 simple logos as clean SVG code (viewBox 0 0 200 200, flat, max 2 colors plus dark, no fonts that need loading, use simple shapes; the brand name may appear as <text> with font-family Arial).
${choiceRule}
Return JSON: {"names":[{"name":"","why":"one sentence","domain":"name.com"}],"logos":[{"for":"brand name","svg":"<svg ...>...</svg>","colors":["#hex","#hex"]}],"slogan":"short slogan"}`;
  if (kind === "tiktok") prompt = `You are a TikTok marketer for young founders. Business: ${ctx}
Make 10 different TikTok videos (15-40 seconds, faceless or selfie, filmable with a phone, no paid tools). Mix formats: problem/solution, POV, before/after, myth, list, reaction to a real complaint, behind the scenes, customer story, tutorial, trend.
Also give for each video a ready prompt for a FREE AI video tool (like Meta AI, Kling free, Hailuo or Google Gemini/Veo in the free app) that creates a 5-8 second vertical clip for it, and an image prompt for a thumbnail.
${choiceRule}
Return JSON: {"videos":[{"title":"","format":"","hook":"first 2 seconds, spoken or on screen","shots":["shot 1","shot 2","shot 3","shot 4"],"onscreen":"text on screen","caption":"","hashtags":"#a #b #c","cta":"what to do at the end","aiVideo":"prompt in English for a free AI video tool, vertical 9:16, describe scene, camera, mood","aiImage":"prompt in English for a thumbnail image"}]}`;
  if (kind === "ads") prompt = `You are a performance marketer. Business: ${ctx}
Make 10 ready-to-use ads for a tiny budget: 4 for TikTok/Instagram Reels, 3 for Instagram/Facebook feed, 2 for Google Search, 1 for Pinterest. Each must be different (pain, benefit, social proof, offer, curiosity, comparison).
${choiceRule}
Return JSON: {"ads":[{"platform":"","format":"","audience":"who to target and interests","headline":"","text":"primary text","cta":"button","visual":"exactly what the image or video shows","budget":"suggested daily budget in euros and how many days"}]}`;
  if (kind === "site") prompt = `You are a top web designer and copywriter. Build a COMPLETE, beautiful, modern, mobile-first one-page website that sells this to customers (not to founders). Business: ${ctx}
Requirements: one self-contained HTML file with inline CSS and a little vanilla JS, no external scripts; Google Font allowed via <link>. English copy written for the customer. Sections: sticky header with brand name, hero (headline in the customer's words, subline, button), the problem (3 short pain points), the solution / product (what they get, how it works in 3 steps), benefits, launch offer with price and a "first 10 customers" discount, FAQ (5 questions), final call to action, footer. Include an order/signup form with name, email and message that POSTs JSON {name,email,message} with fetch to "/api/lead?site=${id}" and shows a thank-you message. Use the brand name if given, otherwise invent a short one. Tasteful colors, good spacing, big readable type, rounded corners, subtle shadows. No fake reviews or fake numbers.
${choiceRule}
Return ONLY the complete HTML document, starting with <!DOCTYPE html> and ending with </html>. No JSON, no explanation.`;
  if (kind === "leads") {
    const ev = (await sbGet(env, "col=eq.proof&data->>idea=eq." + encodeURIComponent(id) + "&data->>example=eq.false&select=data&order=updated_at.desc&limit=60")).map((r) => r.data).filter((p) => p.url).slice(0, 50);
    if (!ev.length) return { error: "no complaints with a link yet" };
    const x = await ai(env, `You help a young founder reply to real people who complained online. Business: ${ctx}
${choiceRule}
For each complaint write a short, friendly, personal reply in the SAME language as the complaint (mostly English). Refer to what they said, say you are building something that fixes it, offer the launch deal if there is one, ask if they want details. Max 3 sentences, no hard selling, no links unless founder_choices has a page link. Also rate 1-3 how likely they are to buy (3 = asks for a solution or would pay).
Complaints (index: platform: text):
${ev.map((p, i) => i + ": " + p.p + ": " + String(p.x).slice(0, 240)).join("\n")}
Return JSON: {"people":[{"i":0,"msg":"...","score":1}]}`, { task: "studio leads", max: 6000 });
    const people = (x.people || []).filter((q) => ev[q.i]).map((q) => ({ msg: q.msg, score: q.score || 1, p: ev[q.i].p, x: ev[q.i].x, url: ev[q.i].url, at: ev[q.i].at })).sort((a, b) => b.score - a.score);
    const doc = { people, kind, idea: id, at: now() };
    await sbPut(env, [{ path: "made/" + id + "-leads", data: doc }], false);
    return doc;
  }
  if (!prompt) return { error: "unknown kind" };
  const out = kind === "site" ? { html: await ai(env, prompt, { task: "studio site", raw: true, big: true, max: 8000 }) } : await ai(env, prompt, { task: "studio " + kind, max: 6000 });
  if (kind === "brand" && out.names && out.names[0]) out.pick = { name: out.names[0].name, slogan: out.slogan || "" };
  const doc = { ...out, kind, idea: id, at: now() };
  await sbPut(env, [{ path: "made/" + id + "-" + kind, data: doc }], false);
  return doc;
}

// ---- product pictures: made once by AI, then kept in Cloudflare's cache ---------
async function ideaImage(req, env, ctx, id, v) {
  const cache = caches.default, key = new Request("https://img.idearadar/" + encodeURIComponent(id) + "/" + v + "/a");
  const hit = await cache.match(key);
  if (hit) return hit;
  if (!env.GEMINI_API_KEY) return new Response("GEMINI_API_KEY missing", { status: 404 });
  if (!/^[a-z0-9-]{3,80}$/.test(id)) return new Response("bad id", { status: 404 });
  const rows = await sbGet(env, "path=eq.ideas/" + id + "&select=data");
  const d = rows[0] && rows[0].data;
  if (!d) return new Response("idea not found", { status: 404 });
  const what = (d.make && d.make.what) || d.sol || d.t;
  const prompt = d.type === "Product"
    ? (v === 1 ? `Realistic product photo of a new product: ${d.t}. ${what}. Studio lighting, plain light background, the product clearly visible, no text, no logos, no people's faces.` : `Realistic photo of a young person using this product in daily life: ${d.t}. ${what}. Natural light, no text, no logos.`)
    : (v === 1 ? `Simple, clear illustration that explains this small business: ${d.t}. ${what}. Friendly flat style, no text.` : `Realistic photo of a young entrepreneur doing this work for a customer: ${d.t}. ${what}. Natural light, no text, no logos.`);
  const errs = [];
  for (const model of ["gemini-3.1-flash-image", "gemini-3.1-flash-lite-image", "gemini-2.5-flash-image"]) {
    try {
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + env.GEMINI_API_KEY, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ["IMAGE"] } }) });
      if (!r.ok) { errs.push(model + " " + r.status + " " + (await r.text()).slice(0, 160)); continue; }
      const j = await r.json();
      const part = ((((j.candidates || [])[0] || {}).content || {}).parts || []).find((p) => p.inlineData || p.inline_data);
      const inl = part && (part.inlineData || part.inline_data);
      if (!inl) { errs.push(model + " no image in answer"); continue; }
      const bin = Uint8Array.fromBase64 ? Uint8Array.fromBase64(inl.data) : Uint8Array.from(atob(inl.data), (c) => c.charCodeAt(0));
      const res = new Response(bin, { headers: { "content-type": inl.mimeType || inl.mime_type || "image/png", "cache-control": "public, max-age=2592000" } });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch (e) { errs.push(model + " " + e.message); }
  }
  return new Response(errs.join(" | ") || "no image", { status: 404 });
}

export default {
  async fetch(req, env0, ctx) {
    const env = clean(env0);
    const u = new URL(req.url);
    if (u.pathname === "/api/status") {
      const st = await getStatus(env);
      return J({ stage: st.stage || "", stageAt: st.stageAt ? new Date(st.stageAt).toISOString() : null, lastRun: st.lastRun ? new Date(st.lastRun).toISOString() : null, left: st.left, total: st.total, lastFound: st.lastFound, lastAdded: st.lastAdded, aiErr: st.aiErr || "", aiErrAt: st.aiErrAt ? new Date(st.aiErrAt).toISOString() : null, aiUse: st.aiUse || {}, aiRest: Object.fromEntries(Object.entries(st.cool || {}).filter(([, v]) => v > Date.now()).map(([k, v]) => [k, new Date(v).toISOString()])), log: st.log || [] });
    }
    if (u.pathname.startsWith("/site/")) {
      const id = decodeURIComponent(u.pathname.slice(6)).replace(/[^a-z0-9-]/g, "");
      const r = await sbGet(env, "path=eq.made/" + id + "-site&select=data");
      const html = r[0] && r[0].data && r[0].data.html;
      return new Response(html || "<h1>Not made yet</h1>", { status: html ? 200 : 404, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (u.pathname === "/api/lead" && req.method === "POST") {
      const site = (u.searchParams.get("site") || "").replace(/[^a-z0-9-]/g, "").slice(0, 80);
      let b = {}; try { b = await req.json(); } catch (e) {}
      const clean = (v) => String(v || "").slice(0, 1000);
      if (!site || !b.email) return J({ error: "missing" }, 400);
      await sbPut(env, [{ path: "leads/" + site + "-" + Date.now(), data: { site, name: clean(b.name), email: clean(b.email), message: clean(b.message), at: now() } }], false);
      return J({ ok: true });
    }
    if (u.pathname === "/api/make" && req.method === "POST") {
      if (!(await isOwner(req, env))) return J({ error: "Not allowed" }, 403);
      const id = (u.searchParams.get("id") || "").replace(/[^a-z0-9-]/g, "");
      let body = {}; try { body = await req.json(); } catch (e) {}
      try { return J(await make(env, id, u.searchParams.get("kind"), body.notes || null)); } catch (e) { return J({ error: String(e.message || e).slice(0, 300) }); }
    }
    if (u.pathname.startsWith("/img/")) return ideaImage(req, env, ctx, decodeURIComponent(u.pathname.slice(5)), u.searchParams.get("v") === "2" ? 2 : 1);
    if (u.pathname === "/api/collect") {
      if (req.method !== "POST") return new Response("POST only", { status: 405 });
      if (!(await isOwner(req, env))) return new Response(JSON.stringify({ error: "Not allowed. Is OWNER_EMAIL set in Cloudflare?" }), { status: 403, headers: { "content-type": "application/json" } });
      if (u.searchParams.get("step") === "boost") return new Response(JSON.stringify(await background(env, { boost: true, social: true })), { headers: { "content-type": "application/json" } });
      const n = Math.max(0, Math.min(STEPS.length - 1, +u.searchParams.get("step") || 0));
      return new Response(JSON.stringify(await runStep(env, n)), { headers: { "content-type": "application/json" } });
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(evt, env0, ctx) {
    const env = clean(env0);
    // Every 5 minutes, also when nobody has the app open. "Collect now" turns on boost mode for 1 hour (2 sources per round).
    ctx.waitUntil(background(env).catch((e) => console.log("background", e.message)));
  },
};
