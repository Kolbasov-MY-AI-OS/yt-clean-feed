// Працює в самій сторінці YouTube (world: MAIN), бо лише звідти видно плеєр.
// Плеєр Shorts уже має відповідь про поточне відео: назву, канал, звукові доріжки, субтитри.
// Кладемо це в атрибут <html data-ytcf-player>, а content.js читає - без жодного запиту в мережу.
(function () {
  'use strict';
  if (window.__ytcfPage) return;
  window.__ytcfPage = true;
  let last = '';

  function read() {
    const p = document.getElementById('shorts-player');
    if (!p || typeof p.getPlayerResponse !== 'function') return null;
    const pr = p.getPlayerResponse();
    const vd = pr && pr.videoDetails;
    if (!vd || !vd.videoId) return null;
    const tracks = {};
    for (const f of (pr.streamingData || {}).adaptiveFormats || []) {
      const a = f.audioTrack;
      if (a && a.id) tracks[a.id] = { id: a.id, isDefault: !!a.audioIsDefault, dubbed: !!a.isAutoDubbed };
    }
    const caps = (((pr.captions || {}).playerCaptionsTracklistRenderer || {}).captionTracks || [])
      .map((c) => ({ lang: c.languageCode || '', kind: c.kind || '' }));
    const mf = (pr.microformat || {}).playerMicroformatRenderer || {};
    return {
      vid: vd.videoId,
      title: vd.title || '',
      name: vd.author || '',
      channelId: vd.channelId || '',
      owner: mf.ownerProfileUrl || '',
      audio: Object.values(tracks),
      caps
    };
  }

  setInterval(() => {
    try {
      if (!location.pathname.startsWith('/shorts/')) {
        if (last) {
          last = '';
          document.documentElement.removeAttribute('data-ytcf-player');
        }
        return;
      }
      const d = read();
      if (!d || d.vid === last) return;
      last = d.vid;
      document.documentElement.setAttribute('data-ytcf-player', JSON.stringify(d));
    } catch (e) { /* плеєр змінився - content.js піде запасним шляхом через oEmbed */ }
  }, 100);
})();
