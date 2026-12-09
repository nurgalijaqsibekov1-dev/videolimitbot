'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

/**
 * Telegram Video Limit & Contest Bot (Node.js 12.22.3+ mos, tashqi kutubxonalarsiz)
 *
 * Imkoniyatlari:
 * 1. Bir nechta kanalga majburiy obuna tekshiruvi (getChatMember)
 * 2. Har bir ishtirokchi faqat 1 ta video yubora oladi
 * 3. Video davomiyligi va hajmi cheklovi
 * 4. Ixtiyoriy admin moderatsiyasi (Tasdiqlash / Rad etish tugmalari)
 * 5. Videolarni guruhga ketma-ket raqamlab tashlash (№1, №2, ...)
 * 6. Inline ovoz berish tizimi (❤️) va /top reytingi
 * 7. Qabulni ochish/yopish (/open, /close)
 * 8. Xavfsizlik: rate-limiting, prototype pollution himoyasi, HTML escaping,
 *    admin huquqlarini qat'iy tekshirish, atomik JSON baza, .env qo'llab-quvvatlash
 */

// -------------------- .ENV YUKLOVCHI (0 kutubxona) --------------------
function loadEnvFile(envPath) {
  try {
    if (!fs.existsSync(envPath)) return;
    const content = fs.readFileSync(envPath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.charAt(0) === '#') continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if ((val.charAt(0) === '"' && val.charAt(val.length - 1) === '"') ||
          (val.charAt(0) === "'" && val.charAt(val.length - 1) === "'")) {
        val = val.slice(1, -1);
      }
      if (key && !Object.prototype.hasOwnProperty.call(process.env, key)) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.error('.env faylini o\'qishda xatolik:', err.message);
  }
}

loadEnvFile(path.join(__dirname, '.env'));

function parseAdminIds(raw) {
  if (!raw) return [123456789];
  return raw
    .split(',')
    .map(function (s) { return parseInt(s.trim(), 10); })
    .filter(function (n) { return !isNaN(n) && n > 0; });
}

// ==================== SOZLAMALAR ====================
const CONFIG = {
  // .env faylidan olinadi (yoki shu yerga yozishingiz mumkin)
  BOT_TOKEN: process.env.BOT_TOKEN || 'BU_YERGA_BOT_TOKEN_YOZING',

  // Majburiy obuna kanallari ro'yxati
  CHANNELS: [
    {
      id: process.env.CHANNEL_ID || '@KANAL_USERNAME',
      url: process.env.CHANNEL_URL || 'https://t.me/KANAL_USERNAME',
      title: process.env.CHANNEL_TITLE || 'Asosiy kanal'
    }
  ],

  // Videolar raqamlab tashlanadigan guruh ID si
  GROUP_ID: process.env.GROUP_ID || '-1001234567890',

  // Adminlarning Telegram user ID lari
  ADMIN_IDS: parseAdminIds(process.env.ADMIN_IDS),

  // true bo'lsa, video guruhga chiqishidan oldin admin tasdiqlashi kerak bo'ladi
  REQUIRE_ADMIN_APPROVAL: process.env.REQUIRE_ADMIN_APPROVAL === 'true',

  // Inline ovoz berish tugmasini yoqish (true / false)
  ENABLE_VOTING: process.env.ENABLE_VOTING !== 'false',

  // Video cheklovlari
  MAX_VIDEO_DURATION_SEC: parseInt(process.env.MAX_VIDEO_DURATION_SEC || '120', 10),
  MAX_VIDEO_SIZE_MB: parseInt(process.env.MAX_VIDEO_SIZE_MB || '50', 10),

  // Guruhga to'g'ridan-to'g'ri tashlangan videolarni o'chirish
  DELETE_DIRECT_GROUP_VIDEOS: process.env.DELETE_DIRECT_GROUP_VIDEOS !== 'false',

  // Rate limit (bir foydalanuvchi uchun so'rovlar orasidagi minimal vaqt, ms)
  RATE_LIMIT_MS: 1200,

  // Render.com va boshqa hostinglar uchun HTTP port
  PORT: parseInt(process.env.PORT || '3000', 10),

  // Ma'lumotlar bazasi fayli
  DB_FILE: path.join(__dirname, 'db.json')
};
// ====================================================

let botUsername = '';
const processingUsers = new Set();
const processingVotes = new Set();
const userLastAction = new Map();

// -------------------- XAVFSIZ OB'EKT YORDAMCHILARI --------------------
function hasOwn(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

function isValidNumericId(val) {
  return typeof val === 'string' && /^\d{1,20}$/.test(val);
}

function isRateLimited(userId) {
  const key = String(userId);
  const now = Date.now();
  const last = userLastAction.get(key) || 0;
  if (now - last < CONFIG.RATE_LIMIT_MS) {
    return true;
  }
  userLastAction.set(key, now);

  // Xotira to'lib ketmasligi uchun vaqti-vaqti bilan tozalash
  if (userLastAction.size > 5000) {
    userLastAction.forEach(function (ts, k) {
      if (now - ts > 60000) {
        userLastAction.delete(k);
      }
    });
  }
  return false;
}

// -------------------- MA'LUMOTLAR BAZASI --------------------
function loadDb() {
  const defaults = {
    isOpen: true,
    counter: 0,
    participants: {},
    pending: {},
    votes: {}
  };

  try {
    if (fs.existsSync(CONFIG.DB_FILE)) {
      const raw = fs.readFileSync(CONFIG.DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        isOpen: typeof parsed.isOpen === 'boolean' ? parsed.isOpen : true,
        counter: typeof parsed.counter === 'number' && parsed.counter >= 0 ? parsed.counter : 0,
        participants: parsed.participants && typeof parsed.participants === 'object' ? parsed.participants : {},
        pending: parsed.pending && typeof parsed.pending === 'object' ? parsed.pending : {},
        votes: parsed.votes && typeof parsed.votes === 'object' ? parsed.votes : {}
      };
    }
  } catch (err) {
    console.error('Bazani o\'qishda xatolik:', err.message);
  }
  return defaults;
}

function saveDb(database) {
  const tmpFile = CONFIG.DB_FILE + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(database, null, 2), 'utf8');
  fs.renameSync(tmpFile, CONFIG.DB_FILE);
}

const db = loadDb();

// -------------------- TELEGRAM API SO'ROVLARI --------------------
function tgApi(method, payload, timeoutMs) {
  const body = JSON.stringify(payload || {});
  const timeout = timeoutMs || 15000;

  return new Promise(function (resolve, reject) {
    const options = {
      hostname: 'api.telegram.org',
      port: 443,
      path: '/bot' + CONFIG.BOT_TOKEN + '/' + method,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    };

    const req = https.request(options, function (res) {
      let data = '';
      res.on('data', function (chunk) {
        data += chunk;
      });
      res.on('end', function () {
        try {
          const json = JSON.parse(data);
          if (json.ok) {
            resolve(json.result);
          } else {
            const err = new Error(json.description || 'Telegram API xatoligi');
            err.errorCode = json.error_code;
            reject(err);
          }
        } catch (parseErr) {
          reject(new Error('JSON parse xatoligi: ' + parseErr.message));
        }
      });
    });

    req.setTimeout(timeout, function () {
      req.abort();
      reject(new Error('So\'rov vaqti tugadi (' + method + ')'));
    });

    req.on('error', function (err) {
      reject(err);
    });

    req.write(body);
    req.end();
  });
}

// -------------------- YORDAMCHI FUNKSIYALAR --------------------
function isAdmin(userId) {
  return typeof userId === 'number' && CONFIG.ADMIN_IDS.indexOf(userId) !== -1;
}

function formatUserName(user) {
  if (!user) return 'Ishtirokchi';
  const first = user.first_name || '';
  const last = user.last_name ? ' ' + user.last_name : '';
  const combined = (first + last).trim();
  return (combined || 'Ishtirokchi').slice(0, 64);
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function getMissingChannels(userId) {
  const missing = [];
  const allowed = ['creator', 'administrator', 'member', 'restricted'];

  for (let i = 0; i < CONFIG.CHANNELS.length; i++) {
    const ch = CONFIG.CHANNELS[i];
    try {
      const member = await tgApi('getChatMember', {
        chat_id: ch.id,
        user_id: userId
      });
      if (allowed.indexOf(member.status) === -1) {
        missing.push(ch);
      }
    } catch (err) {
      console.error('Obuna tekshirishda xatolik (' + ch.id + '):', err.message);
      missing.push(ch);
    }
  }
  return missing;
}

function getSubscribeKeyboard(missingChannels) {
  const list = missingChannels && missingChannels.length > 0 ? missingChannels : CONFIG.CHANNELS;
  const rows = [];
  for (let i = 0; i < list.length; i++) {
    rows.push([{
      text: '📢 ' + (list[i].title || 'Kanalga obuna bo\'lish'),
      url: list[i].url
    }]);
  }
  rows.push([{ text: '✅ Obunani tekshirish', callback_data: 'check_sub' }]);
  return { inline_keyboard: rows };
}

function getVoteKeyboard(participantNumber, voteCount) {
  if (!CONFIG.ENABLE_VOTING) return undefined;
  return {
    inline_keyboard: [
      [{ text: '❤️ Ovoz berish (' + voteCount + ')', callback_data: 'vote:' + participantNumber }]
    ]
  };
}

function countVotesForNumber(num) {
  let count = 0;
  const keys = Object.keys(db.votes);
  for (let i = 0; i < keys.length; i++) {
    if (db.votes[keys[i]] === num) {
      count += 1;
    }
  }
  return count;
}

function buildVideoCaption(num, fullName, username, extraCaption) {
  const unamePart = username ? ' (@' + escapeHtml(username) + ')' : '';
  let caption = '🎬 <b>Ishtirokchi №' + num + '</b>\n';
  caption += '👤 ' + escapeHtml(fullName) + unamePart;

  if (extraCaption && extraCaption.trim()) {
    const safeExtra = extraCaption.trim().slice(0, 500);
    caption += '\n\n💬 ' + escapeHtml(safeExtra);
  }
  return caption;
}

async function publishVideoToGroup(entry) {
  const nextNumber = db.counter + 1;
  const caption = buildVideoCaption(nextNumber, entry.name, entry.username, entry.caption);

  const payload = {
    chat_id: CONFIG.GROUP_ID,
    video: entry.fileId,
    caption: caption,
    parse_mode: 'HTML'
  };
  const kb = getVoteKeyboard(nextNumber, 0);
  if (kb) {
    payload.reply_markup = kb;
  }

  const sentMsg = await tgApi('sendVideo', payload);

  db.counter = nextNumber;
  db.participants[String(entry.userId)] = {
    number: nextNumber,
    userId: entry.userId,
    name: entry.name,
    username: entry.username || null,
    fileId: entry.fileId,
    groupMessageId: sentMsg.message_id,
    submittedAt: new Date().toISOString()
  };
  saveDb(db);

  return nextNumber;
}

// -------------------- LICHKA XABARLARINI QAYTA ISHLASH --------------------
async function handlePrivateMessage(msg) {
  const user = msg.from;
  if (!user || user.is_bot) return;

  const userId = user.id;
  const key = String(userId);
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();

  if (!isAdmin(userId) && isRateLimited(userId)) {
    return;
  }

  // /id buyrug'i
  if (text === '/id') {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: 'Sizning Telegram ID raqamingiz: <code>' + userId + '</code>',
      parse_mode: 'HTML'
    });
    return;
  }

  // Admin buyruqlari
  if (text === '/stats') {
    if (!isAdmin(userId)) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⛔ Bu buyruq faqat adminlar uchun.' });
      return;
    }
    const keys = Object.keys(db.participants);
    const pendingCount = Object.keys(db.pending).length;
    const voteCount = Object.keys(db.votes).length;

    let info = '📊 <b>Tanlov statistikasi</b>\n\n';
    info += '📌 Qabul holati: <b>' + (db.isOpen ? '🟢 Ochiq' : '🔴 Yopiq') + '</b>\n';
    info += '👥 Jami qatnashchilar: <b>' + keys.length + ' ta</b>\n';
    info += '⏳ Tasdiq kutayotganlar: <b>' + pendingCount + ' ta</b>\n';
    info += '❤️ Jami ovozlar: <b>' + voteCount + ' ta</b>\n';
    info += '🔢 Oxirgi tartib raqami: <b>№' + db.counter + '</b>\n';

    if (keys.length > 0) {
      const recent = keys
        .map(function (k) { return db.participants[k]; })
        .sort(function (a, b) { return b.number - a.number; })
        .slice(0, 5);
      info += '\n<b>Oxirgi yuborilganlar:</b>\n';
      for (let i = 0; i < recent.length; i++) {
        const p = recent[i];
        const uname = p.username ? ' (@' + escapeHtml(p.username) + ')' : '';
        info += '• №' + p.number + ' — ' + escapeHtml(p.name) + uname + ' [<code>' + p.userId + '</code>]\n';
      }
    }

    await tgApi('sendMessage', { chat_id: chatId, text: info, parse_mode: 'HTML' });
    return;
  }

  if (text === '/top') {
    if (!isAdmin(userId)) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⛔ Bu buyruq faqat adminlar uchun.' });
      return;
    }
    const keys = Object.keys(db.participants);
    if (keys.length === 0) {
      await tgApi('sendMessage', { chat_id: chatId, text: 'Hali birorta ham ishtirokchi yo\'q.' });
      return;
    }
    const ranked = keys
      .map(function (k) {
        const p = db.participants[k];
        return {
          number: p.number,
          name: p.name,
          username: p.username,
          votes: countVotesForNumber(p.number)
        };
      })
      .sort(function (a, b) { return b.votes - a.votes || a.number - b.number; })
      .slice(0, 10);

    let out = '🏆 <b>Eng ko\'p ovoz olganlar (Top-10)</b>\n\n';
    for (let i = 0; i < ranked.length; i++) {
      const r = ranked[i];
      const uname = r.username ? ' (@' + escapeHtml(r.username) + ')' : '';
      out += (i + 1) + '. <b>№' + r.number + '</b> — ' + escapeHtml(r.name) + uname + ' — ❤️ <b>' + r.votes + '</b>\n';
    }
    await tgApi('sendMessage', { chat_id: chatId, text: out, parse_mode: 'HTML' });
    return;
  }

  if (text === '/close' && isAdmin(userId)) {
    db.isOpen = false;
    saveDb(db);
    await tgApi('sendMessage', { chat_id: chatId, text: '🔴 Video qabul qilish to\'xtatildi.' });
    return;
  }

  if (text === '/open' && isAdmin(userId)) {
    db.isOpen = true;
    saveDb(db);
    await tgApi('sendMessage', { chat_id: chatId, text: '🟢 Video qabul qilish ochildi.' });
    return;
  }

  if (text.indexOf('/reset_user ') === 0 && isAdmin(userId)) {
    const targetId = text.slice('/reset_user '.length).trim();
    if (!isValidNumericId(targetId)) {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Noto\'g\'ri user ID formati. Masalan: <code>/reset_user 123456789</code>', parse_mode: 'HTML' });
      return;
    }
    let changed = false;
    if (hasOwn(db.participants, targetId)) {
      delete db.participants[targetId];
      changed = true;
    }
    if (hasOwn(db.pending, targetId)) {
      delete db.pending[targetId];
      changed = true;
    }
    if (changed) {
      saveDb(db);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '✅ Foydalanuvchi (<code>' + targetId + '</code>) limiti tozalandi.',
        parse_mode: 'HTML'
      });
    } else {
      await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ Bunday ID li qatnashchi topilmadi.' });
    }
    return;
  }

  // /start buyrug'i
  if (text.indexOf('/start') === 0) {
    if (hasOwn(db.participants, key)) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '✅ Siz allaqachon video yuborgansiz!\nSizning guruhdagi tartib raqamingiz: <b>№' + db.participants[key].number + '</b>',
        parse_mode: 'HTML'
      });
      return;
    }

    if (hasOwn(db.pending, key)) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⏳ Videongiz hozirda admin tasdig\'ini kutmoqda.'
      });
      return;
    }

    if (!db.isOpen) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🔴 Hozirda video qabul qilish yakunlangan.'
      });
      return;
    }

    const missing = await getMissingChannels(userId);
    if (missing.length > 0) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '👋 Assalomu alaykum!\n\nVideo yuborish uchun avval quyidagi kanal(lar)ga obuna bo\'ling va «Obunani tekshirish» tugmasini bosing:',
        reply_markup: getSubscribeKeyboard(missing)
      });
      return;
    }

    await tgApi('sendMessage', {
      chat_id: chatId,
      text: '✅ Obuna tasdiqlandi!\n\nEndi menga <b>1 ta video</b> yuboring (maksimal ' + CONFIG.MAX_VIDEO_DURATION_SEC + ' soniya, ' + CONFIG.MAX_VIDEO_SIZE_MB + ' MB gacha).',
      parse_mode: 'HTML'
    });
    return;
  }

  // Video qabul qilish
  if (msg.video) {
    if (processingUsers.has(key)) return;
    processingUsers.add(key);

    try {
      if (!db.isOpen) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '🔴 Video qabul qilish yopilgan.'
        });
        return;
      }

      if (hasOwn(db.participants, key)) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '❌ Har bir ishtirokchi faqat <b>1 ta</b> video yubora oladi.\nSizning tartib raqamingiz: <b>№' + db.participants[key].number + '</b>',
          parse_mode: 'HTML'
        });
        return;
      }

      if (hasOwn(db.pending, key)) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⏳ Siz yuborgan video admin tasdig\'ini kutmoqda. Iltimos, kuting.'
        });
        return;
      }

      // Obuna tekshiruvi
      const missing = await getMissingChannels(userId);
      if (missing.length > 0) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Video qabul qilinmadi!\nAvval kanal(lar)ga obuna bo\'ling, so\'ng videoni qayta yuboring:',
          reply_markup: getSubscribeKeyboard(missing)
        });
        return;
      }

      // Video davomiyligi va hajmi tekshiruvi
      const duration = msg.video.duration || 0;
      const fileSize = msg.video.file_size || 0;
      const maxBytes = CONFIG.MAX_VIDEO_SIZE_MB * 1024 * 1024;

      if (duration > CONFIG.MAX_VIDEO_DURATION_SEC) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Video juda uzun (' + duration + ' soniya). Maksimal ruxsat etilgan davomiylik: <b>' + CONFIG.MAX_VIDEO_DURATION_SEC + ' soniya</b>.',
          parse_mode: 'HTML'
        });
        return;
      }

      if (fileSize > maxBytes) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ Video hajmi juda katta. Maksimal hajm: <b>' + CONFIG.MAX_VIDEO_SIZE_MB + ' MB</b>.',
          parse_mode: 'HTML'
        });
        return;
      }

      const fullName = formatUserName(user);
      const entry = {
        userId: userId,
        name: fullName,
        username: user.username || null,
        fileId: msg.video.file_id,
        caption: msg.caption || '',
        submittedAt: new Date().toISOString()
      };

      if (CONFIG.REQUIRE_ADMIN_APPROVAL) {
        db.pending[key] = entry;
        saveDb(db);

        const modCaption = '🆕 <b>Yangi video tasdiq kutmoqda</b>\n' +
          '👤 ' + escapeHtml(fullName) + (entry.username ? ' (@' + escapeHtml(entry.username) + ')' : '') +
          '\n🆔 <code>' + userId + '</code>' +
          (entry.caption ? '\n\n💬 ' + escapeHtml(entry.caption.slice(0, 400)) : '');

        const modKeyboard = {
          inline_keyboard: [[
            { text: '✅ Tasdiqlash', callback_data: 'mod_approve:' + userId },
            { text: '❌ Rad etish', callback_data: 'mod_reject:' + userId }
          ]]
        };

        for (let i = 0; i < CONFIG.ADMIN_IDS.length; i++) {
          tgApi('sendVideo', {
            chat_id: CONFIG.ADMIN_IDS[i],
            video: entry.fileId,
            caption: modCaption,
            parse_mode: 'HTML',
            reply_markup: modKeyboard
          }).catch(function (e) {
            console.error('Adminga video yuborishda xatolik:', e.message);
          });
        }

        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '⏳ Videongiz adminga yuborildi. Tasdiqlangach guruhga raqamlab joylanadi!'
        });
      } else {
        const assignedNum = await publishVideoToGroup(entry);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '🎉 Videongiz qabul qilindi va guruhga <b>№' + assignedNum + '</b> raqami bilan joylandi!',
          parse_mode: 'HTML'
        });
      }
    } catch (err) {
      console.error('Videoni qayta ishlashda xatolik:', err.message);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ Xatolik yuz berdi. Iltimos, birozdan so\'ng qayta urinib ko\'ring.'
      }).catch(function () {});
    } finally {
      processingUsers.delete(key);
    }
    return;
  }

  // Boshqa turdagi xabarlar
  await tgApi('sendMessage', {
    chat_id: chatId,
    text: '📹 Iltimos, faqat <b>video</b> yuboring (har bir ishtirokchiga 1 ta video limiti mavjud).',
    parse_mode: 'HTML'
  });
}

// -------------------- GURUH XABARLARI --------------------
async function handleGroupMessage(msg) {
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();

  if (text === '/id' || (botUsername && text === '/id@' + botUsername)) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: 'Guruh ID: <code>' + chatId + '</code>',
      parse_mode: 'HTML',
      reply_to_message_id: msg.message_id
    });
    return;
  }

  if (text === '/stats' || (botUsername && text === '/stats@' + botUsername)) {
    if (msg.from && isAdmin(msg.from.id)) {
      const total = Object.keys(db.participants).length;
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '📊 Jami qatnashchilar: <b>' + total + ' ta</b> (oxirgi raqam: <b>№' + db.counter + '</b>)',
        parse_mode: 'HTML',
        reply_to_message_id: msg.message_id
      });
    }
    return;
  }

  if (CONFIG.DELETE_DIRECT_GROUP_VIDEOS && String(chatId) === String(CONFIG.GROUP_ID) && msg.video) {
    if (msg.from && !msg.from.is_bot && !isAdmin(msg.from.id)) {
      tgApi('deleteMessage', {
        chat_id: chatId,
        message_id: msg.message_id
      }).catch(function (err) {
        console.error('Guruhdagi videoni o\'chirishda xatolik:', err.message);
      });

      const mention = msg.from.username
        ? '@' + escapeHtml(msg.from.username)
        : escapeHtml(formatUserName(msg.from));
      const botLink = botUsername ? ' (@' + botUsername + ')' : '';

      const warn = await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ ' + mention + ', videoni guruhga emas, bot lichkasiga' + botLink + ' yuboring!',
        parse_mode: 'HTML'
      }).catch(function () { return null; });

      if (warn && warn.message_id) {
        setTimeout(function () {
          tgApi('deleteMessage', {
            chat_id: chatId,
            message_id: warn.message_id
          }).catch(function () {});
        }, 15000);
      }
    }
  }
}

// -------------------- TUGMA BOSILISHLARI (CALLBACK) --------------------
async function handleCallbackQuery(query) {
  const user = query.from;
  if (!user || user.is_bot) return;

  const data = String(query.data || '');
  const userId = user.id;
  const userKey = String(userId);

  // Obunani tekshirish tugmasi
  if (data === 'check_sub') {
    if (isRateLimited(userId)) {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '⏳ Biroz kuting...' }).catch(function () {});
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

    await tgApi('answerCallbackQuery', {
      callback_query_id: query.id,
      text: '✅ Obuna tasdiqlandi!'
    });

    const existing = hasOwn(db.participants, userKey) ? db.participants[userKey] : null;
    const replyText = existing
      ? '✅ Obuna tasdiqlandi! Siz allaqachon <b>№' + existing.number + '</b> raqami bilan video yuborgansiz.'
      : '✅ Obuna tasdiqlandi!\n\nEndi menga <b>1 ta video</b> yuboring. Men uni guruhga raqamlab joylayman.';

    if (query.message) {
      await tgApi('sendMessage', {
        chat_id: query.message.chat.id,
        text: replyText,
        parse_mode: 'HTML'
      });
    }
    return;
  }

  // Ovoz berish tugmasi
  if (data.indexOf('vote:') === 0 && CONFIG.ENABLE_VOTING) {
    const numStr = data.slice('vote:'.length);
    if (!/^\d{1,10}$/.test(numStr)) return;
    const targetNum = parseInt(numStr, 10);

    if (processingVotes.has(userKey)) return;
    processingVotes.add(userKey);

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

      if (hasOwn(db.votes, userKey)) {
        await tgApi('answerCallbackQuery', {
          callback_query_id: query.id,
          text: 'Siz allaqachon №' + db.votes[userKey] + ' ga ovoz bergansiz!',
          show_alert: true
        });
        return;
      }

      db.votes[userKey] = targetNum;
      saveDb(db);

      const newCount = countVotesForNumber(targetNum);
      await tgApi('answerCallbackQuery', {
        callback_query_id: query.id,
        text: '❤️ №' + targetNum + ' ga ovozingiz qabul qilindi!'
      });

      if (query.message) {
        await tgApi('editMessageReplyMarkup', {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          reply_markup: getVoteKeyboard(targetNum, newCount)
        }).catch(function () {});
      }
    } finally {
      processingVotes.delete(userKey);
    }
    return;
  }

  // Admin moderatsiya tugmalari (qat'iy admin tekshiruvi bilan)
  if (data.indexOf('mod_approve:') === 0 || data.indexOf('mod_reject:') === 0) {
    if (!isAdmin(userId)) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: query.id,
        text: '⛔ Ruxsat yo\'q!',
        show_alert: true
      });
      return;
    }

    const isApprove = data.indexOf('mod_approve:') === 0;
    const targetId = data.split(':')[1] || '';

    if (!isValidNumericId(targetId) || !hasOwn(db.pending, targetId)) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: query.id,
        text: '⚠️ Bu ariza allaqachon ko\'rib chiqilgan.',
        show_alert: true
      });
      return;
    }

    const entry = db.pending[targetId];
    delete db.pending[targetId];
    saveDb(db);

    if (isApprove) {
      try {
        const assignedNum = await publishVideoToGroup(entry);
        await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '✅ Tasdiqlandi (№' + assignedNum + ')' });
        if (query.message) {
          await tgApi('editMessageCaption', {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            caption: '✅ <b>Tasdiqlandi — №' + assignedNum + '</b>\n👤 ' + escapeHtml(entry.name),
            parse_mode: 'HTML'
          }).catch(function () {});
        }
        await tgApi('sendMessage', {
          chat_id: entry.userId,
          text: '🎉 Videongiz admin tomonidan tasdiqlandi va guruhga <b>№' + assignedNum + '</b> raqami bilan joylandi!',
          parse_mode: 'HTML'
        }).catch(function () {});
      } catch (err) {
        db.pending[targetId] = entry;
        saveDb(db);
        await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '❌ Guruhga yuborishda xatolik!', show_alert: true });
      }
    } else {
      await tgApi('answerCallbackQuery', { callback_query_id: query.id, text: '❌ Rad etildi' });
      if (query.message) {
        await tgApi('editMessageCaption', {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          caption: '❌ <b>Rad etildi</b>\n👤 ' + escapeHtml(entry.name),
          parse_mode: 'HTML'
        }).catch(function () {});
      }
      await tgApi('sendMessage', {
        chat_id: entry.userId,
        text: '❌ Kechirasiz, yuborgan videongiz admin tomonidan rad etildi. Qoidalarga mos boshqa video yuborishingiz mumkin.'
      }).catch(function () {});
    }
  }
}

async function processUpdate(update) {
  try {
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message) {
      const type = update.message.chat && update.message.chat.type;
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

// -------------------- HTTP SERVER (RENDER.COM UCHUN) --------------------
const startedAt = Date.now();
let httpServer = null;

function startHttpServer() {
  httpServer = http.createServer(function (req, res) {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
      const payload = JSON.stringify({
        ok: true,
        status: 'running',
        bot: botUsername ? '@' + botUsername : 'starting',
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(payload);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  httpServer.listen(CONFIG.PORT, '0.0.0.0', function () {
    console.log('🌐 HTTP server port ' + CONFIG.PORT + ' da ishga tushdi');
  });
}

// -------------------- LONG POLLING --------------------
let offset = 0;
let isRunning = true;

async function startPolling() {
  if (!CONFIG.BOT_TOKEN || CONFIG.BOT_TOKEN === 'BU_YERGA_BOT_TOKEN_YOZING') {
    console.error('❌ XATOLIK: BOT_TOKEN kiritilmagan! .env faylini to\'ldiring.');
    process.exit(1);
  }

  try {
    const me = await tgApi('getMe', {});
    botUsername = me.username || '';
    console.log('✅ Bot ishga tushdi: @' + botUsername + ' (Node.js ' + process.version + ')');
    console.log('📊 Jami qatnashchilar: ' + Object.keys(db.participants).length + ' ta');
  } catch (err) {
    console.error('❌ Bot tokenini tekshirishda xatolik:', err.message);
    process.exit(1);
  }

  while (isRunning) {
    try {
      const updates = await tgApi('getUpdates', {
        offset: offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query']
      }, 35000);

      for (let i = 0; i < updates.length; i++) {
        const upd = updates[i];
        offset = upd.update_id + 1;
        await processUpdate(upd);
      }
    } catch (err) {
      console.error('Polling xatoligi:', err.message);
      await new Promise(function (r) { setTimeout(r, 3000); });
    }
  }
}

process.on('SIGINT', function () {
  isRunning = false;
  console.log('\nBot to\'xtatilmoqda...');
  if (httpServer) httpServer.close();
  process.exit(0);
});

process.on('SIGTERM', function () {
  isRunning = false;
  if (httpServer) httpServer.close();
  process.exit(0);
});

startHttpServer();
startPolling();
