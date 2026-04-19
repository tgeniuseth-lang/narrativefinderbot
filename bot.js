require('dotenv').config()
const { Telegraf } = require('telegraf')
const axios = require('axios')
const Anthropic = require('@anthropic-ai/sdk')

const bot = new Telegraf(process.env.BOT_TOKEN)
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

// -------------------------
// CONFIG
// -------------------------
const CACHE_TTL_MS = 10 * 60 * 1000 // 10 minutes
const MAX_TWEETS_PER_QUERY = 20
const MAX_BRAVE_RESULTS_PER_QUERY = 8

// Optional: a small curated list of CT accounts whose takes carry weight.
// Add/remove as you like. Used to up-weight their posts.
const TRUSTED_CT_ACCOUNTS = new Set([
  'ansemf', 'beaniemaxi', 'cobie', 'inversebrah', 'CryptoKaleo',
  'GiganticRebirth', 'hsakatrades', 'CL207', 'satsdart', 'notthreadguy'
].map((s) => s.toLowerCase()))

// Current hot metas — edit as the market shifts. Passed to the LLM as context.
const CURRENT_METAS = [
  { name: 'AI agents', notes: 'Virtuals, AIXBT, ai16z derivatives — tokens framed as autonomous agents.' },
  { name: 'Frog rotation', notes: 'PEPE / Andy / frog-derivatives rotate; pure frog launches fade fast without a distinctive hook.' },
  { name: 'Trump / political cycle', notes: 'TRUMP / MAGA / MELANIA move with his Truth Social posts and political news.' },
  { name: 'SpaceX / Mars / Elon', notes: 'Launches, Elon PFP changes, or Mars references can pump space-themed tokens.' },
  { name: 'Memecoin nostalgia', notes: 'Doge / Shib / OG memecoin derivatives see periodic revival rotations.' },
  { name: 'Animal mascot rotation', notes: 'Cats, dogs, hedgehogs etc. rotate; a token needs a specific named hook to break out.' }
]

// GoPlus chain IDs for safety lookups
const GOPLUS_CHAIN_IDS = {
  ethereum: '1', bsc: '56', polygon: '137', arbitrum: '42161',
  optimism: '10', base: '8453', avalanche: '43114', fantom: '250',
  blast: '81457', linea: '59144', mantle: '5000', opbnb: '204',
  zkfair: '42766', scroll: '534352', cronos: '25'
}

// -------------------------
// CACHE
// -------------------------
const cache = new Map()
function cacheGet(key) {
  const hit = cache.get(key)
  if (!hit) return null
  if (Date.now() - hit.t > CACHE_TTL_MS) {
    cache.delete(key)
    return null
  }
  return hit.v
}
function cacheSet(key, value) {
  cache.set(key, { t: Date.now(), v: value })
}

// -------------------------
// BASIC HELPERS
// -------------------------
function cleanText(text) {
  return (text || '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeForDedupe(text) {
  return cleanText(text)
    .toLowerCase()
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/[@#$][a-z0-9_]+/g, '')
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
}

function engagementScore(post) {
  const m = post.public_metrics || {}
  return (m.like_count || 0) + (m.retweet_count || 0) * 2 + (m.reply_count || 0) + (m.quote_count || 0) * 2
}

function hoursOld(post) {
  if (!post.created_at) return 999
  const ms = Date.now() - new Date(post.created_at).getTime()
  return Math.max(0.5, ms / (1000 * 60 * 60))
}

function recencyWeight(post) {
  // Recent tweets matter more; smooth decay over ~48h.
  const h = hoursOld(post)
  return 1 / (1 + h / 12)
}

function dedupePosts(posts) {
  const seen = new Set()
  return posts.filter((p) => {
    const key = normalizeForDedupe(p.text || '')
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function getXUsernameFromUrl(url) {
  if (!url) return null
  const match = url.match(/x\.com\/([^/?#]+)|twitter\.com\/([^/?#]+)/i)
  return match ? (match[1] || match[2]) : null
}

function extractSocials(pair) {
  const socials = pair?.info?.socials || []
  const out = { twitter: null, telegram: null, discord: null }
  for (const s of socials) {
    const t = (s?.type || s?.platform || '').toLowerCase()
    let url = s?.url || ''
    // Some Dexscreener entries provide handle without url — reconstruct
    if (!url && s?.handle) {
      if (t === 'twitter' || t === 'x') url = `https://x.com/${s.handle}`
      else if (t === 'telegram') url = `https://t.me/${s.handle}`
      else if (t === 'discord') url = `https://discord.gg/${s.handle}`
    }
    if (!url) continue
    if (!out.twitter && (/x\.com|twitter\.com/i.test(url) || t === 'twitter' || t === 'x')) out.twitter = url
    else if (!out.telegram && (/t\.me|telegram\.me/i.test(url) || t === 'telegram')) out.telegram = url
    else if (!out.discord && (/discord/i.test(url) || t === 'discord')) out.discord = url
  }
  return out
}

function getOfficialXUrl(pair) { return extractSocials(pair).twitter }
function getOfficialTelegramUrl(pair) { return extractSocials(pair).telegram }

function getOfficialWebsite(pair) {
  const websites = pair?.info?.websites || []
  for (const w of websites) {
    const url = w?.url || w?.href || (typeof w === 'string' ? w : null)
    if (url) return url
  }
  return null
}

async function ensurePairWithInfo(pair) {
  // Search endpoint sometimes omits the full `info` block — re-fetch the pair to get socials/websites.
  if (pair?.info?.socials?.length || pair?.info?.websites?.length) return pair
  if (!pair?.chainId || !pair?.pairAddress) return pair
  try {
    const res = await axios.get(`https://api.dexscreener.com/latest/dex/pairs/${pair.chainId}/${pair.pairAddress}`)
    const fresh = res.data?.pairs?.[0] || res.data?.pair
    return fresh || pair
  } catch {
    return pair
  }
}

function pairAgeHours(pair) {
  if (!pair?.pairCreatedAt) return null
  return (Date.now() - pair.pairCreatedAt) / (1000 * 60 * 60)
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function formatShortNumber(n) {
  if (n == null) return null
  const abs = Math.abs(n)
  if (abs >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B'
  if (abs >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M'
  if (abs >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K'
  return '$' + Math.round(n)
}

function formatAgeShort(h) {
  if (h == null) return null
  if (h < 1) return `${Math.round(h * 60)}min old`
  if (h < 24) return `${Math.round(h)}h old`
  return `${Math.round(h / 24)}d old`
}

function confidenceBadge(c) {
  if (c === 'High') return '🟢 High'
  if (c === 'Medium') return '🟡 Medium'
  if (c === 'Low') return '🔴 Low'
  return escapeHtml(c || 'Unknown')
}

function prettySource(s) {
  const map = {
    official_x: 'Official X',
    website: 'Official website',
    community: 'Community discussion',
    web: 'Web results',
    name_only: 'Name inference',
    insufficient: 'Insufficient evidence'
  }
  return map[s] || s || 'Unknown'
}

// -------------------------
// MOMENTUM (uses Dexscreener data already in pair object)
// -------------------------
function computeMomentum(pair) {
  const v = pair?.volume || {}
  const t = pair?.txns || {}
  const p = pair?.priceChange || {}
  const h1Vol = Number(v.h1) || 0
  const h24Vol = Number(v.h24) || 0
  const avgHourlyVol = h24Vol / 24
  const volAccel = avgHourlyVol > 0 ? h1Vol / avgHourlyVol : 0
  const h1Buys = Number(t.h1?.buys) || 0
  const h1Sells = Number(t.h1?.sells) || 0
  const h1Txns = h1Buys + h1Sells
  const buyRatio = h1Txns > 0 ? h1Buys / h1Txns : 0.5
  const h1Price = Number(p.h1) || 0
  const h24Price = Number(p.h24) || 0

  let level
  if (h1Txns < 3) level = 'Quiet'
  else if (volAccel >= 2 && buyRatio >= 0.55 && h1Price > 0) level = 'Heating up'
  else if (volAccel >= 1 && buyRatio >= 0.5) level = 'Active'
  else if (volAccel < 0.3) level = 'Dying'
  else level = 'Cooling'

  return { level, h1Vol, h24Vol, volAccel, h1Buys, h1Sells, h1Txns, buyRatio, h1Price, h24Price }
}

function momentumLine(m) {
  if (!m) return ''
  const emoji =
    m.level === 'Heating up' ? '🔥' :
    m.level === 'Active' ? '🟢' :
    m.level === 'Cooling' ? '🟡' :
    m.level === 'Dying' ? '🔴' : '⚪'
  const buyPct = Math.round(m.buyRatio * 100)
  const accel = m.volAccel >= 1 ? `${m.volAccel.toFixed(1)}× avg vol` : `${Math.round(m.volAccel * 100)}% avg vol`
  const priceTag = m.h1Price !== 0 ? ` · ${m.h1Price > 0 ? '+' : ''}${m.h1Price.toFixed(1)}% 1h` : ''
  return `${emoji} <b>Momentum:</b> ${escapeHtml(m.level)} · ${m.h1Txns} tx/h · ${buyPct}% buys · ${escapeHtml(accel)}${escapeHtml(priceTag)}`
}

// -------------------------
// SAFETY (GoPlus Security — free, no key)
// -------------------------
async function fetchSafetyCheck(pair) {
  const addr = pair?.baseToken?.address
  if (!addr) return null
  const cacheKey = `safety:${pair.chainId}:${addr.toLowerCase()}`
  const cached = cacheGet(cacheKey)
  if (cached !== null) return cached
  try {
    let data = null
    if (pair.chainId === 'solana') {
      const res = await axios.get('https://api.gopluslabs.io/api/v1/solana/token_security', {
        params: { contract_addresses: addr },
        timeout: 8000
      })
      const result = res.data?.result || {}
      data = result[addr] || result[addr.toLowerCase()] || Object.values(result)[0] || null
    } else {
      const chainId = GOPLUS_CHAIN_IDS[pair.chainId]
      if (!chainId) {
        cacheSet(cacheKey, null)
        return null
      }
      const res = await axios.get(`https://api.gopluslabs.io/api/v1/token_security/${chainId}`, {
        params: { contract_addresses: addr },
        timeout: 8000
      })
      const key = addr.toLowerCase()
      data = res.data?.result?.[key] || res.data?.result?.[addr] || null
    }
    cacheSet(cacheKey, data)
    return data
  } catch (e) {
    console.error('Safety check failed:', e.response?.data || e.message)
    cacheSet(cacheKey, null)
    return null
  }
}

function summarizeSafety(s) {
  if (!s) return null
  const flags = []
  let level = 'Clean'
  const setLevel = (l) => {
    if (l === 'Honeypot') level = 'Honeypot'
    else if (l === 'Warning' && level === 'Clean') level = 'Warning'
  }
  if (s.is_honeypot === '1') { flags.push('HONEYPOT'); setLevel('Honeypot') }
  if (s.cannot_sell_all === '1') { flags.push('cannot sell all'); setLevel('Honeypot') }
  if (s.cannot_buy === '1') { flags.push('cannot buy'); setLevel('Honeypot') }
  if (s.owner_change_balance === '1') { flags.push('owner edits balances'); setLevel('Honeypot') }
  const buyTax = parseFloat(s.buy_tax || '0')
  const sellTax = parseFloat(s.sell_tax || '0')
  if (buyTax >= 0.1 || sellTax >= 0.1) {
    flags.push(`tax ${Math.round(buyTax * 100)}/${Math.round(sellTax * 100)}%`)
    setLevel('Warning')
  } else if (buyTax > 0 || sellTax > 0) {
    flags.push(`tax ${Math.round(buyTax * 100)}/${Math.round(sellTax * 100)}%`)
  }
  if (s.is_mintable === '1') { flags.push('mintable'); setLevel('Warning') }
  if (s.transfer_pausable === '1') { flags.push('pausable'); setLevel('Warning') }
  if (s.hidden_owner === '1') { flags.push('hidden owner'); setLevel('Warning') }
  if (s.can_take_back_ownership === '1') { flags.push('reclaimable owner'); setLevel('Warning') }
  if (s.is_open_source === '0') { flags.push('not verified'); setLevel('Warning') }
  let lpLockedPct = null
  if (Array.isArray(s.lp_holders)) {
    lpLockedPct = s.lp_holders
      .filter((h) => h.is_locked === 1 || h.is_locked === '1')
      .reduce((sum, h) => sum + parseFloat(h.percent || '0'), 0)
    if (lpLockedPct < 0.5) {
      flags.push(`LP ${Math.round(lpLockedPct * 100)}% locked`)
      setLevel('Warning')
    }
  }
  return { level, flags, holderCount: s.holder_count, lpLockedPct }
}

function safetyLine(s) {
  if (!s) return ''
  const emoji = s.level === 'Clean' ? '🛡' : s.level === 'Warning' ? '⚠' : '🚨'
  const flagText = s.flags.length > 0 ? ` <i>(${escapeHtml(s.flags.slice(0, 4).join(', '))})</i>` : ''
  const holders = s.holderCount ? ` · ${Number(s.holderCount).toLocaleString()} holders` : ''
  return `${emoji} <b>Safety:</b> ${escapeHtml(s.level)}${holders}${flagText}`
}

// -------------------------
// IMAGE FETCH (for multimodal LLM input)
// -------------------------
async function fetchImageAsBase64(url) {
  if (!url) return null
  const cacheKey = `img:${url}`
  const cached = cacheGet(cacheKey)
  if (cached !== null) return cached
  try {
    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NarrativeBot/1.0)' }
    })
    const contentType = (res.headers['content-type'] || 'image/jpeg').split(';')[0].trim()
    if (!/^image\/(png|jpeg|jpg|gif|webp)$/i.test(contentType)) {
      cacheSet(cacheKey, null)
      return null
    }
    const data = Buffer.from(res.data).toString('base64')
    const out = { mediaType: contentType, data }
    cacheSet(cacheKey, out)
    return out
  } catch {
    cacheSet(cacheKey, null)
    return null
  }
}

// -------------------------
// X SEARCH
// -------------------------
async function searchX(query) {
  const cacheKey = `x:${query}`
  const cached = cacheGet(cacheKey)
  if (cached) return cached
  try {
    const res = await axios.get('https://api.x.com/2/tweets/search/recent', {
      headers: { Authorization: `Bearer ${process.env.X_BEARER_TOKEN}` },
      params: {
        query,
        max_results: MAX_TWEETS_PER_QUERY,
        'tweet.fields': 'created_at,public_metrics,author_id',
        expansions: 'author_id',
        'user.fields': 'username,public_metrics'
      }
    })
    const data = res.data?.data || []
    const users = res.data?.includes?.users || []
    const userById = Object.fromEntries(users.map((u) => [u.id, u]))
    const enriched = data.map((p) => ({
      ...p,
      _author: userById[p.author_id] || null
    }))
    cacheSet(cacheKey, enriched)
    return enriched
  } catch (e) {
    console.error('X search failed:', query, '|', e.response?.data || e.message)
    return []
  }
}

async function searchOfficialX(username) {
  return await searchX(`from:${username} -is:retweet`)
}

async function searchRepliesToOfficial(username) {
  // Replies often contain users explaining the project, asking lore questions, etc.
  return await searchX(`to:${username} -is:retweet`)
}

// -------------------------
// WEBSITE TEXT (readability-style cleanup)
// -------------------------
function extractMetaAndBody(html) {
  const meta = []
  const ogDesc = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)
  if (ogDesc) meta.push(ogDesc[1])
  const desc = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)
  if (desc) meta.push(desc[1])
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i)
  if (title) meta.push(title[1])
  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
  if (ogTitle) meta.push(ogTitle[1])

  // Prefer <main>/<article> if present, otherwise <body>
  let bodyMatch =
    html.match(/<main[\s\S]*?<\/main>/i) ||
    html.match(/<article[\s\S]*?<\/article>/i) ||
    html.match(/<body[\s\S]*?<\/body>/i)
  let body = bodyMatch ? bodyMatch[0] : html

  body = body
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')

  // Pull out paragraphs and headings, drop everything else
  const chunks = []
  const tagPattern = /<(p|h1|h2|h3|li)[^>]*>([\s\S]*?)<\/\1>/gi
  let m
  while ((m = tagPattern.exec(body)) !== null) {
    const t = m[2].replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim()
    if (t.length < 4) continue
    // Filter out navigation chrome — short ALL CAPS or single-word "links"
    const wc = t.split(/\s+/).length
    const upper = t === t.toUpperCase()
    if (wc <= 3 && upper) continue
    chunks.push(t)
  }

  const combined = [...meta, ...chunks].filter(Boolean).join('\n')
  return combined.slice(0, 4000)
}

async function tryFetchWebsiteText(url) {
  const cacheKey = `web:${url}`
  const cached = cacheGet(cacheKey)
  if (cached !== null) return cached
  try {
    const res = await axios.get(url, {
      timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NarrativeBot/1.0)' }
    })
    const cleaned = extractMetaAndBody(String(res.data || ''))
    cacheSet(cacheKey, cleaned)
    return cleaned
  } catch {
    cacheSet(cacheKey, '')
    return ''
  }
}

// -------------------------
// BRAVE SEARCH
// -------------------------
async function searchBrave(query) {
  if (!process.env.BRAVE_API_KEY) return []
  const cacheKey = `brave:${query}`
  const cached = cacheGet(cacheKey)
  if (cached) return cached
  try {
    const res = await axios.get('https://api.search.brave.com/res/v1/web/search', {
      headers: {
        'X-Subscription-Token': process.env.BRAVE_API_KEY,
        Accept: 'application/json'
      },
      params: { q: query, count: MAX_BRAVE_RESULTS_PER_QUERY }
    })
    const out = res.data?.web?.results || []
    cacheSet(cacheKey, out)
    return out
  } catch (e) {
    console.error('Brave failed:', query, '|', e.response?.data || e.message)
    return []
  }
}

function filterRelevantBraveResults(results, name, symbol) {
  const n = name.toLowerCase()
  const s = symbol.toLowerCase()
  const badDomains = [
    'coinmarketcap.com', 'coingecko.com', 'crypto.com', 'thebittimes.com',
    'dexscreener.com', 'dextools.io', 'geckoterminal.com', 'birdeye.so', 'gmgn.ai'
  ]
  const pricePatterns = [
    /price today/i, /live price/i, /price chart/i, /market cap/i, /liquidity/i,
    /trading volume/i, /price prediction/i, /usd live/i, /to usd/i, /converter/i
  ]
  return results.filter((r) => {
    const title = (r.title || '').toLowerCase()
    const desc = (r.description || '').toLowerCase()
    const url = (r.url || '').toLowerCase()
    const text = `${title} ${desc}`
    if (!(text.includes(n) || text.includes(s))) return false
    if (badDomains.some((d) => url.includes(d))) return false
    if (pricePatterns.some((p) => p.test(text))) return false
    return true
  })
}

// -------------------------
// PUBLIC FIGURES — map mention in catalyst text to X handle
// -------------------------
const PUBLIC_FIGURES = [
  { keys: ['elon musk', 'elon', 'musk'], handle: 'elonmusk' },
  { keys: ['donald trump', 'trump'], handle: 'realDonaldTrump' },
  { keys: ['vitalik buterin', 'vitalik'], handle: 'VitalikButerin' },
  { keys: ['cz binance', 'changpeng zhao', ' cz '], handle: 'cz_binance' },
  { keys: ['michael saylor', 'saylor'], handle: 'saylor' },
  { keys: ['charles hoskinson', 'hoskinson'], handle: 'IOHK_Charles' },
  { keys: ['sam altman', 'altman'], handle: 'sama' },
  { keys: ['kanye west', 'kanye', ' ye '], handle: 'kanyewest' },
  { keys: ['joe rogan', 'rogan'], handle: 'joerogan' },
  { keys: ['andrew tate', 'tate'], handle: 'Cobratate' }
]

function detectFigureHandles(text) {
  const t = ` ${(text || '').toLowerCase()} `
  const found = new Set()
  for (const f of PUBLIC_FIGURES) {
    if (f.keys.some((k) => t.includes(k))) found.add(f.handle)
  }
  return [...found]
}

function extractCatalystKeywords(text) {
  const stop = new Set([
    'the','and','a','an','of','in','on','to','with','for','at','by','is','was','that',
    'this','from','into','their','them','tweet','post','posted','tweeted','wearing',
    'about','recent','circulating','trending','story','confirmed','says','said','his',
    'her','its','it','also','have','has','had','will','would','official'
  ])
  const words = (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !stop.has(w))
  // Dedupe preserving order
  return [...new Set(words)].slice(0, 5)
}

async function runFigureVerification(figureHandles, catalystKeywords) {
  if (figureHandles.length === 0) return []
  const queries = figureHandles.flatMap((handle) => {
    const base = `from:${handle} -is:retweet`
    if (catalystKeywords.length === 0) return [base]
    // Build OR query of top keywords — X API allows grouped OR
    const kw = catalystKeywords.slice(0, 4).map((w) => `"${w}"`).join(' OR ')
    return [`${base} (${kw})`]
  })
  const results = await Promise.all(queries.map(searchX))
  return results.flat()
}

// -------------------------
// POST RANKING (light pre-filter before sending to LLM)
// -------------------------
function isObviouslyJunk(text) {
  const t = (text || '').toLowerCase()
  if (!t) return true
  if (t.split(/\s+/).length < 5) return true
  const cashtags = (t.match(/\$[a-z0-9_]+/g) || []).length
  if (cashtags > 3) return true
  const junkPatterns = [
    /buy now/, /\b1000x\b/, /\b100x\b/, /gem alert/, /paid promo/, /dm for/,
    /join now/, /airdrop/, /giveaway/, /retweet to win/, /raid this/,
    /entry:/, /stop loss:/, /take profit:/, /\bsignal\b/, /smart money/,
    /wallet tracker/, /fresh ca/, /low cap gem/, /micro cap/, /shill/
  ]
  return junkPatterns.some((p) => p.test(t))
}

function postPriorityScore(post) {
  let score = engagementScore(post) * recencyWeight(post)
  const username = (post._author?.username || '').toLowerCase()
  if (TRUSTED_CT_ACCOUNTS.has(username)) score += 200
  const followers = post._author?.public_metrics?.followers_count || 0
  if (followers > 10000) score += Math.log10(followers) * 5
  return score
}

function rankAndTrimPosts(posts, limit = 20) {
  return [...posts]
    .filter((p) => !isObviouslyJunk(p.text))
    .sort((a, b) => postPriorityScore(b) - postPriorityScore(a))
    .slice(0, limit)
}

// -------------------------
// LLM SYNTHESIS (tool-use for guaranteed structured output)
// -------------------------
function formatPostForLLM(p) {
  const handle = p._author?.username ? `@${p._author.username}` : 'unknown'
  const eng = engagementScore(p)
  const age = Math.round(hoursOld(p))
  return `[${handle} · ${eng} eng · ${age}h ago] ${cleanText(p.text)}`
}

function formatBraveForLLM(r) {
  return `- ${r.title || ''}\n  ${cleanText(r.description || '')}\n  (${r.url || ''})`
}

const NARRATIVE_TOOL = {
  name: 'report_narrative',
  description: 'Report the identified meme coin narrative or launch thesis.',
  input_schema: {
    type: 'object',
    properties: {
      narrative: {
        type: 'string',
        description: 'A clear, easy-to-read 2-3 sentence explanation (50-80 words). Plain English, no trader jargon, no slang like "riffs on", "autopilot gains", "alpha", "ngmi", "wagmi". Write it like you are explaining the token to a smart friend who does not follow crypto. Cover: (1) what the meme/cultural reference is, (2) what the token mechanically does (taxes, rewards, burns, staking, etc., if any), (3) why people are paying attention right now (the catalyst). One on-theme emoji is fine, but optional. Never generic like "animal meme".'
      },
      thesis_type: {
        type: 'string',
        enum: ['established_narrative', 'launch_thesis', 'insufficient_evidence']
      },
      confidence: {
        type: 'string',
        enum: ['High', 'Medium', 'Low'],
        description: 'High = multiple independent sources agree (official + community + verifiable catalyst). Medium = one strong source OR multiple weaker corroborating signals. Low = mostly inference, name-only, or fresh launch with only project self-framing. Apply the rubric strictly.'
      },
      catalyst: {
        type: 'string',
        description: 'The SPECIFIC recent trigger (within last ~30 days) driving attention right now — e.g. "Elon changed PFP to chibi wearing OCCUPY MARS tee", "Trump tweeted strategic reserve mention Apr 12". Empty string "" ONLY if no recent trigger exists. Hunt aggressively for this in the evidence — recent PFP changes, tweets, news events, announcements by public figures are prime catalysts.'
      },
      lore: {
        type: 'string',
        description: 'OPTIONAL deeper backstory — fill ONLY when the token has substantive history worth knowing that does NOT fit in the one-line narrative. Examples: famous community takeover sagas, dev rugpulls and revivals, multi-month meme arcs, notable beefs/forks, viral moments tied to the token. Max 2-3 sentences. Leave as empty string "" for fresh launches, simple references, or when the narrative line already says everything important. Be strict: if you are not adding new information, leave it empty.'
      },
      best_source: {
        type: 'string',
        enum: ['official_x', 'website', 'community', 'web', 'name_only', 'insufficient']
      },
      bull_case: {
        type: 'string',
        description: 'ONE sentence, <20 words. The strongest reason this could pump.'
      },
      bear_case: {
        type: 'string',
        description: 'ONE sentence, <20 words. The main reason it may not stick.'
      }
    },
    required: ['narrative', 'thesis_type', 'confidence', 'catalyst', 'lore', 'best_source', 'bull_case', 'bear_case']
  }
}

async function synthesizeNarrative({ pair, name, symbol, officialPosts, websiteText, broadPosts, braveResults, officialXUrl, officialWebsite, officialTelegramUrl, verificationNote, momentum, safetySummary, tokenImage }) {
  const ageHours = pairAgeHours(pair)
  const isFresh = ageHours != null && ageHours < 24
  const ageStr = ageHours == null ? 'unknown' :
    ageHours < 1 ? `${Math.round(ageHours * 60)}min old (JUST launched)` :
    ageHours < 24 ? `${Math.round(ageHours)}h old (fresh launch)` :
    ageHours < 24 * 14 ? `${Math.round(ageHours / 24)}d old` :
    `${Math.round(ageHours / 24)}d old (established)`

  const vol24 = pair?.volume?.h24
  const liq = pair?.liquidity?.usd
  const mcap = pair?.marketCap || pair?.fdv

  const officialBlock = officialPosts.length
    ? officialPosts.slice(0, 8).map(formatPostForLLM).join('\n')
    : '(no posts found)'
  const websiteBlock = websiteText && websiteText.length > 50 ? websiteText.slice(0, 2000) : '(none)'
  const broadBlock = broadPosts.length
    ? broadPosts.slice(0, 15).map(formatPostForLLM).join('\n')
    : '(no relevant posts)'
  const braveBlock = braveResults.length
    ? braveResults.slice(0, 6).map(formatBraveForLLM).join('\n')
    : '(no relevant results)'

  const linksBlock = [
    officialXUrl ? `X: ${officialXUrl}` : null,
    officialTelegramUrl ? `Telegram: ${officialTelegramUrl}` : null,
    officialWebsite ? `Website: ${officialWebsite}` : null
  ].filter(Boolean).join('\n') || '(no official links listed on Dexscreener)'

  const momentumBlock = momentum
    ? `Level: ${momentum.level} · ${momentum.h1Txns} tx in last hour (${Math.round(momentum.buyRatio * 100)}% buys) · 1h volume ${momentum.volAccel.toFixed(2)}× the 24h hourly average · 1h price ${momentum.h1Price >= 0 ? '+' : ''}${momentum.h1Price.toFixed(2)}% · 24h price ${momentum.h24Price >= 0 ? '+' : ''}${momentum.h24Price.toFixed(2)}%`
    : '(no on-chain momentum data)'

  const safetyBlock = safetySummary
    ? `Status: ${safetySummary.level}${safetySummary.holderCount ? ` · ${safetySummary.holderCount} holders` : ''}${safetySummary.flags.length ? `\nFlags: ${safetySummary.flags.join(', ')}` : ''}`
    : '(safety check unavailable for this chain or token)'

  const metasBlock = CURRENT_METAS.map((m) => `- ${m.name}: ${m.notes}`).join('\n')

  const userPrompt = `
TOKEN: ${name} ($${symbol})
PAIR AGE: ${ageStr}
24H VOLUME: ${vol24 != null ? `$${Math.round(vol24).toLocaleString()}` : 'unknown'}
LIQUIDITY: ${liq != null ? `$${Math.round(liq).toLocaleString()}` : 'unknown'}
MARKET CAP / FDV: ${mcap != null ? `$${Math.round(mcap).toLocaleString()}` : 'unknown'}

=== ON-CHAIN MOMENTUM ===
${momentumBlock}

=== SAFETY (GoPlus) ===
${safetyBlock}

=== CURRENT HOT METAS ON CT ===
${metasBlock}

=== OFFICIAL LINKS (from Dexscreener) ===
${linksBlock}

=== OFFICIAL X POSTS ===
${officialBlock}

=== OFFICIAL WEBSITE TEXT ===
${websiteBlock}

=== COMMUNITY DISCUSSION (X, includes both broad mentions AND replies to the official account) ===
${broadBlock}

=== WEB SEARCH RESULTS ===
${braveBlock}

${tokenImage ? `=== TOKEN LOGO/IMAGE ===\n(See attached image. Factor in what it depicts — frog/cat/political figure/abstract art/AI-generated/etc. — when assessing the narrative.)` : ''}
${verificationNote ? `\n=== VERIFICATION CONTEXT ===\n${verificationNote}` : ''}
`.trim()

  const systemPrompt = `You identify the narrative behind EVM / Solana meme coins. Output is shown on a Telegram screen — be SHORT and PUNCHY.

===== TONE =====
- Narrative: 2-3 sentences (50-80 words). Plain, clear English — write it like you're explaining the token to a smart friend who doesn't follow crypto. NO trader jargon ("riffs on", "autopilot gains", "alpha", "rotation play", "ngmi", "wagmi", "CT", "ape"). Explain BOTH what the meme/cultural reference is AND what the token actually does mechanically (taxes, rewards, burns, staking, lore, etc.) in normal words. One on-theme emoji is optional.
- Bull/bear case: ONE sentence each, <20 words. Plain English.
- No hedging, no "it may be" — say the thing directly, but in proper English.

===== NARRATIVE STYLE EXAMPLES =====
GOOD: "Asteroid Belt ($BELT) is a Shiba Inu-themed token built around the idea of a dog-led crew mining asteroids in space. Every buy carries a 5% tax, which is paid back to holders as $ASTEROID rewards they can claim anytime. The theme plays on Elon Musk's SpaceX plans and classic doge memes."
GOOD: "Pepe Genesis ($GEN) brands itself as the original frog meme returning for the 2026 cycle. Every transaction burns 2% of the supply, so the token gets scarcer over time. The project's story frames holders as frogs rising up against scam developers."

BAD: "Asteroid Belt is a SpaceX-themed reflections token playing on Elon and doge memes."
(too short, no mechanics, no flavor)
BAD: "Riffs on SpaceX hype for autopilot gains."
(trader jargon — not plain English)

===== CONFIDENCE RUBRIC (apply STRICTLY) =====
🟢 High = ALL of:
   • Official X account is active and clearly on-theme, AND
   • Community discussion organically echoes the same hook, AND
   • There is a named/dated catalyst you can point to in the evidence (specific tweet, event, PFP change).

🟡 Medium = EITHER:
   • One strong source clearly supports the narrative (e.g. official posts confirm theme, but community is quiet), OR
   • Multiple weaker corroborating signals across community + web results without an official source.

🔴 Low = ANY of:
   • Mostly name inference, no real corroboration, OR
   • Fresh launch (<24h) where only the project's own framing exists, OR
   • Community discussion is absent / off-topic / spam, OR
   • You are guessing because evidence is thin.

Be honest. A confident-sounding Low is more useful than a wrong Medium.

===== CATALYST IS KEY =====
A narrative is worth more when something RECENT triggered it. Hunt aggressively for:
- PFP / avatar / banner changes by influential accounts (Elon, Trump, etc.)
- Specific tweets, announcements, or news events in the last 30 days
- Newly released merch, movies, products referenced by the coin
- Sudden spikes in a phrase/meme elsewhere on CT

If you find one, put it in \`catalyst\` as a short phrase AND weave it INTO the narrative sentence.
Example: narrative = "Elon's 'Occupy Mars' slogan coin, reviving as fan art of a chibi-Elon wearing the OCCUPY MARS tee trends on X."
         catalyst = "Chibi-Elon PFP with OCCUPY MARS shirt trending"

If truly no recent trigger, leave catalyst as "".

===== LORE (optional, use sparingly) =====
Use the \`lore\` field ONLY when the token has substantive history that genuinely helps understand it AND does not fit in the narrative line:
- Community takeover sagas (e.g. dev rugged, community revived around new mascot)
- Multi-month meme arcs with notable events
- Famous incidents, beefs, or forks
- Viral moments that established the token's culture

DEFAULT TO EMPTY. If you are repeating the narrative, padding, or speculating — leave it "". Most tokens have no real lore.

===== FRESH LAUNCHES (<24h) =====
Still produce a LAUNCH THESIS. Build from name, ticker, website framing, first official posts, current CT meta. Mark thesis_type="launch_thesis", confidence usually Low.

===== BAD OUTPUTS (never produce) =====
- "internet meme culture", "animal meme", "AI-themed branding" — too generic
- Multi-sentence narratives
- Hedging language like "seems to", "appears to be", "may be"

===== GOOD EXAMPLES =====
- "Elon's 'Occupy Mars' slogan coin catching a bid from chibi-Elon fan art circulating on X."
- "Hedgehog token tied to Elon's Apr 17 tweet mentioning SpaceX's hedgehog mascot."
- "Trump-themed coin riding the strategic crypto reserve news cycle after his Apr 12 post."
- "Pepe-derivative launch with no distinctive hook beyond frog-coin rotation liquidity grab."

Weight official sources first, then high-engagement community posts, then web, then name.

===== USE ON-CHAIN MOMENTUM =====
Momentum data tells you if the narrative is actually WORKING. A beautiful narrative with "Quiet"/"Dying" momentum is a dead story. "Heating up"/"Active" momentum adds weight to the bull_case. Factor momentum into bull/bear reasoning explicitly when it is notable.

===== USE SAFETY FLAGS =====
If safety shows honeypot / high tax / not verified / unlocked LP, the bear_case MUST mention it. Safety concerns override narrative appeal.

===== USE THE TOKEN LOGO (if provided) =====
The image says a lot about positioning. A pixel-art frog vs chibi Elon vs AI-generated landscape vs hand-drawn mascot tells you what meme arc this fits into. Don't describe the image — use it to inform the narrative sentence.

Call the report_narrative tool.`

  // Build multimodal message: image (if available) + text
  const userContent = []
  if (tokenImage) {
    userContent.push({
      type: 'image',
      source: { type: 'base64', media_type: tokenImage.mediaType, data: tokenImage.data }
    })
  }
  userContent.push({ type: 'text', text: userPrompt })

  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 900,
    system: systemPrompt,
    tools: [NARRATIVE_TOOL],
    tool_choice: { type: 'tool', name: 'report_narrative' },
    messages: [{ role: 'user', content: userContent }]
  })

  const toolUse = msg.content?.find((c) => c.type === 'tool_use')
  if (!toolUse) {
    throw new Error('Model did not call the tool. Raw: ' + JSON.stringify(msg.content).slice(0, 300))
  }
  return toolUse.input
}

// -------------------------
// ANALYZER
// -------------------------
async function analyzeToken(pair, name, symbol) {
  pair = await ensurePairWithInfo(pair)
  const officialXUrl = getOfficialXUrl(pair)
  const officialWebsite = getOfficialWebsite(pair)
  const officialTelegramUrl = getOfficialTelegramUrl(pair)
  const officialUsername = officialXUrl ? getXUsernameFromUrl(officialXUrl) : null

  // X search queries — only include symbol-based queries when the ticker is clean alphanumeric
  const symbolIsSafe = /^[a-zA-Z0-9_]{1,20}$/.test(symbol)
  const broadQueries = [
    `"${name}" -is:retweet -has:links lang:en`,
    `"${name}" (narrative OR meta OR mascot OR story OR origin OR lore OR why) -is:retweet lang:en`
  ]
  if (symbolIsSafe) {
    broadQueries.push(`$${symbol} -is:retweet -has:links lang:en`)
    broadQueries.push(`"${name}" "${symbol}" -is:retweet lang:en`)
  }
  const braveQueries = [
    `"${name}" "${symbol}" crypto`,
    `"${name}" token meme coin`,
    `"${name}" narrative origin lore`
  ]

  const tokenImageUrl = pair?.info?.imageUrl || null

  const [officialPostsRaw, officialRepliesRaw, websiteText, broadResultsRaw, braveResultsRaw, safetyRaw, tokenImage] = await Promise.all([
    officialUsername ? searchOfficialX(officialUsername) : Promise.resolve([]),
    officialUsername ? searchRepliesToOfficial(officialUsername) : Promise.resolve([]),
    officialWebsite ? tryFetchWebsiteText(officialWebsite) : Promise.resolve(''),
    Promise.all(broadQueries.map(searchX)).then((arr) => arr.flat()),
    Promise.all(braveQueries.map(searchBrave)).then((arr) => arr.flat()),
    fetchSafetyCheck(pair),
    tokenImageUrl ? fetchImageAsBase64(tokenImageUrl) : Promise.resolve(null)
  ])

  const officialPosts = rankAndTrimPosts(dedupePosts(officialPostsRaw), 8)
  const officialReplies = rankAndTrimPosts(dedupePosts(officialRepliesRaw), 8)
  // Merge replies into the broad pool so the LLM sees them as community discussion
  const broadPosts = rankAndTrimPosts(dedupePosts([...broadResultsRaw, ...officialRepliesRaw]), 25)
  const braveResults = filterRelevantBraveResults(braveResultsRaw, name, symbol).slice(0, 8)
  const safetySummary = summarizeSafety(safetyRaw)
  const momentum = computeMomentum(pair)

  try {
    const firstPass = await synthesizeNarrative({
      pair, name, symbol, officialPosts, websiteText, broadPosts, braveResults,
      officialXUrl, officialWebsite, officialTelegramUrl,
      momentum, safetySummary, tokenImage
    })
    firstPass._momentum = momentum
    firstPass._safety = safetySummary

    // VERIFICATION PASS: if the catalyst names a public figure, look at THEIR
    // recent tweets directly and re-synthesize with that new evidence.
    const catalystText = `${firstPass.narrative || ''} ${firstPass.catalyst || ''} ${firstPass.lore || ''}`
    const figureHandles = detectFigureHandles(catalystText)
    if (figureHandles.length > 0 && (firstPass.catalyst || '').trim()) {
      try {
        const keywords = extractCatalystKeywords(firstPass.catalyst)
        const verifyPosts = await runFigureVerification(figureHandles, keywords)
        if (verifyPosts.length > 0) {
          const newBroad = rankAndTrimPosts(
            dedupePosts([...broadPosts, ...verifyPosts]),
            25
          )
          const second = await synthesizeNarrative({
            pair, name, symbol,
            officialPosts,
            websiteText,
            broadPosts: newBroad,
            braveResults,
            officialXUrl, officialWebsite, officialTelegramUrl,
            momentum, safetySummary, tokenImage,
            verificationNote: `A targeted X search was run against ${figureHandles.map((h) => '@' + h).join(', ')} for catalyst keywords (${keywords.join(', ') || 'none'}). Posts from those handles are now in COMMUNITY DISCUSSION. Look for direct confirmation/denial — if the figure's own tweet supports the catalyst, raise confidence. If their recent posts contradict it or are absent, lower confidence and adjust the narrative.`
          })
          second._momentum = momentum
          second._safety = safetySummary
          return second
        }
      } catch (verifyErr) {
        console.error('Verification pass failed:', verifyErr.message)
        // fall through to first-pass result
      }
    }

    return firstPass
  } catch (e) {
    console.error('LLM synthesis failed:', e.message)
    return {
      narrative: 'Unclear — LLM call failed',
      thesis_type: 'insufficient_evidence',
      confidence: 'Low',
      catalyst: '',
      lore: '',
      best_source: 'insufficient',
      bull_case: 'N/A',
      bear_case: 'N/A'
    }
  }
}

// -------------------------
// BOT
// -------------------------
function isLikelyEvmAddress(s) {
  return /^0x[a-fA-F0-9]{40}$/.test(s.trim())
}

function isLikelySolanaAddress(s) {
  // Solana addresses are base58, typically 32-44 chars (no 0, O, I, l)
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim())
}

function isLikelyTokenAddress(s) {
  return isLikelyEvmAddress(s) || isLikelySolanaAddress(s)
}

function looksLikeTicker(s) {
  const clean = s.replace(/^\$/, '').trim()
  if (isLikelyTokenAddress(clean)) return false
  return /^[a-zA-Z0-9_.-]{1,20}$/.test(clean)
}

async function findPairByAddress(ca) {
  const res = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${ca}`)
  const pairs = res.data?.pairs || []
  if (pairs.length === 0) return null
  return [...pairs].sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0]
}

async function findPairByTicker(ticker) {
  const q = ticker.replace(/^\$/, '').trim()
  const res = await axios.get('https://api.dexscreener.com/latest/dex/search', { params: { q } })
  const pairs = res.data?.pairs || []
  if (pairs.length === 0) return null
  const target = q.toLowerCase()
  // Prefer exact symbol matches, then sort by liquidity
  const exact = pairs.filter((p) => (p.baseToken?.symbol || '').toLowerCase() === target)
  const pool = exact.length > 0 ? exact : pairs
  return [...pool].sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0]
}

bot.start((ctx) => {
  ctx.reply('Send me a token contract address (EVM or Solana) OR a ticker like $PEPE — I will identify the current narrative or launch thesis.')
})

bot.on('text', async (ctx) => {
  const input = ctx.message.text.trim()

  let lookupType
  if (isLikelyTokenAddress(input)) {
    lookupType = 'address'
  } else if (looksLikeTicker(input)) {
    lookupType = 'ticker'
  } else {
    return ctx.reply('That does not look like a valid token. Send a contract address (EVM 0x... or Solana mint) or a ticker like $PEPE.')
  }

  const cacheKey = `analysis:${lookupType}:${input.toLowerCase()}`
  const cached = cacheGet(cacheKey)
  if (cached) {
    return ctx.reply(cached, { parse_mode: 'HTML', disable_web_page_preview: true })
  }

  try {
    const pair = lookupType === 'address'
      ? await findPairByAddress(input)
      : await findPairByTicker(input)

    if (!pair) {
      return ctx.reply(
        lookupType === 'address'
          ? 'I could not find this token on DEX Screener.'
          : `No match found on DEX Screener for "${input}". Try sending the contract address instead.`
      )
    }

    const name = pair.baseToken?.name || 'Unknown'
    const symbol = pair.baseToken?.symbol || 'Unknown'

    await ctx.reply(`Analyzing ${name} ($${symbol})... give me a moment.`)

    const result = await analyzeToken(pair, name, symbol)

    const ageH = pairAgeHours(pair)
    const chainLabels = {
      ethereum: 'Ethereum', bsc: 'BNB Chain', base: 'Base', arbitrum: 'Arbitrum',
      polygon: 'Polygon', avalanche: 'Avalanche', optimism: 'Optimism',
      fantom: 'Fantom', solana: 'Solana', pulsechain: 'PulseChain', blast: 'Blast'
    }
    const chainLabel = pair.chainId ? (chainLabels[pair.chainId] || pair.chainId) : null
    const liq = pair?.liquidity?.usd
    const vol24 = pair?.volume?.h24
    const mcap = pair?.marketCap || pair?.fdv

    const statsLine = [
      chainLabel ? `⛓ ${escapeHtml(chainLabel)}` : null,
      formatAgeShort(ageH) ? `🕒 ${escapeHtml(formatAgeShort(ageH))}` : null,
      liq != null ? `💧 ${escapeHtml(formatShortNumber(liq))}` : null,
      vol24 != null ? `📊 ${escapeHtml(formatShortNumber(vol24))} 24h` : null
    ].filter(Boolean).join(' · ')

    const tag =
      result.thesis_type === 'launch_thesis' ? '🚀 Launch thesis'
      : '🎯 Narrative'

    const catalystLine = (result.catalyst && result.catalyst.trim())
      ? `\n⚡ <b>Catalyst:</b> ${escapeHtml(result.catalyst.trim())}`
      : ''

    const loreBlock = (result.lore && result.lore.trim())
      ? `\n\n📖 <b>Lore</b>\n${escapeHtml(result.lore.trim())}`
      : ''

    const safetyStr = safetyLine(result._safety)
    const signalsBlock = safetyStr

    const reply =
      `<b>${escapeHtml(name)}</b> <code>$${escapeHtml(symbol)}</code>\n` +
      `<i>${statsLine}</i>\n` +
      `\n` +
      `${tag} · ${confidenceBadge(result.confidence)} · <i>${escapeHtml(prettySource(result.best_source))}</i>\n` +
      `${escapeHtml(result.narrative)}` +
      catalystLine +
      loreBlock +
      `\n\n` +
      (signalsBlock ? `${signalsBlock}\n\n` : '') +
      `📈 <b>Bull:</b> ${escapeHtml(result.bull_case || 'N/A')}\n` +
      `📉 <b>Bear:</b> ${escapeHtml(result.bear_case || 'N/A')}\n` +
      `\n` +
      `<i>⚠ Not financial advice. DYOR.</i>`

    cacheSet(cacheKey, reply)
    await ctx.reply(reply, { parse_mode: 'HTML', disable_web_page_preview: true })
  } catch (err) {
    console.error('FULL ERROR:')
    console.error(err.response?.data || err.message || err)
    await ctx.reply('Error fetching data. Check terminal.')
  }
})

bot.launch().then(() => {
  console.log('Bot running')
})

process.once('SIGINT', () => bot.stop('SIGINT'))
process.once('SIGTERM', () => bot.stop('SIGTERM'))
