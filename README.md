# Harborline

[![CI](https://github.com/YOUR_GITHUB_USER/YOUR_REPO/actions/workflows/ci.yml/badge.svg)](https://github.com/YOUR_GITHUB_USER/YOUR_REPO/actions)


Harborline is a banking-style web application with customer signup, email OTP verification, account balances, customer-to-customer transfers, an administrator account, administrator funding controls, and opted-in customer email.

## Add your local services

1. Install Node.js 20 or newer.
2. Create a MongoDB Atlas cluster and database user. In Atlas, open **Connect → Drivers** and copy the Node.js connection string. Replace its username/password placeholders and allow your current development IP in Atlas Network Access. The app uses MongoDB transactions, so use Atlas or another MongoDB replica set.
3. For Gmail SMTP, turn on 2-Step Verification for the Google account and create an App Password. Use the Gmail address as `SMTP_USER` and the generated App Password as `SMTP_PASSWORD`. Google may not offer App Passwords for some account types or security configurations; see [Google's App Password help](https://support.google.com/accounts/answer/185833?hl=en).
4. Open `.env` and add your MongoDB connection string, Gmail address, App Password, a strong administrator email/password, and a random session secret. Keep `.env` private and out of Git; it is excluded by `.gitignore`.
5. From the workspace root, run these Bash commands:

   ```bash
   cd outputs/harborline-bank
   npm install
   npm start
   ```

6. Open `http://localhost:3000`. Create a customer account; OTP messages arrive at the configured Gmail inbox. Sign in as admin using the credentials in `.env`.

Your Atlas connection string has this form:

```text
mongodb+srv://DB_USER:DB_PASSWORD@YOUR_CLUSTER.mongodb.net/harborline?retryWrites=true&w=majority
```

If the database username or password contains reserved URL characters, percent-encode those characters in the URI. Atlas shows the connection string for your own cluster; its host is unique to that cluster. See [MongoDB's connection guide](https://www.mongodb.com/docs/drivers/node/current/connect/connection-targets/).

## Environment variables

| Variable | Purpose |
| --- | --- |
| `MONGODB_URI` | MongoDB Atlas or replica set connection string |
| `SESSION_SECRET` | Random secret, at least 32 characters |
| `ADMIN_EMAIL` | Email used by the seeded admin account |
| `ADMIN_PASSWORD` | Admin password; at least 16 characters with uppercase, lowercase, number, and special character in production |
| `ADMIN_NAME` | Optional name shown for the admin |
| `BREVO_API_KEY` | Optional. Sends email over HTTPS via Brevo; use on hosts that block SMTP (Render free plan). When set, the `SMTP_*` values are not needed. `MAIL_FROM` must be a sender verified in Brevo. |
| `SMTP_HOST` | Gmail SMTP host, `smtp.gmail.com` |
| `SMTP_PORT` | Gmail SMTP port, `587` |
| `SMTP_SECURE` | `false` for port 587 |
| `SMTP_USER` | Your Gmail address |
| `SMTP_PASSWORD` | Google App Password, entered without spaces |
| `MAIL_FROM` | Sender name/address, using the configured Gmail address |
| `APP_ORIGIN` | The app's base web address. Keep `http://localhost:3000` locally; use the exact deployed HTTPS address in production. |
| `NODE_ENV` | Set to `production` when deployed |
| `PORT` | Optional server port; defaults to `3000` |

`MAIL_FROM` is the sender label customers see, usually `Harborline <your-address@gmail.com>`. Use the same Gmail address for `SMTP_USER` and `MAIL_FROM`.

The seeded admin is created or refreshed from `ADMIN_EMAIL` and `ADMIN_PASSWORD` on server startup. New customer accounts have a zero balance until an administrator funds them. Account numbers are generated automatically and can be changed from the administrator dashboard. Change seeded admin values in the host's secret settings before deployment. Production startup requires the database, SMTP, app origin, and admin settings.

## Features

- Signup, sign-in, and password recovery use expiring six-digit email codes.
- Passwords are stored as bcrypt hashes; sessions are stored in MongoDB.
- New accounts start at zero. Account numbers are generated automatically and administrators can change them.
- Customer transfers honor a daily limit and update both balances in one MongoDB transaction.
- Customers can schedule one-time transfers up to a year ahead, cancel upcoming transfers, and see scheduled, completed, or failed status. A Netlify scheduled function processes queued transfers every minute; the local server also runs a one-minute worker.
- Customer activity filters include text, category, direction, and date range.
- Customers can load older activity in pages, and administrators can page through large customer lists.
- Administrators can set a per-customer transfer review threshold. Transfers at or above it wait in a review queue; approval rechecks account status, balance, and daily limits before posting the ledger entries.
- Customers and administrators can download a polished HTML account statement for a selected period and print or save it as PDF. 
- Administrators can search accounts, fund customers, create accounts, freeze/unfreeze accounts, set transfer limits, review activity, and email customers who opted in.
- Administrators can create operations or auditor accounts and assign roles. Auditors can view records; only owners can manage administrator access. Every administrator sign-in requires an emailed one-time code.
- The administrator email page can verify SMTP connectivity and authentication. Broadcast and maintenance mail logs show accepted and failed recipient addresses individually; SMTP failures return a safe, actionable message.
- Balance, account, access, limit, email, and maintenance changes require an audit reason, which is stored with the administrator action.
- Customers can change their email preference from their dashboard.
- Customers can enable or disable email alerts for account credits and debits; transfer, admin funding, card, and savings-goal activity sends alerts when enabled.
- Customers can rename accounts, open savings, set and fund goals, lock cards, record card activity, pay a credit card, and download receipts.
- The dashboard includes activity search, spending categories, notifications, signed-in device management, credit statements, and loan/savings calculators.
- Administrators can schedule a maintenance notice, email all verified customers, and show the notice on the site during its scheduled window.
- Administrator actions are recorded in the audit history; balances and transfers are recorded in the ledger.

## Project folders

- `server.js` starts the application and connects the configured services.
- `app.js` configures Express, sessions, security middleware, and route mounting.
- `routes/` maps API URLs to controller actions.
- `controllers/` contains authentication, customer, and administrator request handling.
- `models/` defines MongoDB user, account, ledger, card, savings goal, notification, and audit documents.
- `middleware/` contains session authorization, CSRF/origin checks, and rate limits.
- `config/` contains MongoDB connection and administrator seeding.
- `services/` contains email delivery.
- `services/scheduledTransferService.js` processes due transfers with the same account status, balance, and daily limit checks as immediate transfers.
- `models/TransferReview.js` stores administrator-review requests without changing either account balance until approval.
- `utils/` contains money, identity, and formatting helpers.
- `public/` contains the browser interface.
- `services/fundingReceiptService.js` builds PDF receipts and sends the credit-alert email when an administrator funds an account.
- `services/emailTemplates.js` is the branded HTML layout shared by account alerts, codes and notices.

## Deploy (Render API + Netlify website)

**API on Render.** Create a Web Service from this repository (build `npm install`, start `npm start`) and add these environment variables: `NODE_ENV=production`, `APP_ORIGIN` (the exact Netlify address, e.g. `https://your-site.netlify.app`, no trailing slash), `MONGODB_URI`, `SESSION_SECRET` (32+ characters), `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`, `MAIL_FROM` and `BREVO_API_KEY`. Render's free plan blocks SMTP ports, which is why email is sent over HTTPS through Brevo; the sender in `MAIL_FROM` must be verified in Brevo. After changing a variable, redeploy.

**Website on Netlify.** Import the same repository. `netlify.toml` publishes `public/` and forwards every `/api/*` call to the Render address in the `to =` line (change it if your Render URL differs). Because the browser only talks to the Netlify address, there are no CORS or third-party-cookie problems.

**Keep the free API awake.** Render's free plan sleeps when idle and the first request afterwards can take a minute. Create a free monitor (for example at uptimerobot.com) that opens `https://YOUR-RENDER-ADDRESS/api/health` every 5 minutes.

## Receipts and credit alerts

- When an administrator funds an account, the customer gets one "Credit alert" email containing the message, the account and new balance, a **View receipt (PDF)** button and the PDF receipt as an attachment. The email respects the customer's alert preference and never delays or blocks the funding itself.
- Transfers, scheduled transfers, approved transfer reviews, debit-card purchases and credit-card payments send the same style of alert: a **Debit alert** to the sender (or payer) and a **Credit alert** to the recipient, each with a PDF receipt attached.
- Customers stay signed in (renewed on every visit) until they sign out; a **Refresh** button in the top bar and a 30-second automatic refresh keep balances current.
- Every item in a customer's activity list has a **Receipt** button that opens a PDF (`GET /api/receipts/:id`). Customers can only open their own receipts.
- The link in the email opens the site, asks the customer to sign in if needed, and then opens the receipt.

## Customer communication & support

The application includes:
- Customer support tickets (`POST /api/support/tickets`) with ticket persistence in MongoDB.
- Customer ticket history (`GET /api/support/tickets`, authenticated).
- Admin support inbox, email replies, and status updates (`/api/admin/support/tickets`).
- Harborline Assistant FAQ/chat endpoint (`POST /api/assistant/chat`). It is a guided FAQ assistant, not a generative AI model.
- Automatic transaction email alerts for existing successful transfer, card, account, and savings events. Customers can manage the `transactionAlerts` preference in Security Center.

Configure email delivery in `.env`:
```env
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-mailbox-user
SMTP_PASSWORD=your-mailbox-password
MAIL_FROM=Harborline <no-reply@example.com>
SUPPORT_EMAIL=support@example.com
```
`SUPPORT_EMAIL` is the inbox that receives submitted customer support requests. SMTP must be configured for real delivery; in development without SMTP, the mail service logs local-only messages. Do not commit credentials to source control.

The chatbot answers common navigation and banking questions. It does not access balances or perform transactions; customers must use authenticated banking pages for account-specific actions. Never submit passwords, OTPs, PINs, or full card numbers in support forms or chat.

## What's new in v5

- **Sidebar navigation** for customers and admins (a slide-out menu on phones). Every function has its own page: Overview, Send money, Transactions, Accounts, Cards, Savings goals, Loan calculator, Statements, Help & support, Security. Refreshing keeps you on the same page.
- **Send money** is its own page. Type a 10-digit account number and the account holder's name appears so you can confirm it. A review step shows name, amount and reason, then a dedicated **Transfer successful** page with a receipt button.
- **Live balances**: the sender's balance drops immediately and the recipient's balance and Transactions list update by themselves within seconds (no refresh needed), with a pop-up for incoming credits.
- **Names and reasons** on every transaction (sender/recipient, reason, category, masked account) with a details view.
- **Help & support**: chat assistant (English, Spanish, French, Portuguese, German and more keywords), a message/complaint form, ticket history with replies, and an admin **Support inbox**. Customers get a notification when support replies.
- **Push notification prompt**: signed-in customers are asked once (again after 14 days if they say "Not now") whether to allow push notifications, once the server has VAPID keys.
- **Languages**: a language selector in the header plus an offer to translate based on the browser/device language. It uses Google Website Translator, so the page needs internet access to translate.
- New API routes: `GET /api/accounts/lookup/:number`, `GET /api/me/pulse`, `POST /api/support/tickets/:id/reply`.
- `netlify.toml` Content-Security-Policy now allows the translator. Redeploy it with the site.

### Also in this release

- Default daily transfer limit is now **$50,000** (set `DEFAULT_DAILY_TRANSFER_LIMIT` on Render, in whole dollars, to change it). Customers still on the old $1,000 default are moved to the new default once; limits you set per customer in the admin area are never changed after that.
- The Send money page shows how much you can still send today, blocks over-limit or insufficient-funds amounts before sending, and shows any server error inside the confirm window.
- Saved recipients (tap to fill and verify), CSV export of transactions, tap-to-copy account numbers, Escape closes pop-ups.
- Installable on a phone (Add to Home Screen) via `manifest.webmanifest`, plus a friendly 404 page and `robots.txt`.
- Dark mode fixes for cards, buttons, pop-ups and chat, checked automatically for readable contrast on every page.

### International transfers

- Customers open **International** in the sidebar, enter the recipient (name, country, bank, SWIFT/BIC, IBAN or account number), pick the amount and any of 60+ currencies, and see the live rate, the fee and exactly what the recipient gets before confirming.
- The amount plus fee is held immediately and shows as **Processing**. Admins review it under **International transfers** and **Approve** (marked completed) or **Reject** (full refund). Customers can also cancel a pending transfer for an instant refund. Debit, refund and completion alerts are emailed with a PDF receipt.
- Checks: SWIFT format, IBAN checksum, minimum $10 / maximum $100,000 per transfer, daily limit (`INTL_DAILY_LIMIT`, default $25,000) and blocked countries (`INTL_BLOCKED_COUNTRIES`, default `KP,IR,SY,CU`).
- Fee: 1% (min $2.50, max $45). Rates come from open.er-api.com; if it is unreachable the app falls back to built-in reference rates and labels them indicative.

### Sign-in codes

- A code works once and lasts 10 minutes. The newest code and the previous two stay valid, so a duplicate request or a slow email does not lock you out. Five wrong attempts lock the current codes; use **Send a new code**.
- Sign-in forms ignore extra taps while a request is running and show a message while the server wakes up. If a code is rejected but an earlier tap already signed you in, the app signs you in instead of showing an error.
- Rejections are logged on Render as `[otp] login code rejected: <reason>` (never the code itself).
- To avoid slow wake-ups on Render's free plan, create a free uptime monitor (for example UptimeRobot) that opens `https://harborline-bank.onrender.com/api/health` every 5 minutes.

## Onboarding and step-by-step sign-up
- First-time visitors see 4 onboarding screens (Next/Back/Skip, dots, swipe). Shown once per browser (`hl_onboarding_seen` in localStorage).
- "Create account" is now 5 screens with a progress bar: name and contact, about you (18+ check), address, employment and account use, password (live rules, review, consent). Each step is validated before Continue; Back keeps your answers.
- The `/api/register` request is unchanged. Tests: `node test_wiz.js`.

## v6 additions
- **Spending insights** (`GET /api/insights`): money in/out per month and spending by category. Own-account moves and savings goals are excluded.
- **PDF statements** (`GET /api/statement/pdf?accountId=&start=&end=`).
- **Recurring transfers**: schedule a transfer with Repeat = weekly or monthly. The next one is created after each run; cancel any time.
- **Bills and airtime** (`/api/bills/providers`, `/api/bills/pay`): ledger kind `bill_payment`, debit alert and PDF receipt.
- **Money requests** (`/api/requests`, `/:id/pay|decline|cancel`): in-app notification, one-tap pay.
- **New-device sign-in alert**: email when a sign-in comes from a device not seen before.
- **Keep Render awake**: add a free UptimeRobot HTTP monitor for `https://harborline-bank.onrender.com/api/health` every 5 minutes.
- Tests: `node test_features.js`.

## v7 security
- **Transaction PIN (4 digits):** required for transfers, international transfers, bill payments and paying a money request. Created on first use or in Security. Stored hashed. 5 wrong tries lock it for 15 minutes. Changing it needs the account password.
- **Fingerprint / Face ID (WebAuthn):** register a device in Security, then approve payments with the biometric instead of typing the PIN. The server verifies the signature itself; keys are bound to your site address, so keep `APP_ORIGIN` set to your Netlify address. Works over HTTPS only.
- **Authenticator app (TOTP, RFC 6238):** optional two-step sign-in with Google/Microsoft Authenticator or Authy, plus 8 one-time backup codes. When on, sign-in uses the password and the app code. The secret is encrypted with `DATA_ENC_KEY` (falls back to `SESSION_SECRET`). Do not change that key later or app codes stop working.
- **Auto sign-out** after 10 minutes of inactivity (warning at 9), **hide balances** switch, **security strength** meter.
- Tests: `node test_security.js` (RFC vectors, simulated fingerprint device, PIN lockout) and `node test_sec.js` (browser flows).

## Installable app (PWA)
- `public/sw.js` caches the app screens only. `/api` (banking data) is never cached. Pages load fresh first and fall back to the saved copy offline; `public/offline.html` is the last-resort screen.
- Icons: `public/icons/` (192, 512, maskable 512, Apple touch icon). Manifest: `public/manifest.webmanifest` with Send and Bills shortcuts.
- "Install the Harborline app" button on the sign-in page and in Security. On iPhone it shows the Share, Add to Home Screen steps.
- To ship a new version, change `VERSION` in `sw.js` (for example `hl-v2`) so old caches are cleared.
- Test: `node test_pwa.js`.

## Admin upgrade (v8)
- Funding up to $10,000,000 per transaction; daily and per-transaction limits up to $10,000,000 (set both from the **Limits** window on Customers & accounts). Review rule can also go up to $10M.
- Per-transaction limit is enforced on transfers, scheduled transfers, request payments and admin review approvals.
- Amount fields in the admin console format with commas as you type.
- Funding & products page lists every customer account with search, plus Fund / Add product shortcuts.
- Audit history is a timeline with search, action and date filters, paging, reasons, resolved customer names and CSV export (`GET /api/admin/audit/export`).
- Customers get a welcome email after verifying signup, and an email on every sign-in (flagged when it is a new device). Set `LOGIN_ALERTS=off` to disable sign-in emails.

- **Close / Delete customer** (admin): Close needs $0 and keeps records (details removed, email freed). Delete is owner-only and only for customers with no transactions. Both require a reason and are audited.

## Admin & customer upgrade (v10)
- **Reason dialog** everywhere (presets, counter, danger styling) instead of browser prompts.
- **Admin dashboard** (default admin page): stats, 7-day chart, "needs attention" alerts (large transfers over `ALERT_LARGE_TRANSFER`, default $50,000; rapid activity; PIN lockouts; many devices; watchlist), health, CSV exports, demo data.
- **Customer profile** (click a name): details, accounts, limits, security, devices, activity, private notes and tags.
- **Bulk funding**, **demo customer** (owner only; `Remove demo data` deletes them), monthly **PDF statements** (set `MONTHLY_STATEMENTS=on` for the automatic job, or use the dashboard button).
- **Sign-in email** has a "This wasn't me — lock my account" button (signed link, 48 h, two-step confirm).
- **Admin 2FA**: authenticator app card on Administrator access.
- **Customers**: monthly category budgets (Spending insights), referral rewards (`REFERRAL_BONUS`, default $10 each, within first 30 days), favourite recipients with nicknames.

## Close vs Delete (any customer)
- **Close**: blocks sign-in and freezes the accounts as closed; details and records stay. Reopen from "Closed customers". Optional "Pay out remaining money" zeroes balances (and savings goals) with ledger entries (`account_closure`).
- **Delete** (owner only): customers with no history are removed completely; customers with history have personal details erased and the email freed, while anonymous ledger records stay. Card debt must be cleared first.

## Support centre (v11)
- Fixed: signed-in customers could not send a message ("Enter a valid email…") because the server never looked up their email. It now uses the account email.
- Tickets get a reference (#XXXXXXXX), a priority (high for complaints, account access, security and transfer issues), a progress bar, and a "New reply" flag with a badge on Help & support.
- Chat assistant has quick-question chips. Signed-out visitors can use "Need help? Contact support" on the sign-in screen.
- Admin inbox: filters (Active/Open/In progress/High priority/Resolved/All), search, quick-reply templates, Reply, Reply & resolve, Reopen.

## v12: profile, cards, fees, interest, tools

- **Profile** (customer): shows the details used at sign-up. Email, phone, address and financial profile can be edited; every change needs a 6-digit code emailed (to the new address when the email changes), valid 10 minutes, 5 tries. Name, date of birth and nationality are locked (contact support). Change notices go to the old and new email.
- **Cards**: Show card details (PIN required; number/CVV are derived on demand, never stored) and a monthly spending limit.
- **Fees**: Admin → Dashboard → Transfer fees (owner only, audited). Applies to instant transfers only.
- **Savings interest**: set `SAVINGS_INTEREST=on` and optionally `SAVINGS_APY` (default 4). Admin can also run it manually. Runs at most once per account per month.
- **Reminders**: email + notification ~26h before a scheduled transfer.
- **Failed sign-ins** report and **JSON backup** download (owner) on the admin dashboard. Backups exclude passwords, PINs and secrets. Also enable Atlas backups.
- **Free Render plan**: no cron; jobs run on API requests. A wake-up banner shows while the server starts. Point an uptime pinger (e.g. UptimeRobot) at `/api/health` to reduce cold starts.
- Other env: `MONTHLY_STATEMENTS=on`, `LOGIN_ALERTS=off`, `REFERRAL_BONUS`, `ALERT_LARGE_TRANSFER`.

## v13 (Stage 1): demo login, settings, help centre, disputes, checklist

- **Demo login**: "Explore a live demo" on the sign-in page creates a private visitor account with sample history, a saved Sample Recipient and a savings goal. Visitors can only send money to other demo accounts, cannot change profile details, and never trigger real emails (`@harborline.demo` addresses are skipped). Visitors are deleted after 24 hours by the background job. Limit: 6 demos per hour per IP, 300 live at once. Turn it off with `DEMO_LOGIN=off` on Render.
- **Settings page**: theme (auto/light/dark), language, email alerts, sign-in alerts, and a "large payment" alert amount (in-app plus email when a transfer or card purchase reaches it).
- **Report a problem**: on any transaction, creates a high-priority support ticket with the transaction reference.
- **Help centre**: searchable FAQ on the Help page.
- **Get started checklist** on Overview (PIN, 2FA, recipient, budget, goal, alert amount, first transfer), hideable.

## v14 (Stage 2): security and compliance

- **ID verification (KYC)**: customers upload an ID photo (compressed in the browser, stored in the database, viewable only by owner/operations admins and every view is audited). Approval raises the daily limit to `KYC_DAILY_LIMIT` dollars (default 250000). Rejection deletes the image and tells the customer why.
- **Trusted devices**: "Trust this device for 30 days" at the sign-in code screen or in Security skips the emailed code on that browser (authenticator-app users still enter their code). Remove devices or use **Sign out everywhere else** in Security. A sign-in history list shows recent accepted and failed attempts.
- **Fraud holds**: an instant transfer is paused (nothing moves) when it is a first payment to a new recipient of `FRAUD_NEW_PAYEE_AMOUNT` dollars or more (default 1000), five or more payments in 10 minutes, or 5x the customer's usual amount. The customer gets an email and in-app notice and confirms with their PIN or cancels; holds expire after 2 hours. Turn off with `FRAUD_RULES=off`.
- **Two-person approval**: set `TWO_PERSON_APPROVAL=on`. Admin funding of `FUNDING_APPROVAL_THRESHOLD` dollars or more (default 100000) and customer deletion are queued; a different owner approves or rejects in the Approvals card. Needs at least two owner accounts.
- **Compliance reports**: large transactions and dormant accounts with CSV download (Admin → Dashboard). The audit trail export is unchanged.
- **Account recovery**: a public form on the sign-in page creates a high-priority ticket that automatically checks name, date of birth and phone digits. Owners can change the account email after the check (customer signed out everywhere, old and new address notified).
- **Privacy**: customers can download their data as JSON and request account closure (password required); the request lands in support for an admin to complete.

## v15 (Stage 3): lending, wallets, payments and business

- **Loans**: customers apply (amount, term, purpose); admins approve or reject with an audited reason (Admin → Loans); approval pays out to checking. Repayments need the PIN. `LOAN_APR` (default 12), `LOAN_MAX` (default 50000), `LOAN_REQUIRE_KYC=on` to require verified ID.
- **Overdraft**: an admin sets a limit per customer (by email). Drawing adds money to checking with a 1.5% fee and is repaid like a loan.
- **Fixed deposits**: 3/6/12 months at 6/8/10%. Maturity is paid out automatically by the background job; breaking early returns principal minus 1%, no interest.
- **Wallets**: hold foreign currencies and convert at live rates with a `WALLET_SPREAD` (default 0.5%).
- **Joint accounts**: invite another customer; the account is shared once they accept. Both holders can use it.
- **Payment links and QR codes**: `/#/pay/<slug>` opens a pay dialog after sign-in. QR codes are drawn in the browser by a small built-in encoder (no external library).
- **Gift vouchers** (HB-XXXX-XXXX-XXXX), **bill splitting** (sends money requests), **direct debits** (payee collects up to a limit you set), **standing orders** list with Stop.
- **Business accounts**: separate account, invoices with pay links (optionally emailed), team roles (owner, admin, accountant, viewer), owner funding/withdrawal, bulk payouts (up to 50 lines).
- **Round-ups**: Settings → Savings. Card purchases round up to the next dollar into your savings account.
- **Auto-save** for goals (weekly or monthly), **recipient groups** (Family, Suppliers, Friends), **credit card minimum payment and due date** (25th) with a reminder 3 days before.
- Background jobs run on API requests (free Render plan has no cron): goal auto-save, deposit maturity, card reminders.

## v16 (Stage 4): API, tools, operations, quality

**Screenshots** (simulated data) and a short walkthrough video: [`docs/demo.webm`](docs/demo.webm)

| | |
|---|---|
| ![Overview](docs/screenshots/overview.png) | ![Pay](docs/screenshots/pay-and-receive.png) |
| ![Loans](docs/screenshots/loans.png) | ![Business](docs/screenshots/business.png) |
| ![Developers](docs/screenshots/developers.png) | ![Admin operations](docs/screenshots/admin-operations.png) |

- **Public API** (`/api/v1`, Bearer key, 60 requests a minute): balances, transactions, payment links. Keys are stored as hashes, shown once, created with the PIN and can never move money. Docs: `/docs.html`.
- **Webhooks**: `payment.received`, `payment.sent`, `deposit.received`, `invoice.paid`. Signed with HMAC-SHA256 (`Harborline-Signature`), https only, private addresses blocked, paused after 15 failures in a row.
- **Transactions**: private notes and tags, search across them, tag filter, Excel export (.xls, formula-safe).
- **Accessibility**: larger text, higher contrast, reduce motion, skip link, keyboard focus rings. **Device notifications** while the app is open or in the background (true closed-app push would need `web-push` and VAPID keys).
- **Referral leaderboard** on Overview.
- **Admin → Operations**: live activity feed, explainable risk scores, revenue (fees, loan interest, interest paid), support response times and targets (4 h high, 24 h normal) with ticket owner, email campaigns to customer segments (audited), weekly or daily owner report (`REPORT_FREQUENCY`), error log.
- **Public status page** `/status.html` (data from `/api/status`).
- **Quality**: `npm test` (Node's built-in test runner, no database needed), GitHub Actions CI (`.github/workflows/ci.yml`, replace `YOUR_GITHUB_USER/YOUR_REPO` in the badge), errors saved to the admin error log for 30 days.
- **Docker**: `cp .env.example .env`, fill it in, then `docker compose up --build`. Starts MongoDB (as a replica set, needed for transactions) and the app at http://localhost:3000.
- **Speed**: extra database indexes (ledger by kind/date, notifications, loans, tickets, schedules), short in-memory caches (fees, status), static files cached by the browser.
- All settings are listed in `.env.example`.


## Loans (v11)

- **Professional application**: four steps (loan type, amount, term and purpose; employment, income, expenses, dependants and housing; optional guarantor and documents; review and consent) with a live quote and affordability meter.
- **Loan types** with their own rates: personal, business, education, home, emergency.
- **Automatic assessment**: a 0-100 score with reasons and a suggested decision. It is advice only; an admin decides.
- **Offers**: an approved loan becomes an offer (admin may approve a smaller amount). The customer reads the agreement, accepts with their PIN within 7 days, and only then is the money paid out.
- **Repayment**: schedule, early payoff with interest saved, optional auto-pay, due-soon and overdue reminders, late fee (5% of the instalment, minimum $5, after a 3-day grace period).
- **Agreement PDF**, guarantor accept/decline, document upload (PDF/JPG/PNG, 3 files of 2 MB) with audited admin downloads, admin portfolio stats.
- Settings: `LOAN_APR`, `LOAN_MAX`, `LOAN_REQUIRE_KYC`.

## More in v12

- **Loan pre-check**: "Check your chances" on the Loans page. Saves nothing.
- **Skip a payment** (one per loan, after two payments, small fee `LOAN_HOLIDAY_FEE`, admin approves) and **Borrow more** (top-up: the old loan is settled from the new money; admin approves).
- **Overdue follow-up** for admins: late loans with notes, promise-to-pay dates and one-click reminders.
- **Virtual cards**: up to 5 per customer, each with its own limit, one-time option, freeze and close. Details are shown only after the PIN.
- **Push alerts that work when the app is closed**: run `npx web-push generate-vapid-keys`, then set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` on the server. Customers turn it on in Settings > Device notifications. Without the keys everything else still works.
- **Push notification prompt**: signed-in customers are asked once (again after 14 days if they say "Not now") whether to allow push notifications, once the server has VAPID keys.
- **Languages**: English, Français, Español for menus, titles and buttons (Settings > Language).
- `npm install` is now used in the Dockerfile and CI so a new package does not need a rebuilt lockfile.
