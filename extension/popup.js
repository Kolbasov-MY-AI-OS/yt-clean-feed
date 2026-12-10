const DEFAULTS = { enabled: true, mode: 'block', whitelist: [], dailyLimit: 150, shorts: true };
const $ = (id) => document.getElementById(id);
const today = () => new Date().toLocaleDateString('sv'); // місцева дата, як у content.js

function flash(text) {
  $('saved').textContent = text;
  setTimeout(() => ($('saved').textContent = ''), 1500);
}

async function load() {
  const { settings, stats, log = [] } = await chrome.storage.local.get(['settings', 'stats', 'log']);
  const s = { ...DEFAULTS, ...(settings || {}) };
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  $('enabled').checked = s.enabled;
  $('mode').value = s.mode;
  $('shorts').checked = s.shorts;
  $('dailyLimit').value = s.dailyLimit;
  $('whitelist').value = s.whitelist.join('\n');

  const st = stats && stats.date === today() ? stats : { count: 0, hidden: 0 };
  $('count').textContent = st.count;
  $('hidden').textContent = st.hidden;

  $('log').innerHTML = '';
  $('empty').hidden = log.length > 0;
  log.slice(0, 40).forEach((e) => {
    const li = document.createElement('li');
    const text = document.createElement('div');
    text.className = 'text';
    text.textContent = `${e.action === 'blocked' ? '🚫' : '🙈'} ${e.channel || 'канал невідомий'} `;
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = '- ' + (e.title || '').slice(0, 70);
    text.appendChild(title);
    if (e.reason) {
      const why = document.createElement('span');
      why.className = 'why';
      why.textContent = 'чому: ' + e.reason + (e.ms ? ` · за ${(e.ms / 1000).toFixed(1)} с` : '');
      text.appendChild(why);
    }
    li.appendChild(text);

    const mark = e.path ? e.path.replace(/^\//, '') : e.channel;
    if (mark) {
      const btn = document.createElement('button');
      btn.className = 'light';
      const listed = s.whitelist.some((w) => w.toLowerCase() === mark.toLowerCase());
      btn.textContent = listed ? 'у списку' : 'Не чіпати';
      btn.disabled = listed;
      btn.addEventListener('click', async () => {
        const cur = (await chrome.storage.local.get('settings')).settings || {};
        const whitelist = [...new Set([...(cur.whitelist || []), mark])];
        await chrome.storage.local.set({ settings: { ...DEFAULTS, ...cur, whitelist } });
        flash('Додано в білий список');
        load();
      });
      li.appendChild(btn);
    }
    $('log').appendChild(li);
  });
}

async function save() {
  const settings = {
    enabled: $('enabled').checked,
    mode: $('mode').value,
    shorts: $('shorts').checked,
    dailyLimit: Math.max(1, parseInt($('dailyLimit').value, 10) || DEFAULTS.dailyLimit),
    whitelist: $('whitelist').value.split('\n').map((x) => x.trim()).filter(Boolean)
  };
  await chrome.storage.local.set({ settings });
  flash('Збережено');
}

$('save').addEventListener('click', save);
$('enabled').addEventListener('change', save);
$('mode').addEventListener('change', save);
$('shorts').addEventListener('change', save);
$('dailyLimit').addEventListener('change', save);
$('clear').addEventListener('click', async () => {
  const all = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('ch:')));
  flash('Кеш очищено');
});
load();
