// YouTube без російського контенту - логіка на сторінках YouTube.
// Стрічка: знаходить відео з російською назвою, перевіряє канал і, якщо він не
// український, ховає відео й натискає «Не рекомендувати канал».
// Shorts: те саме для відкритого шортсу (плюс мова звуку з плеєра), після чого гортає до наступного.
(function () {
  'use strict';
  if (window.__ytcfActive) return;
  window.__ytcfActive = true;

  const VERSION = '2.2.0';
  const DEFAULTS = { enabled: true, mode: 'block', whitelist: [], dailyLimit: 150, shorts: true };
  const CACHE_DAYS = 30;
  const CACHE_VER = 3; // змінюється, коли змінюється набір даних про канал
  const REBLOCK_DAYS = 7; // не натискати «Не рекомендувати» на той самий канал частіше
  let settings = { ...DEFAULTS };
  let alive = true;

  const ITEM_SELECTORS = [
    'ytd-rich-item-renderer',
    'ytd-compact-video-renderer',
    'ytd-video-renderer',
    'ytd-grid-video-renderer',
    'yt-lockup-view-model',
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2'
  ].join(',');
  const TITLE_SELECTORS = ['#video-title', 'a#video-title-link', 'h3[title]', 'h3'];
  const CHANNEL_LINK = 'a[href^="/@"], a[href^="/channel/"]';
  const VIDEO_LINK = 'a[href*="/watch?v="], a[href^="/shorts/"]';

  const POPUPS = ['yt-contextual-sheet-layout', 'yt-sheet-view-model', 'ytd-popup-container', 'tp-yt-iron-dropdown'];
  const MENU_ITEMS = ['yt-list-item-view-model', 'ytd-menu-service-item-renderer', 'tp-yt-paper-item', '[role="menuitem"]'];
  const MENU_ITEM_SELECTOR = POPUPS.map((p) => MENU_ITEMS.map((i) => p + ' ' + i).join(',')).join(',');
  const MENU_BUTTON_RE = /інші дії|more actions|action menu|другие действия|ещё|еще/i;
  const DONT_RECOMMEND_RE = /don.?t recommend (this )?channel|не рекомендувати (цей )?канал|не рекомендовать (этот )?канал/i;
  const NOT_INTERESTED_RE = /not interested|не цікавить|не интересует|не интересно/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);
  const today = () => new Date().toLocaleDateString('sv'); // місцева дата РРРР-ММ-ДД

  // ---------- сховище ----------

  function die() {
    // розширення оновили або вимкнули, а сторінка лишилась відкрита
    alive = false;
    clearInterval(shortTimer);
    if (observer) observer.disconnect();
  }
  async function storeGet(keys) {
    try { return await chrome.storage.local.get(keys); } catch (e) { die(); return {}; }
  }
  async function storeSet(obj) {
    try { await chrome.storage.local.set(obj); } catch (e) { die(); }
  }

  let blockedCh = {}; // канал -> коли натиснули «Не рекомендувати»
  async function loadState() {
    const stored = await storeGet(['settings', 'blockedCh']);
    settings = { ...DEFAULTS, ...(stored.settings || {}) };
    blockedCh = stored.blockedCh || {};
  }

  // Канали, на які Сергій підписаний, не чіпаємо ніколи. Список беремо зі сторінки
  // «Усі підписки» раз на 12 годин; на сторінці він є лише після входу в акаунт.
  const SUBS_HOURS = 12;
  let subs = new Set();
  async function loadSubs() {
    const stored = (await storeGet('subs')).subs;
    if (stored && Date.now() - stored.ts < SUBS_HOURS * 36e5) {
      subs = new Set(stored.list);
      return;
    }
    try {
      const res = await fetch('/feed/channels', { credentials: 'include' });
      if (!res.ok) throw new Error('підписки ' + res.status);
      const html = await res.text();
      const list = new Set();
      for (const m of html.matchAll(/"canonicalBaseUrl":"(\/@[^"]+)"/g)) {
        const k = channelKey(m[1]);
        if (k) list.add(k);
      }
      for (const m of html.matchAll(/"channelRenderer":\{"channelId":"(UC[\w-]{22})"/g)) {
        list.add('/channel/' + m[1].toLowerCase());
      }
      subs = list;
      await storeSet({ subs: { ts: Date.now(), list: [...list] } });
    } catch (e) {
      if (stored) subs = new Set(stored.list);
    }
  }
  function subscribed(key) {
    if (!key) return false;
    if (subs.has(key)) return true;
    // запасний варіант: підписки, які видно в бічному меню
    return [...document.querySelectorAll('ytd-guide-entry-renderer a[href^="/@"], ytd-guide-entry-renderer a[href^="/channel/"]')]
      .some((a) => channelKey(a.getAttribute('href')) === key);
  }

  // записи йдуть по черзі, щоб паралельні дії не затирали одна одну
  let writeChain = Promise.resolve();
  const logged = new Set();
  function logAction(entry, action) {
    const key = action + ':' + (entry.vid || entry.title);
    if (logged.has(key)) return writeChain;
    logged.add(key);
    writeChain = writeChain.then(async () => {
      const { stats, log = [] } = await storeGet(['stats', 'log']);
      const st = stats && stats.date === today() ? stats : { date: today(), count: 0, hidden: 0 };
      if (action === 'blocked') st.count++;
      else st.hidden++;
      log.unshift({ ...entry, action, time: Date.now() });
      const patch = { stats: st, log: log.slice(0, 300) };
      if (action === 'blocked' && entry.path) {
        blockedCh[entry.path] = Date.now();
        patch.blockedCh = blockedCh;
      }
      await storeSet(patch);
    }).catch(() => {});
    return writeChain;
  }
  async function blockedToday() {
    const { stats } = await storeGet('stats');
    return stats && stats.date === today() ? stats.count : 0;
  }
  const recentlyBlocked = (path) => !!path && Date.now() - (blockedCh[path] || 0) < REBLOCK_DAYS * 864e5;

  // ---------- мережа: не частіше, ніж треба ----------

  function limiter(minMs, maxMs) {
    let chain = Promise.resolve();
    let last = 0;
    return (fn) => {
      const run = chain.then(async () => {
        const wait = last + rand(minMs, maxMs) - Date.now();
        if (wait > 0) await sleep(wait);
        try { return await fn(); } finally { last = Date.now(); }
      });
      chain = run.catch(() => {});
      return run;
    };
  }
  const channelLimiter = limiter(900, 1500);
  const videoLimiter = limiter(60, 160);
  // Shorts: канали наступних шортсів перевіряємо наперед, тож паузи коротші
  const aheadLimiter = limiter(250, 500);

  // Картки в бічній колонці та на полиці Shorts не мають посилання на канал.
  // Канал і повну назву беремо з oEmbed - це маленький запит.
  const videoCache = new Map();
  function videoMeta(vid) {
    if (!videoCache.has(vid)) {
      videoCache.set(vid, videoLimiter(async () => {
        const url = '/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + vid);
        const res = await fetch(url, { credentials: 'omit' });
        if (!res.ok) return null;
        const j = await res.json();
        let raw = '';
        try { raw = new URL(j.author_url).pathname; } catch (e) { /* без каналу */ }
        return { title: j.title || '', name: j.author_name || '', raw };
      }).catch(() => null));
    }
    return videoCache.get(vid);
  }

  // ---------- дані каналу ----------

  function channelKey(raw) {
    if (!raw) return null;
    const m = raw.match(/^\/(@[^/?#]+|channel\/[^/?#]+)/);
    if (!m) return null;
    let p = m[1];
    try { p = decodeURIComponent(p); } catch (e) { /* лишаємо як є */ }
    return '/' + p.toLowerCase();
  }
  function channelRaw(raw) {
    const m = (raw || '').match(/^\/(@[^/?#]+|channel\/[^/?#]+)/);
    return m ? '/' + m[1] : null;
  }

  let clientVer = null;
  function clientVersion() {
    if (!clientVer) {
      for (const s of document.scripts) {
        const m = (s.textContent || '').match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/);
        if (m) { clientVer = m[1]; break; }
      }
    }
    return clientVer || '2.20261201.00.00';
  }

  async function innertube(endpoint, body) {
    const res = await fetch('/youtubei/v1/' + endpoint + '?prettyPrint=false', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'omit',
      body: JSON.stringify({
        // англійською, щоб країна приходила як «Russia», а не місцевою назвою
        context: { client: { clientName: 'WEB', clientVersion: clientVersion(), hl: 'en', gl: 'US' } },
        ...body
      })
    });
    if (!res.ok) throw new Error(endpoint + ' ' + res.status);
    return res.json();
  }

  function deepFind(obj, key) {
    if (!obj || typeof obj !== 'object') return undefined;
    if (obj[key] !== undefined) return obj[key];
    for (const k in obj) {
      const r = deepFind(obj[k], key);
      if (r !== undefined) return r;
    }
    return undefined;
  }

  // Основний шлях: внутрішній API YouTube (у 5-10 разів легший за HTML сторінки каналу)
  // і вкладка «Про канал» - звідти країна та посилання.
  async function fetchChannelApi(raw, channelId) {
    let id = channelId || (raw.match(/^\/channel\/([^/?#]+)/) || [])[1];
    if (!id) {
      const r = await innertube('navigation/resolve_url', { url: 'https://www.youtube.com' + raw });
      id = r && r.endpoint && r.endpoint.browseEndpoint && r.endpoint.browseEndpoint.browseId;
    }
    if (!id) throw new Error('канал не знайдено');
    const page = await innertube('browse', { browseId: id });
    const meta = page && page.metadata && page.metadata.channelMetadataRenderer;
    if (!meta) throw new Error('немає даних каналу');
    const info = {
      title: meta.title || '',
      description: meta.description || '',
      keywords: meta.keywords || '',
      country: '',
      links: ''
    };
    try {
      const cont = deepFind(page.header, 'continuationCommand');
      if (cont && cont.token) {
        const about = deepFind(await innertube('browse', { continuation: cont.token }), 'aboutChannelViewModel');
        if (about) {
          info.country = about.country || '';
          if ((about.description || '').length > info.description.length) info.description = about.description;
          info.links = (about.links || []).map((l) => {
            const v = l.channelExternalLinkViewModel || {};
            return [(v.title || {}).content, (v.link || {}).content].filter(Boolean).join(' ');
          }).join('\n');
        }
      }
    } catch (e) { /* «Про канал» недоступне - працюємо з описом і ключовими словами */ }
    return info;
  }

  // Запасний шлях: HTML сторінки каналу
  async function fetchChannelHtml(raw) {
    const res = await fetch('https://www.youtube.com' + raw, { credentials: 'omit' });
    if (!res.ok) throw new Error('сторінка каналу ' + res.status);
    const html = await res.text();
    const info = { title: '', description: '', keywords: '', country: '', links: '' };
    const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
    if (m) {
      try {
        const meta = JSON.parse(m[1]).metadata.channelMetadataRenderer;
        info.title = meta.title || '';
        info.description = meta.description || '';
        info.keywords = meta.keywords || '';
      } catch (e) { /* формат змінився - беремо meta-теги */ }
    }
    const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    if (!info.description) {
      const d = html.match(/<meta name="description" content="([^"]*)"/);
      if (d) info.description = unescape(d[1]);
    }
    if (!info.keywords) {
      const k = html.match(/<meta name="keywords" content="([^"]*)"/);
      if (k) info.keywords = unescape(k[1]);
    }
    if (!info.description && !info.keywords && !m) throw new Error('порожня сторінка каналу');
    return info;
  }

  const memCache = new Map();
  const pending = new Map();
  // opts.speed: 'feed' (типово, з паузами), 'ahead' (Shorts наперед), 'now' (відкритий шортс, без черги)
  // opts.channelId: якщо відомий, економить запит resolve_url
  function getChannelInfo(key, raw, opts) {
    opts = opts || {};
    if (!key) return Promise.resolve(null);
    if (memCache.has(key)) return Promise.resolve(memCache.get(key));
    const now = opts.speed === 'now';
    const cur = pending.get(key);
    if (cur && (cur.now || !now)) return cur.p; // терміновий запит не чекає в черзі за звичайним
    const p = (async () => {
      const storeKey = 'ch:' + key;
      const stored = (await storeGet(storeKey))[storeKey];
      if (stored && stored.v === CACHE_VER && Date.now() - stored.ts < CACHE_DAYS * 864e5) {
        memCache.set(key, stored.info);
        return stored.info;
      }
      if (memCache.has(key)) return memCache.get(key);
      const load = async () => {
        if (memCache.has(key)) return memCache.get(key);
        try { return await fetchChannelApi(raw, opts.channelId); } catch (e) { /* пробуємо HTML */ }
        try { return await fetchChannelHtml(raw); } catch (e) { return null; }
      };
      const info = now ? await load() : await (opts.speed === 'ahead' ? aheadLimiter : channelLimiter)(load);
      if (info && !memCache.has(key)) {
        memCache.set(key, info);
        storeSet({ [storeKey]: { info, ts: Date.now(), v: CACHE_VER } });
      }
      return info; // невдачу не кешуємо - спробуємо наступного разу
    })();
    const rec = { p, now };
    pending.set(key, rec);
    p.finally(() => { if (pending.get(key) === rec) pending.delete(key); });
    return p;
  }

  // ---------- спільне ----------

  function pickText(el, selectors) {
    for (const s of selectors) {
      const n = el.querySelector(s);
      const t = n && (n.getAttribute('title') || n.textContent || '').trim();
      if (t) return t;
    }
    return '';
  }

  function whitelisted(channelName, key) {
    const hay = ((channelName || '') + ' ' + (key || '')).toLowerCase();
    return settings.whitelist.some((w) => {
      w = (w || '').toLowerCase().trim().replace(/^https?:\/\/(www\.)?youtube\.com/, '');
      return w && hay.includes(w);
    });
  }

  // Де що робимо:
  // 'full'   - головна і сторінка відео: ховаємо + «Не рекомендувати канал»
  // 'hide'   - пошук, тренди, хештеги: лише ховаємо
  // 'shorts' - плеєр Shorts
  // 'off'    - сторінки каналів, підписки, історія, плейлисти: не чіпаємо
  function pageMode() {
    const p = location.pathname;
    if (/^\/(@|channel\/|c\/|user\/)/.test(p)) return 'off';
    if (/^\/(feed\/(subscriptions|history|library|you|playlists|channels|downloads|courses)|playlist|account|premium|paid_memberships)/.test(p)) return 'off';
    if (p.startsWith('/shorts/')) return 'shorts';
    if (p === '/' || p.startsWith('/watch')) return 'full';
    return 'hide';
  }

  // Рішення щодо відео. raw - шлях каналу з посилання (може бути порожнім).
  // opts: lang - мова звуку з плеєра Shorts; speed, channelId - див. getChannelInfo
  async function verdict(vid, title, channelName, raw, onCandidate, opts) {
    opts = opts || {};
    let cls = YTCF.classifyVideo(title, channelName, opts.lang);
    if (cls === 'no') return { action: 'skip' };
    if (cls === 'ru' && onCandidate) onCandidate();
    if (!channelRaw(raw) && vid) {
      const meta = await videoMeta(vid);
      if (meta) {
        raw = meta.raw;
        channelName = channelName || meta.name;
        if (meta.title) title = meta.title; // у картці назва може бути обрізана
        cls = YTCF.classifyVideo(title, channelName, opts.lang);
        if (cls === 'no') return { action: 'skip' };
      }
    }
    const key = channelKey(raw);
    const out = { channel: channelName, path: key, title, vid };
    if (whitelisted(channelName, key)) return { ...out, action: 'skip', reason: 'білий список' };
    if (subscribed(key)) return { ...out, action: 'skip', reason: 'підписка' };
    const info = key ? await getChannelInfo(key, channelRaw(raw), opts) : null;
    if (!out.channel && info && info.title) out.channel = info.title;
    return { ...out, ...YTCF.decide(title, channelName, info, opts.lang) };
  }

  // ---------- меню «Не рекомендувати канал» ----------

  function visibleMenuItems() {
    return [...document.querySelectorAll(MENU_ITEM_SELECTOR)].filter((it) => it.offsetParent !== null);
  }

  async function closeMenu(menuButton) {
    if (!visibleMenuItems().length) return;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
    for (let i = 0; i < 6 && visibleMenuItems().length; i++) await sleep(50);
    if (visibleMenuItems().length && menuButton) {
      menuButton.click();
      await sleep(200);
    }
  }

  // Повертає 'channel' («Не рекомендувати канал»), 'video' («Не цікавить») або false
  async function clickDontRecommend(menuButton) {
    if (!menuButton) return false;
    document.documentElement.classList.add('ytcf-acting'); // меню не блимає перед очима
    try {
      await closeMenu(null);
      menuButton.click();
      let found = null;
      let kind = false;
      // меню відкривається за 50-300 мс; перевіряємо кожні 40 мс, щонайдовше 1,8 с
      let since = 0; // скільки перевірок поспіль меню вже видно
      for (let i = 0; i < 45 && !found; i++) {
        await sleep(40);
        const items = visibleMenuItems();
        found = items.find((it) => DONT_RECOMMEND_RE.test(it.textContent || ''));
        if (found) kind = 'channel';
        since = items.length ? since + 1 : 0;
        // «Не цікавить» - лише якщо меню вже повністю відкрилось (видно 0,4 с), а потрібного пункту немає
        if (!found && since >= 10) {
          found = items.find((it) => NOT_INTERESTED_RE.test(it.textContent || ''));
          if (found) kind = 'video';
        }
      }
      if (!found) {
        await closeMenu(menuButton);
        return false;
      }
      (found.querySelector('button, a, [role="menuitem"], [role="option"]') || found).click();
      await sleep(120);
      return kind;
    } finally {
      document.documentElement.classList.remove('ytcf-acting');
    }
  }

  function menuButtonIn(el) {
    const buttons = [...el.querySelectorAll('button')];
    const labelled = buttons.filter((b) => MENU_BUTTON_RE.test(b.getAttribute('aria-label') || ''));
    if (labelled.length) return labelled[labelled.length - 1];
    return el.querySelector('#menu button, yt-icon-button button, button-view-model button');
  }

  // ---------- стрічка ----------

  // YouTube перевикористовує ті самі елементи під інші відео, тому стан прив'язуємо
  // до пари «елемент + id відео» і повертаємо елемент до норми, коли відео змінилось.
  const state = new WeakMap();
  const touched = new Set();
  const actionQueue = [];
  let acting = false;

  function setStyle(el, prop, value) {
    if (value) {
      el.style.setProperty(prop, value, 'important');
      touched.add(el);
    } else {
      el.style.removeProperty(prop);
    }
  }
  const dim = (el) => setStyle(el, 'opacity', '0.15');
  const undim = (el) => setStyle(el, 'opacity', '');
  // полиця (наприклад «YouTube Shorts»), у якій лежить картка
  function shelfOf(el) {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (/shelf/i.test(p.tagName)) return p;
    }
    return null;
  }
  function hide(el) {
    undim(el);
    setStyle(el, 'display', 'none');
    // якщо на полиці сховано все - ховаємо й саму полицю, щоб не лишався порожній заголовок
    const shelf = shelfOf(el);
    if (!shelf) return;
    const items = [...shelf.querySelectorAll(ITEM_SELECTORS)].filter((i) => shelfOf(i) === shelf);
    const visible = items.filter((i) => !i.closest('[style*="display: none"]'));
    if (items.length && !visible.length) setStyle(shelf, 'display', 'none');
  }
  function restore(el) {
    setStyle(el, 'opacity', '');
    setStyle(el, 'display', '');
    touched.delete(el);
    const shelf = shelfOf(el);
    if (shelf && touched.has(shelf)) restore(shelf);
  }
  function resetAll() {
    for (const el of [...touched]) {
      restore(el);
      state.delete(el);
    }
    actionQueue.length = 0;
    schedule();
  }

  function readCard(el) {
    const a = el.querySelector(VIDEO_LINK);
    if (!a) return null;
    const href = a.getAttribute('href') || '';
    const m = href.match(/[?&]v=([\w-]{6,})/) || href.match(/^\/shorts\/([\w-]{6,})/);
    const title = pickText(el, TITLE_SELECTORS);
    if (!m || !title) return null;
    const links = [...el.querySelectorAll(CHANNEL_LINK)];
    const link = links.find((l) => (l.textContent || '').trim()) || links[0];
    return {
      vid: m[1],
      title,
      raw: link ? link.getAttribute('href') : '',
      channelName: link ? (link.textContent || '').trim() || pickText(el, ['ytd-channel-name #text', '#channel-name #text']) : ''
    };
  }

  function scanFeed() {
    if (!alive || !settings.enabled) return;
    const mode = pageMode();
    if (mode === 'off' || mode === 'shorts') return;

    document.querySelectorAll(ITEM_SELECTORS).forEach((el) => {
      if (el.parentElement && el.parentElement.closest(ITEM_SELECTORS)) return;
      const card = readCard(el);
      if (!card) return; // ще не довантажилось або це не відео
      const prev = state.get(el);
      if (prev && prev.vid === card.vid) return;
      if (prev) restore(el); // елемент перевикористано під інше відео
      const st = { vid: card.vid };
      state.set(el, st);
      const current = () => alive && state.get(el) === st && document.contains(el);

      verdict(card.vid, card.title, card.channelName, card.raw, () => dim(el)).then((v) => {
        if (!current()) return;
        if (v.action === 'skip') {
          undim(el);
          return;
        }
        const entry = { channel: v.channel, path: v.path, title: v.title, vid: v.vid, reason: v.reason };
        const click = v.action === 'block' && pageMode() === 'full' && settings.mode === 'block' && !recentlyBlocked(v.path);
        if (click) {
          actionQueue.push({ el, entry, current });
          runQueue();
        } else {
          hide(el);
          logAction(entry, 'hidden');
        }
      }).catch(() => { if (current()) undim(el); });
    });
  }

  async function runQueue() {
    if (acting) return;
    acting = true;
    try {
      while (actionQueue.length && alive) {
        const { el, entry, current } = actionQueue.shift();
        if (!current()) continue;
        let kind = false;
        if (settings.enabled && settings.mode === 'block' && !recentlyBlocked(entry.path) &&
            (await blockedToday()) < settings.dailyLimit) {
          kind = await clickDontRecommend(menuButtonIn(el));
        }
        hide(el);
        await logAction(entry, kind === 'channel' ? 'blocked' : 'hidden');
        if (kind) await sleep(rand(2500, 5500));
      }
    } finally {
      acting = false;
    }
  }

  // ---------- Shorts ----------
  // Щоб реакція була швидшою за секунду:
  // 1) адресу й дані плеєра перевіряємо кожні 100 мс;
  // 2) назву, канал і мову звуку беремо з плеєра (page.js) - без запиту в мережу;
  // 3) наступні шортси вже лежать у сторінці, тож їхні канали перевіряємо наперед;
  // 4) щойно відео стало кандидатом, ставимо його на паузу без звуку, доки йде перевірка каналу.

  const AHEAD = 5; // скільки наступних шортсів перевіряти наперед
  let shortSeen = null; // { id, t0, checked, withPlayer } для відкритого шортсу
  let shortBusy = false;
  const aheadDone = new Set();

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    const y = r.top + r.height / 2;
    return r.width > 0 && r.height > 0 && y > 0 && y < window.innerHeight;
  }

  // Дані плеєра про відкритий шортс. null - ще немає або YouTube змінив плеєр (тоді працює oEmbed).
  let playerRaw = '';
  let playerData = null;
  function readPlayer(id) {
    const raw = document.documentElement.getAttribute('data-ytcf-player') || '';
    if (raw !== playerRaw) {
      playerRaw = raw;
      try { playerData = raw ? JSON.parse(raw) : null; } catch (e) { playerData = null; }
    }
    return playerData && playerData.vid === id ? playerData : null;
  }

  // id наступних шортсів - з обкладинок, які YouTube уже поклав у сторінку
  function upcomingShorts(id) {
    const ids = [];
    document.querySelectorAll('ytd-shorts img[src*="/vi/"], ytd-shorts [style*="/vi/"]').forEach((el) => {
      const m = ((el.getAttribute('src') || '') + ' ' + (el.getAttribute('style') || '')).match(/\/vi(?:_webp)?\/([\w-]{11})\//);
      if (m && !ids.includes(m[1])) ids.push(m[1]);
    });
    const i = ids.indexOf(id);
    return ids.slice(i + 1, i + 1 + AHEAD);
  }
  function lookAhead(id) {
    for (const vid of upcomingShorts(id)) {
      if (aheadDone.has(vid)) continue;
      aheadDone.add(vid);
      // результат тут не потрібен: запити наповнюють кеш назв і каналів
      videoMeta(vid).then((meta) => {
        if (meta && alive) return verdict(vid, meta.title, meta.name, meta.raw, null, { speed: 'ahead' });
      }).catch(() => {});
    }
  }

  function shortVideo() {
    return [...document.querySelectorAll('ytd-shorts video')].find(inViewport) || document.querySelector('#shorts-player video');
  }

  async function checkShort() {
    if (!alive || !settings.enabled || !settings.shorts) return;
    const m = location.pathname.match(/^\/shorts\/([^/?#]+)/);
    if (!m) {
      shortSeen = null;
      return;
    }
    const id = m[1];
    if (!shortSeen || shortSeen.id !== id) shortSeen = { id, t0: Date.now(), checked: false, withPlayer: false };
    if (shortBusy || acting) return;
    const seen = shortSeen;
    const player = readPlayer(id);
    // перевіряємо один раз, і ще раз - коли плеєр віддав мову звуку
    if (seen.checked && (seen.withPlayer || !player)) return;
    seen.checked = true;
    seen.withPlayer = !!player;
    shortBusy = true;
    const here = () => location.pathname.startsWith('/shorts/' + id);
    try {
      lookAhead(id);
      let title;
      let name;
      let raw = '';
      const opts = { speed: 'now' };
      if (player) {
        title = player.title;
        name = player.name;
        try { raw = new URL(player.owner).pathname; } catch (e) { /* без адреси каналу */ }
        if (!channelRaw(raw) && player.channelId) raw = '/channel/' + player.channelId;
        opts.lang = YTCF.spokenLang(player);
        opts.channelId = player.channelId;
      } else {
        const meta = await videoMeta(id);
        if (!meta) return;
        title = meta.title;
        name = meta.name;
        raw = meta.raw;
      }

      // кандидат: пауза без звуку, доки перевіряємо канал
      const video = shortVideo();
      let held = null;
      const hold = () => {
        if (!video || held) return;
        held = { muted: video.muted, paused: video.paused };
        video.muted = true;
        video.pause();
      };
      const release = () => {
        if (!held || !here()) return;
        video.muted = held.muted;
        if (!held.paused) video.play().catch(() => {});
      };

      const v = await verdict(id, title, name, raw, hold, opts);
      if (!here()) return;
      if (v.action === 'skip') {
        release();
        return;
      }

      const entry = { channel: v.channel, path: v.path, title: v.title, vid: id, reason: v.reason };
      let kind = false;
      if (v.action === 'block' && settings.mode === 'block' && !recentlyBlocked(v.path) &&
          (await blockedToday()) < settings.dailyLimit) {
        const buttons = [...document.querySelectorAll('ytd-shorts #menu-button button, ytd-shorts button[aria-label]')]
          .filter((b) => inViewport(b));
        const btn = buttons.find((b) => b.closest('#menu-button')) ||
          buttons.find((b) => MENU_BUTTON_RE.test(b.getAttribute('aria-label') || ''));
        acting = true;
        try { kind = await clickDontRecommend(btn); } finally { acting = false; }
      }
      entry.ms = Date.now() - seen.t0; // від появи шортсу до дії - видно в журналі
      logAction(entry, kind === 'channel' ? 'blocked' : 'hidden');
      // після «Не рекомендувати» YouTube інколи гортає сам - даємо йому 150 мс
      for (let i = 0; kind && i < 6 && here(); i++) await sleep(25);
      if (!here()) return;
      const down = document.querySelector('#navigation-button-down button');
      if (down) down.click();
      else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 40, bubbles: true }));
    } finally {
      shortBusy = false;
    }
  }

  // ---------- запуск ----------

  let timer = null;
  let observer = null;
  let shortTimer = null;
  function schedule() {
    // не частіше ніж раз на 600 мс, навіть якщо сторінка змінюється безперервно
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      scanFeed();
    }, 600);
  }

  const style = document.createElement('style');
  style.textContent = 'html.ytcf-acting yt-contextual-sheet-layout, html.ytcf-acting yt-sheet-view-model,' +
    'html.ytcf-acting tp-yt-iron-dropdown { opacity: 0 !important; }';
  (document.head || document.documentElement).appendChild(style);

  try {
    chrome.storage.onChanged.addListener((ch) => {
      if (ch.blockedCh) blockedCh = ch.blockedCh.newValue || {};
      if (ch.settings) {
        settings = { ...DEFAULTS, ...(ch.settings.newValue || {}) };
        resetAll(); // показати сховане і перевірити заново з новими налаштуваннями
      }
    });
  } catch (e) { /* сховище недоступне */ }

  loadState().then(loadSubs).then(() => {
    if (!alive) return;
    document.documentElement.dataset.ytcf = VERSION;
    scanFeed();
    observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('yt-navigate-finish', schedule);
    shortTimer = setInterval(checkShort, 100);
    checkShort();
  });
})();
