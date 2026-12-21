// index.js - v3.0 (OTP/SMS düzəlişi, tam dil dəstəyi, avtocavab/göndərmə ayrılması, bildiriş düzəlişi, lag azaldılması)
const TelegramBot = require('node-telegram-bot-api');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { Logger } = require('telegram/extensions');
const { NewMessage } = require('telegram/events');
const fetch = require('node-fetch');
const http = require('http');
const bigInt = require('big-integer');
const https = require('https');
const { createPayments } = require('./payments');
const QRCode = require('qrcode');

process.on('uncaughtException', (err) => console.error('Kritik Xəta:', err.message));
process.on('unhandledRejection', (r) => console.error('Tutulmayan Xəta:', r));
Logger.setLevel('none');

// ============ SERVER ============
const PORT = process.env.PORT || 3000;
const BOOT_AT = Date.now();
const healthServer = http.createServer((req, res) => {
  const m = process.memoryUsage();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: true, uptimeMin: Math.round((Date.now() - BOOT_AT) / 60000), rssMB: Math.round(m.rss / 1048576),
    runners: global.runningAccounts ? global.runningAccounts.size : 0, clients: global.clients ? Object.keys(global.clients).length : 0
  }));
});
healthServer.keepAliveTimeout = 65000;
healthServer.headersTimeout = 66000;
healthServer.listen(PORT, '0.0.0.0');
console.log(`Bot başladı (PID ${process.pid}, Node ${process.version}, port ${PORT}). Əvvəlki dayanma səbəbi üçün bu sətirdən əvvəlki loglara baxın.`);
const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '';
// Render pulsuz planda 15 dəq gələn sorğu olmasa server yatır. Public URL-ə ping bunu önləyir (cron-job da əlavə dəstəkdir).
if (SELF_URL) {
  let pingFails = 0;
  setInterval(async () => {
    try { const r = await fetch(SELF_URL + '/health', { timeout: 20000 }); if (!r.ok) throw new Error('HTTP ' + r.status); pingFails = 0; }
    catch (e) { if (++pingFails % 5 === 1) console.log('Self-ping xətası:', e.message); }
  }, 3 * 60 * 1000);
} else console.warn('DİQQƏT: RENDER_EXTERNAL_URL / SELF_URL yoxdur, self-ping söndürülüb. Xarici cron-job istifadə edin.');

// Təmiz bağlanma: Render yenidən başlatanda (deploy / yuxu) bağlantılar düzgün bağlansın
let shuttingDown = false;
function gracefulExit(code, why) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Bağlanır (${why})...`);
  setTimeout(() => process.exit(code), 4000).unref();
  try { bot.stopPolling().catch(() => {}); } catch (e) {}
  for (const k of Object.keys(global.clients || {})) { try { global.clients[k].client.disconnect().catch(() => {}); } catch (e) {} }
}
process.on('SIGTERM', () => gracefulExit(0, 'SIGTERM'));
process.on('SIGINT', () => gracefulExit(0, 'SIGINT'));

// ============ KONFİQ ============
const BOT_TOKEN = process.env.BOT_TOKEN || "8973379504:AAEGZlWa5_0pC-GL2oOvUXfIefyPT1GeXiY";
const API_ID = parseInt(process.env.API_ID) || 36726228;
const API_HASH = process.env.API_HASH || "59b3c57e519c9cf2463b8725bc7c4f36";
const FIREBASE_URL = "https://botadmin-53dc8-default-rtdb.europe-west1.firebasedatabase.app";
const SUPPORT_URL = "https://t.me/EliteBotSupport";
const ALL_BOTS_URL = "https://t.me/+1MsfqoAHmaQ1ZTli";
const DEFAULT_TOURS_BEFORE_PAUSE = 5;
const noticeMs = () => 10000 + Math.floor(Math.random() * 2001); // bildirişlər 10-12 san sonra silinir
const DEFAULT_PAUSE_MINUTES = 15; // normal rejim: 5 turdan sonra 15 dəq istirahət
const DEFAULT_AUTOREPLY_COOLDOWN_DAYS = 4;

// Daha sürətli polling: qısa interval, uzun-poll, keep-alive və IPv4 (Render-də gecikməni azaldır)
const bot = new TelegramBot(BOT_TOKEN, {
  polling: { interval: 100, autoStart: true, params: { timeout: 25 } },
  request: { agentOptions: { keepAlive: true, family: 4 } }
});
bot.on('polling_error', (error) => console.log('Polling xətası:', error.message));

// ============ MENYU DÜYMƏSİ ============
// "Открыть" (veb-tətbiq) düyməsi silinir; yerinə standart komanda menyusu və /start gəlir.
(async function fixMenuButton() {
  const api = (method, body) => fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeout: 20000
  }).then(r => r.json());
  try {
    const a = await api('setChatMenuButton', { menu_button: { type: 'commands' } });
    const b = await api('setMyCommands', { commands: [{ command: 'start', description: 'Start' }] });
    console.log(`Menyu düyməsi: ${a.ok ? 'commands' : a.description}; komandalar: ${b.ok ? 'ok' : b.description}`);
  } catch (e) { console.log('Menyu düyməsi dəyişmədi:', e.message); }
})();

// ============ ÖZ-ÖZÜNƏ BƏRPA (watchdog) ============
// 1) Telegram bot bağlantısı: 2 dəqdən bir yoxlanır. 3 uğursuzluqdan sonra polling yenidən başladılır, 10-dan sonra proses yenidən başlayır.
let tgFails = 0;
setInterval(async () => {
  if (shuttingDown) return;
  try { await bot.getMe(); tgFails = 0; }
  catch (e) {
    tgFails++;
    console.log(`Watchdog: Telegram bot yoxlaması uğursuz (${tgFails}): ${e.message}`);
    if (tgFails === 3) { try { await bot.stopPolling(); } catch (er) {} try { await bot.startPolling(); } catch (er) {} }
    if (tgFails >= 10) { console.error('Watchdog: bot bağlantısı bərpa olunmadı, proses yenidən başladılır.'); process.exit(1); }
  }
}, 2 * 60 * 1000);
// 2) Yaddaş: limitə (Render pulsuz 512MB) çatmamış təmiz yenidən başlat. Render prosesi avtomatik qaldırır, göndərmə/avtocavab isə bazadan bərpa olunur.
setInterval(() => {
  const mb = process.memoryUsage().rss / 1048576;
  if (mb > 430) { console.error(`Watchdog: yaddaş ${Math.round(mb)}MB, təmiz yenidən başlatma.`); gracefulExit(1, 'memory'); }
}, 60 * 1000);

// ============ DATABASE ============
// Bütün sorğulara timeout + keep-alive əlavə edilib: asılı qalan Firebase sorğusu artıq bütün döngünü dondurmur.
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 30 });
const DB_TIMEOUT_MS = 15000;
// Firebase "Database secret": qoruma qaydaları aktiv olanda bot bazaya bununla daxil olur
const FIREBASE_SECRET = process.env.FIREBASE_SECRET || '';
if (!FIREBASE_SECRET) console.warn('DİQQƏT: FIREBASE_SECRET təyin edilməyib. Baza qoruma qaydaları aktivdirsə bot bazanı oxuya bilməyəcək.');
function dbLink(path) { return `${FIREBASE_URL}/${path}.json${FIREBASE_SECRET ? `?auth=${encodeURIComponent(FIREBASE_SECRET)}` : ''}`; }
function redact(msg) { return FIREBASE_SECRET ? String(msg).split(encodeURIComponent(FIREBASE_SECRET)).join('***') : String(msg); }
async function getDB(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(dbLink(path), { agent: httpsAgent, timeout: DB_TIMEOUT_MS });
      const j = await r.json();
      if (j && typeof j === 'object' && !Array.isArray(j) && typeof j.error === 'string') {
        console.error(`DB oxuma xətası [${path}]: ${j.error}`);
        return null;
      }
      return j;
    } catch (e) {
      if (attempt === 1) return null;
      await new Promise(res => setTimeout(res, 300));
    }
  }
  return null;
}
async function setDB(path, data) {
  try {
    const r = await fetch(dbLink(path), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      agent: httpsAgent, timeout: DB_TIMEOUT_MS
    });
    if (!r.ok) console.error(`DB yazma xətası [${path}]: HTTP ${r.status}`);
  } catch (e) { console.error("DB xətası:", redact(e.message)); }
}
async function updateDB(path, partial) {
  try {
    const r = await fetch(dbLink(path), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(partial),
      agent: httpsAgent, timeout: DB_TIMEOUT_MS
    });
    if (!r.ok) console.error(`DB update xətası [${path}]: HTTP ${r.status}`);
  } catch (e) { console.error("DB update xətası:", redact(e.message)); }
}

// ============ DİL FAYLLARI ============
const langData = require('./lang');

function t(key, lang = 'az', params = {}) {
  let text = langData[lang]?.[key] || langData['az'][key] || key;
  if (params) for (const [k, v] of Object.entries(params))
    text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
  return text;
}

// ============ DEFAULT SETTINGS ============
(async function initSettings() {
  // Yalnız ÇATIŞMAYAN açarlar əlavə olunur. Oxuma alınmasa heç nə yazılmır (ayarlar silinməsin).
  let settings;
  try {
    const r = await fetch(dbLink('settings'), { agent: httpsAgent, timeout: DB_TIMEOUT_MS });
    if (!r.ok) { console.error(`Ayarlar oxunmadı: HTTP ${r.status}`); return; }
    settings = (await r.json()) || {};
  } catch (e) { console.error('Ayarlar oxunmadı:', redact(e.message)); return; }
  const defaults = {
    channel1: "https://t.me/EliteBotDestek", channel2: "https://t.me/EliteBotMedia",
    channel1_id: "@EliteBotDestek", channel2_id: "@EliteBotMedia",
    webUrl: "https://EliteBot.com", support: SUPPORT_URL, allBotsUrl: ALL_BOTS_URL,
    autoReplyCooldownDays: DEFAULT_AUTOREPLY_COOLDOWN_DAYS
  };
  const missing = { toursBeforePause: 5, pauseMinutes: DEFAULT_PAUSE_MINUTES }; // pauseMinutes həmişə 15-ə təyin olunur
  for (const [k, v] of Object.entries(defaults)) if (settings[k] === undefined) missing[k] = v;
  await updateDB('settings', missing);
})();

// ============ YARDIMÇI ============
const userStates = {}, userSessions = {}, mainMsgIds = {};
if (!global.abortFlags) global.abortFlags = {};
if (!global.runningAccounts) global.runningAccounts = new Set();
if (!global.errorNotifiedAt) global.errorNotifiedAt = {};
if (!global.expiredNotified) global.expiredNotified = {};
if (!global.frozenNotified) global.frozenNotified = {};
if (!global.pauseNotified) global.pauseNotified = {};
if (!global.autoReplyClients) global.autoReplyClients = {};
if (!global.autoReplyStarting) global.autoReplyStarting = new Set();
if (!global.notifiedLicenseThresholds) global.notifiedLicenseThresholds = {};
if (!global.localNextRun) global.localNextRun = {};
if (!global.entityCache) global.entityCache = {};
if (!global.langCache) global.langCache = {};
if (!global.profileSavedAt) global.profileSavedAt = {};
if (!global.usersSnap) global.usersSnap = { at: 0, data: null };
if (!global.licAll) global.licAll = { at: 0, data: null, p: null };

// ---- Keşlər (Firebase-ə lazımsız sorğuları kəsir -> bot cavabı sürətlənir) ----
function cachedLang(chatId) { const c = global.langCache[chatId]; return (c && c.v) || 'az'; }
function setLangCache(chatId, l) { global.langCache[chatId] = { v: l, at: Date.now() }; }
async function getLang(chatId) {
  const c = global.langCache[chatId];
  if (c && Date.now() - c.at < 10 * 60 * 1000) return c.v;
  const l = await getDB(`users/${chatId}/lang`);
  const v = (typeof l === 'string' && langData[l]) ? l : 'az';
  setLangCache(chatId, v);
  return v;
}
async function getUserFields(chatId, fields) {
  const vals = await Promise.all(fields.map(f => getDB(`users/${chatId}/${f}`)));
  const o = {};
  fields.forEach((f, i) => { o[f] = vals[i]; });
  return o;
}
// Bütün lisenziyalar 30 saniyəlik keşdə (əvvəl hər istifadəçi üçün ayrıca sorğu gedirdi)
async function getLicensesCached() {
  const c = global.licAll;
  if (c.data && Date.now() - c.at < 30000) return c.data;
  if (c.p) return c.p;
  c.p = (async () => {
    const d = await getDB('licenses');
    if (d) { c.data = d; c.at = Date.now(); }
    return c.data;
  })().finally(() => { c.p = null; });
  return c.p;
}
async function getLicense(code) {
  if (!code) return null;
  const all = await getLicensesCached();
  if (all && all[code]) return all[code];
  return getDB(`licenses/${code}`);
}
// İstifadəçi bazasının ortaq şəkli (tick hər 5 san yeniləyir; digər işlər bundan oxuyur)
async function getUsersSnap(maxAgeMs) {
  const c = global.usersSnap;
  if (c.data && Date.now() - c.at < maxAgeMs) return c.data;
  const u = await getDB('users');
  if (u) global.usersSnap = { at: Date.now(), data: u };
  return u || c.data;
}
function needsStop(user) {
  if (!user) return false;
  if (user.fullBotActive || user.autoReplyEnabled) return true;
  return Object.values(user.accounts || {}).some(a => a && a.status === 'ACTIVE');
}
function cleanupSession(chatId) {
  const s = userSessions[chatId];
  delete userSessions[chatId];
  if (s && s.cancel) s.cancel();
  if (s && s.client) { try { s.client.disconnect().catch(() => {}); } catch (e) {} }
}
// Avtocavab cooldown-ları users/ içindən çıxarılıb (users obyektini şişirib hər oxumanı yavaşladırdı)
(async function migrateCooldowns() {
  try {
    const users = await getDB('users');
    if (!users) return;
    for (const chatId in users) {
      const cds = users[chatId] && users[chatId].autoReplyCooldowns;
      if (cds && typeof cds === 'object') {
        await updateDB(`autoReplyCooldowns/${chatId}`, cds);
        await setDB(`users/${chatId}/autoReplyCooldowns`, null);
      }
    }
  } catch (e) { console.error('migrateCooldowns:', e.message); }
})();

function accTaskKey(chatId, phone) { return `${chatId}_${phone}`; }
function requestAbort(chatId, phone) { global.abortFlags[accTaskKey(chatId, phone)] = true; }
function requestAbortAll(chatId, accounts) {
  if (!accounts) return;
  for (const phone of Object.keys(accounts)) requestAbort(chatId, phone);
}
function isAborted(chatId, phone) { return !!global.abortFlags[accTaskKey(chatId, phone)]; }
function clearAbort(chatId, phone) { delete global.abortFlags[accTaskKey(chatId, phone)]; }

async function interruptibleSleep(ms, abortFn) {
  const step = 400; let elapsed = 0;
  while (elapsed < ms) {
    if (abortFn && abortFn()) return false;
    const chunk = Math.min(step, ms - elapsed);
    await new Promise(r => setTimeout(r, chunk));
    elapsed += chunk;
  }
  return true;
}

function classifySendError(err) {
  const m = String(err?.errorMessage || err?.message || err || '').toUpperCase();
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED|SESSION_EXPIRED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|PHONE_NUMBER_BANNED|USER_DEACTIVATED_BAN/.test(m)) return 'logout';
  if (/SLOWMODE|BEFORE SENDING ANOTHER MESSAGE/.test(m)) return 'slowmode';
  if (/PEER_FLOOD|FLOOD|A WAIT OF \d+ SECONDS/.test(m)) return 'flood';
  if (/CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|USER_BANNED|BANNED_IN_CHANNEL|CHAT_RESTRICTED|USER_RESTRICTED|CHAT_SEND_|YOU_BLOCKED_USER|CHAT_FORBIDDEN/.test(m)) return 'restrict';
  return 'other';
}
function restrictKind(err) {
  const m = String(err?.errorMessage || err?.message || err || '').toUpperCase();
  if (/USER_BANNED|BANNED_IN_CHANNEL|CHAT_FORBIDDEN/.test(m)) return 'Ban';
  if (/CHAT_RESTRICTED|USER_RESTRICTED|CHAT_ADMIN_REQUIRED/.test(m)) return 'Restrict';
  if (/CHAT_WRITE_FORBIDDEN|CHAT_SEND_/.test(m)) return 'Mute';
  return 'Restrict';
}
function shouldNotifyError(key, cooldownMs = 8 * 60 * 1000) {
  const last = global.errorNotifiedAt[key] || 0;
  if (Date.now() - last < cooldownMs) return false;
  global.errorNotifiedAt[key] = Date.now();
  return true;
}
async function notifyUser(chatId, text) { try { await bot.sendMessage(chatId, text); } catch (e) {} }

// ============ LİSENZİYA ============
function getLicenseExpiryMs(lic) {
  if (!lic) return null;
  const expiry = lic.expireTimestamp || lic.expiresAt || lic.expireDate;
  if (!expiry) return null;
  if (typeof expiry === 'number') return expiry;
  if (typeof expiry === 'string' && /^\d+$/.test(expiry)) return parseInt(expiry);
  const parsed = new Date(expiry).getTime();
  return isNaN(parsed) ? null : parsed;
}
function isLicenseCurrentlyValid(lic) {
  if (!lic) return false;
  if (lic.active === false) return false;
  if (lic.frozen === true) return false;
  const time = getLicenseExpiryMs(lic);
  if (typeof time === 'number' && !isNaN(time) && time > 0 && time < Date.now()) return false;
  return true;
}
function isLicenseFrozen(lic) { return lic && lic.frozen === true; }

async function saveUserProfile(chatId, fromUser) {
  if (!fromUser) return;
  const profile = {
    id: fromUser.id || chatId, username: fromUser.username || '',
    firstName: fromUser.first_name || '', lastName: fromUser.last_name || '',
    languageCode: fromUser.language_code || ''
  };
  await setDB(`users/${chatId}/profile`, profile);
  return profile;
}
async function syncLicenseUserInfo(chatId, licenseCode, fromUser) {
  if (!licenseCode) return;
  const user = await getDB(`users/${chatId}`) || {};
  const phones = user.accounts ? Object.keys(user.accounts).map(p => (String(p).startsWith('+') ? String(p) : `+${p}`)) : [];
  const info = {
    id: chatId,
    username: fromUser?.username || user.profile?.username || '',
    firstName: fromUser?.first_name || user.profile?.firstName || '',
    lastName: fromUser?.last_name || user.profile?.lastName || '',
    phones, updatedAt: new Date().toISOString()
  };
  await setDB(`licenses/${licenseCode}/usedByInfo`, info);
}

async function stopAllAccountsForLicense(chatId, user) {
  requestAbortAll(chatId, user?.accounts);
  if (user?.accounts) {
    for (const phone of Object.keys(user.accounts)) {
      await setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED');
      await stopAutoReplyClient(chatId, phone);
    }
  }
  await setDB(`users/${chatId}/fullBotActive`, false);
  await setDB(`users/${chatId}/autoReplyEnabled`, false);
}

async function expireAndNotify(chatId, user) {
  if (needsStop(user)) await stopAllAccountsForLicense(chatId, user);
  if (global.expiredNotified[chatId]) return;
  global.expiredNotified[chatId] = true;
  const lang = user?.lang || 'az';
  try {
    await bot.sendMessage(chatId, t('lic_expired_msg', lang), {
      reply_markup: {
        inline_keyboard: [
          [{ text: t('btn_renew_lic', lang), url: SUPPORT_URL }],
          [{ text: t('btn_act_lic', lang), callback_data: 'enter_license' }]
        ]
      }
    });
  } catch (e) {}
}

async function frozenAndNotify(chatId, user) {
  if (needsStop(user)) await stopAllAccountsForLicense(chatId, user);
  if (global.frozenNotified[chatId]) return;
  global.frozenNotified[chatId] = true;
  const lang = user?.lang || 'az';
  try {
    await bot.sendMessage(chatId, t('lic_frozen_msg', lang), {
      reply_markup: {
        inline_keyboard: [[{ text: t('btn_buy_lic', lang), url: SUPPORT_URL }]]
      }
    });
  } catch (e) {}
}

// ============ STATİSTİKA ============
function trackSend(chatId, phone, contentType, success) {
  return withLock(`stats_${chatId}_${phone}`, () => _trackSend(chatId, phone, contentType, success)).catch(() => {});
}
function trackBatch(chatId, phone, results) {
  if (!results || !results.length) return;
  return withLock(`stats_${chatId}_${phone}`, async () => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      const dbPath = `stats/${chatId}/${phone}`;
      const stats = await getDB(dbPath) || {};
      stats.daily = stats.daily || {}; stats.byType = stats.byType || {};
      for (const r of results) {
        stats.total = (stats.total || 0) + 1;
        stats.daily[today] = (stats.daily[today] || 0) + 1;
        stats.byType[r.ctype] = (stats.byType[r.ctype] || 0) + 1;
        if (r.ok) stats.success = (stats.success || 0) + 1; else stats.failed = (stats.failed || 0) + 1;
      }
      stats.updatedAt = Date.now();
      await setDB(dbPath, stats);
    } catch (e) { console.error('Stats error:', e.message); }
  }).catch(() => {});
}
async function _trackSend(chatId, phone, contentType, success) {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const dbPath = `stats/${chatId}/${phone}`;
    const stats = await getDB(dbPath) || {};
    stats.total = (stats.total || 0) + 1;
    stats.daily = stats.daily || {};
    stats.daily[today] = (stats.daily[today] || 0) + 1;
    stats.byType = stats.byType || {};
    stats.byType[contentType] = (stats.byType[contentType] || 0) + 1;
    if (success) stats.success = (stats.success || 0) + 1;
    else stats.failed = (stats.failed || 0) + 1;
    stats.updatedAt = Date.now();
    await setDB(dbPath, stats);
  } catch (e) { console.error('Stats error:', e.message); }
}

// ============ SENDING ============
// Bot API entity -> GramJS entity (premium/custom emoji daxil olmaqla)
function botEntitiesToGram(entities) {
  if (!Array.isArray(entities) || entities.length === 0) return undefined;
  const out = [];
  for (const e of entities) {
    if (!e) continue;
    const base = { offset: e.offset, length: e.length };
    try {
      switch (e.type) {
        case 'bold': out.push(new Api.MessageEntityBold(base)); break;
        case 'italic': out.push(new Api.MessageEntityItalic(base)); break;
        case 'underline': out.push(new Api.MessageEntityUnderline(base)); break;
        case 'strikethrough': out.push(new Api.MessageEntityStrike(base)); break;
        case 'code': out.push(new Api.MessageEntityCode(base)); break;
        case 'pre': out.push(new Api.MessageEntityPre({ ...base, language: e.language || '' })); break;
        case 'text_link': out.push(new Api.MessageEntityTextUrl({ ...base, url: e.url })); break;
        case 'spoiler': if (Api.MessageEntitySpoiler) out.push(new Api.MessageEntitySpoiler(base)); break;
        case 'blockquote': if (Api.MessageEntityBlockquote) out.push(new Api.MessageEntityBlockquote(base)); break;
        case 'custom_emoji':
          if (Api.MessageEntityCustomEmoji && e.custom_emoji_id) {
            out.push(new Api.MessageEntityCustomEmoji({ ...base, documentId: bigInt(String(e.custom_emoji_id)) }));
          }
          break;
      }
    } catch (err) { console.log('Entity convert:', err.message); }
  }
  return out.length ? out : undefined;
}
function hasBotCustomEmoji(entities) {
  return Array.isArray(entities) && entities.some(e => e && e.type === 'custom_emoji');
}
function hasGramCustomEmoji(entities) {
  return Array.isArray(entities) && entities.some(e => e && e.className === 'MessageEntityCustomEmoji');
}

async function tryForward(client, sourceEntity, ids, target, dropAuthor) {
  try {
    const params = { messages: ids.length === 1 ? ids[0] : ids, fromPeer: sourceEntity };
    if (dropAuthor) params.dropAuthor = true;
    await client.forwardMessages(target, params);
    return true;
  } catch (e) {
    console.log(`Forward (dropAuthor=${!!dropAuthor}) failed:`, e.message);
    // Flood / slowmode xətalarını yuxarı ötür ki, düzgün idarə olunsun
    const kind = classifySendError(e);
    if (kind === 'flood' || kind === 'slowmode' || kind === 'logout' || kind === 'restrict') throw e;
    return false;
  }
}

// Mesajı OLDUĞU KİMİ göndər (premium emojilər qorunur)
// mode: 'auto' | 'keep' (həmişə başlıqlı forward - emoji 100% qalır) | 'hide' (həmişə başlıqsız)
// Qaytarır: false və ya 'emoji:<üsul>' / 'plain:<üsul>'
async function sendSourceAsOriginal(client, sourceEntity, sourceMsgIds, target, isPremium, mode = 'auto') {
  const ids = Array.isArray(sourceMsgIds) ? sourceMsgIds : [sourceMsgIds];
  let msgs = [];
  try { msgs = ((await client.getMessages(sourceEntity, { ids })) || []).filter(Boolean); } catch (e) {}
  const hasEmoji = msgs.some(m => hasGramCustomEmoji(m.entities));
  const tag = (m) => `${hasEmoji ? 'emoji' : 'plain'}:${m}`;
  console.log(`[send] premiumEmoji=${hasEmoji} accountPremium=${isPremium} mode=${mode} msgs=${msgs.length}`);

  if (mode === 'keep') {
    if (await tryForward(client, sourceEntity, ids, target, false)) return tag('forward-başlıqlı');
  } else if (hasEmoji && mode !== 'hide') {
    if (isPremium && msgs.length === 1) {
      try {
        const m = msgs[0];
        const hasMedia = m.media && !['MessageMediaEmpty', 'MessageMediaWebPage'].includes(m.media.className);
        if (hasMedia) await client.sendFile(target, { file: m.media, caption: m.message || '', formattingEntities: m.entities });
        else await client.sendMessage(target, { message: m.message || '', formattingEntities: m.entities });
        return tag('premium-kopya');
      } catch (e) {
        if (classifySendError(e) !== 'other') throw e;
        console.log('Premium copy failed:', e.message);
      }
    }
    if (await tryForward(client, sourceEntity, ids, target, false)) return tag('forward-başlıqlı');
  }

  if (await tryForward(client, sourceEntity, ids, target, true)) return tag('forward-başlıqsız');
  if (mode !== 'keep' && await tryForward(client, sourceEntity, ids, target, false)) return tag('forward-başlıqlı');

  try {
    if (!msgs.length) msgs = ((await client.getMessages(sourceEntity, { ids })) || []).filter(Boolean);
    const valid = msgs.filter(m => m.media && m.media.className && !['MessageMediaEmpty', 'MessageMediaWebPage'].includes(m.media.className));
    const first = msgs[0];
    if (valid.length > 0) {
      if (valid.length === 1) await client.sendFile(target, { file: valid[0].media, caption: valid[0].message || '', formattingEntities: valid[0].entities });
      else await client.sendFile(target, { file: valid.map(m => m.media), caption: first?.message || '' });
      return tag('kopya');
    } else if (first?.message) {
      await client.sendMessage(target, { message: first.message, formattingEntities: first.entities });
      return tag('kopya');
    }
  } catch (e3) {
    console.log('Fallback failed:', e3.message);
    if (classifySendError(e3) !== 'other') throw e3;
  }
  return false;
}

async function sendLibrarySource(client, source, target) {
  const entities = botEntitiesToGram(source.entities);
  try {
    if (source.contentType === 'text' && source.text) {
      await client.sendMessage(target, { message: source.text, formattingEntities: entities });
      return true;
    }
    if (source.fileId) {
      const fileUrl = await bot.getFileLink(source.fileId);
      const fileRes = await fetch(fileUrl);
      const buffer = await fileRes.buffer();
      const ext = source.contentType === 'photo' ? 'jpg' : source.contentType === 'video' ? 'mp4' : 'bin';
      buffer.name = source.fileName || `file.${ext}`;
      await client.sendFile(target, {
        file: buffer,
        caption: source.caption || '',
        formattingEntities: entities,
        forceDocument: source.contentType === 'document'
      });
      return true;
    }
    return false;
  } catch (e) {
    console.error('Library send error:', e.message);
    const kind = classifySendError(e);
    if (kind !== 'other') throw e;
    return false;
  }
}

async function fetchSourceMessages(client, sourceEntity) {
  try {
    const msgs = await client.getMessages(sourceEntity, { limit: 1 });
    if (!msgs || msgs.length === 0) return [];
    const first = msgs[0];
    if (!first) return [];
    if (first.groupedId) {
      try {
        const groupedMsgs = await client.getMessages(sourceEntity, { limit: 10, maxId: first.id + 1 });
        const gid = first.groupedId.toString();
        const album = (groupedMsgs || []).filter(m => m && m.groupedId && m.groupedId.toString() === gid).map(m => m.id).sort((a, b) => a - b);
        if (album.length > 0) return album;
      } catch (e) {}
    }
    return [first.id];
  } catch (e) { return []; }
}

// Menyu mesajı: HƏMİŞƏ eyni mesaj redaktə olunur (yeni mesaj yığılmır).
//  - "message is not modified" olduqda yeni mesaj göndərilmir
//  - redaktə mümkün olmasa yeni mesaj göndərilir və köhnə menyu silinir
//  - hər çat üçün əməliyyatlar növbəyə düzülür (sürətli basanda iki mesaj yaranmır)
//  - noBack:true olmayan hər menyuya avtomatik "Ana Menyu" düyməsi əlavə olunur
const chatQueues = {};
function sendOrUpdate(chatId, text, options = {}) {
  const prev = chatQueues[chatId] || Promise.resolve();
  const run = prev.catch(() => {}).then(() => _sendOrUpdate(chatId, text, options));
  chatQueues[chatId] = run.catch(() => {});
  return run;
}
function addBackRow(chatId, opts) {
  const lang = cachedLang(chatId);
  const backRow = [{ text: t('back_main', lang), callback_data: 'back_to_main' }];
  const kb = opts.reply_markup && opts.reply_markup.inline_keyboard;
  if (!Array.isArray(kb)) { opts.reply_markup = { inline_keyboard: [backRow] }; return; }
  const has = kb.some(row => row.some(btn => btn.callback_data === 'back_to_main' || btn.callback_data === 'cancel_operation'));
  if (has) return;
  opts.reply_markup = { ...opts.reply_markup, inline_keyboard: [...kb, backRow] };
}
function tgErr(e) { return String((e && e.response && e.response.body && e.response.body.description) || (e && e.message) || ''); }
async function _sendOrUpdate(chatId, text, options) {
  const { noBack, ...opts } = options;
  if (!noBack) addBackRow(chatId, opts);
  const msgId = mainMsgIds[chatId];
  if (msgId) {
    try {
      await bot.editMessageText(text, { chat_id: chatId, message_id: msgId, ...opts });
      return;
    } catch (e) {
      const d = tgErr(e);
      if (/message is not modified/i.test(d)) return;
      if (/can't parse entities/i.test(d) && opts.parse_mode) {
        try {
          const o2 = { ...opts }; delete o2.parse_mode;
          await bot.editMessageText(String(text).replace(/[_*`\[\]]/g, ''), { chat_id: chatId, message_id: msgId, ...o2 });
          return;
        } catch (e2) { /* aşağıda yeni mesaj */ }
      }
    }
  }
  let sent;
  try { sent = await bot.sendMessage(chatId, text, opts); }
  catch (e) {
    if (/can't parse entities/i.test(tgErr(e)) && opts.parse_mode) {
      const o2 = { ...opts }; delete o2.parse_mode;
      sent = await bot.sendMessage(chatId, String(text).replace(/[_*`\[\]]/g, ''), o2);
    } else throw e;
  }
  const oldId = mainMsgIds[chatId];
  mainMsgIds[chatId] = sent.message_id;
  if (oldId && oldId !== sent.message_id) bot.deleteMessage(chatId, oldId).catch(() => {});
}

// ============ ORTAQ CLIENT MENECERİ ============
// Eyni session üçün YALNIZ BİR bağlantı (həm mesaj göndərmə, həm avtocavab).
// İki paralel bağlantı AUTH_KEY_DUPLICATED xətasına və avtocavabın dayanmasına səbəb olurdu.
global.clients = global.clients || {};
global.clientLocks = global.clientLocks || {};
global.replyLocks = global.replyLocks || new Set();
global.autoReplyLast = global.autoReplyLast || {};
global.arCfgCache = global.arCfgCache || {};

function withLock(key, fn) {
  const prev = global.clientLocks[key] || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  global.clientLocks[key] = run.catch(() => {});
  return run;
}

async function killClient(key) {
  const e = global.clients[key];
  if (!e) return;
  delete global.clients[key];
  try { await withTimeout(e.client.disconnect(), 8000, 'Disconnect'); } catch (err) {}
  try { if (e.client.destroy) await withTimeout(e.client.destroy(), 5000, 'Destroy'); } catch (err) {}
}

async function getSharedClient(key, session) {
  return withLock(key, async () => {
    let e = global.clients[key];
    if (e) {
      try { await withTimeout(e.client.connect(), 20000, 'Reconnect'); return e; }
      catch (err) { await killClient(key); }
    }
    const client = new TelegramClient(new StringSession(session), API_ID, API_HASH, { connectionRetries: 5, autoReconnect: true });
    await withTimeout(client.connect(), 30000, 'Connect');
    e = { client, handler: null, builder: null, autoReply: false, selfId: null, isPremium: false, dialogsAt: 0 };
    try {
      const me = await client.getMe();
      e.selfId = me?.id?.toString() || null;
      e.isPremium = !!me?.premium;
    } catch (err) {}
    global.clients[key] = e;
    return e;
  });
}

async function releaseSharedClient(key) {
  return withLock(key, async () => {
    const e = global.clients[key];
    if (!e) return;
    if (e.autoReply) return; // avtocavab üçün açıq qalır
    await killClient(key);
  });
}

// ============ AVTOCAVAB ============
async function getAutoReplyConfig(chatId) {
  const c = global.arCfgCache[chatId];
  if (c && Date.now() - c.at < 5000) return c.val;
  const [enabled, message, entities, activeLicense, cooldownDays] = await Promise.all([
    getDB(`users/${chatId}/autoReplyEnabled`), getDB(`users/${chatId}/autoReplyMessage`),
    getDB(`users/${chatId}/autoReplyEntities`), getDB(`users/${chatId}/activeLicense`),
    getDB('settings/autoReplyCooldownDays')
  ]);
  let val = null;
  if (enabled && message) {
    let ok = true;
    if (activeLicense) {
      const lic = await getLicense(activeLicense);
      if (lic && !isLicenseCurrentlyValid(lic)) ok = false;
    }
    if (ok) {
      const days = Math.max(1, parseInt(cooldownDays) || DEFAULT_AUTOREPLY_COOLDOWN_DAYS);
      val = { message, entities: botEntitiesToGram(entities), cooldownMs: days * 86400000 };
    }
  }
  global.arCfgCache[chatId] = { at: Date.now(), val };
  return val;
}

global.arDiag = global.arDiag || {};
function arDiag(key) {
  return (global.arDiag[key] = global.arDiag[key] || { events: 0, replies: 0, polls: 0, lastEventAt: 0, lastReplyAt: 0, lastError: '', lastSkip: '' });
}

// Avtocavabın ümumi məntiqi (həm canlı hadisə, həm də "polling" ehtiyat yolu bunu çağırır)
async function tryAutoReply(e, chatId, phone, key, { senderId, peer, via }) {
  const d = arDiag(key);
  if (!senderId || senderId === e.selfId || senderId === '777000') return;
  const lockKey = `${key}_${senderId}`;
  if (global.replyLocks.has(lockKey)) return;
  global.replyLocks.add(lockKey);
  const memKey = `${phone}_${senderId}`;
  const lastKey = `${chatId}_${memKey}`;
  let marked = false;
  try {
    const cfg = await getAutoReplyConfig(chatId);
    if (!cfg) { d.lastSkip = 'avtocavab söndürülüb / mətn yoxdur / lisenziya bitib'; return; }

    let lastAt = global.autoReplyLast[lastKey] || 0;
    if (!lastAt) {
      lastAt = (await getDB(`autoReplyCooldowns/${chatId}/${memKey}`)) || 0;
      if (lastAt) global.autoReplyLast[lastKey] = lastAt;
    }
    if (lastAt && Date.now() - lastAt < cfg.cooldownMs) { d.lastSkip = `cooldown (${senderId})`; return; }

    global.autoReplyLast[lastKey] = Date.now(); marked = true;
    await new Promise(res => setTimeout(res, 300 + Math.random() * 600));
    await e.client.sendMessage(peer, { message: cfg.message, formattingEntities: cfg.entities });
    await setDB(`autoReplyCooldowns/${chatId}/${memKey}`, Date.now());
    d.replies++; d.lastReplyAt = Date.now(); d.lastSkip = '';
    marked = false;
    console.log(`AutoReply ✓ ${key} → ${senderId} (${via})`);
    try { await e.client.invoke(new Api.messages.ReadHistory({ peer, maxId: 0 })); } catch (er) {}
  } catch (err) {
    if (marked) delete global.autoReplyLast[lastKey];
    d.lastError = `${new Date().toLocaleTimeString('az-AZ')} ${err.message}`;
    console.error(`AutoReply ✗ ${key}:`, err.message);
  } finally { global.replyLocks.delete(lockKey); }
}

// Ehtiyat yol: hadisə gəlməsə belə, son 2 saatda gələn cavabsız şəxsi mesajlara cavab verir (20 san-də bir yoxlama)
async function pollAutoReply(key, e) {
  const d = arDiag(key);
  d.polls++;
  const cfg = await getAutoReplyConfig(e.chatId);
  if (!cfg) return;
  const dialogs = await withTimeout(e.client.getDialogs({ limit: 25 }), 20000, 'Poll');
  for (const dlg of dialogs || []) {
    try {
      if (!dlg.isUser) continue;
      const m = dlg.message;
      if (!m || m.out) continue;
      if (dlg.entity?.bot || dlg.entity?.self) continue;
      if (Date.now() / 1000 - (m.date || 0) > 2 * 3600) continue;
      const senderId = String(dlg.entity?.id ?? m.peerId?.userId ?? '');
      await tryAutoReply(e, e.chatId, e.phone, key, { senderId, peer: dlg.inputEntity || dlg.entity, via: 'poll' });
    } catch (err) { d.lastError = err.message; }
  }
}

async function ensureAutoReplyClient(chatId, phone, acc, user) {
  const key = `${chatId}_${phone}`;
  if (global.autoReplyStarting.has(key)) return;
  if (!acc?.telegramSession) return;
  if (!user?.autoReplyEnabled || !user?.autoReplyMessage) return;
  const existing = global.clients[key];
  if (existing?.autoReply && existing.handler) return;
  global.autoReplyStarting.add(key);
  try {
    const e = await getSharedClient(key, acc.telegramSession);
    e.chatId = chatId; e.phone = phone;
    if (!e.handler) {
      const client = e.client;
      if (Date.now() - e.dialogsAt > 30 * 60 * 1000) {
        await client.getDialogs({ limit: 50 }).catch(() => {});
        e.dialogsAt = Date.now();
      }
      const handler = async (event) => {
        const d = arDiag(key);
        d.events++; d.lastEventAt = Date.now();
        try {
          const msg = event.message;
          if (!msg || msg.out) return;
          const peerId = msg.peerId;
          if (!peerId || peerId.className !== 'PeerUser') { d.lastSkip = 'şəxsi mesaj deyil'; return; }
          const senderId = peerId.userId?.toString();
          let sender = null;
          try { sender = await msg.getSender(); } catch (er) {}
          if (sender?.bot) { d.lastSkip = 'göndərən bot'; return; }
          let peer = peerId;
          try { const inp = await msg.getInputChat(); if (inp) peer = inp; } catch (er) {}
          console.log(`AutoReply event: ${key} ← ${senderId}`);
          await tryAutoReply(e, chatId, phone, key, { senderId, peer, via: 'event' });
        } catch (err) { d.lastError = err.message; console.error('AutoReply handler:', err.message); }
      };
      const builder = new NewMessage({});
      client.addEventHandler(handler, builder);
      e.handler = handler; e.builder = builder;
      if (typeof client.catchUp === 'function') client.catchUp().catch(() => {});
    }
    e.autoReply = true;
    console.log(`AutoReply client started: ${key} (premium=${e.isPremium})`);
  } catch (err) {
    arDiag(key).lastError = err.message;
    console.error('AutoReply start:', err.message);
    await killClient(key);
  } finally { global.autoReplyStarting.delete(key); }
}

async function stopAutoReplyClient(chatId, phone) {
  const key = `${chatId}_${phone}`;
  const e = global.clients[key];
  if (!e) return;
  try { if (e.handler) e.client.removeEventHandler(e.handler, e.builder); } catch (err) {}
  e.handler = null; e.builder = null; e.autoReply = false;
  if (!global.runningAccounts.has(key)) await killClient(key);
  console.log(`AutoReply stopped: ${key}`);
}

// Ehtiyat polling
setInterval(async () => {
  for (const key of Object.keys(global.clients)) {
    const e = global.clients[key];
    if (!e || !e.autoReply || !e.chatId) continue;
    if (global.runningAccounts.has(key)) continue; // göndərmə zamanı poll yükü yaratmasın
    try { await pollAutoReply(key, e); } catch (err) { arDiag(key).lastError = 'poll: ' + err.message; }
  }
}, 60000);

// Sinxronizasiya: avtocavab aktivdirsə client həmişə açıq olmalıdır
setInterval(async () => {
  try {
    const users = await getUsersSnap(20000);
    if (!users) return;
    for (const chatId in users) {
      const user = users[chatId];
      if (!user || !user.accounts) continue;
      let licenseOk = true;
      if (user.activeLicense) {
        const lic = await getLicense(user.activeLicense);
        licenseOk = isLicenseCurrentlyValid(lic);
      }
      for (const phone in user.accounts) {
        const acc = user.accounts[phone];
        const key = `${chatId}_${phone}`;
        const shouldRun = licenseOk && user.autoReplyEnabled && user.autoReplyMessage && acc.telegramSession;
        const e = global.clients[key];
        if (shouldRun && !(e?.autoReply && e.handler) && !global.autoReplyStarting.has(key)) {
          ensureAutoReplyClient(chatId, phone, acc, user);
        } else if (!shouldRun && e?.autoReply) {
          stopAutoReplyClient(chatId, phone);
        }
      }
    }
  } catch (e) { console.error('AutoReply sync:', e.message); }
}, 15000);

// Watchdog: bağlantı qopubsa client sıfırlanır, sinxronizasiya yenidən qaldırır
setInterval(async () => {
  for (const key of Object.keys(global.clients)) {
    const e = global.clients[key];
    if (!e || !e.autoReply) continue;
    try {
      await withTimeout(e.client.invoke(new Api.updates.GetState()), 15000, 'Ping');
    } catch (err) {
      console.log(`Watchdog: ${key} bağlantısı qopub, yenilənir (${err.message})`);
      if (!global.runningAccounts.has(key)) await killClient(key);
    }
  }
}, 60000);

// ============ LİSENZİYA BİLDİRİŞLƏRİ ============
setInterval(async () => {
  try {
    const licenses = await getDB('licenses');
    if (!licenses) return;
    for (const code in licenses) {
      const lic = licenses[code];
      if (!lic || !lic.usedBy) continue;
      if (lic.active === false || lic.frozen === true) continue;
      const expiry = getLicenseExpiryMs(lic);
      if (!expiry) continue;
      const daysLeft = Math.ceil((expiry - Date.now()) / (1000 * 60 * 60 * 24));
      const notified = lic.notified || {};
      const thresholds = [10, 5, 3, 1, 0];
      for (const th of thresholds) {
        if (daysLeft <= th && !notified[`d${th}`] && daysLeft >= 0) {
          const chatId = lic.usedBy;
          const user = await getDB(`users/${chatId}`) || {};
          const lang = user.lang || 'az';
          let msg;
          if (th === 0) msg = t('lic_warn_today', lang);
          else msg = t('lic_warn_days', lang, { days: th, url: SUPPORT_URL });
          try {
            await bot.sendMessage(chatId, msg, {
              reply_markup: { inline_keyboard: [[{ text: t('btn_renew_lic', lang), url: SUPPORT_URL }]] }
            });
            notified[`d${th}`] = true;
            await setDB(`licenses/${code}/notified`, notified);
          } catch (e) {}
        }
      }
    }
  } catch (e) { console.error('Notification job:', e.message); }
}, 60 * 60 * 1000); // hourly

// ============ KRİPTO ÖDƏNİŞ ============
const payments = createPayments({
  bot, fetch, agent: httpsAgent, dbLink, redact, t, getLang, sendOrUpdate, backKb, cancelKb,
  onLicenseChanged: async (chatId, code) => {
    global.licAll.at = 0;
    global.usersSnap.at = 0;
    delete global.arCfgCache[chatId];
    delete global.expiredNotified[chatId]; delete global.frozenNotified[chatId];
    syncLicenseUserInfo(chatId, code).catch(() => {});
  }
});
payments.start();

// ============ MAIN MENU ============
async function showMainMenu(chatId) {
  const [lang, activeLicense, fullBotActive, allBotsUrl] = await Promise.all([
    getLang(chatId), getDB(`users/${chatId}/activeLicense`), getDB(`users/${chatId}/fullBotActive`),
    getSetting('allBotsUrl', ALL_BOTS_URL)
  ]);
  let licActive = false, licExpText = "", isFrozen = false;

  if (activeLicense) {
    const lic = await getDB(`licenses/${activeLicense}`);
    if (lic) {
      let expiry = lic.expireTimestamp || lic.expiresAt || lic.expireDate;
      if (!expiry && lic.durationDays) {
        expiry = Date.now() + (parseInt(lic.durationDays) * 24 * 60 * 60 * 1000);
        setDB(`licenses/${activeLicense}/expireTimestamp`, expiry);
      }
      isFrozen = lic.frozen === true;
      const time = getLicenseExpiryMs({ expireTimestamp: expiry });
      if (!isFrozen && (!time || isNaN(time) || time > Date.now())) {
        licActive = lic.active !== false;
        if (time && !isNaN(time)) {
          const days = Math.ceil((time - Date.now()) / (1000 * 60 * 60 * 24));
          licExpText = t('lic_exp_text', lang, { date: new Date(time).toLocaleDateString(localeOf(lang)), days });
        }
      }
    }
  }

  const keyboard = [];
  if (!licActive) {
    if (activeLicense) keyboard.push([{ text: t('btn_renew_lic', lang), url: SUPPORT_URL }]);
    keyboard.push([
      { text: t('btn_act_lic', lang), callback_data: 'enter_license' },
      { text: t('btn_buy_lic', lang), url: SUPPORT_URL }
    ]);
    keyboard.push([
      { text: t('btn_price', lang), url: 'https://t.me/EliteBotMedia' },
      { text: t('btn_web', lang), url: 'https://EliteBot.com' }
    ]);
    keyboard.push([{ text: t('btn_whatsapp', lang), url: 'https://wa.me/19048477074' }]);
    keyboard.push([{ text: t('btn_support_tg', lang), url: SUPPORT_URL }]);
  } else {
    keyboard.push([
      { text: t('btn_add_num', lang), callback_data: 'add_new_number' },
      { text: t('btn_manage', lang), callback_data: 'manage_numbers' }
    ]);
    keyboard.push([
      { text: t('btn_library', lang), callback_data: 'library_menu' },
      { text: t('btn_stats', lang), callback_data: 'stats_menu' }
    ]);
    keyboard.push([
      { text: t('auto_reply_btn', lang), callback_data: 'auto_reply_menu' },
      { text: t('btn_price', lang), url: 'https://t.me/EliteBotMedia' }
    ]);
    keyboard.push([
      { text: t('btn_lic_info', lang), callback_data: 'lic_info' },
      { text: t('btn_web', lang), url: 'https://EliteBot.com' }
    ]);
    keyboard.push([{ text: fullBotActive ? t('btn_full_stop', lang) : t('btn_full_start', lang), callback_data: 'start_full_bot' }]);
    keyboard.push([{ text: t('btn_whatsapp', lang), url: 'https://wa.me/19048477074' }]);
    keyboard.push([{ text: t('btn_support_tg', lang), url: SUPPORT_URL }]);
  }
  keyboard.push([{ text: t('btn_crypto', lang), callback_data: 'pay:start' }]);
  keyboard.push([
    { text: t('btn_all_bots', lang), url: allBotsUrl },
    { text: t('btn_lang', lang), callback_data: 'change_language' }
  ]);

  let header = '';
  if (licActive) header = t('lic_active_hdr', lang, { exp: licExpText }) + '\n\n';
  else if (isFrozen) header = t('lic_frozen_hdr', lang) + '\n\n';
  await sendOrUpdate(chatId, header + t('about', lang), { parse_mode: 'Markdown', reply_markup: { inline_keyboard: keyboard }, noBack: true });
}

async function isSubscribed(userId) {
  const [c2, c3] = await Promise.all([getDB('settings/channel2_id'), getDB('settings/channel3_id')]);
  const channels = [c2, c3].filter(Boolean);
  if (channels.length === 0) return true;
  for (const ch of channels) {
    try {
      const member = await bot.getChatMember(String(ch).trim(), userId);
      if (!['member', 'administrator', 'creator', 'restricted'].includes(member.status)) return false;
    } catch (e) {
      // Bot kanalda admin deyilsə yoxlamaq mümkün deyil -> istifadəçini bloklamırıq
      console.log(`Abunəlik yoxlanmadı (${ch}): ${e.message}`);
    }
  }
  return true;
}
function escapeMarkdown(text) {
  if (text === undefined || text === null) return '';
  return String(text).replace(/([_*`\[\]])/g, '\\$1');
}
async function resolveEntity(client, raw) {
  let input = String(raw).trim();
  if (input.startsWith('chat:')) { return input.split(' - ')[0].slice(5); }
  input = input.replace(/^https?:\/\/(t\.me|telegram\.me)\//i, '').replace(/^@/, '');
  if (input.startsWith('+')) {
    try {
      const res = await client.invoke(new Api.messages.ImportChatInvite({ hash: input.slice(1) }));
      if (res.chats?.length) return res.chats[0].id.toString();
    } catch (e) {
      if (e.message?.includes('USER_ALREADY_PARTICIPANT')) {
        const info = await client.invoke(new Api.messages.CheckChatInvite({ hash: input.slice(1) }));
        return (info.chat || info.chats?.[0])?.id.toString();
      }
    }
  }
  return input;
}

// ============ BOT START ============
bot.onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id;
  // köhnə menyu və /start mesajı silinir -> çatda yığılma olmur
  bot.deleteMessage(chatId, msg.message_id).catch(() => {});
  const oldMenu = mainMsgIds[chatId];
  if (oldMenu) bot.deleteMessage(chatId, oldMenu).catch(() => {});
  mainMsgIds[chatId] = undefined;
  cleanupSession(chatId);
  await setDB(`users/${chatId}/state`, 'START');
  saveUserProfile(chatId, msg.from).catch(() => {});
  const keyboard = {
    inline_keyboard: [
      [{ text: '🇦🇿 Azərbaycan', callback_data: 'lang_az' }, { text: '🇹🇷 Türkçe', callback_data: 'lang_tr' }],
      [{ text: '🇬🇧 English', callback_data: 'lang_en' }, { text: '🇷🇺 Русский', callback_data: 'lang_ru' }]
    ]
  };
  const sent = await bot.sendMessage(chatId, 'Dil seçin / Select language:', { reply_markup: keyboard });
  mainMsgIds[chatId] = sent.message_id;
});

// ============ KANAL / QRUP ID-si (çeklərin gələcəyi yer üçün) ============
function sendChatId(msg) { bot.sendMessage(msg.chat.id, `Chat ID: ${msg.chat.id}`).catch(() => {}); }
bot.onText(/^\/chatid(@\w+)?$/, sendChatId);
bot.on('channel_post', (msg) => { if (/^\/chatid(@\w+)?$/.test(msg.text || '')) sendChatId(msg); });

// ============ CALLBACK ============
bot.on('callback_query', (query) => {
  onCallback(query).catch(e => console.error('Callback xətası:', e && e.message));
});

async function onCallback(query) {
  const internal = !!query.internal;
  const chatId = (query.message && query.message.chat && query.message.chat.id) || (query.from && query.from.id);
  const data = query.data || '';
  // Düyməyə DƏRHAL cavab (DB-ni gözləmədən) -> "query is too old" xətası və donma yoxdur
  if (!internal) bot.answerCallbackQuery(query.id).catch(() => {});
  const lang = await getLang(chatId);

  if (data.startsWith('bc_open_')) { await handleBroadcastOpen(query, lang); return; }

  // Basılan düymənin olduğu mesaj həmişə aktiv menyu mesajı olur (restartdan sonra da yeni mesaj yaranmır)
  if (!internal && query.message && query.message.message_id) mainMsgIds[chatId] = query.message.message_id;
  if (!internal && query.from) {
    const last = global.profileSavedAt[chatId] || 0;
    if (Date.now() - last > 30 * 60 * 1000) { global.profileSavedAt[chatId] = Date.now(); saveUserProfile(chatId, query.from).catch(() => {}); }
  }

  if (data === 'change_language') {
    const kb = { inline_keyboard: [
      [{ text: '🇦🇿 Azərbaycan', callback_data: 'lang_az' }, { text: '🇹🇷 Türkçe', callback_data: 'lang_tr' }],
      [{ text: '🇬🇧 English', callback_data: 'lang_en' }, { text: '🇷🇺 Русский', callback_data: 'lang_ru' }],
      [{ text: t('back_main', lang), callback_data: 'back_to_main' }]
    ] };
    await sendOrUpdate(chatId, t('lang_pick', lang), { reply_markup: kb, noBack: true });
    return;
  }

  if (data.startsWith('lang_') || data === 'check_sub') {
    let newLang = lang;
    if (data.startsWith('lang_')) {
      const picked = data.split('_')[1];
      if (langData[picked]) { newLang = picked; setLangCache(chatId, newLang); await setDB(`users/${chatId}/lang`, newLang); }
    }
    // Artıq abunədirsə abunə ekranı göstərilmir -> birbaşa menyu (dil dəyişəndə də)
    if (await isSubscribed(query.from.id)) { await showMainMenu(chatId); return; }
    const settings = { channel2: await getSetting('channel2', null) };
    const keyboard = {
      inline_keyboard: [
        [{ text: t('ch1_btn', newLang), url: settings.channel2 || 'https://t.me/EliteBotMedia' }],
        [{ text: t('ch2_btn', newLang), url: 'https://t.me/+1MsfqoAHmaQ1ZTli' }],
        [{ text: t('sub_btn', newLang), callback_data: 'check_sub' }]
      ]
    };
    const txt = data === 'check_sub' ? t('not_subscribed', newLang) : t('sub_msg', newLang);
    await sendOrUpdate(chatId, txt, { reply_markup: keyboard, noBack: true });
    return;
  }

  if (data.startsWith('pay:')) { await payments.handleCallback(chatId, data, lang); return; }

  if (data === 'back_to_main' || data === 'cancel_operation') {
    cleanupSession(chatId);
    await setDB(`users/${chatId}/state`, 'IDLE');
    await showMainMenu(chatId);
    return;
  }

  // ===== LICENSE INFO =====
  if (data === 'lic_info') {
    const activeLicenseCode = await getDB(`users/${chatId}/activeLicense`);
    if (!activeLicenseCode) {
      await sendOrUpdate(chatId, t('no_lic', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      return;
    }
    const lic = await getDB(`licenses/${activeLicenseCode}`);
    if (!lic) {
      await sendOrUpdate(chatId, t('not_found_lic', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      return;
    }
    const expiry = getLicenseExpiryMs(lic);
    const created = lic.dateCreated || '—';
    let expStr = '—', daysLeft = '—';
    if (expiry) {
      expStr = new Date(expiry).toLocaleString(localeOf(lang));
      daysLeft = Math.max(0, Math.ceil((expiry - Date.now()) / (1000 * 60 * 60 * 24)));
    }
    const maxAcc = (lic.maxAccounts || 0) + (lic.bonusAccounts || 0);
    const frozen = lic.frozen ? '\n' + t('lic_frozen_state', lang) : '';
    const txt = `${t('lic_info_title', lang)}${frozen}\n\n` +
      `🔑 ${t('lic_code', lang)}: \`${lic.code}\`\n` +
      `📅 ${t('lic_start', lang)}: ${created}\n` +
      `⏳ ${t('lic_end', lang)}: ${expStr}\n` +
      `📊 ${t('lic_days_left', lang)}: ${daysLeft === '—' ? '—' : t('lic_days_val', lang, { n: daysLeft })}\n` +
      `👥 ${t('lic_max_acc', lang)}: ${maxAcc}`;
    await sendOrUpdate(chatId, txt, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
    return;
  }

  if (data === 'enter_license') {
    await setDB(`users/${chatId}/state`, 'AWAITING_LICENSE');
    const keyboard = { inline_keyboard: [[{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]] };
    await sendOrUpdate(chatId, t('enter_lic', lang), { reply_markup: keyboard });
    return;
  }

  if (data === 'add_new_number') {
    const userData = await getUserFields(chatId, ['activeLicense', 'accounts']);
    if (!userData?.activeLicense) {
      await sendOrUpdate(chatId, t('no_lic', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      return;
    }
    const lic = await getDB(`licenses/${userData.activeLicense}`);
    if (!isLicenseCurrentlyValid(lic)) {
      await sendOrUpdate(chatId, t('blocked_lic', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      return;
    }
    const count = userData.accounts ? Object.keys(userData.accounts).length : 0;
    const maxAcc = (lic.maxAccounts || 0) + (lic.bonusAccounts || 0);
    if (count >= maxAcc) {
      await sendOrUpdate(chatId, t('limit_reached', lang, { max: maxAcc }), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      return;
    }
    await setDB(`users/${chatId}/state`, 'AWAITING_PHONE');
    const keyboard = { inline_keyboard: [
      [{ text: t('btn_qr', lang), callback_data: 'qr_login' }],
      [{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]
    ] };
    await sendOrUpdate(chatId, t('enter_phone', lang), { reply_markup: keyboard });
    return;
  }

  if (data === 'manage_numbers') {
    const userData = await getUserFields(chatId, ['accounts']);
    if (!userData?.accounts || Object.keys(userData.accounts).length === 0) {
      await sendOrUpdate(chatId, t('no_numbers', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      return;
    }
    let msg = t('my_accounts', lang);
    const kb = [];
    for (const phone in userData.accounts) {
      const acc = userData.accounts[phone];
      const status = acc.status === 'ACTIVE' ? t('active', lang) : t('stopped', lang);
      let src = t('src_short_saved', lang);
      if (acc.messageSource?.type === 'custom') src = t('src_short_custom', lang, { target: escapeMarkdown(acc.messageSource.target) });
      else if (acc.messageSource?.type === 'library') src = t('src_short_library', lang, { name: escapeMarkdown(acc.messageSource.name || 'Library') });
      const isTurbo = acc.sendMode === 'turbo';
      msg += t('acc_card', lang, { phone, sec: isTurbo ? '20-30' : '60', src, status }).replace(/\n\n$/, '') + `\n${t('mode_label', lang)}: ${isTurbo ? t('mode_turbo', lang) : t('mode_normal', lang)}\n\n`;
      kb.push([
        { text: t('groups_btn', lang), callback_data: `groups_${phone}` },
        { text: t('source_btn', lang), callback_data: `source_${phone}` }
      ]);
      kb.push([
        { text: t('scan_btn', lang), callback_data: `scan_${phone}` },
        { text: t('change_interval_btn', lang), callback_data: `chint_${phone}` }
      ]);
      kb.push([{ text: isTurbo ? t('mode_to_normal', lang) : t('mode_to_turbo', lang), callback_data: `mode_${phone}` }]);
      kb.push([
        { text: acc.status === 'ACTIVE' ? t('stop_btn', lang) : t('resume_btn', lang), callback_data: `toggle_${phone}` },
        { text: t('delete_btn', lang), callback_data: `delete_${phone}` }
      ]);
    }
    kb.push([{ text: t('back_main', lang), callback_data: 'back_to_main' }]);
    await sendOrUpdate(chatId, msg, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } });
    return;
  }

  // ===== LIBRARY =====
  if (data === 'library_menu') {
    const lib = await getDB(`users/${chatId}/library/sources`) || {};
    const sources = Object.entries(lib);
    let msg = t('lib_title', lang) + '\n\n';
    const kb = [];
    if (sources.length === 0) msg += t('lib_empty', lang);
    else sources.slice(0, 30).forEach(([id, s]) => {
      const icon = s.contentType === 'photo' ? '🖼' : s.contentType === 'video' ? '🎬' : '📝';
      msg += `${icon} ${escapeMarkdown(s.name)}\n`;
      kb.push([{ text: `${icon} ${s.name}`, callback_data: `lib_view_${id}` }]);
    });
    kb.push([{ text: t('lib_new', lang), callback_data: 'lib_new' }]);
    kb.push([{ text: t('back_main', lang), callback_data: 'back_to_main' }]);
    await sendOrUpdate(chatId, msg, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } });
    return;
  }

  if (data === 'lib_new') {
    await setDB(`users/${chatId}/state`, 'AWAITING_LIB_NAME');
    const kb = { inline_keyboard: [[{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]] };
    await sendOrUpdate(chatId, t('lib_new_name', lang), { reply_markup: kb });
    return;
  }

  if (data.startsWith('lib_view_')) {
    const id = data.replace('lib_view_', '');
    const src = await getDB(`users/${chatId}/library/sources/${id}`);
    if (!src) { await showMainMenu(chatId); return; }
    const icon = src.contentType === 'photo' ? '🖼' : src.contentType === 'video' ? '🎬' : '📝';
    let contentPreview = '';
    if (src.contentType === 'text') contentPreview = (src.text || '').substring(0, 200);
    else contentPreview = (src.caption || '').substring(0, 200);
    const msg = t('lib_view_title', lang, { name: src.name, type: icon + ' ' + src.contentType, content: contentPreview });
    const kb = [
      [{ text: t('lib_use', lang), callback_data: `lib_use_${id}` }],
      [{ text: t('lib_delete', lang), callback_data: `lib_del_${id}` }],
      [{ text: t('back_btn', lang), callback_data: 'library_menu' }]
    ];
    await sendOrUpdate(chatId, msg, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } });
    return;
  }

  if (data.startsWith('lib_del_')) {
    const id = data.replace('lib_del_', '');
    const src = await getDB(`users/${chatId}/library/sources/${id}`);
    if (!src) { await showMainMenu(chatId); return; }
    const kb = {
      inline_keyboard: [
        [{ text: t('yes_btn', lang), callback_data: `lib_delok_${id}` }],
        [{ text: t('no_btn', lang), callback_data: 'library_menu' }]
      ]
    };
    await sendOrUpdate(chatId, t('lib_confirm_delete', lang, { name: src.name }), { reply_markup: kb });
    return;
  }

  if (data.startsWith('lib_delok_')) {
    const id = data.replace('lib_delok_', '');
    await setDB(`users/${chatId}/library/sources/${id}`, null);
    bot.sendMessage(chatId, t('lib_deleted', lang)).then(m => setTimeout(() => bot.deleteMessage(chatId, m.message_id).catch(() => {}), 3000));
    await onCallback({ message: query.message, data: 'library_menu', id: query.id, from: query.from, internal: true });
    return;
  }

  if (data.startsWith('lib_use_')) {
    // Ask which phone to use this source for
    const id = data.replace('lib_use_', '');
    const src = await getDB(`users/${chatId}/library/sources/${id}`);
    if (!src) { await showMainMenu(chatId); return; }
    const userData = await getUserFields(chatId, ['accounts']);
    if (!userData.accounts || Object.keys(userData.accounts).length === 0) {
      await sendOrUpdate(chatId, t('no_numbers', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      return;
    }
    const kb = [];
    for (const phone in userData.accounts) {
      kb.push([{ text: `📱 +${phone}`, callback_data: `lib_assign_${id}_${phone}` }]);
    }
    kb.push([{ text: t('back_btn', lang), callback_data: 'library_menu' }]);
    await sendOrUpdate(chatId, t('lib_which_acc', lang), { reply_markup: { inline_keyboard: kb } });
    return;
  }

  if (data.startsWith('lib_assign_')) {
    const mm = data.match(/^lib_assign_(src_\d+_\d+)_(\d+)$/);
    if (!mm) { await showMainMenu(chatId); return; }
    const id = mm[1], phone = mm[2];
    const src = await getDB(`users/${chatId}/library/sources/${id}`);
    if (!src) { await showMainMenu(chatId); return; }
    await setDB(`users/${chatId}/accounts/${phone}/messageSource`, {
      type: 'library', sourceId: id, name: src.name
    });
    toast(chatId, t('lib_set_as_source', lang, { name: src.name }), 4000);
    const sMode = await getDB(`users/${chatId}/setupMode`);
    if (sMode === 'new') { await afterSourceChosen(chatId, phone, lang); return; }
    await onCallback({ message: query.message, data: `source_${phone}`, id: query.id, from: query.from, internal: true });
    return;
  }

  // ===== STATS =====
  if (data === 'stats_menu') {
    const userData = await getUserFields(chatId, ['accounts']);
    if (!userData?.accounts || Object.keys(userData.accounts).length === 0) {
      await sendOrUpdate(chatId, t('stats_no_data', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      return;
    }
    let msg = t('stats_title', lang) + '\n\n';
    const today = new Date().toISOString().slice(0, 10);
    const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
    const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    for (const phone in userData.accounts) {
      const stats = await getDB(`stats/${chatId}/${phone}`) || {};
      let week = 0, month = 0;
      if (stats.daily) {
        for (const [d, c] of Object.entries(stats.daily)) {
          if (d >= weekAgo) week += c;
          if (d >= monthAgo) month += c;
        }
      }
      msg += `📱 *+${phone}*\n`;
      msg += `  ${t('stats_today', lang)}: ${stats.daily?.[today] || 0}\n`;
      msg += `  ${t('stats_week', lang)}: ${week}\n`;
      msg += `  ${t('stats_month', lang)}: ${month}\n`;
      msg += `  ${t('stats_total', lang)}: ${stats.total || 0}\n`;
      msg += `  ✅ ${stats.success || 0} | ❌ ${stats.failed || 0}\n\n`;
    }
    await sendOrUpdate(chatId, msg, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
    return;
  }

  if (data === 'auto_reply_menu') {
    const userData = await getUserFields(chatId, ['autoReplyEnabled', 'autoReplyMessage']);
    const enabled = userData.autoReplyEnabled || false;
    const txt = userData.autoReplyMessage || '—';
    const status = enabled ? t('auto_reply_on', lang) : t('auto_reply_off', lang);
    const toggleText = enabled ? t('auto_reply_toggle_off', lang) : t('auto_reply_toggle_on', lang);
    const toggleData = enabled ? 'auto_reply_disable' : 'auto_reply_enable';
    const kb = {
      inline_keyboard: [
        [{ text: t('ar_change_btn', lang), callback_data: 'auto_reply_set' }],
        [{ text: toggleText, callback_data: toggleData }],
        [{ text: t('ar_diag_btn', lang), callback_data: 'ar_diag' }, { text: t('ar_reset_btn', lang), callback_data: 'ar_reset_cd' }],
        [{ text: t('back_main', lang), callback_data: 'back_to_main' }]
      ]
    };
    await sendOrUpdate(chatId, t('ar_title', lang, { status, text: escapeMarkdown(txt) }), { parse_mode: 'Markdown', reply_markup: kb });
    return;
  }
  if (data === 'ar_reset_cd') {
    await setDB(`autoReplyCooldowns/${chatId}`, null);
    await setDB(`users/${chatId}/autoReplyCooldowns`, null);
    for (const k of Object.keys(global.autoReplyLast)) if (k.startsWith(`${chatId}_`)) delete global.autoReplyLast[k];
    bot.sendMessage(chatId, t('ar_reset_done', lang)).then(m => setTimeout(() => bot.deleteMessage(chatId, m.message_id).catch(() => {}), 6000)).catch(() => {});
    return;
  }
  if (data === 'ar_diag') {
    const ud = await getUserFields(chatId, ['autoReplyEnabled', 'autoReplyMessage', 'accounts']);
    const days = (await getSetting('autoReplyCooldownDays', DEFAULT_AUTOREPLY_COOLDOWN_DAYS)) || DEFAULT_AUTOREPLY_COOLDOWN_DAYS;
    let txt = t('diag_head', lang, {
      active: ud.autoReplyEnabled ? t('word_yes', lang) : t('word_no', lang),
      has: ud.autoReplyMessage ? t('word_exists', lang) : t('word_missing', lang), days
    });
    const ago = (ts) => ts ? t('ago_sec', lang, { n: Math.round((Date.now() - ts) / 1000) }) : '—';
    for (const phone in (ud.accounts || {})) {
      const key = `${chatId}_${phone}`;
      const e = global.clients[key];
      const d = arDiag(key);
      txt += t('diag_acc', lang, {
        phone, conn: e ? '🟢' : '🔴', h: e?.handler ? '✅' : '❌', p: e?.isPremium ? t('word_yes', lang) : t('word_no', lang),
        ev: d.events, evAgo: ago(d.lastEventAt), rep: d.replies, repAgo: ago(d.lastReplyAt), polls: d.polls,
        skip: d.lastSkip || '—', error: d.lastError || '—'
      });
    }
    await sendOrUpdate(chatId, txt, { reply_markup: { inline_keyboard: [[{ text: t('refresh_btn', lang), callback_data: 'ar_diag' }], [{ text: t('back_btn', lang), callback_data: 'auto_reply_menu' }]] } });
    return;
  }
  if (data === 'auto_reply_set') {
    await setDB(`users/${chatId}/state`, 'AWAITING_AUTO_REPLY');
    const kb = { inline_keyboard: [[{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]] };
    await sendOrUpdate(chatId, t('set_auto_reply', lang), { reply_markup: kb });
    return;
  }
  if (data === 'auto_reply_enable') {
    // YALNIZ avtocavabı açır. Qruplara mesaj göndərməyə toxunmur.
    const userData = await getDB(`users/${chatId}`) || {};
    if (!userData.autoReplyMessage) {
      toast(chatId, t('ar_need_text', lang), 4000);
      await onCallback({ message: query.message, data: 'auto_reply_menu', id: query.id, from: query.from, internal: true });
      return;
    }
    if (!userData.accounts || Object.keys(userData.accounts).length === 0) {
      toast(chatId, t('ar_no_accounts', lang), 4000);
      await onCallback({ message: query.message, data: 'auto_reply_menu', id: query.id, from: query.from, internal: true });
      return;
    }
    await setDB(`users/${chatId}/autoReplyEnabled`, true);
    delete global.arCfgCache[chatId];
    for (const phone in userData.accounts) {
      ensureAutoReplyClient(chatId, phone, userData.accounts[phone], { ...userData, autoReplyEnabled: true });
    }
    await sendOrUpdate(chatId, t('auto_reply_enabled', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
    return;
  }
  if (data === 'auto_reply_disable') {
    // YALNIZ avtocavabı söndürür. Göndərmə davam edir.
    await setDB(`users/${chatId}/autoReplyEnabled`, false);
    delete global.arCfgCache[chatId];
    const userData = await getDB(`users/${chatId}`) || {};
    if (userData.accounts) for (const phone in userData.accounts) stopAutoReplyClient(chatId, phone);
    await sendOrUpdate(chatId, t('auto_reply_disabled', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
    return;
  }

  if (data === 'start_full_bot') {
    // TAM BOT = həm qruplara göndərmə, həm də avtocavab (ikisini birlikdə açır/bağlayır)
    const userData = await getDB(`users/${chatId}`) || {};
    const accounts = userData.accounts || {};
    const phones = Object.keys(accounts);
    const newState = !userData.fullBotActive;
    if (newState) {
      const lic = userData.activeLicense ? await getDB(`licenses/${userData.activeLicense}`) : null;
      if (!isLicenseCurrentlyValid(lic)) { toast(chatId, t('blocked_lic', lang), 5000); await showMainMenu(chatId); return; }
      if (phones.length === 0) { toast(chatId, t('no_numbers', lang), 5000); await showMainMenu(chatId); return; }
      await Promise.all([setDB(`users/${chatId}/fullBotActive`, true), setDB(`users/${chatId}/autoReplyEnabled`, true)]);
      delete global.arCfgCache[chatId];
      await Promise.all(phones.map(phone => activateAccount(chatId, phone)));
      if (userData.autoReplyMessage) {
        for (const phone of phones) ensureAutoReplyClient(chatId, phone, accounts[phone], { ...userData, autoReplyEnabled: true });
      }
    } else {
      requestAbortAll(chatId, accounts);
      await Promise.all([setDB(`users/${chatId}/fullBotActive`, false), setDB(`users/${chatId}/autoReplyEnabled`, false)]);
      delete global.arCfgCache[chatId];
      await Promise.all(phones.map(phone => setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED')));
      for (const phone of phones) stopAutoReplyClient(chatId, phone);
    }
    toast(chatId, newState ? t('full_started', lang) : t('full_stopped', lang), 5000);
    await showMainMenu(chatId);
    return;
  }

  if (data.startsWith('modeok_')) {
    const phone = data.replace('modeok_', '');
    const acc = await getDB(`users/${chatId}/accounts/${phone}`);
    if (acc) {
      await setDB(`users/${chatId}/accounts/${phone}/sendMode`, 'turbo');
      toast(chatId, t('mode_set_turbo', lang, { phone }), 5000);
      await onCallback({ message: query.message, data: 'manage_numbers', id: query.id, from: query.from, internal: true });
    }
    return;
  }

  if (data.startsWith('mode_')) {
    // Göndərmə rejimi: normal <-> turbo (yalnız bu nömrə üçün). İşləyən dövr növbəti mesajda yeni rejimi görür.
    const phone = data.replace('mode_', '');
    const acc = await getDB(`users/${chatId}/accounts/${phone}`);
    if (acc && acc.sendMode !== 'turbo') { // turbo açmazdan əvvəl xəbərdarlıq + təsdiq
      await sendOrUpdate(chatId, t('turbo_warn', lang, { phone }), { reply_markup: { inline_keyboard: [
        [{ text: t('turbo_confirm_btn', lang), callback_data: `modeok_${phone}` }],
        [{ text: t('cancel_btn', lang), callback_data: 'manage_numbers' }]
      ] } });
      return;
    }
    if (acc) {
      const next = 'normal';
      await setDB(`users/${chatId}/accounts/${phone}/sendMode`, next);
      toast(chatId, t(next === 'turbo' ? 'mode_set_turbo' : 'mode_set_normal', lang, { phone }), 5000);
      await onCallback({ message: query.message, data: 'manage_numbers', id: query.id, from: query.from, internal: true });
    }
    return;
  }

  if (data.startsWith('toggle_')) {
    // YALNIZ bu nömrənin qruplara göndərməsini açır/bağlayır. Avtocavaba toxunmur.
    const phone = data.replace('toggle_', '');
    const acc = await getDB(`users/${chatId}/accounts/${phone}`);
    if (acc) {
      const newStatus = acc.status === 'ACTIVE' ? 'STOPPED' : 'ACTIVE';
      if (newStatus === 'STOPPED') {
        requestAbort(chatId, phone);
        await setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED');
      } else {
        const code = await getDB(`users/${chatId}/activeLicense`);
        const lic = code ? await getDB(`licenses/${code}`) : null;
        if (!isLicenseCurrentlyValid(lic)) { toast(chatId, t('blocked_lic', lang), 5000); return; }
        await activateAccount(chatId, phone);
      }
      toast(chatId, newStatus === 'STOPPED' ? t('stop_single', lang, { phone }) : t('resume_single', lang, { phone }), 4000);
      await onCallback({ message: query.message, data: 'manage_numbers', id: query.id, from: query.from, internal: true });
    }
    return;
  }

  if (data === 'otp_resend') { await resendOtp(chatId, lang); return; }
  if (data === 'qr_login') { startQrLogin(chatId, lang, query.from).catch(e => console.error('QR:', e.message)); return; }

  if (data.startsWith('delete_')) {
    const phone = data.replace('delete_', '');
    const kb = { inline_keyboard: [[
      { text: t('confirm_delete_num_yes', lang), callback_data: `delok_${phone}` },
      { text: t('confirm_delete_num_no', lang), callback_data: 'manage_numbers' }
    ]] };
    await sendOrUpdate(chatId, t('confirm_delete_num', lang, { phone }), { reply_markup: kb });
    return;
  }
  if (data.startsWith('delok_')) {
    const phone = data.replace('delok_', '');
    requestAbort(chatId, phone);
    await stopAutoReplyClient(chatId, phone);
    await killClient(accTaskKey(chatId, phone));
    const licCode = await getDB(`users/${chatId}/activeLicense`);
    await setDB(`users/${chatId}/accounts/${phone}`, null);
    if (licCode) {
      await setDB(`licenses/${licCode}/registeredPhones/${phone}`, null);
      syncLicenseUserInfo(chatId, licCode, query.from).catch(() => {});
    }
    delete global.localNextRun[accTaskKey(chatId, phone)];
    bot.sendMessage(chatId, t('num_deleted', lang, { phone })).then(m => setTimeout(() => bot.deleteMessage(chatId, m.message_id).catch(() => {}), 3000)).catch(() => {});
    await onCallback({ message: query.message, data: 'manage_numbers', id: query.id, from: query.from, internal: true });
    return;
  }

  if (data.startsWith('chint_')) {
    const phone = data.replace('chint_', '');
    await setDB(`users/${chatId}/state`, 'AWAITING_CHANGE_INTERVAL');
    await setDB(`users/${chatId}/changingIntervalPhone`, phone);
    const kb = { inline_keyboard: [[{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]] };
    await sendOrUpdate(chatId, t('new_interval_prompt', lang), { reply_markup: kb });
    return;
  }

  if (data === 'source_saved') {
    const phone = await getDB(`users/${chatId}/currentPhoneSetup`);
    if (phone) {
      await setDB(`users/${chatId}/accounts/${phone}/messageSource`, { type: 'saved' });
      toast(chatId, t('source_set_saved', lang), 3000);
      await afterSourceChosen(chatId, phone, lang);
    }
    return;
  }
  if (data === 'source_custom') {
    await setDB(`users/${chatId}/state`, 'AWAITING_CUSTOM_SOURCE');
    const kb = { inline_keyboard: [[{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]] };
    await sendOrUpdate(chatId, t('enter_source', lang), { reply_markup: kb });
    return;
  }

  if (data.startsWith('scanselect_')) {
    const idx = parseInt(data.split('_')[1]);
    const session = userSessions[chatId];
    if (!session?.scanGroups) { await sendOrUpdate(chatId, t('session_expired', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
    if (session.scanSelected.has(idx)) session.scanSelected.delete(idx); else session.scanSelected.add(idx);
    await sendScanPage(chatId);
    return;
  }
  if (data === 'scan_confirm') {
    const session = userSessions[chatId];
    if (!session?.scanGroups) { await sendOrUpdate(chatId, t('session_expired', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
    const phone = session.scanPhone;
    const selected = Array.from(session.scanSelected).map(i => {
      const g = session.scanGroups[i];
      return g.username ? `@${g.username}` : `chat:${g.id} - ${g.title}`;
    });
    const existing = await getDB(`users/${chatId}/accounts/${phone}/targetGroups`) || [];
    const merged = [...new Set([...existing, ...selected])];
    await setDB(`users/${chatId}/accounts/${phone}/targetGroups`, merged);
    await setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED');
    const acc = await getDB(`users/${chatId}/accounts/${phone}`);
    if (!acc.intervalSeconds && !acc.intervalMinutes) await setDB(`users/${chatId}/accounts/${phone}/intervalSeconds`, 120);
    delete userSessions[chatId];
    await sendOrUpdate(chatId, t('scan_done', lang, { count: selected.length }), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
    return;
  }
  if (data === 'scan_all' || data === 'scan_none') {
    const session = userSessions[chatId];
    if (!session?.scanGroups) { await sendOrUpdate(chatId, t('session_expired', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
    session.scanSelected = data === 'scan_all' ? new Set(session.scanGroups.map((_, i) => i)) : new Set();
    await sendScanPage(chatId);
    return;
  }
  if (data === 'scan_more') {
    if (!userSessions[chatId]) { await sendOrUpdate(chatId, t('session_expired', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
    userSessions[chatId].scanPage++;
    await sendScanPage(chatId);
    return;
  }
  if (data === 'scan_back') {
    if (!userSessions[chatId]) { await sendOrUpdate(chatId, t('session_expired', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
    userSessions[chatId].scanPage--;
    await sendScanPage(chatId);
    return;
  }
  if (data.startsWith('scan_')) {
    const phone = data.replace('scan_', '');
    const acc = await getDB(`users/${chatId}/accounts/${phone}`);
    if (!acc?.telegramSession) { await sendOrUpdate(chatId, t('no_numbers', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
    await sendOrUpdate(chatId, t('scanning', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_btn', lang), callback_data: 'manage_numbers' }]] } });
    try {
      // MÜHÜM: ayrıca yeni bağlantı açmırıq. Göndərmə/avtocavab ilə EYNİ ortaq bağlantı istifadə olunur,
      // əks halda Telegram eyni sessiyanın iki yerdən işləməsini görüb SESSION_REVOKED verir.
      const res = await withAccountClient(chatId, phone, (e) => fetchGroupsForScan(e));
      if (res.error) { await sendOrUpdate(chatId, t('no_numbers', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
      const groups = res.value;
      if (groups.length === 0) { await sendOrUpdate(chatId, t('no_groups_found', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
      const existingGroups = acc.targetGroups || [];
      const scanSelected = new Set();
      groups.forEach((g, index) => {
        const gStr = g.username ? `@${g.username}` : `chat:${g.id} - ${g.title}`;
        if (existingGroups.includes(gStr)) scanSelected.add(index);
      });
      userSessions[chatId] = { scanGroups: groups, scanSelected, scanPage: 0, scanPhone: phone };
      await sendScanPage(chatId);
    } catch (e) {
      console.error('Skan xətası:', e.message);
      const code = String((e && (e.errorMessage || e.message)) || '').toUpperCase();
      if (/SESSION_REVOKED|AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|USER_DEACTIVATED/.test(code)) {
        // Sessiya Telegram tərəfindən ləğv olunub: köhnə bağlantı atılır, hesab dayandırılır
        requestAbort(chatId, phone);
        await killClient(accTaskKey(chatId, phone));
        await setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED');
        await sendOrUpdate(chatId, t('scan_session_revoked', lang, { phone }), { reply_markup: { inline_keyboard: [
          [{ text: t('delete_btn', lang), callback_data: `delete_${phone}` }],
          [{ text: t('back_main', lang), callback_data: 'back_to_main' }]
        ] } });
      } else {
        await sendOrUpdate(chatId, t('err', lang) + (e.errorMessage || e.message), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      }
    }
    return;
  }

  if (data.startsWith('groups_') || data.startsWith('groupsp_')) {
    let phone, page = 0;
    if (data.startsWith('groupsp_')) { const mm = data.match(/^groupsp_(\d+)_(\d+)$/); if (!mm) return; phone = mm[1]; page = parseInt(mm[2]); }
    else phone = data.replace('groups_', '');
    const acc = await getDB(`users/${chatId}/accounts/${phone}`);
    if (!acc) { await sendOrUpdate(chatId, t('no_numbers', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
    const groups = acc.targetGroups || [];
    let msg = t('groups_title', lang, { phone });
    const kb = [];
    if (groups.length === 0) msg += t('no_groups', lang);
    else {
      const PER = 25, pages = Math.ceil(groups.length / PER);
      if (page >= pages) page = pages - 1;
      if (page < 0) page = 0;
      msg += `📖 ${page + 1}/${pages} (${groups.length})\n\n`;
      groups.slice(page * PER, page * PER + PER).forEach((g, j) => {
        const i = page * PER + j;
        let display = g;
        if (g.startsWith('chat:')) { const parts = g.split(' - '); display = parts.length > 1 ? parts.slice(1).join(' - ') : parts[0]; }
        msg += `${i + 1}. ${escapeMarkdown(display)}\n`;
        const safeGroupName = Array.from(display || '').slice(0, 20).join('');
        kb.push([{ text: t('del_group_btn', lang, { group: safeGroupName }), callback_data: `delgroup_${phone}_${i}` }]);
      });
      const nav = [];
      if (page > 0) nav.push({ text: t('scan_back', lang), callback_data: `groupsp_${phone}_${page - 1}` });
      if (page < pages - 1) nav.push({ text: t('scan_more', lang), callback_data: `groupsp_${phone}_${page + 1}` });
      if (nav.length) kb.push(nav);
    }
    kb.push([{ text: t('add_group_btn', lang), callback_data: `addgroup_${phone}` }]);
    kb.push([{ text: t('back_btn', lang), callback_data: 'manage_numbers' }]);
    kb.push([{ text: t('back_main', lang), callback_data: 'back_to_main' }]);
    try { await sendOrUpdate(chatId, msg, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } }); }
    catch (error) {
      try { delete mainMsgIds[chatId]; await sendOrUpdate(chatId, msg.replace(/[_*`\[\]]/g, ''), { reply_markup: { inline_keyboard: kb } }); } catch (e) {}
    }
    return;
  }
  if (data.startsWith('delgroup_')) {
    const parts = data.split('_');
    const phone = parts[1], idx = parseInt(parts[2]);
    const acc = await getDB(`users/${chatId}/accounts/${phone}`);
    if (acc?.targetGroups) {
      acc.targetGroups.splice(idx, 1);
      await setDB(`users/${chatId}/accounts/${phone}/targetGroups`, acc.targetGroups);
      bot.sendMessage(chatId, t('group_deleted', lang)).then(m => setTimeout(() => bot.deleteMessage(chatId, m.message_id).catch(() => {}), 3000));
      await onCallback({ message: query.message, data: `groups_${phone}`, id: query.id, from: query.from, internal: true });
    }
    return;
  }
  if (data.startsWith('addgroup_')) {
    const phone = data.replace('addgroup_', '');
    await setDB(`users/${chatId}/state`, 'AWAITING_GROUP');
    await setDB(`users/${chatId}/setupMode`, 'edit');
    await setDB(`users/${chatId}/currentPhoneSetup`, phone);
    const kb = { inline_keyboard: [[{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]] };
    await sendOrUpdate(chatId, t('send_group', lang), { parse_mode: 'Markdown', reply_markup: kb });
    return;
  }

  if (data.startsWith('fmode_')) {
    const phone = data.replace('fmode_', '');
    const acc = await getDB(`users/${chatId}/accounts/${phone}`);
    if (acc) {
      const order = ['auto', 'keep', 'hide'];
      const next = order[(order.indexOf(acc.forwardMode || 'auto') + 1) % 3];
      await setDB(`users/${chatId}/accounts/${phone}/forwardMode`, next);
      await onCallback({ message: query.message, data: `source_${phone}`, id: query.id, from: query.from, internal: true });
    }
    return;
  }

  if (data.startsWith('source_') && !['source_saved', 'source_custom', 'source_library'].includes(data)) {
    const phone = data.replace('source_', '');
    const acc = await getDB(`users/${chatId}/accounts/${phone}`);
    if (!acc) { await sendOrUpdate(chatId, t('no_numbers', lang), { reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } }); return; }
    const src = acc.messageSource;
    let msg = t('source_title', lang, { phone });
    if (!src || src.type === 'saved') msg += t('src_full_saved', lang);
    else if (src.type === 'library') msg += t('src_full_library', lang, { name: escapeMarkdown(src.name || src.sourceId) });
    else msg += t('src_full_custom', lang, { target: escapeMarkdown(src.target) });
    const fm = acc.forwardMode || 'auto';
    msg += t('fmode_label', lang, { mode: t(fm === 'keep' ? 'fmode_keep' : fm === 'hide' ? 'fmode_hide' : 'fmode_auto', lang) });
    await setDB(`users/${chatId}/currentPhoneSetup`, phone);
    await setDB(`users/${chatId}/setupMode`, 'edit');
    const curType = (src && src.type) || 'saved';
    const mark = (ty) => (curType === ty ? '✅ ' : '');
    const kb = [
      [{ text: mark('saved') + t('source_saved_btn', lang), callback_data: 'source_saved' }],
      [{ text: mark('library') + t('source_library_btn', lang), callback_data: 'source_library' }],
      [{ text: mark('custom') + t('source_custom_btn', lang), callback_data: 'source_custom' }],
      [{ text: t('fmode_btn', lang), callback_data: `fmode_${phone}` }],
      [{ text: t('back_btn', lang), callback_data: 'manage_numbers' }],
      [{ text: t('back_main', lang), callback_data: 'back_to_main' }]
    ];
    await sendOrUpdate(chatId, msg, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } });
    return;
  }
  if (data.startsWith('delsource_')) {
    const phone = data.replace('delsource_', '');
    await setDB(`users/${chatId}/accounts/${phone}/messageSource`, { type: 'saved' });
    bot.sendMessage(chatId, t('source_deleted', lang)).then(m => setTimeout(() => bot.deleteMessage(chatId, m.message_id).catch(() => {}), 3000));
    await onCallback({ message: query.message, data: `source_${phone}`, id: query.id, from: query.from, internal: true });
    return;
  }
  if (data.startsWith('changesource_')) {
    const phone = data.replace('changesource_', '');
    await setDB(`users/${chatId}/currentPhoneSetup`, phone);
    await setDB(`users/${chatId}/setupMode`, 'edit');
    await setDB(`users/${chatId}/state`, 'AWAITING_SOURCE');
    const kb = {
      inline_keyboard: [
        [{ text: t('source_saved_btn', lang), callback_data: 'source_saved' }],
        [{ text: t('source_library_btn', lang), callback_data: 'source_library' }],
        [{ text: t('source_custom_btn', lang), callback_data: 'source_custom' }],
        [{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]
      ]
    };
    await sendOrUpdate(chatId, t('source_prompt', lang), { reply_markup: kb });
    return;
  }

  if (data === 'source_library') {
    const lib = await getDB(`users/${chatId}/library/sources`) || {};
    const sources = Object.entries(lib);
    if (sources.length === 0) {
      await sendOrUpdate(chatId, t('lib_empty', lang), { reply_markup: { inline_keyboard: [[{ text: t('lib_new', lang), callback_data: 'lib_new' }], [{ text: t('back_main', lang), callback_data: 'back_to_main' }]] } });
      return;
    }
    const phone = await getDB(`users/${chatId}/currentPhoneSetup`);
    const kb2 = [];
    sources.slice(0, 30).forEach(([id, s]) => {
      const icon = s.contentType === 'photo' ? '🖼' : s.contentType === 'video' ? '🎬' : '📝';
      kb2.push([{ text: `${icon} ${s.name}`, callback_data: `lib_assign_${id}_${phone}` }]);
    });
    kb2.push([{ text: t('back_btn', lang), callback_data: `changesource_${phone}` }]);
    await sendOrUpdate(chatId, t('lib_title', lang), { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb2 } });
    return;
  }

  if (data === 'add_more_group') {
    await setDB(`users/${chatId}/state`, 'AWAITING_GROUP');
    const kb = { inline_keyboard: [[{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]] };
    await sendOrUpdate(chatId, t('send_group', lang), { parse_mode: 'Markdown', reply_markup: kb });
    return;
  }
  if (data === 'finish_groups') {
    const setupMode = await getDB(`users/${chatId}/setupMode`);
    if (setupMode !== 'new') {
      const ph = await getDB(`users/${chatId}/currentPhoneSetup`);
      await setDB(`users/${chatId}/state`, 'IDLE');
      await onCallback({ message: query.message, data: `groups_${ph}`, id: query.id, from: query.from, internal: true });
      return;
    }
    await setDB(`users/${chatId}/state`, 'AWAITING_SOURCE');
    const kb = {
      inline_keyboard: [
        [{ text: t('source_saved_btn', lang), callback_data: 'source_saved' }],
        [{ text: t('source_library_btn', lang), callback_data: 'source_library' }],
        [{ text: t('source_custom_btn', lang), callback_data: 'source_custom' }],
        [{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]
      ]
    };
    await sendOrUpdate(chatId, t('source_prompt', lang), { reply_markup: kb });
    return;
  }
}

// Qrup skanı: hesabın üzv olduğu BÜTÜN qrupları (adi qruplar + superqruplar) gətirir. Xətanı gizlətmir.
async function fetchGroupsForScan(e) {
  let dialogs = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    dialogs = await withTimeout(e.client.getDialogs({ limit: 5000 }), 300000, 'Dialogs');
    if (dialogs && dialogs.length) break;
    await sleep(1500); // yeni qoşulmuş sessiyada ilk cavab boş gələ bilər
  }
  e.dialogsList = dialogs; e.dialogsAt = Date.now();
  const groups = [], seen = new Set();
  for (const d of dialogs || []) {
    const ent = d && d.entity;
    if (!ent) continue;
    const cn = ent.className;
    let isGroup = false;
    if (cn === 'Chat') isGroup = !ent.deactivated && !ent.left;
    else if (cn === 'Channel') isGroup = !!ent.megagroup && !ent.left;
    if (!isGroup) continue;
    const id = String(ent.id);
    if (seen.has(id)) continue;
    seen.add(id);
    groups.push({ id, title: d.title || ent.title || '—', username: ent.username || '' });
  }
  console.log(`Skan: ${(dialogs || []).length} dialoq, ${groups.length} qrup`);
  return groups;
}

async function sendScanPage(chatId) {
  const session = userSessions[chatId];
  if (!session?.scanGroups) return;
  const lang = await getLang(chatId);
  const perPage = 15;
  const total = Math.ceil(session.scanGroups.length / perPage);
  let page = session.scanPage;
  if (page >= total) page = total - 1;
  if (page < 0) page = 0;
  session.scanPage = page;
  const start = page * perPage;
  const slice = session.scanGroups.slice(start, start + perPage);
  let text = t('select_groups', lang, { count: session.scanSelected.size }) + '\n\n';
  text += `📖 ${t('scan_page', lang, { page: page + 1, total })}`;
  const kb = { inline_keyboard: [] };
  slice.forEach((g, i) => {
    const idx = start + i;
    const sel = session.scanSelected.has(idx);
    const emoji = sel ? '✅' : '⬜';
    const safeTitle = Array.from(g.title || 'Bilinməyən').slice(0, 22).join('');
    kb.inline_keyboard.push([{ text: `${emoji} ${safeTitle}`, callback_data: `scanselect_${idx}` }]);
  });
  const nav = [];
  if (page > 0) nav.push({ text: t('scan_back', lang), callback_data: 'scan_back' });
  if (page < total - 1) nav.push({ text: t('scan_more', lang), callback_data: 'scan_more' });
  if (nav.length) kb.inline_keyboard.push(nav);
  kb.inline_keyboard.push([{ text: t('scan_all', lang), callback_data: 'scan_all' }, { text: t('scan_none', lang), callback_data: 'scan_none' }]);
  kb.inline_keyboard.push([{ text: t('scan_confirm', lang), callback_data: 'scan_confirm' }]);
  kb.inline_keyboard.push([{ text: t('back_btn', lang), callback_data: 'manage_numbers' }]);
  await sendOrUpdate(chatId, text, { reply_markup: kb });
}

// ============ NÖMRƏ TƏSDİQİ (OTP) ============
function normalizePhone(raw) { return String(raw || '').trim().replace(/[\s\-()]/g, ''); }
function tgErrCode(e) { return String((e && (e.errorMessage || e.message)) || e || '').toUpperCase(); }
function friendlyAuthError(e, lang = 'az') {
  const m = tgErrCode(e);
  if (/PHONE_NUMBER_INVALID/.test(m)) return t('e_phone_invalid', lang);
  if (/PHONE_NUMBER_BANNED/.test(m)) return t('e_phone_banned', lang);
  if (/PHONE_NUMBER_FLOOD|FLOOD/.test(m)) {
    const sec = parseInt((m.match(/(\d+)/) || [])[1]);
    const wait = sec ? t('wait_min', lang, { n: Math.max(1, Math.ceil(sec / 60)) }) : t('wait_short', lang);
    return t('e_flood_wait', lang, { wait });
  }
  if (/PHONE_CODE_INVALID|PHONE_CODE_EMPTY/.test(m)) return t('e_code_invalid', lang);
  if (/PHONE_CODE_EXPIRED/.test(m)) return t('e_code_expired', lang);
  if (/SEND_CODE_UNAVAILABLE/.test(m)) return t('e_send_unavail', lang);
  if (/PASSWORD_HASH_INVALID/.test(m)) return t('e_pass_invalid', lang);
  if (/PHONE_NOT_REGISTERED/.test(m)) return t('e_no_signup', lang);
  return null;
}
function otpWhereText(sentType, lang = 'az') {
  const cn = String(sentType || '');
  if (/App/.test(cn)) return t('otp_where_app', lang);
  if (/Sms/.test(cn)) return t('otp_where_sms', lang);
  if (/Call|Flash/.test(cn)) return t('otp_where_call', lang);
  return t('otp_where_other', lang);
}
// "Yenidən göndər" yalnız Telegram başqa üsul təklif edəndə göstərilir
function otpKeyboard(lang, canResend) {
  const rows = [];
  if (canResend) rows.push([{ text: t('btn_resend', lang), callback_data: 'otp_resend' }]);
  rows.push([{ text: t('btn_qr', lang), callback_data: 'qr_login' }]);
  rows.push([{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]);
  return { inline_keyboard: rows };
}
function cancelKb(lang) { return { inline_keyboard: [[{ text: t('cancel_btn', lang), callback_data: 'cancel_operation' }]] }; }
function backKb(lang) { return { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] }; }

function withTimeout(promise, ms, label = 'Əməliyyat') {
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${label} timeout (${ms}ms)`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const LOCALES = { az: 'az-AZ', tr: 'tr-TR', en: 'en-GB', ru: 'ru-RU' };
function localeOf(lang) { return LOCALES[lang] || 'az-AZ'; }
function getIntervalSec(acc) {
  const s = parseInt(acc && acc.intervalSeconds);
  if (s > 0) return s;
  const m = parseFloat(acc && acc.intervalMinutes);
  if (m > 0) return Math.round(m * 60);
  return 120;
}
// Müvəqqəti bildiriş: hər (söhbət, yuva) üçün yalnız BİR mesaj qalır; yenisi köhnəni silir, özü 30-60 san sonra silinir
global.noticeSlots = global.noticeSlots || {};
function tempNotice(chatId, slot, text) {
  const k = `${chatId}_${slot}`;
  const prev = global.noticeSlots[k];
  if (prev) { clearTimeout(prev.timer); bot.deleteMessage(chatId, prev.id).catch(() => {}); delete global.noticeSlots[k]; }
  bot.sendMessage(chatId, text).then(m => {
    const old = global.noticeSlots[k];
    if (old) { clearTimeout(old.timer); bot.deleteMessage(chatId, old.id).catch(() => {}); }
    const timer = setTimeout(() => { bot.deleteMessage(chatId, m.message_id).catch(() => {}); delete global.noticeSlots[k]; }, 30000 + Math.floor(Math.random() * 30001));
    global.noticeSlots[k] = { id: m.message_id, timer };
  }).catch(() => {});
}
function toast(chatId, text, ms = 4000) {
  bot.sendMessage(chatId, text).then(m => setTimeout(() => bot.deleteMessage(chatId, m.message_id).catch(() => {}), ms)).catch(() => {});
}
async function getSetting(name, def) {
  const c = global.settingsCache = global.settingsCache || {};
  const hit = c[name];
  if (hit && Date.now() - hit.at < 60000) return hit.v;
  const v = await getDB(`settings/${name}`);
  c[name] = { at: Date.now(), v: v == null ? def : v };
  return c[name].v;
}

// Telegram kodu: əvvəl tətbiqə gedir; SMS üçün "ResendCode" lazımdır (aşağıdakı düymə)
async function sendCodeRaw(client, phoneNumber) {
  try {
    return await withTimeout(client.invoke(new Api.auth.SendCode({
      phoneNumber, apiId: API_ID, apiHash: API_HASH,
      settings: new Api.CodeSettings({ allowFlashcall: false, currentNumber: false, allowAppHash: false })
    })), 30000, 'SendCode');
  } catch (e) {
    if (!/MIGRATE/i.test(tgErrCode(e))) throw e;
    // DC dəyişikliyi: kitabxananın öz metodu yenidən qoşulmanı idarə edir
    const r = await withTimeout(client.sendCode({ apiId: API_ID, apiHash: API_HASH }, phoneNumber), 40000, 'SendCode');
    return { phoneCodeHash: r.phoneCodeHash, type: { className: r.isCodeViaApp ? 'auth.SentCodeTypeApp' : 'auth.SentCodeTypeSms' } };
  }
}

async function startOtp(chatId, rawPhone, lang) {
  const phoneNumber = normalizePhone(rawPhone);
  if (!phoneNumber.startsWith('+')) { await sendOrUpdate(chatId, t('phone_format', lang), { reply_markup: cancelKb(lang) }); return; }
  if (!/^\+\d{7,15}$/.test(phoneNumber)) { await sendOrUpdate(chatId, t('e_phone_invalid', lang), { reply_markup: cancelKb(lang) }); return; }
  const phoneKey = phoneNumber.slice(1);
  if (await getDB(`users/${chatId}/accounts/${phoneKey}`)) { await sendOrUpdate(chatId, t('phone_duplicate', lang), { reply_markup: cancelKb(lang) }); return; }

  await sendOrUpdate(chatId, t('otp_sent', lang), { reply_markup: cancelKb(lang) });
  cleanupSession(chatId);
  const client = new TelegramClient(new StringSession(''), API_ID, API_HASH, {
    connectionRetries: 3, deviceModel: 'Samsung Galaxy S23', systemVersion: 'Android 13',
    appVersion: '10.14.5', langCode: 'en', systemLangCode: 'en-US'
  });
  try {
    await withTimeout(client.connect(), 30000, 'Connect');
    const r = await sendCodeRaw(client, phoneNumber);
    const sentType = String((r && r.type && r.type.className) || '');
    console.log(`SendCode: type=${sentType || (r && r.className)} next=${(r && r.nextType && r.nextType.className) || '-'}`);
    // Bu hallarda üçüncü tərəf proqramı kodu ala bilmir -> QR təklif olunur
    if (!r || !r.phoneCodeHash || /SetUpEmailRequired|FirebaseSms|PaymentRequired/.test(sentType + (r.className || ''))) {
      try { await client.disconnect(); } catch (er) {}
      await setDB(`users/${chatId}/state`, 'AWAITING_PHONE');
      await sendOrUpdate(chatId, t('e_code_unsupported', lang), { reply_markup: otpKeyboard(lang, false) });
      return;
    }
    userSessions[chatId] = { client, phone: phoneNumber, phoneKey, phoneCodeHash: r.phoneCodeHash, canResend: !!r.nextType };
    await setDB(`users/${chatId}/state`, 'AWAITING_OTP');
    const where = otpWhereText(r.type && r.type.className, lang);
    await sendOrUpdate(chatId, `${where}\n\n${t('otp_info', lang)}\n${t('otp_note', lang)}`, { reply_markup: otpKeyboard(lang, !!r.nextType) });
  } catch (e) {
    try { await client.disconnect(); } catch (er) {}
    console.error('SendCode xətası:', e.message);
    await setDB(`users/${chatId}/state`, 'AWAITING_PHONE');
    await sendOrUpdate(chatId, friendlyAuthError(e, lang) || (t('err', lang) + (e.errorMessage || e.message)), { reply_markup: cancelKb(lang) });
  }
}

async function resendOtp(chatId, lang) {
  const sess = userSessions[chatId];
  if (!sess || !sess.client || !sess.phoneCodeHash) { await sendOrUpdate(chatId, t('sess_lost', lang), { reply_markup: backKb(lang) }); return; }
  try {
    const r = await withTimeout(sess.client.invoke(new Api.auth.ResendCode({ phoneNumber: sess.phone, phoneCodeHash: sess.phoneCodeHash })), 30000, 'ResendCode');
    sess.phoneCodeHash = r.phoneCodeHash;
    sess.canResend = !!r.nextType;
    await setDB(`users/${chatId}/state`, 'AWAITING_OTP');
    await sendOrUpdate(chatId, `${t('otp_resent', lang)}\n${otpWhereText(r.type && r.type.className, lang)}\n\n${t('otp_info', lang)}`, { reply_markup: otpKeyboard(lang, sess.canResend) });
  } catch (e) {
    await sendOrUpdate(chatId, friendlyAuthError(e, lang) || (t('err', lang) + (e.errorMessage || e.message)), { reply_markup: otpKeyboard(lang, sess.canResend) });
  }
}

async function finishLogin(chatId, lang, from) {
  const sess = userSessions[chatId];
  const sessionStr = sess.client.session.save();
  const phoneKey = sess.phoneKey;
  await setDB(`users/${chatId}/accounts/${phoneKey}`, {
    telegramSession: sessionStr, status: 'STOPPED', targetGroups: [], intervalSeconds: 120,
    messageSource: { type: 'saved' }, forwardMode: 'auto', addedAt: Date.now()
  });
  const licCode = await getDB(`users/${chatId}/activeLicense`);
  if (licCode) {
    await setDB(`licenses/${licCode}/registeredPhones/${phoneKey}`, Date.now());
    syncLicenseUserInfo(chatId, licCode, from).catch(() => {});
  }
  cleanupSession(chatId);
  await setDB(`users/${chatId}/currentPhoneSetup`, phoneKey);
  await setDB(`users/${chatId}/setupMode`, 'new');
  await setDB(`users/${chatId}/state`, 'AWAITING_GROUP');
  await sendOrUpdate(chatId, t('login_success', lang, { phone: '+' + phoneKey }), { reply_markup: cancelKb(lang) });
}

async function handleOtpInput(chatId, text, lang, msg) {
  const sess = userSessions[chatId];
  if (!sess || !sess.client || !sess.phoneCodeHash) { await setDB(`users/${chatId}/state`, 'IDLE'); await sendOrUpdate(chatId, t('sess_lost', lang), { reply_markup: backKb(lang) }); return; }
  const code = String(text || '').replace(/\D/g, '');
  if (code.length < 4 || code.length > 8) { await sendOrUpdate(chatId, `${t('e_code_invalid', lang)}\n\n${t('otp_info', lang)}`, { reply_markup: otpKeyboard(lang, sess.canResend) }); return; }
  try {
    const res = await withTimeout(sess.client.invoke(new Api.auth.SignIn({ phoneNumber: sess.phone, phoneCodeHash: sess.phoneCodeHash, phoneCode: code })), 30000, 'SignIn');
    if (res && /SignUpRequired/.test(res.className || '')) throw new Error('PHONE_NOT_REGISTERED');
    await finishLogin(chatId, lang, msg.from);
  } catch (e) {
    const m = tgErrCode(e);
    if (/SESSION_PASSWORD_NEEDED/.test(m)) {
      await setDB(`users/${chatId}/state`, 'AWAITING_2FA');
      await sendOrUpdate(chatId, t('ask_2fa', lang), { reply_markup: cancelKb(lang) });
      return;
    }
    if (/PHONE_NOT_REGISTERED/.test(m)) {
      cleanupSession(chatId); await setDB(`users/${chatId}/state`, 'IDLE');
      await sendOrUpdate(chatId, t('e_no_signup', lang), { reply_markup: backKb(lang) });
      return;
    }
    console.error('SignIn xətası:', e.message);
    await sendOrUpdate(chatId, friendlyAuthError(e, lang) || (t('otp_err', lang) + (e.errorMessage || e.message)), { reply_markup: otpKeyboard(lang, sess.canResend) });
  }
}

async function handle2faInput(chatId, text, lang, msg) {
  const sess = userSessions[chatId];
  if (!sess || !sess.client) { await setDB(`users/${chatId}/state`, 'IDLE'); await sendOrUpdate(chatId, t('sess_lost', lang), { reply_markup: backKb(lang) }); return; }
  if (sess.qr) { // QR girişi parolu özü yoxlayır
    if (sess.passwordResolve) { const done = sess.passwordResolve; sess.passwordResolve = null; done(String(text)); }
    return;
  }
  try {
    const { computeCheck } = require('telegram/Password');
    const pwd = await withTimeout(sess.client.invoke(new Api.account.GetPassword()), 20000, 'GetPassword');
    const check = await computeCheck(pwd, String(text));
    await withTimeout(sess.client.invoke(new Api.auth.CheckPassword({ password: check })), 30000, 'CheckPassword');
    await finishLogin(chatId, lang, msg.from);
  } catch (e) {
    console.error('2FA xətası:', e.message);
    await sendOrUpdate(chatId, friendlyAuthError(e, lang) || (t('err', lang) + (e.errorMessage || e.message)), { reply_markup: cancelKb(lang) });
  }
}

// ============ QR İLƏ GİRİŞ (kod gəlməyəndə) ============
async function startQrLogin(chatId, lang, from) {
  const [code, accounts] = await Promise.all([getDB(`users/${chatId}/activeLicense`), getDB(`users/${chatId}/accounts`)]);
  const lic = code ? await getDB(`licenses/${code}`) : null;
  if (!isLicenseCurrentlyValid(lic)) { await sendOrUpdate(chatId, t('blocked_lic', lang), { reply_markup: backKb(lang) }); return; }
  const maxAcc = (lic.maxAccounts || 0) + (lic.bonusAccounts || 0);
  if (Object.keys(accounts || {}).length >= maxAcc) { await sendOrUpdate(chatId, t('limit_reached', lang, { max: maxAcc }), { reply_markup: backKb(lang) }); return; }

  cleanupSession(chatId);
  const client = new TelegramClient(new StringSession(''), API_ID, API_HASH, { connectionRetries: 3 });
  const sess = { client, qr: true, cancelled: false, qrMsgId: null, passwordResolve: null, passwordReject: null };
  sess.cancel = () => {
    sess.cancelled = true;
    if (sess.passwordReject) sess.passwordReject(new Error('CANCELLED'));
    if (sess.qrMsgId) bot.deleteMessage(chatId, sess.qrMsgId).catch(() => {});
  };
  userSessions[chatId] = sess;
  const alive = () => userSessions[chatId] === sess && !sess.cancelled;
  let shown = 0;
  try {
    await setDB(`users/${chatId}/state`, 'AWAITING_QR');
    await sendOrUpdate(chatId, t('qr_info', lang), { reply_markup: cancelKb(lang) });
    await withTimeout(client.connect(), 30000, 'Connect');
    const login = client.signInUserWithQrCode({ apiId: API_ID, apiHash: API_HASH }, {
      qrCode: async ({ token }) => {
        if (!alive() || ++shown > 6) throw new Error('QR_TIMEOUT');
        const png = await QRCode.toBuffer(`tg://login?token=${token.toString('base64url')}`, { width: 512, margin: 3 });
        const old = sess.qrMsgId;
        const m = await bot.sendPhoto(chatId, png, { caption: t('qr_caption', lang) }, { filename: 'qr.png', contentType: 'image/png' });
        sess.qrMsgId = m.message_id;
        if (old) bot.deleteMessage(chatId, old).catch(() => {});
        if (!alive()) sess.cancel();
      },
      password: async () => {
        if (!alive()) throw new Error('CANCELLED');
        await setDB(`users/${chatId}/state`, 'AWAITING_2FA');
        await sendOrUpdate(chatId, t('ask_2fa', lang), { reply_markup: cancelKb(lang) });
        return new Promise((resolve, reject) => { sess.passwordResolve = resolve; sess.passwordReject = reject; });
      },
      onError: async (err) => {
        if (alive() && /PASSWORD_HASH_INVALID/.test(tgErrCode(err))) {
          await sendOrUpdate(chatId, t('e_pass_invalid', lang), { reply_markup: cancelKb(lang) });
          return false; // parol yenidən istənilir
        }
        return true;
      }
    });
    await withTimeout(login, 5 * 60 * 1000, 'QR');
    if (!alive()) return;
    const me = await client.getMe();
    const phoneKey = String((me && me.phone) || '').replace(/\D/g, '');
    if (!phoneKey) throw new Error('PHONE_NOT_FOUND');
    if (await getDB(`users/${chatId}/accounts/${phoneKey}`)) {
      await client.invoke(new Api.auth.LogOut()).catch(() => {}); // artıq sessiya yaranmasın
      cleanupSession(chatId);
      await setDB(`users/${chatId}/state`, 'IDLE');
      await sendOrUpdate(chatId, t('phone_duplicate', lang), { reply_markup: backKb(lang) });
      return;
    }
    sess.phoneKey = phoneKey;
    await finishLogin(chatId, lang, from);
  } catch (e) {
    console.error('QR giriş xətası:', e.message);
    if (!alive()) return;
    cleanupSession(chatId);
    await setDB(`users/${chatId}/state`, 'IDLE');
    const text = /QR_TIMEOUT|QR timeout/.test(e.message) ? t('qr_expired', lang) : (friendlyAuthError(e, lang) || (t('err', lang) + (e.errorMessage || e.message)));
    await sendOrUpdate(chatId, text, { reply_markup: { inline_keyboard: [[{ text: t('btn_qr', lang), callback_data: 'qr_login' }]] } });
  }
}

// ============ QRUP / MƏNBƏ ÇÖZÜMÜ ============
async function ensureDialogs(e, force = false) {
  if (!force && e.dialogsList && Date.now() - e.dialogsAt < 10 * 60 * 1000) return;
  try { e.dialogsList = await withTimeout(e.client.getDialogs({ limit: 5000 }), 300000, 'Dialogs'); e.dialogsAt = Date.now(); }
  catch (err) { console.log('getDialogs:', err.message); }
}
function findDialogById(e, idStr) {
  const clean = String(idStr).replace(/^-100/, '').replace(/^-/, '');
  return (e.dialogsList || []).find(d => String(d.entity && d.entity.id) === clean || String(d.id) === String(idStr));
}
// Hədəfi (qrup/kanal/bot) göndərmə üçün peer-ə çevirir
async function resolveTarget(e, raw) {
  const ck = `${e.chatId}_${e.phone}_${raw}`;
  const hit = global.entityCache[ck];
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.v;
  let s = String(raw).trim();
  if (s.startsWith('chat:')) s = s.slice(5).split(' - ')[0].trim();
  else if (!/^-?\d+$/.test(s)) s = await resolveEntity(e.client, s);
  let peer = null;
  if (/^-?\d+$/.test(String(s))) {
    await ensureDialogs(e);
    let d = findDialogById(e, s);
    if (!d) { await ensureDialogs(e, true); d = findDialogById(e, s); }
    if (d) peer = d.inputEntity || d.entity;
    else peer = await e.client.getInputEntity(bigInt(String(s)));
  } else {
    peer = await e.client.getInputEntity(s);
  }
  if (!peer) throw new Error('CHAT_FORBIDDEN: hədəf tapılmadı');
  global.entityCache[ck] = { at: Date.now(), v: peer };
  return peer;
}
// İstifadəçinin yazdığı @ad / linki yoxlayıb bazada saxlanacaq formata salır
async function describeEntity(e, raw) {
  const r = await resolveEntity(e.client, String(raw).trim());
  if (!r) return null;
  let ent = null;
  if (/^-?\d+$/.test(String(r))) {
    await ensureDialogs(e, true);
    const d = findDialogById(e, r);
    ent = d && d.entity;
  } else {
    ent = await e.client.getEntity(r);
  }
  if (!ent) return null;
  try { // açıq kanal/qrupa daxil ol (üzv deyilsə)
    if (ent.className === 'Channel' && ent.left) await e.client.invoke(new Api.channels.JoinChannel({ channel: ent }));
  } catch (er) {}
  if (ent.username) return `@${ent.username}`;
  const title = ent.title || [ent.firstName, ent.lastName].filter(Boolean).join(' ');
  if (!title) return null;
  return `chat:${ent.id} - ${title}`;
}

async function withAccountClient(chatId, phone, fn) {
  const acc = await getDB(`users/${chatId}/accounts/${phone}`);
  if (!acc || !acc.telegramSession) return { error: 'no_acc' };
  const key = accTaskKey(chatId, phone);
  const e = await getSharedClient(key, acc.telegramSession);
  e.chatId = chatId; e.phone = phone;
  try { return { value: await fn(e, acc) }; }
  finally { releaseSharedClient(key).catch(() => {}); }
}

// ============ MESAJ HANDLER (state-ə görə) ============
bot.on('message', (msg) => { handleMessage(msg).catch(e => console.error('Mesaj xətası:', e && e.message)); });

async function handleMessage(msg) {
  if (!msg.chat || msg.chat.type !== 'private') return;
  const chatId = msg.chat.id;
  const text = typeof msg.text === 'string' ? msg.text : null;
  if (text && text.startsWith('/')) return;
  const [state, lang] = await Promise.all([getDB(`users/${chatId}/state`), getLang(chatId)]);
  if (!state || state === 'IDLE' || state === 'START') return;
  const cleanUserMsg = () => bot.deleteMessage(chatId, msg.message_id).catch(() => {});

  switch (state) {
    case 'AWAITING_LICENSE': {
      cleanUserMsg();
      if (!text) return;
      await handleLicenseInput(chatId, text.trim().toUpperCase(), lang, msg.from);
      return;
    }
    case 'AWAITING_PHONE': { cleanUserMsg(); if (text) await startOtp(chatId, text, lang); return; }
    case 'AWAITING_OTP': { cleanUserMsg(); if (text) await handleOtpInput(chatId, text, lang, msg); return; }
    case 'AWAITING_2FA': { cleanUserMsg(); if (text) await handle2faInput(chatId, text, lang, msg); return; }
    case 'AWAITING_GROUP': { cleanUserMsg(); if (text) await handleGroupInput(chatId, text, lang); return; }
    case 'AWAITING_CUSTOM_SOURCE': { cleanUserMsg(); if (text) await handleCustomSource(chatId, text, lang); return; }
    case 'AWAITING_INTERVAL':
    case 'AWAITING_CHANGE_INTERVAL': { cleanUserMsg(); if (text) await handleIntervalInput(chatId, text, lang, state); return; }
    case 'AWAITING_AUTO_REPLY': { cleanUserMsg(); if (text) await handleAutoReplyInput(chatId, text, msg.entities, lang); return; }
    case 'AWAITING_LIB_NAME': {
      cleanUserMsg();
      const name = (text || '').trim().slice(0, 40);
      if (!name) { await sendOrUpdate(chatId, t('lib_bad_name', lang), { reply_markup: cancelKb(lang) }); return; }
      await setDB(`users/${chatId}/libDraftName`, name);
      await setDB(`users/${chatId}/state`, 'AWAITING_LIB_CONTENT');
      await sendOrUpdate(chatId, t('lib_new_content', lang), { reply_markup: cancelKb(lang) });
      return;
    }
    case 'AWAITING_RECEIPT': { await payments.handleReceipt(chatId, msg, lang); return; }
    case 'AWAITING_LIB_CONTENT': { cleanUserMsg(); await handleLibContent(chatId, msg, lang); return; }
    default: return;
  }
}

async function handleLicenseInput(chatId, code, lang, from) {
  if (!/^[A-Z0-9][A-Z0-9_\-]{3,39}$/.test(code)) { await sendOrUpdate(chatId, t('invalid_lic', lang), { reply_markup: cancelKb(lang) }); return; }
  const lic = await getDB(`licenses/${code}`);
  if (!lic) { await sendOrUpdate(chatId, t('not_found_lic', lang), { reply_markup: cancelKb(lang) }); return; }
  if (lic.usedBy && String(lic.usedBy) !== String(chatId)) { await sendOrUpdate(chatId, t('used_lic', lang), { reply_markup: cancelKb(lang) }); return; }
  if (lic.frozen === true) { await sendOrUpdate(chatId, t('lic_frozen_msg', lang), { reply_markup: backKb(lang) }); return; }
  if (!isLicenseCurrentlyValid(lic)) { await sendOrUpdate(chatId, t('blocked_lic', lang), { reply_markup: cancelKb(lang) }); return; }
  const upd = { usedBy: String(chatId), activatedAt: lic.activatedAt || Date.now() };
  if (!getLicenseExpiryMs(lic) && lic.durationDays) upd.expireTimestamp = Date.now() + parseInt(lic.durationDays) * 86400000;
  await updateDB(`licenses/${code}`, upd);
  await setDB(`users/${chatId}/activeLicense`, code);
  await setDB(`users/${chatId}/state`, 'IDLE');
  global.licAll.at = 0;
  delete global.expiredNotified[chatId]; delete global.frozenNotified[chatId];
  syncLicenseUserInfo(chatId, code, from).catch(() => {});
  toast(chatId, t('success_lic', lang), 4000);
  await showMainMenu(chatId);
}

async function handleGroupInput(chatId, text, lang) {
  const phone = await getDB(`users/${chatId}/currentPhoneSetup`);
  if (!phone) { await sendOrUpdate(chatId, t('sess_lost', lang), { reply_markup: backKb(lang) }); return; }
  await sendOrUpdate(chatId, t('group_checking', lang), { reply_markup: cancelKb(lang) });
  const items = String(text).split(/[\s,]+/).filter(Boolean).slice(0, 20);
  let res;
  try {
    res = await withAccountClient(chatId, phone, async (e) => {
      const found = [];
      for (const raw of items) {
        try { const g = await describeEntity(e, raw); if (g) found.push(g); }
        catch (err) { console.log('Qrup yoxlama:', raw, err.message); }
      }
      return found;
    });
  } catch (err) { res = { error: err.message }; }
  const found = (res && res.value) || [];
  if (!found.length) { await sendOrUpdate(chatId, t('group_invalid', lang), { reply_markup: cancelKb(lang) }); return; }
  const existing = (await getDB(`users/${chatId}/accounts/${phone}/targetGroups`)) || [];
  const merged = [...new Set([...existing, ...found])];
  await setDB(`users/${chatId}/accounts/${phone}/targetGroups`, merged);
  const kb = { inline_keyboard: [
    [{ text: t('add_more', lang), callback_data: 'add_more_group' }],
    [{ text: t('finish_btn', lang), callback_data: 'finish_groups' }]
  ] };
  await sendOrUpdate(chatId, t('group_added', lang, { count: merged.length }), { reply_markup: kb });
}

async function handleCustomSource(chatId, text, lang) {
  const phone = await getDB(`users/${chatId}/currentPhoneSetup`);
  if (!phone) { await sendOrUpdate(chatId, t('sess_lost', lang), { reply_markup: backKb(lang) }); return; }
  await sendOrUpdate(chatId, t('group_checking', lang), { reply_markup: cancelKb(lang) });
  let stored = null;
  try { const r = await withAccountClient(chatId, phone, (e) => describeEntity(e, text.trim())); stored = r && r.value; }
  catch (err) { console.log('Mənbə yoxlama:', err.message); }
  if (!stored) { await sendOrUpdate(chatId, t('invalid_source', lang), { reply_markup: cancelKb(lang) }); return; }
  await setDB(`users/${chatId}/accounts/${phone}/messageSource`, { type: 'custom', target: stored });
  toast(chatId, t('source_set_custom', lang, { target: stored }), 4000);
  await afterSourceChosen(chatId, phone, lang);
}

// Mənbə seçildikdən sonra: yeni nömrə qurulumundadırsa interval, yoxsa mənbə menyusu
async function afterSourceChosen(chatId, phone, lang) {
  const mode = await getDB(`users/${chatId}/setupMode`);
  if (mode === 'new') {
    await setDB(`users/${chatId}/state`, 'AWAITING_INTERVAL');
    await sendOrUpdate(chatId, t('ask_interval', lang), { reply_markup: cancelKb(lang) });
  } else {
    await setDB(`users/${chatId}/state`, 'IDLE');
    await onCallback({ message: { chat: { id: chatId } }, data: `source_${phone}`, from: { id: chatId }, internal: true });
  }
}

async function handleIntervalInput(chatId, text, lang, state) {
  const sec = parseInt(String(text).replace(/\D/g, ''));
  if (!sec || sec < 120 || sec > 300) { await sendOrUpdate(chatId, t('interval_err', lang), { reply_markup: cancelKb(lang) }); return; }
  const isChange = state === 'AWAITING_CHANGE_INTERVAL';
  const phone = await getDB(`users/${chatId}/${isChange ? 'changingIntervalPhone' : 'currentPhoneSetup'}`);
  if (!phone) { await sendOrUpdate(chatId, t('sess_lost', lang), { reply_markup: backKb(lang) }); return; }
  await setDB(`users/${chatId}/accounts/${phone}/intervalSeconds`, sec);
  await setDB(`users/${chatId}/accounts/${phone}/intervalMinutes`, null);
  await setDB(`users/${chatId}/state`, 'IDLE');
  if (isChange) {
    toast(chatId, t('interval_updated', lang, { sec }), 4000);
    await onCallback({ message: { chat: { id: chatId } }, data: 'manage_numbers', from: { id: chatId }, internal: true });
    return;
  }
  await setDB(`users/${chatId}/setupMode`, null);
  const user = await getDB(`users/${chatId}`) || {};
  if (user.fullBotActive) { // tam bot açıqdırsa yeni nömrə də avtomatik işə düşür
    await activateAccount(chatId, phone);
    if (user.autoReplyMessage && user.accounts && user.accounts[phone]) ensureAutoReplyClient(chatId, phone, user.accounts[phone], { ...user, autoReplyEnabled: true });
  }
  toast(chatId, t('setup_done', lang), 7000);
  await showMainMenu(chatId);
}

async function handleAutoReplyInput(chatId, text, entities, lang) {
  await setDB(`users/${chatId}/autoReplyMessage`, text);
  await setDB(`users/${chatId}/autoReplyEntities`, Array.isArray(entities) && entities.length ? entities : null);
  await setDB(`users/${chatId}/autoReplyEnabled`, true);
  await setDB(`users/${chatId}/state`, 'IDLE');
  delete global.arCfgCache[chatId];
  const user = await getDB(`users/${chatId}`) || {};
  for (const phone in (user.accounts || {})) ensureAutoReplyClient(chatId, phone, user.accounts[phone], { ...user, autoReplyEnabled: true });
  await sendOrUpdate(chatId, t('auto_reply_set', lang), { reply_markup: backKb(lang) });
}

async function handleLibContent(chatId, msg, lang) {
  const name = (await getDB(`users/${chatId}/libDraftName`)) || 'Source';
  const src = { name, createdAt: Date.now() };
  if (msg.text) { src.contentType = 'text'; src.text = msg.text; if (msg.entities) src.entities = msg.entities; }
  else if (msg.photo && msg.photo.length) { src.contentType = 'photo'; src.fileId = msg.photo[msg.photo.length - 1].file_id; }
  else if (msg.video) { src.contentType = 'video'; src.fileId = msg.video.file_id; src.fileName = msg.video.file_name || 'video.mp4'; }
  else if (msg.animation) { src.contentType = 'video'; src.fileId = msg.animation.file_id; src.fileName = msg.animation.file_name || 'anim.mp4'; }
  else if (msg.document) { src.contentType = 'document'; src.fileId = msg.document.file_id; src.fileName = msg.document.file_name || 'file.bin'; }
  else { await sendOrUpdate(chatId, t('lib_bad_content', lang), { reply_markup: cancelKb(lang) }); return; }
  if (src.contentType !== 'text') {
    src.caption = msg.caption || '';
    if (msg.caption_entities) src.entities = msg.caption_entities;
  }
  const id = `src_${Date.now()}_${Math.floor(Math.random() * 900000 + 100000)}`;
  await setDB(`users/${chatId}/library/sources/${id}`, src);
  await setDB(`users/${chatId}/libDraftName`, null);
  await setDB(`users/${chatId}/state`, 'IDLE');
  toast(chatId, t('lib_saved', lang, { name }), 4000);
  await onCallback({ message: { chat: { id: chatId } }, data: 'library_menu', from: { id: chatId }, internal: true });
}

// ============ MESAJ GÖNDƏRMƏ (hesab başına ayrıca dövr) ============
// Bu funksiya YALNIZ qruplara mesaj göndərməni idarə edir. Avtocavaba toxunmur.
async function activateAccount(chatId, phone) {
  clearAbort(chatId, phone);
  await setDB(`users/${chatId}/accounts/${phone}/status`, 'ACTIVE');
  startAccountRunner(chatId, phone);
}
function startAccountRunner(chatId, phone) {
  const key = accTaskKey(chatId, phone);
  if (global.runningAccounts.has(key)) return;
  runAccountLoop(chatId, phone).catch(err => console.error('Runner xətası:', key, err.message));
}
function floodSeconds(err) {
  if (err && typeof err.seconds === 'number') return err.seconds;
  const m = String((err && (err.errorMessage || err.message)) || '').match(/(\d+)/);
  return m ? parseInt(m[1]) : 60;
}

function groupDisplayName(e, g) {
  const str = String(g);
  if (str.startsWith('chat:')) { const p = str.split(' - '); return p.length > 1 ? p.slice(1).join(' - ') : str; }
  const uname = str.replace(/^@/, '').toLowerCase();
  const d = (e && e.dialogsList || []).find(x => x.entity && x.entity.username && String(x.entity.username).toLowerCase() === uname);
  return (d && d.title) || str;
}

// Hər hesab üçün ayrıca dövr:
//  - qruplara SİYAHI SIRASI ilə, bir-bir göndərir
//  - hər mesajdan sonra seçilmiş intervalı gözləyir (interval başlanğıcdan hesablanır)
//  - hər mesajdan əvvəl qrup siyahısı, interval və mənbə bazadan təzədən oxunur (dəyişiklik dərhal təsir edir)
//  - hər göndərişdən sonra istifadəçiyə qrup adı ilə qısa bildiriş gedir və ~11 saniyə sonra silinir
async function runAccountLoop(chatId, phone) {
  const key = accTaskKey(chatId, phone);
  if (global.runningAccounts.has(key)) return;
  global.runningAccounts.add(key);
  const aborted = () => isAborted(chatId, phone);
  console.log(`Göndərmə başladı: ${key}`);
  try {
    // Hər dövr: TURBO = bütün qruplara 20-30 san ərzində, sonra 60-120 san istirahət;
    //           NORMAL = bütün qruplara 1 dəq ərzində, sonra 15 dəq fasilə. Tur limiti YOXDUR, dayandırılana qədər davam edir.
    outer: while (true) {
      if (aborted()) break;
      const user = await getDB(`users/${chatId}`);
      const acc = user && user.accounts && user.accounts[phone];
      if (!acc || acc.status !== 'ACTIVE' || !acc.telegramSession) break;
      const lang = user.lang || 'az';

      // Lisenziya yoxlaması
      const lic = user.activeLicense ? await getLicense(user.activeLicense) : null;
      if (!lic) { await setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED'); break; }
      if (isLicenseFrozen(lic)) { await frozenAndNotify(chatId, user); break; }
      if (!isLicenseCurrentlyValid(lic)) { await expireAndNotify(chatId, user); break; }

      const list = (Array.isArray(acc.targetGroups) ? acc.targetGroups : []).filter(Boolean);
      if (!list.length) {
        await setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED');
        notifyUser(chatId, t('run_no_groups', lang, { phone }));
        break;
      }
      const turbo = acc.sendMode === 'turbo';

      // Bağlantı + mənbə (3 növ: saved / library / custom)
      let e, sourceEntity = null;
      const srcCfg = acc.messageSource || { type: 'saved' };
      try {
        e = await getSharedClient(key, acc.telegramSession);
        e.chatId = chatId; e.phone = phone;
        await ensureDialogs(e);
        if (srcCfg.type === 'custom') sourceEntity = await resolveTarget(e, srcCfg.target);
        else if (srcCfg.type !== 'library') sourceEntity = 'me';
      } catch (err) {
        const kind = classifySendError(err);
        if (kind === 'logout') {
          await setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED');
          notifyUser(chatId, t('err_account_logout', lang, { phone, detail: err.errorMessage || err.message }));
          break;
        }
        console.error(`Qoşulma/mənbə xətası ${key}:`, err.message);
        if (shouldNotifyError(`conn_${key}`, 30 * 60 * 1000)) notifyUser(chatId, t('err_account_other', lang, { phone, detail: err.errorMessage || err.message }));
        await killClient(key).catch(() => {});
        if (!(await interruptibleSleep(60000, aborted))) break;
        continue;
      }

      // Mənbə dövrün əvvəlində bir dəfə oxunur (ən son mesaj) -> göndəriş sürətlidir
      let ids = null, libSource = null;
      try {
        if (srcCfg.type === 'library') {
          libSource = await getDB(`users/${chatId}/library/sources/${srcCfg.sourceId}`);
          if (!libSource) throw new Error('LIBRARY_SOURCE_MISSING');
        } else ids = await fetchSourceMessages(e.client, sourceEntity);
      } catch (err) {
        const kind = classifySendError(err);
        if (kind === 'logout') {
          await setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED');
          notifyUser(chatId, t('err_account_logout', lang, { phone, detail: err.errorMessage || err.message }));
          break;
        }
        console.log(`Mənbə xətası ${key}: ${err.message}`);
        ids = [];
      }
      if (srcCfg.type !== 'library' && !(ids && ids.length)) {
        tempNotice(chatId, `src_${phone}`, t('run_no_source', lang, { phone }));
        if (!(await interruptibleSleep(60000, aborted))) break;
        continue;
      }

      // ---- bir dövr: bütün qruplar pəncərə ərzində bərabər paylanır ----
      const windowMs = turbo ? 20000 + Math.floor(Math.random() * 10001) : 60000;
      const slotMs = windowMs / list.length;
      const cycleStart = Date.now();
      const okNames = [], failNames = [], stats = [];
      for (let i = 0; i < list.length; i++) {
        const g = list[i];
        const due = cycleStart + i * slotMs - Date.now();
        if (due > 0 && !(await interruptibleSleep(due, aborted))) break outer;
        if (aborted()) break outer;

        const gName = groupDisplayName(e, g);
        let ctype = srcCfg.type === 'library' ? (libSource.contentType || 'text') : 'forward', ok = false, failLabel = '';
        for (let tries = 0; tries < 4; tries++) {
          try {
            const target = await resolveTarget(e, g);
            const res = srcCfg.type === 'library'
              ? await sendLibrarySource(e.client, libSource, target)
              : await sendSourceAsOriginal(e.client, sourceEntity, ids, target, e.isPremium, acc.forwardMode || 'auto');
            ok = !!res;
            break;
          } catch (err) {
            const kind = classifySendError(err);
            const detail = err.errorMessage || err.message || '';
            console.log(`Göndərmə xətası ${key} → ${g} [${kind}]: ${detail}`);
            if (kind === 'logout') {
              await setDB(`users/${chatId}/accounts/${phone}/status`, 'STOPPED');
              notifyUser(chatId, t('err_account_logout', lang, { phone, detail }));
              break outer;
            }
            if (kind === 'flood' && tries < 3) { // səssiz gözləyib eyni qrupa yenidən cəhd
              const waitMs = Math.min(Math.max(floodSeconds(err), 5), 900) * 1000;
              if (!(await interruptibleSleep(waitMs, aborted))) break outer;
              continue;
            }
            failLabel = kind === 'restrict' ? `${gName} (${restrictKind(err)})` : gName;
            break;
          }
        }
        stats.push({ ctype, ok });
        if (ok) okNames.push(gName); else failNames.push(failLabel || gName);
      }
      trackBatch(chatId, phone, stats);

      // ---- dövr hesabatı + istirahət ----
      const restMs = turbo ? 60000 + Math.floor(Math.random() * 60001) : 15 * 60000;
      const sec = Math.round(restMs / 1000);
      const waitTxt = sec >= 120 ? t('unit_min', lang, { n: Math.round(sec / 60) }) : t('unit_sec', lang, { n: sec });
      const cut = (arr, n) => arr.slice(0, n).join(', ') + (arr.length > n ? ` … +${arr.length - n}` : '');
      let report = t('cycle_head', lang, { phone, mode: turbo ? t('mode_turbo', lang) : t('mode_normal', lang), ok: okNames.length, total: list.length });
      if (okNames.length) report += `\n${cut(okNames, 25)}`;
      if (failNames.length) report += `\n\n${t('cycle_failed', lang)} ${cut(failNames, 12)}`;
      report += `\n\n${t('cycle_next', lang, { wait: waitTxt })}`;
      tempNotice(chatId, `cyc_${phone}`, report.slice(0, 3800));
      if (!(await interruptibleSleep(restMs, aborted))) break;
    }
  } catch (err) {
    console.error(`Runner çökdü ${key}:`, err.message);
  } finally {
    global.runningAccounts.delete(key);
    console.log(`Göndərmə dayandı: ${key}`);
    releaseSharedClient(key).catch(() => {});
  }
}

// Nəzarət dövrü: restartdan sonra və ya dayanmış dövrləri bərpa edir, lisenziyası bitənləri dayandırır
setInterval(async () => {
  try {
    const users = await getUsersSnap(8000);
    if (!users) return;
    for (const chatId in users) {
      const user = users[chatId];
      if (!user || !user.accounts) continue;
      const lic = user.activeLicense ? await getLicense(user.activeLicense) : null;
      const valid = !!lic && isLicenseCurrentlyValid(lic);
      if (valid) { delete global.expiredNotified[chatId]; delete global.frozenNotified[chatId]; }
      else if (needsStop(user)) {
        if (isLicenseFrozen(lic)) await frozenAndNotify(chatId, user); else await expireAndNotify(chatId, user);
        continue;
      }
      if (!valid) continue;
      for (const phone in user.accounts) {
        const acc = user.accounts[phone];
        if (acc && acc.status === 'ACTIVE' && acc.telegramSession && !isAborted(chatId, phone) && !global.runningAccounts.has(accTaskKey(chatId, phone))) {
          startAccountRunner(chatId, phone);
        }
      }
    }
  } catch (e) { console.error('Tick xətası:', e.message); }
}, 10000);

// ============ ADMİN BİLDİRİŞİ (admin paneldən "Bildiriş") ============
let bcBusy = false;
setInterval(async () => {
  if (bcBusy) return;
  bcBusy = true;
  try {
    const all = await getDB('settings/broadcasts');
    if (!all || typeof all !== 'object') return;
    for (const id of Object.keys(all)) {
      const b = all[id];
      if (!b) continue;
      if (b.status === 'sending' && b.startedAt && Date.now() - b.startedAt > 20 * 60 * 1000) {
        await updateDB(`settings/broadcasts/${id}`, { status: 'done', error: 'Yarımçıq qaldı (bot yenidən başladı). "Yenidən göndər" basın.' });
        continue;
      }
      if (b.status === 'pending') await processBroadcast(id, b);
    }
  } catch (e) { console.error('Broadcast döngüsü:', e.message); }
  finally { bcBusy = false; }
}, 8000);

async function processBroadcast(id, b) {
  const path = `settings/broadcasts/${id}`;
  if (!b.text) { await updateDB(path, { status: 'done', error: 'Mətn boşdur' }); return; }
  await updateDB(path, { status: 'sending', startedAt: Date.now(), error: null, sent: 0, failed: 0, openedBy: null, opened: 0 });
  const users = (await getDB('users')) || {};
  const ids = Object.keys(users).filter(u => /^-?\d+$/.test(u));
  let sent = 0, failed = 0;
  for (const uid of ids) {
    const lang = (users[uid] && users[uid].lang) || 'az';
    const markup = { inline_keyboard: [[{ text: t('bc_read', lang), callback_data: `bc_open_${id}` }]] };
    let ok = false;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      try { await bot.sendMessage(uid, t('bc_new', lang), { reply_markup: markup }); ok = true; }
      catch (e) {
        const retry = e && e.response && e.response.body && e.response.body.parameters && e.response.body.parameters.retry_after;
        if (retry) await sleep((retry + 1) * 1000); else break;
      }
    }
    if (ok) sent++; else failed++;
    if ((sent + failed) % 25 === 0) await updateDB(path, { sent, failed });
    await sleep(45);
  }
  await updateDB(path, { status: 'done', sent, failed, finishedAt: Date.now() });
  console.log(`Bildiriş ${id}: göndərildi=${sent}, çatmadı=${failed}`);
}

// "📖 Oxu" düyməsi: bildiriş mesajı yerindəcə mətnə çevrilir və TTL sonra silinir
async function handleBroadcastOpen(query, lang) {
  const chatId = (query.message && query.message.chat && query.message.chat.id) || query.from.id;
  const msgId = query.message && query.message.message_id;
  const id = String(query.data || '').replace('bc_open_', '');
  const b = await getDB(`settings/broadcasts/${id}`);
  const del = (ms) => { if (msgId) setTimeout(() => bot.deleteMessage(chatId, msgId).catch(() => {}), ms); };
  if (!b || !b.text) {
    if (msgId) await bot.editMessageText(t('bc_expired', lang), { chat_id: chatId, message_id: msgId }).catch(() => {});
    del(5000);
    return;
  }
  const ttl = Math.min(Math.max(parseInt(b.ttlSeconds) || 15, 3), 3600);
  const body = `${String(b.text).slice(0, 3800)}\n\n${t('bc_note', lang, { sec: ttl })}`;
  let shown = false;
  if (msgId) {
    try { await bot.editMessageText(body, { chat_id: chatId, message_id: msgId, disable_web_page_preview: true, reply_markup: { inline_keyboard: [] } }); shown = true; }
    catch (e) { if (/not modified/i.test(tgErr(e))) shown = true; }
  }
  if (shown) del(ttl * 1000);
  else {
    try {
      const m = await bot.sendMessage(chatId, body, { disable_web_page_preview: true });
      setTimeout(() => bot.deleteMessage(chatId, m.message_id).catch(() => {}), ttl * 1000);
      if (msgId) bot.deleteMessage(chatId, msgId).catch(() => {});
    } catch (e) { console.error('Bildiriş açma xətası:', e.message); }
  }
  try {
    await setDB(`settings/broadcasts/${id}/openedBy/${chatId}`, Date.now());
    const ob = await getDB(`settings/broadcasts/${id}/openedBy`);
    await setDB(`settings/broadcasts/${id}/opened`, ob ? Object.keys(ob).length : 1);
  } catch (e) {}
}
