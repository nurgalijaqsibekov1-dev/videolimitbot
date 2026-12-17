'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MongoClient } = require('mongodb');

/**
 * Telegram Video Limit & Tanlov Boti (Node.js v24.21.0 + MongoDB + Web Admin Panel)
 *
 * Imkoniyatlari:
 * - MongoDB bilan to'liq integratsiya (Render.com qayta ishga tushganda ham ma'lumotlar saqlanadi)
 * - Har bir ishtirokchi uchun 1 ta video limiti va faqat 1 marta qayta yuklash imkoniyati
 * - Majburiy obuna tekshiruvi va admin paneldan kanal qo'shish/o'chirish
 * - Reytinglar: Top-16 ishtirokchilar va adminlarga, Top-32/Top-8/Top-4/Top-2/Top-1 faqat adminlarga
 * - Adminlar uchun kim qanday video qo'yganini ko'rish (Telegram + Veb panelda video pleer)
 * - Baholash tizimi: admin/hakam ball va sabab yozadi, ishtirokchi kim va nega baholaganini ko'radi
 * - Parol bilan himoyalangan Veb Admin Panel (/admin) + CSV eksport
 */

// -------------------- .ENV YUKLOVCHI --------------------
function loadEnvFile(envPath) {
  try {
    if (!fs.existsSync(envPath)) return;
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !Object.hasOwn(process.env, key)) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.error('.env faylini o\'qishda xatolik:', err.message);
  }
}

loadEnvFile(path.join(__dirname, '.env'));

function parseAdminIds(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
}

// ==================== SOZLAMALAR ====================
const CONFIG = {
  BOT_TOKEN: process.env.BOT_TOKEN || '',
  MONGODB_URI: process.env.MONGODB_URI || '',
  MONGODB_DB_NAME: process.env.MONGODB_DB_NAME || 'video_limit_bot',

  CHANNELS: [
    {
      id: process.env.CHANNEL_ID || '@KANAL_USERNAME',
      url: process.env.CHANNEL_URL || 'https://t.me/KANAL_USERNAME',
      title: process.env.CHANNEL_TITLE || 'Asosiy kanal'
    }
  ],

  GROUP_ID: process.env.GROUP_ID || '',
  ADMIN_IDS: parseAdminIds(process.env.ADMIN_IDS),
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || 'admin12345',
  PUBLIC_URL: process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '',

  DEFAULT_MAX_DURATION_SEC: Number.parseInt(process.env.MAX_VIDEO_DURATION_SEC || '120', 10),
  DEFAULT_MAX_SIZE_MB: Number.parseInt(process.env.MAX_VIDEO_SIZE_MB || '50', 10),
  REQUIRE_ADMIN_APPROVAL: process.env.REQUIRE_ADMIN_APPROVAL === 'true',
  ENABLE_VOTING: process.env.ENABLE_VOTING !== 'false',
  DELETE_DIRECT_GROUP_VIDEOS: process.env.DELETE_DIRECT_GROUP_VIDEOS !== 'false',

  MAX_REUPLOADS: 1,
  RATE_LIMIT_MS: 1200,
  PORT: Number.parseInt(process.env.PORT || '3000', 10)
};

const SESSION_SECRET = crypto
  .createHash('sha256')
  .update((CONFIG.BOT_TOKEN || 'fallback') + ':' + CONFIG.ADMIN_PASSWORD)
  .digest();

let botUsername = '';
let mongoClient = null;
let collections = null;

const processingUsers = new Set();
const processingVotes = new Set();
const userLastAction = new Map();
const adminInputState = new Map(); // userId -> string | { mode: 'await_eval', number: number }
const reuploadState = new Map();   // userId -> timestamp

// -------------------- MONGODB ULANISHI --------------------
async function initMongo() {
  if (!CONFIG.MONGODB_URI) {
    throw new Error('MONGODB_URI kiritilmagan! .env yoki Render Environment Variables ni tekshiring.');
  }
  mongoClient = new MongoClient(CONFIG.MONGODB_URI);
  await mongoClient.connect();
  const db = mongoClient.db(CONFIG.MONGODB_DB_NAME);

  collections = {
    settings: db.collection('settings'),
    participants: db.collection('participants'),
    pending: db.collection('pending'),
    votes: db.collection('votes'),
    evaluations: db.collection('evaluations'),
    users: db.collection('users')
  };

  // Hech qanday ma'lumot avtomatik o'chirilmaydi (xavfsizlik uchun)

  const indexTasks = [
    [collections.participants, { userId: 1 }, { unique: true }],
    [collections.participants, { number: 1 }, { unique: true }],
    [collections.pending, { userId: 1 }, { unique: true }],
    [collections.votes, { voterId: 1 }, { unique: true }],
    [collections.votes, { participantNumber: 1 }, {}],
    [collections.evaluations, { participantNumber: 1, evaluatorId: 1 }, { unique: true }],
    [collections.users, { userId: 1 }, { unique: true }]
  ];
  for (const [col, keys, opts] of indexTasks) {
    try {
      await col.createIndex(keys, opts);
    } catch (idxErr) {
      console.warn(`⚠️ Indeks yaratishda ogohlantirish (${col.collectionName}):`, idxErr.message);
    }
  }

  const initialChannels = (CONFIG.CHANNELS || []).filter(
    (c) => c.id && c.id !== '@KANAL_USERNAME'
  );

  await collections.settings.updateOne(
    { _id: 'global' },
    {
      $setOnInsert: {
        isOpen: true,
        maintenanceMode: false,
        counter: 0,
        maxDurationSec: CONFIG.DEFAULT_MAX_DURATION_SEC,
        maxSizeMb: CONFIG.DEFAULT_MAX_SIZE_MB,
        channels: initialChannels
      }
    },
    { upsert: true }
  );

  console.log('✅ MongoDB ga muvaffaqiyatli ulandi');
}

async function getSettings() {
  const doc = await collections.settings.findOne({ _id: 'global' });
  return {
    isOpen: doc?.isOpen ?? true,
    maintenanceMode: Boolean(doc?.maintenanceMode),
    counter: doc?.counter ?? 0,
    maxDurationSec: doc?.maxDurationSec ?? CONFIG.DEFAULT_MAX_DURATION_SEC,
    maxSizeMb: doc?.maxSizeMb ?? CONFIG.DEFAULT_MAX_SIZE_MB,
    channels: Array.isArray(doc?.channels) ? doc.channels : []
  };
}

// -------------------- TELEGRAM API (NODE 24 NATIVE FETCH) --------------------
async function tgApi(method, payload, timeoutMs = 15000) {
  const res = await fetch(`https://api.telegram.org/bot${CONFIG.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const json = await res.json();
  if (!json.ok) {
    const err = new Error(json.description || 'Telegram API xatoligi');
    err.errorCode = json.error_code;
    throw err;
  }
  return json.result;
}

// -------------------- YORDAMCHI FUNKSIYALAR --------------------
function isAdmin(userId) {
  return Number.isInteger(userId) && CONFIG.ADMIN_IDS.includes(userId);
}

function isRateLimited(userId) {
  const now = Date.now();
  const last = userLastAction.get(userId) ?? 0;
  if (now - last < CONFIG.RATE_LIMIT_MS) return true;
  userLastAction.set(userId, now);
  if (userLastAction.size > 5000) {
    for (const [k, ts] of userLastAction.entries()) {
      if (now - ts > 60000) userLastAction.delete(k);
    }
  }
  return false;
}

function formatUserName(user) {
  if (!user) return 'Ishtirokchi';
  const combined = `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim();
  return (combined || 'Ishtirokchi').slice(0, 64);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function getMissingChannels(userId) {
  const settings = await getSettings();
  const channels = settings.channels || [];
  if (channels.length === 0) return [];

  const missing = [];
  const allowed = new Set(['creator', 'administrator', 'member', 'restricted']);
  for (const ch of channels) {
    try {
      const member = await tgApi('getChatMember', { chat_id: ch.id, user_id: userId });
      if (!allowed.has(member.status)) missing.push(ch);
    } catch (err) {
      console.error(`Obuna tekshirishda xatolik (${ch.id}):`, err.message);
      missing.push(ch);
    }
  }
  return missing;
}

function getMainReplyKeyboard(userId) {
  const keyboard = [
    [{ text: '🎬 Video yuborish' }, { text: '🔄 Videoni qayta yuklash' }],
    [{ text: '📊 Mening natijam' }, { text: '🏆 Reyting' }],
    [{ text: 'ℹ️ Qoidalar' }]
  ];
  if (isAdmin(userId)) {
    keyboard.push([{ text: '⚙️ Admin panel' }]);
  }
  return {
    keyboard,
    resize_keyboard: true,
    is_persistent: true
  };
}

function getSubscribeKeyboard(missingChannels) {
  const list = missingChannels?.length ? missingChannels : CONFIG.CHANNELS;
  const rows = list.map((ch) => [{ text: `📢 ${ch.title || 'Kanalga obuna bo\'lish'}`, url: ch.url }]);
  rows.push([{ text: '✅ Obunani tekshirish', callback_data: 'check_sub' }]);
  return { inline_keyboard: rows };
}

function getVoteKeyboard(participantNumber, voteCount) {
  if (!CONFIG.ENABLE_VOTING) return undefined;
  return {
    inline_keyboard: [
      [{ text: `❤️ Ovoz berish (${voteCount})`, callback_data: `vote:${participantNumber}` }]
    ]
  };
}

function isSafeChannelUrl(url) {
  return typeof url === 'string' && /^(https:\/\/t\.me\/|http:\/\/t\.me\/|tg:\/\/)/i.test(url.trim());
}

function parseChannelInput(raw) {
  const parts = String(raw ?? '').split('|').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  let id = parts[0];
  let title = parts[1] || '';
  let url = parts[2] || '';

  if (id.startsWith('https://t.me/') || id.startsWith('http://t.me/')) {
    const slug = id.replace(/^https?:\/\/t\.me\//i, '').split('/')[0];
    if (slug && !slug.startsWith('+')) {
      url = url || id;
      id = '@' + slug;
    }
  }

  if (!/^(@[A-Za-z0-9_]{4,}|-100\d{5,20})$/.test(id)) {
    return null;
  }

  if (!url && id.startsWith('@')) {
    url = `https://t.me/${id.slice(1)}`;
  }
  if (!isSafeChannelUrl(url)) {
    return null;
  }
  if (!title) {
    title = id;
  }
  return { id, title: title.slice(0, 64), url: url.trim() };
}

function buildAdminTopKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🏆 Top-32', callback_data: 'adm:top_n:32' },
        { text: '🏆 Top-16', callback_data: 'adm:top_n:16' }
      ],
      [
        { text: '🥇 Top-8', callback_data: 'adm:top_n:8' },
        { text: '🥈 Top-4', callback_data: 'adm:top_n:4' }
      ],
      [
        { text: '🥉 Top-2', callback_data: 'adm:top_n:2' },
        { text: '👑 Top-1', callback_data: 'adm:top_n:1' }
      ]
    ]
  };
}

function buildAdminInlineKeyboard(settings) {
  const toggleBtn = settings.isOpen
    ? { text: '🔴 Qabulni yopish', callback_data: 'adm:close' }
    : { text: '🟢 Qabulni ochish', callback_data: 'adm:open' };

  const rows = [
    [
      { text: '📊 Statistika', callback_data: 'adm:stats' },
      { text: '🏆 Reytinglar (Top 32..1)', callback_data: 'adm:top_menu' }
    ],
    [
      { text: '🎬 Videolarni ko\'rish', callback_data: 'adm:videos:0' },
      { text: '⏳ Kutayotganlar', callback_data: 'adm:pending' }
    ],
    [
      { text: `📏 MB limiti (${settings.maxSizeMb} MB)`, callback_data: 'adm:set_mb' },
      { text: `⏱ Soniya limiti (${settings.maxDurationSec} s)`, callback_data: 'adm:set_sec' }
    ],
    [
      { text: `📢 Kanallar (${(settings.channels || []).length} ta)`, callback_data: 'adm:channels' },
      { text: '📣 Xabar tarqatish', callback_data: 'adm:broadcast' }
    ],
    [
      { text: '💾 Backup olish', callback_data: 'adm:backup' },
      toggleBtn
    ],
    [
      settings.maintenanceMode
        ? { text: '✅ Texnik ishlarni o\'chirish', callback_data: 'adm:maint_off' }
        : { text: '🛠 Texnik ishlarni yoqish', callback_data: 'adm:maint_on' }
    ]
  ];

  if (CONFIG.PUBLIC_URL) {
    const cleanUrl = CONFIG.PUBLIC_URL.replace(/\/+$/, '');
    rows.push([{ text: '🌐 Veb Admin Panelni ochish', url: `${cleanUrl}/admin` }]);
  }
  return { inline_keyboard: rows };
}

async function getAllBroadcastUserIds() {
  const [uDocs, pDocs, pendDocs] = await Promise.all([
    collections.users.find({}, { projection: { userId: 1 } }).toArray(),
    collections.participants.find({}, { projection: { userId: 1 } }).toArray(),
    collections.pending.find({}, { projection: { userId: 1 } }).toArray()
  ]);
  const ids = new Set();
  for (const d of [...uDocs, ...pDocs, ...pendDocs]) {
    if (Number.isInteger(d.userId) && d.userId > 0) ids.add(d.userId);
  }
  return Array.from(ids);
}

async function runBroadcastCopy(fromChatId, messageId, adminChatId) {
  const userIds = await getAllBroadcastUserIds();
  let ok = 0;
  let fail = 0;
  await tgApi('sendMessage', {
    chat_id: adminChatId,
    text: `📢 Broadcast boshlandi: <b>${userIds.length} ta</b> foydalanuvchiga yuborilmoqda...`,
    parse_mode: 'HTML'
  }).catch(() => {});

  for (const uid of userIds) {
    try {
      await tgApi('copyMessage', {
        chat_id: uid,
        from_chat_id: fromChatId,
        message_id: messageId
      });
      ok += 1;
    } catch {
      fail += 1;
    }
    await new Promise((r) => setTimeout(r, 45));
  }

  await tgApi('sendMessage', {
    chat_id: adminChatId,
    text: `✅ <b>Broadcast yakunlandi!</b>\n\n📨 Yetkazildi: <b>${ok} ta</b>\n❌ Yetib bormadi (bloklagan/topilmadi): <b>${fail} ta</b>`,
    parse_mode: 'HTML'
  }).catch(() => {});
  return { ok, fail, total: userIds.length };
}

async function runBroadcastText(text, adminChatId = null) {
  const userIds = await getAllBroadcastUserIds();
  let ok = 0;
  let fail = 0;
  for (const uid of userIds) {
    try {
      await tgApi('sendMessage', {
        chat_id: uid,
        text,
        parse_mode: 'HTML'
      });
      ok += 1;
    } catch {
      fail += 1;
    }
    await new Promise((r) => setTimeout(r, 45));
  }
  if (adminChatId) {
    await tgApi('sendMessage', {
      chat_id: adminChatId,
      text: `✅ <b>Veb Broadcast yakunlandi!</b>\n📨 Yetkazildi: <b>${ok} ta</b>\n❌ Xato: <b>${fail} ta</b>`,
      parse_mode: 'HTML'
    }).catch(() => {});
  }
  return { ok, fail, total: userIds.length };
}

async function createDatabaseBackupPayload() {
  const [settings, participants, pending, votes, evaluations, users] = await Promise.all([
    collections.settings.find({}).toArray(),
    collections.participants.find({}).sort({ number: 1 }).toArray(),
    collections.pending.find({}).toArray(),
    collections.votes.find({}).toArray(),
    collections.evaluations.find({}).toArray(),
    collections.users.find({}).toArray()
  ]);

  const restoredTotal = participants.reduce((acc, p) => acc + Number(p.restoredVotes || 0), 0);
  const totalVotes = votes.length + restoredTotal;
  const now = new Date();
  const tashkentTime = new Intl.DateTimeFormat('uz-UZ', {
    timeZone: 'Asia/Tashkent',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(now);

  const backupObj = {
    createdAt: now.toISOString(),
    tashkentTime,
    dbName: CONFIG.MONGODB_DB_NAME,
    counts: {
      participants: participants.length,
      votesLive: votes.length,
      votesRestored: restoredTotal,
      votesTotal: totalVotes,
      evaluations: evaluations.length,
      pending: pending.length,
      users: users.length
    },
    data: { settings, participants, pending, votes, evaluations, users }
  };

  return { backupObj, tashkentTime, jsonString: JSON.stringify(backupObj, null, 2) };
}

async function sendBackupToAdmin(chatId, label = 'Avtomatik backup') {
  const { backupObj, tashkentTime, jsonString } = await createDatabaseBackupPayload();
  const dateStamp = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tashkent',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
  const hourStamp = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Tashkent',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date()).replace(':', '-');

  const fileName = `backup_${dateStamp}_${hourStamp}.json`;
  const caption =
    `💾 <b>${escapeHtml(label)}</b>\n` +
    `🕒 Vaqt (Toshkent): <b>${escapeHtml(tashkentTime)}</b>\n\n` +
    `👥 Qatnashchilar: <b>${backupObj.counts.participants} ta</b>\n` +
    `❤️ Jami ovozlar: <b>${backupObj.counts.votesTotal} ta</b> (live: ${backupObj.counts.votesLive}, tiklangan: ${backupObj.counts.votesRestored})\n` +
    `📝 Baholashlar: <b>${backupObj.counts.evaluations} ta</b>\n` +
    `⏳ Kutayotganlar: <b>${backupObj.counts.pending} ta</b>\n` +
    `👤 Foydalanuvchilar: <b>${backupObj.counts.users} ta</b>`;

  const formData = new FormData();
  formData.append('chat_id', String(chatId));
  formData.append('caption', caption);
  formData.append('parse_mode', 'HTML');
  formData.append('document', new Blob([jsonString], { type: 'application/json' }), fileName);

  const res = await fetch(`https://api.telegram.org/bot${CONFIG.BOT_TOKEN}/sendDocument`, {
    method: 'POST',
    body: formData,
    signal: AbortSignal.timeout(30000)
  });
  const json = await res.json();
  if (!json.ok) {
    throw new Error(json.description || 'Backup yuborishda xatolik');
  }
  return backupObj.counts;
}

async function sendBackupToAllAdmins(label = 'Avtomatik backup') {
  for (const admId of CONFIG.ADMIN_IDS) {
    await sendBackupToAdmin(admId, label).catch((err) => {
      console.error(`Admin (${admId}) ga backup yuborishda xatolik:`, err.message);
    });
  }
}

let lastMemBackupSlot = '';
function startBackupScheduler() {
  setInterval(async () => {
    try {
      const now = new Date();
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Tashkent',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(now);

      const getPart = (t) => parts.find((p) => p.type === t)?.value || '';
      const hour = getPart('hour');
      const minute = getPart('minute');
      const dateStr = `${getPart('year')}-${getPart('month')}-${getPart('day')}`;

      if ((hour === '07' || hour === '19') && minute === '00') {
        const slot = `${dateStr}_${hour}`;
        if (lastMemBackupSlot === slot) return;

        const settingsDoc = await collections.settings.findOne({ _id: 'global' });
        if (settingsDoc?.lastBackupSlot === slot) {
          lastMemBackupSlot = slot;
          return;
        }

        lastMemBackupSlot = slot;
        await collections.settings.updateOne(
          { _id: 'global' },
          { $set: { lastBackupSlot: slot } }
        );

        const label = hour === '07'
          ? 'Kunlik baza backup (Ertalab 07:00)'
          : 'Kunlik baza backup (Kechqurun 19:00)';
        console.log(`💾 ${label} yuborilmoqda...`);
        await sendBackupToAllAdmins(label);
      }
    } catch (err) {
      console.error('Backup scheduler xatoligi:', err.message);
    }
  }, 30000);
}

async function notifyParticipantsOnMaintenance(adminChatId = null) {
  const ranked = await getTopParticipants(10000);
  const total = ranked.length;
  let ok = 0;
  let fail = 0;

  for (let i = 0; i < ranked.length; i++) {
    const p = ranked[i];
    const rank = i + 1;
    let msg =
      `🛠 <b>Texnik ishlar rejimi yoqildi</b>\n\n` +
      `Bot kodlari yangilanayotgani sababli qabul va ovoz berish vaqtincha to'xtatildi.\n\n` +
      `📊 <b>Sizning joriy natijangiz:</b>\n` +
      `• Tartib raqamingiz: <b>№${p.number}</b>\n` +
      `• Hozirgi o'rningiz: <b>#${rank} / ${total}</b>\n` +
      `• Ovozlar soni: <b>❤️ ${p.votes} ta</b>\n`;

    if (p.evaluations && p.evaluations.length > 0) {
      msg += `\n📝 <b>Sizning baholaringiz:</b>\n`;
      p.evaluations.forEach((ev, idx) => {
        msg += `${idx + 1}. <b>${escapeHtml(ev.evaluatorName)}</b> — ⭐ <b>${escapeHtml(ev.score)}</b>\n   <i>${escapeHtml(ev.reason.slice(0, 200))}</i>\n`;
      });
    } else {
      msg += `\n📝 <i>Hozircha baholanmagan.</i>\n`;
    }

    msg += `\n⏳ Tez orada bot yana ishga tushadi.`;

    try {
      await tgApi('sendMessage', {
        chat_id: p.userId,
        text: msg,
        parse_mode: 'HTML'
      });
      ok += 1;
    } catch {
      fail += 1;
    }
    await new Promise((r) => setTimeout(r, 45));
  }

  if (adminChatId) {
    await tgApi('sendMessage', {
      chat_id: adminChatId,
      text: `🛠 <b>Texnik ishlar xabarnomasi yakunlandi!</b>\n📨 Yetkazildi: <b>${ok} ta</b>\n❌ Yetib bormadi: <b>${fail} ta</b>`,
      parse_mode: 'HTML'
    }).catch(() => {});
  }
}

async function enableMaintenanceMode(triggerAdminChatId = null) {
  await collections.settings.updateOne({ _id: 'global' }, { $set: { maintenanceMode: true } });
  await sendBackupToAllAdmins('Texnik ishlar rejimi yoqildi — Backup');
  const reportChatId = triggerAdminChatId || (CONFIG.ADMIN_IDS.length > 0 ? CONFIG.ADMIN_IDS[0] : null);
  notifyParticipantsOnMaintenance(reportChatId).catch((e) => {
    console.error('Texnik ishlar xabarnomasi xatoligi:', e.message);
  });
}

async function sendAdminPanel(chatId) {
  const settings = await getSettings();
  const total = await collections.participants.countDocuments();
  const pendingCount = await collections.pending.countDocuments();
  const evalCount = await collections.evaluations.countDocuments();

  const text =
    `⚙️ <b>Admin boshqaruv paneli</b>\n\n` +
    `📌 Qabul holati: <b>${settings.isOpen ? '🟢 Ochiq' : '🔴 Yopiq'}</b>\n` +
    `🛠 Texnik ishlar: <b>${settings.maintenanceMode ? '🟡 Yoqilgan' : '⚪️ O\'chirilgan'}</b>\n` +
    `👥 Qatnashchilar: <b>${total} ta</b>\n` +
    `⏳ Tasdiq kutayotganlar: <b>${pendingCount} ta</b>\n` +
    `📝 Baholashlar soni: <b>${evalCount} ta</b>\n` +
    `📏 Maksimal hajm: <b>${settings.maxSizeMb} MB</b>\n` +
    `⏱ Maksimal davomiylik: <b>${settings.maxDurationSec} soniya</b>\n` +
    `📢 Majburiy kanallar: <b>${(settings.channels || []).length} ta</b>`;

  await tgApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: buildAdminInlineKeyboard(settings)
  });
}

async function publishVideoToGroup(entry) {
  const updated = await collections.settings.findOneAndUpdate(
    { _id: 'global' },
    { $inc: { counter: 1 } },
    { returnDocument: 'after' }
  );
  const nextNumber = updated.counter;

  const unamePart = entry.username ? ` (@${escapeHtml(entry.username)})` : '';
  let caption = `🎬 <b>Ishtirokchi №${nextNumber}</b>\n👤 ${escapeHtml(entry.name)}${unamePart}`;
  if (entry.caption?.trim()) {
    caption += `\n\n💬 ${escapeHtml(entry.caption.trim().slice(0, 500))}`;
  }

  const payload = {
    chat_id: CONFIG.GROUP_ID,
    video: entry.fileId,
    caption,
    parse_mode: 'HTML'
  };
  const kb = getVoteKeyboard(nextNumber, 0);
  if (kb) payload.reply_markup = kb;

  const sentMsg = await tgApi('sendVideo', payload);

  await collections.participants.insertOne({
    number: nextNumber,
    userId: entry.userId,
    name: entry.name,
    username: entry.username || null,
    fileId: entry.fileId,
    caption: entry.caption || '',
    groupMessageId: sentMsg.message_id,
    reuploadCount: 0,
    submittedAt: new Date()
  });

  return nextNumber;
}

async function replaceParticipantVideoInGroup(existing, entry) {
  if (existing.groupMessageId && CONFIG.GROUP_ID) {
    await tgApi('deleteMessage', {
      chat_id: CONFIG.GROUP_ID,
      message_id: existing.groupMessageId
    }).catch((err) => console.error('Eski videoni o\'chirishda xatolik:', err.message));
  }

  const voteCount = await getParticipantTotalVotes(existing.number, existing);
  const unamePart = entry.username ? ` (@${escapeHtml(entry.username)})` : '';
  let caption = `🎬 <b>Ishtirokchi №${existing.number}</b> (🔄 yangilangan)\n👤 ${escapeHtml(entry.name)}${unamePart}`;
  if (entry.caption?.trim()) {
    caption += `\n\n💬 ${escapeHtml(entry.caption.trim().slice(0, 500))}`;
  }

  const payload = {
    chat_id: CONFIG.GROUP_ID,
    video: entry.fileId,
    caption,
    parse_mode: 'HTML'
  };
  const kb = getVoteKeyboard(existing.number, voteCount);
  if (kb) payload.reply_markup = kb;

  const sentMsg = await tgApi('sendVideo', payload);

  await collections.participants.updateOne(
    { userId: existing.userId },
    {
      $set: {
        name: entry.name,
        username: entry.username || null,
        fileId: entry.fileId,
        caption: entry.caption || '',
        groupMessageId: sentMsg.message_id,
        reuploadUpdatedAt: new Date()
      },
      $inc: { reuploadCount: 1 }
    }
  );

  return existing.number;
}

async function getParticipantTotalVotes(participantNumber, participantDoc = null) {
  const p = participantDoc || await collections.participants.findOne({ number: participantNumber });
  const base = Number(p?.restoredVotes || 0);
  const live = await collections.votes.countDocuments({ participantNumber });
  return base + live;
}

async function getTopParticipants(limit = 16) {
  const participants = await collections.participants.find({}).toArray();
  if (participants.length === 0) return [];

  const [voteAgg, evals] = await Promise.all([
    collections.votes.aggregate([
      { $group: { _id: '$participantNumber', count: { $sum: 1 } } }
    ]).toArray(),
    collections.evaluations.find({}).sort({ evaluatedAt: -1 }).toArray()
  ]);

  const voteMap = new Map(voteAgg.map((v) => [v._id, v.count]));
  const evalMap = new Map();
  for (const ev of evals) {
    if (!evalMap.has(ev.participantNumber)) evalMap.set(ev.participantNumber, []);
    evalMap.get(ev.participantNumber).push(ev);
  }

  return participants
    .map((p) => ({
      number: p.number,
      name: p.name,
      username: p.username,
      userId: p.userId,
      fileId: p.fileId,
      caption: p.caption || '',
      reuploadCount: p.reuploadCount ?? 0,
      submittedAt: p.submittedAt,
      restoredVotes: Number(p.restoredVotes || 0),
      votes: Number(p.restoredVotes || 0) + (voteMap.get(p.number) ?? 0),
      evaluations: evalMap.get(p.number) || []
    }))
    .sort((a, b) => b.votes - a.votes || a.number - b.number)
    .slice(0, limit);
}

function formatTopMessage(list, limit) {
  if (list.length === 0) return 'Hali ishtirokchilar yo\'q.';
  const titleMap = {
    32: '🏆 <b>Top-32 ishtirokchi</b>',
    16: '🏆 <b>Top-16 ishtirokchi</b>',
    8: '🥇 <b>Top-8 ishtirokchi</b>',
    4: '🥈 <b>Top-4 ishtirokchi</b>',
    2: '🥉 <b>Top-2 finalchi</b>',
    1: '👑 <b>Top-1 (G\'olib)</b>'
  };
  let out = `${titleMap[limit] || `🏆 <b>Top-${limit}</b>`}\n\n`;
  list.forEach((r, idx) => {
    const uname = r.username ? ` (@${escapeHtml(r.username)})` : '';
    const evalTag = r.evaluations?.length
      ? ` | ⭐ ${escapeHtml(r.evaluations[0].score)}`
      : '';
    out += `${idx + 1}. <b>№${r.number}</b> — ${escapeHtml(r.name)}${uname} — ❤️ <b>${r.votes}</b>${evalTag}\n`;
  });
  return out;
}

async function sendParticipantVideoToAdmin(chatId, participantNumber) {
  const p = await collections.participants.findOne({ number: participantNumber });
  if (!p) {
    await tgApi('sendMessage', { chat_id: chatId, text: `⚠️ №${participantNumber} ishtirokchi topilmadi.` });
    return;
  }

  const [voteCount, evals] = await Promise.all([
    getParticipantTotalVotes(p.number, p),
    collections.evaluations.find({ participantNumber: p.number }).sort({ evaluatedAt: -1 }).toArray()
  ]);

  const uname = p.username ? ` (@${escapeHtml(p.username)})` : '';
  let caption =
    `🎬 <b>Ishtirokchi №${p.number}</b>\n` +
    `👤 ${escapeHtml(p.name)}${uname}\n` +
    `🆔 <code>${p.userId}</code>\n` +
    `❤️ Ovozlar: <b>${voteCount} ta</b> | 🔄 Qayta yuklash: <b>${p.reuploadCount ?? 0}/${CONFIG.MAX_REUPLOADS}</b>`;

  if (p.caption?.trim()) {
    caption += `\n💬 Izoh: ${escapeHtml(p.caption.trim().slice(0, 250))}`;
  }

  if (evals.length > 0) {
    caption += `\n\n📝 <b>Baholar:</b>`;
    for (const ev of evals.slice(0, 3)) {
      caption += `\n• <b>${escapeHtml(ev.evaluatorName)}</b> (${escapeHtml(ev.score)}): ${escapeHtml(ev.reason.slice(0, 120))}`;
    }
  }

  await tgApi('sendVideo', {
    chat_id: chatId,
    video: p.fileId,
    caption: caption.slice(0, 1020),
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '📝 Baholash', callback_data: `adm:rate:${p.number}` },
          { text: '🗑 Limitni tozalash', callback_data: `adm:reset_num:${p.number}` }
        ]
      ]
    }
  });
}

// -------------------- LICHKA XABARLARINI QAYTA ISHLASH --------------------
async function handlePrivateMessage(msg) {
  const user = msg.from;
  if (!user || user.is_bot) return;

  const userId = user.id;
  const chatId = msg.chat.id;
  const text = (msg.text ?? '').trim();

  if (!isAdmin(userId) && isRateLimited(userId)) return;

  if (!isAdmin(userId)) {
    const curSettings = await getSettings();
    if (curSettings.maintenanceMode) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🛠 <b>Botda texnik ishlar olib borilmoqda.</b>\nIltimos, birozdan so\'ng qayta urinib ko\'ring.',
        parse_mode: 'HTML'
      }).catch(() => {});
      return;
    }
  }

  collections.users.updateOne(
    { userId },
    {
      $set: {
        userId,
        name: formatUserName(user),
        username: user.username || null,
        lastSeenAt: new Date()
      }
    },
    { upsert: true }
  ).catch(() => {});

  // Admin kiritish holati
  if (isAdmin(userId) && adminInputState.get(userId) === 'await_broadcast' && (!text || !text.startsWith('/'))) {
    if (text === '❌ Bekor qilish') {
      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: 'Broadcast bekor qilindi.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }
    adminInputState.delete(userId);
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: '⏳ Xabar qabul qilindi, tarqatish boshlanmoqda...',
      reply_markup: getMainReplyKeyboard(userId)
    });
    runBroadcastCopy(chatId, msg.message_id, chatId).catch((e) => console.error('Broadcast xatolik:', e.message));
    return;
  }

  if (isAdmin(userId) && adminInputState.has(userId) && text && !text.startsWith('/')) {
    const state = adminInputState.get(userId);
    const mode = typeof state === 'string' ? state : state.mode;

    if (text === '❌ Bekor qilish') {
      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: 'Bekor qilindi.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    if (mode === 'await_eval') {
      const pipeIdx = text.indexOf('|');
      if (pipeIdx === -1) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Noto\'g\'ri format!\n\n<code>Ball | Nega bunday baholaganingiz sababi</code> ko\'rinishida yuboring.\nMasalan: <code>9/10 | Montaj va g\'oya juda zo\'r.</code>',
          parse_mode: 'HTML'
        });
        return;
      }
      const score = text.slice(0, pipeIdx).trim().slice(0, 40);
      const reason = text.slice(pipeIdx + 1).trim().slice(0, 1000);
      if (!score || !reason) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Ham ball, ham sabab yozilishi shart. Masalan: <code>8/10 | Kadr sifati yaxshi</code>',
          parse_mode: 'HTML'
        });
        return;
      }

      const p = await collections.participants.findOne({ number: state.number });
      if (!p) {
        adminInputState.delete(userId);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `⚠️ №${state.number} ishtirokchi topilmadi.`,
          reply_markup: getMainReplyKeyboard(userId)
        });
        return;
      }

      const evaluatorName = formatUserName(user);
      await collections.evaluations.updateOne(
        { participantNumber: p.number, evaluatorId: userId },
        {
          $set: {
            participantNumber: p.number,
            evaluatorId: userId,
            evaluatorName,
            score,
            reason,
            evaluatedAt: new Date()
          }
        },
        { upsert: true }
      );

      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ <b>№${p.number}</b> (${escapeHtml(p.name)}) muvaffaqiyatli baholandi!\n⭐ Ball: <b>${escapeHtml(score)}</b>\n💬 Sabab: ${escapeHtml(reason)}`,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });

      await tgApi('sendMessage', {
        chat_id: p.userId,
        text:
          `📝 <b>Sizning №${p.number} videongiz baholandi!</b>\n\n` +
          `👤 Baholovchi: <b>${escapeHtml(evaluatorName)}</b>\n` +
          `⭐ Baho: <b>${escapeHtml(score)}</b>\n` +
          `💬 Nega bunday baholandi:\n<i>${escapeHtml(reason)}</i>`,
        parse_mode: 'HTML'
      }).catch(() => {});
      return;
    }

    const num = Number.parseInt(text, 10);
    if (mode === 'await_mb') {
      if (!Number.isInteger(num) || num < 1 || num > 2000) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 1 dan 2000 gacha butun son kiriting (MB):' });
        return;
      }
      await collections.settings.updateOne({ _id: 'global' }, { $set: { maxSizeMb: num } });
      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Maksimal video hajmi <b>${num} MB</b> qilib belgilandi.`,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    if (mode === 'await_sec') {
      if (!Number.isInteger(num) || num < 5 || num > 3600) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 5 dan 3600 gacha butun son kiriting (soniya):' });
        return;
      }
      await collections.settings.updateOne({ _id: 'global' }, { $set: { maxDurationSec: num } });
      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Maksimal video davomiyligi <b>${num} soniya</b> qilib belgilandi.`,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    if (mode === 'await_channel') {
      const parsedCh = parseChannelInput(text);
      if (!parsedCh) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Noto\'g\'ri format!\n\nOchiq kanal uchun shunchaki <code>@kanal_username</code> yuboring.\nYopiq kanal uchun: <code>-1001234567890 | Kanal nomi | https://t.me/+havola</code>',
          parse_mode: 'HTML'
        });
        return;
      }
      const settings = await getSettings();
      const filtered = (settings.channels || []).filter((c) => c.id !== parsedCh.id);
      filtered.push(parsedCh);
      await collections.settings.updateOne({ _id: 'global' }, { $set: { channels: filtered } });
      adminInputState.delete(userId);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Majburiy kanal qo'shildi: <b>${escapeHtml(parsedCh.title)}</b> (<code>${escapeHtml(parsedCh.id)}</code>)\n\n⚠️ Botni o'sha kanalga admin qilishni unutmang!`,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }
  }

  // Qayta yuklashni bekor qilish
  if (text === '❌ Bekor qilish' && reuploadState.has(userId)) {
    reuploadState.delete(userId);
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: 'Qayta yuklash bekor qilindi.',
      reply_markup: getMainReplyKeyboard(userId)
    });
    return;
  }

  // /id
  if (text === '/id') {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `Sizning Telegram ID raqamingiz: <code>${userId}</code>`,
      parse_mode: 'HTML'
    });
    return;
  }

  // Admin panel tugmasi yoki /admin
  if (text === '/broadcast' && isAdmin(userId)) {
    adminInputState.set(userId, 'await_broadcast');
    const totalUsers = (await getAllBroadcastUserIds()).length;
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `📣 <b>Xabar tarqatish (Broadcast)</b>\n\nHozir bazada jami <b>${totalUsers} ta</b> foydalanuvchi bor.\nTarqatmoqchi bo'lgan xabaringizni yuboring (matn, rasm, video yoki boshqa media):`,
      parse_mode: 'HTML',
      reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
    });
    return;
  }

  if ((text === '/maintenance on' || text === '/texnik on') && isAdmin(userId)) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: '🛠 Texnik ishlar rejimi yoqilmoqda... Backup yuborilib, barcha qatnashchilarga o\'rin va baholari jo\'natiladi.'
    });
    await enableMaintenanceMode(chatId);
    return;
  }

  if ((text === '/maintenance off' || text === '/texnik off') && isAdmin(userId)) {
    await collections.settings.updateOne({ _id: 'global' }, { $set: { maintenanceMode: false } });
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: '✅ Texnik ishlar rejimi o\'chirildi. Bot yana barcha uchun ishlayapti!'
    });
    return;
  }

  if (text === '/backup' && isAdmin(userId)) {
    await tgApi('sendMessage', { chat_id: chatId, text: '💾 Baza backup tayyorlanmoqda...' });
    try {
      await sendBackupToAdmin(chatId, 'Qo\'lda olingan backup');
    } catch (err) {
      await tgApi('sendMessage', { chat_id: chatId, text: `⚠️ Backup yuborishda xatolik: ${escapeHtml(err.message)}`, parse_mode: 'HTML' });
    }
    return;
  }

  if (text === '⚙️ Admin panel' || text === '/admin') {
    if (!isAdmin(userId)) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⛔ Bu bo\'lim faqat adminlar uchun.' });
      return;
    }
    await sendAdminPanel(chatId);
    return;
  }

  // Admin komandalari
  if (text.startsWith('/video ') && isAdmin(userId)) {
    const num = Number.parseInt(text.slice(7).trim(), 10);
    if (!Number.isInteger(num) || num < 1) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Masalan: <code>/video 5</code>', parse_mode: 'HTML' });
      return;
    }
    await sendParticipantVideoToAdmin(chatId, num);
    return;
  }

  if (text.startsWith('/rate ') && isAdmin(userId)) {
    const num = Number.parseInt(text.slice(6).trim(), 10);
    if (!Number.isInteger(num) || num < 1) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Masalan: <code>/rate 5</code>', parse_mode: 'HTML' });
      return;
    }
    const p = await collections.participants.findOne({ number: num });
    if (!p) {
      await tgApi('sendMessage', { chat_id: chatId, text: `⚠️ №${num} ishtirokchi topilmadi.` });
      return;
    }
    adminInputState.set(userId, { mode: 'await_eval', number: num });
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `📝 <b>№${num}</b> (${escapeHtml(p.name)}) ni baholash uchun ball va sababini yuboring:\n\n<code>Ball | Sabab</code>\nMasalan: <code>9/10 | Montaj va g'oya juda zo'r.</code>`,
      parse_mode: 'HTML',
      reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
    });
    return;
  }

  if (text.startsWith('/set_votes ') && isAdmin(userId)) {
    const parts = text.slice(11).trim().split(/\s+/);
    const num = Number.parseInt(parts[0], 10);
    const val = Number.parseInt(parts[1], 10);
    if (!Number.isInteger(num) || num < 1 || !Number.isInteger(val) || val < 0) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ Format: <code>/set_votes &lt;raqam&gt; &lt;ovoz_soni&gt;</code>\nMasalan: <code>/set_votes 14 52</code>',
        parse_mode: 'HTML'
      });
      return;
    }
    const p = await collections.participants.findOne({ number: num });
    if (!p) {
      await tgApi('sendMessage', { chat_id: chatId, text: `⚠️ №${num} ishtirokchi topilmadi.` });
      return;
    }
    const live = await collections.votes.countDocuments({ participantNumber: num });
    const restoredVotes = Math.max(0, val - live);
    await collections.participants.updateOne({ number: num }, { $set: { restoredVotes } });
    const finalTotal = restoredVotes + live;
    if (p.groupMessageId && CONFIG.GROUP_ID && CONFIG.ENABLE_VOTING) {
      await tgApi('editMessageReplyMarkup', {
        chat_id: CONFIG.GROUP_ID,
        message_id: p.groupMessageId,
        reply_markup: getVoteKeyboard(num, finalTotal)
      }).catch(() => {});
    }
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `✅ <b>№${num}</b> (${escapeHtml(p.name)}) ovozlari <b>${finalTotal} ta</b> qilib tiklandi.`,
      parse_mode: 'HTML'
    });
    return;
  }

  if (text.startsWith('/set_mb ') && isAdmin(userId)) {
    const val = Number.parseInt(text.slice(8).trim(), 10);
    if (!Number.isInteger(val) || val < 1 || val > 2000) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Masalan: <code>/set_mb 50</code>', parse_mode: 'HTML' });
      return;
    }
    await collections.settings.updateOne({ _id: 'global' }, { $set: { maxSizeMb: val } });
    await tgApi('sendMessage', { chat_id: chatId, text: `✅ Video hajmi limiti: <b>${val} MB</b>`, parse_mode: 'HTML' });
    return;
  }

  if (text.startsWith('/set_sec ') && isAdmin(userId)) {
    const val = Number.parseInt(text.slice(9).trim(), 10);
    if (!Number.isInteger(val) || val < 5 || val > 3600) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Masalan: <code>/set_sec 90</code>', parse_mode: 'HTML' });
      return;
    }
    await collections.settings.updateOne({ _id: 'global' }, { $set: { maxDurationSec: val } });
    await tgApi('sendMessage', { chat_id: chatId, text: `✅ Video davomiylik limiti: <b>${val} soniya</b>`, parse_mode: 'HTML' });
    return;
  }

  if (text.startsWith('/reset_user ') && isAdmin(userId)) {
    const targetStr = text.slice(12).trim();
    if (!/^\d{1,20}$/.test(targetStr)) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Noto\'g\'ri ID. Masalan: <code>/reset_user 123456789</code>', parse_mode: 'HTML' });
      return;
    }
    const targetId = Number.parseInt(targetStr, 10);
    const p = await collections.participants.findOne({ userId: targetId });
    const resP = await collections.participants.deleteOne({ userId: targetId });
    const resPend = await collections.pending.deleteOne({ userId: targetId });
    if (p) {
      await collections.evaluations.deleteMany({ participantNumber: p.number });
    }
    if (resP.deletedCount > 0 || resPend.deletedCount > 0) {
      await tgApi('sendMessage', { chat_id: chatId, text: `✅ <code>${targetId}</code> limiti tozalandi.`, parse_mode: 'HTML' });
    } else {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Bunday ID li qatnashchi topilmadi.' });
    }
    return;
  }

  // Foydalanuvchi menyu tugmalari
  if (text === '📊 Mening natijam') {
    reuploadState.delete(userId);
    const p = await collections.participants.findOne({ userId });
    if (!p) {
      const pend = await collections.pending.findOne({ userId });
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: pend
          ? '⏳ Videongiz hozirda admin tasdig\'ini kutmoqda.'
          : 'Siz hali video yubormagansiz. «🎬 Video yuborish» tugmasini bosing.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }
    const [voteCount, evals] = await Promise.all([
      getParticipantTotalVotes(p.number, p),
      collections.evaluations.find({ participantNumber: p.number }).sort({ evaluatedAt: -1 }).toArray()
    ]);

    const usedReuploads = p.reuploadCount ?? 0;
    const leftReuploads = Math.max(0, CONFIG.MAX_REUPLOADS - usedReuploads);

    let out =
      `🎬 Sizning tartib raqamingiz: <b>№${p.number}</b>\n` +
      `❤️ Ovozlar soni: <b>${voteCount} ta</b>\n` +
      `🔄 Qayta yuklash imkoniyati: <b>${leftReuploads}/${CONFIG.MAX_REUPLOADS} ta qolgan</b>\n`;

    if (evals.length > 0) {
      out += `\n📝 <b>Sizni baholaganlar va izohlar:</b>\n`;
      evals.forEach((ev, idx) => {
        out += `\n${idx + 1}. 👤 <b>${escapeHtml(ev.evaluatorName)}</b> — ⭐ <b>${escapeHtml(ev.score)}</b>\n` +
               `   💬 <i>${escapeHtml(ev.reason)}</i>\n`;
      });
    } else {
      out += `\n📝 <i>Hozircha hakamlar/adminlar tomonidan baholanmagan.</i>`;
    }

    await tgApi('sendMessage', {
      chat_id: chatId,
      text: out,
      parse_mode: 'HTML',
      reply_markup: getMainReplyKeyboard(userId)
    });
    return;
  }

  if (text === '🏆 Reyting' || text === '🏆 Reyting (Top-5)') {
    reuploadState.delete(userId);
    if (isAdmin(userId)) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🏆 <b>Qaysi bosqich reytingini ko\'rmoqchisiz?</b>\n\n<i>Eslatma: Top-16 qatnashchilar va adminlarga, qolganlari (Top-32, Top-8, Top-4, Top-2, Top-1) faqat adminlarga ko\'rinadi.</i>',
        parse_mode: 'HTML',
        reply_markup: buildAdminTopKeyboard()
      });
      return;
    }

    // Oddiy qatnashchilarga faqat Top-16 ko'rinadi
    const top16 = await getTopParticipants(16);
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: formatTopMessage(top16, 16),
      parse_mode: 'HTML',
      reply_markup: getMainReplyKeyboard(userId)
    });
    return;
  }

  if (text === 'ℹ️ Qoidalar') {
    reuploadState.delete(userId);
    const settings = await getSettings();
    const rules =
      `ℹ️ <b>Tanlov qoidalari</b>\n\n` +
      `• Har bir ishtirokchi faqat <b>1 ta</b> video yubora oladi.\n` +
      `• Videoni faqat <b>1 marta</b> qayta yuklash (almashtirish) mumkin.\n` +
      `• Video davomiyligi: ko'pi bilan <b>${settings.maxDurationSec} soniya</b>.\n` +
      `• Video hajmi: ko'pi bilan <b>${settings.maxSizeMb} MB</b>.\n` +
      `• Kanalga obuna bo'lish majburiy.`;
    await tgApi('sendMessage', { chat_id: chatId, text: rules, parse_mode: 'HTML' });
    return;
  }

  // 🔄 Videoni qayta yuklash
  if (text === '🔄 Videoni qayta yuklash') {
    const existing = await collections.participants.findOne({ userId });
    if (!existing) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ Siz hali birinchi videoni yubormagansiz. Avval «🎬 Video yuborish» tugmasidan foydalaning.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    const pend = await collections.pending.findOne({ userId });
    if (pend) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⏳ Sizning yangi videongiz hozirda admin tasdig\'ini kutmoqda.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    if ((existing.reuploadCount ?? 0) >= CONFIG.MAX_REUPLOADS) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '❌ Siz videoni qayta yuklash imkoniyatidan (1 marta) allaqachon foydalangansiz.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    const settings = await getSettings();
    if (!settings.isOpen) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🔴 Hozirda video qabul qilish yopilgan.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    const missing = await getMissingChannels(userId);
    if (missing.length > 0) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ Qayta yuklash uchun ham kanal(lar)ga obuna bo\'lishingiz shart:',
        reply_markup: getSubscribeKeyboard(missing)
      });
      return;
    }

    reuploadState.set(userId, Date.now());
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `🔄 <b>Videoni qayta yuklash (№${existing.number})</b>\n\n` +
        `Yangi videoni yuboring (maksimal <b>${settings.maxDurationSec} soniya</b>, <b>${settings.maxSizeMb} MB</b>).\n` +
        `⚠️ Diqqat: bu imkoniyatdan faqat <b>1 marta</b> foydalanish mumkin!`,
      parse_mode: 'HTML',
      reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
    });
    return;
  }

  // /start yoki "🎬 Video yuborish"
  if (text.startsWith('/start') || text === '🎬 Video yuborish') {
    reuploadState.delete(userId);
    const existing = await collections.participants.findOne({ userId });
    if (existing) {
      const left = Math.max(0, CONFIG.MAX_REUPLOADS - (existing.reuploadCount ?? 0));
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Siz allaqachon video yuborgansiz!\nSizning guruhdagi tartib raqamingiz: <b>№${existing.number}</b>\n🔄 Qayta yuklash imkoniyati: <b>${left}/${CONFIG.MAX_REUPLOADS}</b>`,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    const pend = await collections.pending.findOne({ userId });
    if (pend) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⏳ Videongiz hozirda admin tasdig\'ini kutmoqda.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    const settings = await getSettings();
    if (!settings.isOpen) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🔴 Hozirda video qabul qilish yakunlangan.',
        reply_markup: getMainReplyKeyboard(userId)
      });
      return;
    }

    const missing = await getMissingChannels(userId);
    if (missing.length > 0) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '👋 Assalomu alaykum!\n\nVideo yuborish uchun avval kanal(lar)ga obuna bo\'ling va «Obunani tekshirish» tugmasini bosing:',
        reply_markup: getSubscribeKeyboard(missing)
      });
      return;
    }

    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `✅ Obuna tasdiqlandi!\n\nEndi menga <b>1 ta video</b> yuboring (maksimal <b>${settings.maxDurationSec} soniya</b>, <b>${settings.maxSizeMb} MB</b> gacha).`,
      parse_mode: 'HTML',
      reply_markup: getMainReplyKeyboard(userId)
    });
    return;
  }

  // Video qabul qilish
  if (msg.video) {
    if (processingUsers.has(userId)) return;
    processingUsers.add(userId);

    try {
      const settings = await getSettings();
      if (!settings.isOpen) {
        reuploadState.delete(userId);
        await tgApi('sendMessage', { chat_id: chatId, text: '🔴 Video qabul qilish yopilgan.', reply_markup: getMainReplyKeyboard(userId) });
        return;
      }

      const existing = await collections.participants.findOne({ userId });
      const isReuploading = reuploadState.has(userId);

      if (existing && !isReuploading) {
        const left = Math.max(0, CONFIG.MAX_REUPLOADS - (existing.reuploadCount ?? 0));
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `❌ Har bir ishtirokchi faqat <b>1 ta</b> video yubora oladi.\nSizning tartib raqamingiz: <b>№${existing.number}</b>` +
                (left > 0 ? `\n\n💡 Videoni almashtirish uchun «🔄 Videoni qayta yuklash» tugmasini bosing (1 marta ruxsat).` : ''),
          parse_mode: 'HTML'
        });
        return;
      }

      if (isReuploading) {
        if (!existing) {
          reuploadState.delete(userId);
          await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Avvalgi video topilmadi.', reply_markup: getMainReplyKeyboard(userId) });
          return;
        }
        if ((existing.reuploadCount ?? 0) >= CONFIG.MAX_REUPLOADS) {
          reuploadState.delete(userId);
          await tgApi('sendMessage', {
            chat_id: chatId,
            text: '❌ Siz videoni qayta yuklash imkoniyatidan (1 marta) allaqachon foydalangansiz.',
            reply_markup: getMainReplyKeyboard(userId)
          });
          return;
        }
      }

      const pend = await collections.pending.findOne({ userId });
      if (pend) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⏳ Videongiz admin tasdig\'ini kutmoqda.' });
        return;
      }

      const missing = await getMissingChannels(userId);
      if (missing.length > 0) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Video qabul qilinmadi!\nAvval kanal(lar)ga obuna bo\'ling, so\'ng videoni qayta yuboring:',
          reply_markup: getSubscribeKeyboard(missing)
        });
        return;
      }

      const duration = msg.video.duration ?? 0;
      const fileSize = msg.video.file_size ?? 0;
      const maxBytes = settings.maxSizeMb * 1024 * 1024;

      if (duration > settings.maxDurationSec) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `⚠️ Video juda uzun (${duration} soniya). Maksimal ruxsat: <b>${settings.maxDurationSec} soniya</b>.`,
          parse_mode: 'HTML'
        });
        return;
      }

      if (fileSize > maxBytes) {
        const sizeMb = (fileSize / (1024 * 1024)).toFixed(1);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `⚠️ Video hajmi juda katta (${sizeMb} MB). Maksimal ruxsat: <b>${settings.maxSizeMb} MB</b>.`,
          parse_mode: 'HTML'
        });
        return;
      }

      const entry = {
        userId,
        name: formatUserName(user),
        username: user.username || null,
        fileId: msg.video.file_id,
        caption: msg.caption || '',
        isReupload: Boolean(isReuploading),
        existingNumber: isReuploading ? existing.number : null,
        submittedAt: new Date()
      };

      reuploadState.delete(userId);

      if (CONFIG.REQUIRE_ADMIN_APPROVAL) {
        await collections.pending.insertOne(entry);
        const modTitle = entry.isReupload
          ? `🔄 <b>Qayta yuklangan video tasdiq kutmoqda (№${entry.existingNumber})</b>`
          : `🆕 <b>Yangi video tasdiq kutmoqda</b>`;
        const modCaption =
          `${modTitle}\n` +
          `👤 ${escapeHtml(entry.name)}${entry.username ? ` (@${escapeHtml(entry.username)})` : ''}\n` +
          `🆔 <code>${userId}</code>` +
          (entry.caption ? `\n\n💬 ${escapeHtml(entry.caption.slice(0, 400))}` : '');

        const modKb = {
          inline_keyboard: [[
            { text: '✅ Tasdiqlash', callback_data: `mod_approve:${userId}` },
            { text: '❌ Rad etish', callback_data: `mod_reject:${userId}` }
          ]]
        };

        for (const admId of CONFIG.ADMIN_IDS) {
          tgApi('sendVideo', {
            chat_id: admId,
            video: entry.fileId,
            caption: modCaption,
            parse_mode: 'HTML',
            reply_markup: modKb
          }).catch((e) => console.error('Adminga yuborishda xatolik:', e.message));
        }

        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⏳ Videongiz adminga yuborildi. Tasdiqlangach guruhga joylanadi!',
          reply_markup: getMainReplyKeyboard(userId)
        });
      } else if (entry.isReupload) {
        const num = await replaceParticipantVideoInGroup(existing, entry);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `✅ Videongiz muvaffaqiyatli yangilandi (<b>№${num}</b>)!\nEndi qayta yuklash imkoniyatingiz tugadi.`,
          parse_mode: 'HTML',
          reply_markup: getMainReplyKeyboard(userId)
        });
      } else {
        const assignedNum = await publishVideoToGroup(entry);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `🎉 Videongiz qabul qilindi va guruhga <b>№${assignedNum}</b> raqami bilan joylandi!`,
          parse_mode: 'HTML',
          reply_markup: getMainReplyKeyboard(userId)
        });
      }
    } catch (err) {
      console.error('Videoni qayta ishlashda xatolik:', err.message);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ Xatolik yuz berdi. Birozdan so\'ng qayta urinib ko\'ring.',
        reply_markup: getMainReplyKeyboard(userId)
      }).catch(() => {});
    } finally {
      processingUsers.delete(userId);
    }
    return;
  }

  await tgApi('sendMessage', {
    chat_id: chatId,
    text: '📹 Video yuborish uchun pastdagi tugmalardan foydalaning yoki to\'g\'ridan-to\'g\'ri video tashlang.',
    reply_markup: getMainReplyKeyboard(userId)
  });
}

// -------------------- GURUH XABARLARI --------------------
async function handleGroupMessage(msg) {
  const chatId = msg.chat.id;
  const text = (msg.text ?? '').trim();

  if (text === '/id' || (botUsername && text === `/id@${botUsername}`)) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `Guruh ID: <code>${chatId}</code>`,
      parse_mode: 'HTML',
      reply_to_message_id: msg.message_id
    });
    return;
  }

  if (CONFIG.DELETE_DIRECT_GROUP_VIDEOS && String(chatId) === String(CONFIG.GROUP_ID) && msg.video) {
    if (msg.from && !msg.from.is_bot && !isAdmin(msg.from.id)) {
      tgApi('deleteMessage', { chat_id: chatId, message_id: msg.message_id })
        .catch((err) => console.error('Videoni o\'chirishda xatolik:', err.message));

      const mention = msg.from.username
        ? `@${escapeHtml(msg.from.username)}`
        : escapeHtml(formatUserName(msg.from));
      const botLink = botUsername ? ` (@${botUsername})` : '';

      const warn = await tgApi('sendMessage', {
        chat_id: chatId,
        text: `⚠️ ${mention}, videoni guruhga emas, bot lichkasiga${botLink} yuboring!`,
        parse_mode: 'HTML'
      }).catch(() => null);

      if (warn?.message_id) {
        setTimeout(() => {
          tgApi('deleteMessage', { chat_id: chatId, message_id: warn.message_id }).catch(() => {});
        }, 15000);
      }
    }
  }
}

// -------------------- CALLBACK QUERY --------------------
async function handleCallbackQuery(query) {
  const user = query.from;
  if (!user || user.is_bot) return;

  const data = String(query.data ?? '');
  const userId = user.id;

  if (!isAdmin(userId)) {
    const curSettings = await getSettings();
    if (curSettings.maintenanceMode) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: query.id,
        text: '🛠 Botda texnik ishlar olib borilmoqda. Birozdan so\'ng urinib ko\'ring.',
        show_alert: true
      }).catch(() => {});
      return;
    }
  }

  if (data === 'check_sub') {
    if (isRateLimited(userId)) {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⏳ Biroz kuting...' }).catch(() => {});
      return;
    }
    const missing = await getMissingChannels(userId);
    if (missing.length > 0) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: query.id,
        text: '❌ Siz hali barcha kanallarga obuna bo\'lmadingiz!',
        show_alert: true
      });
      return;
    }
    await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '✅ Obuna tasdiqlandi!' });
    const settings = await getSettings();
    const existing = await collections.participants.findOne({ userId });
    const replyText = existing
      ? `✅ Obuna tasdiqlandi! Siz allaqachon <b>№${existing.number}</b> raqami bilan video yuborgansiz.`
      : `✅ Obuna tasdiqlandi!\n\nEndi menga <b>1 ta video</b> yuboring (maksimal <b>${settings.maxDurationSec} soniya</b>, <b>${settings.maxSizeMb} MB</b>).`;

    if (query.message) {
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: replyText,
        parse_mode: 'HTML',
        reply_markup: getMainReplyKeyboard(userId)
      });
    }
    return;
  }

  // Admin panel tugmalari
  if (data.startsWith('adm:')) {
    if (!isAdmin(userId)) {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⛔ Bu bo\'lim faqat adminlar uchun!', show_alert: true });
      return;
    }
    const action = data.slice(4);
    await tgApi('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});

    if (action === 'stats') {
      const settings = await getSettings();
      const total = await collections.participants.countDocuments();
      const pendingCount = await collections.pending.countDocuments();
      const voteCount = await collections.votes.countDocuments();
      const evalCount = await collections.evaluations.countDocuments();
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text:
          `📊 <b>Statistika</b>\n\n` +
          `📌 Holat: <b>${settings.isOpen ? '🟢 Ochiq' : '🔴 Yopiq'}</b>\n` +
          `👥 Qatnashchilar: <b>${total} ta</b>\n` +
          `⏳ Kutayotganlar: <b>${pendingCount} ta</b>\n` +
          `❤️ Ovozlar: <b>${voteCount} ta</b>\n` +
          `📝 Baholashlar: <b>${evalCount} ta</b>\n` +
          `📏 Video limiti: <b>${settings.maxSizeMb} MB / ${settings.maxDurationSec} soniya</b>`,
        parse_mode: 'HTML'
      });
    } else if (action === 'top_menu' || action === 'top') {
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: '🏆 <b>Admin reytinglari (Top-32 dan Top-1 gacha)</b>\nKerakli bosqichni tanlang:',
        parse_mode: 'HTML',
        reply_markup: buildAdminTopKeyboard()
      });
    } else if (action.startsWith('top_n:')) {
      const limit = Number.parseInt(action.slice(6), 10);
      const allowedLimits = new Set([32, 16, 8, 4, 2, 1]);
      if (!allowedLimits.has(limit)) return;
      const top = await getTopParticipants(limit);
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: formatTopMessage(top, limit),
        parse_mode: 'HTML'
      });
    } else if (action.startsWith('videos:')) {
      const page = Math.max(0, Number.parseInt(action.slice(7), 10) || 0);
      const pageSize = 8;
      const all = await getTopParticipants(5000);
      if (all.length === 0) {
        await tgApi('sendMessage', { chat_id: query.message.chat.id, text: 'Hali birorta video yuklanmagan.' });
        return;
      }
      const totalPages = Math.ceil(all.length / pageSize);
      const safePage = Math.min(page, totalPages - 1);
      const slice = all.slice(safePage * pageSize, (safePage + 1) * pageSize);

      let txt = `🎬 <b>Yuklangan videolar (${safePage + 1}/${totalPages}-sahifa, jami ${all.length} ta)</b>\n\n`;
      const kbRows = [];
      let row = [];
      for (const p of slice) {
        const uname = p.username ? ` (@${escapeHtml(p.username)})` : '';
        const evalTxt = p.evaluations.length ? ` | ⭐ ${escapeHtml(p.evaluations[0].score)}` : '';
        txt += `• <b>№${p.number}</b> — ${escapeHtml(p.name)}${uname} — ❤️ ${p.votes}${evalTxt}\n`;
        row.push({ text: `📹 №${p.number}`, callback_data: `adm:view_video:${p.number}` });
        if (row.length === 4) {
          kbRows.push(row);
          row = [];
        }
      }
      if (row.length > 0) kbRows.push(row);

      const navRow = [];
      if (safePage > 0) navRow.push({ text: '⬅️ Oldingi', callback_data: `adm:videos:${safePage - 1}` });
      if (safePage + 1 < totalPages) navRow.push({ text: 'Keyingi ➡️', callback_data: `adm:videos:${safePage + 1}` });
      if (navRow.length > 0) kbRows.push(navRow);

      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: txt,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: kbRows }
      });
    } else if (action.startsWith('view_video:')) {
      const num = Number.parseInt(action.slice(11), 10);
      if (Number.isInteger(num) && num > 0) {
        await sendParticipantVideoToAdmin(query.message.chat.id, num);
      }
    } else if (action.startsWith('rate:')) {
      const num = Number.parseInt(action.slice(5), 10);
      const p = Number.isInteger(num) ? await collections.participants.findOne({ number: num }) : null;
      if (!p) {
        await tgApi('sendMessage', { chat_id: query.message.chat.id, text: '⚠️ Ishtirokchi topilmadi.' });
        return;
      }
      adminInputState.set(userId, { mode: 'await_eval', number: num });
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text:
          `📝 <b>№${num}</b> (${escapeHtml(p.name)}) ni baholash:\n\n` +
          `Ball va nega bunday baholaganingiz sababini quyidagi formatda yuboring:\n` +
          `<code>Ball | Sabab</code>\n\n` +
          `Masalan: <code>9/10 | Montaj va g'oya juda zo'r, ovoz ham tiniq.</code>`,
        parse_mode: 'HTML',
        reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
      });
    } else if (action.startsWith('reset_num:')) {
      const num = Number.parseInt(action.slice(10), 10);
      const p = Number.isInteger(num) ? await collections.participants.findOne({ number: num }) : null;
      if (!p) {
        await tgApi('sendMessage', { chat_id: query.message.chat.id, text: '⚠️ Ishtirokchi topilmadi.' });
        return;
      }
      await collections.participants.deleteOne({ userId: p.userId });
      await collections.pending.deleteOne({ userId: p.userId });
      await collections.evaluations.deleteMany({ participantNumber: p.number });
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: `✅ <b>№${p.number}</b> (${escapeHtml(p.name)}) limiti tozalandi.`,
        parse_mode: 'HTML'
      });
    } else if (action === 'open' || action === 'close') {
      const isOpen = action === 'open';
      await collections.settings.updateOne({ _id: 'global' }, { $set: { isOpen } });
      const settings = await getSettings();
      await tgApi('editMessageReplyMarkup', {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        reply_markup: buildAdminInlineKeyboard(settings)
      }).catch(() => {});
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: isOpen ? '🟢 Video qabul qilish ochildi.' : '🔴 Video qabul qilish yopildi.'
      });
    } else if (action === 'set_mb') {
      adminInputState.set(userId, 'await_mb');
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: '📏 Yangi maksimal video hajmini <b>MB</b> da kiriting (masalan: <code>30</code>):',
        parse_mode: 'HTML',
        reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
      });
    } else if (action === 'set_sec') {
      adminInputState.set(userId, 'await_sec');
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: '⏱ Yangi maksimal video davomiyligini <b>soniyada</b> kiriting (masalan: <code>90</code>):',
        parse_mode: 'HTML',
        reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
      });
    } else if (action === 'broadcast') {
      adminInputState.set(userId, 'await_broadcast');
      const totalUsers = (await getAllBroadcastUserIds()).length;
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: `📣 <b>Xabar tarqatish (Broadcast)</b>\n\nHozir bazada jami <b>${totalUsers} ta</b> foydalanuvchi bor.\nTarqatmoqchi bo'lgan xabaringizni yuboring (matn, rasm, video yoki boshqa media):`,
        parse_mode: 'HTML',
        reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
      });
    } else if (action === 'maint_on') {
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: '🛠 Texnik ishlar rejimi yoqilmoqda...\nAdminlarga JSON backup yuborilib, barcha qatnashchilarga joriy o\'rin va baholari jo\'natiladi.'
      });
      await enableMaintenanceMode(query.message.chat.id);
      const settings = await getSettings();
      await tgApi('editMessageReplyMarkup', {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        reply_markup: buildAdminInlineKeyboard(settings)
      }).catch(() => {});
    } else if (action === 'maint_off') {
      await collections.settings.updateOne({ _id: 'global' }, { $set: { maintenanceMode: false } });
      const settings = await getSettings();
      await tgApi('editMessageReplyMarkup', {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        reply_markup: buildAdminInlineKeyboard(settings)
      }).catch(() => {});
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: '✅ Texnik ishlar rejimi o\'chirildi. Bot yana barcha uchun ishlayapti!'
      });
    } else if (action === 'backup') {
      await tgApi('sendMessage', { chat_id: query.message.chat.id, text: '💾 Baza backup tayyorlanmoqda...' });
      try {
        await sendBackupToAdmin(query.message.chat.id, 'Qo\'lda olingan backup');
      } catch (err) {
        await tgApi('sendMessage', { chat_id: query.message.chat.id, text: `⚠️ Backup xatoligi: ${escapeHtml(err.message)}`, parse_mode: 'HTML' });
      }
    } else if (action === 'pending') {
      const pendCount = await collections.pending.countDocuments();
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: `⏳ Hozirda tasdiq kutayotgan videolar soni: <b>${pendCount} ta</b>.`,
        parse_mode: 'HTML'
      });
    } else if (action === 'channels') {
      const settings = await getSettings();
      const chs = settings.channels || [];
      let chText = '📢 <b>Majburiy obuna kanallari</b>\n\n';
      const kbRows = [];
      if (chs.length === 0) {
        chText += 'Hozircha majburiy kanal yo\'q.';
      } else {
        chs.forEach((c, idx) => {
          chText += `${idx + 1}. <b>${escapeHtml(c.title)}</b> — <code>${escapeHtml(c.id)}</code>\n`;
          kbRows.push([{ text: `🗑 O'chirish: ${c.title}`, callback_data: `adm:del_ch:${idx}` }]);
        });
      }
      kbRows.push([{ text: '➕ Yangi kanal qo\'shish', callback_data: 'adm:add_ch' }]);
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: chText,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: kbRows }
      });
    } else if (action === 'add_ch') {
      adminInputState.set(userId, 'await_channel');
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text:
          '📢 Yangi majburiy kanalni yuboring:\n\n' +
          '• Ochiq kanal uchun: <code>@kanal_username</code>\n' +
          '• Yopiq kanal uchun: <code>-1001234567890 | Kanal nomi | https://t.me/+havola</code>',
        parse_mode: 'HTML',
        reply_markup: { keyboard: [[{ text: '❌ Bekor qilish' }]], resize_keyboard: true, one_time_keyboard: true }
      });
    } else if (action.startsWith('del_ch:')) {
      const idx = Number.parseInt(action.slice(7), 10);
      const settings = await getSettings();
      const chs = settings.channels || [];
      if (Number.isInteger(idx) && idx >= 0 && idx < chs.length) {
        const removed = chs.splice(idx, 1)[0];
        await collections.settings.updateOne({ _id: 'global' }, { $set: { channels: chs } });
        await tgApi('sendMessage', {
          chat_id: query.message.chat.id,
          text: `🗑 Kanal o'chirildi: <b>${escapeHtml(removed.title)}</b>`,
          parse_mode: 'HTML'
        });
      }
    }
    return;
  }

  // Ovoz berish
  if (data.startsWith('vote:') && CONFIG.ENABLE_VOTING) {
    const numStr = data.slice(5);
    if (!/^\d{1,10}$/.test(numStr)) return;
    const targetNum = Number.parseInt(numStr, 10);

    if (processingVotes.has(userId)) return;
    processingVotes.add(userId);

    try {
      if (isRateLimited(userId)) {
        await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⏳ Sekinroq bosing.' });
        return;
      }

      const missing = await getMissingChannels(userId);
      if (missing.length > 0) {
        await tgApi('answerCallbackQuery', {
          callback_query_id: query.id,
          text: '⚠️ Ovoz berish uchun avval kanalga obuna bo\'ling!',
          show_alert: true
        });
        return;
      }

      const existingVote = await collections.votes.findOne({ voterId: userId });
      if (existingVote) {
        await tgApi('answerCallbackQuery', {
          callback_query_id: query.id,
          text: `Siz allaqachon №${existingVote.participantNumber} ga ovoz bergansiz!`,
          show_alert: true
        });
        return;
      }

      await collections.votes.insertOne({
        voterId: userId,
        participantNumber: targetNum,
        votedAt: new Date()
      });

      const newCount = await getParticipantTotalVotes(targetNum);
      await tgApi('answerCallbackQuery', {
        callback_query_id: query.id,
        text: `❤️ №${targetNum} ga ovozingiz qabul qilindi!`
      });

      if (query.message) {
        await tgApi('editMessageReplyMarkup', {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          reply_markup: getVoteKeyboard(targetNum, newCount)
        }).catch(() => {});
      }
    } finally {
      processingVotes.delete(userId);
    }
    return;
  }

  // Moderatsiya
  if (data.startsWith('mod_approve:') || data.startsWith('mod_reject:')) {
    if (!isAdmin(userId)) {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⛔ Ruxsat yo\'q!', show_alert: true });
      return;
    }

    const isApprove = data.startsWith('mod_approve:');
    const targetStr = data.split(':')[1] ?? '';
    if (!/^\d{1,20}$/.test(targetStr)) return;
    const targetId = Number.parseInt(targetStr, 10);

    const entry = await collections.pending.findOneAndDelete({ userId: targetId });
    if (!entry) {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⚠️ Bu ariza allaqachon ko\'rib chiqilgan.', show_alert: true });
      return;
    }

    if (isApprove) {
      try {
        let assignedNum;
        if (entry.isReupload) {
          const existing = await collections.participants.findOne({ userId: entry.userId });
          if (!existing) throw new Error('Avvalgi ishtirokchi topilmadi');
          assignedNum = await replaceParticipantVideoInGroup(existing, entry);
        } else {
          assignedNum = await publishVideoToGroup(entry);
        }
        await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: `✅ Tasdiqlandi (№${assignedNum})` });
        if (query.message) {
          await tgApi('editMessageCaption', {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            caption: `✅ <b>Tasdiqlandi — №${assignedNum}</b>\n👤 ${escapeHtml(entry.name)}`,
            parse_mode: 'HTML'
          }).catch(() => {});
        }
        await tgApi('sendMessage', {
          chat_id: entry.userId,
          text: entry.isReupload
            ? `✅ Qayta yuklangan videongiz tasdiqlandi va guruhda <b>№${assignedNum}</b> o'rniga joylandi!`
            : `🎉 Videongiz tasdiqlandi va guruhga <b>№${assignedNum}</b> raqami bilan joylandi!`,
          parse_mode: 'HTML'
        }).catch(() => {});
      } catch (err) {
        await collections.pending.insertOne(entry).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '❌ Guruhga yuborishda xatolik!', show_alert: true });
      }
    } else {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '❌ Rad etildi' });
      if (query.message) {
        await tgApi('editMessageCaption', {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          caption: `❌ <b>Rad etildi</b>\n👤 ${escapeHtml(entry.name)}`,
          parse_mode: 'HTML'
        }).catch(() => {});
      }
      await tgApi('sendMessage', {
        chat_id: entry.userId,
        text: '❌ Kechirasiz, videongiz admin tomonidan rad etildi. Qoidalarga mos boshqa video yuborishingiz mumkin.'
      }).catch(() => {});
    }
  }
}

// -------------------- VEB ADMIN PANEL (XAVFSIZ SESSIYA) --------------------
function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function readFormBody(req, maxBytes = 32768) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
  });
}

function renderLoginPage(errorMsg = '') {
  return `<!doctype html>
<html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin Panel — Kirish</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1e293b;padding:28px;border-radius:14px;width:100%;max-width:360px;box-shadow:0 10px 30px rgba(0,0,0,.35)}
h1{font-size:20px;margin:0 0 16px}
input{width:100%;box-sizing:border-box;padding:11px 12px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;margin-bottom:12px;font-size:15px}
button{width:100%;padding:11px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;font-size:15px;cursor:pointer}
.err{background:#7f1d1d;color:#fecaca;padding:8px 10px;border-radius:8px;font-size:13px;margin-bottom:12px}
</style></head><body>
<form class="card" method="POST" action="/admin/login">
<h1>⚙️ Video Bot Admin</h1>
${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ''}
<input type="password" name="password" placeholder="Admin parol" required autofocus>
<button type="submit">Kirish</button>
</form></body></html>`;
}

async function renderVideoDetailPage(num) {
  const p = await collections.participants.findOne({ number: num });
  if (!p) {
    return `<!doctype html><html lang="uz"><head><meta charset="utf-8"><title>Topilmadi</title></head><body style="background:#0f172a;color:#fff;font-family:sans-serif;padding:40px"><p>Ishtirokchi topilmadi.</p><a href="/admin" style="color:#60a5fa">⬅️ Orqaga</a></body></html>`;
  }
  const [voteCount, evals] = await Promise.all([
    getParticipantTotalVotes(p.number, p),
    collections.evaluations.find({ participantNumber: p.number }).sort({ evaluatedAt: -1 }).toArray()
  ]);

  const evalsHtml = evals.length
    ? evals.map((ev) => `
      <div style="background:#0f172a;padding:12px;border-radius:8px;margin-bottom:8px;border:1px solid #334155">
        <div><b>👤 ${escapeHtml(ev.evaluatorName)}</b> — ⭐ <b>${escapeHtml(ev.score)}</b></div>
        <div style="color:#cbd5e1;margin-top:4px">${escapeHtml(ev.reason)}</div>
      </div>`).join('')
    : '<p style="color:#94a3b8">Hozircha baholanmagan.</p>';

  return `<!doctype html>
<html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>№${p.number} — ${escapeHtml(p.name)}</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}
.wrap{max-width:820px;margin:0 auto}
.panel{background:#1e293b;padding:20px;border-radius:12px;margin-bottom:18px}
input,textarea{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;margin-bottom:10px;font-family:inherit}
button,.btn{padding:10px 16px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;cursor:pointer;text-decoration:none;display:inline-block}
</style></head><body>
<div class="wrap">
  <p><a href="/admin" style="color:#60a5fa;text-decoration:none">⬅️ Admin panelga qaytish</a></p>
  <div class="panel">
    <h1 style="margin:0 0 8px;font-size:22px">🎬 Ishtirokchi №${p.number} — ${escapeHtml(p.name)} ${p.username ? '(@' + escapeHtml(p.username) + ')' : ''}</h1>
    <p style="color:#94a3b8;margin:0 0 14px">User ID: <code>${p.userId}</code> | ❤️ Ovozlar: <b>${voteCount}</b> | 🔄 Qayta yuklash: <b>${p.reuploadCount ?? 0}/${CONFIG.MAX_REUPLOADS}</b></p>
    ${p.caption ? `<p style="background:#0f172a;padding:10px;border-radius:8px">💬 ${escapeHtml(p.caption)}</p>` : ''}
    <video controls playsinline style="width:100%;max-height:480px;border-radius:10px;background:#000" src="/admin/video-stream/${p.number}"></video>
    <p style="font-size:12px;color:#94a3b8;margin-top:8px">Agar video 20 MB dan katta bo'lsa va brauzerda ochilmasa, pastdagi tugma orqali Telegramga yuboring:</p>
    <form method="POST" action="/admin/send-video" style="margin:0">
      <input type="hidden" name="number" value="${p.number}">
      <button type="submit" style="background:#16a34a">📲 Videoni Telegramga yuborish</button>
    </form>
  </div>

  <div class="panel">
    <h2 style="margin:0 0 12px;font-size:17px">📝 Baholash va sabab yozish</h2>
    <form method="POST" action="/admin/evaluate">
      <input type="hidden" name="number" value="${p.number}">
      <input type="text" name="evaluatorName" placeholder="Baholovchi ismi (masalan: Hakam Alisher)" required>
      <input type="text" name="score" placeholder="Baho / Ball (masalan: 9/10)" required>
      <textarea name="reason" rows="3" placeholder="Nega bunday baholaganingiz sababi..." required></textarea>
      <button type="submit">💾 Bahoni saqlash va ishtirokchiga yuborish</button>
    </form>
    <h3 style="margin:18px 0 10px;font-size:15px">Oldingi baholar</h3>
    ${evalsHtml}
  </div>
</div></body></html>`;
}

async function renderAdminDashboard(topFilter = 0) {
  const settings = await getSettings();
  const limit = [32, 16, 8, 4, 2, 1].includes(topFilter) ? topFilter : 500;
  const list = await getTopParticipants(limit);
  const totalCount = await collections.participants.countDocuments();
  const [liveVotesCount, restoredAgg] = await Promise.all([
    collections.votes.countDocuments(),
    collections.participants.aggregate([
      { $group: { _id: null, total: { $sum: { $ifNull: ['$restoredVotes', 0] } } } }
    ]).toArray()
  ]);
  const totalVotes = liveVotesCount + (restoredAgg[0]?.total || 0);
  const pendingCount = await collections.pending.countDocuments();
  const evalCount = await collections.evaluations.countDocuments();

  const channels = settings.channels || [];
  const channelsHtml = channels.map((c, idx) => `
    <tr>
      <td><b>${escapeHtml(c.title)}</b></td>
      <td><code>${escapeHtml(c.id)}</code></td>
      <td><a href="${escapeHtml(c.url)}" target="_blank" style="color:#60a5fa">${escapeHtml(c.url)}</a></td>
      <td>
        <form method="POST" action="/admin/channels/delete" style="margin:0">
          <input type="hidden" name="idx" value="${idx}">
          <button type="submit" class="btn-sm btn-danger">O'chirish</button>
        </form>
      </td>
    </tr>`).join('');

  const filterButtons = [
    { label: 'Barchasi', val: 0 },
    { label: 'Top-32', val: 32 },
    { label: 'Top-16', val: 16 },
    { label: 'Top-8', val: 8 },
    { label: 'Top-4', val: 4 },
    { label: 'Top-2', val: 2 },
    { label: '👑 Top-1', val: 1 }
  ].map((b) => {
    const active = topFilter === b.val ? 'background:#2563eb;color:#fff' : 'background:#334155;color:#cbd5e1';
    const href = b.val ? `/admin?top=${b.val}` : '/admin';
    return `<a class="btn-sm" style="${active};text-decoration:none;border-radius:6px" href="${href}">${b.label}</a>`;
  }).join(' ');

  const rowsHtml = list.map((p, idx) => {
    const evalSummary = p.evaluations.length
      ? p.evaluations.map((e) => `<b>${escapeHtml(e.evaluatorName)}</b> (${escapeHtml(e.score)}): ${escapeHtml(e.reason.slice(0, 60))}`).join('<br>')
      : '<span style="color:#64748b">Baholanmagan</span>';
    return `
    <tr>
      <td>${topFilter ? `<b>#${idx + 1}</b> · ` : ''}<b>№${p.number}</b></td>
      <td>${escapeHtml(p.name)}</td>
      <td>${p.username ? '@' + escapeHtml(p.username) : '—'}</td>
      <td>❤️ ${p.votes}</td>
      <td>${p.reuploadCount}/${CONFIG.MAX_REUPLOADS}</td>
      <td style="font-size:12px;max-width:220px">${evalSummary}</td>
      <td style="white-space:nowrap">
        <a class="btn-sm" style="background:#0284c7;color:#fff;text-decoration:none;border-radius:6px" href="/admin/video/${p.number}">📹 Video / Baho</a>
        <form method="POST" action="/admin/reset" style="display:inline;margin:0 0 0 4px">
          <input type="hidden" name="userId" value="${p.userId}">
          <button type="submit" class="btn-sm">Tozalash</button>
        </form>
      </td>
    </tr>`;
  }).join('');

  return `<!doctype html>
<html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin Panel — Video Limit Bot</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}
.wrap{max-width:1100px;margin:0 auto}
.top{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:20px}
.stat{background:#1e293b;padding:16px;border-radius:12px}
.stat b{font-size:24px;display:block;margin-top:4px;color:#fff}
.panel{background:#1e293b;padding:18px;border-radius:12px;margin-bottom:20px}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end}
label{font-size:13px;color:#94a3b8;display:block;margin-bottom:4px}
input[type=number]{padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;width:130px}
button,.btn{padding:9px 14px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;cursor:pointer;text-decoration:none;font-size:14px}
.btn-danger{background:#dc2626}.btn-ok{background:#16a34a}.btn-sm{padding:6px 10px;font-size:12px;background:#475569;color:#fff;border:0;border-radius:6px;cursor:pointer}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{padding:10px;border-bottom:1px solid #334155;text-align:left;vertical-align:top}
th{color:#94a3b8;font-weight:600}
</style></head><body>
<div class="wrap">
  <div class="top">
    <h1 style="margin:0;font-size:22px">⚙️ Video Limit Bot (${botUsername ? '@' + escapeHtml(botUsername) : 'Bot'})</h1>
    <div style="display:flex;gap:8px">
      <a class="btn" style="background:#16a34a" href="/admin/restore-votes">🔄 Ovozlarni tiklash</a>
      <a class="btn" style="background:#0284c7" href="/admin/backup.json">💾 Backup (JSON)</a>
      <a class="btn" href="/admin/export.csv">📥 CSV yuklash</a>
      <form method="POST" action="/admin/logout" style="margin:0"><button class="btn-sm" type="submit">Chiqish</button></form>
    </div>
  </div>

  <div class="grid">
    <div class="stat">Qabul holati<b>${settings.isOpen ? '🟢 Ochiq' : '🔴 Yopiq'}</b></div>
    <div class="stat">Texnik ishlar<b>${settings.maintenanceMode ? '🟡 Yoqilgan' : '⚪️ O\'chirilgan'}</b></div>
    <div class="stat">Qatnashchilar<b>${totalCount} ta</b></div>
    <div class="stat">Jami ovozlar<b>${totalVotes} ta</b></div>
    <div class="stat">Baholashlar<b>${evalCount} ta</b></div>
    <div class="stat">Kutayotganlar<b>${pendingCount} ta</b></div>
  </div>

  <div class="panel">
    <h2 style="margin:0 0 12px;font-size:16px">📏 Video cheklovlari va holat</h2>
    <div class="row">
      <form method="POST" action="/admin/settings" class="row">
        <div>
          <label>Maksimal hajm (MB)</label>
          <input type="number" name="maxSizeMb" min="1" max="2000" value="${settings.maxSizeMb}" required>
        </div>
        <div>
          <label>Maksimal davomiylik (soniya)</label>
          <input type="number" name="maxDurationSec" min="5" max="3600" value="${settings.maxDurationSec}" required>
        </div>
        <button type="submit">💾 Saqlash</button>
      </form>
      <form method="POST" action="/admin/toggle" style="margin:0">
        <button type="submit" class="${settings.isOpen ? 'btn-danger' : 'btn-ok'}">
          ${settings.isOpen ? '🔴 Qabulni yopish' : '🟢 Qabulni ochish'}
        </button>
      </form>
      <form method="POST" action="/admin/maintenance" style="margin:0">
        <button type="submit" class="${settings.maintenanceMode ? 'btn-ok' : 'btn-danger'}" style="${settings.maintenanceMode ? '' : 'background:#d97706'}">
          ${settings.maintenanceMode ? '✅ Texnik ishlarni o'chirish' : '🛠 Texnik ishlarni yoqish'}
        </button>
      </form>
    </div>
  </div>

  <div class="panel">
    <h2 style="margin:0 0 10px;font-size:16px">📣 Barchaga xabar yuborish (Broadcast)</h2>
    <form method="POST" action="/admin/broadcast">
      <textarea name="message" rows="3" placeholder="Barcha foydalanuvchilarga yuboriladigan xabar (HTML ruxsat: &lt;b&gt;qalin&lt;/b&gt;)..." required style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;margin-bottom:10px;font-family:inherit"></textarea>
      <button type="submit" class="btn-ok">📨 Hammaga yuborish</button>
    </form>
  </div>

  <div class="panel" style="overflow-x:auto">
    <h2 style="margin:0 0 12px;font-size:16px">📢 Majburiy obuna kanallari</h2>
    <form method="POST" action="/admin/channels/add" class="row" style="margin-bottom:14px">
      <div>
        <label>Kanal ID yoki @username</label>
        <input type="text" name="id" placeholder="@kanal yoki -100..." required style="padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;width:190px">
      </div>
      <div>
        <label>Kanal nomi</label>
        <input type="text" name="title" placeholder="Asosiy kanal" style="padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;width:170px">
      </div>
      <div>
        <label>Havola (ixtiyoriy, @ bo'lsa)</label>
        <input type="text" name="url" placeholder="https://t.me/..." style="padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;width:210px">
      </div>
      <button type="submit">➕ Qo'shish</button>
    </form>
    <table>
      <thead><tr><th>Nomi</th><th>ID</th><th>Havola</th><th>Amal</th></tr></thead>
      <tbody>${channelsHtml || '<tr><td colspan="4">Majburiy kanal qo\'shilmagan</td></tr>'}</tbody>
    </table>
  </div>

  <div class="panel" style="overflow-x:auto">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px">
      <h2 style="margin:0;font-size:16px">👥 Qatnashchilar va reyting (${topFilter ? 'Top-' + topFilter : 'Barchasi'})</h2>
      <div style="display:flex;gap:6px;flex-wrap:wrap">${filterButtons}</div>
    </div>
    <table>
      <thead><tr><th>№</th><th>Ism</th><th>Username</th><th>Ovoz</th><th>Qayta yuklash</th><th>Baholar</th><th>Amal</th></tr></thead>
      <tbody>${rowsHtml || '<tr><td colspan="7">Hali qatnashchilar yo\'q</td></tr>'}</tbody>
    </table>
  </div>
</div></body></html>`;
}

async function renderRestoreVotesPage(savedMsg = '') {
  const participants = await collections.participants.find({}).sort({ number: 1 }).toArray();
  const voteAgg = await collections.votes.aggregate([
    { $group: { _id: '$participantNumber', count: { $sum: 1 } } }
  ]).toArray();
  const voteMap = new Map(voteAgg.map((v) => [v._id, v.count]));

  const rowsHtml = participants.map((p) => {
    const live = voteMap.get(p.number) ?? 0;
    const total = Number(p.restoredVotes || 0) + live;
    return `
    <tr>
      <td><b>№${p.number}</b></td>
      <td>${escapeHtml(p.name)} ${p.username ? '(@' + escapeHtml(p.username) + ')' : ''}</td>
      <td>${live}</td>
      <td><input type="number" min="0" name="v_${p.number}" value="${total}" style="width:90px;padding:6px 8px;border-radius:6px;border:1px solid #334155;background:#0f172a;color:#fff"></td>
    </tr>`;
  }).join('');

  return `<!doctype html>
<html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ovozlarni tiklash — Admin Panel</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}
.wrap{max-width:860px;margin:0 auto}
.panel{background:#1e293b;padding:20px;border-radius:12px;margin-bottom:18px}
textarea{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;font-family:monospace}
button{padding:10px 18px;border:0;border-radius:8px;background:#16a34a;color:#fff;font-weight:600;cursor:pointer;font-size:14px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{padding:8px 10px;border-bottom:1px solid #334155;text-align:left}
th{color:#94a3b8}
.ok{background:#14532d;color:#bbf7d0;padding:10px 14px;border-radius:8px;margin-bottom:14px}
</style></head><body>
<div class="wrap">
  <p><a href="/admin" style="color:#60a5fa;text-decoration:none">⬅️ Admin panelga qaytish</a></p>
  <h1 style="margin:0 0 12px;font-size:22px">🔄 Ovozlarni tiklash (${participants.length} ta ishtirokchi)</h1>
  ${savedMsg ? `<div class="ok">${escapeHtml(savedMsg)}</div>` : ''}

  <div class="panel">
    <h2 style="margin:0 0 8px;font-size:16px">⚡ Tezkor matn orqali kiritish</h2>
    <p style="color:#94a3b8;font-size:13px;margin:0 0 10px">Har bir qatorga <code>raqam ovoz_soni</code> ko'rinishida yozing (masalan: <code>1 45</code> yoki <code>14: 32</code>).</p>
    <form method="POST" action="/admin/restore-votes">
      <textarea name="bulk" rows="6" placeholder="1 45&#10;2 19&#10;3 64"></textarea>
      <div style="margin-top:10px">
        <button type="submit">💾 Matndan tiklash</button>
      </div>
    </form>
  </div>

  <div class="panel" style="overflow-x:auto">
    <h2 style="margin:0 0 10px;font-size:16px">📋 Jadval orqali barchasini tahrirlash</h2>
    <form method="POST" action="/admin/restore-votes">
      <table>
        <thead><tr><th>№</th><th>Ishtirokchi</th><th>Yangi (live)</th><th>Jami ovoz</th></tr></thead>
        <tbody>${rowsHtml || '<tr><td colspan="4">Ishtirokchilar topilmadi</td></tr>'}</tbody>
      </table>
      <div style="margin-top:14px">
        <button type="submit">💾 Barcha ovozlarni saqlash</button>
      </div>
    </form>
  </div>
</div></body></html>`;
}

// -------------------- HTTP SERVER (RENDER.COM + WEB ADMIN) --------------------
const startedAt = Date.now();
let httpServer = null;

function startHttpServer() {
  httpServer = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', 'http://localhost');
      const urlPath = parsedUrl.pathname;

      // Health check (Render.com)
      if (req.method === 'GET' && (urlPath === '/' || urlPath === '/health')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          status: 'running',
          bot: botUsername ? `@${botUsername}` : 'starting',
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
        }));
        return;
      }

      // Admin login
      if (req.method === 'POST' && urlPath === '/admin/login') {
        const form = await readFormBody(req);
        const pass = form.get('password') || '';
        const a = Buffer.from(pass);
        const b = Buffer.from(CONFIG.ADMIN_PASSWORD);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          const token = signToken({ admin: true, exp: Date.now() + 24 * 3600 * 1000 });
          res.writeHead(302, {
            Location: '/admin',
            'Set-Cookie': `adm_sess=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400`
          });
          res.end();
          return;
        }
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderLoginPage('Parol noto\'g\'ri!'));
        return;
      }

      if (req.method === 'POST' && urlPath === '/admin/logout') {
        res.writeHead(302, {
          Location: '/admin',
          'Set-Cookie': 'adm_sess=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'
        });
        res.end();
        return;
      }

      // Admin auth check
      if (urlPath.startsWith('/admin')) {
        const cookies = parseCookies(req);
        const sess = verifyToken(cookies.adm_sess);
        if (!sess) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderLoginPage());
          return;
        }

        if (req.method === 'GET' && urlPath === '/admin') {
          const topFilter = Number.parseInt(parsedUrl.searchParams.get('top') || '0', 10) || 0;
          const html = await renderAdminDashboard(topFilter);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(html);
          return;
        }

        if (req.method === 'GET' && urlPath.startsWith('/admin/video/')) {
          const num = Number.parseInt(urlPath.slice(13), 10);
          if (!Number.isInteger(num) || num < 1) {
            res.writeHead(400);
            res.end('Bad Request');
            return;
          }
          const html = await renderVideoDetailPage(num);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(html);
          return;
        }

        if (req.method === 'GET' && urlPath.startsWith('/admin/video-stream/')) {
          const num = Number.parseInt(urlPath.slice(20), 10);
          const p = Number.isInteger(num) ? await collections.participants.findOne({ number: num }) : null;
          if (!p) {
            res.writeHead(404);
            res.end('Not Found');
            return;
          }
          try {
            const fileInfo = await tgApi('getFile', { file_id: p.fileId });
            const tgRes = await fetch(`https://api.telegram.org/file/bot${CONFIG.BOT_TOKEN}/${fileInfo.file_path}`, {
              signal: AbortSignal.timeout(30000)
            });
            if (!tgRes.ok) throw new Error('Stream failed');
            const buf = Buffer.from(await tgRes.arrayBuffer());
            res.writeHead(200, {
              'Content-Type': 'video/mp4',
              'Content-Length': buf.length,
              'Cache-Control': 'no-store'
            });
            res.end(buf);
          } catch {
            res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Video 20 MB dan katta yoki Telegram orqali ko\'rish kerak.');
          }
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/send-video') {
          const form = await readFormBody(req);
          const num = Number.parseInt(form.get('number') || '', 10);
          if (Number.isInteger(num) && num > 0 && CONFIG.ADMIN_IDS.length > 0) {
            await sendParticipantVideoToAdmin(CONFIG.ADMIN_IDS[0], num).catch(() => {});
          }
          res.writeHead(302, { Location: `/admin/video/${num}` });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/evaluate') {
          const form = await readFormBody(req);
          const num = Number.parseInt(form.get('number') || '', 10);
          const evaluatorName = (form.get('evaluatorName') || 'Admin').trim().slice(0, 64);
          const score = (form.get('score') || '').trim().slice(0, 40);
          const reason = (form.get('reason') || '').trim().slice(0, 1000);
          const p = Number.isInteger(num) ? await collections.participants.findOne({ number: num }) : null;

          if (p && score && reason) {
            const evaluatorId = `web:${evaluatorName.toLowerCase()}`;
            await collections.evaluations.updateOne(
              { participantNumber: p.number, evaluatorId },
              {
                $set: {
                  participantNumber: p.number,
                  evaluatorId,
                  evaluatorName,
                  score,
                  reason,
                  evaluatedAt: new Date()
                }
              },
              { upsert: true }
            );

            await tgApi('sendMessage', {
              chat_id: p.userId,
              text:
                `📝 <b>Sizning №${p.number} videongiz baholandi!</b>\n\n` +
                `👤 Baholovchi: <b>${escapeHtml(evaluatorName)}</b>\n` +
                `⭐ Baho: <b>${escapeHtml(score)}</b>\n` +
                `💬 Nega bunday baholandi:\n<i>${escapeHtml(reason)}</i>`,
              parse_mode: 'HTML'
            }).catch(() => {});
          }
          res.writeHead(302, { Location: `/admin/video/${num}` });
          res.end();
          return;
        }

        if (req.method === 'GET' && urlPath === '/admin/restore-votes') {
          const msg = parsedUrl.searchParams.get('saved') ? `✅ ${parsedUrl.searchParams.get('saved')} ta ishtirokchi ovozi saqlandi!` : '';
          const html = await renderRestoreVotesPage(msg);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(html);
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/restore-votes') {
          const form = await readFormBody(req, 131072);
          const bulk = (form.get('bulk') || '').trim();
          const voteAgg = await collections.votes.aggregate([
            { $group: { _id: '$participantNumber', count: { $sum: 1 } } }
          ]).toArray();
          const voteMap = new Map(voteAgg.map((v) => [v._id, v.count]));
          const updates = [];

          if (bulk) {
            for (const line of bulk.split(/\r?\n/)) {
              const m = line.trim().match(/^#?№?(\d+)\s*[:\-\s]\s*(\d+)$/);
              if (!m) continue;
              const num = Number.parseInt(m[1], 10);
              const total = Number.parseInt(m[2], 10);
              if (Number.isInteger(num) && num >= 1 && Number.isInteger(total) && total >= 0) {
                updates.push([num, total]);
              }
            }
          } else {
            for (const [k, v] of form.entries()) {
              if (!k.startsWith('v_')) continue;
              const num = Number.parseInt(k.slice(2), 10);
              const total = Number.parseInt(v, 10);
              if (Number.isInteger(num) && num >= 1 && Number.isInteger(total) && total >= 0) {
                updates.push([num, total]);
              }
            }
          }

          let savedCount = 0;
          for (const [num, total] of updates) {
            const p = await collections.participants.findOne({ number: num });
            if (!p) continue;
            const live = voteMap.get(num) ?? 0;
            const restoredVotes = Math.max(0, total - live);
            await collections.participants.updateOne({ number: num }, { $set: { restoredVotes } });
            if (p.groupMessageId && CONFIG.GROUP_ID && CONFIG.ENABLE_VOTING) {
              await tgApi('editMessageReplyMarkup', {
                chat_id: CONFIG.GROUP_ID,
                message_id: p.groupMessageId,
                reply_markup: getVoteKeyboard(num, restoredVotes + live)
              }).catch(() => {});
            }
            savedCount += 1;
          }

          res.writeHead(302, { Location: `/admin/restore-votes?saved=${savedCount}` });
          res.end();
          return;
        }

        if (req.method === 'GET' && urlPath === '/admin/backup.json') {
          const { jsonString } = await createDatabaseBackupPayload();
          const dateStamp = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date());
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="backup_${dateStamp}.json"`
          });
          res.end(jsonString);
          return;
        }

        if (req.method === 'GET' && urlPath === '/admin/export.csv') {
          const list = await getTopParticipants(5000);
          let csv = 'Raqam,Ism,Username,UserID,Ovozlar,QaytaYuklash,Baholar\n';
          for (const p of list) {
            const safeName = `"${String(p.name).replaceAll('"', '""')}"`;
            const evalStr = p.evaluations.map((e) => `${e.evaluatorName} (${e.score}): ${e.reason}`).join(' | ');
            const safeEval = `"${evalStr.replaceAll('"', '""')}"`;
            csv += `${p.number},${safeName},${p.username || ''},${p.userId},${p.votes},${p.reuploadCount},${safeEval}\n`;
          }
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="participants.csv"'
          });
          res.end(csv);
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/settings') {
          const form = await readFormBody(req);
          const mb = Number.parseInt(form.get('maxSizeMb') || '', 10);
          const sec = Number.parseInt(form.get('maxDurationSec') || '', 10);
          if (Number.isInteger(mb) && mb >= 1 && mb <= 2000 && Number.isInteger(sec) && sec >= 5 && sec <= 3600) {
            await collections.settings.updateOne({ _id: 'global' }, { $set: { maxSizeMb: mb, maxDurationSec: sec } });
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/broadcast') {
          const form = await readFormBody(req, 65536);
          const message = (form.get('message') || '').trim();
          if (message) {
            const adminChatId = CONFIG.ADMIN_IDS.length > 0 ? CONFIG.ADMIN_IDS[0] : null;
            runBroadcastText(message, adminChatId).catch((e) => console.error('Veb broadcast xatolik:', e.message));
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/maintenance') {
          const settings = await getSettings();
          if (!settings.maintenanceMode) {
            await enableMaintenanceMode();
          } else {
            await collections.settings.updateOne({ _id: 'global' }, { $set: { maintenanceMode: false } });
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/toggle') {
          const settings = await getSettings();
          await collections.settings.updateOne({ _id: 'global' }, { $set: { isOpen: !settings.isOpen } });
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/channels/add') {
          const form = await readFormBody(req);
          const rawId = (form.get('id') || '').trim();
          const rawTitle = (form.get('title') || '').trim();
          const rawUrl = (form.get('url') || '').trim();
          const parsedCh = parseChannelInput(`${rawId} | ${rawTitle || rawId} | ${rawUrl}`);
          if (parsedCh) {
            const settings = await getSettings();
            const filtered = (settings.channels || []).filter((c) => c.id !== parsedCh.id);
            filtered.push(parsedCh);
            await collections.settings.updateOne({ _id: 'global' }, { $set: { channels: filtered } });
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/channels/delete') {
          const form = await readFormBody(req);
          const idx = Number.parseInt(form.get('idx') || '', 10);
          const settings = await getSettings();
          const chs = settings.channels || [];
          if (Number.isInteger(idx) && idx >= 0 && idx < chs.length) {
            chs.splice(idx, 1);
            await collections.settings.updateOne({ _id: 'global' }, { $set: { channels: chs } });
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }

        if (req.method === 'POST' && urlPath === '/admin/reset') {
          const form = await readFormBody(req);
          const uidStr = form.get('userId') || '';
          if (/^\d{1,20}$/.test(uidStr)) {
            const uid = Number.parseInt(uidStr, 10);
            const p = await collections.participants.findOne({ userId: uid });
            await collections.participants.deleteOne({ userId: uid });
            await collections.pending.deleteOne({ userId: uid });
            if (p) {
              await collections.evaluations.deleteMany({ participantNumber: p.number });
            }
          }
          res.writeHead(302, { Location: '/admin' });
          res.end();
          return;
        }
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      console.error('HTTP xatolik:', err.message);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  });

  httpServer.listen(CONFIG.PORT, '0.0.0.0', () => {
    console.log(`🌐 HTTP server va Veb Admin Panel port ${CONFIG.PORT} da ishga tushdi`);
  });
}

// -------------------- LONG POLLING --------------------
let offset = 0;
let isRunning = true;

async function processUpdate(update) {
  try {
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
    } else if (update.message) {
      const type = update.message.chat?.type;
      if (type === 'private') {
        await handlePrivateMessage(update.message);
      } else if (type === 'group' || type === 'supergroup') {
        await handleGroupMessage(update.message);
      }
    }
  } catch (err) {
    console.error('Update qayta ishlashda xatolik:', err.message);
  }
}

async function main() {
  if (!CONFIG.BOT_TOKEN) {
    console.error('❌ BOT_TOKEN kiritilmagan!');
    process.exit(1);
  }

  await initMongo();
  startHttpServer();
  startBackupScheduler();

  const me = await tgApi('getMe', {});
  botUsername = me.username || '';
  console.log(`✅ Bot ishga tushdi: @${botUsername} (Node.js ${process.version})`);

  while (isRunning) {
    try {
      const updates = await tgApi('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query']
      }, 35000);

      for (const upd of updates) {
        offset = upd.update_id + 1;
        await processUpdate(upd);
      }
    } catch (err) {
      console.error('Polling xatoligi:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function shutdown() {
  isRunning = false;
  if (httpServer) httpServer.close();
  if (mongoClient) await mongoClient.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error('❌ Ishga tushishda xatolik:', err.message);
  process.exit(1);
});
