'use strict';

/* Settings panel.
 *
 * Global settings (provider, keys, model, terms switch, master on/off) apply
 * everywhere. Appearance settings are stored per site under "site:<id>",
 * because the players differ — the control bar of one site sits higher than
 * another's. The active tab is asked which site it is on, so the panel edits
 * that site.
 */

const GLOBAL_DEFAULTS = {
  enabled: true,
  keepTerms: true,
  provider: 'openrouter',
  geminiModel: 'gemini-3.5-flash-lite',
  openrouterModel: 'deepseek/deepseek-v4.1-flash-1017'
};

// Suggested models per provider. "Modeller" merges the live list on top.
const MODEL_DEFAULTS = {
  gemini: [
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash'
  ],
  openrouter: [
    'deepseek/deepseek-v4.1-flash-1017',
    'deepseek/deepseek-v4.1-flash',
    'deepseek/deepseek-v4-pro',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'nvidia/nemotron-3.5-lightning:free'
  ]
};

// Mirrors the SITES table in content.js
const SITE_DEFAULTS = {
  coursera: { bottomOffset: 72 },
  vimeo: { bottomOffset: 64 },
  udemy: { bottomOffset: 64 },
  youtube: { bottomOffset: 80 },
  x: { bottomOffset: 64 }
};

const APPEARANCE_DEFAULTS = {
  showEnglish: true,
  fontSize: 26,
  bottomOffset: 72,
  fontStack: ''
};
const APPEARANCE_KEYS = Object.keys(APPEARANCE_DEFAULTS);

// Shared tail for every choice, so the text never breaks if the font is missing
const FONT_TAIL = '"Inter", "Roboto", "Segoe UI", "SF Pro Text", Arial, sans-serif';

const FONTS = [
  { probe: null,            label: 'Sistem varsayılanı' },
  { probe: 'Inter',         label: 'Inter' },
  { probe: 'Roboto',        label: 'Roboto' },
  { probe: 'Segoe UI',      label: 'Segoe UI' },
  { probe: 'Helvetica Neue',label: 'Helvetica Neue' },
  { probe: 'Arial',         label: 'Arial' },
  { probe: 'Verdana',       label: 'Verdana' },
  { probe: 'Tahoma',        label: 'Tahoma' },
  { probe: 'Trebuchet MS',  label: 'Trebuchet MS' },
  { probe: 'Georgia',       label: 'Georgia' },
  { probe: 'Times New Roman', label: 'Times New Roman' }
];

const stackFor = (probe) => (probe ? '"' + probe + '", ' + FONT_TAIL : '');

const $ = (id) => document.getElementById(id);
const statusEl = $('status');

let siteId = null;   // null means the active tab is not a supported site
let provider = GLOBAL_DEFAULTS.provider;

function setStatus(text, cls) {
  statusEl.textContent = text || '';
  statusEl.className = cls || '';
}

function modelKey(p) { return p === 'gemini' ? 'geminiModel' : 'openrouterModel'; }
function listKey(p) { return p === 'gemini' ? 'geminiModelList' : 'openrouterModelList'; }

function storedModel(g, p) {
  if (p === 'gemini') return g.geminiModel || g.model || MODEL_DEFAULTS.gemini[0];
  return g.openrouterModel || MODEL_DEFAULTS.openrouter[0];
}

function updateProviderUI() {
  $('openrouterFields').style.display = provider === 'openrouter' ? '' : 'none';
  $('geminiFields').style.display = provider === 'gemini' ? '' : 'none';
}

// The video silently stays untranslated when the selected provider has no
// key, so say it in the panel instead of leaving the field looking optional.
function warnMissingKey() {
  const id = provider === 'gemini' ? 'geminiKey' : 'openrouterKey';
  const label = provider === 'gemini' ? 'Google AI' : 'OpenRouter';
  if ($(id).value.trim()) {
    setStatus('', '');
    return;
  }
  setStatus(label + ' anahtarı kaydedilmemiş — anahtarı yazıp Kaydet\'e basın.', 'err');
}

// Is the font installed on this machine? Measure the text width against three
// base fonts; if it never differs, the browser fell back, so the font is absent.
function fontAvailable(name) {
  const sample = 'Türkçe Yazı Tipi Denemesi Wgi 123 ĞÜŞİÖÇ';
  const ctx = document.createElement('canvas').getContext('2d');
  return ['monospace', 'sans-serif', 'serif'].some((base) => {
    ctx.font = '72px ' + base;
    const w0 = ctx.measureText(sample).width;
    ctx.font = '72px "' + name + '", ' + base;
    return Math.abs(ctx.measureText(sample).width - w0) > 0.5;
  });
}

function fillFonts(selectedStack) {
  const sel = $('fontFamily');
  sel.innerHTML = '';
  let missing = 0;
  for (const f of FONTS) {
    const have = !f.probe || fontAvailable(f.probe);
    if (!have) missing++;
    const o = document.createElement('option');
    o.value = stackFor(f.probe);
    o.textContent = f.label + (have ? '' : ' (yüklü değil)');
    o.disabled = !have;
    if (f.probe) o.style.fontFamily = stackFor(f.probe);
    sel.appendChild(o);
  }
  // if the saved choice is no longer available, fall back to the default
  sel.value = selectedStack || '';
  if (sel.selectedIndex < 0 || sel.options[sel.selectedIndex].disabled) sel.value = '';
  $('fontHint').textContent = missing
    ? 'Yüklü olmayan yazı tipleri devre dışıdır.'
    : '';
}

function fillModels(list, selected) {
  const sel = $('model');
  const models = Array.from(new Set(
    [...(list || []), ...MODEL_DEFAULTS[provider], selected].filter(Boolean)
  ));
  sel.innerHTML = '';
  for (const m of models) {
    const o = document.createElement('option');
    o.value = m; o.textContent = m;
    sel.appendChild(o);
  }
  sel.value = selected || MODEL_DEFAULTS[provider][0];
}

/* ------------------------------------------------------- site detection */

function detectSite() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab) return resolve(null);
      try {
        chrome.tabs.sendMessage(tab.id, { type: 'whichSite' }, (res) => {
          void chrome.runtime.lastError;   // no content script on this page
          resolve(res && res.id ? res : null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  });
}

/* ------------------------------------------------------------- settings */

// Same merge order as content.js, so panel and page always agree
function effectiveAppearance(stored) {
  const legacy = {};
  for (const k of APPEARANCE_KEYS) {
    if (stored[k] !== undefined) legacy[k] = stored[k];
  }
  return Object.assign(
    {},
    APPEARANCE_DEFAULTS,
    (siteId && SITE_DEFAULTS[siteId]) || {},
    legacy,
    (siteId && stored['site:' + siteId]) || {}
  );
}

async function saveAppearance(key, value) {
  if (!siteId) return;
  const k = 'site:' + siteId;
  const got = await chrome.storage.local.get(k);
  const next = Object.assign({}, got[k] || {}, { [key]: value });
  await chrome.storage.local.set({ [k]: next });
}

function activeSettings() {
  const out = {
    provider,
    geminiKey: $('geminiKey').value.trim(),
    openrouterKey: $('openrouterKey').value.trim()
  };
  out[modelKey(provider)] = $('model').value;
  return out;
}

async function load() {
  const site = await detectSite();
  siteId = site && site.id;

  const line = $('siteLine');
  if (siteId) {
    line.className = 'siteline';
    line.innerHTML = 'Bu sekmenin sitesi: <b></b> — Görünüm ayarları yalnızca bu site için kaydedilir.';
    line.querySelector('b').textContent = site.label;
  } else {
    line.className = 'siteline off';
    line.innerHTML = '<b>Bu sayfa desteklenmiyor.</b> Şu an Coursera, Udemy, Vimeo, YouTube ve X. Çeviri ayarlarını buradan değiştirebilirsiniz.';
    $('appearance').classList.add('dim');
  }

  const stored = await chrome.storage.local.get(null);
  const g = Object.assign({}, GLOBAL_DEFAULTS, stored);
  provider = g.provider === 'gemini' ? 'gemini' : 'openrouter';

  $('provider').value = provider;
  updateProviderUI();

  const a = effectiveAppearance(stored);

  $('enabled').checked = g.enabled !== false;
  $('keepTerms').checked = g.keepTerms !== false;
  $('geminiKey').value = g.geminiKey || g.apiKey || '';
  $('openrouterKey').value = g.openrouterKey || '';
  $('showEnglish').checked = a.showEnglish !== false;
  $('fontSize').value = a.fontSize;
  $('bottomOffset').value = a.bottomOffset;
  fillFonts(a.fontStack);
  fillModels(stored[listKey(provider)], storedModel(g, provider));

  chrome.runtime.sendMessage({ type: 'cacheStats' }, (r) => {
    void chrome.runtime.lastError;
    if (r && r.ok) $('cacheInfo').textContent = 'Çeviri önbelleği: ' + r.count + ' grup';
  });

  warnMissingKey();
}

/* -------------------------------------------------------------- wiring */

// Instant changes — no save button needed
$('provider').addEventListener('change', async () => {
  provider = $('provider').value === 'gemini' ? 'gemini' : 'openrouter';
  await chrome.storage.local.set({ provider });
  updateProviderUI();
  const stored = await chrome.storage.local.get(null);
  const g = Object.assign({}, GLOBAL_DEFAULTS, stored);
  fillModels(stored[listKey(provider)], storedModel(g, provider));
  warnMissingKey();
});

// Keys used to need the save button; typing one and switching straight to the
// video left it unsaved.
for (const id of ['geminiKey', 'openrouterKey']) {
  $(id).addEventListener('change', async () => {
    await chrome.storage.local.set({ [id]: $(id).value.trim() });
    setStatus('Anahtar kaydedildi.', 'ok');
  });
}

$('enabled').addEventListener('change', () =>
  chrome.storage.local.set({ enabled: $('enabled').checked }));
$('keepTerms').addEventListener('change', () =>
  chrome.storage.local.set({ keepTerms: $('keepTerms').checked }));

$('showEnglish').addEventListener('change', () =>
  saveAppearance('showEnglish', $('showEnglish').checked));
$('fontSize').addEventListener('input', () =>
  saveAppearance('fontSize', Number($('fontSize').value)));
$('bottomOffset').addEventListener('input', () =>
  saveAppearance('bottomOffset', Number($('bottomOffset').value)));
$('fontFamily').addEventListener('change', () =>
  saveAppearance('fontStack', $('fontFamily').value));

$('model').addEventListener('change', () =>
  chrome.storage.local.set({ [modelKey(provider)]: $('model').value }));

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set(activeSettings());
  setStatus('Kaydedildi.', 'ok');
});

$('test').addEventListener('click', async () => {
  await chrome.storage.local.set(activeSettings());
  setStatus('Test ediliyor…', '');
  $('test').disabled = true;
  chrome.runtime.sendMessage({ type: 'testKey', provider }, (r) => {
    $('test').disabled = false;
    if (r && r.ok) setStatus('Anahtar çalışıyor ✓  Örnek: ' + r.sample, 'ok');
    else setStatus('Başarısız: ' + ((r && r.error) || 'yanıt gelmedi'), 'err');
  });
});

$('refresh').addEventListener('click', async () => {
  await chrome.storage.local.set(activeSettings());
  setStatus('Model listesi alınıyor…', '');
  $('refresh').disabled = true;
  chrome.runtime.sendMessage({ type: 'listModels', provider }, async (r) => {
    $('refresh').disabled = false;
    if (r && r.ok) {
      await chrome.storage.local.set({ [listKey(provider)]: r.models });
      fillModels(r.models, $('model').value);
      setStatus(r.models.length + ' model bulundu.', 'ok');
    } else {
      setStatus('Başarısız: ' + ((r && r.error) || 'yanıt gelmedi'), 'err');
    }
  });
});

$('clear').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'clearCache' }, (r) => {
    if (r && r.ok) {
      $('cacheInfo').textContent = 'Çeviri önbelleği: 0 grup';
      setStatus(r.removed + ' grup silindi.', 'ok');
    }
  });
});

load();
