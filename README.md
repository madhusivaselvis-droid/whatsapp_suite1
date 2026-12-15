# WhatsApp Marketing Suite

A local tool, running on your own computer, that does five jobs:

- checks whether numbers are on WhatsApp;
- builds message templates;
- sends campaigns through Meta's official WhatsApp Cloud API;
- records opt-ins and opt-outs;
- reports Sent, Delivered, Read, Clicked, Replied and Failed, plus On WhatsApp, Not on WhatsApp, Opted in and Opted out.

## Run it

You need **Node.js 22.13 or newer** and **MySQL 8.0** (or compatible MySQL server).

1. Create the MySQL database and user:

```sql
CREATE DATABASE IF NOT EXISTS whatsapp_suite CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'wa_user'@'localhost' IDENTIFIED BY 'your_password';
GRANT ALL PRIVILEGES ON whatsapp_suite.* TO 'wa_user'@'localhost';
FLUSH PRIVILEGES;
```

2. Copy `.env.example` to `.env` and fill in your MySQL credentials (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_CONNECTION_LIMIT`). Never commit `.env`.

3. Install dependencies and start the app (tables are created automatically from `schema.sql` on startup):

```powershell
cd whatsapp-marketing-suite
npm install
npm start
```

Open http://localhost:3000. It starts in **demo mode**, which needs no Meta account. Sending and replies are simulated so you can try everything first.

### Migrating existing SQLite data

If upgrading from an older `data/suite.db` SQLite database:

```powershell
node scripts/migrate-sqlite-to-mysql.js
```

### Backups (`mysqldump`)

Uploaded images and linked-WhatsApp sessions remain in `data/uploads/` and `data/wa-auth/`. Back up the MySQL database with `mysqldump` (avoid passing the password directly on the command line):

```powershell
mysqldump -h 127.0.0.1 -P 3306 -u wa_user -p --single-transaction --routines --triggers whatsapp_suite > whatsapp_suite_backup.sql
```

To restore from a backup:

```powershell
mysql -h 127.0.0.1 -P 3306 -u wa_user -p whatsapp_suite < whatsapp_suite_backup.sql
```

## How a campaign works

1. **Templates.** Create a text, image or carousel message. Tick the opt-in and opt-out options you want:
   - **"Stop promotions" button:** one tap opts the person out. It is on by default.
   - **"Yes, keep me updated" button:** one tap records an opt-in.
   - **Unsubscribe link button:** each contact gets a personal link to a confirmation page. This needs a Public URL.
   - **Carousel messages** get a "Reply STOP to unsubscribe." line instead, because all carousel cards must have the same buttons.
2. **New campaign.** Upload a CSV, fill in the template fields, then set step 5:
   - **Check numbers on WhatsApp first** (on by default). Only verified numbers are sent to. Numbers not on WhatsApp are skipped and reported. Results are reused for 30 days.
   - **Send only to opted-in contacts** (on by default). If the list came from people who agreed (a website form, a store sign-up), tick **"These contacts agreed"** and say where they agreed. That is stored as proof of consent.
   - People who opted out are **always** skipped, even if they are on a newly uploaded list.
3. **Start sending.** Verified numbers are sent first, while the rest are still being checked. The report updates live.

## Opt-in and opt-out tracking

Each of these is recorded with its date, its source and the campaign:

| What the person does | Result |
|---|---|
| Taps "Stop promotions" | Opted out |
| Replies STOP / UNSUBSCRIBE / OPT OUT | Opted out |
| Opens the unsubscribe link and confirms | Opted out |
| Taps "Yes, keep me updated" or replies START | Opted in |
| Fills in the opt-in page (`/optin`) | Opted in |
| You record them on **Contacts & consent** | Opted in or out |

The **Contacts & consent** page shows every number with its WhatsApp status, its consent status, and a full **History** (proof of consent). You can download it as a CSV.

Share the **opt-in page** link from Settings on your website, your Instagram bio, or as a QR code at the counter. It needs a Public URL so other people can open it.

## Number check: please read

- **Live mode** links a WhatsApp account by QR code, the same way WhatsApp Web does. It uses an unofficial library (Baileys). That is **against WhatsApp's Terms**, and the linked number can be banned.
  - Use a **spare** number.
  - **Never** link the number you registered on the Cloud API.
  - Keep the limits low. The defaults are 8–15 s between checks, a 3–5 minute break every 25, a maximum of 100 per hour and 300 per day.
- **Simulate mode** gives made-up results, for testing.
- **Why a number "wasn't detected" before:** the old checker had never been linked. Its log showed QR codes expiring again and again, with no successful login. While nothing is linked, no number can be checked. The Number check page now shows the link status clearly, and campaigns wait (with a message) instead of guessing.
- WhatsApp **Business app** numbers are detected like any other number once an account is linked.

The official Cloud API also reports numbers that are not on WhatsApp: the message fails with error **131026**, which costs nothing. So the number check is an extra filter, not a requirement. You can turn it off per campaign.

## Going live (Meta Cloud API)

1. Create an app at developers.facebook.com, add WhatsApp, and register your business number.
2. Create a **System User** permanent token with `whatsapp_business_messaging` and `whatsapp_business_management`.
3. In **Settings**, untick Demo mode. Then fill in the Access token, Phone number ID, WhatsApp Business Account ID, App ID and App secret. Click **Test connection**.
4. Run `ngrok http 3000` (use a free static domain) and paste the https URL as the **Public URL**.
5. In Meta → WhatsApp → Configuration:
   - set the callback URL to `<Public URL>/webhook` and the verify token shown in Settings;
   - subscribe to **messages**.

Without the webhook, messages still send, but delivered, read, replies and opt-out taps are not recorded.

## Limits to know

- New numbers can message **250 unique people per 24 hours**. Meta raises this as your quality stays good.
- Marketing templates are charged per message by Meta. Check current Indian rates in Meta's pricing page.
- Meta may not deliver too many marketing messages to the same person (error **131049**). This is normal.
- Templates must be approved by Meta before use. In demo mode they are approved instantly.

## Files

| File | What it does |
|---|---|
| `server.js` | Web server, sending worker, webhook, opt-in and unsubscribe pages, API |
| `checker.js` | WhatsApp number check (linked account or simulate), queue and safety limits |
| `wa.js` | Meta Graph API: templates, media, sending, demo simulation |
| `db.js` | MySQL connection pool (`mysql2/promise`), schema init, settings, consent records |
| `schema.sql` | MySQL table definitions (`utf8mb4_unicode_ci`) run automatically at startup |
| `scripts/migrate-sqlite-to-mysql.js` | Idempotent one-time migration from `data/suite.db` to MySQL |
| `public/` | The web app (`app.js`), ready-made templates (`presets.js`), styles, sample CSV |
