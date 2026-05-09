/**
 * F-Chat KoboldCPP Bot  —  Zea  v2.0
 * =====================================
 * Features:
 *  - Per-user isolated conversation history (saved to disk, survives restarts)
 *  - F-List profile fetching: description, custom fields, images, kinks
 *  - Moondream2 vision: each character image analyzed and described by AI
 *  - BBCode appearance extraction: pulls physical looks from profile text
 *  - Full kink tier tracking: fave / yes / maybe / no — injected into prompt
 *  - Local dashboard at http://localhost:3000  (Chat + Profile + Kinks tabs)
 */

const WebSocket = require('ws');
const fetch     = require('node-fetch');
const fs        = require('fs');
const path      = require('path');
const http      = require('http');

// ─── Config ───────────────────────────────────────────────────────────────────

const CONFIG_PATH = path.join(__dirname, 'config.json');
if (!fs.existsSync(CONFIG_PATH)) {
  console.error('[ERROR] config.json not found.');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

const DASHBOARD_PORT  = config.dashboard?.port  ?? 3000;
const VISION_ENDPOINT = config.vision?.endpoint ?? 'http://localhost:5002';
const VISION_ENABLED  = config.vision?.enabled  ?? true;
const PROFILE_REFRESH_MS = (config.bot?.profileRefreshMinutes ?? 15) * 60 * 1000;

// ─── Directories ──────────────────────────────────────────────────────────────

const HISTORY_DIR  = path.join(__dirname, 'histories');
const PROFILES_DIR = path.join(__dirname, 'profiles');
for (const d of [HISTORY_DIR, PROFILES_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d);
}

// ─── File Helpers ─────────────────────────────────────────────────────────────

function safeFilename(character) {
  return character.replace(/[^a-zA-Z0-9 _\-]/g, '_');
}
function historyFile(c) { return path.join(HISTORY_DIR,  safeFilename(c) + '.json'); }
function profileFile(c) { return path.join(PROFILES_DIR, safeFilename(c) + '.json'); }

function loadHistory(c) {
  const f = historyFile(c);
  if (!fs.existsSync(f)) return [];
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return []; }
}
function saveHistory(c, hist) {
  try { fs.writeFileSync(historyFile(c), JSON.stringify(hist, null, 2)); }
  catch (e) { console.error('[Persist] Save failed:', e.message); }
}
function loadProfile(c) {
  const f = profileFile(c);
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}
function saveProfile(c, profile) {
  try { fs.writeFileSync(profileFile(c), JSON.stringify(profile, null, 2)); }
  catch (e) { console.error('[Profile] Save failed:', e.message); }
}

// ─── BBCode Utilities ─────────────────────────────────────────────────────────

function stripBBCode(text) {
  return (text || '')
    .replace(/\[\/?(b|i|u|s|color|url|img|icon|user|eicon|sub|sup|indent|left|right|center|justify|heading|hr|big|small|collapse|spoiler|noparse|code|quote)[^\]]*\]/gi, '')
    .replace(/\r?\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Pull appearance-related paragraphs out of a BBCode profile description.
 * Scores each paragraph by how many physical-appearance keywords it contains.
 */
function extractAppearance(rawDesc) {
  if (!rawDesc) return '';
  const clean = stripBBCode(rawDesc);
  const paras = clean.split(/\n{1,2}/).map(p => p.trim()).filter(Boolean);

  const keywords = [
    'height','tall','short','weight','build','slim','slender','athletic',
    'muscular','chubby','curvy','petite','stocky','lithe','lean','plump',
    'hair','eyes','eye color','gaze','face','muzzle','snout','ears',
    'horns','antlers','beak','nose','lips','fangs','teeth','jaw',
    'fur','skin','scales','feathers','hide','pelt','coat','markings',
    'spots','stripes','patches','coloring','color','colour','pigment',
    'tail','wings','claws','paws','hands','chest','belly','hips',
    'legs','feet','hooves','breasts','bust','waist','figure','body',
    'appearance','looks','appears','stands','wearing','outfit','clothes',
    'dressed','attire','scent','aura','physique','form','shape',
  ];

  const scored = paras.map(para => {
    const lower = para.toLowerCase();
    const score = keywords.reduce((acc, kw) => acc + (lower.includes(kw) ? 1 : 0), 0);
    return { para, score };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);

  // Also grab paragraphs starting with appearance-indicating phrases
  const starters = ['she is','he is','they are','standing at','measuring ',
                    'physically','in appearance','looks like','appears to be'];
  for (const para of paras) {
    const lower = para.toLowerCase();
    if (starters.some(s => lower.startsWith(s)) && !scored.find(x => x.para === para)) {
      scored.push({ para, score: 1 });
    }
  }

  return scored.slice(0, 8).map(x => x.para).join('\n\n');
}

// ─── Vision (Moondream2 via KoboldCPP) ───────────────────────────────────────

async function checkVision() {
  if (!VISION_ENABLED) return false;
  try {
    const res  = await fetch(`${VISION_ENDPOINT}/api/v1/model`, { timeout: 4000 });
    const data = await res.json();
    return !!(data?.result);
  } catch { return false; }
}

async function imageUrlToBase64(url) {
  const res = await fetch(url, {
    timeout: 20000,
    headers: { 'User-Agent': 'ZeaBot/2.0' },
  });
  if (!res.ok) throw new Error(`Image HTTP ${res.status}`);
  const buf  = await res.buffer();
  const mime = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
  return { base64: buf.toString('base64'), mime };
}

/**
 * Send one image to Moondream2 and get back a physical appearance description.
 */
async function analyzeImageWithVision(imageUrl) {
  try {
    const { base64, mime } = await imageUrlToBase64(imageUrl);

    const prompt =
      `A chat between a curious user and an assistant. The assistant gives helpful, detailed, accurate answers.\n` +
      `USER: Look at this character image and describe their physical appearance in detail. ` +
      `Cover: species or race, body type and build, fur/skin/scale color and any markings or patterns, ` +
      `eye color, hair style and color if present, clothing or lack thereof, ` +
      `and any other notable physical features such as horns, tails, wings, or accessories. ` +
      `Be specific and thorough so someone could picture them clearly.\n` +
      `ASSISTANT:`;

    const res = await fetch(`${VISION_ENDPOINT}/api/v1/generate`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt,
        max_length:  350,
        temperature: 0.2,
        top_p:       0.9,
        top_k:       40,
        rep_pen:     1.1,
        quiet:       true,
        images:      [`data:${mime};base64,${base64}`],
      }),
      timeout: 90000,
    });
    if (!res.ok) throw new Error(`Vision HTTP ${res.status}`);
    const data = await res.json();
    return (data?.results?.[0]?.text ?? '').trim() || null;
  } catch (err) {
    console.warn(`[Vision] Failed on ${imageUrl}: ${err.message}`);
    return null;
  }
}

/**
 * Analyze up to config.vision.maxImages images for a character.
 * Skips already-analyzed images unless forceRefresh = true.
 * Non-blocking — saves profile after each image so progress isn't lost.
 */
async function analyzeCharacterImages(profile, forceRefresh = false) {
  if (!profile?.images?.length) return profile;

  const visionOk = await checkVision();
  if (!visionOk) {
    console.warn('[Vision] Server not available — skipping image analysis.');
    return profile;
  }

  const MAX = config.vision?.maxImages ?? 5;
  let analyzed = 0;

  for (const img of profile.images.slice(0, MAX)) {
    if (!forceRefresh && img.visionDescription) continue;
    console.log(`[Vision] Analyzing image ${img.id} for ${profile.name}…`);
    const desc = await analyzeImageWithVision(img.url);
    if (desc) {
      img.visionDescription = desc;
      analyzed++;
      console.log(`[Vision] ✓ ${profile.name}#${img.id}: ${desc.substring(0, 90)}…`);
      // Save incrementally so if bot is stopped we keep what we have
      profile.visionAnalyzedAt = Date.now();
      saveProfile(profile.name, profile);
    }
    await new Promise(r => setTimeout(r, 600)); // small gap between requests
  }

  if (analyzed > 0) console.log(`[Vision] Done — ${analyzed} image(s) analyzed for ${profile.name}`);
  return profile;
}

// ─── Kink Processing ──────────────────────────────────────────────────────────

function organizeKinks(rawKinks) {
  const tiers = { fave: [], yes: [], maybe: [], no: [] };
  for (const k of (rawKinks ?? [])) {
    const c = (k.choice ?? '').toLowerCase();
    if (tiers[c]) tiers[c].push(k.name);
  }
  return tiers;
}

/**
 * Build a kink guidance block to inject directly into the system prompt.
 */
function buildKinkGuidance(rawKinks) {
  if (!rawKinks?.length) return '';
  const t = organizeKinks(rawKinks);
  const lines = [
    '',
    '[ PARTNER KINK PREFERENCES — follow these strictly during roleplay ]',
  ];
  if (t.fave.length) {
    lines.push(`FAVORITES — they absolutely love these, lean into them enthusiastically:`);
    lines.push(`  ${t.fave.join(' | ')}`);
  }
  if (t.yes.length) {
    lines.push(`YES — they enjoy these, incorporate them naturally:`);
    lines.push(`  ${t.yes.join(' | ')}`);
  }
  if (t.maybe.length) {
    lines.push(`MAYBE — uncertain territory, follow their lead only, never push:`);
    lines.push(`  ${t.maybe.join(' | ')}`);
  }
  if (t.no.length) {
    lines.push(`HARD NO — absolute limits, never initiate or engage with these:`);
    lines.push(`  ${t.no.join(' | ')}`);
  }
  lines.push('Always respect these preferences. Mirror enthusiasm for favorites, be open to yes, tentative with maybe, and firmly avoid no items.');
  return lines.join('\n');
}

// ─── F-List API ───────────────────────────────────────────────────────────────

let flistApiTicket    = null;
let flistTicketExpiry = 0;

async function getFlistTicket() {
  if (flistApiTicket && Date.now() < flistTicketExpiry) return flistApiTicket;
  const res  = await fetch('https://www.f-list.net/json/getApiTicket.php', {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      account:       config.fchat.account,
      password:      config.fchat.password,
      no_characters: 'true',
      no_friends:    'true',
      no_bookmarks:  'true',
    }),
  });
  const data = await res.json();
  if (data.error && data.error !== '') throw new Error(data.error);
  flistApiTicket    = data.ticket;
  flistTicketExpiry = Date.now() + 25 * 60 * 1000;
  return flistApiTicket;
}

async function fetchFlistProfile(characterName) {
  try {
    const ticket = await getFlistTicket();

    // 1. Character data (description, infotags, kinks)
    const infoRes  = await fetch('https://www.f-list.net/json/api/character-data.php', {
      method:  'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ account: config.fchat.account, ticket, name: characterName }),
    });
    const infoData = await infoRes.json();
    if (infoData.error && infoData.error !== '') {
      console.warn(`[Profile] F-List error for ${characterName}: ${infoData.error}`);
      return null;
    }

    // 2. Images list
    const imgRes  = await fetch('https://www.f-list.net/json/api/character-images.php', {
      method:  'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ account: config.fchat.account, ticket, name: characterName }),
    });
    const imgData = await imgRes.json();

    const images = (imgData.images ?? []).map(img => ({
      id:          img.image_id,
      ext:         img.extension,
      description: img.description ?? '',
      url:         `https://static.f-list.net/images/charimage/${img.image_id}.${img.extension}`,
      // visionDescription filled in later by analyzeCharacterImages
    }));

    // 3. Custom infotags
    const customFields = [];
    for (const tag of (infoData.character?.infotags ?? [])) {
      if (tag.value?.trim()) customFields.push({ name: tag.name, value: tag.value });
    }

    // 4. Kinks with preference tier
    const kinks = [];
    for (const [, k] of Object.entries(infoData.character?.kinks ?? {})) {
      kinks.push({ name: k.name, choice: k.choice });
    }

    // 5. Parse appearance from description
    const rawDescription = infoData.character?.description ?? '';
    const appearanceText = extractAppearance(rawDescription);

    // Preserve any existing vision descriptions if we already analyzed images
    const existing = loadProfile(characterName);
    if (existing?.images) {
      for (const img of images) {
        const old = existing.images.find(i => i.id === img.id);
        if (old?.visionDescription) img.visionDescription = old.visionDescription;
      }
    }

    const profile = {
      name:            characterName,
      description:     rawDescription,
      appearanceText,
      customFields,
      kinks,
      images,
      fetchedAt:       Date.now(),
      visionAnalyzedAt: existing?.visionAnalyzedAt ?? null,
    };

    saveProfile(characterName, profile);
    console.log(`[Profile] ✓ ${characterName} — ${images.length} images, ${kinks.length} kinks, appearance found: ${appearanceText ? 'yes' : 'no'}`);

    // Kick off vision analysis in background
    analyzeCharacterImages(profile).catch(e =>
      console.warn('[Vision] Background error:', e.message));

    return profile;
  } catch (err) {
    console.error(`[Profile] Failed for ${characterName}:`, err.message);
    return null;
  }
}

async function getProfile(characterName) {
  const cached = loadProfile(characterName);
  if (!cached) return await fetchFlistProfile(characterName);
  const age = Date.now() - (cached.fetchedAt ?? 0);
  if (age > PROFILE_REFRESH_MS) fetchFlistProfile(characterName).catch(() => {});
  return cached;
}

// ─── Profile → Prompt Summary ─────────────────────────────────────────────────

function buildProfileSummary(profile) {
  if (!profile) return '';

  const lines = [
    '',
    '╔' + '═'.repeat(58) + '╗',
    `║  CHARACTER CONTEXT: ${profile.name.padEnd(36)} ║`,
    '╚' + '═'.repeat(58) + '╝',
  ];

  // Physical appearance from BBCode
  if (profile.appearanceText) {
    lines.push('\n── PHYSICAL APPEARANCE (from their profile) ──');
    lines.push(profile.appearanceText);
  } else if (profile.description) {
    lines.push('\n── PROFILE DESCRIPTION (excerpt) ──');
    lines.push(stripBBCode(profile.description).substring(0, 800));
  }

  // Vision-analyzed image descriptions
  const visualImages = (profile.images ?? []).filter(i => i.visionDescription);
  if (visualImages.length > 0) {
    lines.push('\n── VISUAL APPEARANCE (AI analysis of their images) ──');
    for (const img of visualImages) {
      const label = img.description ? `"${img.description}"` : `Image ${img.id}`;
      lines.push(`▸ ${label}:\n  ${img.visionDescription}`);
    }
    lines.push('(Use the above to accurately describe and picture this character visually.)');
  }

  // Profile fields
  if (profile.customFields?.length) {
    lines.push('\n── PROFILE FIELDS ──');
    for (const f of profile.customFields) {
      lines.push(`  ${f.name}: ${f.value}`);
    }
  }

  // Kink guidance
  const kinkBlock = buildKinkGuidance(profile.kinks);
  if (kinkBlock) lines.push(kinkBlock);

  lines.push('\n' + '─'.repeat(60) + '\n');
  return lines.join('\n');
}

// ─── Context Store ────────────────────────────────────────────────────────────

const contexts = new Map();

function getContext(character) {
  if (!contexts.has(character)) {
    const history = loadHistory(character);
    contexts.set(character, {
      history,
      pending:      false,
      lastActivity: Date.now(),
      startedAt:    Date.now(),
    });
    console.log(history.length > 0
      ? `[Context] Resumed: ${character} (${history.length} msgs)`
      : `[Context] New:     ${character}`);
  }
  return contexts.get(character);
}

function clearContext(character) {
  const f = historyFile(character);
  if (fs.existsSync(f)) fs.unlinkSync(f);
  contexts.delete(character);
  console.log(`[Context] Cleared: ${character}`);
}

// ─── Prompt Assembly ──────────────────────────────────────────────────────────

function estimateTokens(text) { return Math.ceil(text.length / 4); }

function pruneHistory(history, systemPrompt) {
  const budget =
    config.kobold.contextSize -
    estimateTokens(systemPrompt) -
    config.kobold.maxLength - 64;
  let total = 0;
  const kept = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const t = estimateTokens(history[i].content) + 8;
    if (total + t > budget && kept.length > 0) break;
    kept.unshift(history[i]);
    total += t;
  }
  return kept;
}

async function buildPrompt(character, history) {
  const profile = await getProfile(character);
  const summary = buildProfileSummary(profile);

  const baseSystem = config.persona.systemPrompt
    .replace(/\{\{char\}\}/g, config.fchat.characterName)
    .replace(/\{\{user\}\}/g, character);

  const system = summary ? `${baseSystem}\n${summary}` : baseSystem;
  const pruned = pruneHistory(history, system);

  const lines = [system, ''];
  for (const msg of pruned) {
    lines.push(msg.role === 'user'
      ? `${character}: ${msg.content}`
      : `${config.fchat.characterName}: ${msg.content}`);
  }
  lines.push(`${config.fchat.characterName}:`);
  return lines.join('\n');
}

// ─── KoboldCPP ────────────────────────────────────────────────────────────────

async function generate(prompt) {
  const res = await fetch(`${config.kobold.endpoint}/api/v1/generate`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt,
      max_length:    config.kobold.maxLength,
      temperature:   config.kobold.temperature,
      top_p:         config.kobold.topP,
      top_k:         config.kobold.topK,
      rep_pen:       config.kobold.repPen,
      stop_sequence: config.kobold.stopSequences,
      quiet: true,
    }),
    timeout: 120000,
  });
  if (!res.ok) throw new Error(`KoboldCPP HTTP ${res.status}`);
  const data = await res.json();
  return (data?.results?.[0]?.text ?? '').trim();
}

async function checkKobold() {
  try {
    const res  = await fetch(`${config.kobold.endpoint}/api/v1/model`, { timeout: 5000 });
    const data = await res.json();
    return data?.result ?? 'Unknown';
  } catch { return null; }
}

// ─── Reply Handler ────────────────────────────────────────────────────────────

async function handleIncomingPM(character, message, sendFn) {
  const bl = config.bot.blacklist.map(s => s.toLowerCase());
  if (bl.includes(character.toLowerCase())) return;
  const wl = config.bot.whitelist.map(s => s.toLowerCase());
  if (wl.length > 0 && !wl.includes(character.toLowerCase())) return;

  const ctx = getContext(character);
  ctx.lastActivity = Date.now();
  ctx.history.push({ role: 'user', content: message, ts: Date.now() });
  saveHistory(character, ctx.history);

  if (ctx.pending) {
    console.log(`[Queue] Generating for ${character} — message queued.`);
    return;
  }

  ctx.pending = true;
  console.log(`[Generating] Reply for ${character}…`);

  try {
    const prompt = await buildPrompt(character, ctx.history);
    const reply  = await generate(prompt);

    if (!reply) { console.warn(`[Warn] Empty reply for ${character}`); return; }

    ctx.history.push({ role: 'assistant', content: reply, ts: Date.now() });
    saveHistory(character, ctx.history);

    if (config.bot.replyDelayMs > 0)
      await new Promise(r => setTimeout(r, config.bot.replyDelayMs));

    sendFn(character, reply);
    console.log(`[Sent → ${character}] ${reply.substring(0, 80)}${reply.length > 80 ? '…' : ''}`);
  } catch (err) {
    console.error(`[Error] ${character}:`, err.message);
  } finally {
    ctx.pending = false;
  }
}

// ─── F-Chat WebSocket ─────────────────────────────────────────────────────────

let ws           = null;
let pingInterval = null;

function sendCmd(cmd, data) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(data ? `${cmd} ${JSON.stringify(data)}` : cmd);
}
function sendPM(character, message) { sendCmd('PRI', { recipient: character, message }); }

function connect() {
  console.log('[F-Chat] Connecting…');
  ws = new WebSocket('wss://chat.f-list.net/chat2');

  ws.on('open', async () => {
    try {
      const ticket = await getFlistTicket();
      sendCmd('IDN', {
        method:    'ticket',
        account:   config.fchat.account,
        ticket,
        character: config.fchat.characterName,
        cname:     'ZeaBot',
        cversion:  '2.0.0',
      });
    } catch (err) { console.error('[F-Chat] Auth failed:', err.message); ws.close(); }
  });

  ws.on('message', async (raw) => {
    const str  = raw.toString();
    const cmd  = str.substring(0, 3);
    const body = str.length > 4 ? JSON.parse(str.substring(4)) : {};

    switch (cmd) {
      case 'IDN':
        console.log(`[F-Chat] Logged in as: ${config.fchat.characterName}`);
        sendCmd('STA', { status: config.fchat.status, statusmsg: config.fchat.statusMessage });
        pingInterval = setInterval(() => sendCmd('PIN'), 25000);
        break;
      case 'PIN': sendCmd('PIN'); break;
      case 'PRI':
        console.log(`[PM ← ${body.character}] ${body.message}`);
        // Start fetching profile immediately (non-blocking) so it's ready when we reply
        getProfile(body.character).catch(() => {});
        await handleIncomingPM(body.character, body.message, sendPM);
        break;
      case 'ERR':
        console.error('[F-Chat ERR]', body.message);
        break;
      case 'FLN':
        if (config.bot.clearContextOnDisconnect) contexts.delete(body.character);
        break;
    }
  });

  ws.on('close', () => {
    if (pingInterval) { clearInterval(pingInterval); pingInterval = null; }
    console.log('[F-Chat] Disconnected. Reconnecting in 10s…');
    setTimeout(connect, 10000);
  });
  ws.on('error', err => console.error('[F-Chat] WS error:', err.message));
}

// ─── Dashboard ────────────────────────────────────────────────────────────────

function buildDashboardHtml() {
  const charName = config.fchat.characterName;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Zea — ${charName}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0f0f13;color:#e0e0e0;font-family:'Segoe UI',sans-serif;height:100vh;display:flex;flex-direction:column}
header{background:#1a1a24;border-bottom:1px solid #2a2a3a;padding:12px 20px;display:flex;align-items:center;gap:10px;flex-shrink:0}
header h1{font-size:1.05em;font-weight:600;letter-spacing:.02em}
.pill{background:#2a2a3a;border-radius:20px;padding:3px 11px;font-size:.76em;color:#888}
.pill.green{background:#1a3a1a;color:#4caf50}
.pill.blue{background:#1a1a3a;color:#7ab4ff}
.pill.dim{color:#444}
.layout{display:flex;flex:1;overflow:hidden}
.sidebar{width:230px;min-width:230px;border-right:1px solid #2a2a3a;background:#121219;display:flex;flex-direction:column}
.sidebar-title{padding:9px 13px;font-size:.7em;text-transform:uppercase;letter-spacing:.09em;color:#444;border-bottom:1px solid #1e1e28}
.user-list{flex:1;overflow-y:auto}
.ubtn{width:100%;text-align:left;padding:9px 13px;border:none;border-bottom:1px solid #19191f;background:none;color:#bbb;cursor:pointer}
.ubtn:hover{background:#1a1a28}
.ubtn.active{background:#1c1c3a;border-left:3px solid #6060ee;color:#fff}
.ubtn .un{font-weight:600;font-size:.87em;margin-bottom:1px}
.ubtn .um{font-size:.69em;color:#494949;display:flex;gap:5px}
.dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#ffb300;margin-right:2px;vertical-align:middle}
.main{flex:1;display:flex;flex-direction:column;overflow:hidden}
.tab-bar{display:flex;border-bottom:1px solid #2a2a3a;background:#14141c;flex-shrink:0}
.tab{padding:9px 18px;font-size:.8em;cursor:pointer;border:none;border-bottom:3px solid transparent;background:none;color:#4a4a5a;font-family:inherit}
.tab:hover{color:#999}
.tab.on{color:#b0b8ff;border-bottom-color:#6060ee}
.pane{flex:1;overflow-y:auto}
/* Chat */
.chat-hdr{padding:9px 16px;border-bottom:1px solid #2a2a3a;background:#15151e;display:flex;align-items:center;gap:8px;flex-shrink:0}
.chat-hdr h2{font-size:.9em}
.chat-hdr .sub{font-size:.73em;color:#444}
.chat-hdr .r{margin-left:auto;display:flex;gap:5px}
.btn{padding:4px 11px;border-radius:5px;border:none;cursor:pointer;font-size:.76em;font-family:inherit}
.br{background:#521a1a;color:#ffaaaa}.br:hover{background:#702020}
.bb{background:#1a243a;color:#aacfff}.bb:hover{background:#1a3060}
.msgs{padding:12px 16px;display:flex;flex-direction:column;gap:9px}
.bub{max-width:75%;padding:7px 11px;border-radius:9px;line-height:1.55;font-size:.86em;word-break:break-word}
.bub.user{align-self:flex-start;background:#1c1c2c;border-bottom-left-radius:2px}
.bub.assistant{align-self:flex-end;background:#182434;border-bottom-right-radius:2px}
.bub .who{font-size:.69em;font-weight:700;opacity:.45;margin-bottom:2px}
.bub .ts{font-size:.64em;opacity:.28;margin-top:3px;text-align:right}
/* Profile */
.pbody{padding:16px;display:flex;flex-direction:column;gap:12px}
.card{background:#15151e;border:1px solid #252535;border-radius:7px;padding:13px}
.card h3{font-size:.72em;text-transform:uppercase;letter-spacing:.07em;color:#4a4a6a;margin-bottom:9px}
.card p{font-size:.84em;line-height:1.65;color:#ccc;white-space:pre-wrap}
.fr{display:flex;gap:8px;padding:3px 0;border-bottom:1px solid #1c1c26;font-size:.81em}
.fr:last-child{border:none}
.fn{color:#666;min-width:125px;flex-shrink:0}.fv{color:#bbb}
.imgrid{display:flex;flex-wrap:wrap;gap:9px}
.icard{background:#191928;border:1px solid #252535;border-radius:6px;overflow:hidden;width:155px}
.icard img{width:155px;height:115px;object-fit:cover;display:block;background:#111}
.icard .ilabel{padding:4px 7px;font-size:.67em;color:#777}
.icard .ivision{padding:4px 7px 6px;font-size:.67em;color:#6aaccc;line-height:1.4;border-top:1px solid #252535}
.icard .ipending{padding:4px 7px;font-size:.67em;color:#333;font-style:italic}
/* Kinks */
.ktiers{padding:16px;display:flex;flex-direction:column;gap:10px}
.ktier{padding:10px 13px;border-radius:6px;font-size:.81em}
.ktier h4{font-size:.75em;text-transform:uppercase;letter-spacing:.06em;margin-bottom:7px;font-weight:700}
.kf{background:#182818;border:1px solid #2a4a2a}.kf h4{color:#4caf50}
.ky{background:#181828;border:1px solid #28284a}.ky h4{color:#7ab4ff}
.km{background:#28281a;border:1px solid #48481a}.km h4{color:#ffcc44}
.kn{background:#281818;border:1px solid #4a1818}.kn h4{color:#ff6b6b}
.klist{display:flex;flex-wrap:wrap;gap:3px;color:#ccc}
.ktag{background:#ffffff0d;border-radius:3px;padding:1px 6px;font-size:.85em}
.empty{flex:1;display:flex;align-items:center;justify-content:center;color:#333;font-size:.88em}
.ts2{font-size:.7em;color:#333;margin-top:4px}
</style>
</head>
<body>
<header>
  <h1>✦ Zea</h1>
  <span class="pill green" id="fp">● F-Chat</span>
  <span class="pill" id="kp">checking kobold…</span>
  <span class="pill blue" id="vp">vision: checking…</span>
  <span class="pill dim" style="margin-left:auto">auto-refresh 8s</span>
</header>
<div class="layout">
  <div class="sidebar">
    <div class="sidebar-title">Conversations</div>
    <div class="user-list" id="ul"></div>
  </div>
  <div class="main">
    <div class="tab-bar" id="tabs" style="display:none">
      <button class="tab on"  onclick="sw('chat')"    id="t-chat">💬 Chat</button>
      <button class="tab"     onclick="sw('profile')" id="t-profile">📋 Profile</button>
      <button class="tab"     onclick="sw('kinks')"   id="t-kinks">🔥 Kinks</button>
    </div>
    <div class="pane" id="pane"><div class="empty">Select a conversation</div></div>
  </div>
</div>
<script>
const BOT=${JSON.stringify(charName)};
let sel=null,tab='chat',ctxs={},pcache={};
const esc=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const fmt=ts=>ts?new Date(ts).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'';
const fmtF=ts=>ts?new Date(ts).toLocaleString():'';

async function refresh(){
  try{
    const [cr,mr,vr]=await Promise.all([fetch('/api/contexts'),fetch('/api/model'),fetch('/api/vision')]);
    ctxs=await cr.json();
    const {model}=await mr.json();
    const {vision}=await vr.json();
    document.getElementById('kp').textContent=model||'No model';
    const vp=document.getElementById('vp');
    vp.textContent=vision?'● Vision: ready':'○ Vision: offline';
    vp.className=vision?'pill green':'pill';
    renderSidebar();
    if(sel) renderPane();
  }catch{
    document.getElementById('fp').textContent='● Offline';
    document.getElementById('fp').className='pill';
  }
}

function renderSidebar(){
  const el=document.getElementById('ul');
  const us=Object.keys(ctxs);
  if(!us.length){el.innerHTML='<div style="padding:12px;color:#444;font-size:.8em;font-style:italic">No conversations yet.</div>';return;}
  us.sort((a,b)=>(ctxs[b].lastActivity||0)-(ctxs[a].lastActivity||0));
  el.innerHTML=us.map(u=>{
    const c=ctxs[u],m=c.history?.length??0,d=c.pending?'<span class="dot"></span>':'';
    return \`<button class="ubtn\${u===sel?' active':''}" onclick="pick('\${u.replace(/'/g,"\\\\'")}')">
      <div class="un">\${d}\${esc(u)}</div>
      <div class="um"><span>\${m} msgs</span><span>\${fmtF(c.lastActivity)}</span></div>
    </button>\`;
  }).join('');
}

function sw(t){
  tab=t;
  ['chat','profile','kinks'].forEach(x=>document.getElementById('t-'+x).className='tab'+(x===t?' on':''));
  renderPane();
}

function renderPane(){
  if(!sel)return;
  if(tab==='chat') renderChat();
  else if(tab==='profile') renderProfile();
  else renderKinks();
}

function renderChat(){
  const c=ctxs[sel];
  if(!c){document.getElementById('pane').innerHTML='<div class="empty">Not found.</div>';return;}
  const h=c.history||[];
  const bs=h.map(m=>\`<div class="bub \${m.role}"><div class="who">\${m.role==='assistant'?esc(BOT):esc(sel)}</div>\${esc(m.content)}<div class="ts">\${fmt(m.ts)}</div></div>\`).join('');
  document.getElementById('pane').innerHTML=\`
    <div class="chat-hdr"><h2>\${esc(sel)}</h2><span class="sub">\${h.length} msgs\${c.pending?' · generating…':''}</span>
      <div class="r">
        <button class="btn bb" onclick="reanalyze()">🔄 Re-analyze profile</button>
        <button class="btn br" onclick="clearH()">Clear history</button>
      </div>
    </div>
    <div class="msgs" id="msgs">\${bs||'<div style="color:#333;padding:20px">No messages yet.</div>'}</div>\`;
  const m=document.getElementById('msgs');if(m)m.scrollTop=m.scrollHeight;
}

async function renderProfile(){
  document.getElementById('pane').innerHTML='<div class="empty">Loading…</div>';
  let p=pcache[sel];
  if(!p){try{const r=await fetch('/api/profile/'+encodeURIComponent(sel));p=r.ok?await r.json():null;if(p)pcache[sel]=p;}catch{}}
  if(!p){document.getElementById('pane').innerHTML='<div class="empty">No profile cached yet. Send a message first.</div>';return;}
  let h='<div class="pbody">';
  if(p.appearanceText)
    h+=\`<div class="card"><h3>🧬 Physical Appearance (from description)</h3><p>\${esc(p.appearanceText)}</p></div>\`;
  else if(p.description)
    h+=\`<div class="card"><h3>📝 Description</h3><p>\${esc(p.description.substring(0,1000))}</p></div>\`;
  if(p.customFields?.length){
    h+='<div class="card"><h3>📌 Profile Fields</h3>';
    for(const f of p.customFields) h+=\`<div class="fr"><span class="fn">\${esc(f.name)}</span><span class="fv">\${esc(f.value)}</span></div>\`;
    h+='</div>';
  }
  if(p.images?.length){
    h+=\`<div class="card"><h3>🖼 Images (\${p.images.length})</h3><div class="imgrid">\`;
    for(const img of p.images)
      h+=\`<div class="icard"><img src="\${esc(img.url)}" loading="lazy" onerror="this.style.display='none'">
        \${img.description?\`<div class="ilabel">\${esc(img.description)}</div>\`:''}
        \${img.visionDescription
          ?\`<div class="ivision">👁 \${esc(img.visionDescription)}</div>\`
          :'<div class="ipending">Vision pending…</div>'}</div>\`;
    h+='</div></div>';
  }
  if(p.fetchedAt) h+=\`<div class="ts2">Fetched: \${fmtF(p.fetchedAt)}\${p.visionAnalyzedAt?' · Vision: '+fmtF(p.visionAnalyzedAt):''}</div>\`;
  h+='</div>';
  document.getElementById('pane').innerHTML=h;
}

async function renderKinks(){
  document.getElementById('pane').innerHTML='<div class="empty">Loading…</div>';
  let p=pcache[sel];
  if(!p){try{const r=await fetch('/api/profile/'+encodeURIComponent(sel));p=r.ok?await r.json():null;if(p)pcache[sel]=p;}catch{}}
  if(!p?.kinks?.length){document.getElementById('pane').innerHTML='<div class="empty">No kink data available.</div>';return;}
  const t={fave:[],yes:[],maybe:[],no:[]};
  for(const k of p.kinks){const c=(k.choice||'').toLowerCase();if(t[c])t[c].push(k.name);}
  const defs=[
    {k:'fave',cls:'kf',lbl:'⭐ Favorites',sub:'Lean into enthusiastically'},
    {k:'yes', cls:'ky',lbl:'✅ Yes',      sub:'They enjoy — use naturally'},
    {k:'maybe',cls:'km',lbl:'🤔 Maybe',   sub:'Follow their lead only'},
    {k:'no',  cls:'kn',lbl:'🚫 No',       sub:'Hard limit — never'},
  ];
  let h='<div class="ktiers">';
  for(const d of defs){
    if(!t[d.k].length) continue;
    h+=\`<div class="ktier \${d.cls}"><h4>\${d.lbl} — \${d.sub} (\${t[d.k].length})</h4>
      <div class="klist">\${t[d.k].map(n=>\`<span class="ktag">\${esc(n)}</span>\`).join('')}</div></div>\`;
  }
  h+='</div>';
  document.getElementById('pane').innerHTML=h;
}

function pick(name){
  sel=name; tab='chat'; pcache={};
  document.getElementById('tabs').style.display='flex';
  ['chat','profile','kinks'].forEach(x=>document.getElementById('t-'+x).className='tab'+(x==='chat'?' on':''));
  renderSidebar(); renderPane();
}

async function reanalyze(){
  if(!sel)return;
  pcache={};
  await fetch('/api/profile/refresh/'+encodeURIComponent(sel),{method:'POST'});
  setTimeout(()=>{renderPane();},4500);
}

async function clearH(){
  if(!confirm('Clear all history for '+sel+'?'))return;
  await fetch('/api/clear/'+encodeURIComponent(sel),{method:'POST'});
  sel=null;
  document.getElementById('tabs').style.display='none';
  document.getElementById('pane').innerHTML='<div class="empty">History cleared.</div>';
  await refresh();
}

refresh(); setInterval(refresh,8000);
</script>
</body>
</html>`;
}

// ─── Dashboard Server ─────────────────────────────────────────────────────────

function startDashboard() {
  const server = http.createServer(async (req, res) => {
    const url = req.url;

    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(buildDashboardHtml());
      return;
    }

    if (url === '/api/contexts') {
      const out = {};
      for (const [char, ctx] of contexts.entries()) {
        out[char] = { history: ctx.history, pending: ctx.pending, lastActivity: ctx.lastActivity };
      }
      try {
        for (const file of fs.readdirSync(HISTORY_DIR).filter(f => f.endsWith('.json'))) {
          const safeName  = file.replace(/\.json$/, '');
          const knownChar = [...contexts.keys()].find(k => safeFilename(k) === safeName);
          if (!knownChar) {
            try {
              const hist   = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, file), 'utf8'));
              const lastTs = hist.length ? hist[hist.length - 1].ts ?? 0 : 0;
              out[safeName] = { history: hist, pending: false, lastActivity: lastTs };
            } catch { /* skip */ }
          }
        }
      } catch { /* skip */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
      return;
    }

    if (url === '/api/model') {
      const model = await checkKobold();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model }));
      return;
    }

    if (url === '/api/vision') {
      const vision = await checkVision();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ vision }));
      return;
    }

    if (url.startsWith('/api/profile/refresh/') && req.method === 'POST') {
      const character = decodeURIComponent(url.replace('/api/profile/refresh/', ''));
      fetchFlistProfile(character)
        .then(p => { if (p) analyzeCharacterImages(p, true).catch(() => {}); })
        .catch(() => {});
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.startsWith('/api/profile/')) {
      const character = decodeURIComponent(url.replace('/api/profile/', ''));
      const profile   = loadProfile(character);
      if (!profile) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(profile));
      return;
    }

    if (url.startsWith('/api/clear/') && req.method === 'POST') {
      const character = decodeURIComponent(url.replace('/api/clear/', ''));
      clearContext(character);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404); res.end('Not found');
  });

  server.listen(DASHBOARD_PORT, '127.0.0.1', () => {
    console.log(`[Dashboard] http://localhost:${DASHBOARD_PORT}`);
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('╔══════════════════════════════════════════╗');
  console.log('║         Zea  —  F-Chat Bot  v2.0         ║');
  console.log('╚══════════════════════════════════════════╝');
  console.log(` Character : ${config.fchat.characterName}`);
  console.log(` Kobold    : ${config.kobold.endpoint}`);
  console.log(` Vision    : ${VISION_ENDPOINT}`);
  console.log(` Dashboard : http://localhost:${DASHBOARD_PORT}`);
  console.log('──────────────────────────────────────────\n');

  process.stdout.write('[Kobold] Checking main model…  ');
  const model = await checkKobold();
  if (!model) {
    console.error('\n[ERROR] Cannot reach KoboldCPP. Start it first.');
    process.exit(1);
  }
  console.log(`OK  (${model})`);

  process.stdout.write('[Vision] Checking Moondream2…  ');
  const visionOk = await checkVision();
  if (visionOk) {
    console.log('OK ✓  Image analysis is active.');
  } else {
    console.log('NOT RUNNING.\n  → Run start_vision.bat to enable image analysis.');
    console.log('  → The bot will still work — image analysis will be skipped until vision is up.\n');
  }

  startDashboard();
  connect();
}

main().catch(err => { console.error('[FATAL]', err); process.exit(1); });
