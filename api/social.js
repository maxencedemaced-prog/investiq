// api/social.js — SÉCURISÉ : Studio réseaux sociaux, réservé au compte admin.
//   GET                          → liste des posts
//   POST {action:'generate', mode, count, topic} → l'IA prépare des brouillons :
//        mode 'weekly' (agenda + pédagogie), 'pedago', 'agenda' (rendez-vous éco réels), 'recap' (marchés réels), topic = actu décrite
//   GET ?cron=recap                          → bilan des marchés du vendredi soir
//   POST {action:'update', id, fields}       → modifie un post (texte, date, réseaux, statut)
//   POST {action:'upload', id, index, png}   → enregistre une image finale (PNG en base64) dans le stockage public
//   POST {action:'delete', id}
//   POST {action:'reel-config'}             → voix disponibles pour les vidéos animées
//   POST {action:'reel-create', id, voice}  → script vidéo (IA) + voix off, puis fabrication sur GitHub Actions (voir api/_reel.js)
//   POST {action:'reel-render', id}         → relance la fabrication avec le script existant
//   GET ?cron=weekly (Authorization: Bearer CRON_SECRET) → semaine suivante préparée le dimanche (1 Reel par jour + carrousel du mercredi)
//   GET ?cron=reels                          → crée les vidéos prévues (2 par passage, toutes les 10 min)
//   GET ?cron=stories                        → stories d'actualité automatiques (dépêches + mouvements d'indices, 10 par jour max)
//   GET ?cron=articles                       → article de blog (kapitaro.fr/blog) pour chaque post validé, 3 par passage
// La clé Anthropic et la clé service Supabase ne quittent jamais le serveur.

import { createClient } from '@supabase/supabase-js';
import { reelConfig, reelVoices, writeReelScript, voiceOver, dispatchRender, dispatchWorkflow, cancelWorkflowRuns, ttsSettings, calmVoice } from './_reel.js';
import { TUTOS } from './_tuto.js';
import { DOSSIERS, duoScript } from './_dossier.js';
import { DUO_SYSTEM, DUO_SUBJECTS, DUO_DONE, duoPrompt, pickDuoSubjects, pickDecodeSubjects, cleanDuoScript, duoToolFor, DECODE_SYSTEM, decodePrompt, cleanDecodeScript, pickNewDecodeIdeas, NEW_DOSSIER_SYSTEM, newDossierPrompt, cleanNewDossier, VERIFY_SYSTEM, verifyPrompt } from './_duo.js';

// Voix des tutoriels : celles du Studio + voix à tester ajoutées par leur identifiant ElevenLabs
const TUTO_EXTRA_VOICES = ['bts16wA7hWMfnlEIHuRo', 'HuLbOdhRlvQQN8oPP0AJ'];
async function tutoVoices() {
  const base = (await reelVoices()).filter(v => v.id);
  if (!process.env.ELEVENLABS_API_KEY) return base;
  for (const id of TUTO_EXTRA_VOICES) {
    if (base.some(v => v.id === id)) continue;
    let name = 'Voix ' + id.slice(0, 6);
    try {
      const r = await fetch('https://api.elevenlabs.io/v1/voices/' + id, { headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY }, signal: AbortSignal.timeout(6000) });
      if (r.ok) { const j = await r.json(); if (j.name) name = String(j.name).split(' - ')[0].trim(); }
    } catch (e) {}
    base.push({ name: name + ' (test)', id });
  }
  return base;
}

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://soyyznyceqzimhoaffaw.supabase.co';
const SUPABASE_ANON = process.env.SUPABASE_ANON_KEY || 'sb_publishable_3_8eb6YbCfJ04Qihdy9ivw_NsQ4H_cu';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'maxencedemacedo@gmail.com';
const MODEL = 'claude-sonnet-5';
const sb = process.env.SUPABASE_SERVICE_KEY ? createClient(SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY) : null;

const allowedOrigin = (o) => o === 'https://kapitaro.fr' || o === 'https://www.kapitaro.fr' || /^https:\/\/investiq-[a-z0-9-]+\.vercel\.app$/.test(o);
const TEMPLATES = ['cover', 'text', 'number', 'list', 'steps', 'myth', 'versus', 'quote', 'compare', 'market', 'agenda', 'cta'];
const COLOR_THEMES = ['nuit', 'clair', 'violet', 'ocean', 'soleil'];   // + 'actu' pour les posts d'actualité

// Sujets de fond, tirés au sort pour varier les lots (pédagogie, jamais de recommandation de titre)
const SUBJECTS = [
  'les intérêts composés', "l'investissement programmé (investir chaque mois)", "qu'est-ce qu'un ETF", 'la diversification',
  "l'épargne de précaution", 'les frais et leur impact sur le long terme', 'le PEA expliqué simplement', "l'assurance vie expliquée simplement",
  'la différence entre épargner et investir', "l'inflation et ton pouvoir d'achat", 'les erreurs de débutant', 'fixer un objectif financier',
  'la volatilité et les baisses de marché', "le temps, meilleur allié de l'investisseur", 'les dividendes et leur réinvestissement',
  'actions, obligations, livrets : les différences', 'garder son calme quand les marchés baissent', 'le budget et la règle 50/30/20',
  "les biais psychologiques de l'investisseur", 'lire la répartition de son portefeuille', 'les taux directeurs expliqués simplement',
  'une action, c\'est quoi exactement ?', 'le compte-titres expliqué simplement', 'combien investir quand on débute',
];

// Formats éditoriaux : chaque post du lot en reçoit un différent, pour que le fil ne se ressemble pas
const FORMATS = [
  { key: 'mythes', label: 'Idées reçues', hint: '3 diapositives « myth » (idée reçue / réalité), puis une conclusion' },
  { key: 'etapes', label: 'Pas à pas', hint: 'une diapositive « steps » avec 4 étapes concrètes, encadrée de diapositives « text »' },
  { key: 'versus', label: 'Comparatif', hint: 'au moins une diapositive « versus » (deux colonnes), puis ce qu\'il faut retenir' },
  { key: 'erreurs', label: 'Erreurs à éviter', hint: '3 diapositives « text » avec kicker « Erreur n°1/2/3 », puis une « list » récapitulative' },
  { key: 'question', label: 'Question de la communauté', hint: 'la couverture pose une vraie question de débutant, les diapositives y répondent simplement, une « quote » résume la réponse' },
  { key: 'checklist', label: 'Check-list', hint: 'une diapositive « list » de 4 points à vérifier, avec des diapositives « text » d\'explication' },
  { key: 'chiffre', label: 'Le chiffre qui parle', hint: 'une seule diapositive « number » avec un chiffre des faits vérifiés, expliqué ensuite' },
];

// Faits chiffrés vérifiés (calculés ici) : l'IA n'a le droit d'utiliser que ceux-là
function fv(monthly, years, ratePct) {
  const i = ratePct / 100 / 12, n = years * 12;
  return monthly * ((Math.pow(1 + i, n) - 1) / i);
}
function verifiedFacts() {
  const rows = [];
  for (const m of [50, 100, 200]) for (const y of [10, 20, 30]) for (const r of [3, 5, 7]) {
    rows.push(`${m} €/mois pendant ${y} ans à ${r} %/an : ${Math.round(m * 12 * y).toLocaleString('fr-FR')} € versés → ≈ ${Math.round(fv(m, y, r) / 100) * 100} € (arrondi)`);
  }
  rows.push('Épargne de précaution : règle courante de 3 à 6 mois de dépenses indispensables.');
  return rows.join('\n');
}

const SYSTEM = `Tu es le responsable éditorial de Kapitaro, une app française qui aide les particuliers à suivre et comprendre leurs placements.
Tu écris des carrousels pour Instagram, Facebook, LinkedIn et TikTok : pédagogiques, clairs, chaleureux, en français, en tutoyant. Chaque post doit avoir sa personnalité : varie les accroches, le ton (curieux, rassurant, direct, amusé) et la structure.

RÈGLES ABSOLUES (réglementation AMF) :
- Contenu éducatif uniquement. Jamais de conseil personnalisé, jamais de recommandation d'acheter ou de vendre un titre, un fonds ou une crypto précis.
- Aucune prédiction de marché, aucune promesse de gain, aucun rendement présenté comme garanti. Tout rendement est « hypothétique ».
- N'utilise des chiffres précis QUE s'ils figurent dans les données fournies (faits vérifiés, données de marché, agenda). N'invente jamais de statistique, d'étude, de source ni d'explication causale.
- Pas de sensationnalisme ni de peur (pas de « krach », « tout perdre », « urgent »).
- N'affirme jamais que le temps efface ou compense les pertes, que les hausses compensent les baisses, ou que les baisses « pèsent moins » sur longue durée : le long terme ne garantit rien.
- N'utilise PAS la « règle des 72 », et pas plus d'une diapositive « number » par post.

FORMAT : réponds UNIQUEMENT avec un tableau JSON, sans texte autour. Chaque post :
{"title": "titre interne court",
 "slides": [ 5 à 7 objets ],
 "caption": "légende AÉRÉE, blocs séparés par une ligne vide (\\n\\n) : accroche (1 phrase avec un emoji) \\n\\n 2 à 4 phrases utiles \\n\\n une question pour faire réagir \\n\\n « 👉 … (lien en bio) » \\n\\n « Contenu éducatif, pas un conseil en investissement. »",
 "hashtags": "8 à 12 hashtags français pertinents, séparés par des espaces, dont #kapitaro"}
Types de diapositives (champ "t") :
- {"t":"cover","title":"accroche forte, max 70 car.","sub":"max 70 car.","emoji":"1 emoji facultatif","kicker":"étiquette facultative, max 20 car."}  ← toujours la 1re
- {"t":"text","kicker":"max 25 car.","title":"max 60 car.","body":"max 190 car."}
- {"t":"number","title":"contexte, max 45 car.","big":"chiffre court avec unité, ex. « 41 100 € » ou « 3 à 6 mois », max 12 car.","body":"max 150 car."}
- {"t":"list","title":"max 50 car.","items":["3 ou 4 éléments, max 55 car."],"note":"facultatif, max 110 car."}
- {"t":"steps","title":"max 50 car.","items":["3 ou 4 étapes, max 55 car."]}
- {"t":"myth","title":"facultatif, max 40 car.","myth":"idée reçue, max 90 car.","fact":"la réalité, max 130 car."}
- {"t":"versus","title":"max 45 car.","left":{"title":"max 18 car.","items":["3 éléments, max 30 car."]},"right":{…}}
- {"t":"quote","title":"phrase clé à retenir, max 100 car.","sub":"facultatif, max 70 car."}
- {"t":"compare","title":"max 60 car.","a":{"label":"…","value":"texte affiché","amount":nombre},"b":{…},"note":"max 110 car."}
- {"t":"cta","title":"max 45 car.","body":"max 110 car., invite vers un outil gratuit de kapitaro.fr ou l'app"}  ← toujours la dernière
Dans les titres, entoure 1 à 3 mots clés d'astérisques simples (*mot*) pour les mettre en couleur. Dans les textes, **double astérisque** pour le gras.
Outils gratuits existants à citer en fin de post quand c'est pertinent : simulateur d'intérêts composés, calculateur d'objectif d'épargne, simulateur de rendement d'un ETF MSCI World, calculateur d'épargne de précaution. L'app : suivi de portefeuille, score de santé sur 10, objectifs, assistant IA.`;

async function isAdmin(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return false;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON, Authorization: auth } });
  if (!r.ok) return false;
  const u = await r.json();
  return (u?.email || '').toLowerCase() === ADMIN_EMAIL.toLowerCase();
}

const clip = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
const shuffle = a => [...a].sort(() => Math.random() - 0.5);
function cleanSlide(s) {
  if (!s || !TEMPLATES.includes(s.t)) return null;
  const out = { t: s.t };
  for (const k of ['title', 'sub', 'kicker', 'body', 'big', 'note', 'myth', 'fact']) if (typeof s[k] === 'string') out[k] = clip(s[k], 260);
  if (typeof s.emoji === 'string') out.emoji = clip(s.emoji, 8);
  if ([...COLOR_THEMES, 'actu'].includes(s.theme)) out.theme = s.theme;
  if (Array.isArray(s.items)) out.items = s.items.filter(x => typeof x === 'string').slice(0, 5).map(x => clip(x, 90));
  for (const k of ['a', 'b']) if (s[k] && typeof s[k] === 'object') out[k] = { label: clip(s[k].label, 40), value: clip(s[k].value, 20), amount: Number(s[k].amount) || 0 };
  for (const k of ['left', 'right']) if (s[k] && typeof s[k] === 'object') out[k] = { title: clip(s[k].title, 30), items: (Array.isArray(s[k].items) ? s[k].items : []).filter(x => typeof x === 'string').slice(0, 4).map(x => clip(x, 50)) };
  if (Array.isArray(s.rows)) out.rows = s.rows.slice(0, 7).map(r => ({ label: clip(r?.label, 60), value: clip(r?.value, 40), when: clip(r?.when, 24), detail: clip(r?.detail, 80), change: Number.isFinite(Number(r?.change)) ? Number(r.change) : null }));
  // Un « grand chiffre » doit être un vrai chiffre court (évite les formules du type « 72 ÷ % »)
  if (out.t === 'number' && (!/\d/.test(out.big || '') || (out.big || '').length > 14 || /[÷×=]/.test(out.big || ''))) {
    return { t: 'text', kicker: out.title || '', title: out.big && out.big.length <= 60 ? out.big : (out.title || ''), body: out.body || '' };
  }
  return out;
}
function cleanPost(p, theme) {
  const slides = (Array.isArray(p?.slides) ? p.slides : []).map(cleanSlide).filter(Boolean).slice(0, 8);
  if (slides.length < 3) return null;
  slides.forEach(s => { s.theme = theme; });   // même ambiance sur tout le carrousel
  return { title: clip(p.title, 120) || 'Post', slides, caption: clip(p.caption, 2100), hashtags: clip(p.hashtags, 400) };
}

// Prochains créneaux de publication : lundi, mercredi, vendredi à 18 h 30 (heure de Paris ≈ 16 h 30 UTC)
function nextSlots(count) {
  const slots = [], d = new Date();
  d.setUTCHours(16, 30, 0, 0);
  while (slots.length < count) {
    d.setUTCDate(d.getUTCDate() + 1);
    if ([1, 3, 5].includes(d.getUTCDay())) slots.push(new Date(d).toISOString());
  }
  return slots;
}
// Heure de Paris → instant UTC (heure d'été et d'hiver gérées)
const PARIS_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Paris', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
function parisParts(ts) { const p = Object.fromEntries(PARIS_FMT.formatToParts(new Date(ts)).map(x => [x.type, x.value])); return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute }; }
function parisISO(y, m, d, h, mi) {
  const guess = Date.UTC(y, m - 1, d, h, mi), p = parisParts(guess);
  const offset = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - guess;
  return new Date(guess - offset).toISOString();
}
// Samedi suivant à 11 h 30, heure de Paris (bilan de la semaine)
function nextSaturday() {
  const t = parisParts(Date.now()), base = Date.UTC(t.y, t.m - 1, t.d), dow = new Date(base).getUTCDay();
  const dt = new Date(base + (((6 - dow + 7) % 7) || 7) * 86400000);
  return parisISO(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), 11, 30);
}

// Semaine type : un Reel par jour à 18 h 30 (styles alternés), un carrousel « à enregistrer » le mercredi midi,
// le bilan des marchés le samedi matin (préparé le vendredi soir avec les vrais chiffres).
const WEEK_PLAN = [
  { dow: 1, h: 18, m: 30, kind: 'agenda', reel: 'motion' },
  { dow: 3, h: 12, m: 30, kind: 'pedago', formats: ['checklist', 'erreurs'] },
  { dow: 3, h: 18, m: 30, kind: 'pedago', reel: 'motion', formats: ['chiffre', 'versus'] },
  { dow: 5, h: 18, m: 30, kind: 'pedago', reel: 'motion' },
  { dow: 6, h: 11, m: 30, kind: 'recap' },
  { dow: 0, h: 18, m: 30, kind: 'pedago', reel: 'real', angle: 'les projets de vie et la sérénité (épargner pour un projet, se sentir serein avec son argent)' },
];
// Les autres jours (mardi, jeudi, samedi) : un « Duo décodé » à 18 h 30, créé par le passage « cron=duo » du dimanche
// → un seul Reel par jour au total.
const DUO_DAYS = [2, 4, 6];
async function duoWeek() {
  const t = parisParts(Date.now()), base = Date.UTC(t.y, t.m - 1, t.d), dow = new Date(base).getUTCDay();
  const toMonday = ((8 - dow) % 7) || 7;
  const slots = DUO_DAYS.map(d => { const dt = new Date(base + (toMonday + (d + 6) % 7) * 86400000); return parisISO(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), 18, 30); });
  const times = slots.map(Date.parse);
  const { data: taken } = await sb.from('social_posts').select('scheduled_at').neq('status', 'rejected').neq('format', 'story')
    .gte('scheduled_at', new Date(Math.min(...times) - 3600000).toISOString()).lte('scheduled_at', new Date(Math.max(...times) + 3600000).toISOString());
  const free = slots.filter(s => !(taken || []).some(p => Math.abs(Date.parse(p.scheduled_at) - Date.parse(s)) < 45 * 60000));
  if (!free.length) return { duo: 0, skipped: 'créneaux déjà pris' };
  const r = await duoBatch({ mode: 'decode', count: free.length }, free);
  return { duo: r.posts.length, errors: r.errors };
}
// Vidéo prévue : créée automatiquement par le passage « cron=reels » (duo de voix en style animé, voix principale en style réel)
const plannedVideo = style => ({ status: 'planned', style, voice_pick: style === 'motion' ? 'duo' : '0', planned_at: new Date().toISOString() });

// ── Données réelles pour les posts d'actualité (jamais de données de secours inventées) ──
const DAYS_FR = ['Dim.', 'Lun.', 'Mar.', 'Mer.', 'Jeu.', 'Ven.', 'Sam.'];
// Calendrier économique : FMP si la formule le permet, sinon le calendrier public ForexFactory (semaine en cours + suivante)
async function fetchAgenda() {
  try { return await fetchAgendaFmp(); } catch (e) { console.warn('[social] agenda FMP :', e.message); }
  const feeds = ['thisweek', 'nextweek'].map(w => `https://nfs.faireconomy.media/ff_calendar_${w}.json`);
  const all = [];
  for (const u of feeds) {
    try { const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) }); const j = await r.json(); if (Array.isArray(j)) all.push(...j); } catch {}
  }
  const zones = { USD: 'États-Unis', EUR: 'Zone euro', GBP: 'Royaume-Uni' };
  const now = Date.now(), until = now + 7 * 86400000;
  const pick = level => all.filter(e => zones[e.country] && level.includes(e.impact) && Date.parse(e.date) > now && Date.parse(e.date) < until);
  let list = pick(['High']);
  if (list.length < 4) list = pick(['High', 'Medium']);
  const seen = new Set();
  const events = list.sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
    .filter(e => { const k = e.title + e.date; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 8)
    .map(e => {
      const p = parisParts(Date.parse(e.date)), d = new Date(Date.UTC(p.y, p.m - 1, p.d));
      return { when: `${DAYS_FR[d.getUTCDay()]} ${String(p.h).padStart(2, '0')}h${String(p.mi).padStart(2, '0')}`, event: e.title, zone: zones[e.country], estimate: e.forecast || null, previous: e.previous || null };
    });
  if (!events.length) throw new Error('Aucun rendez-vous économique majeur trouvé pour les 7 prochains jours');
  return events;
}
async function fetchAgendaFmp() {
  const key = process.env.FMP_API_KEY;
  if (!key) throw new Error('FMP_API_KEY manquante');
  const from = new Date(), to = new Date(Date.now() + 7 * 86400000);
  const url = `https://financialmodelingprep.com/stable/economic-calendar?from=${from.toISOString().slice(0, 10)}&to=${to.toISOString().slice(0, 10)}&apikey=${key}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const data = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(data)) throw new Error('Agenda économique indisponible pour le moment, réessaie plus tard');
  const zones = { US: 'États-Unis', EA: 'Zone euro', EMU: 'Zone euro', EU: 'Zone euro', FR: 'France', DE: 'Allemagne', GB: 'Royaume-Uni', UK: 'Royaume-Uni' };
  const events = data.filter(e => (e.impact || '').toLowerCase() === 'high' && zones[e.country])
    .sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(0, 8)
    .map(e => {
      const d = new Date(String(e.date).replace(' ', 'T') + 'Z');
      const paris = new Date(d.getTime() + 2 * 3600000);   // heure de Paris (été) : approximation affichée
      return { when: `${DAYS_FR[paris.getUTCDay()]} ${String(paris.getUTCHours()).padStart(2, '0')}h${String(paris.getUTCMinutes()).padStart(2, '0')}`, event: e.event, zone: zones[e.country], estimate: e.estimate ?? null, previous: e.previous ?? null };
    });
  if (!events.length) throw new Error('Aucun rendez-vous économique majeur trouvé pour les 7 prochains jours');
  return events;
}
const MARKETS = [
  { sym: '^FCHI', label: 'CAC 40', unit: 'pts' }, { sym: '^STOXX50E', label: 'Euro Stoxx 50', unit: 'pts' },
  { sym: '^GSPC', label: 'S&P 500', unit: 'pts' }, { sym: '^IXIC', label: 'Nasdaq', unit: 'pts' },
  { sym: 'GC=F', label: 'Or', unit: '$ l\'once' }, { sym: 'EURUSD=X', label: 'Euro / dollar', unit: '$' },
];
async function fetchMarkets() {
  const rows = await Promise.all(MARKETS.map(async m => {
    try {
      const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(m.sym)}?range=1mo&interval=1d`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      const closes = (j?.chart?.result?.[0]?.indicators?.quote?.[0]?.close || []).filter(v => typeof v === 'number');
      if (closes.length < 6) return null;
      const last = closes[closes.length - 1], prev = closes[closes.length - 6];
      const value = m.sym === 'EURUSD=X' ? last.toFixed(3).replace('.', ',') : Math.round(last).toLocaleString('fr-FR');
      return { label: m.label, value: `${value} ${m.unit}`, change: Math.round((last / prev - 1) * 1000) / 10 };
    } catch { return null; }
  }));
  const ok = rows.filter(Boolean);
  if (ok.length < 3) throw new Error('Données de marché indisponibles pour le moment, réessaie plus tard');
  return ok;
}
async function fetchHeadlines() {
  if (!process.env.FINNHUB_API_KEY) return [];
  try {
    const r = await fetch(`https://finnhub.io/api/v1/news?category=general&token=${process.env.FINNHUB_API_KEY}`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const since = Date.now() / 1000 - 5 * 86400;
    return (Array.isArray(j) ? j : []).filter(n => n.datetime > since && n.headline).slice(0, 8).map(n => `${n.headline} (${n.source})`);
  } catch { return []; }
}

// Coût des appels IA du Studio, enregistré dans ai_usage_log (user_id vide, étiquette « studio: ») pour le tableau de bord
const PRICING = { 'claude-sonnet-5': { in: 2.0, out: 10.0 }, 'claude-haiku-4-5-20251001': { in: 1.0, out: 5.0 } };
function logStudioUsage(model, usage, system) {
  if (!usage || !sb) return;
  const p = PRICING[model] || PRICING['claude-sonnet-5'];
  const label = system === SYSTEM ? 'studio:posts' : /^Tu es le rédacteur web/.test(system) ? 'studio:blog' : /^Tu es l'éditeur des stories/.test(system) ? 'studio:stories' : /^Tu es le réalisateur/.test(system) ? 'studio:videos' : 'studio:autre';
  sb.from('ai_usage_log').insert({ user_id: null, model, input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0,
    cost_usd: (usage.input_tokens || 0) / 1e6 * p.in + (usage.output_tokens || 0) / 1e6 * p.out, call_label: label }).then(() => {}, () => {});
}
// opts.effort : réflexion plus courte (sinon la réflexion peut consommer tout max_tokens et la réponse arrive vide) ; opts.maxTokens : plafond
async function askClaude(prompt, system = SYSTEM, model = MODEL, opts = {}) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY manquante');
  const body = { model, max_tokens: opts.maxTokens || (model === MODEL ? 8000 : 2000), system, messages: [{ role: 'user', content: prompt }] };
  if (opts.effort) body.output_config = { effort: opts.effort };
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data?.error?.message || 'Erreur IA');
  logStudioUsage(model, data.usage, system);
  const text = (data.content || []).map(c => c.text || '').join('');
  try { const arr = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1)); return Array.isArray(arr) ? arr : []; }
  catch {
    // Objet seul renvoyé au lieu d'un tableau (le 1er « [ » est alors à l'intérieur) : on lit l'objet
    try { const o = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); if (o && typeof o === 'object') return [o]; } catch {}
    console.warn('[askClaude] illisible', data.stop_reason, text.length, text.slice(0, 200), '…', text.slice(-300));
    throw new Error('Réponse IA illisible, réessaie');
  }
}

// Posts pédagogiques : sujets, formats et ambiances tous différents dans le lot
async function pedagogical(count, used) {
  const subjects = shuffle(SUBJECTS).slice(0, count), formats = shuffle(FORMATS).slice(0, count), themes = shuffle(COLOR_THEMES).slice(0, count);
  const plan = subjects.map((s, i) => `Post ${i + 1} : sujet « ${s} », format « ${formats[i].label} » (${formats[i].hint}).`).join('\n');
  const arr = await askClaude(`Écris ${count} posts pédagogiques, dans cet ordre :\n${plan}\nChaque post doit être très différent des autres (accroche, ton, structure). Évite de refaire ces posts déjà publiés : ${used.slice(0, 25).join(' | ') || 'aucun'}.\nFaits vérifiés utilisables :\n${verifiedFacts()}`);
  return arr.slice(0, count).map((p, i) => cleanPost(p, themes[i % themes.length])).filter(Boolean);
}

// Agenda : les rendez-vous économiques majeurs des 7 prochains jours (données FMP réelles)
async function agendaPost() {
  const events = await fetchAgenda();
  const list = events.map(e => `- ${e.when} · ${e.zone} · ${e.event}${e.estimate != null ? ` (prévision ${e.estimate})` : ''}${e.previous != null ? ` (précédent ${e.previous})` : ''}`).join('\n');
  const arr = await askClaude(`Écris 1 post « Les rendez-vous économiques de la semaine » à partir de ces événements réels (heures de Paris) :\n${list}\n
Structure : couverture (kicker « L'agenda de la semaine », emoji 📅), puis UNE diapositive {"t":"agenda","title":"…","rows":[{"when":"Mar. 14h30","label":"nom de l'événement traduit en français simple","detail":"zone, max 40 car."}]} avec 4 à 6 événements choisis parmi la liste (recopie exactement les jours et heures), puis 2 ou 3 diapositives « text » qui expliquent simplement ce que mesurent les 2 événements les plus importants et pourquoi les marchés les regardent, sans rien prédire, puis la cta.
Ajoute dans la légende « Ce post ne prédit pas l'évolution des marchés. ».`);
  const p = cleanPost(arr[0], 'actu');
  if (!p) throw new Error('Post agenda inexploitable, réessaie');
  return { ...p, kind: 'actu' };
}

// Bilan de la semaine : variations réelles sur 5 séances (tableau généré par le serveur, jamais par l'IA)
async function recapPost() {
  const [rows, headlines] = await Promise.all([fetchMarkets(), fetchHeadlines()]);
  const table = rows.map(r => `- ${r.label} : ${r.change > 0 ? '+' : ''}${String(r.change).replace('.', ',')} % sur 5 séances (${r.value})`).join('\n');
  const arr = await askClaude(`Écris 1 post « La semaine des marchés » à partir de ces données réelles :\n${table}\n${headlines.length ? `Titres d'actualité de la semaine (en anglais, sources indiquées) :\n${headlines.join('\n')}\n` : ''}
Structure : couverture (kicker « Bilan de la semaine », emoji 📈 ou 📉 selon la tendance générale), puis 2 ou 3 diapositives « text » qui résument les mouvements en français simple (tu peux citer 1 ou 2 titres d'actualité en précisant la source, SANS affirmer de lien de cause à effet), puis une diapositive « quote » qui rappelle une règle de bon sens de l'investisseur de long terme, puis la cta.
NE crée PAS de tableau de marché : il sera ajouté automatiquement en 2e position. Ajoute dans la légende « Données sur 5 séances. Les performances passées ne préjugent pas des performances futures. ».`);
  const p = cleanPost(arr[0], 'actu');
  if (!p) throw new Error('Post bilan inexploitable, réessaie');
  p.slides.splice(1, 0, { t: 'market', title: 'La semaine des *marchés*', rows: rows.map(r => ({ label: r.label, value: r.value, change: r.change })), note: 'Variations sur 5 séances, données de marché.', theme: 'actu' });
  return { ...p, kind: 'actu' };
}

// Post d'actualité sur un événement décrit par l'admin
async function topicPost(topic) {
  const arr = await askClaude(`Écris 1 post d'actualité sur cet événement, publié aujourd'hui : « ${clip(topic, 400)} ».
Angle : explique simplement ce que c'est et ce que ça peut changer concrètement pour l'épargne d'un particulier, sans rien prédire et sans dire quoi faire. Reste factuel : n'affirme que ce qui est contenu dans la description ci-dessus ; si un détail manque, reste général. Couverture avec kicker « Actu ». Ajoute dans la légende « Ce post ne prédit pas l'évolution des marchés. ».
Faits vérifiés utilisables :\n${verifiedFacts()}`);
  const p = cleanPost(arr[0], 'actu');
  if (!p) throw new Error('Post inexploitable, réessaie');
  return { ...p, kind: 'actu' };
}

// Posts pédagogiques pour des créneaux précis (format imposé ou angle donné), écrits par paquets de 4 en parallèle
async function pedagogicalFor(specs, used) {
  const subjects = shuffle(SUBJECTS);
  const chunks = [];
  for (let i = 0; i < specs.length; i += 4) chunks.push(specs.slice(i, i + 4).map((s, k) => ({ ...s, subject: subjects[(i + k) % subjects.length] })));
  const out = await Promise.all(chunks.map(async ch => {
    const plan = ch.map((s, i) => {
      const f = FORMATS.find(x => s.formats && x.key === s.formats[Math.floor(Math.random() * s.formats.length)]) || shuffle(FORMATS)[0];
      return `Post ${i + 1} : sujet « ${s.subject} »${s.angle ? `, angle : ${s.angle}` : ''}, format « ${f.label} » (${f.hint}).${s.reel ? ' Il servira aussi de base à une vidéo courte : une idée centrale simple et concrète.' : ''}`;
    }).join('\n');
    try {
      const arr = await askClaude(`Écris ${ch.length} posts pédagogiques, dans cet ordre :\n${plan}\nChaque post doit être très différent des autres (accroche, ton, structure). Évite de refaire ces posts déjà publiés : ${used.slice(0, 25).join(' | ') || 'aucun'}.\nFaits vérifiés utilisables :\n${verifiedFacts()}`);
      return ch.map((s, i) => cleanPost(arr[i], shuffle(COLOR_THEMES)[0]));
    } catch (e) { console.warn('[social] pédagogie :', e.message); return ch.map(() => null); }
  }));
  return out.flat();
}

// Semaine suivante (lancée le dimanche) : ne remplit que les créneaux encore libres
async function weeklyPlan() {
  const t = parisParts(Date.now()), base = Date.UTC(t.y, t.m - 1, t.d), dow = new Date(base).getUTCDay();
  const toMonday = ((8 - dow) % 7) || 7;
  const slots = WEEK_PLAN.filter(s => s.kind !== 'recap').map(s => {
    const dt = new Date(base + (toMonday + (s.dow + 6) % 7) * 86400000);
    return { ...s, at: parisISO(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), s.h, s.m) };
  });
  const times = slots.map(s => Date.parse(s.at));
  const { data: taken } = await sb.from('social_posts').select('scheduled_at').neq('status', 'rejected').neq('format', 'story')
    .gte('scheduled_at', new Date(Math.min(...times) - 3600000).toISOString()).lte('scheduled_at', new Date(Math.max(...times) + 3600000).toISOString());
  const free = slots.filter(s => !(taken || []).some(p => Math.abs(Date.parse(p.scheduled_at) - Date.parse(s.at)) < 45 * 60000));
  if (!free.length) return [];
  const { data: recent } = await sb.from('social_posts').select('title').order('created_at', { ascending: false }).limit(40);
  const used = (recent || []).map(r => r.title).filter(Boolean);
  const agendaSlot = free.find(s => s.kind === 'agenda');
  const pedSlots = free.filter(s => s.kind === 'pedago');
  const [agenda, peds] = await Promise.all([
    agendaSlot ? agendaPost().catch(e => { console.warn('[social] agenda :', e.message); return null; }) : null,
    pedagogicalFor(agendaSlot ? [...pedSlots, { ...agendaSlot, kind: 'pedago', backup: true }] : pedSlots, used),
  ]);
  const rows = [];
  const row = (p, s) => ({ ...p, scheduled_at: s.at, status: 'draft', ...(s.reel ? { video_script: plannedVideo(s.reel) } : {}) });
  pedSlots.forEach((s, i) => { if (peds[i]) rows.push(row({ kind: 'weekly', ...peds[i] }, s)); });
  if (agendaSlot) { const p = agenda || peds[pedSlots.length]; if (p) rows.push(row(agenda ? p : { kind: 'weekly', ...p }, agendaSlot)); }
  if (!rows.length) throw new Error('Aucun post exploitable pour la semaine');
  const { data: inserted, error } = await sb.from('social_posts').insert(rows).select();
  if (error) throw error;
  return inserted;
}

// ── Stories d'actualité : ce qui peut faire bouger les marchés, publié automatiquement ──
const STORY_MODEL = process.env.STORY_MODEL || 'claude-haiku-4-5-20251001';   // tri rapide et peu coûteux
const STORIES_PER_DAY = 10;
const STORY_SYSTEM = `Tu es l'éditeur des stories Instagram « actu » de Kapitaro, une app française qui aide les particuliers à suivre leurs placements.
On te donne des dépêches récentes (souvent en anglais) et des mouvements d'indices. Sélectionne UNIQUEMENT les informations qui peuvent vraiment influencer les marchés suivis par des particuliers français : grandes entreprises (CAC 40, grandes valeurs européennes et américaines), banques centrales, chiffres économiques majeurs, fusions et rachats, gros contrats, résultats marquants, forte variation d'un indice. Ignore tout le reste (people, faits divers, petites sociétés, cryptomonnaies, opinions, analyses, promotions). S'il n'y a rien d'important, réponds [].

RÈGLES ABSOLUES (réglementation AMF) :
- Uniquement des faits présents dans la dépêche. N'invente aucun chiffre, aucune cause, aucune conséquence.
- Aucune prédiction, aucune recommandation (jamais « acheter », « vendre », « opportunité »), aucun avis.
- Ton neutre et sobre, pas de sensationnalisme ni de mot qui fait peur (pas « krach », « panique », « effondrement »).

FORMAT : un tableau JSON, sans texte autour :
[{"ref": numéro de la dépêche, "company": "nom court de l'entreprise ou de l'indice", "kicker": "ACTU" ou "MARCHÉS",
  "title": "titre factuel en français, max 60 caractères", "facts": "1 ou 2 phrases factuelles en français, max 170 caractères",
  "source": "nom du média source", "value": "variation chiffrée si elle est fournie, ex. « −1,8 % » (sinon vide)",
  "photo": "2 à 4 mots EN ANGLAIS décrivant une vraie photo du SECTEUR d'activité, jamais la marque ni un logo : ex. « computer chips close up », « oil refinery », « airplane assembly line », « pharmaceutical laboratory », « luxury boutique window », « stock exchange trading chart ». Pour les indices et la bourse, écris toujours « stock exchange trading chart », jamais le mot « market » seul (il ramène des marchés alimentaires)"}]`;

// ── Week-end (bourses fermées, pas d'actu) : stories pédagogiques à la place des stories d'actu ──
// 2 par jour au plus, espacées d'au moins 4 h, entre 10 h et 19 h ; jamais le même sujet deux fois en 60 jours.
const PEDA_PER_DAY = 2;
const PEDA_SYSTEM = `Tu écris des stories Instagram pédagogiques pour Kapitaro, une app française qui aide les particuliers débutants à comprendre et suivre leur épargne.
Chaque story explique UNE notion simple et intemporelle : intérêts composés, règle de 72, diversification, ETF, frais de gestion, inflation, épargne de précaution, investissement régulier (DCA), volatilité, horizon de placement, PEA, assurance-vie, dividende, rendement vs risque, biais psychologiques de l'investisseur, etc.

RÈGLES ABSOLUES (réglementation AMF) :
- Pédagogie uniquement : aucune recommandation (jamais « acheter », « vendre », « opportunité »), aucune promesse de gain, aucun produit ni entreprise cité.
- Aucun taux, plafond ou chiffre qui change avec le temps (taux du Livret A, plafonds actuels, cours…) : seulement des définitions, des règles de calcul et des exemples chiffrés présentés comme des exemples.
- Ton simple, chaleureux, tutoiement, phrases courtes. Pas de mot qui fait peur.

FORMAT : un tableau JSON d'UN seul élément, sans texte autour :
[{"company": "la notion en 1 à 3 mots, ex. « Intérêts composés »", "value": "un chiffre ou symbole marquant tiré de l'exemple, ex. « ×2 », « 72 », « 3 à 6 mois » (sinon vide)",
  "title": "l'idée clé en français, max 60 caractères", "facts": "1 ou 2 phrases d'explication avec un exemple simple, max 170 caractères",
  "photo": "2 à 4 mots EN ANGLAIS décrivant une photo neutre et apaisante en lien avec l'idée, sans personne reconnaissable ni signe religieux : ex. « coins growing plant », « calculator notebook desk », « piggy bank wooden table »"}]`;

async function pedagogyStory(now, recent, today) {
  if (now.h < 10 || now.h >= 19) return { skipped: 'week-end : hors horaires des stories pédagogiques (10 h – 19 h)' };
  const peda = today.filter(p => p.video_script && p.video_script.pedagogy);
  if (peda.length >= PEDA_PER_DAY) return { skipped: 'week-end : ' + PEDA_PER_DAY + ' stories pédagogiques déjà faites aujourd\'hui' };
  if (today.some(p => Date.now() - Date.parse(p.created_at) < 4 * 3600000)) return { skipped: 'week-end : story récente (moins de 4 h)' };
  const { data: past } = await sb.from('social_posts').select('title').eq('format', 'story').gte('created_at', new Date(Date.now() - 60 * 86400000).toISOString()).like('title', 'Story · À savoir%');
  const done = (past || []).map(p => p.title.replace(/^Story · À savoir · /, '')).slice(0, 60);
  const picks = await askClaude(`Une story. Sujets déjà traités récemment (à NE PAS reprendre) : ${done.join(' ; ') || 'aucun'}`, PEDA_SYSTEM, STORY_MODEL);
  const s = picks[0];
  if (!s || !s.company || !s.title) return { skipped: 'week-end : aucune story pédagogique proposée' };
  const story = { kicker: 'À SAVOIR', company: clip(s.company, 30), title: clip(s.title, 80), facts: clip(s.facts, 200), source: '', value: clip(s.value || '', 14), photo: clip(s.photo || 'coins growing plant', 60) };
  if (/ach[eè]te|vend(s|ez)\b|opportunit|garanti|sans risque|krach|panique/i.test(story.title + ' ' + story.facts)) return { skipped: 'week-end : texte écarté par le garde-fou AMF' };
  const { data: row, error } = await sb.from('social_posts').insert({
    kind: 'story', format: 'story', status: 'draft', title: `Story · À savoir · ${story.company}`,
    slides: [{ t: 'text', kicker: story.kicker, title: story.title, body: story.facts }], caption: '', hashtags: '',
    platforms: ['instagram', 'facebook'], scheduled_at: new Date().toISOString(),
    video_script: { type: 'story', status: 'queued', pedagogy: true, news_id: 'peda-' + story.company.toLowerCase(), story, queued_at: new Date().toISOString() },
  }).select().single();
  if (error) return { skipped: 'week-end : ' + error.message };
  try { await dispatchRender(row.id); }
  catch (e) { await sb.from('social_posts').update({ video_script: { ...row.video_script, status: 'error', error: e.message } }).eq('id', row.id); }
  return { stories: [story.title], pedagogy: true };
}

async function newsStories() {
  const now = parisParts(Date.now());
  if (now.h < 7 || now.h >= 22) return { skipped: 'hors horaires (7 h – 22 h)' };
  const midnight = parisISO(now.y, now.m, now.d, 0, 0);
  const { data: recent } = await sb.from('social_posts').select('created_at, video_script').eq('format', 'story').gte('created_at', new Date(Date.now() - 3 * 86400000).toISOString());
  const today = (recent || []).filter(p => p.created_at >= midnight);
  const { data: lim } = await sb.from('app_tokens').select('value').eq('name', 'stories_per_day').maybeSingle();
  const perDay = Math.max(0, parseInt(lim?.value, 10) || STORIES_PER_DAY);
  const left = perDay - today.length;
  if (left <= 0) return { skipped: 'limite de ' + perDay + ' stories atteinte aujourd\'hui' };
  if (today.some(p => Date.now() - Date.parse(p.created_at) < 20 * 60000)) return { skipped: 'story récente (moins de 20 min)' };
  const seen = new Set((recent || []).map(p => p.video_script && p.video_script.news_id).filter(Boolean));
  const wd = new Date(Date.UTC(now.y, now.m - 1, now.d)).getUTCDay();
  if (wd === 0 || wd === 6) return await pedagogyStory(now, recent, today);

  // Candidats : mouvements forts d'indices (± 1,5 % sur la séance) et dépêches des 90 dernières minutes
  const items = [];
  const day = `${now.y}${String(now.m).padStart(2, '0')}${String(now.d).padStart(2, '0')}`;
  for (const m of [{ sym: '^FCHI', label: 'CAC 40' }, { sym: '^GSPC', label: 'S&P 500' }, { sym: '^IXIC', label: 'Nasdaq' }]) {
    try {
      const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(m.sym)}?range=1d&interval=5m`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
      const meta = (await r.json())?.chart?.result?.[0]?.meta || {};
      const last = meta.regularMarketPrice, prev = meta.chartPreviousClose || meta.previousClose;
      if (!last || !prev) continue;
      const chg = Math.round((last / prev - 1) * 1000) / 10;
      const id = `idx-${m.sym}-${day}-${chg >= 0 ? 'up' : 'down'}`;
      if (Math.abs(chg) >= 1.5 && !seen.has(id)) items.push({ id, text: `${m.label} : ${chg > 0 ? '+' : ''}${String(chg).replace('.', ',')} % sur la séance du jour (niveau ${Math.round(last).toLocaleString('fr-FR')} points). Données de marché.`, source: 'Données de marché' });
    } catch {}
  }
  if (process.env.FINNHUB_API_KEY) {
    try {
      const r = await fetch(`https://finnhub.io/api/v1/news?category=general&token=${process.env.FINNHUB_API_KEY}`, { signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      const since = Date.now() / 1000 - 90 * 60;
      (Array.isArray(j) ? j : []).filter(n => n.datetime > since && n.headline && !seen.has('fh-' + n.id)).slice(0, 15)
        .forEach(n => items.push({ id: 'fh-' + n.id, text: `${n.headline}. ${String(n.summary || '').slice(0, 280)}`, source: n.source || '' }));
    } catch {}
  }
  if (!items.length) return { skipped: 'aucune nouvelle info' };

  const list = items.map((it, i) => `${i + 1}. [${it.source}] ${it.text}`).join('\n');
  const picks = (await askClaude(`Au plus ${Math.min(2, left)} stories. Dépêches et mouvements :\n${list}`, STORY_SYSTEM, STORY_MODEL)).slice(0, Math.min(2, left));
  const made = [];
  for (const s of picks) {
    const it = items[(parseInt(s.ref, 10) || 0) - 1];
    if (!it || !s.title || !s.company) continue;
    const story = { kicker: s.kicker === 'MARCHÉS' ? 'MARCHÉS' : 'ACTU', company: clip(s.company, 30), title: clip(s.title, 80), facts: clip(s.facts, 200), source: clip(s.source || it.source, 40), value: clip(s.value || '', 12), photo: clip(String(s.photo || '').replace(/[^A-Za-z ]/g, ' '), 50) };
    if (/panique|krach|effondr|ach[eè]te|vend(s|ez)\b|opportunit/i.test(story.title + ' ' + story.facts)) continue;   // garde-fou AMF
    const { data: row, error } = await sb.from('social_posts').insert({
      kind: 'story', format: 'story', status: 'draft', title: `Story · ${story.company} : ${story.title}`,
      slides: [{ t: 'text', kicker: story.kicker, title: story.title, body: story.facts }], caption: '', hashtags: '',
      platforms: ['instagram', 'facebook'], scheduled_at: new Date().toISOString(),
      video_script: { type: 'story', status: 'queued', news_id: it.id, story, queued_at: new Date().toISOString() },
    }).select().single();
    if (error) { console.warn('[stories]', error.message); continue; }
    try { await dispatchRender(row.id); made.push(story.title); }
    catch (e) { await sb.from('social_posts').update({ video_script: { ...row.video_script, status: 'error', error: e.message } }).eq('id', row.id); }
  }
  return { stories: made };
}

// ── Blog : un article pédagogique développé pour chaque post validé (visible sur /blog à la date de publication du post) ──
const ARTICLE_SYSTEM = `Tu es le rédacteur web de Kapitaro, une app française qui aide les particuliers à suivre et comprendre leurs placements.
À partir d'un post validé pour les réseaux sociaux, tu écris un ARTICLE DE BLOG pédagogique de 600 à 900 mots, en français, en tutoyant, clair et concret, pensé pour être bien trouvé sur Google par des débutants.

RÈGLES ABSOLUES (réglementation AMF) :
- Contenu éducatif uniquement. Jamais de conseil personnalisé, jamais de recommandation d'acheter ou de vendre un titre, un fonds ou une crypto précis, jamais de nom de produit financier précis.
- Aucune prédiction, aucune promesse de gain : tout rendement est « hypothétique ». Rappelle le risque de perte en capital quand tu parles d'investir.
- N'utilise que les chiffres du post ou des faits vérifiés fournis. N'invente aucune statistique, étude ou source.
- N'affirme jamais que le temps efface les pertes ou que le marché finit toujours par remonter. Pas de sensationnalisme.

RÉFÉRENCEMENT :
- "title" : la question ou l'expression que tape un débutant sur Google, max 65 caractères (ex. « C'est quoi un ETF ? Explication simple pour débuter »).
- "description" : résumé accrocheur de 140 à 155 caractères.
- "slug" : 3 à 6 mots en minuscules, sans accents, séparés par des tirets (ex. « etf-explication-simple »).
- Intègre naturellement 1 ou 2 liens internes au format [texte du lien](/chemin) vers les outils gratuits pertinents : /simulateur-interets-composes, /calculateur-objectif-epargne, /rendement-etf-msci-world, /epargne-de-precaution, /simulateur-investissement-programme, /calculateur-frais-placement, /calculateur-inflation, /budget-50-30-20, /calculateur-petites-depenses, /calculateur-abonnements, /cout-credit-consommation, /remboursement-dettes, /faq.

FORMAT : réponds UNIQUEMENT par un tableau JSON contenant UN seul objet :
[{"title": "…", "description": "…", "slug": "…", "intro": ["2 paragraphes d'introduction"],
  "sections": [{"h2": "intertitre", "paragraphs": ["2 ou 3 paragraphes"], "bullets": ["facultatif, 3 à 5 points"]}],
  "faq": [{"q": "question courte", "a": "réponse de 1 à 3 phrases"}]}]
4 à 6 sections, 3 ou 4 questions de FAQ. Dans les textes, **double astérisque** pour le gras.`;

const slugify = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70);
async function writeArticle(post, takenSlugs) {
  const content = JSON.stringify({ titre: post.title, diapositives: post.slides, legende: post.caption });
  // Guide débutant (sans post) : article plus long sur une question très recherchée
  const isGuide = post.format === 'guide', topic = (post.slides || [])[0] || {};
  const ask = isGuide
    ? `Écris un GUIDE COMPLET pour débutants, de 1 200 à 1 600 mots, avec 6 à 8 sections et 4 questions de FAQ, sur le sujet : « ${topic.title} ». Angle : ${topic.body || 'pédagogique et concret'}. Titre proche de ce que tape un débutant sur Google.`
    : `Écris l'article de blog à partir de ce post :\n${content}`;
  const [a] = await askClaude(`${ask}\n\nFaits vérifiés utilisables :\n${verifiedFacts()}`, ARTICLE_SYSTEM);
  if (!a || !a.title || !Array.isArray(a.sections) || a.sections.length < 3) throw new Error('Article inexploitable');
  const text = JSON.stringify(a);
  if (/compens|rattrap|remonte(nt)? toujours|finit (toujours )?par remonter|sans (aucun )?risque de perte|garanti(e)? de gagner/i.test(text)) throw new Error('Article écarté (formulation interdite)');
  let slug = slugify(a.slug || a.title) || slugify(post.title) || 'article';
  if (takenSlugs.has(slug)) slug = slug + '-' + post.id.slice(0, 6);
  takenSlugs.add(slug);
  const cl = (s, n) => clip(String(s || ''), n);
  return {
    slug, title: cl(a.title, 90), description: cl(a.description, 170),
    intro: (a.intro || []).slice(0, 3).map(p => cl(p, 900)),
    sections: a.sections.slice(0, 9).map(s => ({ h2: cl(s.h2, 120), paragraphs: (s.paragraphs || []).slice(0, 4).map(p => cl(p, 1200)), bullets: (s.bullets || []).slice(0, 6).map(b => cl(b, 220)) })),
    faq: (a.faq || []).slice(0, 5).map(f => ({ q: cl(f.q, 160), a: cl(f.a, 500) })).filter(f => f.q && f.a),
    written_at: new Date().toISOString(),
  };
}
async function articlesCron() {
  const { data: todo } = await sb.from('social_posts').select('id, title, slides, caption, format').in('status', ['approved', 'publishing', 'published'])
    .is('article', null).neq('format', 'story').order('scheduled_at', { ascending: true }).limit(3);
  if (!todo || !todo.length) return { articles: 0 };
  const { data: existing } = await sb.from('social_posts').select('article').not('article', 'is', null);
  const taken = new Set((existing || []).map(p => p.article && p.article.slug).filter(Boolean));
  const out = await Promise.all(todo.map(async p => {
    try { const article = await writeArticle(p, taken); await sb.from('social_posts').update({ article }).eq('id', p.id); return article.slug; }
    catch (e) { console.warn('[articles]', p.title, e.message); await sb.from('social_posts').update({ article: { error: e.message, at: new Date().toISOString() } }).eq('id', p.id); return null; }
  }));
  return { articles: out.filter(Boolean) };
}

// Vidéo d'un post : script (IA) + voix, puis fabrication lancée sur GitHub Actions
// Vidéos pub : 3 accroches à tester sur la même suite (problème → appli → appel). Jamais publiées automatiquement
// (statut « ad ») : téléchargées depuis le Studio puis importées dans le Gestionnaire de publicités.
const AD_END = [
  { v: 'app', screen: 'portfolio', lines: ['Tout ton argent,', 'au même *endroit*'], say: 'Avec Kapitaro, tu vois tout ton argent au même endroit.' },
  { v: 'app', screen: 'score', lines: ['Un *score* sur 10'], say: "Un score sur dix te dit ce qui va bien, et ce qu'il faut améliorer." },
  { v: 'app', screen: 'chat', lines: ['Tes questions,', '*sans jargon*'], say: "Et tu poses tes questions à l'IA, en français, sans jargon." },
  { v: 'cta', lines: ["C'est *gratuit*"], button: 'Créer mon compte gratuit', site: 'kapitaro.fr', legal: 'Outil éducatif. Investir comporte des risques.', say: "C'est gratuit. Lance-toi en deux minutes." },
];
const AD_END_SHORT = [
  { v: 'app', screen: 'portfolio', lines: ['Tout ton argent,', 'au même *endroit*'], say: 'Kapitaro réunit tout ton argent au même endroit.' },
  { v: 'app', screen: 'score', lines: ['Un *score* sur 10'], say: 'Un score sur dix te montre quoi améliorer.' },
  { v: 'app', screen: 'chat', lines: ['Tes questions,', '*sans jargon*'], say: "Et l'IA répond à tes questions, sans jargon." },
  { v: 'cta', lines: ["C'est *gratuit*"], button: 'Créer mon compte gratuit', site: 'kapitaro.fr', legal: 'Outil éducatif. Investir comporte des risques.', say: "C'est gratuit. Lance-toi." },
];
const AD_HOOKS_SHORT = { 'pub-a': 'Tu veux investir, mais par où commencer ?', 'pub-b': 'Ton épargne dort sur un livret ?', 'pub-c': "T'as un PEA, mais tu sais pas où t'en es ?" };
const AD_VARIANTS = [
  { key: 'pub-a', title: 'Pub A · Tu veux investir… mais par où commencer ?', beats: [
    { v: 'hook', lines: ['Tu veux *investir*…', 'mais par où', '*commencer* ?'], say: 'Tu veux investir… mais tu sais pas par où commencer ?' },
    { v: 'words', lines: ['Tout le monde', 'en *parle*'], items: ['ETF', 'PEA', 'Actions', 'Frais', 'Assurance vie', 'Diversification'], say: "ETF, PEA, actions… tout le monde en parle, personne t'explique." }] },
  { key: 'pub-b', title: 'Pub B · Ton épargne dort sur un livret ?', beats: [
    { v: 'hook', lines: ['Ton épargne', '*dort* sur', 'un livret ?'], say: 'Ton épargne dort sur un livret ? Voilà comment y voir clair.' },
    { v: 'words', lines: ['Par où', '*commencer* ?'], items: ['ETF', 'PEA', 'Actions', 'Frais', 'Assurance vie', 'Risque'], say: 'ETF, PEA, actions… on ne sait jamais par où commencer.' }] },
  { key: 'pub-c', title: "Pub C · T'as un PEA… mais tu sais pas où t'en es ?", beats: [
    { v: 'hook', lines: ["T'as un *PEA*…", 'mais tu sais pas', "où t'en *es* ?"], say: "T'as un PEA… mais tu sais pas vraiment où t'en es ?" },
    { v: 'words', lines: ['Difficile', "d'y voir *clair*"], items: ['Lignes', 'Frais', 'Répartition', 'Performance', 'Risque', 'Courtiers'], say: "Entre les lignes, les frais et la répartition, difficile d'y voir clair." }] },
];
async function createAds({ short = false } = {}) {
  const voices = await reelVoices();
  const voice = voices.find(v => /adrien/i.test(v.name)) || voices[0];
  const made = [];
  for (const ad of AD_VARIANTS) {
    const key = short ? ad.key + '-15s' : ad.key;
    const beats = (short ? [{ ...ad.beats[0], say: AD_HOOKS_SHORT[ad.key] }, ...AD_END_SHORT] : [...ad.beats, ...AD_END]).map(b => ({ ...b, voice: 0 }));
    const title = short ? ad.title.replace(/^Pub ([ABC]) ·/, 'Pub $1 (15 s) ·') : ad.title;
    const { data: row, error } = await sb.from('social_posts').insert({ kind: 'ad', format: 'ad', status: 'ad', title, slides: [], platforms: [],
      caption: `https://kapitaro.fr/commencer?utm_source=meta&utm_campaign=${key}` }).select().single();
    if (error) throw error;
    const segments = voice.id ? await voiceOver({ beats, voices: [voice], sb, id: row.id, speed: 1.15 }) : [];
    const script = { v: 1, style: 'motion', ad: key, voice: voice.name, beats, segments, edge_voices: voice.id ? undefined : [voice.edge], created_at: new Date().toISOString() };
    let status = 'queued', err = null;
    try { await dispatchRender(row.id); } catch (e) { status = 'error'; err = e.message; }
    const { data, error: e2 } = await sb.from('social_posts').update({ video_script: { ...script, status, error: err, queued_at: new Date().toISOString() } }).eq('id', row.id).select().single();
    if (e2) throw e2;
    made.push(data);
  }
  return made;
}

// Musique de fond créée par l'IA (ElevenLabs Music) et rangée dans social/music : le rendu la récupère (video/render-job.mjs)
async function createMusic(prompt, secs, name) {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new Error('Clé ElevenLabs absente dans Vercel');
  const slug = String(name || prompt).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'musique';
  const file = 'ia-' + slug + '-' + Date.now().toString(36).slice(-4) + '.mp3';
  const r = await fetch('https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128', {
    method: 'POST', headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: prompt + '. Instrumental background music for a short personal-finance video with a voice-over: no vocals, steady energy, clean mix, clean ending.', music_length_ms: secs * 1000, force_instrumental: true }),
  });
  if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error('ElevenLabs a refusé (' + r.status + ') : ' + t.slice(0, 240)); }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 5000) throw new Error('Musique vide, réessaie avec une autre description');
  const up = await sb.storage.from('social').upload('music/' + file, buf, { contentType: 'audio/mpeg', upsert: true, cacheControl: '86400' });
  if (up.error) throw up.error;
  return file;
}
// Ambiances dynamiques pour les Reels « Duo » : une nouvelle musique à chaque Reel, style tiré au hasard
const DUO_MUSIC = [
  'Upbeat modern pop beat, punchy drums, bright synths, 124 BPM, energetic and positive',
  'Funky groove with slap bass, crisp claps and brass stabs, 118 BPM, playful and dynamic',
  'Energetic electro house, driving four-on-the-floor kick, plucky synth hook, 126 BPM',
  'Bouncy hip-hop instrumental, snappy snare, warm keys, catchy melody, 95 BPM, confident',
  'Fresh future bass, wide chords, punchy beat drops kept light, 128 BPM, uplifting',
  'Upbeat indie pop with claps, bright guitar riff and tambourine, 120 BPM, feel-good',
];

// Nombre de Reels « Duo » déjà créés : sert à faire tourner les duos de prénoms
async function duoCount() {
  const { count } = await sb.from('social_posts').select('id', { count: 'exact', head: true }).or('video_script->>style.eq.duo,video_script->>duo_topic.like.decode-*');
  return count || 0;
}
// Prochains créneaux libres pour des Reels : un seul par jour, à 20 h (heure de Paris, le pic d'audience du soir), à partir de demain
async function nextReelSlots(n, ignoreIds = []) {
  const from = Date.now(), to = from + 30 * 86400000;
  const { data: taken } = await sb.from('social_posts').select('id, scheduled_at').not('status', 'in', '(rejected,published)').neq('format', 'story')
    .gte('scheduled_at', new Date(from).toISOString()).lte('scheduled_at', new Date(to).toISOString());
  const times = (taken || []).filter(p => !ignoreIds.includes(p.id)).map(p => Date.parse(p.scheduled_at));
  const out = [];
  for (let day = 1; day <= 30 && out.length < n; day++) {
    const { y, m, d } = parisParts(from + day * 86400000);
    const at = parisISO(y, m, d, 20, 0), t = Date.parse(at);
    if (times.some(x => Math.abs(x - t) < 12 * 3600000)) continue;   // jour déjà pris
    out.push(at); times.push(t);
  }
  while (out.length < n) out.push(new Date(from + (31 + out.length) * 86400000).toISOString());
  return out;
}
// Reels « Duo » / « Duo décodé » : scénarios (IA), voix, musique, puis rendu ; slots = créneaux imposés (planning auto)
async function duoBatch(b, slots) {
    const voices = await tutoVoices();
    if (!voices.length) throw new Error('Voix ElevenLabs indisponible : vérifie la clé ElevenLabs dans Vercel.');
    const voice = voices.find(v => /vautrin|david/i.test(v.name)) || voices[0];
    const n = Math.max(1, Math.min(3, parseInt(b.count, 10) || 3));
    // Sujets déjà traités = Reels Duo non rejetés (un sujet rejeté, raté par exemple, peut être refait)
    // (les « Duo décodé » ont le style 'dossier' : on repère tous les Duo par leur sujet)
    const { data: done } = await sb.from('social_posts').select('title, video_script->duo_topic').or('video_script->>style.eq.duo,video_script->>duo_topic.like.decode-*').neq('status', 'rejected');
    const usedKeys = (done || []).map(r => r.duo_topic).filter(Boolean);
    const usedTitles = [...new Set([...DUO_DONE, ...usedKeys].map(k => (DUO_SUBJECTS.find(s => s.key === k) || {}).title || k)
      .concat((done || []).map(r => String(r.title || '').split('·').pop().trim()).filter(Boolean)))];
    // mode 'decode' = « Duo décodé » : un Dossier décodé repris en Duo (chiffres du dossier), sinon sujets du quotidien
    // Plus assez de Dossiers décodés libres : l'IA en écrit de nouveaux (sujets jamais traités, chiffres revérifiés)
    const subjects = b.mode === 'decode' ? pickDecodeSubjects(DOSSIERS, n, usedKeys) : pickDuoSubjects(n, usedKeys);
    if (b.mode === 'decode' && subjects.length < n) subjects.push(...pickNewDecodeIdeas(n - subjects.length, usedKeys));
    const takenTitles = [...new Set(Object.values(DOSSIERS).map(x => x.title).concat(usedTitles))];
    const examples = ['interets-composes', 'livret', 'krach'].map(k => { const { caption, hashtags, ...x } = DOSSIERS[k]; return x; });
    const first = await duoCount();
    const made = await Promise.allSettled(subjects.map(async (s, i) => {
      // Musique créée en même temps que le scénario ; si elle échoue, le rendu prend une musique de la bibliothèque
      // Créations décalées (ElevenLabs limite les musiques simultanées), et une 2e tentative en cas de refus
      const style = DUO_MUSIC[Math.floor(Math.random() * DUO_MUSIC.length)], wait = ms => new Promise(r => setTimeout(r, ms));
      const music = wait(i * 6000).then(() => createMusic(style, 50, 'duo-' + s.key))
        .catch(e => { console.warn('[duo] musique, 2e essai :', e.message); return wait(8000).then(() => createMusic(style, 50, 'duo-' + s.key)); })
        .catch(e => { console.warn('[duo] musique :', e.message); return undefined; });
      // Scénario refusé par le contrôle (prénoms manquants, trop court…) : une 2e tentative
      let d, dossier = null;
      for (let attempt = 0; !d; attempt++) {
        try {
          if (b.mode === 'decode') {
            // Nouveau dossier écrit par l'IA, puis 2e lecture qui refait les calculs (gardé d'une tentative à l'autre une fois validé)
            if (s.fresh && !dossier) {
              const [rawD] = await askClaude(newDossierPrompt(s, takenTitles, examples), NEW_DOSSIER_SYSTEM, MODEL, { effort: 'high', maxTokens: 16000 });
              const nd = cleanNewDossier(rawD);
              const [v] = await askClaude(verifyPrompt(nd), VERIFY_SYSTEM, MODEL, { effort: 'high', maxTokens: 12000 });
              if (!v || v.ok !== true) throw new Error('Chiffres du nouveau dossier refusés à la vérification' + (v && Array.isArray(v.erreurs) && v.erreurs[0] ? ' : ' + String(v.erreurs[0]).slice(0, 160) : ''));
              dossier = nd;
            }
            // « Duo décodé » : le dossier réécrit avec {A} et {B}, rendu avec le décor d'enquête (Dossier.jsx)
            const src = dossier || DOSSIERS[s.key.replace(/^decode-/, '')];
            const [raw] = await askClaude(decodePrompt(s.key, src, duoToolFor(s.key)), DECODE_SYSTEM, MODEL, { effort: 'medium', maxTokens: 16000 });
            d = cleanDecodeScript(raw, src);
            if (dossier) d.newDossier = dossier;
          } else { const [raw] = await askClaude(duoPrompt(s, usedTitles), DUO_SYSTEM); d = { ...cleanDuoScript(raw), num: 'IA' }; }
        }
        catch (e) { if (attempt) throw e; }
      }
      return dossierReel(d, { voice, pair: first + i, topic: s.key, music: await music });
    }));
    const posts = made.filter(r => r.status === 'fulfilled').map(r => r.value);
    // Chaque Reel a son propre créneau (sinon ils se suivent à une minute d'écart, 24 h après leur création)
    const when = Array.isArray(slots) && slots.length >= posts.length ? slots : await nextReelSlots(posts.length, posts.map(x => x.id));
    for (let i = 0; i < posts.length; i++) {
      const { error: se } = await sb.from('social_posts').update({ scheduled_at: when[i] }).eq('id', posts[i].id);
      if (!se) posts[i].scheduled_at = when[i];
    }
    const errors = made.filter(r => r.status === 'rejected').map(r => r.reason && r.reason.message || String(r.reason));
    return { posts, errors };
}

// Reel à partir d'un scénario écrit (dossier à la main ou duo de l'IA) : brouillon, voix, puis rendu sur GitHub Actions
async function dossierReel(d, { voice, pair = 0, music, topic }) {
  let duo = null, title = d.title, caption = d.caption, beats = d.beats.map(x => ({ ...x }));
  if (d.style === 'duo' || d.duoDecode) ({ duo, title, caption, beats } = duoScript(d, pair));
  const subject = title.split('·').pop().trim().toLowerCase();
  const { data: post, error } = await sb.from('social_posts').insert({
    kind: 'weekly', format: 'reel', status: 'draft',
    title: duo ? `${d.duoDecode ? 'Duo décodé' : 'Duo'} · ${duo.A.name} et ${duo.B.name} · ${subject}` : 'Dossier décodé · ' + title.charAt(0) + title.slice(1).toLowerCase(),
    slides: [{ t: 'text', kicker: 'DOSSIER ' + d.num, title, body: '' }], caption, hashtags: d.hashtags,
    platforms: ['instagram', 'facebook'], scheduled_at: new Date(Date.now() + 86400000).toISOString(),
  }).select().single();
  if (error) throw error;
  const segments = await voiceOver({ beats, voices: [voice], sb, id: post.id, speed: d.speed || 1.05 });
  const script = { v: 1, style: d.style || 'dossier', dossier: { num: d.num, title: d.dossierTitle || title, chapters: d.chapters }, duo, duo_topic: topic, voice: voice.name, beats, segments, created_at: new Date().toISOString() };
  if (d.newDossier) script.new_dossier = d.newDossier;   // dossier écrit par l'IA (avec ses calculs vérifiés), gardé pour relecture
  // Musique de fond : 'none' = sans musique, un nom de fichier = ce morceau, sinon au hasard
  if (music === 'none') script.music = false;
  else if (typeof music === 'string' && /^[\w.-]+\.mp3$/.test(music)) script.music_file = music;
  let status = 'queued', err = null;
  try { await dispatchRender(post.id); } catch (e) { status = 'error'; err = e.message; }
  const { data: row, error: e2 } = await sb.from('social_posts').update({ video_script: { ...script, status, error: err, queued_at: new Date().toISOString() } }).eq('id', post.id).select().single();
  if (e2) throw e2;
  return row;
}

async function createReel(post, { voice, style }) {
  const voices = await reelVoices(), duo = voice === 'duo' && voices.length > 1;
  const pick = duo ? voices.slice(0, 2) : [voices[Math.min(Math.max(parseInt(voice, 10) || 0, 0), voices.length - 1)]];
  const st = style === 'real' ? 'real' : 'motion';
  const beats = await writeReelScript({ post, duo, askClaude, facts: verifiedFacts(), style: st });
  const segments = pick[0].id ? await voiceOver({ beats, voices: pick, sb, id: post.id }) : [];
  const script = { v: 1, style: st, voice: pick.map(v => v.name).join(' + '), beats, segments, edge_voices: pick[0].id ? undefined : pick.map(v => v.edge), created_at: new Date().toISOString() };
  let status = 'queued', err = null;
  try { await dispatchRender(post.id); } catch (e) { status = 'error'; err = e.message; }
  const { data, error } = await sb.from('social_posts').update({ video_script: { ...script, status, error: err, queued_at: new Date().toISOString() } }).eq('id', post.id).select().single();
  if (error) throw error;
  return data;
}

// mode : 'weekly' (agenda + pédagogiques), 'pedago', 'agenda', 'recap', 'topic'
async function generate({ mode = 'weekly', count = 3, topic = '' }) {
  const { data: recent } = await sb.from('social_posts').select('title').order('created_at', { ascending: false }).limit(40);
  const used = (recent || []).map(r => r.title).filter(Boolean);
  let rows = [];
  if (mode === 'topic') rows = [{ ...(await topicPost(topic)), scheduled_at: new Date(Date.now() + 15 * 60000).toISOString() }];
  else if (mode === 'recap') rows = [{ ...(await recapPost()), scheduled_at: nextSaturday() }];
  else if (mode === 'agenda') rows = [{ ...(await agendaPost()), scheduled_at: nextSlots(1)[0] }];
  else {
    const slots = nextSlots(count);
    let agenda = null;
    if (mode === 'weekly') { try { agenda = await agendaPost(); } catch (e) { console.warn('[social] agenda :', e.message); } }
    const pedago = await pedagogical(agenda ? count - 1 : count, used);
    const list = agenda ? [agenda, ...pedago] : pedago;
    rows = list.map((p, i) => ({ kind: 'weekly', ...p, scheduled_at: slots[i] }));
  }
  if (!rows.length) throw new Error('Aucun post exploitable, réessaie');
  const { data: inserted, error } = await sb.from('social_posts').insert(rows.map(r => ({ ...r, status: 'draft' }))).select();
  if (error) throw error;
  return inserted;
}

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  if (allowedOrigin(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!sb) return res.status(500).json({ error: 'SUPABASE_SERVICE_KEY manquante' });

  try {
    // Tâches automatiques (cron Vercel) : lot du dimanche (agenda + pédagogie), bilan des marchés du vendredi soir
    if (req.method === 'GET' && ['weekly', 'recap', 'reels', 'stories', 'articles', 'duo'].includes(req.query.cron)) {
      if (!process.env.CRON_SECRET || req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Non autorisé' });
      { const { data: sp } = await sb.from('app_tokens').select('value').eq('name', 'studio_pause').maybeSingle(); if (sp?.value === '1' || (sp?.value === 'stories' && req.query.cron !== 'stories')) return res.status(200).json({ paused: true, mode: sp.value }); }   // bouton « Tout arrêter » du Studio
      if (req.query.cron === 'weekly') { const posts = await weeklyPlan(); return res.status(200).json({ generated: posts.length }); }
      if (req.query.cron === 'duo') return res.status(200).json(await duoWeek());
      if (req.query.cron === 'stories') return res.status(200).json(await newsStories());
      if (req.query.cron === 'articles') return res.status(200).json(await articlesCron());
      if (req.query.cron === 'recap') {
        const at = nextSaturday();
        const { count } = await sb.from('social_posts').select('id', { count: 'exact', head: true }).neq('status', 'rejected').eq('kind', 'actu').gte('scheduled_at', new Date(Date.parse(at) - 3600000).toISOString()).lte('scheduled_at', new Date(Date.parse(at) + 3600000).toISOString());
        if (count) return res.status(200).json({ skipped: 'bilan déjà préparé' });
        const posts = await generate({ mode: 'recap' });
        return res.status(200).json({ generated: posts.length });
      }
      // Vidéos prévues : 2 par passage, les plus proches de leur date de publication d'abord
      const { data: todo } = await sb.from('social_posts').select('*').eq('video_script->>status', 'planned').neq('status', 'rejected')
        .order('scheduled_at', { ascending: true }).limit(2);
      let made = 0;
      for (const p of todo || []) {
        try { await createReel(p, { voice: p.video_script.voice_pick || '0', style: p.video_script.style }); made++; }
        catch (e) { await sb.from('social_posts').update({ video_script: { ...p.video_script, status: 'error', error: 'Création automatique : ' + String(e.message).slice(0, 200) } }).eq('id', p.id); }
      }
      return res.status(200).json({ reels: made });
    }

    if (!(await isAdmin(req))) return res.status(403).json({ error: 'Accès réservé.' });

    if (req.method === 'GET') {
      // Tous les posts encore à traiter (à valider, programmés, pubs…) + les 60 derniers publiés : avec une seule limite de
      // 100 triée par date, les publiés les plus anciens finissaient par cacher les nouveaux brouillons
      const [open, done] = await Promise.all([
        sb.from('social_posts').select('*').not('status', 'in', '(rejected,published)').order('scheduled_at', { ascending: true, nullsFirst: false }).limit(300),
        sb.from('social_posts').select('*').eq('status', 'published').order('scheduled_at', { ascending: false, nullsFirst: false }).limit(60),
      ]);
      if (open.error || done.error) throw open.error || done.error;
      const t = p => (p.scheduled_at ? Date.parse(p.scheduled_at) : Infinity);
      return res.status(200).json({ posts: [...open.data, ...done.data].sort((a, b) => t(a) - t(b)) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const b = req.body || {};
    if (b.action === 'generate') {
      const mode = b.topic ? 'topic' : (['weekly', 'pedago', 'agenda', 'recap'].includes(b.mode) ? b.mode : 'weekly');
      const posts = await generate({ mode, count: Math.min(Math.max(parseInt(b.count, 10) || 3, 1), 5), topic: b.topic ? String(b.topic) : '' });
      return res.status(200).json({ posts });
    }
    if (b.action === 'update') {
      const f = b.fields || {}, upd = {};
      if (Array.isArray(f.slides)) { const s = f.slides.map(cleanSlide).filter(Boolean); if (s.length) upd.slides = s; }
      for (const k of ['title', 'caption', 'hashtags']) if (typeof f[k] === 'string') upd[k] = clip(f[k], k === 'caption' ? 2100 : 400);
      if (['draft', 'approved', 'published', 'rejected'].includes(f.status)) upd.status = f.status;
      if (f.scheduled_at === null || !isNaN(Date.parse(f.scheduled_at))) upd.scheduled_at = f.scheduled_at;
      if (Array.isArray(f.platforms)) upd.platforms = f.platforms.filter(p => ['instagram', 'facebook', 'linkedin', 'tiktok'].includes(p));
      if (Array.isArray(f.image_urls)) upd.image_urls = f.image_urls.filter(u => typeof u === 'string' && u.startsWith(SUPABASE_URL)).slice(0, 10);
      if (f.format === 'carousel' || f.format === 'reel') upd.format = f.format;
      if (f.video_url === null || (typeof f.video_url === 'string' && f.video_url.startsWith(`${SUPABASE_URL}/storage/v1/object/public/social/`))) upd.video_url = f.video_url;
      if (f.status === 'published') upd.published_at = new Date().toISOString();
      const { data, error } = await sb.from('social_posts').update(upd).eq('id', b.id).select().single();
      if (error) throw error;
      return res.status(200).json({ post: data });
    }
    if (b.action === 'upload') {
      // JPEG (format exigé par Instagram) ; PNG accepté pour compatibilité
      const raw = typeof (b.image || b.png) === 'string' ? (b.image || b.png) : '';
      const buf = Buffer.from(raw.replace(/^data:image\/(png|jpeg);base64,/, ''), 'base64');
      if (!/^[0-9a-f-]{36}$/i.test(String(b.id)) || !Number.isInteger(b.index) || b.index < 0 || b.index > 9) return res.status(400).json({ error: 'Paramètres invalides' });
      const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      const isPng = buf.length > 4 && buf.readUInt32BE(0) === 0x89504e47;
      if (buf.length < 1000 || buf.length > 4_000_000 || !(isJpeg || isPng)) return res.status(400).json({ error: 'Image invalide' });
      const path = `${b.id}/${b.index + 1}-${Date.now()}.${isJpeg ? 'jpg' : 'png'}`;
      const { error } = await sb.storage.from('social').upload(path, buf, { contentType: isJpeg ? 'image/jpeg' : 'image/png', upsert: true });
      if (error) throw error;
      const { data } = sb.storage.from('social').getPublicUrl(path);
      return res.status(200).json({ url: data.publicUrl });
    }
    // Vidéo (trop lourde pour passer par ce serveur) : lien d'envoi signé, le navigateur l'envoie directement au stockage
    if (b.action === 'video-upload-url') {
      if (!/^[0-9a-f-]{36}$/i.test(String(b.id))) return res.status(400).json({ error: 'Post invalide' });
      const path = `${b.id}/video-${Date.now()}.mp4`;
      const { data, error } = await sb.storage.from('social').createSignedUploadUrl(path);
      if (error) throw error;
      const { data: pub } = sb.storage.from('social').getPublicUrl(path);
      return res.status(200).json({ path, token: data.token, publicUrl: pub.publicUrl });
    }
    // ── Vidéos tutoriels (enregistrement de l'appli en mode démo, voir api/_tuto.js et tuto/record.mjs) ──
    if (b.action === 'tuto-list') {
      let manifest = {}, status = {};
      try { const { data } = await sb.storage.from('social').download('tuto/manifest.json'); if (data) manifest = JSON.parse(await data.text()); } catch (e) {}
      try { const { data } = await sb.storage.from('social').download('tuto/status.json'); if (data) status = JSON.parse(await data.text()); } catch (e) {}   // ancien format
      await Promise.all(Object.keys(TUTOS).flatMap(id => [id, id + '__desktop']).map(async id => { try { const { data } = await sb.storage.from('social').download('tuto/status/' + id + '.json'); if (data) status[id] = JSON.parse(await data.text()); } catch (e) {} }));
      const voices = await tutoVoices();
      return res.status(200).json({ tutos: Object.entries(TUTOS).map(([id, t]) => ({ id, title: t.title, page: t.page, ad: !!t.ad, beats: t.beats.map(x => x.say) })), manifest, status, voices: voices.map(v => v.name), eleven: voices.some(v => v.id) });
    }
    // ── Bouton général du Studio : tout arrêter (vidéos en fabrication + créations automatiques) / reprendre ──
    if (b.action === 'studio-state') {
      const { data } = await sb.from('app_tokens').select('name, value').in('name', ['studio_pause', 'social_pause']);
      const v = n => (data || []).find(x => x.name === n)?.value === '1';
      const raw = n => (data || []).find(x => x.name === n)?.value || '0';
      return res.status(200).json({ paused: v('studio_pause'), publishPaused: v('social_pause'), studioMode: raw('studio_pause'), publishMode: raw('social_pause') });
    }
    if (b.action === 'studio-stop') {
      await sb.from('app_tokens').upsert({ name: 'studio_pause', value: '1', updated_at: new Date().toISOString() }, { onConflict: 'name' });
      let cancelled = 0, warn = '';
      for (const wf of ['reel.yml', 'tuto.yml']) { try { cancelled += await cancelWorkflowRuns(wf); } catch (e) { warn = e.message; } }
      // états : tutoriels et vidéos des posts marqués « arrêtée »
      await Promise.all(Object.keys(TUTOS).map(async id => {
        try {
          const { data } = await sb.storage.from('social').download('tuto/status/' + id + '.json');
          const st = data ? JSON.parse(await data.text()) : null;
          if (st && (st.state === 'queued' || st.state === 'recording')) await sb.storage.from('social').upload('tuto/status/' + id + '.json', Buffer.from(JSON.stringify({ state: 'cancelled', step: 'Arrêtée', at: new Date().toISOString() })), { contentType: 'application/json', upsert: true });
        } catch (e) {}
      }));
      const { data: busy } = await sb.from('social_posts').select('id, video_script').in('video_script->>status', ['queued', 'rendering']);
      for (const p of busy || []) await sb.from('social_posts').update({ video_script: { ...p.video_script, status: 'error', error: 'Arrêtée depuis le Studio (Tout arrêter)' } }).eq('id', p.id);
      return res.status(200).json({ cancelled, posts: (busy || []).length, warning: warn || null });
    }
    if (b.action === 'studio-resume') {
      await sb.from('app_tokens').upsert({ name: 'studio_pause', value: '0', updated_at: new Date().toISOString() }, { onConflict: 'name' });
      return res.status(200).json({ paused: false });
    }
    // Arrêt général : annule toutes les fabrications de tutoriels en attente ou en cours
    if (b.action === 'tuto-cancel') {
      const cancelled = await cancelWorkflowRuns('tuto.yml');
      let marked = 0;
      await Promise.all(Object.keys(TUTOS).flatMap(id => [id, id + '__desktop']).map(async id => {
        try {
          const { data } = await sb.storage.from('social').download('tuto/status/' + id + '.json');
          const st = data ? JSON.parse(await data.text()) : null;
          if (st && (st.state === 'queued' || st.state === 'recording')) {
            await sb.storage.from('social').upload('tuto/status/' + id + '.json', Buffer.from(JSON.stringify({ state: 'cancelled', step: 'Arrêtée', at: new Date().toISOString() })), { contentType: 'application/json', upsert: true });
            marked++;
          }
        } catch (e) {}
      }));
      return res.status(200).json({ cancelled, marked });
    }
    // Écoute d'essai d'une voix (phrase courte, rien n'est enregistré)
    if (b.action === 'tuto-voice-preview') {
      const voices = await tutoVoices();
      const voice = voices[Math.max(0, Math.min(voices.length - 1, parseInt(b.voice, 10) || 0))];
      if (!voice) return res.status(400).json({ error: 'Aucune voix ElevenLabs disponible' });
      const text = 'Salut ! Moi, c’est la voix de Kapitaro. Je t’explique en trente secondes à quoi sert chaque page de l’appli.';
      let last = '';
      for (const model of [...new Set([process.env.ELEVENLABS_MODEL || 'eleven_v4', 'eleven_v3', 'eleven_multilingual_v2'])]) {
        const r = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + voice.id + '?output_format=mp3_44100_64', {
          method: 'POST', headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
          body: JSON.stringify({ text, model_id: model, ...(calmVoice(voice.name) ? { voice_settings: ttsSettings(model, 1.0, true) } : {}) }), signal: AbortSignal.timeout(30000),
        });
        if (r.ok) return res.status(200).json({ voice: voice.name, audio: 'data:audio/mpeg;base64,' + Buffer.from(await r.arrayBuffer()).toString('base64') });
        last = r.status + ' ' + (await r.text()).slice(0, 160);
        if (r.status === 401 || r.status === 402) break;
        if (r.status === 404 || /voice_not_found|not found/i.test(last)) return res.status(400).json({ error: 'Voix introuvable sur ton compte ElevenLabs : ajoute-la à « Mes voix » depuis la bibliothèque, puis réessaie.' });
      }
      return res.status(502).json({ error: 'Écoute impossible : ' + last });
    }
    // ── Archives des vidéos tutoriels (anciennes versions) ──
    if (b.action === 'tuto-archive-list') {
      const out = {};
      for (const id of Object.keys(TUTOS).flatMap(k => [k, k + '__desktop'])) {
        const { data: files } = await sb.storage.from('social').list('tuto/archive/' + id, { limit: 100, sortBy: { column: 'name', order: 'desc' } });
        const metas = (files || []).filter(f => /\.json$/.test(f.name));
        if (!metas.length) continue;
        out[id] = [];
        for (const f of metas) { try { const { data } = await sb.storage.from('social').download('tuto/archive/' + id + '/' + f.name); if (data) out[id].push({ stamp: f.name.replace(/\.json$/, ''), ...JSON.parse(await data.text()) }); } catch (e) {} }
      }
      return res.status(200).json({ archives: out });
    }
    if (b.action === 'tuto-archive-delete' || b.action === 'tuto-archive-restore') {
      const id = String(b.id || ''), stamp = String(b.stamp || '');
      if (!/^[a-z]+(__desktop)?$/.test(id) || !TUTOS[id.replace('__desktop', '')] || !/^[0-9TZ-]+$/.test(stamp)) return res.status(400).json({ error: 'Version invalide' });
      const dir = 'tuto/archive/' + id + '/' + stamp;
      if (b.action === 'tuto-archive-delete') {
        const { error } = await sb.storage.from('social').remove([dir + '.mp4', dir + '.jpg', dir + '.json']);
        if (error) throw error;
        return res.status(200).json({ ok: true });
      }
      // remise en ligne : la version actuelle est d'abord archivée à son tour, puis l'ancienne revient
      const { data: am } = await sb.storage.from('social').download(dir + '.json');
      if (!am) return res.status(404).json({ error: 'Version introuvable' });
      const arch = JSON.parse(await am.text());
      const { data: cm } = await sb.storage.from('social').download('tuto/meta/' + id + '.json');
      if (cm) {
        const cur = JSON.parse(await cm.text());
        const cs = String(cur.at || new Date().toISOString()).replace(/[:.]/g, '-'), cdir = 'tuto/archive/' + id + '/' + cs;
        if (cdir !== dir) {
          await sb.storage.from('social').copy('tuto/' + id + '.mp4', cdir + '.mp4');
          await sb.storage.from('social').copy('tuto/' + id + '.jpg', cdir + '.jpg');
          const pa = n => sb.storage.from('social').getPublicUrl(n).data.publicUrl;
          await sb.storage.from('social').upload(cdir + '.json', Buffer.from(JSON.stringify({ ...cur, url: pa(cdir + '.mp4'), poster: pa(cdir + '.jpg'), archived_at: new Date().toISOString() })), { contentType: 'application/json', upsert: true });
        }
      }
      await sb.storage.from('social').remove(['tuto/' + id + '.mp4', 'tuto/' + id + '.jpg']);
      await sb.storage.from('social').copy(dir + '.mp4', 'tuto/' + id + '.mp4');
      await sb.storage.from('social').copy(dir + '.jpg', 'tuto/' + id + '.jpg');
      const v = Date.now(), pub = n => sb.storage.from('social').getPublicUrl(n).data.publicUrl;
      const meta = { title: arch.title, page: arch.page, variant: arch.variant, url: pub('tuto/' + id + '.mp4') + '?v=' + v, poster: pub('tuto/' + id + '.jpg') + '?v=' + v, duration: arch.duration, voice: arch.voice, at: new Date().toISOString(), restored_from: stamp };
      await sb.storage.from('social').upload('tuto/meta/' + id + '.json', Buffer.from(JSON.stringify(meta)), { contentType: 'application/json', upsert: true });
      // manifest.json reconstruit à partir de toutes les descriptions
      const { data: files } = await sb.storage.from('social').list('tuto/meta', { limit: 200 });
      const manifest = {};
      for (const f of files || []) { if (!/\.json$/.test(f.name)) continue; try { const { data } = await sb.storage.from('social').download('tuto/meta/' + f.name); if (data) manifest[f.name.replace(/\.json$/, '')] = JSON.parse(await data.text()); } catch (e) {} }
      await sb.storage.from('social').upload('tuto/manifest.json', Buffer.from(JSON.stringify(manifest)), { contentType: 'application/json', upsert: true, cacheControl: '60' });
      return res.status(200).json({ ok: true });
    }
    // Relance seulement le tournage, avec la voix déjà fabriquée (pas de nouveaux caractères ElevenLabs)
    // pub sans voix : rien à préparer, l'enregistreur lit son scénario dans tuto/ads/
    if ((b.action === 'tuto-render' || b.action === 'tuto-create') && TUTOS[b.id] && TUTOS[b.id].silent) {
      await sb.storage.from('social').upload('tuto/status/' + b.id + '.json', Buffer.from(JSON.stringify({ state: 'queued', pct: 8, step: 'En attente d’un ordinateur GitHub', at: new Date().toISOString(), since: new Date().toISOString() })), { contentType: 'application/json', upsert: true });
      await dispatchWorkflow('tuto.yml', { tuto_id: b.id, variant: 'mobile' });
      return res.status(200).json({ ok: true, voice: 'sans voix (musique)', duration: 17, variants: ['mobile'] });
    }
    if (b.action === 'tuto-render') {
      if (!TUTOS[b.id]) return res.status(400).json({ error: 'Tutoriel inconnu' });
      const { data: tf } = await sb.storage.from('social').download('tuto/' + b.id + '/timing.json');
      if (!tf) return res.status(400).json({ error: 'Pas encore de voix pour cette vidéo : utilise « Fabriquer la vidéo ».' });
      const timing = JSON.parse(await tf.text());
      const variants = TUTOS[b.id].ad ? ['mobile'] : b.variant === 'desktop' ? ['desktop'] : b.variant === 'mobile' ? ['mobile'] : ['mobile', 'desktop'];   // pub : format vertical seulement
      for (const v of variants) {
        const sid = v === 'desktop' ? b.id + '__desktop' : b.id;
        await sb.storage.from('social').upload('tuto/status/' + sid + '.json', Buffer.from(JSON.stringify({ state: 'queued', pct: 8, step: 'En attente d’un ordinateur GitHub', at: new Date().toISOString(), since: new Date().toISOString() })), { contentType: 'application/json', upsert: true });
        await dispatchWorkflow('tuto.yml', { tuto_id: b.id, variant: v });
      }
      return res.status(200).json({ ok: true, voice: timing.voice, variants });
    }
    if (b.action === 'tuto-create') {
      const t = TUTOS[b.id];
      if (!t) return res.status(400).json({ error: 'Tutoriel inconnu' });
      const voices = await tutoVoices();
      if (!voices.length) return res.status(400).json({ error: 'Voix ElevenLabs indisponible : vérifie la clé ElevenLabs dans Vercel.' });
      const voice = voices[Math.max(0, Math.min(voices.length - 1, parseInt(b.voice, 10) || 0))];
      const beats = t.beats.map(x => ({ say: x.say }));
      const segments = await voiceOver({ beats, voices: [voice], sb, id: 'tuto/' + b.id, speed: t.speed || 1.0 });
      const timing = { id: b.id, title: t.title, page: t.page || null, ad: !!t.ad, voice: voice.name, at: new Date().toISOString(), segments, beats: beats.map((x, i) => ({ say: x.say, start: x.start, end: x.end, words: x.words, do: t.beats[i].do || [] })) };
      const up = await sb.storage.from('social').upload('tuto/' + b.id + '/timing.json', Buffer.from(JSON.stringify(timing)), { contentType: 'application/json', upsert: true });
      if (up.error) throw up.error;
      let ref = '';
      for (const v of (t.ad ? ['mobile'] : b.variant === 'desktop' ? ['desktop'] : b.variant === 'mobile' ? ['mobile'] : ['mobile', 'desktop'])) {
        const sid = v === 'desktop' ? b.id + '__desktop' : b.id;
        await sb.storage.from('social').upload('tuto/status/' + sid + '.json', Buffer.from(JSON.stringify({ state: 'queued', pct: 8, step: 'En attente d’un ordinateur GitHub', at: new Date().toISOString(), since: new Date().toISOString() })), { contentType: 'application/json', upsert: true });
        ref = await dispatchWorkflow('tuto.yml', { tuto_id: b.id, variant: v });
      }
      return res.status(200).json({ ok: true, ref, voice: voice.name, duration: Math.round((beats[beats.length - 1].end || 0) * 10) / 10 });
    }
    // ── Vidéos animées (Reels) ──
    if (b.action === 'reel-config') return res.status(200).json(await reelConfig());
    if (b.action === 'ad-list') {
      const { data, error } = await sb.from('social_posts').select('*').eq('status', 'ad').order('created_at', { ascending: false }).limit(90);
      if (error) throw error;
      return res.status(200).json({ posts: data });
    }
    if (b.action === 'ad-create') return res.status(200).json({ posts: await createAds({ short: !!b.short }) });
    // Vidéo diaporama d'un carrousel : fabriquée sur GitHub (plus besoin de rester sur la page)
    if (b.action === 'slideshow-create') {
      if (!/^[0-9a-f-]{36}$/i.test(String(b.id))) return res.status(400).json({ error: 'Post invalide' });
      const images = (Array.isArray(b.images) ? b.images : []).filter(u => typeof u === 'string' && u.startsWith(SUPABASE_URL)).slice(0, 10);
      if (!images.length) return res.status(400).json({ error: 'Aucune image du carrousel' });
      const script = { v: 1, style: 'slideshow', images, created_at: new Date().toISOString() };
      if (b.music === false || b.music === 'none') script.music = false;
      else if (typeof b.music === 'string' && /^[\w.-]+\.mp3$/.test(b.music)) script.music_file = b.music;
      let status = 'queued', err = null;
      try { await dispatchRender(b.id); } catch (e) { status = 'error'; err = e.message; }
      const { data: row, error } = await sb.from('social_posts').update({ video_script: { ...script, status, error: err, queued_at: new Date().toISOString() } }).eq('id', b.id).select().single();
      if (error) throw error;
      return res.status(200).json({ post: row });
    }
    // Reel « Dossier décodé » : script écrit à la main (api/_dossier.js), voix ElevenLabs, rendu Dossier.jsx sur GitHub
    // ── Musiques de fond créées par l'IA (ElevenLabs Music) : social/music/ia-<nom>.mp3, utilisables dans toutes les vidéos ──
    if (b.action === 'music-create') {
      const key = process.env.ELEVENLABS_API_KEY;
      if (!key) return res.status(400).json({ error: 'Clé ElevenLabs absente dans Vercel' });
      const prompt = String(b.prompt || '').trim().slice(0, 500);
      if (prompt.length < 5) return res.status(400).json({ error: 'Décris la musique voulue (style, ambiance, tempo…)' });
      const secs = Math.max(10, Math.min(120, parseInt(b.seconds, 10) || 45));
      let file;
      try { file = await createMusic(prompt, secs, b.name); } catch (e) { return res.status(400).json({ error: e.message }); }
      return res.status(200).json({ file, url: sb.storage.from('social').getPublicUrl('music/' + file).data.publicUrl, seconds: secs });
    }
    if (b.action === 'music-delete') {
      const f = String(b.file || '');
      if (!/^ia-[\w.-]+\.mp3$/.test(f)) return res.status(400).json({ error: 'Seules les musiques créées par l’IA peuvent être supprimées ici' });
      const { error } = await sb.storage.from('social').remove(['music/' + f]);
      if (error) throw error;
      return res.status(200).json({ ok: true });
    }
    if (b.action === 'dossier-list') {
      const voices = await tutoVoices();
      const def = Math.max(0, voices.findIndex(v => /vautrin|david/i.test(v.name)));
      const { data: mus } = await sb.storage.from('social').list('music', { limit: 100 });
      const music = (mus || []).filter(f => /\.mp3$/i.test(f.name)).map(f => ({ file: f.name, url: sb.storage.from('social').getPublicUrl('music/' + f.name).data.publicUrl }));
      return res.status(200).json({ dossiers: Object.entries(DOSSIERS).map(([id, d]) => ({ id, num: d.num, title: d.style === 'duo' ? 'DUO · ' + d.title.split('· ').pop() : d.title })).sort((a, b) => a.num.localeCompare(b.num)), voices: voices.map(v => v.name), defaultVoice: def, music });
    }
    if (b.action === 'dossier-create') {
      const d = DOSSIERS[b.topic];
      if (!d) return res.status(400).json({ error: 'Dossier inconnu' });
      const voices = await tutoVoices();
      if (!voices.length) return res.status(400).json({ error: 'Voix ElevenLabs indisponible : vérifie la clé ElevenLabs dans Vercel.' });
      // Même voix que les tutoriels (David Vautrin) par défaut, sinon la première
      const voice = (b.voice != null && voices[parseInt(b.voice, 10)]) || voices.find(v => /vautrin|david/i.test(v.name)) || voices[0];
      // Style « Duo » : prénoms tournants (un duo différent à chaque vidéo de ce style, b.pair pour forcer un duo)
      let pair = parseInt(b.pair, 10);
      if (d.style === 'duo' && !Number.isFinite(pair)) pair = await duoCount();
      return res.status(200).json({ post: await dossierReel(d, { voice, pair, music: b.music, topic: d.style === 'duo' ? b.topic.replace(/^duo-/, '') : undefined }) });
    }
    // 3 Reels « Duo » d'un coup : sujets jamais traités, scénarios écrits par l'IA (en parallèle), voix puis rendu
    // Pub « scènes réelles » (video/src/Pub.jsx) : voix habituelle sur le texte de chaque scène, musique dynamique créée pour l'occasion, puis rendu
    // Ménage du stockage : anciennes versions des vidéos et couvertures (non utilisées par le post) + archives des tutoriels.
    // dry: true = simple bilan, rien n'est effacé.
    if (b.action === 'storage-cleanup') {
      const RE = /^(reel|pub|slideshow)-\d+\.mp4$|^cover-\d+\.jpg$/;
      const { data: posts, error: pe } = await sb.from('social_posts').select('id, status, published_at, video_url, image_urls, video_script');
      if (pe) throw pe;
      const victims = []; let bytes = 0;
      for (const p of posts || []) {
        const used = [p.video_url, ...(p.image_urls || []), (p.video_script || {}).cover_url].filter(Boolean).join(' ');
        const { data: files } = await sb.storage.from('social').list(p.id, { limit: 1000 });
        for (const f of files || []) if (RE.test(f.name) && !used.includes(f.name)) { victims.push(`${p.id}/${f.name}`); bytes += (f.metadata && f.metadata.size) || 0; }
      }
      // Vidéos des posts rejetés et des posts publiés depuis plus de 14 jours (b.old = true, accord de l'utilisateur)
      const cleared = [];
      if (b.old) {
        const limit = Date.now() - 14 * 864e5;
        for (const p of posts || []) {
          if (!(p.status === 'rejected' || (p.status === 'published' && p.published_at && new Date(p.published_at).getTime() < limit))) continue;
          const { data: files } = await sb.storage.from('social').list(p.id, { limit: 1000 });
          const vids = (files || []).filter(f => /\.mp4$/.test(f.name) && !victims.includes(`${p.id}/${f.name}`));
          vids.forEach(f => { victims.push(`${p.id}/${f.name}`); bytes += (f.metadata && f.metadata.size) || 0; });
          if (vids.length && p.video_url) cleared.push(p);
        }
      }
      const { data: arch } = await sb.storage.from('social').list('tuto/archive', { limit: 1000 });
      for (const d of arch || []) {
        const { data: files } = await sb.storage.from('social').list('tuto/archive/' + d.name, { limit: 1000 });
        for (const f of files || []) if (f.metadata) { victims.push(`tuto/archive/${d.name}/${f.name}`); bytes += f.metadata.size || 0; }
      }
      let removed = 0;
      if (!b.dry) for (let i = 0; i < victims.length; i += 100) {
        const { data: r, error } = await sb.storage.from('social').remove(victims.slice(i, i + 100));
        if (error) throw error;
        removed += (r || []).length;
      }
      if (!b.dry) for (const p of cleared) await sb.from('social_posts').update({ video_url: null, video_script: { ...(p.video_script || {}), video_removed: new Date().toISOString() } }).eq('id', p.id);
      return res.status(200).json({ found: victims.length, mb: Math.round(bytes / 1e6), removed, cleared: cleared.length, dry: !!b.dry });
    }
    if (b.action === 'pub-create') {
      if (!/^[0-9a-f-]{36}$/i.test(String(b.id))) return res.status(400).json({ error: 'Post invalide' });
      const { data: post, error: pe } = await sb.from('social_posts').select('id, video_script').eq('id', b.id).single();
      if (pe || !post || (post.video_script || {}).style !== 'pub') return res.status(400).json({ error: 'Ce post n’est pas une pub « scènes réelles »' });
      const script = { ...post.video_script };
      const scenes = (script.scenes || []).filter(x => x && x.img && x.say);
      if (!scenes.length) return res.status(400).json({ error: 'Scènes sans texte à dire' });
      const voices = await tutoVoices();
      if (!voices.length) return res.status(400).json({ error: 'Voix ElevenLabs indisponible : vérifie la clé ElevenLabs dans Vercel.' });
      const voice = voices.find(v => /vautrin|david/i.test(v.name)) || voices[0];
      const end = { ...(script.end || {}) };
      const beats = scenes.map(x => ({ say: String(x.say) })).concat(end.say ? [{ say: String(end.say) }] : []);
      const music = b.music === false ? Promise.resolve(undefined)
        : createMusic(String(b.music_prompt || 'Upbeat modern pop beat, punchy drums, bright plucky synths, catchy hook, 122 BPM, energetic, positive and confident').slice(0, 400), 40, 'pub')
          .catch(e => { console.warn('[pub] musique :', e.message); return undefined; });
      const segments = await voiceOver({ beats, voices: [voice], sb, id: post.id, speed: Math.max(0.9, Math.min(1.2, Number(b.speed) || 1.08)) });
      scenes.forEach((x, i) => { x.start = beats[i].start; x.dur = Math.max(1.4, beats[i].end - beats[i].start); x.words = beats[i].words; });
      if (end.say) { const e = beats[beats.length - 1]; end.start = e.start; end.dur = Math.max(3.2, e.end - e.start + 1.4); end.words = e.words; }
      const file = await music;
      const next = { ...script, scenes, end, segments, voice: voice.name, music_file: file || script.music_file, created_at: new Date().toISOString() };
      let status = 'queued', err = null;
      try { await dispatchRender(post.id); } catch (e) { status = 'error'; err = e.message; }
      const { data: row, error } = await sb.from('social_posts').update({ video_script: { ...next, status, error: err, queued_at: new Date().toISOString() } }).eq('id', post.id).select().single();
      if (error) throw error;
      return res.status(200).json({ post: row });
    }
    if (b.action === 'duo-batch') {
      const r = await duoBatch(b);
      if (!r.posts.length) return res.status(500).json({ error: r.errors[0] || 'Aucun Reel Duo créé' });
      return res.status(200).json(r);
    }
    if (b.action === 'reel-create' || b.action === 'reel-render') {
      if (!/^[0-9a-f-]{36}$/i.test(String(b.id))) return res.status(400).json({ error: 'Post invalide' });
      const { data: post, error } = await sb.from('social_posts').select('*').eq('id', b.id).single();
      if (error) throw error;
      if (b.action === 'reel-create') return res.status(200).json({ post: await createReel(post, { voice: b.voice, style: b.style }) });
      const script = post.video_script || {};
      if (!Array.isArray(script.beats) || !script.beats.length) return res.status(400).json({ error: "Aucun script vidéo : crée d'abord la vidéo animée" });
      let status = 'queued', err = null;
      try { await dispatchRender(post.id); } catch (e) { status = 'error'; err = e.message; }
      const { data, error: e2 } = await sb.from('social_posts').update({ video_script: { ...script, status, error: err, queued_at: new Date().toISOString() } }).eq('id', post.id).select().single();
      if (e2) throw e2;
      return res.status(200).json({ post: data });
    }
    // Reel Duo déjà fabriqué : refait la fin (voix, bouton, légende) pour renvoyer vers le bon outil Kapitaro, puis voix et vidéo
    if (b.action === 'duo-refresh-end') {
      if (!/^[0-9a-f-]{36}$/i.test(String(b.id))) return res.status(400).json({ error: 'Post invalide' });
      const { data: post, error } = await sb.from('social_posts').select('*').eq('id', b.id).single();
      if (error) throw error;
      const script = post.video_script || {}, A = script.duo && script.duo.A && script.duo.A.name, B = script.duo && script.duo.B && script.duo.B.name;
      const beats = Array.isArray(script.beats) ? script.beats.map(x => ({ ...x })) : [];
      const end = beats[beats.length - 1];
      if (script.style !== 'duo' || !A || !B || !end || end.visual !== 'end') return res.status(400).json({ error: 'Ce post n’est pas un Reel Duo' });
      const tool = duoToolFor(script.duo_topic);
      end.say = `Et toi, tu es plutôt ${A} ou ${B} ? ` + (tool ? tool.cta.replace(/ sur kapitaro\.fr$/, ', gratuitement, sur kapitaro point f r') + '.' : 'Suis Kapitaro pour d’autres astuces.');
      end.cta = tool ? tool.cta.replace(/ sur kapitaro\.fr$/, ' · kapitaro.fr') : 'Suis Kapitaro · kapitaro.fr';
      // Légende : l'ancien appel de fin (« … sur kapitaro.fr ») est retiré, l'appel vers l'outil est ajouté à la ligne
      // (le reste, dont la mention « Exemple pédagogique », est gardé tel quel)
      const call = tool ? tool.cta : 'Suis Kapitaro pour d’autres astuces : kapitaro.fr';
      let caption = String(post.caption || '').replace(/\s*(…\s*sur kapitaro\.fr|Fais le point gratuitement sur kapitaro\.fr)\s*$/i, '').trim();
      if (!/[.!?👇)]$/u.test(caption)) caption += '.';
      caption += '\n\n' + call;
      const voices = await tutoVoices();
      const voice = voices.find(v => v.name === script.voice) || voices.find(v => /vautrin|david/i.test(v.name)) || voices[0];
      const segments = await voiceOver({ beats, voices: [voice], sb, id: post.id, speed: 1.05 });
      let status = 'queued', err = null;
      try { await dispatchRender(post.id); } catch (e) { status = 'error'; err = e.message; }
      const { data, error: e2 } = await sb.from('social_posts').update({ caption, video_script: { ...script, beats, segments, status, error: err, queued_at: new Date().toISOString() } }).eq('id', post.id).select().single();
      if (e2) throw e2;
      return res.status(200).json({ post: data });
    }
    if (b.action === 'delete') {
      const { error } = await sb.from('social_posts').update({ status: 'rejected' }).eq('id', b.id);
      if (error) throw error;
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'Action inconnue' });
  } catch (e) {
    console.error('[social]', e.message);
    return res.status(500).json({ error: e.message });
  }
}
