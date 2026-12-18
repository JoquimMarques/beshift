const express = require('express');
const cors = require('cors');
const { nanoid } = require('nanoid');
const admin = require('firebase-admin');
const Stripe = require('stripe');
require('dotenv').config();

const app = express();
app.use(cors());
// O webhook do Stripe valida a assinatura sobre o corpo em bruto, por isso
// nao pode passar pelo express.json(). Todas as outras rotas continuam em JSON.
app.use((req, res, next) => {
  // tolerante a barra final e a query string (ex.: /api/stripe/webhook/?x=1)
  if (req.path.replace(/\/+$/, '') === '/api/stripe/webhook') return next();
  return express.json()(req, res, next);
});

// Inicializar o Firebase Admin
let serviceAccount;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
    console.log("Firebase Admin inicializado com sucesso através das variáveis de ambiente.");
  } else {
    serviceAccount = require('./serviceAccountKey.json');
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });

  }
} catch (error) {
  console.warn("⚠️ A inicialização do Firebase Admin falhou.");
  console.warn("Certifique-se de que FIREBASE_SERVICE_ACCOUNT está definido no .env ou que serviceAccountKey.json existe.");
}

// Nunca deixar uma falha do Firebase impedir o servidor de abrir a porta:
// sem base de dados as rotas respondem 500, mas o serviço continua de pé.
let db = null;
try {
  db = admin.apps.length && admin.firestore ? admin.firestore() : null;
} catch (error) {
  console.warn('⚠️ Firestore indisponível:', error.message);
}

// Middleware de Autenticação (Firebase OU sessão NeuroQR sem conta)
//
// - Com sessão Firebase o frontend envia "Authorization: Bearer <ID token>", que é
//   verificado. Os links dessas contas foram gravados com userId "neuroqr_<uid>"
//   (o frontend antigo enviava o uid como X-Session-Id), por isso mantemos esse id
//   e aceitamos também o uid "nu" em registos mais antigos.
// - Sem sessão, a app envia um X-Session-Id gerado por ela (UUID). Só esse formato é
//   aceite: um uid do Firebase neste cabeçalho era uma forma de personificar outra conta.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const authenticate = async (req, res, next) => {
  if (!db) return res.status(500).json({ error: 'Banco de dados não inicializado' });

  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    try {
      const decoded = await admin.auth().verifyIdToken(authHeader.slice(7));
      const legacyId = `neuroqr_${decoded.uid}`;
      req.user = { ...decoded, firebaseUid: decoded.uid, uid: legacyId, ownerIds: [legacyId, decoded.uid] };
      return next();
    } catch (error) {
      return res.status(401).json({ error: 'Não autorizado: Token inválido' });
    }
  }

  const sessionId = (req.headers['x-session-id'] || '').trim();
  if (UUID_RE.test(sessionId)) {
    const uid = `neuroqr_${sessionId}`;
    req.user = { uid, ownerIds: [uid] };
    return next();
  }

  return res.status(401).json({ error: 'Não autorizado: inicie sessão' });
};

// O link pertence ao utilizador do pedido?
const ownsLink = (req, linkData) => !!linkData && req.user.ownerIds.includes(linkData.userId);

// ---------------------------------------------------------------------------
// Geolocalização e filtragem de bots
// ---------------------------------------------------------------------------

// Bots de pré-visualização (WhatsApp, Facebook, Telegram, etc.) e crawlers.
// Estes pedidos recebem o redirect normalmente, mas não contam como clique.
// Nomes conhecidos de bots (crawlers, pré-visualizações de redes sociais,
// ferramentas de monitorização, clientes HTTP não-browser, scanners, IA).
const BOT_NAMED_REGEX = /whatsapp|facebookexternalhit|facebot|facebookcatalog|twitterbot|telegrambot|linkedinbot|slackbot|discordbot|skypeuripreview|pinterest|redditbot|applebot|googlebot|bingbot|yandex|duckduckbot|baiduspider|petalbot|bytespider|embedly|quora link preview|outbrain|vkshare|w3c_validator|snapchat|iframely|semrushbot|ahrefsbot|mj12bot|dotbot|gptbot|ccbot|claudebot|perplexitybot|amazonbot|ia_archiver|archive\.org_bot|uptimerobot|pingdom|lighthouse|zgrab|shodan|censys|masscan|nmap|python-requests|python-urllib|go-http-client|okhttp|axios|node-fetch|libwww-perl|postmanruntime|insomnia|scrapy|phantomjs|selenium|puppeteer|playwright|headlesschrome|curl\/|wget\//i;

// Fallback genérico para bots desconhecidos ("MyBot/1.0", "crawler"...). Exige
// uma fronteira ou um separador depois de "bot" para não apanhar marcas
// legítimas que contêm "bot" (ex.: telemóveis CUBOT).
const BOT_GENERIC_REGEX = /\b(bot|crawler|spider|scraper)\b|bot[/;)\d]|crawl/i;

const botNameFromUa = (ua) => {
  if (!ua) return 'Sem user-agent';
  const named = ua.match(/(googlebot|bingbot|whatsapp|facebookexternalhit|facebot|twitterbot|telegrambot|linkedinbot|slackbot|discordbot|gptbot|claudebot|ccbot|perplexitybot|applebot|yandex|duckduckbot|baiduspider|petalbot|bytespider|semrushbot|ahrefsbot|uptimerobot|pingdom|lighthouse|python-requests|okhttp|axios|curl|wget|headlesschrome)/i);
  if (named) return named[1];
  const first = ua.match(/^([A-Za-z0-9_.\-]+)/);
  return first ? first[1] : 'Bot';
};

// Devolve null se for uma pessoa, ou o motivo se for bot.
const botReasonOf = (req) => {
  if (req.method === 'HEAD') return 'Pedido HEAD';

  // Prefetch / prerender / preview do browser: não é uma leitura real.
  const purpose = [req.headers['purpose'], req.headers['x-purpose'], req.headers['sec-purpose']]
    .filter(Boolean).join(' ').toLowerCase();
  if (/prefetch|prerender|preview/.test(purpose)) return 'Prefetch do browser';

  const ua = req.headers['user-agent'];
  if (!ua) return 'Sem user-agent'; // browsers reais enviam sempre User-Agent
  if (BOT_NAMED_REGEX.test(ua) || BOT_GENERIC_REGEX.test(ua)) return botNameFromUa(ua);
  return null;
};

// ---------------------------------------------------------------------------
// Verificações adicionais (conservadoras): só MARCAM acessos suspeitos nas
// estatísticas, nunca bloqueiam o redirecionamento nem o servidor.
// ---------------------------------------------------------------------------

// Limite simples por IP: uma pessoa não abre o mesmo link 120 vezes por minuto.
// IPs partilhados (escritório, operadora móvel) continuam a passar abaixo disto.
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 120;
const rateHits = new Map(); // ip -> [timestamps]

const isRateLimited = (ip) => {
  if (!ip) return false;
  const now = Date.now();
  const recent = (rateHits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  rateHits.set(ip, recent);
  if (rateHits.size > 5000) rateHits.delete(rateHits.keys().next().value);
  return recent.length > RATE_MAX;
};

// Googlebot/Bingbot devem vir das gamas da Google/Microsoft. Se o User-Agent
// diz que é Googlebot mas o IP não resolve para *.googlebot.com / *.google.com
// (com a verificação inversa), é um bot a fazer-se passar por outro.
const dns = require('dns').promises;
const searchBotCheck = new Map(); // ip -> { ok, ts }
const SEARCH_BOT_TTL_MS = 6 * 60 * 60 * 1000;

const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);

const reverseMatches = async (ip, domains) => {
  const hosts = await withTimeout(dns.reverse(ip).catch(() => []), 1500);
  if (!hosts) return false;
  for (const host of hosts) {
    if (!domains.some((d) => host.endsWith(d))) continue;
    const addrs = await withTimeout(dns.resolve4(host).catch(() => []), 1500);
    if (addrs && addrs.includes(ip)) return true;
  }
  return false;
};

const isRealSearchBot = async (ip, ua) => {
  const isGoogle = /googlebot/i.test(ua || '');
  const isBing = /bingbot/i.test(ua || '');
  if (!isGoogle && !isBing) return true;
  if (!ip || isPrivateIp(ip)) return true;

  const cached = searchBotCheck.get(ip);
  if (cached && Date.now() - cached.ts < SEARCH_BOT_TTL_MS) return cached.ok;

  const ok = await reverseMatches(ip, isGoogle ? ['googlebot.com', 'google.com'] : ['search.msn.com']);
  searchBotCheck.set(ip, { ok, ts: Date.now() });
  return ok;
};

// Devolve o motivo suspeito (ou null). Nunca bloqueia, só classifica.
const suspiciousReasonOf = async (req, ip) => {
  const ua = req.headers['user-agent'] || '';
  if (!(await isRealSearchBot(ip, ua))) return 'Falso Googlebot/Bingbot';
  if (isRateLimited(ip)) return 'Muitos pedidos por minuto';
  return null;
};

const isPrivateIp = (ip) =>
  /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc|fd|fe80)/i.test(ip);

// Cache em memória para não repetir lookups externos (ip-api.com: 45 req/min)
const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const GEO_CACHE_MAX = 5000;
const geoCache = new Map();

const cacheGet = (ip) => {
  const entry = geoCache.get(ip);
  if (!entry) return undefined;
  if (Date.now() - entry.ts > entry.ttl) { geoCache.delete(ip); return undefined; }
  return entry.code;
};
const cacheSet = (ip, code, ttl = GEO_CACHE_TTL_MS) => {
  if (geoCache.size >= GEO_CACHE_MAX) geoCache.delete(geoCache.keys().next().value);
  geoCache.set(ip, { code, ts: Date.now(), ttl });
};

// Fallback externo para gamas que a base local do geoip-lite não cobre
// (ex.: blocos AFRINIC recentes como Finstar 102.215.182.x em Angola).
const lookupCountryExternal = async (ip) => {
  if (typeof fetch !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const resp = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,countryCode`, {
      signal: controller.signal
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data && data.status === 'success' && data.countryCode ? data.countryCode : null;
  } catch (err) {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

// geoip-lite carrega uma base de dados grande para memória. Carregar só no
// primeiro lookup evita gastar memória no arranque (instâncias pequenas no Render).
let geoip = null;
const getGeoip = () => {
  if (!geoip) geoip = require('geoip-lite');
  return geoip;
};

// Devolve o código ISO-3166 (ex.: 'AO') ou null
const lookupCountryCode = async (ip) => {
  if (!ip || isPrivateIp(ip)) return null;

  const cached = cacheGet(ip);
  if (cached !== undefined) return cached;

  const geo = getGeoip().lookup(ip);
  if (geo && geo.country) {
    cacheSet(ip, geo.country);
    return geo.country;
  }

  const external = await lookupCountryExternal(ip);
  // Resultado nulo fica em cache por menos tempo para permitir nova tentativa
  cacheSet(ip, external, external ? GEO_CACHE_TTL_MS : 60 * 60 * 1000);
  return external;
};

// Nome do país em português + bandeira, a partir do código ISO (ex.: 'AO' -> 'Angola 🇦🇴')
let regionNames = null;
try { regionNames = new Intl.DisplayNames(['pt'], { type: 'region' }); } catch (e) { regionNames = null; }

const flagEmoji = (code) =>
  code.toUpperCase().replace(/./g, (c) => String.fromCodePoint(0x1F1E6 + c.charCodeAt(0) - 65));

const formatCountry = (code) => {
  if (!code || !/^[A-Z]{2}$/i.test(code)) return 'Desconhecido';
  const upper = code.toUpperCase();
  let name = null;
  try { name = regionNames ? regionNames.of(upper) : null; } catch (e) { name = null; }
  if (!name || name === upper) name = upper;
  return `${name} ${flagEmoji(upper)}`;
};

// Endpoint de Health Check
app.get('/health', (req, res) => {
  res.json({ status: 'OK' });
});

// Registo de um acesso marcado como bot/suspeito (nunca conta como clique de pessoa).
const recordBotView = async (linkRef, req, reason) => {
  try {
    await Promise.all([
      linkRef.collection('botViews').doc().set({
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
        userAgent: (req.headers['user-agent'] || '').slice(0, 300),
        reason,
      }),
      linkRef.update({ botClicks: admin.firestore.FieldValue.increment(1) }),
    ]);
  } catch (e) {
    console.warn('Não foi possível registar o acesso do bot:', e.message);
  }
};

// Endpoint de Redirecionamento
app.get('/:shortId', async (req, res) => {
  if (!db) return res.status(500).send('Banco de dados não inicializado');
  
  const { shortId } = req.params;
  
  // Ignorar rotas de API do check de redirecionamento
  if (shortId === 'api') {
      return res.status(404).send('Não Encontrado');
  }

  try {
    const linkRef = db.collection('links').doc(shortId);
    const doc = await linkRef.get();
    
    if (!doc.exists) {
      // Retorna uma página de 404 em HTML
      return res.status(404).send('<h2>404 - Link Não Encontrado</h2>');
    }

    const linkData = doc.data();

    // Bots de pré-visualização (WhatsApp, Facebook, ...) e pedidos HEAD
    // recebem o redirect mas não contam como clique. Ficam registados à
    // parte (botViews) só para se ver a diferença nas estatísticas.
    const botReason = botReasonOf(req);
    if (botReason) {
      await recordBotView(linkRef, req, botReason);
      return res.redirect(linkData.originalUrl);
    }

    // Obter IP e País
    let ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (ip && ip.includes(',')) ip = ip.split(',')[0].trim();
    if (ip && ip.startsWith('::ffff:')) ip = ip.slice(7);

    // Verificações adicionais (conservadoras): se suspeito, marca à parte e
    // redireciona na mesma. Nunca bloqueia o acesso.
    const suspicious = await suspiciousReasonOf(req, ip);
    if (suspicious) {
      await recordBotView(linkRef, req, suspicious);
      return res.redirect(linkData.originalUrl);
    }

    let country = 'Desconhecido';
    let countryCode = null;

    if (ip === '::1' || ip === '127.0.0.1') {
        country = 'Localhost (Seu PC) 💻';
    } else {
        countryCode = await lookupCountryCode(ip);
        country = formatCountry(countryCode);
    }

    // Salvar visualização
    const viewRef = linkRef.collection('views').doc();
    const viewPromise = viewRef.set({
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
      ip: ip || 'Desconhecido',
      country: country,
      countryCode: countryCode,
      userAgent: (req.headers['user-agent'] || '').slice(0, 300)
    });

    // Incrementar cliques (visualizações)
    const updatePromise = linkRef.update({
      clicks: admin.firestore.FieldValue.increment(1)
    });

    await Promise.all([viewPromise, updatePromise]);

    // Redirecionar para a URL original
    res.redirect(linkData.originalUrl);
  } catch (error) {
    console.error("Erro ao redirecionar:", error);
    res.status(500).send('Erro no Servidor');
  }
});

// API: Endpoint para Encurtar URL
app.post('/api/shorten', authenticate, async (req, res) => {
  const { originalUrl, customAlias } = req.body;
  if (!originalUrl) {
    return res.status(400).json({ error: 'A URL original é obrigatória' });
  }

  // Validar URL
  try {
    new URL(originalUrl);
  } catch (_) {
    return res.status(400).json({ error: 'Formato de URL inválido. Por favor, inclua http:// ou https://' });
  }

  // Usar apelido personalizado ou gerar um
  const shortId = customAlias ? customAlias.trim() : nanoid(7);

  try {
    const linkRef = db.collection('links').doc(shortId);
    const doc = await linkRef.get();

    if (doc.exists) {
      return res.status(400).json({ error: 'Este apelido já está em uso. Por favor, tente outro.' });
    }

    const newLink = {
      shortId,
      originalUrl,
      clicks: 0,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      userId: req.user.uid
    };

    await linkRef.set(newLink);

    res.status(201).json(newLink);
  } catch (error) {
    console.error("Erro ao encurtar URL:", error);
    res.status(500).json({ error: 'Erro no Servidor' });
  }
});

// API: Endpoint para Eliminar um Link
app.delete('/api/links/:shortId', authenticate, async (req, res) => {
  try {
    const { shortId } = req.params;
    const linkRef = db.collection('links').doc(shortId);
    const linkDoc = await linkRef.get();

    if (!linkDoc.exists || !ownsLink(req, linkDoc.data())) {
        return res.status(404).json({ error: 'Link não encontrado ou não autorizado' });
    }

    // Opcional: deletar também a sub-coleção 'views' para poupar espaço
    const viewsSnapshot = await linkRef.collection('views').get();
    const batch = db.batch();
    viewsSnapshot.docs.forEach(doc => {
      batch.delete(doc.ref);
    });
    
    // Deletar o próprio link
    batch.delete(linkRef);
    await batch.commit();

    res.json({ message: 'Link eliminado com sucesso' });
  } catch (error) {
    console.error("Erro ao eliminar link:", error);
    res.status(500).json({ error: 'Erro no Servidor ao eliminar' });
  }
});

// API: Alterar o destino de um link (QR dinâmico: o código impresso continua igual)
app.patch('/api/links/:shortId', authenticate, async (req, res) => {
  const { shortId } = req.params;
  const { originalUrl } = req.body || {};

  if (!originalUrl) {
    return res.status(400).json({ error: 'A URL original é obrigatória' });
  }
  try {
    new URL(originalUrl);
  } catch (_) {
    return res.status(400).json({ error: 'Formato de URL inválido. Por favor, inclua http:// ou https://' });
  }

  try {
    const linkRef = db.collection('links').doc(shortId);
    const linkDoc = await linkRef.get();

    if (!linkDoc.exists || !ownsLink(req, linkDoc.data())) {
      return res.status(404).json({ error: 'Link não encontrado ou não autorizado' });
    }

    await linkRef.update({
      originalUrl,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    res.json({ shortId, originalUrl, message: 'Destino atualizado com sucesso' });
  } catch (error) {
    console.error("Erro ao atualizar link:", error);
    res.status(500).json({ error: 'Erro no Servidor ao atualizar' });
  }
});

// API: Endpoint para Detalhes de um Link Específico
app.get('/api/stats/:shortId', authenticate, async (req, res) => {
  try {
    const { shortId } = req.params;
    const linkRef = db.collection('links').doc(shortId);
    const linkDoc = await linkRef.get();

    if (!linkDoc.exists || !ownsLink(req, linkDoc.data())) {
        return res.status(404).json({ error: 'Link não encontrado' });
    }

    const viewsSnapshot = await linkRef.collection('views').get();
    
    const views = [];
    viewsSnapshot.forEach(doc => {
        const data = doc.data();
        views.push({
            country: data.country || 'Desconhecido',
            countryCode: data.countryCode || null,
            userAgent: data.userAgent || null,
            timestamp: data.timestamp ? data.timestamp.toDate() : new Date()
        });
    });

    // Acessos de bots (registados à parte, não contam como cliques de pessoas)
    const botViews = [];
    try {
        const botsSnapshot = await linkRef.collection('botViews').get();
        botsSnapshot.forEach(doc => {
            const data = doc.data();
            botViews.push({
                reason: data.reason || 'Bot',
                userAgent: data.userAgent || null,
                timestamp: data.timestamp ? data.timestamp.toDate() : new Date()
            });
        });
    } catch (e) {
        // coleção ainda vazia / inexistente: sem bots registados
        console.warn('Sem acessos de bots:', e.message);
    }

    // Ordenar em memória (mais recentes primeiro) para evitar erro de index
    views.sort((a, b) => b.timestamp - a.timestamp);
    botViews.sort((a, b) => b.timestamp - a.timestamp);

    res.json({ views, botViews });
  } catch (error) {
    console.error("Erro ao buscar detalhes:", error);
    res.status(500).json({ error: 'Erro no Servidor' });
  }
});

// API: Endpoint para Obter Estatísticas
app.get('/api/stats', authenticate, async (req, res) => {
  try {
    const linksSnapshot = await db.collection('links')
                                  .where('userId', 'in', req.user.ownerIds)
                                  .get();
    
    const links = [];
    linksSnapshot.forEach(doc => {
      const data = doc.data();
      links.push({
        shortId: data.shortId,
        originalUrl: data.originalUrl,
        clicks: data.clicks,
        botClicks: data.botClicks || 0,
        createdAt: data.createdAt ? data.createdAt.toDate() : new Date()
      });
    });

    // Ordenar em memória (mais recentes primeiro) para evitar erro de Index no Firestore
    links.sort((a, b) => b.createdAt - a.createdAt);

    res.json({ links });
  } catch (error) {
    console.error("Erro ao buscar estatísticas:", error);
    res.status(500).json({ error: 'Erro no Servidor' });
  }
});

/* =============================================================================
   PAGAMENTOS (Stripe) — plano Lifetime, pagamento unico
   Variaveis de ambiente (Render):
     STRIPE_SECRET_KEY      sk_live_... / sk_test_...
     STRIPE_WEBHOOK_SECRET  whsec_...   (do endpoint criado no painel do Stripe)
     STRIPE_PRICE_LIFETIME  price_...   (preco unico de $1,99)
     PUBLIC_SITE_URL        https://www.neuroqr.online
   Firestore:
     users/{uid}            { plan: 'free' | 'lifetime', planSince, stripe* }
     billing_events/{id}    eventos ja processados (idempotencia do webhook)
   ============================================================================= */
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const STRIPE_PRICE_LIFETIME = process.env.STRIPE_PRICE_LIFETIME || null;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || null;
const PUBLIC_SITE_URL = (process.env.PUBLIC_SITE_URL || 'https://www.neuroqr.online').replace(/\/$/, '');

if (!stripe) console.warn('Stripe desativado: defina STRIPE_SECRET_KEY para ativar os pagamentos.');

// Para pagamentos exigimos SEMPRE um ID token do Firebase (nunca o X-Session-Id),
// para ninguem conseguir comprar/ativar em nome de outro utilizador.
const requireFirebaseUser = async (req, res, next) => {
  if (!db) return res.status(500).json({ error: 'Banco de dados nao inicializado' });
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Inicie sessao para continuar' });
  }
  try {
    req.user = await admin.auth().verifyIdToken(authHeader.slice(7));
    next();
  } catch (error) {
    return res.status(401).json({ error: 'Sessao invalida. Inicie sessao outra vez.' });
  }
};

function serializePlan(uid, data = {}) {
  const since = data.planSince && typeof data.planSince.toDate === 'function' ? data.planSince.toDate().toISOString() : null;
  return {
    uid,
    // tolera ' lifetime' / 'Lifetime' escritos à mão na consola do Firestore
    plan: String(data.plan || '').trim().toLowerCase() === 'lifetime' ? 'lifetime' : 'free',
    planSince: since,
    stripeCustomerId: data.stripeCustomerId || null,
  };
}

async function getPlan(uid) {
  const snap = await db.collection('users').doc(uid).get();
  return serializePlan(uid, snap.exists ? snap.data() : {});
}

async function grantLifetime(session, source) {
  const uid = session.client_reference_id || (session.metadata && session.metadata.uid);
  if (!uid) {
    console.warn('Checkout sem uid associado:', session.id);
    return null;
  }
  const ref = db.collection('users').doc(uid);
  await ref.set({
    plan: 'lifetime',
    planSince: admin.firestore.FieldValue.serverTimestamp(),
    stripeCustomerId: session.customer || null,
    stripeCheckoutSessionId: session.id,
    stripePaymentIntentId: session.payment_intent || null,
    amountTotal: session.amount_total || null,
    currency: session.currency || null,
    billingEmail: (session.customer_details && session.customer_details.email) || session.customer_email || null,
    planSource: source,
  }, { merge: true });
  const snap = await ref.get();
  return serializePlan(uid, snap.data());
}

// Plano do utilizador autenticado
app.get('/api/billing/me', requireFirebaseUser, async (req, res) => {
  try {
    res.json(await getPlan(req.user.uid));
  } catch (error) {
    console.error('Erro ao ler plano:', error);
    res.status(500).json({ error: 'Erro ao ler o plano' });
  }
});

// Cria a sessao de Checkout (pagamento unico) e devolve o URL do Stripe
app.post('/api/billing/checkout', requireFirebaseUser, async (req, res) => {
  if (!stripe || !STRIPE_PRICE_LIFETIME) {
    return res.status(503).json({ error: 'Os pagamentos ainda nao estao configurados no servidor.' });
  }
  try {
    const current = await getPlan(req.user.uid);
    if (current.plan === 'lifetime') {
      return res.status(409).json({ error: 'Esta conta ja tem o plano Lifetime.', plan: current });
    }
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price: STRIPE_PRICE_LIFETIME, quantity: 1 }],
      client_reference_id: req.user.uid,
      customer_email: req.user.email || undefined,
      metadata: { uid: req.user.uid, plan: 'lifetime' },
      allow_promotion_codes: true,
      success_url: `${PUBLIC_SITE_URL}/upgrade?status=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${PUBLIC_SITE_URL}/upgrade?status=cancel`,
    });
    res.json({ id: session.id, url: session.url });
  } catch (error) {
    console.error('Erro ao criar checkout:', error);
    // A mensagem do Stripe (ex.: "No such price") ajuda a diagnosticar e nao expoe segredos
    const detail = error && error.message ? ` (${error.type || 'Stripe'}: ${error.message})` : '';
    res.status(500).json({ error: `Nao foi possivel iniciar o pagamento.${detail}` });
  }
});

// Diagnostico (publico, so devolve sim/nao): confirma que variaveis o servidor ve
app.get('/api/billing/config', (req, res) => {
  res.json({
    stripeKey: !!process.env.STRIPE_SECRET_KEY,
    stripeKeyMode: process.env.STRIPE_SECRET_KEY ? (/^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY) ? 'live' : 'test') : null,
    stripeKeyKind: process.env.STRIPE_SECRET_KEY ? (process.env.STRIPE_SECRET_KEY.startsWith('rk_') ? 'restricted' : 'standard') : null,
    webhookSecret: !!STRIPE_WEBHOOK_SECRET,
    priceId: !!STRIPE_PRICE_LIFETIME,
    priceIdLooksValid: !!STRIPE_PRICE_LIFETIME && /^price_/.test(STRIPE_PRICE_LIFETIME),
    publicSiteUrl: PUBLIC_SITE_URL,
  });
});

// Confirmacao directa ao voltar do Stripe (nao depende do webhook ter chegado primeiro)
app.get('/api/billing/confirm', requireFirebaseUser, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Os pagamentos ainda nao estao configurados no servidor.' });
  const sessionId = req.query.session_id;
  if (!sessionId) return res.status(400).json({ error: 'session_id em falta' });
  try {
    const session = await stripe.checkout.sessions.retrieve(String(sessionId));
    const uid = session.client_reference_id || (session.metadata && session.metadata.uid);
    if (uid !== req.user.uid) return res.status(403).json({ error: 'Esta sessao de pagamento nao pertence a esta conta.' });
    if (session.payment_status !== 'paid') {
      return res.json({ ...(await getPlan(req.user.uid)), pending: true });
    }
    const plan = await grantLifetime(session, 'confirm');
    res.json(plan);
  } catch (error) {
    console.error('Erro ao confirmar checkout:', error);
    res.status(500).json({ error: 'Nao foi possivel confirmar o pagamento.' });
  }
});

// Webhook do Stripe (corpo em bruto; ver middleware no topo)
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) return res.status(503).send('Stripe nao configurado');
  let event;
  try {
    const sig = req.headers['stripe-signature'];
    // Destinos "thin" (Workbench novo) enviam um v2.core.event: a biblioteca exige o metodo proprio
    let isV2 = false;
    try { isV2 = JSON.parse(req.body.toString('utf8')).object === 'v2.core.event'; } catch (_) { isV2 = false; }
    event = isV2
      ? stripe.parseEventNotification(req.body, sig, STRIPE_WEBHOOK_SECRET)
      : stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.warn('Assinatura do webhook invalida:', err.message, '| tem header:', !!req.headers['stripe-signature'], '| body e Buffer:', Buffer.isBuffer(req.body));
    return res.status(400).send(`Webhook Error: ${err.message} | signature header: ${req.headers['stripe-signature'] ? 'yes' : 'no'} | raw body: ${Buffer.isBuffer(req.body) ? 'yes' : 'no'} | path: ${req.originalUrl}`);
  }

  try {
    // Idempotencia: o Stripe pode reenviar o mesmo evento
    const eventRef = db.collection('billing_events').doc(event.id);
    if ((await eventRef.get()).exists) return res.json({ received: true, duplicate: true });

    // Destinos "thin" (Workbench novo): o evento traz so o id do objeto; vamos busca-lo ao Stripe
    const isThin = typeof event.type === 'string' && event.type.startsWith('v1.');
    const type = isThin ? event.type.slice(3) : event.type;
    const loadObject = async () => {
      if (!isThin) return event.data.object;
      const related = event.related_object || {};
      if (type.startsWith('checkout.session.')) return stripe.checkout.sessions.retrieve(related.id);
      if (type.startsWith('charge.')) return stripe.charges.retrieve(related.id);
      return null;
    };

    switch (type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = await loadObject();
        if (session && session.payment_status === 'paid') await grantLifetime(session, 'webhook');
        break;
      }
      case 'charge.refunded': {
        // Reembolso total: volta ao plano gratis
        const charge = await loadObject();
        if (charge && charge.refunded && charge.payment_intent) {
          const q = await db.collection('users').where('stripePaymentIntentId', '==', charge.payment_intent).limit(1).get();
          if (!q.empty) {
            await q.docs[0].ref.set({ plan: 'free', refundedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
          }
        }
        break;
      }
      default:
        break;
    }

    await eventRef.set({ type: event.type, livemode: event.livemode, thin: isThin, at: admin.firestore.FieldValue.serverTimestamp() });
    res.json({ received: true });
  } catch (error) {
    console.error('Erro ao processar webhook:', error);
    // 500 faz o Stripe tentar outra vez mais tarde
    res.status(500).send('Erro interno');
  }
});

// Registar crashes no log antes de o processo morrer (sem isto, um erro
// assíncrono faz o Render reiniciar o serviço sem qualquer mensagem).
process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason);
});

const PORT = process.env.PORT || 3000;
// 0.0.0.0 é o que o Render (e outros hosts) espera para detetar a porta.
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Backend do Beshift rodando na porta ${PORT} (0.0.0.0)`);
});
