'use strict';

/**
 * direct.js — D2 "the director": brief in → thesis + six derived look axes out.
 *
 * The director is a table machine, not an LLM: DERIVATIONS maps
 * (domain, intent keywords, audience, energy, tension) → axis choices over
 * the composable look tokens of engine/src/looks.js. Every token this module
 * can ever emit is asserted against looks.js at module load AND at every
 * directBrief() call — a typo'd token throws (hard gate, same philosophy as
 * applyLook). Deterministic: all randomness flows through mulberry32(seed).
 *
 * Usage:
 *   const { directBrief, suggestJob } = require('./src/direct.js');
 *   const d = directBrief('Compound interest turned $100/month into $1M', { seed: 7 });
 *   // → { thesis, altTheses, look{6 axes}, plan{meanShot,hookBeats,tension,
 *   //     devices,wordsPerSecond}, reasons, confidence, domain, domainScores }
 *   const job = suggestJob('...', { seed: 7, duration: 30 });
 *
 * Zero dependencies (only requires sibling ./looks.js). CommonJS.
 */

const LOOKS = require('./looks');

// Canonical token name sets (the ground truth lives in looks.js).
const PAL = Object.keys(LOOKS.PALETTES);
const TYP = Object.keys(LOOKS.TYPES);
const MOT = Object.keys(LOOKS.MOTIONS);
const TEX = Object.keys(LOOKS.TEXTURES);
const RHY = Object.keys(LOOKS.RHYTHMS);
const SND = Object.keys(LOOKS.SOUNDS);

// Synthable audio hint names — hard-copied from engine/src/sfx.js (SFX_ONE_SHOTS + BGM_LOOPS); the tables are gated on these sets too.
const SFX_OK = new Set(['tick', 'click', 'pop', 'snap', 'blip', 'typewriter', 'hat', 'whoosh', 'whooshlong', 'swoosh', 'riser', 'downer', 'impact', 'boom', 'subdrop', 'kick', 'drumhit', 'punch', 'coin', 'cash', 'ding', 'bell', 'sparkle', 'alarm', 'shutter', 'glitch', 'zap', 'laser', 'heartbeat', 'airhorn', 'bass']);
const BGM_OK = new Set(['dark', 'tense', 'lofi']);

const DEVICE_OK = new Set(['photo', '3d', 'diagram', 'chart', 'type', 'footage', 'texture', 'split', 'collage']);
const HOOK_OK = new Set(['question', 'stat', 'contrarian', 'stakes']);
const ARC_OK = new Set(['rise', 'spiral', 'payoff']);

/* ---------------------------------------------------------------------------
 * Seeded PRNG (mulberry32) + string hash — determinism for every choice.
 * ------------------------------------------------------------------------- */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashStr(s) { let h = 2166136261 >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; }

/* ===========================================================================
 * DERIVATIONS — the creative direction tables: one cluster per domain.
 * Row fields: when ('|'-separated lowercase keywords; '*' = always), pick
 *   (axis token), why (taste rationale → reasons[]), and optional gates:
 *   aud ('genz'|'pro'|'beginner'|'kids'), minE/maxE (energy 0..1).
 * hooks rows carry `style`, tensions rows carry `arc`, shots rows carry
 * `range:[min,max]` seconds, devices rows carry a weighted `mix`.
 * Every array ends with an un-gated '*' row so a brief always resolves.
 * ROW COUNT: 492 rows across 15 clusters (asserted ≥ 200 at load and by
 * engine/test-direct.js gate (a) — recount if you touch the tables).
 * =========================================================================== */
const DERIVATIONS = {

  finance: {
    label: 'finance & money', noun: 'wealth', aspect: '9:16', bgm: 'tense', sfx: ['coin', 'cash', 'riser', 'subdrop'],
    broll: 'dark moody desk, glowing charts, macro on notes and coins',
    kw: 'money|invest|investing|compound|interest|wealth|million|billion|savings|save|retire|retirement|401k|ira|stocks|stock|dividend|portfolio|index fund|etf|budget|debt|credit|loan|mortgage|salary|income|tax|taxes|rich|cash|bank|account|financial|finance|roi|profit|earn|earning|passive|math|month|percent|broker|collapse|currency|recession|flipping|resell|make money|playbook|net worth',
    palettes: [
      { when: 'compound|interest|invest|wealth|million|retire|rich', pick: 'goldwindow', why: 'old-money navy + gold leaf reads as serious wealth' }, { when: 'chart|market|stocks|index|fund|ticker|roi|data|terminal', pick: 'moneymoon', why: 'liquidity cyan + gold is the fintech chart glow' },
      { when: 'debt|crash|warning|loss|lost|broke|mistake|risk|scam|trap', pick: 'bloodsimple', why: 'noir red + amber flags danger-money' }, { when: '*', pick: 'coldsteel', why: 'gunmetal + signal blue keeps numbers trustworthy' }
    ],
    types: [
      { when: 'million|billion|$|percent|%|math|numbers|stats', pick: 'ticker', why: 'caps + data-mono pairs big claims with tickers' }, { when: 'story|never taught|never told|they dont|secret|hidden', pick: 'hormozi', why: 'fat stacked caps punch a contrarian money hook' },
      { when: 'retire|plan|guide|explain|learn|beginner', pick: 'broadcast', why: 'big caps broadcast reads like authority' }, { when: '*', pick: 'editorial', why: 'serif headline reads like a financial magazine' }
    ],
    motions: [{ when: 'hype|secret|insane|never|stop|!', pick: 'punchy' }, { when: 'crash|vs|versus|war|battle|compare', pick: 'kinetic' }, { when: '*', pick: 'smooth' }],
    textures: [{ when: 'story|never taught|history|archive|film', pick: 'cinema' }, { when: 'chart|data|numbers|stats|math|formula', pick: 'clean' }, { when: '*', pick: 'broadcast' }],
    rhythms: [{ when: 'deep dive|essay|documentary|long form', pick: 'documentary' }, { when: 'explain|breakdown|step by step|beginner|guide', pick: 'explainer' }, { when: '*', pick: 'reel' }],
    sounds: [{ when: 'million|cash|coin|profit|gain|win|rich', pick: 'playful' }, { when: 'crash|debt|risk|warning|scam|bubble|lose', pick: 'tense' }, { when: '*', aud: 'beginner', pick: 'minimal' }, { when: '*', pick: 'hype' }],
    hooks: [{ when: '$|%|million|billion|math|numbers|stats|percent', style: 'stat' }, { when: 'never taught|never told|they dont|nobody|secret|hidden', style: 'contrarian' }, { when: 'how|why|what', style: 'question' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'trap|mistake|scam|debt|crash|bubble|lost|lose|broke', arc: 'spiral' }, { when: 'compound|grow|growth|build|snowball|passive|invest early', arc: 'rise' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'reel|shorts|short-form|tiktok|youtube|60', range: [1.8, 2.4] }, { when: '*', range: [2, 2.8] }],
    devices: [{ when: 'math|formula|calculate|compound|interest', mix: 'chart:4 type:3 diagram:2 photo:2' }, { when: '*', mix: 'type:3 chart:3 photo:2 footage:2' }],
  },

  tech: {
    label: 'tech & ai', noun: 'leverage', aspect: '9:16', bgm: 'dark', sfx: ['blip', 'riser', 'glitch', 'zap'],
    broll: 'clean desk, code on screens, cool blue monitor glow',
    kw: 'ai|a.i.|artificial intelligence|llm|gpt|chatgpt|claude|gemini|model|neural|algorithm|code|coding|program|software|app|startup|saas|api|cloud|server|data|automation|robot|robotics|drone|self-driving|nvidia|chip|chips|gpu|cpu|quantum|developer|engineer|engineering|cybersecurity|hacker|future|tech|silicon valley|openai|machine learning|deep learning|prompt|agent|agents|vibe coding|no-code|build an app',
    palettes: [
      { when: 'ai|llm|gpt|neural|model|agent|prompt|future|machine learning', pick: 'ultraviolet', why: 'violet neon + cyan is the house style of the AI moment' },
      { when: 'code|coding|terminal|cli|hacker|cyber|linux|api|developer', pick: 'terminalgreen', why: 'matrix green on black says terminal-native' }, { when: 'robot|drone|hardware|chip|gpu|industrial|self-driving|engineering', pick: 'coldsteel', why: 'gunmetal + signal blue reads industrial precision' },
      { when: '*', pick: 'brutalist', why: 'black + hazard yellow carries loud product claims' }
    ],
    types: [
      { when: 'llm|prompt|terminal|code|data|api|dev', pick: 'monowave', why: 'terminal mono matches the machine aesthetic' }, { when: 'launch|startup|build|ship|demo|keynote', pick: 'broadcast', why: 'big caps announce like a keynote slide' },
      { when: 'explainer|beginner|guide|learn|course|101', pick: 'handcut', why: 'marker annotations feel like a friendly whiteboard' }, { when: '*', aud: 'genz', pick: 'hormozi' }, { when: '*', pick: 'ticker' }
    ],
    motions: [{ when: 'demo|ui|walkthrough|screenshot|terminal', pick: 'typewriter' }, { when: 'insane|hype|launch|breaking|!', pick: 'punchy' }, { when: '*', pick: 'kinetic' }],
    textures: [{ when: 'ai|neural|holo|virtual|future', pick: 'hologram' }, { when: 'archive|retro|90s|history of', pick: 'analog' }, { when: '*', pick: 'clean' }],
    rhythms: [{ when: 'demo|tutorial|walkthrough|step', pick: 'explainer' }, { when: 'essay|deep dive|documentary', pick: 'documentary' }, { when: '*', pick: 'reel' }],
    sounds: [{ when: 'launch|ship|demo|hype', pick: 'hype' }, { when: 'breach|hacker|warning|risk|security', pick: 'tense' }, { when: '*', pick: 'minimal' }],
    hooks: [{ when: 'x faster|times faster|%|parameters|benchmark|speed', style: 'stat' }, { when: 'stop using|overrated|nobody|dead|myth', style: 'contrarian' }, { when: 'how|why|what', style: 'question' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'breakthrough|exponential|scale|superintelligence|grow', arc: 'rise' }, { when: 'risk|doom|takeover|replace jobs|obsolescence|danger', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'reel|shorts|short-form|tiktok', range: [1.8, 2.4] }, { when: '*', range: [2.4, 3.2] }],
    devices: [{ when: 'architecture|how it works|pipeline|stack|diagram', mix: 'diagram:4 type:3 3d:2 chart:2' }, { when: '*', mix: 'type:3 diagram:3 chart:2 photo:2' }],
  },

  crypto: {
    label: 'crypto & web3', noun: 'asymmetry', aspect: '9:16', bgm: 'dark', sfx: ['coin', 'zap', 'riser', 'subdrop'],
    broll: 'dark trading screens, candlestick glow, macro on hardware wallet',
    kw: 'crypto|bitcoin|btc|ethereum|eth|solana|altcoin|altcoins|memecoin|memecoins|token|tokens|defi|nft|nfts|blockchain|wallet|exchange|hodl|whale|pump|dump|bullish|bearish|moon|moonshot|halving|staking|airdrop|web3|on-chain|ledger|sats|satoshis|mining|block',
    palettes: [
      { when: 'bitcoin|btc|halving|sats|store of value', pick: 'sandstorm', why: 'desert amber + clay is the de-facto bitcoin orange' }, { when: 'defi|staking|yield|liquidity|apy|farming', pick: 'moneymoon', why: 'liquidity cyan is defi-native' },
      { when: 'memecoin|pump|degen|ape|casino|moon|100x', pick: 'brutalist', why: 'hazard yellow matches degen energy' }, { when: 'ledger|cold wallet|security|hack|hacker|on-chain', pick: 'terminalgreen', why: 'green-on-black says on-chain command line' },
      { when: '*', pick: 'goldwindow', why: 'dark + gold reads serious store-of-value' }
    ],
    types: [{ when: 'moon|pump|insane|degen|100x', pick: 'hormozi', why: 'fat stacked caps for the degen hook' }, { when: 'price|chart|data|ath|roi|stats', pick: 'ticker', why: 'caps + data-mono is the price-ticker read' }, { when: '*', aud: 'beginner', pick: 'documentary' }, { when: '*', pick: 'monowave' }],
    motions: [{ when: 'pump|100x|moon|insane|hype', pick: 'punchy' }, { when: 'crash|rug|dump|scam|liquidation', pick: 'glitchcut' }, { when: '*', pick: 'kinetic' }],
    textures: [{ when: 'on-chain|terminal|data|ledger', pick: 'hologram' }, { when: 'rug|scam|crime|stolen', pick: 'analog' }, { when: '*', pick: 'clean' }],
    rhythms: [{ when: 'breaking|alert|live|now', pick: 'trailer' }, { when: 'explained|beginner|guide|101', pick: 'explainer' }, { when: '*', pick: 'reel' }],
    sounds: [{ when: 'pump|profit|gain|win|moon', pick: 'playful' }, { when: 'crash|rug|scam|liquidation|bear', pick: 'tense' }, { when: '*', pick: 'hype' }],
    hooks: [{ when: '$|%|gains|ath|100x', style: 'stat' }, { when: 'will it|what if|how much', style: 'question' }, { when: 'rug|scam|avoid|never buy', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'dca|hodl|accumulate|compound|cycle|halving', arc: 'rise' }, { when: 'rug|bubble|crash|trap|greed', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'alert|breaking|now', range: [1.2, 1.8] }, { when: '*', range: [1.8, 2.6] }],
    devices: [{ when: 'portfolio|price|chart|data', mix: 'chart:4 type:3 collage:1' }, { when: '*', mix: 'chart:3 type:3 photo:2' }],
  },

  story: {
    label: 'story & documentary', noun: 'the truth', aspect: '16:9', bgm: 'dark', sfx: ['shutter', 'boom', 'heartbeat', 'bass'],
    broll: 'archival photographs, dust and grain, warm lamp light',
    kw: 'story|stories|documentary|true story|tale|narrative|memoir|biography|crime|murder|heist|mystery|unsolved|cold case|investigation|survivor|survived|escape|betrayal|dynasty|empire|rise and fall|scandal|whistleblower|cover-up|archive|archival|interview|witness|plot twist|based on a true',
    palettes: [
      { when: 'crime|murder|noir|heist|mystery|unsolved', pick: 'bloodsimple', why: 'noir red + amber is the true-crime poster' }, { when: 'archive|archival|vintage|century|old photos', pick: 'goldwindow', why: 'gold on black reads prestige-doc' },
      { when: 'nature|survival|wilderness|ocean|mountain', pick: 'botanical', why: 'deep green for the wilderness chapters' }, { when: '*', pick: 'sandstorm', why: 'desert amber + clay is warm archival dust' }
    ],
    types: [
      { when: 'narrator|essay|letter|diary|memoir', pick: 'documentary', why: 'quiet lower-case lets the story breathe' }, { when: 'scandal|investigation|expose', pick: 'editorial', why: 'serif headline is the long-read masthead' },
      { when: 'war|empire|invasion|battle', pick: 'stencil', why: 'condensed poster suits the war chapter' }, { when: '*', pick: 'documentary' }
    ],
    motions: [{ when: 'archive|archival|photos|still', pick: 'cinematic' }, { when: 'chat|texts|messages|typewriter', pick: 'typewriter' }, { when: '*', pick: 'smooth' }],
    textures: [{ when: 'archive|vintage|8mm|found footage', pick: 'analog' }, { when: 'cinema|prestige|epic', pick: 'cinema' }, { when: '*', pick: 'broadcast' }],
    rhythms: [{ when: 'shorts|reel|short-form', pick: 'reel' }, { when: '*', aud: 'genz', pick: 'trailer' }, { when: '*', pick: 'documentary' }],
    sounds: [{ when: 'crime|mystery|danger|cold case|stalking', pick: 'tense' }, { when: 'triumph|survived|escape|freedom|heist', pick: 'hype' }, { when: '*', pick: 'documentary' }],
    hooks: [{ when: 'who|what really happened|why did', style: 'question' }, { when: 'untold|nobody knows|hidden|buried', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'rise and fall|empire|dynasty|built', arc: 'rise' }, { when: 'murder|betrayal|scandal|cover-up|mystery', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'shorts|reel|short-form', range: [2.2, 3] }, { when: '*', range: [4, 5.5] }],
    devices: [{ when: 'archive|photos|footage', mix: 'photo:4 footage:3 type:2 texture:1' }, { when: 'mystery|crime|evidence', mix: 'photo:3 collage:2 type:2 split:2' }, { when: '*', mix: 'photo:3 type:3 footage:2 texture:1' }],
  },

  product: {
    label: 'product & promo', noun: 'the difference', aspect: '9:16', bgm: 'lofi', sfx: ['pop', 'sparkle', 'ding', 'whoosh'],
    broll: 'clean studio product shot, soft gradient light, slow rotate',
    kw: 'product|launch|launching|app|feature|features|demo|saas|pricing|price|subscription|checkout|conversion|landing page|onboarding|users|customers|reviews|unboxing|gadget|device|gear|drop|restock|sale|discount|promo code|brand|shop|store|buy|order|drops|early access|waitlist',
    palettes: [
      { when: 'luxury|premium|flagship', pick: 'goldwindow', why: 'gold leaf says flagship' }, { when: 'app|saas|software|dashboard|ui', pick: 'morningshow', why: 'bright broadcast blue is the SaaS landing page' },
      { when: 'gadget|gear|hardware|drop|streetwear', pick: 'brutalist', why: 'hazard yellow is the drop-culture poster' }, { when: '*', pick: 'ultraviolet', why: 'violet neon + cyan is the default drop-page glow' }
    ],
    types: [
      { when: 'sale|discount|deal|shop|buy', pick: 'hormozi', why: 'fat stacked caps close the sale' }, { when: 'premium|luxury|craft|flagship', pick: 'editorial', why: 'serif reads like a premium spread' }, { when: 'feature|update|changelog', pick: 'broadcast', why: 'big caps announce the update' },
      { when: '*', pick: 'stencil' }
    ],
    motions: [{ when: 'drop|launch|hype', pick: 'punchy' }, { when: 'unboxing|review|hands-on', pick: 'smooth' }, { when: '*', pick: 'kinetic' }],
    textures: [{ when: 'premium|luxury|unboxing', pick: 'cinema' }, { when: 'app|ui|dashboard', pick: 'clean' }, { when: '*', pick: 'broadcast' }],
    rhythms: [{ when: 'ad|commercial|promo', pick: 'trailer' }, { when: 'demo|tour|walkthrough', pick: 'explainer' }, { when: '*', pick: 'reel' }],
    sounds: [{ when: 'drop|sale|deal|discount', pick: 'playful' }, { when: 'premium|luxury|flagship', pick: 'minimal', why: 'quiet sound is the luxury tell' }, { when: '*', aud: 'genz', pick: 'playful' }, { when: '*', pick: 'hype' }],
    hooks: [{ when: 'price|cost|$|free|% off', style: 'stat' }, { when: 'why|should you|worth it', style: 'question' }, { when: 'sold out|waitlist|hype', style: 'stakes' }, { when: '*', style: 'contrarian' }],
    tensions: [{ when: 'growth|scale|viral|launch', arc: 'rise' }, { when: 'problem|pain|broken|fails', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'reel|shorts|feed', range: [1.8, 2.4] }, { when: '*', range: [2.6, 3.4] }],
    devices: [{ when: 'unboxing|hands-on|review', mix: 'photo:4 footage:3 type:2 split:1' }, { when: 'feature|app|ui', mix: '3d:3 diagram:2 type:3 chart:1' }, { when: '*', mix: 'photo:3 type:3 3d:2 texture:1' }],
  },

  tutorial: {
    label: 'tutorial & how-to', noun: 'the skill', aspect: '16:9', bgm: 'lofi', sfx: ['click', 'pop', 'ding', 'snap'],
    broll: 'top-down hands working, bright desk, tools laid out',
    kw: 'tutorial|how to|how i|step by step|steps|guide|beginners|beginner|learn|teach|lesson|course|masterclass|walkthrough|setup|install|diy|fix|repair|in 5 minutes|made easy|explained|basics|fundamentals|101|set up|server|config',
    palettes: [
      { when: 'craft|diy|paper|handmade|workshop', pick: 'papercut', why: 'warm paper + burnt orange is the workshop wall' }, { when: 'code|terminal|install|dev|setup', pick: 'terminalgreen', why: 'green-on-black for the terminal lesson' },
      { when: '*', pick: 'morningshow', why: 'bright blue is the friendly classroom' }
    ],
    types: [{ when: 'craft|diy|annotation|handmade', pick: 'handcut', why: 'marker annotations are the margin notes' }, { when: 'code|terminal|cli|install', pick: 'monowave' }, { when: '*', pick: 'broadcast' }],
    motions: [{ when: 'steps|step by step|sequence', pick: 'kinetic' }, { when: 'screen|ui|walkthrough', pick: 'typewriter' }, { when: '*', aud: 'beginner', pick: 'smooth' }, { when: '*', pick: 'kinetic' }],
    textures: [{ when: 'craft|paper|workshop', pick: 'print' }, { when: 'screen|ui|software', pick: 'clean' }, { when: '*', pick: 'broadcast' }],
    rhythms: [{ when: 'quick|60 seconds|fast|shorts', pick: 'reel' }, { when: 'course|full|deep|masterclass', pick: 'lecture' }, { when: '*', pick: 'explainer' }],
    sounds: [{ when: 'craft|paper|cut|satisfying', pick: 'playful' }, { when: 'code|terminal', pick: 'minimal' }, { when: '*', pick: 'minimal' }],
    hooks: [{ when: 'how to|how do|how i', style: 'question' }, { when: 'mistake|wrong|avoid|stop', style: 'contrarian' }, { when: 'in 5 minutes|fast|easy|quick', style: 'stat' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'from zero|build up|progress|practice', arc: 'rise' }, { when: 'stuck|error|debug|fails|broken', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'fast|quick|60', range: [2, 2.8] }, { when: '*', range: [3, 4] }],
    devices: [{ when: 'screen|ui|software', mix: 'footage:4 diagram:2 type:2 split:1' }, { when: 'craft|physical|workshop', mix: 'photo:4 footage:2 split:2 type:1' }, { when: '*', mix: 'diagram:3 footage:2 type:3 photo:1' }],
  },

  news: {
    label: 'news & analysis', noun: 'the stakes', aspect: '16:9', bgm: 'tense', sfx: ['tick', 'alarm', 'boom', 'riser'],
    broll: 'newsroom glass, city lights, teleprompter glow',
    kw: 'news|breaking|report|headline|today|this week|update|announcement|press|statement|sources|official|election|poll|policy|law|bill|court|ruling|markets|economy|inflation|fed|layoffs|strike|protest|war|sanctions|crisis|market|rate|rates|bond|bonds|bank',
    palettes: [
      { when: 'breaking|alert|crisis|war', pick: 'bloodsimple', why: 'noir red + amber is the breaking strapline' }, { when: 'markets|economy|fed|inflation|stocks', pick: 'moneymoon', why: 'liquidity cyan is the market desk' },
      { when: 'politics|election|court|policy', pick: 'morningshow', why: 'bright blue is the network studio' }, { when: '*', pick: 'coldsteel', why: 'gunmetal blue is the neutral newsroom glass' }
    ],
    types: [{ when: 'headline|breaking|alert', pick: 'broadcast', why: 'big caps IS the lower-third' }, { when: 'poll|%|numbers|data', pick: 'ticker' }, { when: 'analysis|essay|opinion', pick: 'editorial' }, { when: '*', pick: 'stencil' }],
    motions: [{ when: 'breaking|alert|flash', pick: 'glitchcut' }, { when: '*', minE: 0.75, pick: 'kinetic' }, { when: 'analysis|essay|deep dive', pick: 'smooth' }, { when: '*', pick: 'kinetic' }],
    textures: [{ when: 'war|crisis|field|conflict', pick: 'analog' }, { when: 'studio|anchor|briefing', pick: 'broadcast' }, { when: '*', pick: 'clean' }],
    rhythms: [{ when: 'shorts|reel|short-form', pick: 'trailer' }, { when: 'brief|report|wrap', pick: 'explainer' }, { when: '*', pick: 'documentary' }],
    sounds: [{ when: 'breaking|alert|war|crisis', pick: 'tense' }, { when: 'good news|win|record|celebration', pick: 'playful' }, { when: '*', pick: 'documentary' }],
    hooks: [{ when: 'poll|%|numbers|price', style: 'stat' }, { when: 'what does this mean|why|how will', style: 'question' }, { when: 'media wont|they wont say|hidden|spin', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'escalat|crisis|war', arc: 'spiral' }, { when: 'recovery|rebound|grow|deal', arc: 'rise' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'breaking|alert|now', range: [1.4, 2] }, { when: '*', range: [2.8, 3.6] }],
    devices: [{ when: 'poll|chart|data|%', mix: 'chart:4 type:3 split:1' }, { when: 'war|crisis|field', mix: 'footage:3 photo:2 type:3 texture:1' }, { when: '*', mix: 'type:3 chart:2 photo:2 split:2' }],
  },

  luxury: {
    label: 'luxury & craft', noun: 'craft', aspect: '16:9', bgm: 'lofi', sfx: ['bell', 'shutter', 'sparkle', 'bass'],
    broll: 'macro leather stitching, warm rim light, shallow depth of field',
    kw: 'luxury|luxe|premium|bespoke|craftsmanship|heritage|atelier|couture|watch|watches|timepiece|jewelry|leather|yacht|penthouse|mansion|estate|concierge|first class|private jet|five-star|michelin|sommelier|perfume|fragrance|silk|cashmere|supercar',
    palettes: [
      { when: 'watch|timepiece|leather|heritage|atelier', pick: 'goldwindow', why: 'navy + gold leaf is the maison hallmark' }, { when: 'perfume|fragrance|campaign|editorial', pick: 'risograph', why: 'two-ink riso is the perfume spread' },
      { when: 'yacht|penthouse|jet|estate|real estate', pick: 'coldsteel', why: 'gunmetal + signal blue is the glass penthouse' }, { when: '*', pick: 'bloodsimple', why: 'noir red + amber is the fashion-film grade' }
    ],
    types: [{ when: 'heritage|craft|story|savile', pick: 'editorial', why: 'serif is the heritage masthead' }, { when: 'fashion|campaign|bold|runway', pick: 'stencil', why: 'condensed poster is the campaign type' }, { when: '*', pick: 'documentary', why: 'quiet lower-case lets the object speak' }],
    motions: [{ when: 'campaign|film|teaser', pick: 'cinematic' }, { when: 'craft|atelier|macro|detail', pick: 'smooth' }, { when: '*', pick: 'typewriter' }],
    textures: [{ when: 'film|campaign|cinematic', pick: 'cinema' }, { when: 'old money|analog|vintage', pick: 'analog' }, { when: '*', pick: 'clean' }],
    rhythms: [{ when: 'teaser|drop|campaign', pick: 'trailer' }, { when: 'masterclass|atelier|craft', pick: 'lecture' }, { when: '*', pick: 'documentary' }],
    sounds: [{ when: 'quiet|asmr|minimal|silent', pick: 'minimal' }, { when: 'runway|bold|fashion', pick: 'hype' }, { when: '*', pick: 'documentary' }],
    hooks: [{ when: 'worth it|why|is it', style: 'question' }, { when: 'price|cost|$', style: 'stat' }, { when: 'old money|they wont tell you|quiet', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'craft|mastery|perfection|atelier', arc: 'rise' }, { when: 'fake|counterfeit|scam|decline', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'film|essay|campaign', range: [4.5, 6.5] }, { when: 'reel|shorts|feed', range: [2.6, 3.4] }, { when: '*', range: [3.4, 4.5] }],
    devices: [{ when: 'macro|craft|detail', mix: 'photo:4 texture:2 type:2 3d:1' }, { when: 'estate|yacht|jet|travel', mix: 'footage:3 photo:3 type:2' }, { when: '*', mix: 'photo:4 type:2 texture:2 footage:1' }],
  },

  fitness: {
    label: 'fitness & training', noun: 'strength', aspect: '9:16', bgm: 'dark', sfx: ['kick', 'drumhit', 'heartbeat', 'riser'],
    broll: 'empty gym at dawn, chalk dust in the light, close-up grip',
    kw: 'fitness|workout|gym|lift|lifting|weights|deadlift|squat|bench|cardio|run|running|runs|marathon|calisthenics|abs|shred|bulk|cutting|protein|reps|sets|pr|personal record|trainer|coach|hiit|crossfit|yoga|mobility|stretch|muscle|gains|transformation|stretches|stretching|physical therapy|therapist|back pain|recovery',
    palettes: [
      { when: 'gym|iron|lift|weights|hard', pick: 'brutalist', why: 'black + hazard yellow is the weight-room floor' }, { when: 'transformation|glow|recovery', pick: 'ultraviolet', why: 'violet neon is the grind at 3am' },
      { when: 'yoga|mobility|calm|stretch|recovery', pick: 'botanical', why: 'deep green + chartreuse is the recovery room' }, { when: '*', pick: 'bloodsimple', why: 'noir red + amber is the last-rep heart-rate' }
    ],
    types: [{ when: 'no excuses|insane|shout|grind', pick: 'hormozi', why: 'fat stacked caps carry the drill-sergeant line' }, { when: 'program|plan|guide', pick: 'stencil', why: 'condensed poster is the program card' }, { when: 'yoga|calm|mobility', pick: 'documentary' }, { when: '*', pick: 'broadcast' }],
    motions: [{ when: 'fast|hiit|insane|hype', pick: 'punchy' }, { when: 'form|technique|breakdown', pick: 'kinetic' }, { when: '*', minE: 0.8, pick: 'punchy' }, { when: '*', pick: 'cinematic' }],
    textures: [{ when: 'sweat|grit|raw|underground', pick: 'analog' }, { when: 'clean|studio|technique', pick: 'clean' }, { when: '*', pick: 'cinema' }],
    rhythms: [{ when: 'hiit|follow along|intervals', pick: 'trailer' }, { when: 'technique|form|breakdown', pick: 'explainer' }, { when: '*', pick: 'reel' }],
    sounds: [{ when: 'pr|power|insane|one more', pick: 'hype' }, { when: 'run|marathon|distance', pick: 'tense' }, { when: 'yoga|recovery|calm', pick: 'minimal' }, { when: '*', pick: 'hype' }],
    hooks: [{ when: 'can you|should you|how much', style: 'question' }, { when: 'reps|%|lbs|kg|miles|weeks', style: 'stat' }, { when: 'stop doing|mistake|wrong|never', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'progress|transform|build|streak', arc: 'rise' }, { when: 'plateau|injury|fail|quit|burnout', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'shorts|reel|hiit', range: [1.6, 2.2] }, { when: '*', range: [2.4, 3.2] }],
    devices: [{ when: 'form|technique', mix: 'footage:3 diagram:2 split:2 type:2' }, { when: 'transformation|progress', mix: 'split:3 chart:3 photo:2 type:2' }, { when: '*', mix: 'footage:3 photo:2 type:3 split:1' }],
  },

  food: {
    label: 'food & cooking', noun: 'flavor', aspect: '9:16', bgm: 'lofi', sfx: ['snap', 'pop', 'ding', 'sparkle'],
    broll: 'steam rising over a dark pan, warm side light, macro',
    kw: 'food|recipe|cook|cooking|kitchen|chef|bake|baking|ingredient|ingredients|taste|tasty|delicious|flavor|meal|dinner|lunch|breakfast|brunch|dessert|pasta|pizza|burger|steak|sushi|ramen|coffee|espresso|cocktail|wine|cheese|chocolate|bread|sourdough|spice|spicy|bbq|grill|restaurant|eating',
    palettes: [
      { when: 'michelin|fine dining|plating|tasting', pick: 'goldwindow', why: 'dark plate + gold is the tasting-menu light' }, { when: 'vegan|salad|garden|fresh|green', pick: 'botanical', why: 'deep green is the herb garden' },
      { when: 'tokyo|street food|neon|late night', pick: 'ultraviolet', why: 'violet neon is the late-night ramen sign' }, { when: 'rustic|farm|tuscan|wood-fired', pick: 'sandstorm', why: 'terracotta amber is the Tuscan kitchen' },
      { when: '*', pick: 'papercut', why: 'warm paper + burnt orange is the recipe card' }
    ],
    types: [{ when: 'recipe|steps|ingredients', pick: 'handcut', why: 'marker annotations are the recipe margin' }, { when: 'fine dining|review|critic|michelin', pick: 'editorial' }, { when: '*', pick: 'hormozi', why: 'big stacked caps sell the first bite' }],
    motions: [{ when: 'asmr|slow|macro|pour', pick: 'smooth' }, { when: 'fast|hack|60 seconds', pick: 'punchy' }, { when: 'plating|hero|sizzle', pick: 'cinematic' }, { when: '*', pick: 'smooth' }],
    textures: [{ when: 'asmr|film|moody', pick: 'analog' }, { when: 'recipe|minimal|clean', pick: 'clean' }, { when: '*', pick: 'cinema' }],
    rhythms: [{ when: 'asmr|slow|calm', pick: 'documentary' }, { when: 'recipe|steps', pick: 'explainer' }, { when: '*', pick: 'reel' }],
    sounds: [{ when: 'asmr|sizzle|crunch|quiet', pick: 'minimal', why: 'let the food talk' }, { when: 'feast|family|party|dinner', pick: 'playful' }, { when: '*', pick: 'playful' }],
    hooks: [{ when: 'secret ingredient|why|how do', style: 'question' }, { when: '$|minutes|calories|degrees', style: 'stat' }, { when: 'wrong|mistake|stop|ruin', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'simmer|slow cook|marinate|ferment', arc: 'rise' }, { when: 'fail|ruined|burned|disaster', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'asmr|slow', range: [4, 5.5] }, { when: 'reel|shorts|hack', range: [1.8, 2.4] }, { when: '*', range: [2.6, 3.4] }],
    devices: [{ when: 'recipe|steps|how', mix: 'footage:3 photo:2 type:2 split:2' }, { when: 'plating|michelin|hero', mix: 'photo:4 texture:2 footage:2 type:1' }, { when: '*', mix: 'photo:3 footage:3 type:2 texture:1' }],
  },

  travel: {
    label: 'travel & places', noun: 'the trip', aspect: '9:16', bgm: 'lofi', sfx: ['whoosh', 'sparkle', 'ding', 'blip'],
    broll: 'golden-hour rooftop, drone pulling back over the skyline',
    kw: 'travel|trip|journey|destination|itinerary|flight|airport|hotel|hostel|resort|beach|island|mountain|hike|backpack|city guide|road trip|van life|camp|camping|sunset|sunrise|passport|budget travel|hidden gem|japan|tokyo|paris|italy|bali',
    palettes: [
      { when: 'island|beach|tropical|bali|ocean', pick: 'moneymoon', why: 'liquidity cyan is the tropics at noon' }, { when: 'japan|tokyo|neon|night city', pick: 'ultraviolet', why: 'violet neon is the Shinjuku night walk' },
      { when: 'desert|dunes|safari|egypt|morocco', pick: 'sandstorm', why: 'desert amber + clay is the dune line' }, { when: 'iceland|norway|alps|snow|fjord', pick: 'coldsteel', why: 'gunmetal blue is overcast fjord light' },
      { when: '*', pick: 'botanical', why: 'deep green + chartreuse is the trail at golden hour' }
    ],
    types: [
      { when: 'vlog|diary|personal', pick: 'handcut', why: 'marker notes are the journal margin' }, { when: 'guide|itinerary|tips', pick: 'stencil', why: 'condensed poster is the destination card' }, { when: 'cinematic|film|poetic', pick: 'documentary' },
      { when: '*', pick: 'editorial', why: 'serif is the travel-magazine masthead' }
    ],
    motions: [{ when: 'drone|sweep|landscape', pick: 'cinematic' }, { when: 'vlog|walk|street', pick: 'smooth' }, { when: 'itinerary|tips|fast', pick: 'kinetic' }, { when: '*', pick: 'punchy' }],
    textures: [{ when: 'film|poetic|memory', pick: 'analog' }, { when: 'drone|landscape|epic', pick: 'cinema' }, { when: '*', pick: 'clean' }],
    rhythms: [{ when: 'vlog|reel|shorts|montage', pick: 'reel' }, { when: 'documentary|essay|film', pick: 'documentary' }, { when: '*', pick: 'explainer' }],
    sounds: [{ when: 'asmr|quiet|ambient', pick: 'minimal' }, { when: 'nightlife|party|city pop', pick: 'hype' }, { when: '*', pick: 'documentary', why: 'archival pulse is the travel-film bed' }],
    hooks: [{ when: 'worth it|should you|how much does', style: 'question' }, { when: '$|hours|days|miles|km', style: 'stat' }, { when: 'overrated|skip|tourist trap', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'detour|lost|missed flight|scam', arc: 'spiral' }, { when: 'journey|road trip|golden hour', arc: 'rise' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'reel|shorts|montage', range: [1.8, 2.4] }, { when: 'film|essay|documentary', range: [4, 5.5] }, { when: '*', range: [2.6, 3.4] }],
    devices: [{ when: 'drone|landscape|sweep', mix: 'footage:4 photo:3 type:2 texture:1' }, { when: 'itinerary|guide|tips', mix: 'chart:2 type:3 photo:2 split:2 collage:1' }, { when: '*', mix: 'photo:4 footage:2 type:2 collage:1' }],
  },

  science: {
    label: 'science & discovery', noun: 'the truth', aspect: '16:9', bgm: 'dark', sfx: ['blip', 'zap', 'riser', 'bass'],
    broll: 'slow macro of lab glass, cold blue key light',
    kw: 'science|scientist|study|studies|research|experiment|physics|quantum|chemistry|biology|dna|gene|cells|brain|neurons|space|nasa|mars|universe|cosmos|black hole|galaxy|telescope|evolution|theory|hypothesis|evidence|lab|laboratory',
    palettes: [
      { when: 'space|nasa|cosmos|galaxy|mars|black hole', pick: 'coldsteel', why: 'gunmetal + signal blue is mission-control dark' }, { when: 'quantum|physics|particle|future', pick: 'ultraviolet', why: 'violet neon is the speculative-physics poster' },
      { when: 'dna|cells|brain|ocean|nature', pick: 'botanical', why: 'deep green is the biology lab' }, { when: '*', pick: 'terminalgreen', why: 'green-on-black is the lab readout' }
    ],
    types: [{ when: 'study|data|evidence|numbers', pick: 'monowave' }, { when: 'essay|narrator|nat geo', pick: 'documentary' }, { when: 'breakthrough|big idea|wow', pick: 'broadcast' }, { when: '*', pick: 'editorial' }],
    motions: [{ when: 'experiment|demo|lab', pick: 'kinetic' }, { when: 'space|scale|zoom|cosmic', pick: 'cinematic' }, { when: 'study|paper|explains', pick: 'typewriter' }, { when: '*', pick: 'smooth' }],
    textures: [{ when: 'space|cosmos|film', pick: 'cinema' }, { when: 'retro|archive|vintage', pick: 'analog' }, { when: 'diagram|chart|mechanism', pick: 'clean' }, { when: '*', pick: 'broadcast' }],
    rhythms: [{ when: 'shorts|reel|short-form', pick: 'reel' }, { when: 'deep dive|lecture|seminar', pick: 'lecture' }, { when: '*', pick: 'explainer' }],
    sounds: [{ when: 'space|cosmos|epic', pick: 'documentary' }, { when: 'anomaly|alert|mutation|danger', pick: 'tense' }, { when: '*', pick: 'minimal' }],
    hooks: [{ when: 'why|how does|what if', style: 'question' }, { when: '%|times|light-years|billion|million', style: 'stat' }, { when: 'myth|debunk|they were wrong', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'breakthrough|discover|evidence builds', arc: 'rise' }, { when: 'anomaly|mystery|unsolved|paradox', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'shorts|reel|short-form', range: [2, 2.6] }, { when: 'lecture|deep dive', range: [4, 5.5] }, { when: '*', range: [2.8, 3.6] }],
    devices: [{ when: 'mechanism|how it works|diagram', mix: 'diagram:4 chart:2 type:3 3d:2' }, { when: 'scale|space|cosmic', mix: '3d:3 footage:2 type:2 photo:2' }, { when: '*', mix: 'diagram:3 chart:3 type:2 photo:1' }],
  },

  history: {
    label: 'history & empires', noun: 'the pattern', aspect: '16:9', bgm: 'dark', sfx: ['shutter', 'boom', 'bass', 'bell'],
    broll: 'sepia maps and manuscripts, candle warm, dust in the air',
    kw: 'history|historical|ancient|empire|century|medieval|rome|roman|egypt|pharaoh|king|queen|dynasty|war|battle|ww2|wwii|napoleon|revolution|civilization|archaeology|artifact|ruins|manuscript|middle ages|renaissance|plague|viking|samurai|conquest|legacy|collapse|legion|legions',
    palettes: [
      { when: 'war|battle|conflict|ww2|fall', pick: 'bloodsimple', why: 'noir red + amber is the war-film ember' }, { when: 'egypt|pharaoh|gold|tomb', pick: 'goldwindow', why: 'gold on black is the tomb light' },
      { when: 'rome|marble|renaissance|classical', pick: 'papercut', why: 'burnt-orange fresco on warm paper is the villa wall' }, { when: 'viking|north|winter|medieval', pick: 'coldsteel', why: 'gunmetal blue is the northern winter' },
      { when: '*', pick: 'sandstorm', why: 'desert amber + clay is the dust of ages' }
    ],
    types: [{ when: 'narrator|essay|epic', pick: 'editorial', why: 'serif headline is the history-book authority' }, { when: 'documentary|archive', pick: 'documentary' }, { when: 'war|battle|poster', pick: 'stencil' }, { when: '*', aud: 'kids', pick: 'handcut' }, { when: '*', pick: 'broadcast' }],
    motions: [{ when: 'archive|photos|still', pick: 'cinematic' }, { when: 'timeline|dates|sequence', pick: 'kinetic' }, { when: 'manuscript|letter|quote', pick: 'typewriter' }, { when: '*', pick: 'smooth' }],
    textures: [{ when: 'archive|vintage|8mm|old', pick: 'analog' }, { when: 'cinema|epic|film', pick: 'cinema' }, { when: 'manuscript|paper|map', pick: 'print' }, { when: '*', pick: 'analog' }],
    rhythms: [{ when: 'shorts|reel|short-form', pick: 'reel' }, { when: 'documentary|epic|essay', pick: 'documentary' }, { when: '*', pick: 'explainer' }],
    sounds: [{ when: 'war|battle|conflict', pick: 'tense' }, { when: '*', pick: 'documentary' }],
    hooks: [{ when: 'what really|why did|who was', style: 'question' }, { when: 'years|century|bc|ad', style: 'stat' }, { when: 'myth|they lied|not what you think', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'rise|grows|dynasty|conquest|built', arc: 'rise' }, { when: 'fall|collapse|plague|ruin|betrayal', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'shorts|reel|short-form', range: [2.2, 2.8] }, { when: 'documentary|essay|epic', range: [4.5, 6] }, { when: '*', range: [3.4, 4.4] }],
    devices: [{ when: 'timeline|dates|sequence', mix: 'chart:3 diagram:2 type:3 photo:2' }, { when: 'archive|photos|relics', mix: 'photo:4 footage:2 collage:2 type:1' }, { when: '*', mix: 'photo:3 type:3 diagram:2 collage:1' }],
  },

  motivation: {
    label: 'motivation & mindset', noun: 'momentum', aspect: '9:16', bgm: 'dark', sfx: ['impact', 'riser', 'heartbeat', 'drumhit'],
    broll: 'empty gym at dawn, single light, breath in the cold',
    kw: 'motivation|motivational|discipline|mindset|success|habits|habit|grind|hustle|ambition|goals|goal|focus|consistency|resilience|mental toughness|never give up|one percent|best self|5am|morning routine|monk mode|stoic|stoicism|advice|life lesson|hard work|lucky',
    palettes: [
      { when: 'fight|struggle|hard|war within', pick: 'bloodsimple', why: 'noir red + amber is the 5am fight' }, { when: 'monk|stoic|calm|zen|breathe', pick: 'botanical', why: 'deep green is the quiet discipline' },
      { when: 'hype|beast|unleash|insane', pick: 'brutalist', why: 'hazard yellow is the hype poster' }, { when: '*', pick: 'ultraviolet', why: 'violet neon is the grind at 3am' }
    ],
    types: [{ when: 'quotes|words|speech|hard work', pick: 'hormozi', why: 'fat stacked caps carry the viral line' }, { when: 'essay|reflection|journal', pick: 'documentary' }, { when: 'rules|laws|commandments', pick: 'stencil', why: 'condensed poster is the ten commandments' }, { when: '*', pick: 'broadcast' }],
    motions: [{ when: 'punch|insane|hype', pick: 'punchy' }, { when: 'calm|stoic|breathe', pick: 'smooth' }, { when: '*', minE: 0.8, pick: 'punchy' }, { when: '*', pick: 'kinetic' }],
    textures: [{ when: 'raw|struggle|grit', pick: 'analog' }, { when: 'clean|modern|minimal', pick: 'clean' }, { when: '*', pick: 'cinema' }],
    rhythms: [{ when: 'montage|rapid|escalat', pick: 'trailer' }, { when: 'essay|journal|reflect', pick: 'documentary' }, { when: '*', pick: 'reel' }],
    sounds: [{ when: 'hype|beast|unleash', pick: 'hype' }, { when: 'pressure|deadline|tense', pick: 'tense' }, { when: 'calm|breathe|asmr', pick: 'minimal' }, { when: '*', pick: 'hype' }],
    hooks: [{ when: 'why do|how do|what if', style: 'question' }, { when: 'days|percent|%|hours|5am', style: 'stat' }, { when: 'stop|never do|avoid|wrong', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'build|streak|compound|grow', arc: 'rise' }, { when: 'rock bottom|burnout|quit|fail', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: 'shorts|reel', range: [1.6, 2.2] }, { when: 'speech|essay', range: [2.6, 3.4] }, { when: '*', range: [2, 2.8] }],
    devices: [{ when: 'speech|words|quote', mix: 'type:4 photo:3 texture:2 collage:1' }, { when: 'transformation|before and after', mix: 'split:3 photo:3 type:2 chart:1' }, { when: '*', mix: 'type:3 photo:3 split:2 texture:1' }],
  },

  general: {
    label: 'general purpose', noun: 'the idea', aspect: '9:16', bgm: 'lofi', sfx: ['click', 'pop', 'ding', 'whoosh'],
    broll: 'bright neutral studio backdrop, subject centered, soft light',
    kw: 'video|topic|content|post|clip|idea|vlog|overview|summary|presentation|slides|deck|explainer',
    palettes: [{ when: 'bright|fun|colorful|kids', pick: 'morningshow', why: 'bright blue is the friendly default' }, { when: 'dark|moody|serious', pick: 'goldwindow', why: 'dark + gold is the premium explainer' }, { when: '*', pick: 'coldsteel', why: 'gunmetal blue keeps any topic neutral' }],
    types: [{ when: 'caps|bold|loud', pick: 'hormozi' }, { when: 'essay|serif|magazine', pick: 'editorial' }, { when: '*', pick: 'broadcast' }],
    motions: [{ when: 'fast|energetic|urgent', pick: 'punchy' }, { when: 'calm|slow|gentle', pick: 'smooth' }, { when: '*', pick: 'kinetic' }],
    textures: [{ when: 'grain|film|vintage', pick: 'analog' }, { when: 'clean|modern|flat', pick: 'clean' }, { when: '*', pick: 'cinema' }],
    rhythms: [{ when: 'shorts|reel|tiktok', pick: 'reel' }, { when: 'long|essay|deep', pick: 'documentary' }, { when: '*', pick: 'explainer' }],
    sounds: [{ when: 'hype|energetic', pick: 'hype' }, { when: 'calm|quiet', pick: 'minimal' }, { when: '*', pick: 'documentary' }],
    hooks: [{ when: 'why|how|what', style: 'question' }, { when: 'number|%|$', style: 'stat' }, { when: 'myth|wrong|truth', style: 'contrarian' }, { when: '*', style: 'stakes' }],
    tensions: [{ when: 'grow|build|progress', arc: 'rise' }, { when: 'trap|wrong|downside', arc: 'spiral' }, { when: '*', arc: 'payoff' }],
    shots: [{ when: '*', range: [2.4, 3.2] }],
    devices: [{ when: '*', mix: 'type:3 photo:2 chart:2 diagram:1' }],
  },
};

/* ---------------------------------------------------------------------------
 * Goal / audience intents — explicit overrides layered over the tables.
 * ------------------------------------------------------------------------- */
const GOAL_HINTS = {
  teach:     { look: { rhythm: 'explainer' }, note: 'goal teach — explainer cadence for step reveals' },
  sell:      { look: { rhythm: 'reel' }, note: 'goal sell — reel cadence with a payoff CTA' },
  entertain: { look: { rhythm: 'trailer' }, note: 'goal entertain — trailer escalation holds retention' },
  inform:    { look: { rhythm: 'documentary' }, note: 'goal inform — documentary chapters carry the facts' },
  inspire:   { look: { rhythm: 'reel' }, note: 'goal inspire — reel beats keep the montage moving' }
};
const GOAL_SYNS = [
  ['teach', ['teach', 'tutorial', 'educat', 'explain', 'how-to', 'how to', 'lesson', 'course', 'onboard']],
  ['sell', ['sell', 'promo', 'launch', 'convert', 'marketing', 'advert', 'campaign', 'cta']],
  ['entertain', ['entertain', 'fun', 'viral', 'meme', 'comedy']],
  ['inform', ['inform', 'news', 'report', 'update', 'analyz', 'brief', 'aware']],
  ['inspire', ['inspire', 'motivat', 'encourage', 'uplift', 'empower']]
];
const AUD_HINTS = {
  genz:     { look: { type: 'hormozi', motion: 'punchy' }, note: 'audience gen z — fat caps, hard pops' },
  pro:      { look: { type: 'broadcast', texture: 'broadcast', sound: 'minimal' }, note: 'audience professional — broadcast authority, quiet sound' },
  beginner: { look: { motion: 'smooth', rhythm: 'explainer' }, note: 'audience beginner — gentle motion, step cadence' },
  kids:     { look: { type: 'handcut', sound: 'playful' }, note: 'audience kids — marker type, playful bleeps' }
};
const AUD_SYNS = [
  ['genz', ['gen z', 'genz', 'zoomer', 'teen', 'youth', 'young', 'student']],
  ['pro', ['pro', 'professional', 'exec', 'expert', 'b2b', 'corporate', 'advanced', 'investor']],
  ['beginner', ['beginner', 'newbie', 'novice', 'first-time', 'starter', 'new to']],
  ['kids', ['kid', 'child', 'family', 'school', 'grade']]
];
const CTA_BY_GOAL = { teach: 'Save this for later.', sell: 'Link in bio.', entertain: 'Watch to the end.', inform: 'Follow for the full breakdown.', inspire: 'Start today.' };
const ARC_NAME = { rise: 'escalating climb', spiral: 'tightening loop', payoff: 'delayed reveal' };
const TAILS = {
  rise:   { long: '— and it only accelerates.', short: '— momentum does the rest.' },
  spiral: { long: '— and most people walk straight in.', short: '— the spiral is the story.' },
  payoff: { long: '— and the payoff is the point.', short: '— that is the whole secret.' }
};

/* ---------------------------------------------------------------------------
 * Small utilities.
 * ------------------------------------------------------------------------- */
const r1 = (n) => Math.round(n * 10) / 10;

const KWRE = new Map();
function kwMatch(kw, t) {
  if (/^[\w]/.test(kw) && /[\w]$/.test(kw)) {
    let re = KWRE.get(kw);
    if (!re) { re = new RegExp('\\b' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b'); KWRE.set(kw, re); }
    return re.test(t);
  }
  return t.includes(kw); // '$', '%', 'a.i.' … — substring keywords
}
function hitsOf(when, t) {
  const out = [];
  for (const kw of String(when).split('|')) if (kw && kwMatch(kw, t)) out.push(kw);
  return out;
}
function rowMatch(row, ctx) {
  if (row.aud != null && row.aud !== ctx.aud) return null;
  if (row.minE != null && ctx.energy < row.minE) return null;
  if (row.maxE != null && ctx.energy > row.maxE) return null;
  if (row.when === '*') return [];
  const hits = hitsOf(row.when, ctx.t);
  return hits.length ? hits : null;
}
function pickRow(rows, ctx) {
  for (const row of rows) { const hits = rowMatch(row, ctx); if (hits) return { row, hits }; }
  return null; // unreachable while validateDerivations enforces trailing '*' rows
}
function matchRows(rows, ctx) {
  const out = [];
  for (const row of rows) { const hits = rowMatch(row, ctx); if (hits) out.push({ row, hits }); }
  return out;
}
function choose(matches, rng) {
  const seen = new Set(); const pool = [];
  for (const m of matches) if (!seen.has(m.row.pick)) { seen.add(m.row.pick); pool.push(m); }
  return pool.length ? pool[Math.floor(rng() * pool.length)] : null;
}
function parseMix(mix) {
  return String(mix).trim().split(/\s+/).map((p) => {
    const [device, w] = p.split(':');
    return { device, weight: Math.max(1, Math.round(Number(w) || 1)) };
  }).sort((a, b) => b.weight - a.weight || (a.device < b.device ? -1 : 1));
}
function slugify(s) {
  const slug = String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return /^[a-z0-9]/.test(slug) ? slug : 'direct-' + (slug || 'video');
}

/* ---------------------------------------------------------------------------
 * Normalization: brief → text/goal/audience/seed.
 * ------------------------------------------------------------------------- */
function normBrief(brief, opts) {
  opts = opts || {};
  const o = typeof brief === 'string' ? { text: brief } : (brief && typeof brief === 'object' && !Array.isArray(brief) ? brief : null);
  if (!o || typeof o.text !== 'string') throw new Error('directBrief: brief must be a string or { text, audience, goal, seed }');
  const text = o.text.trim();
  if (text.replace(/\s+/g, ' ').length < 8) throw new Error('directBrief: brief too short — give the director at least 8 characters to read');
  const rawGoal = String(opts.goal != null ? opts.goal : (o.goal != null ? o.goal : '')).trim();
  const rawAud = String(opts.audience != null ? opts.audience : (o.audience != null ? o.audience : '')).trim();
  const seedIn = opts.seed != null ? opts.seed : (o.seed != null ? o.seed : hashStr(text + '|' + rawGoal + '|' + rawAud));
  const seed = Math.abs(Math.floor(Number(seedIn)));
  if (!Number.isFinite(seed)) throw new Error('directBrief: seed must be a number');
  return { text, rawGoal, rawAud, seed: seed % 4294967296 };
}
function normGoal(raw) {
  const s = raw.toLowerCase();
  if (!s) return { id: null, known: true };
  for (const [id, syns] of GOAL_SYNS) if (syns.some((k) => s.includes(k))) return { id, known: true };
  return { id: null, known: false };
}
function normAud(raw) {
  const s = raw.toLowerCase();
  if (!s) return { id: 'general', known: true };
  for (const [id, syns] of AUD_SYNS) if (syns.some((k) => s.includes(k))) return { id, known: true };
  return { id: 'general', known: false };
}

/* ---------------------------------------------------------------------------
 * Scoring: keyword hit density per domain.
 * ------------------------------------------------------------------------- */
function scoreDomains(t) {
  const scores = {}; let total = 0;
  for (const [k, dom] of Object.entries(DERIVATIONS)) { const n = hitsOf(dom.kw, t).length; scores[k] = n; total += n; }
  let domain = 'general'; let best = 0; // zero-hit briefs fall back to `general`, never to a random first domain
  for (const [k] of Object.entries(DERIVATIONS)) if (scores[k] > best) { best = scores[k]; domain = k; }
  const topScores = Object.entries(scores).sort((a, b) => b[1] - a[1]).slice(0, 3);
  return { scores, domain, total, top: best, topScores };
}

const ENERGY_UP = 'now|fast|insane|crazy|secret|hurry|warning|stop|never|ultimate|best|worst|shock|explode|viral|boom|hype|urgent|instant|unbelievable|nobody|hidden';
const ENERGY_DOWN = 'calm|slow|gentle|quiet|deep|meditation|mindful|cozy|relax|chill|asmr|ambient|study|soothing';
function energyOf(t, raw) {
  const up = hitsOf(ENERGY_UP, t).length;
  const down = hitsOf(ENERGY_DOWN, t).length;
  const exclam = (raw.match(/!/g) || []).length;
  const caps = (raw.match(/\b[A-Z]{3,}\b/g) || []).length;
  const e = 0.45 + 0.07 * up - 0.07 * down + 0.04 * exclam + 0.03 * caps;
  return Math.round(Math.min(0.95, Math.max(0.1, e)) * 100) / 100;
}

/* ---------------------------------------------------------------------------
 * HARD GATE — every look token must exist in looks.js.
 * ------------------------------------------------------------------------- */
function assertLook(look) {
  const axes = { palette: PAL, type: TYP, motion: MOT, texture: TEX, rhythm: RHY, sound: SND };
  const missing = Object.keys(axes).filter((k) => !look[k]);
  if (missing.length) throw new Error('direct: incomplete look — missing ' + missing.join(', '));
  const bad = Object.keys(axes).filter((k) => !axes[k].includes(look[k]));
  if (bad.length) {
    throw new Error('direct: derived look token(s) not in looks.js — ' +
      bad.map((k) => k + '=' + look[k]).join(', ') + ' (valid per axis: ' +
      Object.keys(axes).map((k) => k + ': ' + axes[k].join('/')).join(' · ') + ')');
  }
}

/* ---------------------------------------------------------------------------
 * Thesis engine — strongest noun-verb pair + tension-arc template.
 * ------------------------------------------------------------------------- */
const VERBS = new Set(['turn', 'make', 'grow', 'build', 'break', 'beat', 'teach', 'prove', 'reveal', 'cost', 'save', 'earn', 'win', 'lose', 'crash', 'change', 'start', 'stop', 'quit', 'learn', 'master', 'avoid', 'become', 'take', 'get', 'give', 'show', 'find', 'fix', 'need', 'want', 'help', 'keep', 'use', 'try', 'mean', 'work', 'look', 'feel', 'buy', 'sell', 'pay', 'double', 'triple', 'stack', 'compound', 'replace', 'drop', 'signal', 'fund', 'flip', 'stretch', 'collapse', 'age']);
const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'or', 'but', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'its', 'this', 'that', 'these', 'those', 'in', 'on', 'for', 'with', 'at', 'by', 'from', 'you', 'your', 'my', 'we', 'our', 'they', 'their', 'he', 'she', 'his', 'her', 'i', 'as', 'about', 'over', 'under', 'not', 'no', 'so', 'if', 'then', 'than', 'when', 'while', 'because', 'which', 'who', 'how', 'why', 'what', 'do', 'does', 'did', 'can', 'could', 'will', 'would', 'should', 'must', 'have', 'has', 'had', 'actually', 'really', 'only', 'just', 'even', 'still', 'also', 'always', 'never', 'totally', 'literally']);
// adverbs that may sit between subject/verb and verb/object — skipped, not hard stops
const SOFT = new Set(['actually', 'really', 'only', 'just', 'even', 'still', 'also', 'always', 'never', 'totally', 'literally']);
const BRIDGES = new Set(['into', 'to', 'vs', 'versus']);

function verbStem(word) {
  const s = String(word).toLowerCase().replace(/[^a-z]/g, '');
  if (!s) return null;
  const cands = [s];
  if (s.endsWith('ies')) cands.push(s.slice(0, -3) + 'y');
  if (s.endsWith('es')) cands.push(s.slice(0, -2));
  if (s.endsWith('s')) cands.push(s.slice(0, -1));
  if (s.endsWith('ing')) { cands.push(s.slice(0, -3), s.slice(0, -4)); }
  if (s.endsWith('ed')) { cands.push(s.slice(0, -2), s.slice(0, -3), s.slice(0, -1)); }
  for (const c of cands) if (VERBS.has(c)) return c;
  return null;
}
function present(stem) {
  if (/(s|x|z|ch|sh)$/.test(stem)) return stem + 'es';
  if (/[^aeiou]y$/.test(stem)) return stem.slice(0, -1) + 'ies';
  return stem + 's';
}
const stripP = (w) => w.replace(/[,.;:!?]+$/, '');
const isDash = (w) => /^[—–-]+$/.test(w);
function extractClaim(rawText, dom, t) {
  const toks = rawText.replace(/["“”()]/g, ' ').split(/\s+/).filter(Boolean);
  let vi = -1; let stem = null;
  // prefer a verb with a subject before it (scan from 1), fall back to an
  // imperative at index 0 — also keeps subject nouns that double as verbs
  // ("Compound") from stealing the slot.
  for (const start of [1, 0]) {
    for (let i = start; i < toks.length; i++) { const s = verbStem(toks[i]); if (s) { vi = i; stem = s; break; } }
    if (vi >= 0) break;
  }
  let sub = vi === 0 ? 'You' : ''; // imperative read: "You turn …"
  let obj = '';
  if (vi >= 0) {
    if (vi > 0) { // subject: up to 2 content words walking back from the verb
      const words = [];
      for (let i = vi - 1; i >= 0 && words.length < 2; i--) {
        const w = toks[i];
        if (isDash(w)) break;
        const lw = w.toLowerCase().replace(/[^a-z0-9$]/g, '');
        if (SOFT.has(lw)) continue;
        if (!lw || STOP.has(lw)) break;
        words.unshift(stripP(w));
      }
      sub = words.join(' ') || sub;
    }
    // object: up to 3 content words after the verb, one bridge ("into $1M") allowed
    const owords = []; let bridged = false;
    for (let i = vi + 1; i < toks.length && owords.filter((w) => !BRIDGES.has(w.toLowerCase())).length < 3; i++) {
      const w = toks[i]; const lw = stripP(w).toLowerCase();
      if (isDash(w)) break;
      if (BRIDGES.has(lw)) { if (!bridged) { owords.push(lw); bridged = true; } continue; }
      if (SOFT.has(lw)) continue;
      if (!lw || STOP.has(lw) || verbStem(w)) break;
      owords.push(stripP(w));
    }
    obj = owords.join(' ');
  }
  if (!sub) { // no verb — strongest noun (bigram) by domain-keyword + length score
    const scored = toks.map((w) => {
      const lw = w.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (!lw || STOP.has(lw) || isDash(w)) return -1;
      let s = Math.min(2, lw.length / 5);
      if (t.includes(lw) && dom && dom.kw.split('|').some((k) => k === lw)) s += 2;
      return s;
    });
    let bi = 0;
    for (let i = 1; i < toks.length; i++) if (scored[i] > scored[bi]) bi = i;
    if (scored[bi] > 0) {
      sub = stripP(toks[bi]);
      const nx = toks[bi + 1];
      const lnx = nx ? stripP(nx).toLowerCase() : '';
      if (nx && lnx && !STOP.has(lnx) && !BRIDGES.has(lnx) && !isDash(nx)) sub += ' ' + stripP(nx);
    }
    // fallback noun ≠ the verb's subject: if it contains the verb stem
    // ("Flipping playbook flips playbook"), drop the duplicated verb + object
    if (stem && sub.toLowerCase().includes(stem)) { stem = null; obj = ''; }
  }
  // present-tense agreement: "Compound interest turns…" but "GPT-5 agents replace…"
  const lastSub = (sub || '').split(' ').pop() || '';
  let verb = null;
  if (stem) verb = vi === 0 || /s$/i.test(lastSub) ? stem : present(stem);
  return { sub, verb, stem, obj };
}
function bigNumberIn(text) {
  let best = 0;
  const re = /\$?\s?\d[\d,.]*(?:\s?[kmb])?%?/gi;
  const m = String(text).match(re) || [];
  for (const raw of m) {
    let s = raw.toLowerCase().replace(/[\s,%]/g, '').replace(/\.$/, '');
    let mult = 1;
    if (/[kmb]$/.test(s)) { mult = { k: 1e3, m: 1e6, b: 1e9 }[s.slice(-1)]; s = s.slice(0, -1); }
    const n = parseFloat(s.replace(/[^0-9.]/g, ''));
    if (Number.isFinite(n)) { const v = n * mult; if (v > best) best = v; }
  }
  return best || 100;
}
function wordCount(s) { return String(s).split(/\s+/).filter((w) => /[\w$]/.test(w)).length; }
function firstFit(cands, max) {
  for (const s of cands) if (s && wordCount(s) <= max) return String(s).replace(/\s+/g, ' ').trim();
  return String(cands[cands.length - 1]).trim();
}
const smartCap = (s) => (/^[$0-9]/.test(s) ? s : s.charAt(0).toUpperCase() + s.slice(1));
function endStop(s, mark) { return /[.?!]$/.test(s) ? s : s + mark; }
function buildTheses(claim, arc, hookStyle, dom) {
  const lowSub = (!claim.sub || /^you$/i.test(claim.sub) ? (dom ? dom.noun : 'this') : claim.sub).toLowerCase();
  const base = [claim.sub ? claim.sub.charAt(0).toUpperCase() + claim.sub.slice(1) : '', claim.verb || '', claim.obj || '']
    .filter(Boolean).join(' ');
  const stem = claim.stem || 'matter';
  const thesis = endStop(smartCap(firstFit([
    base && base + ' ' + TAILS[arc].long,
    base && base + ' ' + TAILS[arc].short,
    base && base,
    lowSub + ' changes everything.'
  ], 12)), '.');
  const altArc = arc === 'rise' ? 'payoff' : 'rise';
  const alt1 = endStop(smartCap(firstFit([
    base && base + ' ' + TAILS[altArc].long,
    base && base + ' ' + TAILS[altArc].short,
    base && base,
    lowSub + ' changes everything.'
  ], 12)), '.');
  let alt2;
  if (hookStyle === 'question') {
    alt2 = endStop(smartCap(firstFit([
      'What if ' + lowSub + ' could ' + stem + (claim.obj ? ' ' + claim.obj : '') + '?',
      'What if the obvious answer is the wrong one?'
    ], 12)), '?');
  } else if (hookStyle === 'stat') {
    alt2 = endStop(smartCap(firstFit([
      (claim.obj || String(claim.num || '')) + ' — that is what ' + lowSub + ' really does.',
      'The numbers behind ' + lowSub + ' say it all.'
    ], 12)), '.');
  } else if (hookStyle === 'contrarian') {
    alt2 = endStop(smartCap(firstFit([
      'Most people get ' + lowSub + ' wrong — here is the fix.',
      lowSub + ' is not what you think.'
    ], 12)), '.');
  } else {
    alt2 = endStop(smartCap(firstFit([
      'Ignore ' + lowSub + ' and ' + (claim.obj || 'the upside') + ' never happens.',
      'The cost of ignoring ' + lowSub + ' is the story.'
    ], 12)), '.');
  }
  const alt3 = endStop(smartCap(firstFit([
    'The truth about ' + lowSub + ' nobody explains.',
    'Here is the ' + (dom ? dom.noun : 'point') + ' playbook nobody hands you.'
  ], 12)), '.');
  return { thesis, alts: [alt1, alt2, alt3] };
}

/* ---------------------------------------------------------------------------
 * directBrief — brief → { thesis, altTheses, look, plan, reasons, ... }.
 * ------------------------------------------------------------------------- */
function directBrief(brief, opts) {
  opts = opts || {};
  const { text, rawGoal, rawAud, seed } = normBrief(brief, opts);
  const rng = mulberry32(seed >>> 0);
  const t = text.toLowerCase().replace(/['’]/g, '').replace(/\s+/g, ' ').trim();
  const { scores, domain, total, top, topScores } = scoreDomains(t);
  const dom = DERIVATIONS[domain];
  const energy = energyOf(t, text);
  const goal = normGoal(rawGoal);
  const aud = normAud(rawAud);
  const ctx = { t, aud: aud.id, energy };
  const reasons = [];
  reasons.push('domain=' + domain + ' — keyword density ' + topScores.map(([k, v]) => k + ':' + v).join(', ') + (total === 0 ? ' (no hits — general fallback)' : ''));

  const pal = choose(matchRows(dom.palettes, ctx), rng);
  const typ = choose(matchRows(dom.types, ctx), rng);
  const mot = pickRow(dom.motions, ctx);
  const tex = pickRow(dom.textures, ctx);
  const rhy = pickRow(dom.rhythms, ctx);
  const snd = pickRow(dom.sounds, ctx);
  const hook = pickRow(dom.hooks, ctx);
  const ten = pickRow(dom.tensions, ctx);
  const shot = pickRow(dom.shots, ctx);
  const dev = pickRow(dom.devices, ctx);
  if (!pal || !typ || !mot || !tex || !rhy || !snd || !hook || !ten || !shot || !dev) {
    throw new Error('direct: derivation hole in "' + domain + '" — every array needs a trailing "*" row');
  }
  const look = { palette: pal.row.pick, type: typ.row.pick, motion: mot.row.pick, texture: tex.row.pick, rhythm: rhy.row.pick, sound: snd.row.pick };

  const axisReason = (axis, m) =>
    axis + '=' + m.row.pick + ' because ' + (m.hits.length
      ? 'brief hit {' + m.hits.slice(0, 4).join(', ') + '} in ' + domain
      : domain + ' house default') + (m.row.why ? ' — ' + m.row.why : '');
  reasons.push(axisReason('palette', pal), axisReason('type', typ), axisReason('motion', mot),
    axisReason('texture', tex), axisReason('rhythm', rhy), axisReason('sound', snd));

  if (rawGoal && !goal.known) reasons.push('goal "' + rawGoal + '" not recognized — kept the brief natural direction');
  if (goal.id) { for (const [axis, val] of Object.entries(GOAL_HINTS[goal.id].look)) look[axis] = val; reasons.push(GOAL_HINTS[goal.id].note + ' (rhythm=' + look.rhythm + ')'); }
  if (rawAud && !aud.known) reasons.push('audience "' + rawAud + '" not recognized — read it as general');
  if (rawAud && AUD_HINTS[aud.id]) {
    for (const [axis, val] of Object.entries(AUD_HINTS[aud.id].look)) look[axis] = val;
    reasons.push(AUD_HINTS[aud.id].note);
  }
  assertLook(look); // HARD GATE — throws on any token not in looks.js

  const meanShot = r1(shot.row.range[0] + rng() * (shot.row.range[1] - shot.row.range[0]));
  const hookBeats = ((LOOKS.RHYTHMS[look.rhythm] || { hook: [0] }).hook || [0]).map(Number);
  const devices = parseMix(dev.row.mix);
  const wpsBase = { reel: 2.9, trailer: 3.0, explainer: 2.6, documentary: 2.3, lecture: 2.1 }[look.rhythm] || 2.6;
  const wordsPerSecond = r1(Math.min(3.2, Math.max(2.0, wpsBase + (energy - 0.5) * 0.4)));

  reasons.push('hook=' + hook.row.style + ' because ' + (hook.hits.length ? 'brief hit {' + hook.hits.slice(0, 4).join(', ') + '}' : 'no hook keyword — stakes is the safe open'));
  reasons.push('tension=' + ten.row.arc + ' because ' + (ten.hits.length ? 'brief hit {' + ten.hits.slice(0, 4).join(', ') + '}' : domain + ' default') + ' — ' + ARC_NAME[ten.row.arc]);
  reasons.push('meanShot=' + meanShot + 's from ' + domain + ' pacing window ' + shot.row.range[0] + '-' + shot.row.range[1] + 's');
  reasons.push('devices=' + devices.map((x) => x.device + '(' + x.weight + ')').join(' ') + ' because ' + (dev.hits.length ? 'brief hit {' + dev.hits.slice(0, 4).join(', ') + '}' : domain + ' default mix'));
  reasons.push('wordsPerSecond=' + wordsPerSecond + ' — ' + look.rhythm + ' cadence at energy ' + energy);
  reasons.push('energy=' + energy + ' (0 calm — 1 urgent)');

  const claim = extractClaim(text, dom, t);
  claim.num = bigNumberIn(text);
  const { thesis, alts } = buildTheses(claim, ten.row.arc, hook.row.style, dom);
  reasons.push('thesis from strongest pair "' + [claim.sub, claim.stem || '', claim.obj].filter(Boolean).join(' ') + '" + ' + ten.row.arc + ' template');

  const conf = 0.2 + 0.5 * (top / Math.max(total, 1)) + 0.15 * Math.min(1, top / 5) + (goal.id ? 0.05 : 0) + (rawAud && aud.known ? 0.04 : 0);
  return {
    thesis,
    altTheses: alts,
    look,
    plan: { meanShot, hookBeats, tension: ten.row.arc, hookStyle: hook.row.style, devices, wordsPerSecond },
    reasons,
    confidence: Math.round(Math.min(0.95, Math.max(0.15, conf)) * 100) / 100,
    domain,
    domainScores: scores,
    seed,
    goal: goal.id,
    audience: aud.id
  };
}

/* ---------------------------------------------------------------------------
 * suggestJob — directBrief + a minimal, engine-plausible RenderKit skeleton.
 * ------------------------------------------------------------------------- */
function brollQuery(rawText, dom) {
  const stop = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'into', 'for', 'with', 'never', 'they', 'you', 'your', 'this', 'that', 'from', 'turned']);
  const words = rawText.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
    .filter((w) => w.length > 3 && !stop.has(w) && !/^\d+$/.test(w));
  return (words.slice(0, 2).join(' ') + ' ' + dom.broll).trim();
}
function enterOf(motion) {
  const m = LOOKS.MOTIONS[motion] || LOOKS.MOTIONS.punchy;
  return { type: m.enter, dur: m.enterDur };
}
function starterTracks(d, dom, rawText, D) {
  const num = bigNumberIn(rawText);
  const query = brollQuery(rawText, dom);
  const hookText = (d.thesis.split(/ [—–] /)[0] || d.thesis).trim();
  const tr = [];
  tr.push({ type: 'text', text: hookText, start: 0, end: r1(Math.min(2.6, Math.max(1.4, D * 0.1))), z: 40, enter: enterOf(d.look.motion), note: 'hook card (' + d.plan.hookStyle + ') — ' + dom.label });
  for (const { device } of d.plan.devices) {
    if (device === 'photo') tr.push({ type: 'image', search: { query }, start: 0, end: D, z: -30, kenburns: true, note: 'device=photo — proof b-roll under everything' });
    else if (device === 'footage') tr.push({ type: 'image', search: { query }, start: r1(D * 0.1), end: D, z: -30, kenburns: true, note: 'device=footage — swap this image for a real clip' });
    else if (device === 'texture') tr.push({ type: 'image', search: { query: dom.broll + ', blurred backdrop' }, start: 0, end: D, z: -50, kenburns: true, opacity: 0.5, note: 'device=texture — ambient bed' });
    else if (device === 'split') tr.push({ type: 'image', search: { query }, start: r1(D * 0.12), end: r1(Math.min(D * 0.6, D * 0.12 + 6)), z: -20, kenburns: true, note: 'device=split — versus layout, label both halves' });
    else if (device === 'collage') tr.push({ type: 'image', search: { query }, start: r1(D * 0.2), end: r1(Math.min(D * 0.6, D * 0.2 + 6)), z: -25, kenburns: true, note: 'device=collage — 3-4 cutouts on a grid' });
    else if (device === 'chart') tr.push({ type: 'counter', from: 0, to: num, format: 'smart', start: r1(D * 0.18), end: r1(Math.min(D * 0.72, D * 0.18 + 5.5)), z: 20, note: 'device=chart — the number is the hero' });
    else if (device === 'diagram') tr.push({ type: 'shape', start: r1(D * 0.28), end: r1(Math.min(D * 0.78, D * 0.28 + 5)), z: 15, note: 'device=diagram — 2-3 shapes + arrows, animate the mechanism' });
    else if (device === '3d') tr.push({ type: 'graphic', start: r1(D * 0.3), end: r1(Math.min(D * 0.8, D * 0.3 + 5)), z: 0, note: 'device=3d — three.js or css 3d beat' });
    else if (device === 'type') tr.push({ type: 'text', text: d.altTheses[0], start: r1(D * 0.42), end: r1(Math.min(D * 0.42 + 2.4, D - 2.4)), z: 40, enter: enterOf(d.look.motion), note: 'device=type — mid-roll thesis card' });
  }
  tr.push({ type: 'text', text: CTA_BY_GOAL[d.goal] || 'Follow for more.', start: r1(Math.max(0, D - 2.2)), end: D, z: 50, enter: { type: 'bounceUp', dur: 0.35 }, note: 'cta — ' + (d.goal || 'default') });
  return tr.filter((x) => Number(x.end) > Number(x.start));
}

function suggestJob(brief, opts) {
  opts = opts || {};
  const d = directBrief(brief, opts);
  const dom = DERIVATIONS[d.domain];
  const rawText = (typeof brief === 'string' ? brief : brief.text).trim();
  const D = Math.max(6, r1(Number(opts.duration) || 30));
  const id = (opts.id && String(opts.id).trim()) || slugify(rawText);
  const soundTok = LOOKS.SOUNDS[d.look.sound] || { bgm: null, sfx: [], duck: false };
  const pal = LOOKS.PALETTES[d.look.palette];
  const aspect = opts.aspect || dom.aspect || '9:16';
  const bgmSrc = soundTok.bgm ? soundTok.bgm : 'bgm:' + (dom.bgm || 'lofi');
  const beats = d.plan.hookBeats.length ? d.plan.hookBeats : [0];

  const sfx = []; const seen = new Set();
  const push = (src, at, vol) => {
    if (at < 0 || at > D - 0.05) return;
    const key = src + '@' + r1(at);
    if (seen.has(key)) return;
    seen.add(key);
    sfx.push({ src, at: r1(at), volume: vol });
  };
  (soundTok.sfx || []).forEach((s, i) => push(s, beats[Math.min(i, beats.length - 1)] + (i >= beats.length ? 1.4 * (i - beats.length + 1) : 0), 0.6));
  const spread = [0.25, 0.45, 0.65, 0.85];
  (dom.sfx || []).forEach((name, i) => push('sfx:' + name, D * spread[i % spread.length] + (i >= spread.length ? 0.8 : 0), 0.5));
  for (const s of sfx) if (!SFX_OK.has(s.src.replace(/^sfx:/, ''))) throw new Error('suggestJob: sfx hint "' + s.src + '" is not synthable (see engine/src/sfx.js)');
  if (!BGM_OK.has(bgmSrc.replace(/^bgm:/, ''))) throw new Error('suggestJob: bgm hint "' + bgmSrc + '" is not synthable (see engine/src/sfx.js)');

  return {
    id,
    duration: D,
    seed: d.seed,
    notes: 'Directed by engine/src/direct.js — ' + d.thesis,
    output: { aspect, resolution: '1080p', fps: 30, format: 'mp4' },
    vars: { accent: pal.accent, accent2: pal.accent2, ink: pal.ink, bg: pal.bg },
    captionsStyle: { style: 'hormozi-pop', position: aspect === '9:16' ? 'center' : 'bottom', color: pal.ink, emphColor: pal.accent, stroke: '#000', strokeWidth: 0.35 },
    look: { palette: d.look.palette, type: d.look.type, motion: d.look.motion, texture: d.look.texture, rhythm: d.look.rhythm, sound: d.look.sound },
    audio: {
      bgm: [{ src: bgmSrc, start: 0, volume: 0.22, loop: true }],
      sfx,
      autoSfx: true,
      duck: { enabled: soundTok.duck === true }
    },
    timeline: { tracks: starterTracks(d, dom, rawText, D) },
    direct: { domain: d.domain, confidence: d.confidence, hookStyle: d.plan.hookStyle, tension: d.plan.tension, meanShot: d.plan.meanShot, wordsPerSecond: d.plan.wordsPerSecond }
  };
}

/* ---------------------------------------------------------------------------
 * Table self-audit — runs at module load; throws on ANY violation.
 * ------------------------------------------------------------------------- */
function derivationRowCount() {
  let n = 0;
  for (const dom of Object.values(DERIVATIONS)) {
    for (const key of ['palettes', 'types', 'motions', 'textures', 'rhythms', 'sounds', 'hooks', 'tensions', 'shots', 'devices']) n += (dom[key] || []).length;
  }
  return n;
}
function validateDerivations() {
  const TOKEN_TABLES = [
    ['palettes', 'pick', PAL, 3], ['types', 'pick', TYP, 3], ['motions', 'pick', MOT, 1],
    ['textures', 'pick', TEX, 1], ['rhythms', 'pick', RHY, 1], ['sounds', 'pick', SND, 1],
    ['hooks', 'style', [...HOOK_OK], 1], ['tensions', 'arc', [...ARC_OK], 1]
  ];
  for (const [name, dom] of Object.entries(DERIVATIONS)) {
    for (const [key, field, valid, min] of TOKEN_TABLES) {
      const rows = dom[key];
      if (!Array.isArray(rows) || rows.length < min) throw new Error('direct: ' + name + '.' + key + ' needs >= ' + min + ' rows');
      rows.forEach((r, i) => {
        if (!r || typeof r.when !== 'string') throw new Error('direct: ' + name + '.' + key + '[' + i + '] needs a lowercase `when` string');
        if (!valid.includes(r[field])) throw new Error('direct: ' + name + '.' + key + '[' + i + '] ' + field + ' "' + r[field] + '" is not a looks.js token');
      });
      const last = rows[rows.length - 1];
      if (last.when !== '*' || last.aud != null || last.minE != null || last.maxE != null) {
        throw new Error('direct: ' + name + '.' + key + ' must end with an un-gated `when: "*"` row');
      }
    }
    dom.shots.forEach((r, i) => {
      if (!r || typeof r.when !== 'string' || !Array.isArray(r.range) || r.range.length !== 2 ||
        !Number.isFinite(r.range[0]) || !Number.isFinite(r.range[1]) || r.range[0] < 0.8 || r.range[1] > 8 || r.range[0] >= r.range[1]) {
        throw new Error('direct: ' + name + '.shots[' + i + '] needs when + range:[min,max] seconds');
      }
    });
    dom.devices.forEach((r, i) => {
      if (!r || typeof r.when !== 'string' || typeof r.mix !== 'string') throw new Error('direct: ' + name + '.devices[' + i + '] needs when + mix');
      for (const part of r.mix.split(/\s+/)) {
        const [device, w] = part.split(':');
        if (!DEVICE_OK.has(device) || !(Number(w) >= 1)) throw new Error('direct: ' + name + '.devices[' + i + '] bad mix part "' + part + '"');
      }
    });
    for (const s of dom.sfx || []) if (!SFX_OK.has(s)) throw new Error('direct: ' + name + '.sfx hint "' + s + '" is not synthable');
    if (dom.bgm && !BGM_OK.has(dom.bgm)) throw new Error('direct: ' + name + '.bgm "' + dom.bgm + '" is not synthable');
  }
  const n = derivationRowCount();
  if (n < 200) throw new Error('direct: derivation tables hold ' + n + ' rows — the spec requires >= 200');
  return n;
}
const ROW_COUNT = validateDerivations(); // hard gate at load

module.exports = { DERIVATIONS, directBrief, suggestJob, mulberry32, derivationRowCount, validateDerivations, ROW_COUNT };
