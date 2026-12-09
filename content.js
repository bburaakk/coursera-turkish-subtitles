'use strict';

/* =========================================================================
 * Live Turkish subtitles — content script
 *
 * The script decides for itself which site it is running on, picks the cue
 * source that site needs, and applies that site's own appearance settings.
 *
 *   SITES   — one entry per supported site: how to recognise it, which cue
 *             source it uses, and the appearance defaults that suit its player
 *   SOURCES — how to obtain cues. 'texttracks' reads the site's own caption
 *             track from video.textTracks; keeping the track in mode='hidden'
 *             loads the cues with exact timings without the browser drawing
 *             them, so we can draw them ourselves. 'youtube' cannot use
 *             textTracks (YouTube draws captions itself), so it takes the
 *             caption body the player fetched — handed over by the MAIN-world
 *             bridge in youtube-main.js — or a player caption track. 'x'
 *             resolves the tweet's HLS master playlist (via the public
 *             syndication endpoint) and reads its subtitle rendition.
 *
 * Everything below the source layer — overlay, sync, batching, cache — is
 * shared by every site.
 * ========================================================================= */

(() => {
  if (window.__trSubLoaded) return;
  window.__trSubLoaded = true;

  const TAG = '[tr-sub]';

  /* --------------------------------------------------------------- sites */

  // YouTube is a single-page app: the video changes with ?v= (watch), the
  // path segment (shorts/live/embed), without a page load. The video id is
  // both the "is a video page" test and the identity the watchdog keys on.
  function ytVideoId() {
    const p = location.pathname;
    if (p === '/watch') return new URLSearchParams(location.search).get('v');
    const m = p.match(/^\/(?:shorts|live|embed|v)\/([\w-]{6,20})/);
    return m ? m[1] : null;
  }

  // Which tweet does this <video> belong to? The tweet article carries the
  // timestamp link (/user/status/123…); the focused/modal player lives on
  // the status page itself, whose URL has the id. Timeline articles are
  // recycled while scrolling, so the id is re-derived per check, not cached.
  function xTweetId(video) {
    try {
      const art = video && video.closest ? video.closest('article') : null;
      if (art) {
        const a = art.querySelector('a[href*="/status/"]');
        const m = a && a.getAttribute('href').match(/\/status\/(\d+)/);
        if (m) return m[1];
      }
    } catch (e) {}
    const m = location.pathname.match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  }

  const SITES = [
    {
      id: 'coursera',
      label: 'Coursera',
      source: 'texttracks',
      match: (h) => /(^|\.)coursera\.org$/i.test(h),
      defaults: { bottomOffset: 72 }
    },
    {
      id: 'vimeo',
      label: 'Vimeo',
      source: 'texttracks',
      match: (h) => /(^|\.)vimeo\.com$/i.test(h),
      defaults: { bottomOffset: 64 }
    },
    {
      id: 'udemy',
      label: 'Udemy',
      source: 'udemy',
      match: (h) => /(^|\.)udemy\.com$/i.test(h),
      // Only a lecture page has a player worth attaching to; course landing
      // pages also hold preview videos.
      active: () => /\/learn\/lecture\/\d+/.test(location.pathname),
      defaults: { bottomOffset: 64 }
    },
    {
      id: 'youtube',
      label: 'YouTube',
      source: 'youtube',
      match: (h) => /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i.test(h),
      // A watch/shorts/live/embed page. The homepage holds hover-preview
      // videos that must never be picked up.
      active: () => !!ytVideoId(),
      pathKey: () => ytVideoId() || location.pathname,
      // The media src is a blob URL that changes with every format switch;
      // the video id above is the real identity.
      ignoreSrc: true,
      // #movie_player fills the player box; the video's own parent (the
      // html5 container) sits inside it and clips absolutely positioned
      // children differently per layout.
      host: () => document.querySelector('#movie_player') || document.querySelector('video')?.parentElement,
      defaults: { bottomOffset: 80 }
    },
    {
      id: 'x',
      label: 'X',
      source: 'x',
      match: (h) => /(^|\.)(x|twitter)\.com$/i.test(h),
      // Every page can hold a player (timeline, status, modal); candidate()
      // decides which video is worth attaching to. Identity is the tweet
      // the picked video belongs to — timeline articles recycle while
      // scrolling, so the pathname alone cannot key the attach.
      pathKey: () => {
        const v = pickVideo();
        const id = v && xTweetId(v);
        return id ? 'x:' + id : location.pathname;
      },
      ignoreSrc: true,
      defaults: { bottomOffset: 64 }
    }
  ];

  const SITE = SITES.find((s) => s.match(location.hostname));
  if (!SITE) return;

  /* ------------------------------------------------------------ settings */

  // Global: the same everywhere. Appearance: per site, because players differ.
  const GLOBAL_DEFAULTS = { enabled: true };
  const APPEARANCE_DEFAULTS = {
    showEnglish: true,
    fontSize: 26,
    bottomOffset: 72,
    fontStack: ''
  };
  const APPEARANCE_KEYS = Object.keys(APPEARANCE_DEFAULTS);
  const SITE_KEY = 'site:' + SITE.id;

  let S = Object.assign({}, GLOBAL_DEFAULTS, APPEARANCE_DEFAULTS, SITE.defaults);

  function applySettings(got) {
    const legacy = {};   // v1.x stored appearance at the top level
    for (const k of APPEARANCE_KEYS) {
      if (got[k] !== undefined) legacy[k] = got[k];
    }
    Object.assign(
      S,
      GLOBAL_DEFAULTS,
      APPEARANCE_DEFAULTS,
      SITE.defaults,
      legacy,
      got[SITE_KEY] || {}
    );
    if (got.enabled !== undefined) S.enabled = got.enabled;
  }

  function loadSettings() {
    return chrome.storage.local
      .get(['enabled'].concat(APPEARANCE_KEYS, [SITE_KEY]))
      .then(applySettings);
  }

  /* ------------------------------------------------------------- helpers */

  // X diagnostics must be visible at the console's default filter level
  // (console.debug is hidden unless "Verbose" is enabled), otherwise a
  // failing X attach leaves no trace a user can report.
  const log = (...a) => (SITE.id === 'x' ? console.log : console.debug)(TAG, SITE.id, ...a);

  // Clean VTT text: strip tags and decode entities
  const DECODER = document.createElement('textarea');
  function cleanCue(text) {
    let t = String(text || '').replace(/<[^>]*>/g, '');
    if (t.indexOf('&') !== -1) {
      DECODER.innerHTML = t;
      t = DECODER.value;
    }
    return t.replace(/\r/g, '').trim();
  }

  // The form we send for translation: a single line
  const flat = (t) => t.replace(/\n+/g, ' ').replace(/\s{2,}/g, ' ').trim();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // WebVTT → the same cue shape the texttracks source produces. SubRip's
  // comma and cue settings after the end timestamp are tolerated.
  const TIME_RE = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;
  const RANGE_RE = new RegExp(TIME_RE.source + '\\s*-->\\s*' + TIME_RE.source);

  const vttSeconds = (h, m, s, ms) =>
    Number(h || 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;

  function parseVtt(text) {
    const out = [];
    const blocks = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
    for (const block of blocks) {
      const lines = block.split('\n');
      const at = lines.findIndex((l) => RANGE_RE.test(l));
      if (at === -1) continue;
      const m = RANGE_RE.exec(lines[at]);
      const s = vttSeconds(m[1], m[2], m[3], m[4]);
      const e = vttSeconds(m[5], m[6], m[7], m[8]);
      if (!(e > s)) continue;
      const en = cleanCue(lines.slice(at + 1).join('\n'));
      out.push({ s, e, en, flat: flat(en) });
    }
    return out.sort((a, b) => a.s - b.s);
  }

  // YouTube timedtext, json3 flavour: events carry tStartMs/dDurationMs and
  // text in segs[].utf8. Auto-captions continue a cue with later "aAppend"
  // events whose text belongs to the previous cue, so those are merged and
  // the previous cue's end extended instead of becoming a fragment cue.
  function finishTimedCues(list) {
    for (let i = 0; i < list.length; i++) {
      if (list[i].e === null) list[i].e = (i + 1 < list.length ? list[i + 1].s : list[i].s + 2);
    }
    const out = [];
    for (const c of list) {
      if (!(c.e > c.s)) continue;
      const en = cleanCue(c.en);
      if (!en) continue;
      out.push({ s: c.s, e: c.e, en, flat: flat(en) });
    }
    return out.sort((a, b) => a.s - b.s);
  }

  function parseJson3(text) {
    let data;
    try { data = JSON.parse(text); } catch (e) { return []; }
    const events = data && Array.isArray(data.events) ? data.events : [];
    const list = [];
    for (const ev of events) {
      if (!ev || !Array.isArray(ev.segs) || !ev.segs.length) continue;
      const raw = ev.segs.map((sg) => (sg && typeof sg.utf8 === 'string' ? sg.utf8 : '')).join('');
      if (!raw) continue;
      const s = Number(ev.tStartMs || 0) / 1000;
      const e = ev.dDurationMs != null ? s + Number(ev.dDurationMs) / 1000 : null;
      if (ev.aAppend && list.length) {
        const prev = list[list.length - 1];
        prev.en += raw;
        if (e !== null) prev.e = prev.e === null ? e : Math.max(prev.e, e);
        continue;
      }
      list.push({ s, e, en: raw });
    }
    return finishTimedCues(list);
  }

  // srv3 flavour (the default fmt when none is requested): <p t="ms" d="ms">
  // elements whose <s> children carry the words.
  function parseSrv3(text) {
    let doc;
    try { doc = new DOMParser().parseFromString(String(text || ''), 'text/xml'); } catch (e) { return []; }
    if (!doc || doc.querySelector('parsererror')) return [];
    const list = [];
    for (const p of Array.from(doc.querySelectorAll('p'))) {
      const s = Number(p.getAttribute('t') || 0) / 1000;
      const d = p.getAttribute('d');
      const segEls = p.querySelectorAll('s');
      const raw = segEls.length
        ? Array.from(segEls).map((x) => x.textContent || '').join('')
        : p.textContent || '';
      list.push({ s, e: d ? s + Number(d) / 1000 : null, en: raw });
    }
    return finishTimedCues(list);
  }

  // TTML flavour (some HLS subtitle renditions are TTML segments instead of
  // WebVTT): <p begin="HH:MM:SS.mmm" end="…">text</p> under <body>.
  function parseTtml(text) {
    let doc;
    try { doc = new DOMParser().parseFromString(String(text || ''), 'text/xml'); } catch (e) { return []; }
    if (!doc || doc.querySelector('parsererror')) return [];
    const toSec = (v) => {
      const m = String(v || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/);
      if (m) return vttSeconds(m[1], m[2], m[3], m[4] || '0');
      const off = parseFloat(v);
      return Number.isFinite(off) ? off : 0;
    };
    const list = [];
    for (const p of Array.from(doc.querySelectorAll('p'))) {
      list.push({
        s: toSec(p.getAttribute('begin')),
        e: toSec(p.getAttribute('end')),
        en: p.textContent || ''
      });
    }
    return finishTimedCues(list);
  }

  function parseTimedtextBody(text) {
    const t = String(text || '').trim();
    if (!t) return [];
    if (t.charAt(0) === '{') return parseJson3(t);
    if (t.charAt(0) === '<') return parseSrv3(t);
    if (t.indexOf('WEBVTT') === 0) return parseVtt(t);
    return [];
  }

  // Balanced JSON array starting at text[start] === '[' — used to lift the
  // captionTracks array out of a ytInitialPlayerResponse script tag.
  function extractJsonArray(text, start) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  }

  // HLS helpers (the X source). A master playlist lists subtitle renditions
  // as EXT-X-MEDIA lines; a subtitle media playlist lists .vtt segments with
  // EXTINF durations. X packs even long videos into a single segment whose
  // timestamps are already absolute; the offset logic in the X source also
  // copes with segment-local timing if several segments ever appear.
  function parseHlsAttrs(line) {
    const out = {};
    // Values are quoted when they can contain commas/spaces (URI, NAME) and
    // bare otherwise (TYPE=SUBTITLES, AUTOSELECT=YES) — accept both forms.
    const re = /([A-Z][A-Z0-9-]*)=(?:"([^"]*)"|([^,\s]+))/g;
    let m;
    while ((m = re.exec(line))) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
    return out;
  }

  function parseHlsMaster(text, baseUrl) {
    const tracks = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      if (line.indexOf('#EXT-X-MEDIA:') !== 0) continue;
      const a = parseHlsAttrs(line);
      if ((a.TYPE || '').toUpperCase() !== 'SUBTITLES' || !a.URI) continue;
      let uri = a.URI;
      try { uri = new URL(uri, baseUrl).href; } catch (e) {}
      tracks.push({ uri, language: a.LANGUAGE || '', name: a.NAME || '' });
    }
    return tracks;
  }

  // English wins; a non-English rendition is never picked (the translation
  // pipeline expects English input, and X would otherwise hand back a
  // Turkish-spoken video's Turkish track to "translate" into Turkish).
  // LANGUAGE is normally present ("en-US"), but fall back to NAME
  // ("en-US (auto-generated)", "English") when a rendition omits it.
  function pickHlsTrack(tracks) {
    let best = null, bestScore = -1;
    for (const t of tracks || []) {
      const lang = String(t.language || t.name || '').toLowerCase();
      let base = lang.split(/[-_(\s]/)[0];
      if (base === 'english') base = 'en';
      if (base !== 'en') continue;
      const score = lang === 'en' || lang === 'english' ? 4 : 3;
      if (score > bestScore) { best = t; bestScore = score; }
    }
    return best;
  }

  function parseHlsMediaPlaylist(text, baseUrl) {
    const segs = [];
    let dur = null;
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (line.indexOf('#EXTINF:') === 0) { dur = parseFloat(line.slice(8)) || 0; continue; }
      if (line.charAt(0) === '#') continue;
      let uri = line;
      try { uri = new URL(uri, baseUrl).href; } catch (e) {}
      segs.push({ uri, dur: dur || 0 });
      dur = null;
    }
    return segs;
  }

  function cueIndexAt(cues, t) {
    let lo = 0, hi = cues.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (cues[m].e <= t) lo = m + 1;
      else if (cues[m].s > t) hi = m - 1;
      else return m;
    }
    return -1;
  }

  const areaOf = (v) => {
    const r = v.getBoundingClientRect();
    return r.width * r.height;
  };

  // A page can hold several <video> elements and the biggest one is not
  // necessarily the one carrying the captions: Vimeo lays the real player out
  // lazily while a small preview player — with no caption track at all — is
  // already on screen. So a video that carries a usable track wins regardless
  // of its size, and area only breaks ties.
  function pickVideo() {
    const vs = Array.prototype.slice.call(document.querySelectorAll('video'));
    if (!vs.length) return null;

    const carriers = vs.filter((v) => source.candidate(v));
    if (carriers.length) {
      return carriers.sort((a, b) => areaOf(b) - areaOf(a))[0];
    }

    let best = null, bestArea = 0;
    for (const v of vs) {
      const a = areaOf(v);
      if (a > bestArea) { best = v; bestArea = a; }
    }
    return bestArea > 10000 ? best : null;
  }

  /* ------------------------------------------------------- cue sources */

  const SOURCES = {
    /* The site exposes its captions on video.textTracks (Coursera, Vimeo). */
    texttracks: {
      pick(video) {
        const tracks = Array.prototype.slice.call(video.textTracks || []);
        // 'en-x-autogen' (Vimeo auto-captions) must match too
        const en = tracks.filter((t) =>
          /^en/i.test(t.language || '') &&
          (t.kind === 'captions' || t.kind === 'subtitles')
        );
        if (!en.length) return null;
        return en.find((t) => t.cues && t.cues.length) || en[0];
      },

      // Does this element already carry a track we could use?
      candidate(video) {
        return !!SOURCES.texttracks.pick(video);
      },

      acquire(video, token, alive) {
        return new Promise((resolve) => {
          const t0 = Date.now();
          const tick = () => {
            if (!alive(token)) return resolve(null);
            const track = SOURCES.texttracks.pick(video);
            if (track) {
              const handle = { track, savedMode: track.mode };
              // 'showing' means the site is drawing captions itself — avoid doubling them
              if (track.mode !== 'hidden') track.mode = 'hidden';
              return resolve(handle);
            }
            if (Date.now() - t0 > 20000) return resolve(null);
            setTimeout(tick, 400);
          };
          tick();
        });
      },

      cues(handle, token, alive) {
        return new Promise((resolve) => {
          const t0 = Date.now();
          const tick = () => {
            if (!alive(token)) return resolve(null);
            const raw = handle.track.cues;
            if (raw && raw.length) {
              const out = [];
              for (let i = 0; i < raw.length; i++) {
                const c = raw[i];
                // Zero-length cues (Vimeo auto-captions produce a few) can never
                // satisfy s <= t < e, so they would be translated but never shown.
                if (!(c.endTime > c.startTime)) continue;
                const en = cleanCue(c.text);
                out.push({ s: c.startTime, e: c.endTime, en, flat: flat(en) });
              }
              out.sort((a, b) => a.s - b.s);
              return resolve(out);
            }
            if (Date.now() - t0 > 20000) return resolve(null);
            setTimeout(tick, 250);
          };
          tick();
        });
      },

      // Coursera and Vimeo both flip the track back to disabled once the media
      // loads, which empties track.cues. Hold it at hidden.
      hold(handle) {
        if (handle && handle.track && handle.track.mode !== 'hidden') {
          handle.track.mode = 'hidden';
        }
      },

      ready(handle) {
        return !!(handle && handle.track && handle.track.cues && handle.track.cues.length);
      },

      watch(handle, video, offs) {
        const keep = () => SOURCES.texttracks.hold(handle);
        try {
          video.textTracks.addEventListener('change', keep);
          offs.push(() => video.textTracks.removeEventListener('change', keep));
        } catch (e) {}
      },

      release(handle) {
        try {
          if (handle && handle.track && handle.savedMode &&
              handle.track.mode !== handle.savedMode) {
            handle.track.mode = handle.savedMode;
          }
        } catch (e) {}
      }
    },

    /* Udemy keeps its captions in the player's own UI, not on video.textTracks.
       The lecture API that UI is built from lists every caption of the lecture
       (asset.captions) with a VTT URL, so the English one is fetched there. */
    udemy: {
      course: null,   // { slug, promise } — the course id is looked up once per course

      lectureId() {
        const m = location.pathname.match(/\/learn\/lecture\/(\d+)/);
        return m ? m[1] : null;
      },

      async apiGet(path) {
        const headers = {
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest'
        };
        // Udemy's web app sends its session cookie as a bearer token as well.
        const token = document.cookie.match(/(?:^|;\s*)access_token=([^;]+)/);
        if (token) {
          const bearer = 'Bearer ' + decodeURIComponent(token[1]);
          headers.Authorization = bearer;
          headers['X-Udemy-Authorization'] = bearer;
        }
        const res = await fetch(new URL(path, location.origin), {
          credentials: 'include',
          headers
        });
        if (!res.ok) throw new Error('Udemy API HTTP ' + res.status);
        return res.json();
      },

      courseId() {
        const slug = (location.pathname.match(/^\/course\/([^/]+)/) || [])[1] || '';
        const cached = SOURCES.udemy.course;
        if (cached && cached.slug === slug) return cached.promise;

        const promise = (async () => {
          const app = document.querySelector('[data-module-id="course-taking"]');
          try {
            const id = Number(JSON.parse((app && app.dataset.moduleArgs) || '{}').courseId);
            if (id) return id;
          } catch (e) {}
          const fromBody = Number(document.body && document.body.dataset.clpCourseId);
          if (fromBody) return fromBody;
          if (!slug) throw new Error('course id not found');
          const course = await SOURCES.udemy.apiGet(
            '/api-2.0/courses/' + encodeURIComponent(slug) + '?fields[course]=id'
          );
          if (!course || !course.id) throw new Error('course id not found');
          return course.id;
        })();

        SOURCES.udemy.course = { slug, promise };
        promise.catch(() => {
          if (SOURCES.udemy.course && SOURCES.udemy.course.promise === promise) {
            SOURCES.udemy.course = null;   // retry on the next attempt
          }
        });
        return promise;
      },

      // A track written by the instructor beats an automatic one; en_US beats
      // the other English locales.
      pickCaption(captions) {
        const isAuto = (c) =>
          c.source === 'auto' || /\[auto\]/i.test(c.video_label || c.title || '');
        let best = null, bestScore = -1;
        for (const c of Array.isArray(captions) ? captions : []) {
          const locale = String(c.locale_id || '').toLowerCase().replace('-', '_');
          if (!c.url || locale.split('_')[0] !== 'en') continue;
          const score = (locale === 'en_us' ? 2 : 0) + (isAuto(c) ? 0 : 4);
          if (score > bestScore) { best = c; bestScore = score; }
        }
        return best;
      },

      // Any laid-out video on a lecture page is a candidate; the captions come
      // from the API, not from the element.
      candidate(video) {
        return !!SOURCES.udemy.lectureId() && areaOf(video) > 10000;
      },

      async acquire(video, token, alive) {
        const lectureId = SOURCES.udemy.lectureId();
        if (!lectureId) return null;
        const t0 = Date.now();
        while (alive(token)) {
          let captions = null;
          try {
            const courseId = await SOURCES.udemy.courseId();
            if (!alive(token)) return null;
            const lecture = await SOURCES.udemy.apiGet(
              '/api-2.0/users/me/subscribed-courses/' + courseId +
              '/lectures/' + lectureId +
              '?fields[lecture]=asset&fields[asset]=captions'
            );
            captions = lecture && lecture.asset && lecture.asset.captions;
          } catch (e) {
            log('udemy captions', String((e && e.message) || e));
          }
          // Once the API answers, the caption list is authoritative: retrying
          // only helps while the request itself fails (page still loading).
          if (Array.isArray(captions)) {
            const track = SOURCES.udemy.pickCaption(captions);
            return track ? { track } : null;
          }
          if (Date.now() - t0 > 20000) return null;
          await sleep(1000);
        }
        return null;
      },

      async cues(handle, token, alive) {
        const url = handle && handle.track && handle.track.url;
        if (!url) return null;
        let text = null;
        try {
          const u = new URL(url);
          if (/(^|\.)udemycdn\.com$/i.test(u.hostname)) {
            // The CDN is another origin: the service worker holds the host
            // permission, the content script fetch would be bound by CORS.
            const reply = await chrome.runtime.sendMessage({ type: 'fetchVtt', url: u.toString() });
            if (reply && reply.ok) text = reply.text;
          } else {
            const res = await fetch(u.toString(), { credentials: 'include' });
            if (res.ok) text = await res.text();
          }
        } catch (e) {
          log('udemy vtt', String((e && e.message) || e));
        }
        if (!alive(token) || !text) return null;
        return parseVtt(text);
      },

      hold() {},
      ready(handle) {
        return !!(handle && handle.track);
      },
      watch() {},
      release() {}
    },

    /* YouTube draws its captions as DOM, so video.textTracks stays empty and
       there is nothing to hold in 'hidden' mode. Two sources remain:
       (a) the caption body the player itself fetched — youtube-main.js (MAIN
           world) intercepts that timedtext response, token and all, and
           hands it over; replaying the URL from the extension returns an
           empty body because the request carries a player-generated token.
       (b) the caption track list from the player response, fetched through
           the service worker (this works for embeds and on paths where the
           token is not demanded).
       If neither produced English captions, CC is switched on once — exactly
       what a viewer pressing the CC button does — which makes the player
       fetch the captions so (a) can see them; our own overlay replaces the
       native caption window, which is hidden while we are active. */
    youtube: {
      tracksByVideo: {},   // videoId -> caption track list (player response)
      timedByVideo: {},    // videoId -> { body, url, lang, tlang } (player's own fetch)
      triedFetch: {},      // videoId -> true once the track URL was fetched and came back empty
      triedStrip: {},      // timedtext url -> true once the tlang-stripped retry was tried
      domTryAt: {},        // videoId -> last DOM script scan (throttle)
      ccEnabledFor: null,  // videoId whose CC button we switched on ourselves
      hideEl: null,        // <style> hiding YouTube's native caption window

      normalizeTrack(t) {
        return {
          baseUrl: String((t && t.baseUrl) || ''),
          languageCode: String((t && t.languageCode) || ''),
          kind: String((t && t.kind) || ''),
          vssId: String((t && t.vssId) || ''),
          name: String((t && t.name) || '')
        };
      },

      // Instructor-uploaded English beats auto-generated English; an exact
      // "en" beats the other English locales. Auto tracks are marked with
      // kind 'asr' and a vssId like 'a.en'.
      pickTrack(tracks) {
        let best = null, bestScore = -1;
        for (const t of Array.isArray(tracks) ? tracks : []) {
          const lang = String(t.languageCode || '').toLowerCase();
          const base = lang.split('-')[0].split('_')[0];
          if (base !== 'en' || !t.baseUrl) continue;
          const auto = t.kind === 'asr' || /^a\./i.test(t.vssId || '') || /auto/i.test(t.name || '');
          const score = auto ? (lang === 'en' ? 2 : 1) : (lang === 'en' ? 4 : 3);
          if (score > bestScore) { best = t; bestScore = score; }
        }
        return best;
      },

      askMain(videoId) {
        if (!videoId) return;
        try {
          document.dispatchEvent(new CustomEvent('trsub:request-youtube', {
            detail: { videoId }
          }));
        } catch (e) {}
      },

      async fetchText(url) {
        try {
          const reply = await chrome.runtime.sendMessage({ type: 'fetchCaption', url });
          if (reply && reply.ok && typeof reply.text === 'string' && reply.text.trim()) {
            return reply.text;
          }
          if (reply && !reply.ok) log('youtube fetch', reply.error);
        } catch (e) {
          log('youtube fetch', String((e && e.message) || e));
        }
        return null;
      },

      withFmt(url, fmt) {
        try {
          const u = new URL(url);
          if (fmt) u.searchParams.set('fmt', fmt);
          else u.searchParams.delete('fmt');
          return u.toString();
        } catch (e) { return url; }
      },

      withoutTlang(url) {
        try {
          const u = new URL(url);
          u.searchParams.delete('tlang');
          return u.toString();
        } catch (e) { return url; }
      },

      // YouTube's own caption window is the same English text we draw; left
      // visible it would double every line. A style element is used because
      // YouTube re-renders the caption window without touching the <head>.
      installHide() {
        const Y = SOURCES.youtube;
        if (Y.hideEl && Y.hideEl.isConnected) return;
        let el = document.getElementById('tr-sub-yt-hide');
        if (!el) {
          el = document.createElement('style');
          el.id = 'tr-sub-yt-hide';
          el.textContent = '.ytp-caption-window-container{display:none!important}';
        }
        (document.head || document.documentElement).appendChild(el);
        Y.hideEl = el;
      },

      dropHide() {
        const Y = SOURCES.youtube;
        try { if (Y.hideEl) Y.hideEl.remove(); } catch (e) {}
        Y.hideEl = null;
      },

      ccButton() {
        return document.querySelector('.ytp-subtitles-button');
      },

      // Switch CC on the way a viewer would. Returns true only when we
      // actually flipped it, so it can be flipped back on release —
      // a CC state the user chose is never touched.
      enableCc(videoId) {
        const Y = SOURCES.youtube;
        const btn = Y.ccButton();
        if (!btn || btn.getAttribute('aria-pressed') === 'true') return false;
        Y.installHide();   // hide before the first native caption paints
        try { btn.click(); } catch (e) { return false; }
        Y.ccEnabledFor = videoId;
        return true;
      },

      restoreCc() {
        const Y = SOURCES.youtube;
        if (!Y.ccEnabledFor) return;
        const btn = Y.ccButton();
        if (btn && btn.getAttribute('aria-pressed') === 'true') {
          try { btn.click(); } catch (e) {}
        }
        Y.ccEnabledFor = null;
      },

      // Fallback for when the MAIN-world bridge is unavailable (older
      // browser): the initial page load embeds the player response —
      // captionTracks included — in a script tag. SPA navigations do not
      // replace that tag, hence the videoId match against the same script.
      domTracks(videoId) {
        const Y = SOURCES.youtube;
        const now = Date.now();
        if (Y.domTryAt[videoId] && now - Y.domTryAt[videoId] < 3000) {
          return Y.tracksByVideo[videoId] || null;
        }
        Y.domTryAt[videoId] = now;
        try {
          for (const script of Array.from(document.querySelectorAll('script'))) {
            const txt = script.textContent || '';
            const at = txt.indexOf('"captionTracks"');
            if (at === -1) continue;
            if (txt.indexOf('"videoId":"' + videoId + '"') === -1) continue;
            const start = txt.indexOf('[', at);
            if (start === -1) continue;
            const slice = extractJsonArray(txt, start);
            if (!slice) continue;
            let arr;
            try { arr = JSON.parse(slice); } catch (e) { continue; }
            const tracks = (Array.isArray(arr) ? arr : [])
              .filter((t) => t && t.baseUrl)
              .map((t) => Y.normalizeTrack({
                baseUrl: t.baseUrl,
                languageCode: t.languageCode,
                kind: t.kind,
                vssId: t.vssId,
                name: (t.name && (t.name.simpleText ||
                  (Array.isArray(t.name.runs) ? t.name.runs.map((r) => r.text || '').join('') : ''))) || ''
              }));
            if (tracks.length) {
              Y.tracksByVideo[videoId] = tracks;
              return tracks;
            }
          }
        } catch (e) {}
        return Y.tracksByVideo[videoId] || null;
      },

      // The watch page's main player wins by size in pickVideo; the extra
      // viewport test keeps recommendation previews and the off-screen
      // neighbours of the Shorts feed out of the candidate list.
      candidate(video) {
        if (!ytVideoId()) return false;
        const r = video.getBoundingClientRect();
        if (r.width * r.height <= 10000) return false;
        return r.bottom > 0 && r.top < window.innerHeight &&
               r.right > 0 && r.left < window.innerWidth;
      },

      async acquire(video, token, alive) {
        const Y = SOURCES.youtube;
        const videoId = ytVideoId();
        if (!videoId) return null;
        const t0 = Date.now();
        let lastAsk = 0;

        while (alive(token)) {
          // (a) The player's own timedtext fetch — English, not auto-translated.
          const timed = Y.timedByVideo[videoId];
          if (timed && timed.body) {
            const langBase = String(timed.lang || '').toLowerCase().split('-')[0];
            if (langBase === 'en' && !timed.tlang) {
              Y.installHide();
              return { body: timed.body, url: timed.url };
            }
            // The player fetched a translation (tlang) because that is the
            // viewer's caption preference: retry the same request without it.
            if (langBase === 'en' && timed.tlang && !Y.triedStrip[timed.url]) {
              Y.triedStrip[timed.url] = true;
              const text = await Y.fetchText(Y.withoutTlang(timed.url));
              if (!alive(token)) return null;
              if (text && parseTimedtextBody(text).length) {
                Y.installHide();
                return { body: text, url: timed.url };
              }
            }
          }

          // (b) Player caption track, fetched through the service worker.
          const tracks = Y.tracksByVideo[videoId] || Y.domTracks(videoId);
          const track = Y.pickTrack(tracks);
          if (track && !Y.triedFetch[videoId]) {
            Y.triedFetch[videoId] = true;
            let text = await Y.fetchText(Y.withFmt(track.baseUrl, 'json3'));
            if (!text) text = await Y.fetchText(Y.withFmt(track.baseUrl, null));
            if (!alive(token)) return null;
            if (text && parseTimedtextBody(text).length) {
              Y.installHide();
              return { track, body: text };
            }
            log('youtube track fetch empty', videoId);
          }

          // (c) Nothing yet: switch CC on once so the player makes its own
          // (token-carrying) caption fetch for the bridge to intercept.
          // Without any track information at all, wait a few seconds first —
          // the player response usually arrives on its own.
          const elapsed = Date.now() - t0;
          if (Y.ccEnabledFor !== videoId &&
              ((track && Y.triedFetch[videoId]) || (!track && elapsed > 5000))) {
            if (Y.enableCc(videoId)) log('youtube cc enabled', videoId);
          }

          if (Date.now() - lastAsk > 2000) {
            lastAsk = Date.now();
            Y.askMain(videoId);
          }
          if (elapsed > 20000) break;
          await sleep(400);
        }
        if (!alive(token)) return null;

        const track = Y.pickTrack(Y.tracksByVideo[videoId] || Y.domTracks(videoId));
        if (track) {
          Y.installHide();
          return { track };   // cues() makes a final attempt (and re-checks the bridge cache)
        }
        // Nothing usable: leave the player's own caption UI as it was.
        Y.dropHide();
        Y.restoreCc();
        return null;
      },

      async cues(handle, token, alive) {
        const Y = SOURCES.youtube;
        if (handle && handle.body) {
          const cues = parseTimedtextBody(handle.body);
          if (cues.length) return cues;
        }
        // By the time a queued track fetch runs, the bridge may have the
        // player's own copy already.
        const videoId = ytVideoId();
        const timed = videoId && Y.timedByVideo[videoId];
        if (timed && timed.body && !timed.tlang &&
            String(timed.lang || '').toLowerCase().split('-')[0] === 'en') {
          const cues = parseTimedtextBody(timed.body);
          if (cues.length) return cues;
        }
        const track = handle && handle.track;
        if (!track) return null;
        let text = await Y.fetchText(Y.withFmt(track.baseUrl, 'json3'));
        if (!alive(token)) return null;
        let cues = text ? parseTimedtextBody(text) : [];
        if (!cues.length) {
          text = await Y.fetchText(Y.withFmt(track.baseUrl, null));
          if (!alive(token)) return null;
          cues = text ? parseTimedtextBody(text) : [];
        }
        return cues.length ? cues : null;
      },

      hold() {
        SOURCES.youtube.installHide();
      },

      ready(handle) {
        return !!(handle && (handle.body || handle.track));
      },

      watch(handle) {
        SOURCES.youtube.installHide();
      },

      release() {
        SOURCES.youtube.dropHide();
        SOURCES.youtube.restoreCc();
      }
    },

    /* X keeps its (auto-generated) captions in the HLS playlist of the
       tweet's video: the public syndication endpoint names the master
       playlist for a tweet's media, the master lists a subtitle rendition,
       and that rendition is a .vtt segment whose timestamps are already
       absolute. The tweet a <video> belongs to comes from its article
       element, so — unlike YouTube — no page-world bridge is needed. The
       trade-off: syndication only knows public tweets, so protected, DM and
       broadcast videos simply report that no English captions were found. */
    x: {
      hideEl: null,

      tweetId(video) {
        return xTweetId(video);
      },

      async fetchText(url) {
        try {
          const reply = await chrome.runtime.sendMessage({ type: 'fetchCaption', url });
          if (reply && reply.ok && typeof reply.text === 'string' && reply.text.trim()) {
            return reply.text;
          }
          if (reply && !reply.ok) log('x fetch', reply.error);
        } catch (e) {
          log('x fetch', String((e && e.message) || e));
        }
        return null;
      },

      // Which of the tweet's video media is this element showing? Duration
      // is the strongest signal (a grid/modal player reports it once
      // metadata loads); the element's index inside its article is the
      // fallback, then simply the first video media.
      videoMedia(list) {
        return (Array.isArray(list) ? list : []).filter(
          (m) => m && m.video_info && Array.isArray(m.video_info.variants)
        );
      },

      pickMedia(list, video) {
        const vids = SOURCES.x.videoMedia(list);
        if (!vids.length) return null;
        const dur = video && Number(video.duration);
        if (Number.isFinite(dur) && dur > 0) {
          let best = null, bestDiff = Infinity;
          for (const m of vids) {
            const d = Number(m.video_info.duration_millis || 0) / 1000;
            const diff = Math.abs(d - dur);
            if (d > 0 && diff < bestDiff) { best = m; bestDiff = diff; }
          }
          if (best && bestDiff <= 2.5) return best;
        }
        try {
          const art = video.closest && video.closest('article');
          if (art) {
            const idx = Array.prototype.indexOf.call(art.querySelectorAll('video'), video);
            if (idx >= 0 && vids[idx]) return vids[idx];
          }
        } catch (e) {}
        return vids[0];
      },

      installHide() {
        const X = SOURCES.x;
        if (X.hideEl && X.hideEl.isConnected) return;
        let el = document.getElementById('tr-sub-x-hide');
        if (!el) {
          el = document.createElement('style');
          el.id = 'tr-sub-x-hide';
          // X's player renders caption text into a Shaka text container when
          // one is present; hiding it stops the native captions doubling
          // ours. (Selector unverified against a logged-in player — if it
          // matches nothing the rule is simply inert.)
          el.textContent = '.shaka-text-container{display:none!important}';
        }
        (document.head || document.documentElement).appendChild(el);
        X.hideEl = el;
      },

      dropHide() {
        const X = SOURCES.x;
        try { if (X.hideEl) X.hideEl.remove(); } catch (e) {}
        X.hideEl = null;
      },

      // Muted autoplay previews scroll through the feed constantly; spending
      // a translation on each glanced-at video would waste the quota. Attach
      // only to a video on a status/modal page (opened on purpose, often
      // watched muted — X captions are built for exactly that) or one the
      // viewer unmuted; it must also be on screen, not a recycled article
      // waiting below the fold.
      candidate(video) {
        const onStatusPage = /\/status\/\d+/.test(location.pathname);
        if (video.muted && !onStatusPage) return false;
        if (!SOURCES.x.tweetId(video)) return false;
        const r = video.getBoundingClientRect();
        if (r.width * r.height <= 10000) return false;
        return r.bottom > 0 && r.top < window.innerHeight &&
               r.right > 0 && r.left < window.innerWidth;
      },

      async acquire(video, token, alive) {
        const X = SOURCES.x;
        const tweetId = X.tweetId(video);
        if (!tweetId) return null;
        // The syndication endpoint is the public embed view of a tweet; it
        // answers with the tweet's media (master HLS variant included) and
        // needs no session — which is also why it cannot see protected
        // tweets. A token parameter is required but its value is ignored.
        const url = 'https://cdn.syndication.twimg.com/tweet-result?id=' +
          encodeURIComponent(tweetId) + '&lang=en&token=a';
        const t0 = Date.now();
        while (alive(token)) {
          const text = await X.fetchText(url);
          if (!alive(token)) return null;
          if (text) {
            let data = null;
            try { data = JSON.parse(text); } catch (e) {}
            if (data) {
              // The endpoint answered; its media list is authoritative, so
              // no retry can conjure a master playlist it did not return.
              const media = X.pickMedia(data.mediaDetails, video);
              if (!media) return null;
              // Keep every media's master, picked one first: in a grid or
              // quoted tweet the duration/index guess can land on a media
              // without captions, and cues() then falls through to the next.
              const ordered = [media].concat(
                X.videoMedia(data.mediaDetails).filter((m) => m !== media)
              );
              const masters = [];
              for (const m of ordered) {
                const v = (m.video_info.variants || []).find(
                  (x) => /mpegurl/i.test(x.content_type || '') && x.url
                );
                if (v) masters.push(v.url);
              }
              if (!masters.length) return null;
              log('x masters', masters.length, 'tweet', tweetId);
              // Resolve the subtitle rendition now: "master exists but has
              // no English track" is a definitive no-captions answer (plenty
              // of videos simply have none), and the core can only say
              // "no English captions" when acquire returns null. A master
              // that fails to download is transient and keeps polling.
              let fetchedAny = false;
              for (const masterUrl of masters) {
                if (!alive(token)) return null;
                const masterText = await X.fetchText(masterUrl);
                if (!alive(token)) return null;
                if (!masterText) continue;
                fetchedAny = true;
                const track = pickHlsTrack(parseHlsMaster(masterText, masterUrl));
                if (track) {
                  log('x english track', track.language || track.name);
                  return { masterUrl, masterUrls: masters, trackUri: track.uri };
                }
                log('x master has no english track', masterUrl.slice(0, 80));
              }
              if (fetchedAny) return null;
              // fall through to the polling retry below
            }
          }
          if (Date.now() - t0 > 20000) return null;
          await sleep(1500);
        }
        return null;
      },

      segmentCues(text, offset) {
        // X prefixes the transcript with this marker inside the first cue.
        const clean = String(text || '').replace(/\(Captions are auto-generated\)\s*\n?/g, '');
        const trimmed = clean.trim();
        let cues = trimmed.charAt(0) === '<' ? parseTtml(clean) : parseVtt(clean);
        // Single-segment renditions carry absolute times; multi-segment ones
        // may restart near zero, in which case shift by the playlist offset.
        if (offset > 0 && cues.length && cues[0].s < offset - 1) {
          cues = cues.map((c) => ({ s: c.s + offset, e: c.e + offset, en: c.en, flat: c.flat }));
        }
        return cues.filter((c) => c.flat);
      },

      // Fetch one subtitle rendition (media playlist of .vtt segments, or a
      // direct caption file) and assemble its cues. Sets lastError on the
      // failure paths so the overlay chip can name the broken step.
      async cuesFromTrack(trackUri, token, alive) {
        const X = SOURCES.x;
        let segments;
        if (/\.(vtt|srt|ttml)($|\?)/i.test(trackUri) || trackUri.indexOf('/subtitles/') !== -1) {
          segments = [{ uri: trackUri, dur: 0 }];
        } else {
          const listText = await X.fetchText(trackUri);
          if (!alive(token)) return null;
          if (!listText) {
            log('x subs playlist fetch failed', trackUri.slice(0, 100));
            X.lastError = 'altyazı listesi alınamadı';
            return null;
          }
          segments = parseHlsMediaPlaylist(listText, trackUri);
          if (!segments.length) {
            log('x subs playlist has no segments', trackUri.slice(0, 100));
            X.lastError = 'segment listesi boş';
            return null;
          }
        }

        const out = [];
        let offset = 0;
        let failedSegs = 0;
        for (const seg of segments.slice(0, 1000)) {
          if (!alive(token)) return null;
          const text = await X.fetchText(seg.uri);
          if (text) {
            for (const c of X.segmentCues(text, offset)) out.push(c);
          } else {
            failedSegs++;
          }
          offset += seg.dur || 0;
        }
        log('x cues from track', out.length, 'failed segs', failedSegs, 'of', segments.length);
        if (!out.length) {
          X.lastError = 'segmentlerden satır çıkmadı (' + segments.length + ' segment)';
          return null;
        }
        return out.sort((a, b) => a.s - b.s);
      },

      async cues(handle, token, alive) {
        const X = SOURCES.x;
        X.lastError = '';
        if (handle && handle.trackUri) {
          const fromTrack = await X.cuesFromTrack(handle.trackUri, token, alive);
          return fromTrack && fromTrack.length ? fromTrack : null;
        }
        const masters = handle && handle.masterUrls && handle.masterUrls.length
          ? handle.masterUrls
          : (handle && handle.masterUrl ? [handle.masterUrl] : []);
        if (!masters.length) return null;

        for (const masterUrl of masters) {
          if (!alive(token)) return null;
          const masterText = await X.fetchText(masterUrl);
          if (!alive(token)) return null;
          if (!masterText) {
            log('x master fetch failed', masterUrl.slice(0, 100));
            X.lastError = 'master alınamadı';
            continue;
          }
          const allTracks = parseHlsMaster(masterText, masterUrl);
          const track = pickHlsTrack(allTracks);
          if (!track) {
            const langs = allTracks.map((t) => t.language || t.name).filter(Boolean);
            log('x master has no english track', langs);
            X.lastError = 'İngilizce track yok' + (langs.length ? ' (' + langs.join(', ') + ')' : '');
            continue;
          }

          const fromTrack = await X.cuesFromTrack(track.uri, token, alive);
          if (!alive(token)) return null;
          if (fromTrack && fromTrack.length) return fromTrack;
        }
        return null;
      },

      hold() {},
      ready(handle) {
        return !!(handle && (handle.trackUri || handle.masterUrl));
      },
      watch() {
        SOURCES.x.installHide();
      },
      release() {
        SOURCES.x.dropHide();
      }
    }
  };

  const source = SOURCES[SITE.source];

  // youtube-main.js (MAIN world) hands the player response and the player's
  // own timedtext body over through DOM events; they only exist on YouTube
  // pages, so the listeners are registered for that source alone.
  if (SITE.source === 'youtube') {
    const Y = SOURCES.youtube;
    document.addEventListener('trsub:caption-tracks', (e) => {
      const d = e && e.detail;
      if (!d || !d.videoId || !Array.isArray(d.tracks)) return;
      const tracks = d.tracks.filter((t) => t && t.baseUrl).map((t) => Y.normalizeTrack(t));
      if (tracks.length) Y.tracksByVideo[d.videoId] = tracks;
    });
    document.addEventListener('trsub:timedtext', (e) => {
      const d = e && e.detail;
      if (!d || !d.videoId || !d.body) return;
      Y.timedByVideo[d.videoId] = {
        body: String(d.body),
        url: String(d.url || ''),
        lang: String(d.lang || ''),
        tlang: String(d.tlang || '')
      };
    });
    // The bridge may have captured both before this script loaded.
    Y.askMain(ytVideoId());
  }

  /* ------------------------------------------------------------- overlay */

  let st = null;

  function buildOverlay(video) {
    const host = SITE.host ? SITE.host(video) : video.parentElement;
    if (!host) return null;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';

    const root = document.createElement('div');
    root.className = 'cfsub-root';
    root.setAttribute('dir', 'ltr');

    const chip = document.createElement('div');
    chip.className = 'cfsub-chip';
    chip.style.display = 'none';

    const box = document.createElement('div');
    box.className = 'cfsub-box';

    const tr = document.createElement('div');
    tr.className = 'cfsub-tr';

    const en = document.createElement('div');
    en.className = 'cfsub-en';
    en.setAttribute('dir', 'ltr');

    box.appendChild(tr);
    box.appendChild(en);
    root.appendChild(chip);
    root.appendChild(box);
    host.appendChild(root);

    return { host, root, box, tr, en, chip };
  }

  function applyStyle() {
    if (!st || !st.ui) return;
    const w = st.video.getBoundingClientRect().width || 900;   // 0 while the player is still laid out
    const k = Math.max(0.65, Math.min(1.8, w / 900));
    st.ui.root.style.bottom = Math.round(S.bottomOffset * k) + 'px';
    st.ui.tr.style.fontSize = Math.round(S.fontSize * k) + 'px';
    st.ui.tr.style.fontFamily = S.fontStack || '';
    st.ui.en.style.fontSize = Math.round(S.fontSize * 0.68 * k) + 'px';
    st.ui.en.style.display = S.showEnglish ? '' : 'none';
  }

  // In fullscreen an overlay left outside the fullscreen element is invisible
  function onFullscreenChange() {
    if (!st || !st.ui) return;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl && !fsEl.contains(st.ui.root)) {
      if (getComputedStyle(fsEl).position === 'static') fsEl.style.position = 'relative';
      fsEl.appendChild(st.ui.root);
    } else if (!fsEl && st.ui.host && st.ui.root.parentElement !== st.ui.host) {
      st.ui.host.appendChild(st.ui.root);
    }
    applyStyle();
  }

  function setChip(text, kind) {
    if (!st || !st.ui) return;
    const c = st.ui.chip;
    if (!text) { c.style.display = 'none'; return; }
    c.textContent = text;
    c.className = 'cfsub-chip' + (kind ? ' cfsub-chip--' + kind : '');
    c.style.display = '';
  }

  /* -------------------------------------------------------------- render */

  function render() {
    if (!st || !st.ui || !st.cues.length) return;
    const i = cueIndexAt(st.cues, st.video.currentTime);
    if (i === st.lastIndex) return;
    st.lastIndex = i;

    if (i < 0) {
      st.ui.box.style.visibility = 'hidden';
      st.ui.tr.textContent = '';
      st.ui.en.textContent = '';
      return;
    }

    const cue = st.cues[i];
    const trText = st.tr[i];
    st.ui.box.style.visibility = 'visible';
    st.ui.tr.textContent = trText || '';
    st.ui.tr.style.opacity = trText ? '1' : '0';
    // until the translation arrives, keep the English so the area is not blank
    st.ui.en.textContent = (S.showEnglish || !trText) ? cue.en : '';
    st.ui.en.style.display = (S.showEnglish || !trText) ? '' : 'none';
  }

  /* --------------------------------------------------------- translation */

  function closePort() {
    if (!st) return;
    if (st.keepAlive) { clearInterval(st.keepAlive); st.keepAlive = null; }
    const port = st.port;
    st.port = null;
    if (port) { try { port.disconnect(); } catch (e) {} }
  }

  function requestTranslation() {
    if (!st || !st.cues.length) return;
    closePort();

    const firstMissing = st.tr.findIndex((x, i) => !x && st.cues[i].flat);
    if (firstMissing === -1) { setChip('', null); return; }

    let port;
    try {
      port = chrome.runtime.connect({ name: 'coursera-tr-sub' });
    } catch (e) {
      setChip('Eklenti yeniden yüklendi — sayfayı yenileyin', 'err');
      return;
    }
    st.port = port;
    const myToken = st.token;

    // Chrome can put the service worker to sleep while a slow model request
    // is in flight; the port then drops and the job restarts from scratch.
    // A message every 15 s resets that idle timer for as long as we need it.
    // The same ticker shows elapsed time, so a slow model does not look
    // frozen at "Çevriliyor…".
    let shown = 0, total = 0, ticks = 0, retryUntil = 0;
    st.keepAlive = setInterval(() => {
      ticks++;
      if (ticks % 15 === 0) {
        try { port.postMessage({ type: 'ping' }); } catch (e) {}
      }
      if (!st || st.token !== myToken || st.port !== port) return;
      const left = retryUntil ? Math.ceil((retryUntil - Date.now()) / 1000) : 0;
      if (left > 0) {
        setChip('Hız sınırı — ' + left + ' sn sonra yeniden denenecek…', 'warn');
        return;
      }
      retryUntil = 0;
      const count = total ? ' ' + shown + '/' + total : '';
      setChip('Çevriliyor…' + count + (ticks >= 3 ? ' · ' + ticks + ' sn' : ''), null);
    }, 1000);

    port.onMessage.addListener((m) => {
      if (!st || st.token !== myToken) return;
      if (m.type === 'start') {
        st.totalBatches = m.total;
        total = m.total;
        retryUntil = 0;
        setChip('Çevriliyor… 0/' + m.total, null);
      } else if (m.type === 'retry') {
        // the model answered 429; show the wait instead of a frozen counter
        retryUntil = Date.now() + Math.max(1, m.wait) * 1000;
        setChip('Hız sınırı — ' + m.wait + ' sn sonra yeniden denenecek…', 'warn');
      } else if (m.type === 'batch') {
        for (let k = 0; k < m.texts.length; k++) {
          const idx = m.from + k;
          if (idx < st.tr.length && m.texts[k]) st.tr[idx] = m.texts[k];
        }
        st.reconnects = 0;   // a delivered batch proves the port is healthy
        shown = m.done;
        total = m.total;
        retryUntil = 0;
        st.lastIndex = -2;   // force render() to pick the text up again
        render();
        setChip(m.done >= m.total ? '' : 'Çevriliyor… ' + m.done + '/' + m.total, null);
      } else if (m.type === 'done') {
        setChip('', null);
        st.reconnects = 0;
        closePort();
      } else if (m.type === 'error') {
        closePort();
        if (m.code === 'nokey') {
          // The background knows which provider's key is missing; naming the
          // wrong one here sent people looking at the working provider.
          setChip((m.message || 'API anahtarı ayarlanmamış.') + ' Eklenti simgesine tıklayın.', 'err');
        } else {
          setChip('Hata: ' + m.message, 'err');
        }
      }
    });

    port.onDisconnect.addListener(() => {
      if (!st || st.token !== myToken || st.port !== port) return;
      st.port = null;
      if (st.keepAlive) { clearInterval(st.keepAlive); st.keepAlive = null; }
      // the service worker went to sleep; resume from the first untranslated batch
      const stillMissing = st.tr.some((x, i) => !x && st.cues[i].flat);
      if (stillMissing && st.reconnects < 5) {
        st.reconnects++;
        setTimeout(() => { if (st && st.token === myToken) requestTranslation(); }, 1200);
      } else if (stillMissing) {
        // Out of retries: say so instead of leaving "Çevriliyor…" on screen.
        setChip('Çeviri bağlantısı kesildi — sayfayı yenileyin', 'err');
      }
    });

    port.postMessage({
      type: 'translate',
      startIndex: firstMissing,
      lines: st.cues.map((c) => c.flat)
    });
  }

  /* --------------------------------------------------------- attach flow */

  let tokenSeq = 0;
  const alive = (token) => !!st && st.token === token;

  function detach() {
    if (!st) return;
    closePort();
    try { if (st.ui && st.ui.root.parentElement) st.ui.root.remove(); } catch (e) {}
    source.release(st.handle);
    for (const off of st.offs) { try { off(); } catch (e) {} }
    st = null;
  }

  // retries only guards the cue-harvest retry; a new video resets it to zero.
  async function attach(video, retries) {
    detach();
    const token = ++tokenSeq;
    st = {
      token, video, ui: null, handle: null,
      cues: [], fa: [], lastIndex: -1, offs: [], port: null, keepAlive: null,
      totalBatches: 0, reconnects: 0, retries: retries || 0,
      srcKey: video.currentSrc || '',
      path: SITE.pathKey ? SITE.pathKey() : location.pathname
    };

    st.ui = buildOverlay(video);
    if (!st.ui) { st = null; return; }
    applyStyle();
    st.ui.box.style.visibility = 'hidden';

    const handle = await source.acquire(video, token, alive);
    if (!alive(token)) return;
    if (!handle) {
      setChip('Bu videoda İngilizce altyazı yok', 'warn');
      return;
    }
    st.handle = handle;

    // The watchdog must not tear down an attach whose cue harvest is still
    // in flight: sources that fetch sequentially (X: master → playlist →
    // segments) routinely take longer than the watchdog's 1 s tick, and a
    // mid-flight detach would abort them via the token check forever.
    st.cueLoading = true;
    const cues = await source.cues(handle, token, alive);
    if (!alive(token)) return;
    st.cueLoading = false;
    if (!cues || !cues.length) {
      setChip('Bu videonun altyazısı yüklenemedi' +
        (source.lastError ? ' — ' + source.lastError : ''), 'warn');
      return;
    }

    st.cues = cues;
    st.tr = new Array(cues.length).fill('');
    st.lastIndex = -1;
    log('cues', cues.length, location.pathname);

    const onTime = () => render();
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('seeked', onTime);
    st.offs.push(() => {
      video.removeEventListener('timeupdate', onTime);
      video.removeEventListener('seeked', onTime);
    });

    source.watch(handle, video, st.offs);

    const ro = new ResizeObserver(() => applyStyle());
    ro.observe(video);
    st.offs.push(() => ro.disconnect());

    render();
    if (S.enabled) requestTranslation();
  }

  /* ------------------------------------------------------------ watchdog */

  function check() {
    if (!S.enabled || (SITE.active && !SITE.active())) {
      if (st) detach();
      return;
    }
    const v = pickVideo();
    if (!v) {
      if (st) detach();
      return;
    }

    const src = v.currentSrc || '';
    if (st && st.video === v && !st.srcKey && src) st.srcKey = src;   // src filled in late, not a new video

    if (!st || st.video !== v ||
        st.path !== (SITE.pathKey ? SITE.pathKey() : location.pathname) ||
        (!SITE.ignoreSrc && st.srcKey && src && st.srcKey !== src)) {
      attach(v);
    } else if (st.ui && !st.ui.root.isConnected) {
      // the page threw the overlay away — rebuild it
      attach(v);
    } else {
      source.hold(st.handle);
      // if the cues never arrived (the track was disabled mid-flight), try again
      if (st.handle && !st.cues.length && !st.cueLoading && st.retries < 3 && source.ready(st.handle)) {
        attach(v, st.retries + 1);
      }
    }
  }

  /* ------------------------------------------------------------- wiring */

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let restyle = false, retranslate = false, toggled = false;

    for (const k of Object.keys(changes)) {
      if (k === 'enabled') { S.enabled = changes[k].newValue; toggled = true; }
      else if (k === SITE_KEY || APPEARANCE_KEYS.indexOf(k) !== -1) restyle = true;
      else if (k === 'model' || k === 'apiKey' || k === 'keepTerms' ||
               k === 'provider' || k === 'geminiKey' || k === 'openrouterKey' ||
               k === 'geminiModel' || k === 'openrouterModel') {
        retranslate = true;   // translation cached under the previous setting no longer applies
      }
    }

    if (!restyle && !retranslate && !toggled) return;

    loadSettings().then(() => {
      if (toggled) { check(); return; }
      if (restyle && st) { applyStyle(); st.lastIndex = -2; render(); }
      if (retranslate && st && st.cues.length) {
        st.tr = new Array(st.cues.length).fill('');
        st.reconnects = 0;
        st.lastIndex = -2;
        render();
        requestTranslation();
      }
    });
  });

  // The popup asks the active tab which site it is on, so it can edit that
  // site's appearance settings.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'whichSite') {
      sendResponse({ id: SITE.id, label: SITE.label, attached: !!(st && st.cues.length) });
    }
  });

  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  loadSettings().then(() => {
    check();
    setInterval(check, 1000);
  });
})();
