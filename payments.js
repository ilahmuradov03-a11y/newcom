// payments.js - Kripto ödəniş: tarif -> kripto -> çek yükləmə -> admin təsdiqi/rəddi -> lisenziya
const crypto = require('crypto');

const MAX_RECEIPT_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86400000;
const OPEN_STATUSES = ['pending', 'approving', 'rejecting'];

function createPayments(deps) {
  const { bot, fetch, agent, dbLink, redact, t, getLang, sendOrUpdate, backKb, cancelKb, onLicenseChanged } = deps;
  const busyUploads = new Set();
  let processing = false;
  let recovered = false;

  // ---- Ciddi DB sorğuları: xəta olanda throw edir (pul əməliyyatında səssiz xəta olmamalıdır) ----
  async function db(method, path, body) {
    const opts = { method, agent, timeout: 20000 };
    if (body !== undefined) {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(body);
    }
    let r;
    try { r = await fetch(dbLink(path), opts); }
    catch (e) { throw new Error(redact(e.message)); } // açar xəta mətninə düşməsin
    if (!r.ok) throw new Error(`DB ${method} ${path}: HTTP ${r.status}`);
    return r.json();
  }
  const get = (p) => db('GET', p);
  const put = (p, v) => db('PUT', p, v);
  const patch = (p, v) => db('PATCH', p, v);
  const del = (p) => db('DELETE', p);

  const h = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const newId = () => Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const validId = (id) => /^[a-z0-9]{1,24}$/i.test(String(id || ''));

  const priceOf = (plan, methodId) => String((plan && plan.prices && plan.prices[methodId]) || '').trim();
  const activeMethods = (all) => Object.entries(all || {}).filter(([, m]) => m && m.active !== false && m.address);
  const activePlans = (all, methods) => Object.entries(all || {})
    .filter(([, p]) => p && p.active !== false && methods.some(([mid]) => priceOf(p, mid)))
    .sort((a, b) => (a[1].days || 0) - (b[1].days || 0) || (a[1].maxAccounts || 0) - (b[1].maxAccounts || 0));

  const clearState = (chatId) => Promise.all([put(`users/${chatId}/state`, 'IDLE'), del(`users/${chatId}/payDraft`)]);

  async function hasOpenPayment(chatId) {
    const id = await get(`users/${chatId}/pendingPayment`);
    if (!id) return false;
    const status = await get(`payments/${id}/status`);
    return OPEN_STATUSES.includes(status);
  }

  // ============ DÜYMƏLƏR ============
  async function handleCallback(chatId, data, lang) {
    try {
      const [, action, a, b] = data.split(':');
      if (await hasOpenPayment(chatId)) {
        await sendOrUpdate(chatId, t('pay_already_pending', lang), { reply_markup: backKb(lang) });
        return;
      }
      const [methodsAll, plansAll] = await Promise.all([get('paymentMethods'), get('paymentPlans')]);
      const methods = activeMethods(methodsAll);
      const plans = activePlans(plansAll, methods);
      const unavailable = () => sendOrUpdate(chatId, t('pay_unavailable', lang), { reply_markup: backKb(lang) });

      if (action === 'start') {
        await clearState(chatId);
        if (!plans.length) return unavailable();
        const kb = plans.map(([id, p]) => [{ text: t('pay_plan_btn', lang, { name: p.name, days: p.days, acc: p.maxAccounts }), callback_data: `pay:plan:${id}` }]);
        await sendOrUpdate(chatId, t('pay_choose_plan', lang), { reply_markup: { inline_keyboard: kb } });
        return;
      }

      const found = plans.find(([id]) => id === a);
      if (!found) return unavailable();
      const [planId, plan] = found;

      if (action === 'plan') {
        const kb = methods.filter(([mid]) => priceOf(plan, mid)).map(([mid, m]) =>
          [{ text: `${m.name} — ${priceOf(plan, mid)} ${m.coin}`, callback_data: `pay:method:${planId}:${mid}` }]);
        kb.push([{ text: t('back_btn', lang), callback_data: 'pay:start' }]);
        await sendOrUpdate(chatId, t('pay_choose_method', lang), { reply_markup: { inline_keyboard: kb } });
        return;
      }

      if (action === 'method') {
        const fm = methods.find(([mid]) => mid === b);
        const amount = fm && priceOf(plan, b);
        if (!fm || !amount) return unavailable();
        const m = fm[1];
        // İstifadəçiyə göstərilən qiymət/ünvan yadda saxlanır (admin sonradan dəyişsə də çekdə bu qalır)
        await put(`users/${chatId}/payDraft`, {
          planName: plan.name, days: Number(plan.days), maxAccounts: Number(plan.maxAccounts),
          methodName: m.name, coin: m.coin, network: m.network || '', address: m.address, amount
        });
        await put(`users/${chatId}/state`, 'AWAITING_RECEIPT');
        const text = t('pay_details', lang, {
          method: h(m.name), amount: h(amount), coin: h(m.coin), network: h(m.network || '—'), address: h(m.address)
        }) + (m.note ? `\n\nℹ️ ${h(m.note)}` : '');
        await sendOrUpdate(chatId, text, { parse_mode: 'HTML', reply_markup: cancelKb(lang) });
      }
    } catch (e) {
      console.error('Ödəniş menyusu:', e.message);
      await sendOrUpdate(chatId, t('pay_error', lang), { reply_markup: backKb(lang) });
    }
  }

  // ============ ÇEK QƏBULU ============
  async function downloadReceipt(fileId) {
    const url = await bot.getFileLink(fileId);
    const res = await fetch(url, { timeout: 60000 });
    if (!res.ok) throw new Error(`Çek yüklənmədi: HTTP ${res.status}`);
    return res.buffer();
  }

  async function handleReceipt(chatId, msg, lang) {
    if (busyUploads.has(chatId)) return;
    busyUploads.add(chatId);
    const reply = (key, kb) => sendOrUpdate(chatId, t(key, lang), { reply_markup: kb });
    try {
      const draft = await get(`users/${chatId}/payDraft`);
      if (!draft) { await clearState(chatId); await reply('pay_error', backKb(lang)); return; }
      if (await hasOpenPayment(chatId)) { await clearState(chatId); await reply('pay_already_pending', backKb(lang)); return; }

      let fileId = null, uniqueId = null, mime = null, size = 0, txid = '';
      if (msg.photo && msg.photo.length) {
        const p = msg.photo[msg.photo.length - 1];
        fileId = p.file_id; uniqueId = p.file_unique_id; size = p.file_size || 0; mime = 'image/jpeg';
      } else if (msg.document && /^(image\/(jpeg|png|webp)|application\/pdf)$/.test(msg.document.mime_type || '')) {
        const d = msg.document;
        fileId = d.file_id; uniqueId = d.file_unique_id; size = d.file_size || 0; mime = d.mime_type;
      } else if (msg.text && /^[A-Za-z0-9_\-+\/=]{20,120}$/.test(msg.text.trim())) {
        txid = msg.text.trim();
      } else {
        await reply('pay_bad_receipt', cancelKb(lang)); return;
      }
      if (size > MAX_RECEIPT_BYTES) { await reply('pay_too_big', cancelKb(lang)); return; }

      const id = newId();
      if (fileId) {
        const buf = await downloadReceipt(fileId);
        if (buf.length > MAX_RECEIPT_BYTES) { await reply('pay_too_big', cancelKb(lang)); return; }
        await put(`paymentReceipts/${id}`, { mime, data: buf.toString('base64') });
      }
      const from = msg.from || {};
      await put(`payments/${id}`, {
        ...draft, userId: String(chatId),
        username: from.username || '', fullName: [from.first_name, from.last_name].filter(Boolean).join(' '),
        hasFile: !!fileId, fileUniqueId: uniqueId || '', txid,
        comment: String(msg.caption || '').slice(0, 300),
        status: 'pending', createdAt: Date.now()
      });
      await put(`users/${chatId}/pendingPayment`, id);
      await clearState(chatId);
      await reply('pay_received', backKb(lang));
      await notifyChannel(id, fileId, mime);
    } catch (e) {
      console.error('Çek qəbulu:', e.message);
      await reply('pay_error', cancelKb(lang));
    } finally { busyUploads.delete(chatId); }
  }

  // ============ ÇEKİ ADMİNİN KANALINA / QRUPUNA GÖNDƏR ============
  async function notifyChannel(id, fileId, mime) {
    try {
      const target = await get('paymentNotify/chatId');
      if (!target) return;
      const p = await get(`payments/${id}`);
      const text = [
        '🧾 Yeni ödəniş çeki', `💰 ${p.amount} ${p.coin} (${p.methodName})`,
        `📦 ${p.planName}: ${p.days} gün / ${p.maxAccounts} hesab`,
        `👤 ${p.fullName} ${p.username ? '@' + p.username : ''} (ID: ${p.userId})`,
        p.txid ? `TXID: ${p.txid}` : '', p.comment ? `💬 ${p.comment}` : '',
        'Təsdiq / rədd: admin panel → Ödəniş'
      ].filter(Boolean).join('\n').slice(0, 1000);
      if (!fileId) await bot.sendMessage(target, text);
      else if (mime === 'image/jpeg') await bot.sendPhoto(target, fileId, { caption: text });
      else await bot.sendDocument(target, fileId, { caption: text });
    } catch (e) {
      console.error('Çek kanala göndərilmədi:', e.message);
      await patch(`payments/${id}`, { notifyError: 'Kanala/qrupa göndərilmədi: ' + e.message }).catch(() => {});
    }
  }

  async function testNotify() {
    const cfg = await get('paymentNotify');
    if (!cfg || !cfg.test) return;
    let result = '✅ Sınaq mesajı göndərildi';
    try { await bot.sendMessage(cfg.chatId, '✅ EliteBot: ödəniş çekləri bura göndəriləcək.'); }
    catch (e) { result = '❌ Göndərilmədi: ' + e.message; }
    await patch('paymentNotify', { test: null, result });
  }

  // ============ TƏSDİQ / RƏDD ============
  function expiryMs(lic) {
    const x = lic && (lic.expireTimestamp || lic.expiresAt || lic.expireDate);
    if (!x) return null;
    const ms = typeof x === 'number' ? x : /^\d+$/.test(x) ? Number(x) : new Date(x).getTime();
    return isNaN(ms) ? null : ms;
  }

  // Təkrar çağırılsa da müddəti İKİ DƏFƏ əlavə etmir (history/pay_<id> nişanı)
  async function applyLicense(id, pay) {
    const uid = pay.userId;
    const days = Number(pay.days), maxAccounts = Number(pay.maxAccounts);
    if (!(days > 0) || !(maxAccounts > 0)) throw new Error('Tarif məlumatı yanlışdır (gün / hesab limiti)');

    let code = pay.licenseCode;
    let lic = null;
    if (!code) {
      const current = await get(`users/${uid}/activeLicense`);
      const curLic = current ? await get(`licenses/${current}`) : null;
      // Bloklanmış və ya başqasına aid lisenziya uzadılmır - yenisi yaradılır
      if (curLic && curLic.active !== false && (!curLic.usedBy || String(curLic.usedBy) === uid)) code = current;
      else code = 'ELITE-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      await patch(`payments/${id}`, { licenseCode: code });
    }
    lic = await get(`licenses/${code}`);

    const marker = `pay_${id}`;
    if (!(lic && lic.history && lic.history[marker])) {
      const now = Date.now();
      const old = expiryMs(lic);
      let expire;
      if (!lic) expire = now + days * DAY_MS;
      else if (old) expire = Math.max(old, now) + days * DAY_MS;
      else if (lic.durationDays) expire = now + (Number(lic.durationDays) + days) * DAY_MS; // hələ başlamamış
      else expire = null; // müddətsiz lisenziya müddətsiz qalır

      const update = {
        code, usedBy: uid, active: true, maxAccounts, durationDays: days,
        notified: null,
        [`history/${marker}`]: {
          type: 'payment', days, at: new Date(now).toLocaleString('az-AZ'), admin: 'Admin',
          amount: `${pay.amount} ${pay.coin}`, paymentId: id
        }
      };
      if (expire) update.expireTimestamp = expire;
      if (!lic) {
        update.bonusAccounts = 0;
        update.frozen = false;
        update.dateCreated = new Date(now).toLocaleString('az-AZ');
        update.activatedAt = now;
        const accounts = await get(`users/${uid}/accounts`);
        for (const phone of Object.keys(accounts || {})) update[`registeredPhones/${phone}`] = now;
      }
      await patch(`licenses/${code}`, update);
      lic = await get(`licenses/${code}`);
    }
    await put(`users/${uid}/activeLicense`, code);
    await onLicenseChanged(uid, code);
    return { code, expire: expiryMs(lic) };
  }

  async function processOne(id) {
    const pay = await get(`payments/${id}`);
    if (!pay || !['approving', 'rejecting'].includes(pay.status)) { await del(`paymentQueue/${id}`); return; }
    const lang = await getLang(pay.userId);
    let message;
    if (pay.status === 'approving') {
      const r = await applyLicense(id, pay);
      await patch(`payments/${id}`, { status: 'approved', licenseCode: r.code, processedAt: Date.now(), error: null });
      const until = r.expire ? new Date(r.expire).toLocaleDateString('az-AZ') : '∞';
      message = t('pay_approved', lang, { code: r.code, date: until });
    } else {
      await patch(`payments/${id}`, { status: 'rejected', processedAt: Date.now(), error: null });
      message = t('pay_rejected', lang, { reason: pay.rejectReason || '—' });
    }
    await del(`users/${pay.userId}/pendingPayment`);
    await del(`paymentQueue/${id}`);
    try {
      await bot.sendMessage(pay.userId, message, {
        reply_markup: { inline_keyboard: [[{ text: t('back_main', lang), callback_data: 'back_to_main' }]] }
      });
    } catch (e) { await patch(`payments/${id}`, { error: 'İstifadəçiyə mesaj çatmadı: ' + e.message }); }
  }

  async function processQueue() {
    if (processing) return;
    processing = true;
    try {
      if (!recovered) { // restart / yarımçıq qalan qərarlar
        const all = await get('payments');
        for (const [id, p] of Object.entries(all || {})) {
          if (p && ['approving', 'rejecting'].includes(p.status)) await put(`paymentQueue/${id}`, true);
        }
        recovered = true;
      }
      await testNotify();
      const queue = await get('paymentQueue');
      for (const id of Object.keys(queue || {})) {
        if (!validId(id)) continue;
        try { await processOne(id); }
        catch (e) {
          console.error(`Ödəniş ${id}:`, e.message); // növbəti dövrdə yenidən cəhd olunur
          await patch(`payments/${id}`, { error: e.message }).catch(() => {});
        }
      }
    } catch (e) { console.error('Ödəniş növbəsi:', e.message); }
    finally { processing = false; }
  }

  return { handleCallback, handleReceipt, processQueue, start: () => setInterval(processQueue, 5000) };
}

module.exports = { createPayments };
