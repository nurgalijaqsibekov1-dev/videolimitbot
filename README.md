# Telegram Video Limit & Tanlov Boti (Node.js 12.22.3)

Tashqi kutubxonalarsiz (`npm install` shart emas) ishlaydigan, xavfsizlik jihatidan kuchaytirilgan Telegram bot.

## Yangi qo'shilgan imkoniyatlar
- **Ovoz berish tizimi (`❤️ Ovoz berish`):** Har bir videoga inline tugma orqali 1 marta ovoz berish va `/top` buyrug'i bilan Top-10 g'oliblarni ko'rish.
- **Admin moderatsiyasi (`REQUIRE_ADMIN_APPROVAL=true`):** Videolar guruhga chiqishidan oldin adminga Tasdiqlash/Rad etish tugmalari bilan yuboriladi.
- **Video cheklovlari:** Maksimal davomiylik (`MAX_VIDEO_DURATION_SEC`) va hajm (`MAX_VIDEO_SIZE_MB`) nazorati.
- **Qabulni boshqarish:** `/close` va `/open` buyruqlari.
- **Xavfsizlik himoyasi:**
  - `.env` fayli orqali tokenni koddan ajratish
  - Har bir foydalanuvchi uchun spam/flood (rate-limit) himoyasi
  - Prototype pollution (`hasOwn` va ID formatini tekshirish) himoyasi
  - Barcha foydalanuvchi matnlari uchun HTML escaping va uzunlik cheklovi
  - Admin buyruqlari va moderatsiya tugmalarida qat'iy `ADMIN_IDS` tekshiruvi

## Ishga tushirish

1. `.env.example` faylidan nusxa olib `.env` yarating va token hamda ID larni kiriting:
   ```bash
   cp .env.example .env
   ```
2. Botni guruhga va majburiy obuna kanaliga **admin** qilib qo'shing.
3. Ishga tushiring:
   ```bash
   node video-limit-bot.js
   ```

## Admin buyruqlari
- `/stats` — Qabul holati, jami qatnashchilar va ovozlar statistikasi
- `/top` — Eng ko'p ovoz olgan Top-10 ishtirokchi
- `/open` / `/close` — Video qabul qilishni ochish yoki yopish
- `/reset_user <user_id>` — Foydalanuvchi limitini tozalash
- `/id` — Chat yoki foydalanuvchi ID sini olish
