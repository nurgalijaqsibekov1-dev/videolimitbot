# Telegram Video Limit Bot (Node.js v24.21.0 + MongoDB + Render.com)

## Asosiy imkoniyatlari
- **Node.js v24.21.0** uchun yozilgan (tashqi HTTP kutubxonasiz, native `fetch` va `node:http` bilan).
- **MongoDB** bazasi: barcha qatnashchilar, ovozlar va sozlamalar Render.com qayta ishga tushganda ham yo'qolmaydi.
- **Admin uchun doimiy tugma:** `ADMIN_IDS` dagi adminlarga pastki menyuda **`⚙️ Admin panel`** tugmasi ko'rinib turadi.
- **Dinamik video limitlari:** Admin Telegram ichidan ham, Veb Admin Paneldan ham video **MB hajmi** va **soniya davomiyligi** ni istalgan vaqtda o'zgartira oladi.
- **Veb Admin Panel (`/admin`):** Parol bilan himoyalangan boshqaruv sahifasi va **CSV eksport**.

## Render.com da ishga tushirish
1. GitHub repozitoriyga yuklang (`.env` ni yuklamang, `.gitignore` uni yashiradi).
2. Render.com da **Web Service** yarating:
   - **Build Command:** `npm install`
   - **Start Command:** `node video-limit-bot.js`
3. **Environment Variables** bo'limiga `.env.example` dagi barcha o'zgaruvchilarni kiriting (`BOT_TOKEN`, `MONGODB_URI`, `CHANNEL_ID`, `CHANNEL_URL`, `GROUP_ID`, `ADMIN_IDS`, `ADMIN_PASSWORD`).
4. Veb Admin Panelga kirish uchun: `https://sizning-saytingiz.onrender.com/admin`
