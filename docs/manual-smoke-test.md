# Manual Smoke Test Checklist (Release Readiness — Owner & Parent)

> Ushbu qo'llanma backend (`p7-hotfix`) va frontend (`p8-frontend-adapter`) relizidan oldin yoki keyin staging/local muhitda qo'lda tekshirish uchun qadamma-qadam ro'yxatdir. Backend va frontend **bitta sinxron relizda** deploy qilinishi shart.

---

## 0. Tayyorgarlik (Pre-flight)

1. Backend env tekshiruvi:
   - `NODE_ENV`, `DATABASE_URL`, `FRONTEND_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` to'ldirilgan.
   - `COOKIE_SAMESITE=lax` (cross-origin bo'lmasa) yoki cross-origin HTTPS deploy bo'lsa `COOKIE_SECURE=true` + `COOKIE_SAMESITE=none`.
2. Frontend env (`.env` / Vercel):
   - `VITE_API_URL=/api/v1` (yoki `https://<api-domain>/api/v1`)
   - `VITE_CLINIC_WORKFLOW_CONTRACT` JSON satri o'rnatilgan.
3. Database migratsiyalari:
   - `npx prisma migrate status` -> `Database schema is up to date!`.

---

## 1. Owner (`SUPER_ADMIN` / `ADMIN`) oqimi

### 1.1 Login va Identity
- [ ] Telefon (`+998...` yoki `90...`) va parol bilan `/login` sahifasidan kiriladi.
- [ ] `POST /auth/login` `200` qaytaradi; refresh cookie (`HttpOnly`, `SameSite`, path `/api/v1/auth`) o'rnatiladi.
- [ ] Agar Owner akkauntida `Specialist` profili bog'lanmagan bo'lsa, `/dashboard/super-admin/settings?tab=profile` sahifasida `OWNER_SPECIALIST_LINK_REQUIRED` ogohlantirishi ko'rinadi (app qulamaydi).

### 1.2 Profil va Telefon yangilash (`PATCH /auth/me`)
- [ ] `/dashboard/super-admin/settings?tab=profile` sahifasiga o'tiladi.
- [ ] Faqat `To'liq ism` o'zgartirilganda parol so'ralmaydi va saqlanadi (`PATCH /auth/me`).
- [ ] `Telefon raqam` o'zgartirilganda *"Telefonni tasdiqlash uchun joriy parol"* maydoni va barcha sessiyalar yopilishi haqida ogohlantirish chiqadi; noto'g'ri parol `401`, to'g'ri parol bilan telefon yangilanib BARCHA aktiv sessiyalar + `refresh_token` cookie yopiladi va foydalanuvchi `/login` ga yo'naltiriladi.

### 1.3 Dashboard KPI (`GET /analytics/dashboard`)
- [ ] `/dashboard/super-admin` sahifasida 5 ta alohida karta ko'rinadi:
  1. `Faol bolalar`
  2. `Bugungi qabullar` (`Keldi` / `Kelmadi` / `Kutilmoqda` sanog'i bilan)
  3. `Bugungi tushum` (`todayReceipts`)
  4. `Bajarilgan xizmat haqlari` (`netPerformedServiceFees` — `todayReceipts` bilan qo'shib yuborilmagan)
  5. `Oila qarzdorligi` (`familyDebt` + `debtorCount`)

### 1.4 Bola yaratish va Xizmat biriktirish (`ServiceAssignment`)
- [ ] `Bolalar` -> `Yangi bola qo'shish`: majburiy xizmat tanlamasdan bola saqlanadi va ota-ona biriktiriladi.
- [ ] Bola kartasidan `Xizmatlar` bo'limi -> `Xizmat biriktirish`:
  - Seanslar soni (`totalSessions`), boshlanish sanasi (`YYYY-MM-DD`), hafta kunlari (`0..6` — Yak..Shan) tanlanadi.
  - **Vaqtsiz rejim**: `startTime` bo'sh qoldirilganda `null` yuboriladi (`09:00` / `00:00` soxta vaqt qo'yilmaydi) va `Appointment` navbatda `"Vaqt belgilanmagan"` bo'lib ko'rinadi.
  - **Vaqtli rejim**: `"10:00"` tanlanganda to'qnashuv tekshiriladi va kalendarga aniq slotlar ochiladi.
- [ ] `Seans qo'shish` (`POST /service-assignments/:id/extend`) orqali kursga qo'shimcha seans qo'shiladi; oldingi `price` snapshot o'zgarmaydi.

### 1.5 Qabul va Atomik Davomat (`POST /appointments/:id/attendance`)
- [ ] `Qabul va davomat` sahifasida kunlik ro'yxatdan bitta qabul tanlanadi -> `Keldi` (`PRESENT`) tasdiqlanadi:
  - Bitta `idempotencyKey` va `expectedVersion` yuboriladi.
  - Tugma double-clickdan himoyalangan (`busy`).
  - `completedSessions` +1 oshadi, `SESSION_CHARGE (OUT)` yoziladi va oila balansi/qarzi yangilanadi.
- [ ] Shu qabul `Kelmadi` (`ABSENT`) ga o'zgartirilganda (`PRESENT -> ABSENT`):
  - `completedSessions` -1 qaytariladi, `SESSION_CHARGE (IN, reversesId)` kompensatsiya yoziladi va oila hamyoniga pul qaytadi.
- [ ] Agar boshqa oynada `version` o'zgargan bo'lsa (`409 VERSION_CONFLICT`):
  - Foydalanuvchiga tushunarli conflict xabari (`Kod: VERSION_CONFLICT · So'rov: ...`) ko'rinadi va qabullar ro'yxati qayta yuklanadi; avtomatik retry bo'lmaydi.
- [ ] `ABSENT` qabul `Boshqa kunga ko'chirish` (`rescheduledFrom`) bilan yangi sanaga ko'chiriladi.

### 1.6 Kassa Top-Up va Qarzdorlar (`POST /payments/top-up`, `GET /debtors`)
- [ ] `Moliya / Kassa` -> `Balans to'ldirish` sahifasida **bola (`childId`) tanlanmasdan**, faqat **Ota-ona (`parentId`)**, summa va to'lov usuli (`Naqd` / `Karta` / `Bank o'tkazma`) tanlanadi.
- [ ] Saqlangandan keyin `"To'lov qayd qilindi va balansga qo'shildi."` xabari va kvitansiya ko'rinadi; aka-ukalarning qarzlari yagona oila hisobidan qoplanadi.
- [ ] `Qarzdorlar` sahifasi (`/dashboard/super-admin/debtors`) `GET /debtors?page=1&limit=50` orqali har bir qarzdor oilani bitta qator qilib (biriktirilgan barcha farzandlari ro'yxati bilan) ko'rsatadi.

### 1.7 Klinik yozuvlar va Audit
- [ ] `Baholashlar`: ball kiritilmagan / `null` yozuvlarda `3` emas **`"ma'lumot yo'q"`** ko'rsatiladi.
- [ ] `Rivojlanish`: har bir yozuvda `recordedBy` matn ko'rinishida (`object` emas) chiqadi.
- [ ] `Sozlamalar -> Faollik tarixi`: tizim loglarida (`actorName === null`) `'Sistema'` yoki `'ADMIN'` emas, **`"Tizim"`** ko'rinadi.

---

## 2. Parent (`PARENT`) oqimi

### 2.1 Login va Izolyatsiya
- [ ] Ota-ona telefon + parol bilan kiradi -> `/dashboard/parent` ga yo'naltiriladi.
- [ ] `/dashboard/super-admin/*` yo'llariga kirishga urinilganda `/403` ga tushadi (`ProtectedRoute`).
- [ ] `Profil` sahifasida (`PATCH /auth/me`) o'z ismini va joriy parol bilan telefonini tahrirlay oladi; `currentUser.id` (`authUserId`) bilan `parentId` aralashtirilmaydi.

### 2.2 Farzandlar, Balans va Tarix (`/parent/*`)
- [ ] `Farzandlarim` (`/dashboard/parent/children`): faqat o'ziga biriktirilgan bolalar ro'yxati ko'rinadi (`id === childId`), aka-uka hamkor vasiy bo'lmagan begona bolalar ko'rinmaydi.
- [ ] `Oila balansi` (`/dashboard/parent/balance`) va Dashboard: umumiy oila depoziti va qarzi (`GET /parent/my-balance`) to'g'ri ko'rinadi (`Tasdiqlanmagan` soxta 0 bilan almashtirilmaydi).
- [ ] `To'lovlarim` (`/dashboard/parent/payments`) va `Oila pul harakatlari` (`/dashboard/parent/transactions`): faqat shu ota-onaning shaxsiy to'lov va tranzaksiya tarixi chiqadi (ikkinchi vasiyning shaxsiy to'lovlari oqmaydi).
- [ ] `Rivojlanish` (`/dashboard/parent/progress`): farzandlarning progress qaydlari va baholashlari (bo'sh ballarda `"ma'lumot yo'q"`) ko'rinadi.

### 2.3 Bildirishnomalar (`/notifications`)
- [ ] Yuqori paneldagi qo'ng'iroqcha va `Bildirishnomalar` sahifasi faqat foydalanuvchining o'z (`authUserId`) bildirishnomalarini va server `unreadCount` qiymatini ko'rsatadi.
- [ ] `O'qildi` va `O'qilmagan qilish` (`PATCH /notifications/:id/unread`) bosilganda sahifa yangilangandan keyin ham holat saqlanib qoladi.
- [ ] `Barchasini o'qilgan deb belgilash` barcha xabarlarni o'qilgan holatga o'tkazadi va `unreadCount = 0` bo'ladi.
