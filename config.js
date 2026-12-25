/**
 * Bytezone — globálna konfigurácia
 *
 * Toto je jediný súbor, kde sa miesia premenné z .env (citlivé) s
 * verejnými/odvoditeľnými hodnotami. Všetko ostatné v aplikácii sa pýta
 * tu, nie cez process.env.
 *
 * Citlivé veci (DB heslo, session secret) idú cez .env.
 * Konfiguračné defaulty (počty per page, limity) sú tu hardcoded — ak ich
 * admin neskôr bude meniť cez UI, prekryje ich tabuľka `settings` v DB.
 */

require('dotenv').config();
const path = require('path');

// Časová zóna aplikácie. Bez nej by sa plánovanie článkov a zobrazené časy
// riadili zónou servera (hostingy bývajú v UTC). DB zostáva vždy v UTC.
process.env.TZ = process.env.APP_TIMEZONE || process.env.TZ || 'Europe/Bratislava';

const env = process.env.NODE_ENV || 'development';
const isProd = env === 'production';

const required = (key) => {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
};

/** "true"/"false"/číslo → hodnota pre Express `trust proxy`. */
function parseTrustProxy(raw) {
  if (raw === undefined || raw === '') return isProd ? 1 : false;
  if (raw === 'true') return 1;
  if (raw === 'false') return false;
  const hops = parseInt(raw, 10);
  return Number.isInteger(hops) && hops > 0 ? hops : false;
}

/**
 * Verejná adresa webu bez lomky na konci. Prázdna alebo localhost hodnota je
 * v produkcii chyba nastavenia → null a adresa sa odvodí z requestu.
 */
function parseBaseUrl(raw) {
  try {
    const u = new URL(raw || (isProd ? '' : 'http://localhost:3000'));
    if (!/^https?:$/.test(u.protocol)) return null;
    if (isProd && /^(localhost|127\.|\[::1\])/.test(u.hostname)) return null;
    return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

const env$ = (key) => (process.env[key] || '').trim();

const config = {
  // ---------------------------------------------------------------------------
  // Aplikácia
  // ---------------------------------------------------------------------------
  app: {
    name: 'Kukni.Tech',
    description: 'Tech blog so zameraním na recenzie technológií.',
    env,
    isProd,
    isDev: !isProd,
    port: parseInt(process.env.PORT || '3000', 10),
    baseUrl: parseBaseUrl(process.env.BASE_URL),
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    timezone: process.env.TZ,
  },

  // ---------------------------------------------------------------------------
  // Databáza (čítaná aj z knexfile.js)
  // ---------------------------------------------------------------------------
  db: {
    client: 'mysql2',
    host: required('DB_HOST'),
    port: parseInt(process.env.DB_PORT || '3306', 10),
    user: required('DB_USER'),
    password: required('DB_PASSWORD'),
    database: required('DB_NAME'),
    charset: 'utf8mb4',
    timezone: '+00:00', // všetko v UTC
    ssl: process.env.DB_SSL === 'true',
    // Overovanie certifikátu DB servera. Hostingy mávajú self-signed certifikát,
    // preto je default vypnutý — ak má tvoj hosting platný, zapni ho.
    sslVerify: process.env.DB_SSL_VERIFY === 'true',
  },

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------
  session: {
    secret: required('SESSION_SECRET'),
    cookieMaxAgeMs: 14 * 24 * 60 * 60 * 1000, // 14 dní
    secure: isProd, // HTTPS-only v produkcii
    sameSite: 'lax',
    httpOnly: true,
    name: 'bytezone.sid',
  },

  // ---------------------------------------------------------------------------
  // Bezpečnosť
  // ---------------------------------------------------------------------------
  security: {
    bcryptCost: 12, // password + security answer hashing
    rateLimit: {
      // login attempts per IP / per identifier
      loginMaxPerWindow: 5,
      loginWindowMs: 15 * 60 * 1000, // 15 minút
      // všeobecný rate limit pre API
      apiMaxPerWindow: 100,
      apiWindowMs: 60 * 1000, // 1 minúta
      // meranie bannerov (vlastný limit, aby nebralo z limitu API)
      trackMaxPerWindow: 60,
      // formuláre dostupné neprihláseným (newsletter, reset hesla)
      formMaxPerWindow: 10,
      formWindowMs: 60 * 60 * 1000, // 1 hodina
    },
  },

  // ---------------------------------------------------------------------------
  // Uploads
  // ---------------------------------------------------------------------------
  uploads: {
    rootDir: path.resolve(__dirname, 'uploads'),
    publicPath: '/uploads', // ako sa servuje cez Express static
    image: {
      maxSizeBytes: 50 * 1024 * 1024, // 50 MB
      allowedMimes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml'],
      // avatary nahrávajú aj čitatelia → žiadne SVG
      avatarMimes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
      avatarMaxSizeBytes: 5 * 1024 * 1024,
      thumbnailWidth: 600,
      mediumWidth: 1200,
    },
    video: {
      maxSizeBytes: 500 * 1024 * 1024, // 500 MB (revidovať podľa hostingu)
      allowedMimes: ['video/mp4', 'video/webm', 'video/quicktime'],
    },
  },

  // ---------------------------------------------------------------------------
  // Pagination & default counts (tieto môže prepísať tabuľka `settings`)
  // ---------------------------------------------------------------------------
  defaults: {
    articlesPerPage: 12,
    commentsPerPage: 20,
    autoRelatedCount: 4,
    revisionsKept: 5,
    trashRetentionDays: 30,
    rawStatsRetentionDays: 90,
  },

  // ---------------------------------------------------------------------------
  // Externé služby — každá je vypnutá, kým nemá kľúč v .env
  // ---------------------------------------------------------------------------
  mail: {
    brevoApiKey: env$('BREVO_API_KEY'),
    resendApiKey: env$('RESEND_API_KEY'),
    from: env$('MAIL_FROM'),
    fromName: env$('MAIL_FROM_NAME') || 'Kukni.Tech',
  },
  turnstile: {
    siteKey: env$('TURNSTILE_SITE_KEY'),
    secretKey: env$('TURNSTILE_SECRET_KEY'),
  },
  errorReporting: {
    sentryDsn: env$('SENTRY_DSN'),
  },
  backup: {
    enabled: process.env.BACKUP_ENABLED ? process.env.BACKUP_ENABLED === 'true' : isProd,
    dir: path.resolve(__dirname, env$('BACKUP_DIR') || 'backups'),
    keep: Math.max(1, parseInt(process.env.BACKUP_KEEP || '14', 10) || 14),
  },
  google: {
    pageSpeedApiKey: env$('PAGESPEED_API_KEY'),
    // cesta k JSON kľúču service accountu (nikdy ho necommituj)
    serviceAccountFile: env$('GOOGLE_SERVICE_ACCOUNT_FILE'),
    // napr. sc-domain:kukni.tech alebo https://kukni.tech/
    searchConsoleSite: env$('SEARCH_CONSOLE_SITE'),
  },
  ai: {
    apiKey: env$('ANTHROPIC_API_KEY'),
    model: env$('AI_MODEL') || 'claude-opus-5-6',
  },

  // ---------------------------------------------------------------------------
  // Cesty (vypočítané)
  // ---------------------------------------------------------------------------
  paths: {
    root: __dirname,
    backend: path.resolve(__dirname, 'backend'),
    backendSrc: path.resolve(__dirname, 'backend', 'src'),
    migrations: path.resolve(__dirname, 'backend', 'migrations'),
    seeds: path.resolve(__dirname, 'backend', 'seeds'),
    frontendViews: path.resolve(__dirname, 'frontend', 'views'),
    frontendPublic: path.resolve(__dirname, 'frontend', 'public'),
    adminViews: path.resolve(__dirname, 'backend', 'src', 'views'),
    adminPublic: path.resolve(__dirname, 'backend', 'src', 'public'),
    uploads: path.resolve(__dirname, 'uploads'),
  },
};

module.exports = config;
