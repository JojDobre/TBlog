# Kukni.Tech (Bytezone)

Tech blog s recenziami a rebríčkami.
Express + MariaDB + EJS, vlastný CMS.

---

## Predpoklady

| Vec | Verzia | Pozn. |
|---|---|---|
| Node.js | 20.19+ | testované na 22 |
| Docker Desktop | aktuálna | s WSL2 backendom na Windowse |
| Git | aktuálna | |

Voliteľne: **VS Code** s odporúčanými rozšíreniami (Code ti ich ponúkne sám pri otvorení projektu — pozri `.vscode/extensions.json`).

---

## Prvotný setup (jednorazovo)

```bash
# 1. Naklonovať repo
git clone <url> bytezone
cd bytezone

# 2. Nainštalovať závislosti
npm install

# 3. Vytvoriť .env zo šablóny
cp .env.example .env
#   (na Windowse v PowerShell:)  copy .env.example .env

# 4. Vygenerovať bezpečný SESSION_SECRET a vložiť do .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 5. Spustiť MariaDB + phpMyAdmin lokálne
docker compose up -d

# 6. Overiť že DB beží
#    Otvor http://localhost:8080
#    Server: mariadb  |  User: bytezone_app  |  Heslo: applocaldev
#    Mala by tam byť prázdna DB `bytezone_dev`.

# 7. Vytvoriť tabuľky, základné dáta a admin účet
npm run migrate
npm run seed
npm run setup:admin

# 8. Spustiť web → http://localhost:3000, administrácia na /admin
npm run dev
```

---

## Bežné príkazy

```bash
# Aplikácia
npm run dev                  # vývojový server (auto-reload cez nodemon)
npm start                    # produkčný server

# Databáza (Docker)
npm run db:up                # zapnúť MariaDB + phpMyAdmin
npm run db:down              # zastaviť (dáta zostanú)
npm run db:reset             # zastaviť + zmazať dáta (čistý reštart)
npm run db:logs              # pozrieť logy MariaDB

# Migrácie a seedy (knex)
npm run migrate              # spustiť všetky čakajúce migrácie
npm run migrate:rollback     # vrátiť poslednú migráciu
npm run migrate:status       # ktoré migrácie sú spustené
npm run migrate:make <name>  # vytvoriť novú migráciu
npm run seed                 # spustiť všetky seedy
npm run seed:make <name>     # vytvoriť nový seed súbor

# Setup
npm run setup:admin          # interaktívne vytvoriť admin účet (po migráciách)

npm run reset:password       # nastaviť používateľovi nové heslo z príkazového riadka

# Zálohy
npm run backup               # záloha DB a uploads do priečinka backups/

# Kvalita kódu
npm test                     # testy; bežia v samostatnej DB `<DB_NAME>_test`
npm run lint
npm run format
```

---

## Štruktúra projektu

```
bytezone/
├── backend/               # Node.js aplikácia
│   ├── src/               # Express server, routes, biznis logika
│   ├── migrations/        # knex migrácie (verziovaná schéma)
│   ├── seeds/             # inicializačné dáta
│   └── scripts/           # utility scripty (setup admina, atď.)
├── frontend/              # Verejná časť — TVOJ priestor
│   ├── views/             # EJS šablóny verejných stránok
│   └── public/            # CSS, JS, statické obrázky
├── uploads/               # nahrané súbory (gitignored)
├── docs/                  # dokumentácia projektu
│   └── db-schema-v1.md    # návrh databázy
├── .vscode/               # odporúčané rozšírenia + nastavenia
├── docker-compose.yml     # lokálna MariaDB + phpMyAdmin
├── knexfile.js            # konfigurácia knex
├── config.js              # globálna konfigurácia (verejné nastavenia)
├── .env.example           # šablóna pre .env
└── package.json
```

---

## Architektúra

Jediná Node.js aplikácia (Express) obsluhuje tri vrstvy URL:

| Prefix | Účel | Renderovanie |
|---|---|---|
| `/admin/*` | Admin panel | EJS + Bootstrap, len pre admin/editor |
| `/api/*` | REST API | JSON pre komentáre, záložky, bannery, notifikácie |
| `/`, `/clanok/:slug`, `/kategorie/:slug`, `/rubrika/:slug`, `/rebricky/:slug` ... | Verejný web | SSR EJS s tvojím CSS |

**Frontend** je adresár tvojich šablón a štýlov, ktoré ti backend nakŕmi dátami.
**Backend** obsahuje admin UI aj všetku biznis logiku.

---

## Konfigurácia

Dva zdroje:

- **`.env`** — citlivé údaje (DB heslo, session secret). V `.gitignore`. Príklad v `.env.example`.
- **`config.js`** — verejné/odvodené (názov webu, počty per page, limity uploadu). Commitované.

Aplikácia sa pýta na konfiguráciu vždy z `config.js`, nie cez `process.env`. To je jediný "import point" pre konfiguráciu.

Názov webu, farby, počty článkov a podobné veci mení admin v **Nastaveniach** (tabuľka `settings`).

### Voliteľné služby

Každá je vypnutá, kým v `.env` nemá kľúč:

| Funkcia | Premenné |
|---|---|
| E-maily (reset hesla, newsletter, kontakt) | `BREVO_API_KEY` alebo `RESEND_API_KEY`, plus `MAIL_FROM` a `BASE_URL` |
| Ochrana formulárov | `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` |
| Hlásenie chýb | `SENTRY_DSN` |
| PageSpeed a Search Console | `PAGESPEED_API_KEY`, `GOOGLE_SERVICE_ACCOUNT_FILE`, `SEARCH_CONSOLE_SITE` |
| AI pomocník v editore | `ANTHROPIC_API_KEY` |

Ceny z obchodov kľúč nepotrebujú, XML feedy sa pridávajú v administrácii (**Ceny z obchodov**).

---

## Nasadenie

1. `NODE_ENV=production`, silný `SESSION_SECRET`, `BASE_URL=https://…` a `TRUST_PROXY` podľa počtu proxy pred aplikáciou.
2. `npm ci --omit=dev`, `npm run migrate`, `npm start`.
3. Zálohy bežia v produkcii samy (`BACKUP_*`). Priečinok `backups/` si kopíruj aj mimo servera.

---

## Dokumentácia

- **Návrh databázy:** [`docs/db-schema-v1.md`](docs/db-schema-v1.md) — všetky tabuľky, vzťahy, indexy, JSON štruktúra blokového obsahu.

---

## Bezpečnosť

- Heslá hashované cez bcrypt (cost 12)
- Sessions v DB, httpOnly cookies, SameSite=Lax
- CSRF cez `csrf-csrf` (double-submit cookie)
- Helmet (security headers), express-rate-limit, parametrizované queries
- HTML z editora sanitizovaný cez DOMPurify pred uložením
- Dvojfaktorové prihlásenie (TOTP) pre adminov a editorov
- IP v štatistikách iba ako SHA-256 hash s denným saltom (GDPR)

Detaily: `docs/db-schema-v1.md`, sekcia 10.
