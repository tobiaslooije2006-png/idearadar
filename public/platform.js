/* IdeaRadar platform layer.
   Gives the app the same `claude.use(...)` interface it had inside Claude, but backed by Supabase:
   db (documents in table ir_docs), user (Supabase login) and sample (AI via the "coach" function).
   No secret keys here: the publishable key is meant to be public; row-level security protects the data. */
(function () {
  const CFG = window.IR_CONFIG;
  const sb = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true } });
  const parent = (p) => p.split('/').slice(0, -1).join('/');
  const last = (p) => p.split('/').pop();
  let session = null;
  const ready = sb.auth.getSession().then(({ data }) => { session = data.session; });
  sb.auth.onAuthStateChange((_e, s) => { session = s; });

  const snapOf = (rows) => ({ docs: rows.map((r) => ({ id: last(r.path), data: () => r.data })), metadata: { fromCache: false } });
  const subs = {};
  // Supabase gives at most 1000 rows per request, so read big lists in pages of 1000.
  async function fetchCol(col) {
    const out = [];
    for (let from = 0; from < 50000; from += 1000) {
      const { data, error } = await sb.from('ir_docs').select('path,data').eq('col', col).order('path').range(from, from + 999);
      if (error) throw error;
      out.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    return out;
  }
  // Many changes can arrive at once (the collector writes hundreds of rows). Reload each list at most once every 5 seconds.
  const timers = {}, lastRun = {};
  function refresh(col) {
    if (!subs[col] || !subs[col].length || timers[col]) return;
    const wait = Math.max(1500, 5000 - (Date.now() - (lastRun[col] || 0)));
    timers[col] = setTimeout(() => { timers[col] = null; lastRun[col] = Date.now(); load(col); }, wait);
  }
  async function load(col) {
    const list = subs[col]; if (!list || !list.length) return;
    try { const rows = await fetchCol(col); list.forEach(([cb]) => cb(snapOf(rows))); }
    catch (e) { list.forEach(([, err]) => err && err(e)); }
  }
  let channel = null;
  function listen() {
    if (channel) return;
    channel = sb.channel('ir_docs_all').on('postgres_changes', { event: '*', schema: 'public', table: 'ir_docs' }, (p) => {
      const col = (p.new && p.new.col) || (p.old && p.old.col);
      if (col) refresh(col); else Object.keys(subs).forEach(refresh);
    }).subscribe();
    setInterval(() => Object.keys(subs).forEach(refresh), 120000); // fallback if realtime is off
  }

  const db = {
    async count(col, notDone) {
      let q = sb.from('ir_docs').select('path', { count: 'exact', head: true }).eq('col', col);
      if (notDone) q = q.eq('data->>done', 'false');
      const { count, error } = await q; if (error) throw error; return count || 0;
    },
    collection(col) {
      return {
        onSnapshot(cb, err) {
          (subs[col] = subs[col] || []).push([cb, err]);
          fetchCol(col).then((rows) => cb(snapOf(rows)), (e) => err && err(e));
          lastRun[col] = Date.now();
          listen();
          return () => { subs[col] = subs[col].filter((x) => x[0] !== cb); };
        },
      };
    },
    doc(path) {
      const col = parent(path);
      return {
        async get() {
          const { data, error } = await sb.from('ir_docs').select('data').eq('path', path).maybeSingle();
          if (error) throw error;
          return { exists: !!data, data: () => (data ? data.data : undefined) };
        },
        async set(d) {
          const { error } = await sb.from('ir_docs').upsert({ path, col, data: d, updated_at: new Date().toISOString() });
          if (error) throw error; refresh(col);
        },
        async update(d) {
          const cur = await this.get();
          if (!cur.exists) throw new Error('not found');
          await this.set({ ...cur.data(), ...d });
        },
        async delete() {
          const { error } = await sb.from('ir_docs').delete().eq('path', path);
          if (error) throw error; refresh(col);
        },
      };
    },
  };

  const owners = (CFG.owners || []).map((x) => x.toLowerCase());
  const user = {
    async id() { await ready; return session ? session.user.id : 'me'; },
    async email() { await ready; return session ? session.user.email : ''; },
    async isOwner() { await ready; return !!session && owners.includes((session.user.email || '').toLowerCase()); },
    async canEdit() { return this.isOwner(); },
    async signedIn() { await ready; return !!session; },
  };

  async function ask(prompt) {
    const { data, error } = await sb.functions.invoke('coach', { body: { prompt: String(prompt).slice(0, 60000), json: true } });
    if (error) { const e = new Error('AI unavailable'); e.code = 'model_unavailable'; throw e; }
    if (data && data.error) { const e = new Error(data.error); e.code = data.error === 'daily_limit' ? 'rate_limited' : data.error; throw e; }
    return { text: (data && data.text) || '' };
  }
  const sample = Object.assign(ask, {
    async json(prompt) {
      const r = await ask(prompt);
      const t = r.text.replace(/^```(json)?/i, '').replace(/```$/, '').trim();
      return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    },
  });

  window.IR_AUTH = {
    async signIn(email, password) { const { error } = await sb.auth.signInWithPassword({ email, password }); if (error) throw error; },
    async signUp(email, password) { const { data, error } = await sb.auth.signUp({ email, password }); if (error) throw error; return !!data.session; },
    async signOut() { await sb.auth.signOut(); },
    async token() { const { data } = await sb.auth.getSession(); return data.session ? data.session.access_token : ''; },
    async reset(email) { const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin }); if (error) throw error; },
  };
  window.claude = {
    use: async (n) => {
      await ready;
      if (n === 'db') return db;
      if (n === 'user') return user;
      if (n === 'sample') return (await user.isOwner()) ? sample : null;
      return null;
    },
  };
})();
