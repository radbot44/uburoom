/* Reusable display-word generator matching Ububall 4-dialect (Omo/Aka/Ele/Ixi) uburithm. Words are not unique identifiers or secrets. */
const V = 'AEIOU';
const C = 'BCDFGHJKLMNPQRSTVWXYZ';
const BEFORE_X = 'HLNRSWYXZ';
const MASK = 0xffffffffffffffffn;
const DIALECT_SALT = 0x517cc1b727220a95n;
const DIALECT_NAMES = Object.freeze(['Omo', 'Aka', 'Ele', 'Ixi']);

const DIALECT_SPECS = [
  {
    name: 'Omo',
    v: { A: 3, E: 1, I: 0, O: 7, U: 7 },
    yVowel: 0,
    c: { B: 6, M: 6, P: 5, L: 5, W: 4, N: 4, H: 3, F: 2, D: 1, R: 1 },
    vvBoost: new Set(['oo', 'ou', 'uu', 'oa', 'uo', 'ao', 'au']),
    ccBoost: new Set([
      'bb',
      'mm',
      'pp',
      'll',
      'nn',
      'ff',
      'mb',
      'mp',
      'lm',
      'mn',
      'bl',
      'pl',
      'fl',
      'lp',
      'lb',
      'nd',
      'ld',
      'rm',
    ]),
    ccBanFirst: new Set(['h', 'w']),
    ccBanSecond: new Set(['h', 'w']),
    qNeedsU: false,
  },
  {
    name: 'Aka',
    v: { A: 7, E: 1, I: 1, O: 5, U: 4 },
    yVowel: 0,
    c: { K: 6, G: 6, R: 6, D: 5, T: 5, Z: 4, B: 3, V: 3, N: 3, M: 2, S: 2, C: 1 },
    vvBoost: new Set(['aa', 'au', 'oa', 'oo', 'ou', 'ua', 'ao']),
    ccBoost: new Set([
      'kr',
      'gr',
      'dr',
      'tr',
      'br',
      'rk',
      'rg',
      'rd',
      'rt',
      'kt',
      'gd',
      'dk',
      'nk',
      'ng',
      'nd',
      'sk',
      'st',
      'zd',
      'zv',
      'kk',
      'rr',
      'gg',
      'tt',
    ]),
    ccBanFirst: new Set(['v', 'z']),
    ccBanSecond: new Set(['c']),
    qNeedsU: false,
  },
  {
    name: 'Ele',
    v: { A: 4, E: 7, I: 7, O: 1, U: 0 },
    yVowel: 4,
    c: { L: 6, S: 6, N: 5, R: 5, V: 4, F: 4, M: 3, C: 2, H: 2, T: 2, Y: 2 },
    vvBoost: new Set(['ei', 'ia', 'ie', 'ae', 'ea', 'ai', 'ee']),
    ccBoost: new Set([
      'll',
      'ss',
      'nn',
      'rr',
      'sl',
      'ls',
      'ln',
      'lv',
      'rl',
      'rn',
      'ns',
      'sr',
      'fl',
      'fr',
      'sh',
      'th',
      'ch',
      'sm',
      'sn',
      'lm',
      'vr',
      'st',
      'nt',
    ]),
    ccBanFirst: new Set(['h', 'y', 'v']),
    ccBanSecond: new Set(['y', 'h']),
    qNeedsU: false,
  },
  {
    name: 'Ixi',
    v: { A: 1, E: 5, I: 8, O: 3, U: 1 },
    yVowel: 4,
    c: { Z: 6, K: 6, T: 5, P: 5, X: 5, J: 4, C: 4, V: 3, S: 3, Q: 2, N: 1, R: 1 },
    vvBoost: new Set(['io', 'oi', 'ei', 'ie', 'ii', 'ui']),
    ccBoost: new Set([
      'tz',
      'ck',
      'kt',
      'pt',
      'ks',
      'kz',
      'xp',
      'xt',
      'zt',
      'zc',
      'sp',
      'sk',
      'st',
      'px',
      'zz',
      'kk',
      'tt',
      'pp',
      'nz',
      'nk',
      'nt',
    ]),
    ccBanFirst: new Set(['q', 'j', 'v']),
    ccBanSecond: new Set(['q', 'j']),
    qNeedsU: true,
  },
];

function splitmix64(x) {
  let z = (x + 0x9e3779b97f4a7c15n) & MASK;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return (z ^ (z >> 31n)) & MASK;
}

class NameRandom {
  constructor(state) {
    state = (state + 0x9e3779b97f4a7c15n) & MASK;
    this.state = state;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
    z ^= z >> 31n;
    const low = Number(z & 0xffffffffn);
    this.flags = low & 0xff;
    this.value = low >>> 8;
    this.range = 0x1000000;
    this.low = Number(z >> 32n);
    this.haveLow = true;
  }
  next32() {
    if (this.haveLow) {
      this.haveLow = false;
      return this.low;
    }
    let state = (this.state + 0x9e3779b97f4a7c15n) & MASK;
    this.state = state;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
    z ^= z >> 31n;
    this.low = Number(z & 0xffffffffn);
    this.haveLow = true;
    return Number(z >> 32n);
  }
  int(n) {
    for (;;) {
      if (this.range < n) {
        this.value = this.value * 4294967296 + this.next32();
        this.range *= 4294967296;
      }
      const limit = this.range - (this.range % n);
      if (this.value < limit) {
        const result = this.value % n;
        this.value = (this.value - result) / n;
        this.range = limit / n;
        return result;
      }
      this.value -= limit;
      this.range -= limit;
    }
  }
}

function buildDialectTables(spec) {
  const cW = ch => spec.c[ch] || 0;
  const vW = ch => spec.v[ch] || 0;

  const C_POOL = [...C].flatMap(ch => Array(cW(ch)).fill(ch));
  const C1_POOL = C_POOL.filter(ch => ch !== 'Y');
  const V5_LO = [...V].flatMap(v => Array(vW(v)).fill(v.toLowerCase()));
  const VY_UP = [...V].flatMap(v => Array(vW(v) * 2).fill(v)).concat(Array(spec.yVowel).fill('Y'));
  const VY_LO = VY_UP.map(v => v.toLowerCase());

  const C0_UP = C_POOL;
  const C0_LO = C_POOL.map(c => c.toLowerCase());
  const C1_LO = C1_POOL.map(c => c.toLowerCase());
  const C0_END_LO = spec.qNeedsU ? C0_LO.filter(c => c !== 'q') : C0_LO;
  const C1_END_LO = spec.qNeedsU ? C1_LO.filter(c => c !== 'q') : C1_LO;

  const VV_LO = [...V].flatMap(a =>
    [...V].flatMap(b => {
      const wa = vW(a),
        wb = vW(b);
      if (!wa || !wb) return [];
      const pair = (a + b).toLowerCase();
      const mult = spec.vvBoost.has(pair) ? 3 : 0.25;
      const w = Math.max(0, Math.round(wa * wb * mult * 0.25));
      return Array(w).fill(pair);
    }),
  );

  const makeCC = starters =>
    [...starters].flatMap(a =>
      [...C].flatMap(b => {
        const wa = cW(a),
          wb = cW(b);
        if (!wa || !wb) return [];
        if (b === 'X' && !BEFORE_X.includes(a)) return [];
        const al = a.toLowerCase(),
          bl = b.toLowerCase();
        const pair = al + bl;
        const boosted = spec.ccBoost.has(pair);
        if (!boosted && (spec.ccBanFirst.has(al) || spec.ccBanSecond.has(bl))) return [];
        const mult = boosted ? 4 : 0.25;
        const w = Math.max(0, Math.round(wa * wb * mult * 0.25));
        return Array(w).fill(pair);
      }),
    );
  const CC0_LO = makeCC(C);
  const CC1_LO = makeCC(C.replace(/[HWY]/g, ''));

  const makeCV = src =>
    src.flatMap(c =>
      VY_LO.flatMap(v => {
        if (spec.qNeedsU && c.toLowerCase() === 'q') {
          return v === 'u' ? [c + v, c + v, c + v, c + v] : v === 'i' || v === 'e' ? [c + v] : [];
        }
        return [c + v];
      }),
    );
  const makeVC = src => src.flatMap(v => C0_LO.flatMap(c => (spec.qNeedsU && c === 'q' ? [] : [v + c])));

  const CAP_CV = makeCV(C0_UP);
  const LOW_CV = makeCV(C0_LO);
  const CAP_VC = makeVC(VY_UP);
  const LOW_VC = makeVC(VY_LO);
  const WORD_2 = CAP_CV.concat(CAP_VC);

  return {
    C0_UP,
    C0_LO,
    C0_END_LO,
    C1_LO,
    C1_END_LO,
    V5_LO,
    VY_UP,
    VY_LO,
    VV_LO,
    CC0_LO,
    CC1_LO,
    CAP_CV,
    LOW_CV,
    CAP_VC,
    LOW_VC,
    WORD_2,
  };
}

const DIALECT_TABLES = DIALECT_SPECS.map(buildDialectTables);
const DEFAULT_WEIGHTS = [1, 1, 1, 1];

function dialectWeights(state) {
  const z = splitmix64((state & MASK) ^ DIALECT_SALT);
  const q0 = (z >> 48n) & 0xffffn;
  const q1 = (z >> 32n) & 0xffffn;
  const q2 = (z >> 16n) & 0xffffn;
  const q3 = z & 0xffffn;
  const w0 = Number((q0 * q0 * q0 * q0) >> 50n);
  const w1 = Number((q1 * q1 * q1 * q1) >> 50n);
  const w2 = Number((q2 * q2 * q2 * q2) >> 50n);
  const w3 = Number((q3 * q3 * q3 * q3) >> 50n);
  return w0 + w1 + w2 + w3 === 0 ? DEFAULT_WEIGHTS.slice() : [w0, w1, w2, w3];
}

function dialectMix(state) {
  const [w0, w1, w2, w3] = dialectWeights(state);
  const total = w0 + w1 + w2 + w3;
  return { omo: w0 / total, aka: w1 / total, ele: w2 / total, ixi: w3 / total };
}

function resolveWeights(dialectOrWeights) {
  if (Array.isArray(dialectOrWeights) && dialectOrWeights.length === 4) return dialectOrWeights;
  if (typeof dialectOrWeights === 'number' && dialectOrWeights >= 0 && dialectOrWeights < 4) {
    const w = [0, 0, 0, 0];
    w[dialectOrWeights] = 1;
    return w;
  }
  if (typeof dialectOrWeights === 'string') {
    const idx = DIALECT_NAMES.findIndex(n => n.toLowerCase() === dialectOrWeights.toLowerCase());
    if (idx !== -1) {
      const w = [0, 0, 0, 0];
      w[idx] = 1;
      return w;
    }
  }
  return DEFAULT_WEIGHTS;
}

function pickDialect(random, weights) {
  const total = weights[0] + weights[1] + weights[2] + weights[3];
  let r = random.int(total);
  if (r < weights[0]) return 0;
  r -= weights[0];
  if (r < weights[1]) return 1;
  r -= weights[1];
  return r < weights[2] ? 2 : 3;
}

function drawChunk(random, weights, field) {
  const arr = DIALECT_TABLES[pickDialect(random, weights)][field];
  return arr[random.int(arr.length)];
}

function word6(random, weights = DEFAULT_WEIGHTS) {
  const w = resolveWeights(weights);
  switch (random.int(8)) {
    case 0:
      return drawChunk(random, w, 'CAP_CV') + drawChunk(random, w, 'LOW_CV') + drawChunk(random, w, 'LOW_CV');
    case 1:
      return (
        drawChunk(random, w, 'CAP_CV') +
        drawChunk(random, w, 'C0_LO') +
        drawChunk(random, w, 'VV_LO') +
        drawChunk(random, w, 'C1_END_LO')
      );
    case 2:
      return (
        drawChunk(random, w, 'C0_UP') +
        drawChunk(random, w, 'VV_LO') +
        drawChunk(random, w, 'CC1_LO') +
        drawChunk(random, w, 'VY_LO')
      );
    case 3:
      return (
        drawChunk(random, w, 'C0_UP') +
        drawChunk(random, w, 'VV_LO') +
        drawChunk(random, w, 'C1_LO') +
        drawChunk(random, w, 'VY_LO') +
        drawChunk(random, w, 'C0_END_LO')
      );
    case 4:
      return (
        drawChunk(random, w, 'VY_UP') +
        drawChunk(random, w, 'CC0_LO') +
        drawChunk(random, w, 'V5_LO') +
        drawChunk(random, w, 'C0_LO') +
        drawChunk(random, w, 'VY_LO')
      );
    case 5:
      return (
        drawChunk(random, w, 'VY_UP') +
        drawChunk(random, w, 'CC0_LO') +
        drawChunk(random, w, 'VV_LO') +
        drawChunk(random, w, 'C1_END_LO')
      );
    case 6:
      return (
        drawChunk(random, w, 'CAP_VC') +
        drawChunk(random, w, 'V5_LO') +
        drawChunk(random, w, 'CC0_LO') +
        drawChunk(random, w, 'VY_LO')
      );
    default:
      return drawChunk(random, w, 'CAP_VC') + drawChunk(random, w, 'LOW_VC') + drawChunk(random, w, 'LOW_VC');
  }
}

function word(length, random, weights = DEFAULT_WEIGHTS) {
  const w = resolveWeights(weights);
  if (length === 6) return word6(random, w);
  if (length === 2) return drawChunk(random, w, 'WORD_2');
  if (length === 3) {
    return random.int(2) === 0
      ? drawChunk(random, w, 'CAP_CV') + drawChunk(random, w, 'C0_END_LO')
      : drawChunk(random, w, 'CAP_VC') + drawChunk(random, w, 'VY_LO');
  }
  switch (random.int(4)) {
    case 0:
      return drawChunk(random, w, 'CAP_CV') + drawChunk(random, w, 'LOW_CV');
    case 1:
      return drawChunk(random, w, 'VY_UP') + drawChunk(random, w, 'CC0_LO') + drawChunk(random, w, 'VY_LO');
    case 2:
      return drawChunk(random, w, 'C0_UP') + drawChunk(random, w, 'VV_LO') + drawChunk(random, w, 'C1_END_LO');
    default:
      return drawChunk(random, w, 'CAP_VC') + drawChunk(random, w, 'LOW_VC');
  }
}

function ubunym(state, dialect) {
  const weights = dialect !== undefined ? resolveWeights(dialect) : dialectWeights(state);
  const random = new NameRandom(state);
  const nomen = word6(random, weights);
  const length = [2, 3, 4, 6][random.flags & 3];
  const extra = word(length, random, weights);
  const before = (random.flags & 4) === 0;
  const opposite = length < 6 ? word(6 - length, random, weights) : '';
  const showPraenomen = (random.flags & 8) === 0;
  const showCognomen = (random.flags & 16) === 0;
  const praenomen = showPraenomen ? (before ? extra : opposite) : '';
  const cognomen = showCognomen ? (before ? opposite : extra) : '';
  const frontRoll = (random.flags & 224) === 0;
  const cognomenBeforeNomen = Boolean(cognomen) && frontRoll;
  const ordered = cognomenBeforeNomen ? [praenomen, cognomen, nomen] : [praenomen, nomen, cognomen];
  return { praenomen, nomen, cognomen, cognomenBeforeNomen, fullName: ordered.filter(Boolean).join(' ') };
}

function seedToBigInt(seed) {
  if (typeof seed === 'bigint') return seed & MASK;
  if (typeof seed !== 'string' && !Number.isSafeInteger(seed)) {
    throw new TypeError('Seed must be a string, safe integer, or BigInt');
  }
  const value = (typeof seed === 'string' ? 's:' : 'n:') + seed;
  let state = 0xcbf29ce484222325n;
  for (let i = 0; i < value.length; i++) {
    state = ((state ^ BigInt(value.charCodeAt(i))) * 0x100000001b3n) & MASK;
  }
  return state;
}

function randomState() {
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const buf = new BigUint64Array(1);
    crypto.getRandomValues(buf);
    return buf[0];
  }
  return (BigInt(Math.floor(Math.random() * 0xffffffff)) << 32n) | BigInt(Math.floor(Math.random() * 0xffffffff));
}

function generateWord(length = 6, seed, dialect) {
  if (![2, 3, 4, 6].includes(length)) length = 6;
  const state = seed !== undefined ? seedToBigInt(seed) : randomState();
  const weights = dialect !== undefined ? resolveWeights(dialect) : dialectWeights(state);
  return word(length, new NameRandom(state), weights);
}

function generateName(...lengths) {
  let seed;
  let dialect;
  if (lengths.length > 0) {
    const last = lengths[lengths.length - 1];
    if (typeof last === 'string') {
      seed = last;
      lengths.pop();
    } else if (typeof last === 'object' && last !== null && ('seed' in last || 'dialect' in last)) {
      seed = last.seed;
      dialect = last.dialect;
      lengths.pop();
    }
  }
  if (!lengths.length) return generateWord(6, seed, dialect);
  const state = seed !== undefined ? seedToBigInt(seed) : randomState();
  const weights = dialect !== undefined ? resolveWeights(dialect) : dialectWeights(state);
  const random = new NameRandom(state);
  return lengths.map(l => word([2, 3, 4, 6].includes(l) ? l : 6, random, weights)).join(' ');
}

function roomName(seed, dialect) {
  const w = generateWord(6, seed, dialect);
  return 'Room ' + w[0] + w.slice(1).toLowerCase();
}

function slugify(text) {
  const raw = String(text ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[-\s]+/g, '-');
  return raw || generateWord(6).toLowerCase();
}

function roomSlug(name, ubumfaWord) {
  if (!name || typeof name !== 'string') return (ubumfaWord || generateWord(6)).toLowerCase();
  const match = /^Room\s+([A-Za-z]+)$/i.exec(name.trim());
  if (match) return match[1].toLowerCase();
  return slugify(name);
}

const seededUbunym = (seed, dialect) => {
  const hasObj = typeof seed === 'object' && seed !== null;
  const resolvedSeed = hasObj && 'seed' in seed ? seed.seed : seed;
  const resolvedDialect = dialect !== undefined ? dialect : hasObj ? seed.dialect : undefined;
  const state = resolvedSeed !== undefined ? seedToBigInt(resolvedSeed) : randomState();
  return ubunym(state, resolvedDialect);
};

export {
  seededUbunym as ubunym,
  DIALECT_NAMES,
  dialectWeights,
  dialectMix,
  generateWord,
  generateName,
  roomName,
  slugify,
  roomSlug,
  word,
  word6,
  NameRandom,
};
