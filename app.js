'use strict';
/* Margarita's Garden — V3.0 */
const APP_VERSION = '3.0.0';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));
const day = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const plus = (s, n) => { const d = new Date(s + 'T12:00:00'); d.setDate(d.getDate() + n); return day(d); };
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

let db, state, tab = 'home', selected = null, undo = null, tour = 0, pending = null, aiResult = null, swWaiting = null;
const T = (en, ru) => state.lang === 'ru' ? ru : en;
const L = o => o ? (state.lang === 'ru' ? o.ru : o.en) : '';
const S = p => SPECIES.find(s => s.id === p.species);
const plantName = p => p.name || (S(p) ? L(S(p)) : (p.label && MODEL_NAMES[p.label] ? MODEL_NAMES[p.label][state.lang === 'ru' ? 1 : 0] : T('Unnamed plant', 'Растение без названия')));
const active = () => state.plants.filter(p => !p.archived);
const logsOf = p => state.logs.filter(l => l.plant === p.id).sort((a, b) => b.date.localeCompare(a.date) || state.logs.indexOf(b) - state.logs.indexOf(a));
const fmtDate = s => { if (!isDate(s)) return s || ''; return new Date(s + 'T12:00:00').toLocaleDateString(state.lang === 'ru' ? 'ru-RU' : 'en-CA', { day: 'numeric', month: 'long' }); };

/* ---------- storage (same database, store and key as V1/V2) ---------- */
const newPlant = (species, extra = {}) => ({ id: uid(), species, name: '', room: '', pot: 0, material: 'plastic', light: 'medium', nudge: 0, photos: [], paused: false, archived: false, ...extra });
const defaults = () => ({ schema: 2, lang: 'ru', advanced: false, scale: 100, welcome: true, tourV2: false,
  plants: SPECIES.map(s => ({ ...newPlant(s.id), id: s.id })), logs: [], health: [], backup: null });

function openDB() { return new Promise((res, rej) => { const r = indexedDB.open('margaritas-garden', 1); r.onupgradeneeded = () => r.result.createObjectStore('state'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
function idbGet(key) { return new Promise((res, rej) => { const r = db.transaction('state').objectStore('state').get(key); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
function idbPut(key, val) { return new Promise((res, rej) => { const tx = db.transaction('state', 'readwrite'); tx.objectStore('state').put(val, key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); }); }
const save = () => idbPut('main', state);

/* Additive migration: keeps every existing plant, log and setting; only fills in missing fields. */
function migrate(v) {
  const d = defaults();
  if (!v || typeof v !== 'object') return d;
  const out = { ...v };
  out.lang = v.lang === 'en' ? 'en' : 'ru';
  out.advanced = !!v.advanced;
  out.scale = [100, 115, 130, 150].includes(Number(v.scale)) ? Number(v.scale) : 100;
  out.plants = Array.isArray(v.plants) ? v.plants.filter(p => p && typeof p.id === 'string').map(p => ({
    ...newPlant(typeof p.species === 'string' ? p.species : ''), ...p,
    pot: Math.max(0, Number(p.pot) || 0), nudge: Math.max(-10, Math.min(30, Number(p.nudge) || 0)),
    photos: [], paused: !!p.paused, archived: !!p.archived,
    light: ['low', 'medium', 'bright'].includes(p.light) ? p.light : 'medium',
    material: ['plastic', 'ceramic', 'terracotta'].includes(p.material) ? p.material : 'plastic' })) : d.plants;
  const ids = new Set(out.plants.map(p => p.id));
  out.logs = Array.isArray(v.logs) ? v.logs.filter(l => l && ids.has(l.plant) && isDate(l.date) && typeof l.type === 'string').map(l => ({ id: l.id || uid(), plant: l.plant, type: l.type, date: l.date, note: typeof l.note === 'string' ? l.note : '' })) : [];
  out.health = Array.isArray(v.health) ? v.health.filter(h => h && ids.has(h.plant) && isDate(h.date)).map(h => ({ id: h.id || uid(), plant: h.plant, date: h.date, rating: Math.max(1, Math.min(5, Number(h.rating) || 3)), note: String(h.note || '') })) : [];
  // V1/V2 users who already finished an introduction are not shown it again
  out.tourV2 = !!v.tourV2;
  out.schema = 2;
  return out;
}

async function change(fn, msg, withUndo = true) {
  const before = structuredClone(state);
  try { fn(); await save(); undo = withUndo ? before : null; render(); if (msg !== false) toast(msg || T('Saved', 'Сохранено'), withUndo); }
  catch (e) { console.error(e); state = before; render(); alert(T('Could not save. Check the iPad storage.', 'Не удалось сохранить. Проверьте память iPad.')); }
}

let toastTimer;
function toast(s, u = false) {
  const t = $('#toast');
  t.innerHTML = '<span>' + esc(s) + '</span>' + (u ? ' <button type="button" data-a="undo">' + T('Undo', 'Отменить') + '</button>' : '');
  t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 8000);
}

/* ---------- adaptive check schedule (rule-based, not AI) ---------- */
// Southern Ontario seasons: indoor heating dries soil slowly in deep winter light
const season = () => { const m = new Date().getMonth() + 1; return [12, 1, 2].includes(m) ? [1.5, 'Winter', 'Зима'] : [3, 4, 5].includes(m) ? [1, 'Spring', 'Весна'] : [6, 7, 8].includes(m) ? [0.8, 'Summer', 'Лето'] : [1.2, 'Autumn', 'Осень']; };
function interval(p) {
  const base = S(p)?.baseDays || 10;
  const f = season()[0] * (p.light === 'bright' ? 0.85 : p.light === 'low' ? 1.25 : 1) * (p.material === 'terracotta' ? 0.85 : 1) * (p.pot > 25 ? 1.15 : p.pot && p.pot < 12 ? 0.85 : 1);
  const recent = logsOf(p).filter(l => l.type === 'check').slice(0, 4);
  const adapt = recent.reduce((a, l) => a + (l.note === 'wet' ? 0.12 : l.note === 'dry' ? -0.08 : 0), 0);
  const h = state.health.filter(x => x.plant === p.id).sort((a, b) => b.date.localeCompare(a.date))[0];
  const sick = h && h.rating <= 2 ? 1.1 : 1; // stressed plants use less water — check a little later
  return Math.max(2, Math.round(base * f * sick * (1 + adapt) + Number(p.nudge || 0)));
}
function due(p) {
  if (p.paused) return null;
  const l = logsOf(p).find(l => ['water', 'check'].includes(l.type));
  if (!l) return day();
  return plus(l.date, l.type === 'water' ? interval(p) : l.note === 'wet' ? 4 : l.note === 'moist' ? 2 : 1);
}
const isDue = p => { const d = due(p); return d !== null && d <= day(); };

const LOGTYPES = { water: ['Watered', 'Полив'], fertilize: ['Fed', 'Подкормка'], prune: ['Pruned', 'Обрезка'], repot: ['Repotted', 'Пересадка'], other: ['Note', 'Заметка'], check: ['Soil check', 'Проверка грунта'] };
const logType = t => T(...(LOGTYPES[t] || LOGTYPES.other));
const MOIST = { dry: ['Dry', 'Сухо'], moist: ['Moist', 'Влажно'], wet: ['Wet', 'Мокро'] };

/* ---------- small view helpers ---------- */
const btn = (a, label, id = '', cls = '', extra = '') => `<button type="button" class="${cls}" data-a="${a}" data-id="${esc(id)}" ${extra}>${label}</button>`;
function photoFor(speciesId, alt, cls = 'photo') {
  if (SPECIES.some(s => s.id === speciesId)) return `<img class="${cls}" alt="${esc(alt)}" src="img/public-${speciesId}.jpg" data-fallback="img/${speciesId}.svg" decoding="async">`;
  return `<img class="${cls}" alt="${esc(alt)}" src="img/unknown.svg">`;
}
const pic = (p, cls) => photoFor(p.species, plantName(p), cls);
function status(p) { const d = due(p); return d === null ? T('Resting — paused', 'Отдых — пауза') : d <= day() ? T('Check soil today', 'Проверить грунт сегодня') : T('Next check: ', 'Проверка: ') + fmtDate(d); }
function tile(p) { const d = isDue(p); return `<button type="button" class="plant ${d ? 'due' : ''}" data-a="profile" data-id="${esc(p.id)}" aria-label="${esc(plantName(p) + '. ' + status(p))}">${pic(p)}<strong>${esc(plantName(p))}</strong><small>${d ? '● ' : ''}${esc(status(p))}</small></button>`; }

/* ---------- onboarding illustrations (inline SVG, no external files) ---------- */
const ILL = {
  plants: `<svg viewBox="0 0 240 150" aria-hidden="true"><g>${[0, 1, 2, 3].map(i => `<rect x="${10 + i * 57}" y="20" width="50" height="70" rx="9" fill="#fff" stroke="#9fcf73" stroke-width="3"/><path d="M${35 + i * 57} 75c-12-10-12-30 0-40c12 10 12 30 0 40z" fill="${['#3f9d4a', '#7cc242', '#2f7f3f', '#5fb35a'][i]}"/>`).join('')}<circle cx="64" cy="112" r="16" fill="#ffd23f"/><path d="M58 112l5 5 9-10" stroke="#173e29" stroke-width="4" fill="none" stroke-linecap="round"/></g></svg>`,
  check: `<svg viewBox="0 0 240 150" aria-hidden="true"><path d="M40 70h120l-12 70H52z" fill="#e07a5f"/><rect x="34" y="58" width="132" height="16" rx="6" fill="#c9623f"/><path d="M45 74h110" stroke="#6b4a2b" stroke-width="10"/><path d="M110 10c-6 0-10 6-10 12v50c0 6 4 10 10 10s10-4 10-10V22c0-6-4-12-10-12z" fill="#f2c9a5" stroke="#b98a64" stroke-width="2"/>${[['#fff0b0', 'Dry'], ['#d2efff', 'Moist'], ['#bfe3f7', 'Wet']].map(([c], i) => `<rect x="${178}" y="${20 + i * 40}" width="54" height="32" rx="8" fill="${c}" stroke="#173e29" stroke-width="2"/>`).join('')}</svg>`,
  water: `<svg viewBox="0 0 240 150" aria-hidden="true"><path d="M40 60h80v60c0 8-6 14-14 14H54c-8 0-14-6-14-14z" fill="#4aa3df"/><path d="M120 75l55-30" stroke="#4aa3df" stroke-width="10" stroke-linecap="round"/><path d="M40 70c-25 0-25 40 0 40" stroke="#4aa3df" stroke-width="8" fill="none"/>${[0, 1, 2].map(i => `<path d="M${182 + i * 12} ${60 + i * 8}c-4 6-4 10 0 12c4-2 4-6 0-12z" fill="#7cc8f5"/>`).join('')}<rect x="120" y="105" width="110" height="34" rx="10" fill="#247c3e"/><path d="M135 122l7 7 13-14" stroke="#fff" stroke-width="4" fill="none"/></svg>`,
  calendar: `<svg viewBox="0 0 240 150" aria-hidden="true"><rect x="40" y="20" width="160" height="120" rx="14" fill="#fff" stroke="#e07a5f" stroke-width="4"/><rect x="40" y="20" width="160" height="30" rx="14" fill="#e07a5f"/><text x="120" y="108" text-anchor="middle" font-size="44" font-weight="700" fill="#173e29" font-family="system-ui">9:00</text></svg>`,
  settings: `<svg viewBox="0 0 240 150" aria-hidden="true"><text x="40" y="95" font-size="40" font-weight="700" fill="#173e29" font-family="system-ui">Aa</text><text x="100" y="105" font-size="64" font-weight="700" fill="#173e29" font-family="system-ui">Aa</text><rect x="40" y="118" width="160" height="10" rx="5" fill="#d9f3a9"/><circle cx="150" cy="123" r="11" fill="#247c3e"/><rect x="175" y="25" width="50" height="30" rx="8" fill="#d5f2fc"/><text x="200" y="46" text-anchor="middle" font-size="16" font-weight="700" fill="#173e29" font-family="system-ui">RU/EN</text></svg>`
};
const TOUR = [
  { ill: '<img src="icon-512.png" alt="" class="daisy">', t: ['Welcome, Margarita!', 'Добро пожаловать, Маргарита!'], b: ['This garden app was made just for you.', 'Это приложение для сада сделано специально для вас.'], ded: true },
  { ill: ILL.plants, t: ['Your plants', 'Ваши растения'], b: ['Home shows all your plants. Tap a photo to open that plant.', 'На главной — все ваши растения. Нажмите на фото, чтобы открыть растение.'] },
  { ill: ILL.check, t: ['Check the soil first', 'Сначала проверьте грунт'], b: ['Touch the soil, then tap Dry, Moist or Wet. The app plans the next check for you.', 'Потрогайте грунт и нажмите «Сухо», «Влажно» или «Мокро». Приложение само назначит следующую проверку.'] },
  { ill: ILL.water, t: ['Record real watering', 'Отмечайте настоящий полив'], b: ['Only after you water, tap “I watered this plant”. Checking alone is never counted as watering.', 'Только после полива нажмите «Я полила растение». Одна проверка не считается поливом.'] },
  { ill: ILL.calendar, t: ['Care and reminders', 'Уход и напоминания'], b: ['The Care tab lists plants to check today. In Settings you can add a daily 9 AM reminder to Calendar.', 'Во вкладке «Уход» — растения для проверки. В настройках можно добавить ежедневное напоминание на 9 утра в Календарь.'] },
  { ill: ILL.settings, t: ['Make it yours', 'Настройте под себя'], b: ['In Settings: language, bigger text, add a plant by photo or from pictures.', 'В настройках: язык, крупный текст, добавление растения по фото или из списка.'] }
];

/* ---------- views ---------- */
function viewTour() {
  const q = TOUR[tour], last = tour === TOUR.length - 1;
  return `<section class="welcome" aria-labelledby="tourTitle"><div class="ill">${q.ill}</div><p class="step">${T('Step', 'Шаг')} ${tour + 1} / ${TOUR.length}</p><h1 id="tourTitle">${T(...q.t)}</h1><p class="lead">${T(...q.b)}</p>${q.ded ? `<p class="dedication">${T('For Mom, with love. — Samuel', 'Мамочке, с любовью. — Samuel')}</p>` : ''}
  <div class="tourbtns">${tour ? btn('tourBack', T('Back', 'Назад'), '', 'secondary') : ''}${btn(last ? 'tourDone' : 'tourNext', last ? T('Open my garden', 'Открыть мой сад') : T('Continue', 'Продолжить'), '', 'primary')}</div>${last ? '' : btn('tourDone', T('Skip introduction', 'Пропустить знакомство'), '', 'link')}</section>`;
}
function viewHome() {
  const a = active(), d = a.filter(isDue);
  return `<h1>${T('Hello, Margarita!', 'Здравствуйте, Маргарита!')}</h1>
  <button type="button" class="banner ${d.length ? '' : 'ok'}" data-a="tab" data-id="care"><span>${d.length ? T('Plants to check today: ', 'Проверить сегодня: ') + '<b>' + d.length + '</b>' : T('All plants are fine today', 'Сегодня всё в порядке')}</span><span aria-hidden="true">›</span></button>
  ${updateBanner()}
  <div class="plantgrid">${a.map(tile).join('')}</div>${a.length ? '' : `<p>${T('No plants yet.', 'Пока нет растений.')}</p>${btn('add', T('Add a plant', 'Добавить растение'), '', 'primary wide')}`}`;
}
function viewCare() {
  const a = active(), d = a.filter(isDue), up = a.filter(p => due(p) && !isDue(p)).sort((x, y) => due(x).localeCompare(due(y))), paused = a.filter(p => p.paused);
  return `<h1>${T('Care', 'Уход')}</h1><p class="lead">${T('Check the soil first. Water only if the plant needs it.', 'Сначала проверьте грунт. Поливайте, только если нужно.')} <span class="muted">${T('Season: ', 'Сезон: ')}${T(season()[1], season()[2])}</span></p>
  <h2>${T('To check today', 'Проверить сегодня')}</h2>${d.length ? `<div class="plantgrid">${d.map(tile).join('')}</div>` : `<p class="card">${T('Nothing to check today.', 'Сегодня проверять ничего не нужно.')}</p>`}
  <h2>${T('Coming up', 'Ближайшие проверки')}</h2><div class="list">${up.map(p => `<button type="button" class="listrow" data-a="profile" data-id="${esc(p.id)}">${pic(p, 'thumb')}<span>${esc(plantName(p))}</span><span class="muted">${fmtDate(due(p))}</span></button>`).join('') || '—'}</div>
  ${paused.length ? `<h2>${T('Resting (paused)', 'Отдыхают (пауза)')}</h2><div class="list">${paused.map(p => `<button type="button" class="listrow" data-a="profile" data-id="${esc(p.id)}">${pic(p, 'thumb')}<span>${esc(plantName(p))}</span></button>`).join('')}</div>` : ''}`;
}
function guide(p) {
  const s = S(p);
  if (!s) return `<div class="facts"><div><b>${T('Light', 'Свет')}</b><p>${L(GENERIC.light)}</p></div><div><b>${T('Water', 'Полив')}</b><p>${L(GENERIC.water)}</p></div></div><p class="note">${T('There is no detailed care guide for this plant in the app yet.', 'Подробной памятки для этого растения в приложении пока нет.')}</p>`;
  return `<div class="facts"><div><b>☀ ${T('Light', 'Свет')}</b><p>${L(s.light)}</p></div><div><b>💧 ${T('Water', 'Полив')}</b><p>${L(s.water)}</p></div><div><b>${T('Temperature', 'Температура')}</b><p>${s.temp} °C</p></div><div><b>${T('Humidity', 'Влажность')}</b><p>${s.humidity}%</p></div></div>
  <details><summary>${T('Pot and soil', 'Горшок и грунт')}</summary><p>${L(s.soil)}</p><p>${T('Repot only when roots are crowded, usually in spring. Choose a pot 2–5 cm wider. Orchids like a snug pot; a bulb needs a pot just wider than the bulb.', 'Пересаживайте только при тесных корнях, обычно весной. Горшок шире на 2–5 см. Орхидее нужен тесный горшок, луковице — чуть шире луковицы.')}</p></details>
  <details><summary>${T('Common problems', 'Частые проблемы')}</summary><ul>${(state.lang === 'ru' ? s.problems.ru : s.problems.en).map(x => `<li>${esc(x)}</li>`).join('')}</ul></details>
  <details><summary>${T('Feeding and pruning', 'Подкормка и обрезка')}</summary><p>${L(s.maintenance)}</p><p>${T('No routine feeding while the plant is resting in winter.', 'Не подкармливайте в период зимнего покоя.')}</p></details>
  <details><summary>${T('Safety', 'Безопасность')}</summary><p>${L(s.safety)}</p></details>`;
}
function viewProfile(p) {
  if (!p) return viewHome();
  const lastW = logsOf(p).find(x => x.type === 'water'), lastC = logsOf(p).find(x => x.type === 'check'), d = due(p);
  const hist = logsOf(p).slice(0, 30);
  return `${btn('tab', '‹ ' + T('My garden', 'Мой сад'), 'home', 'back')}
  <div class="profilehead">${pic(p, 'photo detailphoto')}<div><h1>${esc(plantName(p))}</h1>${p.room ? `<p class="muted">${esc(p.room)}</p>` : ''}
  <p><b>${T('Last watered:', 'Последний полив:')}</b> ${lastW ? fmtDate(lastW.date) : T('not recorded yet', 'ещё не отмечен')}</p>
  ${lastC ? `<p><b>${T('Last soil check:', 'Последняя проверка:')}</b> ${fmtDate(lastC.date)} — ${T(...(MOIST[lastC.note] || ['—', '—']))}</p>` : ''}
  <p><b>${T('Next check:', 'Следующая проверка:')}</b> ${d === null ? T('paused while resting', 'на паузе (покой)') : d <= day() ? T('today', 'сегодня') : fmtDate(d)}</p>
  ${btn('edit', T('Name and room', 'Название и комната'), p.id, 'secondary small')}</div></div>
  <section class="card checkcard"><h2>${T('1. How does the soil feel?', '1. Какой грунт на ощупь?')}</h2><p>${S(p) ? L(S(p).water) : L(GENERIC.water)}</p>
  <div class="row moist">${['dry', 'moist', 'wet'].map(v => btn('check', T(...MOIST[v]), v, 'm-' + v)).join('')}</div>
  <h2>${T('2. Did you water?', '2. Вы полили?')}</h2>${btn('water', '💧 ' + T('I watered this plant', 'Я полила растение'), '', 'primary wide')}</section>
  ${p.paused ? `<p class="card note">${T('Checks are paused while this plant rests.', 'Проверки на паузе, пока растение отдыхает.')} ${btn('pause', T('Resume checks', 'Возобновить проверки'), p.id, 'secondary')}</p>` : ''}
  ${guide(p)}
  <details><summary>${T('Other care: feeding, pruning, repotting', 'Другое: подкормка, обрезка, пересадка')}</summary><div class="row">${['fertilize', 'prune', 'repot', 'other'].map(t => btn('log', logType(t), t, 'secondary')).join('')}</div>
  <div class="row">${btn('health', T('Health note', 'Заметка о состоянии'), '', 'secondary')}${p.paused ? '' : btn('pause', T('Pause checks (resting)', 'Пауза (растение отдыхает)'), p.id, 'secondary')}</div></details>
  <details><summary>${T('Care history', 'История ухода')}</summary>${hist.length ? `<ul class="history">${hist.map(l => `<li><span>${fmtDate(l.date)} · ${logType(l.type)}${l.type === 'check' ? ' — ' + T(...(MOIST[l.note] || ['', ''])) : l.note ? ' — ' + esc(l.note) : ''}</span>${btn('removeLog', T('Delete', 'Удалить'), l.id, 'link')}</li>`).join('')}</ul>` : '<p>—</p>'}
  ${state.health.filter(h => h.plant === p.id).sort((a, b) => b.date.localeCompare(a.date)).map(h => `<p>${fmtDate(h.date)} · ${T('Health', 'Состояние')} ${h.rating}/5 ${esc(h.note)}</p>`).join('')}</details>
  ${state.advanced ? `<details><summary>${T('Advanced details', 'Подробности')}</summary><p>${T('Check interval after watering:', 'Интервал проверки после полива:')} ${interval(p)} ${T('days', 'дн.')}</p><p>${T('Pot', 'Горшок')}: ${p.pot ? p.pot + ' cm' : '—'} · ${T('Light', 'Свет')}: ${p.light}</p>${S(p) ? `<p class="muted">${esc(L(S(p).features))}</p>` : ''}</details>` : ''}`;
}
function viewSettings() {
  return `<h1>${T('Settings', 'Настройки')}</h1>${updateBanner()}
  <section class="card settings">
  ${btn('add', '＋ ' + T('Add a plant', 'Добавить растение'), '', 'primary')}
  ${btn('language', T('Language: English — switch to Russian', 'Язык: русский — переключить на английский'))}
  <div><p id="sizeLabel"><b>${T('Text size', 'Размер текста')}</b></p><div class="row" role="group" aria-labelledby="sizeLabel">${[100, 115, 130, 150].map(n => btn('scale', n + '%', n, state.scale === n ? 'selected' : 'secondary', `aria-pressed="${state.scale === n}"`)).join('')}</div></div>
  ${btn('calendar', T('Add 9 AM daily reminder to Calendar', 'Добавить напоминание на 9 утра в Календарь'))}
  ${btn('mode', state.advanced ? T('Switch to Simple Mode', 'Включить простой режим') : T('Show Advanced Mode', 'Включить расширенный режим'))}
  ${btn('tourAgain', T('Replay introduction', 'Повторить знакомство'))}</section>
  ${state.advanced ? `<section class="card settings"><h2>${T('Advanced', 'Расширенный режим')}</h2>
   ${btn('backup', T('Back up care records (file)', 'Сохранить копию записей (файл)'))}${btn('restore', T('Restore care records from file', 'Восстановить записи из файла'))}
   ${state.plants.filter(p => p.archived).length ? `<h3>${T('Archived plants', 'Архив')}</h3>` + state.plants.filter(p => p.archived).map(p => btn('unarchive', T('Restore: ', 'Вернуть: ') + esc(plantName(p)), p.id, 'secondary')).join('') : ''}
   <div id="aiStatus" class="muted"></div></section>` : ''}
  <section class="card"><h2>${T('Offline', 'Без интернета')}</h2><p id="offline" class="muted">${T('Checking…', 'Проверка…')}</p><p class="small muted">${T('Records are kept only on this iPad. Make a backup now and then (Advanced Mode).', 'Записи хранятся только на этом iPad. Время от времени делайте копию (расширенный режим).')}</p></section>
  <section class="card about"><h2>${T('About', 'О приложении')}</h2><img src="icon-192.png" alt="" width="64" height="64"><p class="dedication">${T('For Mom, with love. — Samuel', 'Мамочке, с любовью. — Samuel')}</p><p class="muted">${T("Margarita’s Garden", 'Сад Маргариты')} ${APP_VERSION}</p><p><a href="credits.html">${T('Photo credits and licences', 'Авторы фотографий и лицензии')}</a></p></section>`;
}
function viewAdd() {
  return `${btn('tab', '‹ ' + T('Settings', 'Настройки'), 'settings', 'back')}<h1>${T('Add a plant', 'Добавить растение')}</h1>
  <section class="card"><h2>${T('Recognise from a photo', 'Узнать по фото')}</h2><div id="aiBox"><p class="muted">${T('Checking…', 'Проверка…')}</p></div></section>
  <h2>${T('Or choose the plant that looks like yours', 'Или выберите похожее растение')}</h2>
  <div class="plantgrid">${SPECIES.map(s => `<button type="button" class="plant" data-a="pickSpecies" data-id="${s.id}">${photoFor(s.id, L(s))}<strong>${esc(L(s))}</strong></button>`).join('')}
  <button type="button" class="plant" data-a="pickSpecies" data-id="">${photoFor('', T('Other plant', 'Другое растение'))}<strong>${T('Other plant', 'Другое растение')}</strong></button></div>`;
}
function viewConfirm() {
  const c = pending; if (!c) return viewAdd();
  const s = SPECIES.find(x => x.id === c.species);
  const title = s ? L(s) : c.label ? MODEL_NAMES[c.label][state.lang === 'ru' ? 1 : 0] : T('Other plant', 'Другое растение');
  return `${btn('add', '‹ ' + T('Back', 'Назад'), '', 'back')}<h1>${T('Add this plant?', 'Добавить это растение?')}</h1>
  <div class="profilehead">${photoFor(c.species, title, 'photo detailphoto')}<div><h2>${esc(title)}</h2>${s ? `<p>${esc(L(s.features))}</p>` : `<p>${T('No detailed care guide yet — you will get simple soil-check reminders.', 'Подробной памятки пока нет — будут простые напоминания проверить грунт.')}</p>`}
  <label>${T('Room (optional)', 'Комната (необязательно)')}<input id="newRoom" autocomplete="off"></label>
  ${s ? '' : `<label>${T('Name', 'Название')}<input id="newName" autocomplete="off" value="${esc(c.label ? title : '')}"></label>`}</div></div>
  <div class="row">${btn('add', T('Cancel', 'Отмена'), '', 'secondary')}${btn('confirmAdd', T('Add to my garden', 'Добавить в мой сад'), '', 'primary')}</div>`;
}
function updateBanner() { return swWaiting ? `<div class="card update"><p>${T('A new version of the app is ready.', 'Готова новая версия приложения.')}</p>${btn('applyUpdate', T('Update now', 'Обновить сейчас'), '', 'primary')}</div>` : ''; }

function render() {
  document.documentElement.lang = state.lang;
  document.documentElement.style.fontSize = 20 * state.scale / 100 + 'px';
  $('#brand').textContent = T("Margarita’s Garden", 'Сад Маргариты');
  $('#lang').textContent = state.lang === 'ru' ? 'English' : 'Русский';
  $('#lang').setAttribute('aria-label', state.lang === 'ru' ? 'Switch to English' : 'Переключить на русский');
  const onboarding = !state.tourV2;
  document.body.classList.toggle('onboarding', onboarding);
  const navTab = ['profile'].includes(tab) ? 'home' : ['add', 'confirm', 'edit'].includes(tab) ? 'settings' : tab;
  $('#nav').innerHTML = [['home', 'Home', 'Главная', '⌂'], ['care', 'Care', 'Уход', '✿'], ['settings', 'Settings', 'Настройки', '⚙']].map(([id, en, ru, ic]) => btn('tab', `<span aria-hidden="true">${ic}</span>${T(en, ru)}`, id, navTab === id ? 'active' : '', navTab === id ? 'aria-current="page"' : '')).join('');
  const p = state.plants.find(x => x.id === selected);
  let out;
  if (onboarding) out = viewTour();
  else if (tab === 'care') out = viewCare();
  else if (tab === 'profile') out = viewProfile(p);
  else if (tab === 'settings') out = viewSettings();
  else if (tab === 'add') out = viewAdd();
  else if (tab === 'confirm') out = viewConfirm();
  else out = viewHome();
  // keep expandable sections open across re-renders of the same screen
  const key = tab + ':' + (selected || ''), openNow = [...document.querySelectorAll('#app details')].map(d => d.open);
  const keep = render.lastKey === key ? openNow : [];
  $('#app').innerHTML = out;
  document.querySelectorAll('#app details').forEach((d, i) => { if (keep[i]) d.open = true; });
  render.lastKey = key;
  if (tab === 'settings' && !onboarding) refreshStatus();
  if (tab === 'add' && !onboarding) renderAI();
}
function go(t, id) { tab = t; if (id !== undefined) selected = id; render(); window.scrollTo(0, 0); $('#app h1')?.focus?.(); }

/* ---------- dialogs (no prompt()/required gestures) ---------- */
function dialog(html, onOk) {
  const d = $('#dlg');
  d.innerHTML = `<form method="dialog">${html}<div class="row">${btn('dlgCancel', T('Cancel', 'Отмена'), '', 'secondary')}<button class="primary" value="ok">${T('Save', 'Сохранить')}</button></div></form>`;
  d.querySelector('[data-a=dlgCancel]').onclick = () => d.close('cancel');
  d.onclose = () => { if (d.returnValue === 'ok') onOk(new FormData(d.querySelector('form'))); d.returnValue = ''; };
  d.showModal();
}
function editPlant(p) {
  dialog(`<h2>${esc(plantName(p))}</h2><label>${T('Name', 'Название')}<input name="name" value="${esc(p.name)}" placeholder="${esc(S(p) ? L(S(p)) : '')}"></label><label>${T('Room', 'Комната')}<input name="room" value="${esc(p.room)}"></label>
  ${state.advanced ? `<label>${T('Pot diameter (cm)', 'Диаметр горшка (см)')}<input name="pot" type="number" inputmode="numeric" min="0" max="120" value="${p.pot || ''}"></label>
  <label>${T('Light where it stands', 'Свет на месте')}<select name="light">${[['low', 'Low', 'Мало'], ['medium', 'Medium', 'Средне'], ['bright', 'Bright', 'Ярко']].map(([v, en, ru]) => `<option value="${v}" ${p.light === v ? 'selected' : ''}>${T(en, ru)}</option>`).join('')}</select></label>
  <label>${T('Pot material', 'Материал горшка')}<select name="material">${[['plastic', 'Plastic', 'Пластик'], ['ceramic', 'Glazed ceramic', 'Глазурованная керамика'], ['terracotta', 'Terracotta (clay)', 'Терракота (глина)']].map(([v, en, ru]) => `<option value="${v}" ${p.material === v ? 'selected' : ''}>${T(en, ru)}</option>`).join('')}</select></label>
  <label>${T('Adjust check interval (days, − sooner / + later)', 'Поправка интервала (дни, − раньше / + позже)')}<input name="nudge" type="number" min="-10" max="30" value="${p.nudge || 0}"></label>
  <p>${btn('archive', T('Move to archive', 'Убрать в архив'), p.id, 'danger')}</p>` : ''}`, f => {
    change(() => { p.name = String(f.get('name') || '').trim().slice(0, 60); p.room = String(f.get('room') || '').trim().slice(0, 60);
      if (state.advanced) { p.pot = Math.max(0, Math.min(120, Number(f.get('pot')) || 0)); p.light = f.get('light'); p.material = f.get('material'); p.nudge = Math.max(-10, Math.min(30, Number(f.get('nudge')) || 0)); } });
  });
}

/* ---------- photo recognition UI ---------- */
async function renderAI() {
  const box = $('#aiBox'); if (!box) return;
  if (!('caches' in window) || !window.WebAssembly) { box.innerHTML = `<p>${T('This browser cannot run photo recognition. Please choose from the pictures below.', 'Этот браузер не поддерживает распознавание. Выберите растение ниже.')}</p>`; return; }
  let m; try { m = await Recognizer.getManifest(); } catch (e) { box.innerHTML = `<p>${T('Photo recognition is not available right now. Please choose from the pictures below.', 'Распознавание сейчас недоступно. Выберите растение ниже.')}</p>`; return; }
  const ok = await Recognizer.isInstalled();
  const mb = Math.round(m.files.reduce((a, f) => a + f.size, 0) / 1e6);
  const notList = NOT_RECOGNISABLE.map(id => L(SPECIES.find(s => s.id === id))).join(', ');
  if (!ok) { box.innerHTML = `<p>${T(`Photo recognition needs a one-time download (about ${mb} MB). After that it works without internet, and your photos never leave the iPad.`, `Для распознавания нужно один раз скачать данные (около ${mb} МБ). Потом оно работает без интернета, а фото не покидают iPad.`)}</p>${btn('aiInstall', T('Download recognition', 'Скачать распознавание'), '', 'primary wide')}<p class="muted small">${T('Cannot recognise: ', 'Не распознаёт: ')}${esc(notList)}.</p>`; return; }
  if (aiResult) { box.innerHTML = aiResultHtml(); return; }
  box.innerHTML = `<p>${T('Take a clear photo of the whole plant, or choose one from your photos. The photo stays on this iPad.', 'Сфотографируйте растение целиком или выберите фото. Фото остаётся на этом iPad.')}</p>${btn('aiPhoto', '📷 ' + T('Take or choose a photo', 'Сделать или выбрать фото'), '', 'primary wide')}<p class="muted small">${T('Suggestions can be wrong — you always confirm. Cannot recognise: ', 'Подсказки могут ошибаться — вы всегда подтверждаете сами. Не распознаёт: ')}${esc(notList)}.</p>`;
}
function aiResultHtml() {
  const r = aiResult;
  // merge model labels that mean the same catalogue plant
  const merged = new Map();
  for (const x of r.ranked) { const key = MODEL_TO_CATALOGUE[x.label] ? 'cat:' + MODEL_TO_CATALOGUE[x.label] : 'lbl:' + x.label; const e = merged.get(key) || { key, label: x.label, species: MODEL_TO_CATALOGUE[x.label] || '', p: 0 }; e.p += x.p; merged.set(key, e); }
  const top = [...merged.values()].sort((a, b) => b.p - a.p).slice(0, 3);
  const sure = top[0].p >= r.threshold;
  const word = p => p >= 0.7 ? T('Likely', 'Вероятно') : p >= r.threshold ? T('Possible', 'Возможно') : T('Unlikely', 'Маловероятно');
  return `<p><b>${sure ? T('Best matches — tap the right one:', 'Похожие растения — выберите своё:') : T('Not sure. This may be a plant the app does not know, or the photo is unclear. Try another photo in good light, or choose from the pictures below.', 'Не уверено. Возможно, приложение не знает это растение или фото нечёткое. Попробуйте другое фото при хорошем свете или выберите растение ниже.')}</b></p>
  <div class="list">${top.map(x => { const name = x.species ? L(SPECIES.find(s => s.id === x.species)) : MODEL_NAMES[x.label][state.lang === 'ru' ? 1 : 0]; return `<button type="button" class="listrow" data-a="aiChoose" data-id="${esc(x.key)}">${photoFor(x.species, name, 'thumb')}<span>${esc(name)}${x.species ? '' : `<br><small class="muted">${T('no care guide yet', 'памятки пока нет')}</small>`}</span><span class="muted">${word(x.p)} · ${Math.round(x.p * 100)}%</span></button>`; }).join('')}</div>
  <p class="note small">${T('Suggestions can be wrong. The app cannot recognise ', 'Подсказки могут ошибаться. Приложение не распознаёт ')}${esc(NOT_RECOGNISABLE.map(id => L(SPECIES.find(s => s.id === id))).join(T(' or ', ' и ')))}${T(' — choose those from the pictures below.', ' — их выберите на картинках ниже.')}</p>
  <div class="row">${btn('aiPhoto', T('Try another photo', 'Другое фото'), '', 'secondary')}${btn('aiClear', T('Clear', 'Сбросить'), '', 'secondary')}</div>`;
}
function pickPhoto() {
  return new Promise(res => { const i = document.createElement('input'); i.type = 'file'; i.accept = 'image/*'; i.onchange = () => res(i.files[0] || null); i.click(); });
}

/* ---------- service worker, updates, offline readiness ---------- */
async function refreshStatus() {
  const el = $('#offline'); if (!el) return;
  let txt = T('Offline use is not ready yet. Open the app once with internet.', 'Работа без интернета ещё не готова. Откройте приложение один раз с интернетом.');
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg?.active) {
      const ans = await new Promise(res => { const ch = new MessageChannel(); ch.port1.onmessage = e => res(e.data); reg.active.postMessage({ type: 'STATUS' }, [ch.port2]); setTimeout(() => res(null), 4000); });
      if (ans && ans.missing === 0) txt = T(`Ready: the app works without internet (version ${ans.version}).`, `Готово: приложение работает без интернета (версия ${ans.version}).`);
      else if (ans) txt = T(`Not ready: ${ans.missing} file(s) missing. Open the app with internet.`, `Не готово: не хватает файлов (${ans.missing}). Откройте приложение с интернетом.`);
    }
    if (await Recognizer.isInstalled()) txt += ' ' + T('Photo recognition is installed.', 'Распознавание установлено.');
  } catch (e) { console.warn(e); }
  el.textContent = txt;
  const ai = $('#aiStatus');
  if (ai && await Recognizer.isInstalled().catch(() => false)) ai.innerHTML = btn('aiRemove', T('Remove photo recognition (frees space)', 'Удалить распознавание (освободить место)'), '', 'secondary');
}
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(reg => {
    const track = w => w && w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) { swWaiting = w; render(); } });
    if (reg.waiting && navigator.serviceWorker.controller) { swWaiting = reg.waiting; render(); }
    track(reg.installing);
    reg.addEventListener('updatefound', () => track(reg.installing));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(console.error);
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (swWaiting && !reloading) { reloading = true; location.reload(); } });
}

/* ---------- files ---------- */
async function exportFile(filename, data, mime) {
  const f = new File([data], filename, { type: mime });
  if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const u = URL.createObjectURL(f), a = document.createElement('a'); a.href = u; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 30000);
}
function pickFile(accept) { return new Promise(res => { const i = document.createElement('input'); i.type = 'file'; i.accept = accept; i.onchange = () => res(i.files[0] || null); i.click(); }); }
function validBackup(v) { return v && typeof v === 'object' && Array.isArray(v.plants) && Array.isArray(v.logs) && v.plants.every(p => p && typeof p.id === 'string'); }

/* ---------- actions ---------- */
const ACTIONS = {
  tab: id => go(id),
  profile: id => go('profile', id),
  tourNext: () => { tour = Math.min(TOUR.length - 1, tour + 1); render(); },
  tourBack: () => { tour = Math.max(0, tour - 1); render(); },
  tourDone: () => { tab = 'home'; change(() => { state.tourV2 = true; state.welcome = false; }, false, false); },
  tourAgain: () => { tour = 0; tab = 'home'; change(() => state.tourV2 = false, false, false); },
  language: () => change(() => state.lang = state.lang === 'ru' ? 'en' : 'ru', false, false),
  scale: id => change(() => state.scale = Number(id), false, false),
  mode: () => change(() => state.advanced = !state.advanced, false, false),
  add: () => { pending = null; go('add'); },
  pickSpecies: id => { pending = { species: id, label: '' }; go('confirm'); },
  confirmAdd: () => {
    const q = newPlant(pending.species, { room: String($('#newRoom')?.value || '').trim().slice(0, 60), name: String($('#newName')?.value || '').trim().slice(0, 60) });
    if (pending.label) q.label = pending.label;
    pending = null; aiResult = null; selected = q.id; tab = 'profile';
    change(() => state.plants.push(q), T('Plant added', 'Растение добавлено'));
  },
  edit: () => editPlant(state.plants.find(x => x.id === selected)),
  archive: id => { if (confirm(T('Move this plant to the archive? Its records are kept.', 'Убрать растение в архив? Записи сохранятся.'))) { $('#dlg').close('cancel'); tab = 'home'; change(() => state.plants.find(x => x.id === id).archived = true, T('Moved to archive', 'Перенесено в архив')); } },
  unarchive: id => change(() => state.plants.find(x => x.id === id).archived = false),
  pause: id => change(() => { const p = state.plants.find(x => x.id === id); p.paused = !p.paused; }),
  check: v => { const p = state.plants.find(x => x.id === selected); change(() => state.logs.push({ id: uid(), plant: p.id, type: 'check', date: day(), note: v }),
    v === 'dry' ? T('Recorded: dry. If the guide says it needs water, water it and tap “I watered”.', 'Записано: сухо. Если по памятке пора поливать — полейте и нажмите «Я полила».') : T('Recorded. No watering needed now — next check is planned.', 'Записано. Сейчас поливать не нужно — следующая проверка назначена.')); },
  water: () => { const p = state.plants.find(x => x.id === selected); change(() => state.logs.push({ id: uid(), plant: p.id, type: 'water', date: day(), note: '' }), T('Watering recorded', 'Полив записан')); },
  log: t => { const p = state.plants.find(x => x.id === selected);
    dialog(`<h2>${logType(t)}</h2><label>${T('Note (optional)', 'Заметка (необязательно)')}<textarea name="note" rows="3"></textarea></label>`, f => change(() => state.logs.push({ id: uid(), plant: p.id, type: t, date: day(), note: String(f.get('note') || '').trim().slice(0, 300) }))); },
  health: () => { const p = state.plants.find(x => x.id === selected);
    dialog(`<h2>${T('How does the plant look?', 'Как выглядит растение?')}</h2><div class="row rating">${[1, 2, 3, 4, 5].map(n => `<label class="pill"><input type="radio" name="rating" value="${n}" ${n === 3 ? 'checked' : ''}> ${n}</label>`).join('')}</div><p class="muted small">${T('1 = poor, 5 = excellent', '1 = плохо, 5 = отлично')}</p><label>${T('What do you notice?', 'Что вы замечаете?')}<textarea name="note" rows="3"></textarea></label>`,
      f => change(() => state.health.push({ id: uid(), plant: p.id, date: day(), rating: Number(f.get('rating')) || 3, note: String(f.get('note') || '').trim().slice(0, 300) }))); },
  removeLog: id => { if (confirm(T('Delete this entry?', 'Удалить запись?'))) change(() => state.logs = state.logs.filter(l => l.id !== id), T('Deleted', 'Удалено')); },
  undo: async () => { if (!undo) return; state = undo; undo = null; await save(); render(); toast(T('Undone', 'Отменено')); },
  backup: () => exportFile(`margaritas-garden-backup-${day()}.json`, JSON.stringify({ app: 'margaritas-garden', version: APP_VERSION, exported: new Date().toISOString(), ...state, backup: null }, null, 1), 'application/json'),
  restore: async () => {
    const f = await pickFile('.json,application/json'); if (!f) return;
    let v; try { v = JSON.parse(await f.text()); } catch (e) { alert(T('This file is not a backup.', 'Этот файл не является копией.')); return; }
    if (!validBackup(v)) { alert(T('This file is not a valid backup.', 'Файл не является правильной копией.')); return; }
    if (!confirm(T(`Replace current records with the backup (${v.plants.length} plants, ${v.logs.length} entries)? A safety copy of the current records is kept.`, `Заменить текущие записи копией (${v.plants.length} растений, ${v.logs.length} записей)? Текущие записи будут сохранены на всякий случай.`))) return;
    await idbPut('before-restore', structuredClone(state));
    const lang = state.lang, scale = state.scale;
    change(() => { state = migrate({ ...v, lang: v.lang || lang, scale: v.scale || scale, tourV2: true }); }, T('Backup restored', 'Копия восстановлена'));
  },
  calendar: async () => {
    const dt = day().replaceAll('-', ''), stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z/, 'Z');
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Margaritas Garden//EN', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT', 'UID:margaritas-garden-daily-check', 'DTSTAMP:' + stamp, 'DTSTART:' + dt + 'T090000', 'DTEND:' + dt + 'T091000', 'RRULE:FREQ=DAILY', 'SUMMARY:' + T('Check your garden', 'Проверить растения'), 'DESCRIPTION:' + T("Open Margarita's Garden", 'Откройте Сад Маргариты'), 'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + T('Check your garden', 'Проверить растения'), 'TRIGGER:PT0M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n') + '\r\n';
    await exportFile('garden-reminder.ics', ics, 'text/calendar');
    toast(T('If Calendar did not open: in the Calendar app add an event at 9:00, Repeat: Every Day.', 'Если Календарь не открылся: в приложении «Календарь» создайте событие на 9:00, повтор: каждый день.'));
  },
  applyUpdate: () => { if (swWaiting) swWaiting.postMessage({ type: 'SKIP_WAITING' }); },
  aiInstall: async () => {
    const box = $('#aiBox');
    box.innerHTML = `<p>${T('Downloading…', 'Загрузка…')} <b id="aiPct">0%</b></p><progress id="aiBar" max="100" value="0"></progress><p class="muted small">${T('Keep the app open.', 'Не закрывайте приложение.')}</p>`;
    try { await Recognizer.install(f => { const v = Math.round(f * 100); const b = $('#aiBar'), t = $('#aiPct'); if (b) b.value = v; if (t) t.textContent = v + '%'; });
      box.innerHTML = `<p>${T('Preparing…', 'Подготовка…')}</p>`; await Recognizer.load(); toast(T('Photo recognition is ready and works offline.', 'Распознавание готово и работает без интернета.')); renderAI(); }
    catch (e) { console.error(e); box.innerHTML = `<p>${T('Download did not finish. Check the internet connection and try again. The rest of the app works normally.', 'Загрузка не завершилась. Проверьте интернет и попробуйте ещё раз. Остальное приложение работает как обычно.')}</p><p class="muted small">${esc(e.message)}</p>${btn('aiInstall', T('Try again', 'Попробовать снова'), '', 'primary wide')}`; }
  },
  aiPhoto: async () => {
    const f = await pickPhoto(); if (!f) return;
    const box = $('#aiBox'); box.innerHTML = `<p role="status">${T('Looking at the photo…', 'Смотрю на фото…')}</p><progress></progress>`;
    try { aiResult = await Recognizer.classify(f); console.info('recognition ms', aiResult.ms); renderAI(); }
    catch (e) { console.error(e); aiResult = null; box.innerHTML = `<p>${T('Could not read this photo. Try another one, or choose from the pictures below.', 'Не удалось обработать фото. Попробуйте другое или выберите растение ниже.')}</p><p class="muted small">${esc(e.message)}</p>${btn('aiPhoto', T('Try another photo', 'Другое фото'), '', 'primary wide')}`; }
  },
  aiClear: () => { aiResult = null; renderAI(); },
  aiChoose: key => { const [k, v] = key.split(':'); pending = k === 'cat' ? { species: v, label: '' } : { species: '', label: v }; go('confirm'); },
  aiRemove: async () => { if (confirm(T('Remove photo recognition from this iPad? You can download it again later.', 'Удалить распознавание с iPad? Позже можно скачать снова.'))) { await Recognizer.remove(); render(); } }
};

document.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.id === 'lang') { ACTIONS.language(); return; }
  const a = b.dataset.a; if (!a || !ACTIONS[a]) return;
  e.preventDefault(); ACTIONS[a](b.dataset.id);
});
/* reference photo -> illustrated fallback if a file is missing */
document.addEventListener('error', e => { const i = e.target; if (i instanceof HTMLImageElement && i.dataset.fallback && !i.dataset.failed) { i.dataset.failed = '1'; i.src = i.dataset.fallback; } }, true);

(async () => {
  try {
    db = await openDB();
    const stored = await idbGet('main');
    if (stored && !(await idbGet('pre-v3'))) await idbPut('pre-v3', stored); // one-time safety copy before first V3 migration
    state = migrate(stored);
    await save();
    render();
    navigator.storage?.persist?.().catch(() => {});
    registerSW();
  } catch (e) { console.error(e); $('#app').textContent = 'Storage unavailable / Хранилище недоступно: ' + e.message; }
})();
