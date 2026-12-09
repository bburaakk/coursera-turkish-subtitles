'use strict';

/* =========================================================================
 * YouTube bridge — runs in the page (MAIN) world, declared in the manifest.
 *
 * YouTube keeps its captions away from content scripts in two ways:
 *   - the caption track list lives in the player response, which only page
 *     scripts can see (window.ytInitialPlayerResponse / youtubei player),
 *   - the timedtext request the player itself makes carries a token the
 *     player generates; replaying its URL from elsewhere returns an empty
 *     body. The response the player already fetched is the reliable copy.
 *
 * So this script only *reads*: it watches fetch/XHR responses for the
 * player API and for /api/timedtext, clones them without touching what the
 * page receives, and hands the caption track list / caption body to the
 * isolated content script through DOM events. The content script asks for
 * anything captured before it loaded with 'trsub:request-youtube'.
 * ========================================================================= */

(() => {
  if (window.__trSubMainLoaded) return;
  window.__trSubMainLoaded = true;

  const EV_TRACKS = 'trsub:caption-tracks';
  const EV_TIMED = 'trsub:timedtext';
  const EV_REQUEST = 'trsub:request-youtube';

  const tracksCache = {};   // videoId -> { sig, tracks }
  const timedCache = {};    // videoId -> { body, url, lang, tlang, fmt }

  function currentVideoId() {
    const p = location.pathname;
    if (p === '/watch') return new URLSearchParams(location.search).get('v');
    const m = p.match(/^\/(?:shorts|live|embed|v)\/([\w-]{6,20})/);
    return m ? m[1] : null;
  }

  function trackName(name) {
    if (!name) return '';
    if (name.simpleText) return String(name.simpleText);
    if (Array.isArray(name.runs)) return name.runs.map((r) => r.text || '').join('');
    return '';
  }

  // Both ytInitialPlayerResponse and the youtubei player response carry the
  // tracks at captions.playerCaptionsTracklistRenderer.captionTracks.
  function extractTracks(data) {
    const list = data && data.captions && data.captions.playerCaptionsTracklistRenderer &&
      data.captions.playerCaptionsTracklistRenderer.captionTracks;
    if (!Array.isArray(list)) return null;
    return list.filter((t) => t && t.baseUrl).map((t) => ({
      baseUrl: String(t.baseUrl),
      languageCode: String(t.languageCode || ''),
      kind: String(t.kind || ''),
      vssId: String(t.vssId || ''),
      name: trackName(t.name)
    }));
  }

  function publishTracks(videoId, tracks) {
    if (!videoId || !tracks || !tracks.length) return;
    const sig = tracks.map((t) => t.baseUrl).join('|');
    const prev = tracksCache[videoId];
    if (prev && prev.sig === sig) return;
    tracksCache[videoId] = { sig, tracks };
    document.dispatchEvent(new CustomEvent(EV_TRACKS, { detail: { videoId, tracks } }));
  }

  function publishTimed(videoId, info) {
    if (!videoId || !info.body) return;
    const prev = timedCache[videoId];
    if (prev && prev.body === info.body && prev.url === info.url) return;
    timedCache[videoId] = info;
    document.dispatchEvent(new CustomEvent(EV_TIMED, {
      detail: Object.assign({ videoId }, info)
    }));
  }

  function inspectPlayerJson(text) {
    try {
      const data = JSON.parse(text);
      const vid = data && data.videoDetails && data.videoDetails.videoId;
      const tracks = extractTracks(data);
      if (vid && tracks) publishTracks(vid, tracks);
    } catch (e) {}
  }

  function inspectTimedUrl(url, body) {
    if (!body) return;
    let u;
    try { u = new URL(url, location.href); } catch (e) { return; }
    const vid = u.searchParams.get('v');
    if (!vid) return;
    publishTimed(vid, {
      body: String(body),
      url: u.toString(),
      lang: u.searchParams.get('lang') || '',
      tlang: u.searchParams.get('tlang') || '',
      fmt: u.searchParams.get('fmt') || ''
    });
  }

  function inspect(url, text) {
    if (!text) return;
    if (url.indexOf('/api/timedtext') !== -1) inspectTimedUrl(url, text);
    else if (url.indexOf('/youtubei/v1/player') !== -1) inspectPlayerJson(text);
  }

  const interesting = (url) =>
    url.indexOf('/api/timedtext') !== -1 || url.indexOf('/youtubei/v1/player') !== -1;

  // fetch: clone the response so the page body stays untouched.
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      let url = '';
      try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (e) {}
      const result = origFetch.apply(this, arguments);
      if (url && interesting(url)) {
        try {
          result.then((res) => {
            try { res.clone().text().then((txt) => inspect(url, txt)).catch(() => {}); } catch (e) {}
          }).catch(() => {});
        } catch (e) {}
      }
      return result;
    };
  }

  // XHR: some player paths still go through XMLHttpRequest.
  if (window.XMLHttpRequest) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      try { this.__trSubUrl = String(url || ''); } catch (e) {}
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function (body) {
      const url = this.__trSubUrl || '';
      if (url && interesting(url) && !this.__trSubHooked) {
        this.__trSubHooked = true;
        this.addEventListener('load', () => {
          try {
            if (this.responseType && this.responseType !== 'text') return;
            if (typeof this.responseText === 'string' && this.responseText) inspect(url, this.responseText);
          } catch (e) {}
        });
      }
      return origSend.apply(this, arguments);
    };
  }

  // The initial page load also carries the player response inline.
  let lastPlayerResponse = null;
  function scanInitial() {
    let pr = null;
    try { pr = window.ytInitialPlayerResponse; } catch (e) {}
    if (pr && pr !== lastPlayerResponse) {
      lastPlayerResponse = pr;
      const vid = pr.videoDetails && pr.videoDetails.videoId;
      // SPA navigations replace the data asynchronously; a stale object for
      // the previous video must not overwrite the current one.
      if (vid && vid === currentVideoId()) {
        const tracks = extractTracks(pr);
        if (tracks) publishTracks(vid, tracks);
      }
    }
  }

  document.addEventListener(EV_REQUEST, (e) => {
    scanInitial();
    const vid = e && e.detail && e.detail.videoId;
    if (!vid) return;
    const t = tracksCache[vid];
    if (t) document.dispatchEvent(new CustomEvent(EV_TRACKS, { detail: { videoId: vid, tracks: t.tracks } }));
    const td = timedCache[vid];
    if (td) {
      document.dispatchEvent(new CustomEvent(EV_TIMED, {
        detail: Object.assign({ videoId: vid }, td)
      }));
    }
  });

  scanInitial();
  setInterval(scanInitial, 1000);
})();
