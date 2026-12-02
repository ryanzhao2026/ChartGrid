/**
 * ChartGrid — 指标与周期聚合（纯函数模块，不依赖 DOM）
 * ==================================================
 *
 * 这个文件只做数学：输入价格数组，输出数值数组。
 * 不引用 document / window，不读写全局状态，不产生副作用。
 * 因此浏览器（app.js）与 Node（CI 算信号）可以共用同一份实现，
 * 避免「Web 一套、脚本一套」的口径漂移。
 *
 * 约定
 * ----
 * · 输出数组长度与输入等长，索引一一对应。
 * · 无效区间一律填 NaN（不是 0、不是首个有效值）。
 * · 均线默认口径 twoPoleMA() 的 cascade = 级联 EMA（两极滤波）。
 *
 * 均线口径
 * --------
 * 两极（two-pole）= 二阶递推低通：两级一阶级联。
 *   a = 2/(N+1)
 *   p1[i] = p1[i-1] + a*(x[i]  - p1[i-1])
 *   p2[i] = p2[i-1] + a*(p1[i] - p2[i-1])      <- 输出 p2
 * 另一口径 SMA 的 SMA：p1 = SMA(x,N)，p2 = SMA(p1,N)
 * 两者 DC 增益均为 1，只改变滞后与平滑度。
 * 其余可选：SMA/EMA/WMA/HMA/DEMA/TEMA/ZLEMA/KAMA/JMA。
 *
 * 周期
 * ----
 * 数据层只存日线。周/月/季用 resample() 聚合：
 *   o=首, h=最高, l=最低, c=末, v=求和
 * 指标一律在「聚合后」的收盘价上计算，与看盘软件口径一致。
 *
 * 指标口径
 * --------
 * NW 包络(h,mult) Nadaraya-Watson 高斯核加权中心线 + MAE 带宽（替代原 BOLL）
 * BOLL(n=20,k=2)  mid=SMA(c,n), sd=总体标准差, up/low=mid±k*sd（保留导出，主图已不用）
 * MACD(12,26,9)   line=EMA12-EMA26, signal=EMA(line,9), hist=line-signal
 * Squeeze Momentum(LazyBear SQZMOM_LB 原文口径)
 *                 BB(20,1.5) 完全落入 KC(20,1.5,TR) 内 = 挤压(sqzOn)，
 *                 BB 完全包住 KC = sqzOff，其余 = noSqz；
 *                 动量柱 = linreg(close - avg((HH+LL)/2, sma(close,20)), 20, 0)
 * TD Setup 9      连续 9 根 close 高于/低于 close[4]（DeMark Magic 9）
 */

/* ============================ 基础指标 ============================ */

/** 单次 EMA，首个有效值起始平滑。 */
function ema(arr, n) {
  const out = new Float64Array(arr.length);
  if (!arr.length) return out;
  const N = Math.max(1, Math.floor(n));
  const a = 2 / (N + 1);
  let s = arr[0];
  out[0] = s;
  for (let i = 1; i < arr.length; i++) {
    s += a * (arr[i] - s);
    out[i] = s;
  }
  return out;
}

/** 简单滑动平均，前 N-1 位为 NaN。 */
function sma(arr, n) {
  const out = new Float64Array(arr.length);
  const N = Math.max(1, Math.floor(n));
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    sum += arr[i];
    if (i >= N) sum -= arr[i - N];
    out[i] = i >= N - 1 ? sum / N : NaN;
  }
  return out;
}

/** 级联 EMA：两级一阶级联 = 二阶低通，DC 增益 1。 */
function cascadeEMA(arr, n) {
  const out = new Float64Array(arr.length);
  if (!arr.length) return out;
  const N = Math.max(1, Math.floor(n));
  const a = 2 / (N + 1);
  let s1 = arr[0];
  let s2 = arr[0];
  out[0] = s2;
  for (let i = 1; i < arr.length; i++) {
    s1 += a * (arr[i] - s1);
    s2 += a * (s1 - s2);
    out[i] = s2;
  }
  return out;
}

/** SMA 的 SMA：两次滑动平均级联，同样是两极低通。 */
function smaOfSma(arr, n) {
  const p1 = sma(arr, n);
  const N = Math.max(1, Math.floor(n));
  const out = new Float64Array(arr.length);
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = p1[i];
    if (!Number.isNaN(v)) { sum += v; cnt++; }
    if (cnt > N) { const old = p1[i - N]; if (!Number.isNaN(old)) { sum -= old; cnt--; } }
    out[i] = cnt > 0 ? sum / cnt : NaN;
  }
  return out;
}

/** 加权滑动平均：权重 N..1 线性递减，末端权重最大。 */
function wma(values, n) {
  const len = values.length;
  const N = Math.max(1, Math.floor(n));
  const out = new Float64Array(len);
  out.fill(NaN);
  const denom = (N * (N + 1)) / 2;
  for (let i = N - 1; i < len; i++) {
    let sum = 0;
    let ok = true;
    for (let j = 0; j < N; j++) {
      const v = values[i - j];
      if (Number.isNaN(v)) { ok = false; break; }
      sum += v * (N - j);
    }
    if (ok) out[i] = sum / denom;
  }
  return out;
}

/** Hull MA：WMA(2*WMA(N/2) - WMA(N), sqrt(N))，滞后小但转弯处会略过冲。 */
function hma(values, n) {
  const len = values.length;
  const N = Math.max(2, Math.floor(n));
  const half = Math.max(1, Math.floor(N / 2));
  const sq = Math.max(1, Math.round(Math.sqrt(N)));
  const w1 = wma(values, half);
  const w2 = wma(values, N);
  const raw = new Float64Array(len);
  raw.fill(NaN);
  for (let i = 0; i < len; i++) {
    if (!Number.isNaN(w1[i]) && !Number.isNaN(w2[i])) raw[i] = 2 * w1[i] - w2[i];
  }
  return wma(raw, sq);
}

/** 双重 EMA：2*EMA - EMA(EMA)，比单 EMA 滞后更小。 */
function dema(values, n) {
  const e1 = ema(values, n);
  const e2 = ema(e1, n);
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = 2 * e1[i] - e2[i];
  return out;
}

/** 三重 EMA：3*EMA - 3*EMA(EMA) + EMA(EMA(EMA))。 */
function tema(values, n) {
  const e1 = ema(values, n);
  const e2 = ema(e1, n);
  const e3 = ema(e2, n);
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = 3 * e1[i] - 3 * e2[i] + e3[i];
  return out;
}

/** 零滞后 EMA：先做去滞后变换 2*x[i]-x[i-lag]，再做 EMA。lag=(N-1)/2。 */
function zlema(values, n) {
  const len = values.length;
  const N = Math.max(1, Math.floor(n));
  const lag = Math.max(1, Math.floor((N - 1) / 2));
  const de = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    de[i] = i >= lag ? values[i] + (values[i] - values[i - lag]) : values[i];
  }
  return ema(de, N);
}

/**
 * Kaufman 自适应均线：用效率比率 ER 调节平滑系数。
 * ER 高（趋势干净）时贴近价格，ER 低（震荡）时重平滑。
 */
function kama(values, n, fast, slow) {
  const len = values.length;
  const N = Math.max(2, Math.floor(n));
  const fN = Math.max(1, Math.floor(fast || 2));
  const sN = Math.max(2, Math.floor(slow || 30));
  const fastSC = 2 / (fN + 1);
  const slowSC = 2 / (sN + 1);
  const out = new Float64Array(len);
  out.fill(NaN);
  if (len < N + 1) return out;
  let prev = values[N - 1];
  out[N - 1] = prev;
  for (let i = N; i < len; i++) {
    const change = Math.abs(values[i] - values[i - N]);
    let vol = 0;
    for (let j = i - N + 1; j <= i; j++) vol += Math.abs(values[j] - values[j - 1]);
    const er = vol === 0 ? 0 : change / vol;
    const sc = Math.pow(er * (fastSC - slowSC) + slowSC, 2);
    prev += sc * (values[i] - prev);
    out[i] = prev;
  }
  return out;
}

/**
 * Jurik MA（JMA）的公开近似实现。
 * 真正的 JMA 是 Jurik Research 的专有/专利算法，这里用的是社区通用的近似版：
 * 三级递归平滑 + 相位补偿。参数 phase=0、power=2 为常见默认。
 */
function jma(values, n, phase, power) {
  const len = values.length;
  const out = new Float64Array(len);
  if (!len) return out;
  const N = Math.max(2, Math.floor(n));
  const ph = Number.isFinite(phase) ? phase : 0;
  const pw = Math.max(1, Number.isFinite(power) ? power : 2);
  const phaseRatio = ph < -100 ? 0.5 : ph > 100 ? 2.5 : ph / 100 + 1.5;
  const beta = (0.45 * (N - 1)) / (0.45 * (N - 1) + 2);
  const alpha = Math.pow(beta, pw);
  const a1 = 1 - alpha;
  let e0 = values[0];
  let e1 = 0;
  let e2 = 0;
  let prev = values[0];
  out[0] = prev;
  for (let i = 1; i < len; i++) {
    const src = values[i];
    e0 = a1 * src + alpha * e0;
    e1 = (src - e0) * (1 - beta) + beta * e1;
    e2 = (e0 + phaseRatio * e1 - prev) * a1 * a1 + alpha * alpha * e2;
    prev = e2 + prev;
    out[i] = prev;
  }
  return out;
}

/**
 * 均线口径分发。
 * 默认 cascade = 级联 EMA（两极），保持原有行为；
 * 其余口径按 method 名切换，均为同一份收盘价序列上的平滑。
 */
function twoPoleMA(values, period, method) {
  const N = Math.max(1, Math.floor(period));
  switch (method) {
    case 'smasma': return smaOfSma(values, N);
    case 'sma': return sma(values, N);
    case 'ema': return ema(values, N);
    case 'wma': return wma(values, N);
    case 'hma': return hma(values, N);
    case 'dema': return dema(values, N);
    case 'tema': return tema(values, N);
    case 'zlema': return zlema(values, N);
    case 'kama': return kama(values, N, 2, 30);
    case 'jma': return jma(values, N, 0, 2);
    default: return cascadeEMA(values, N);
  }
}

/** 布林带：中轨 SMA，上下轨 ±k 倍总体标准差。 */
function bollinger(closes, n, k) {
  const len = closes.length;
  const N = Math.max(1, Math.floor(n));
  const mid = sma(closes, N);
  const up = new Float64Array(len);
  const low = new Float64Array(len);
  for (let i = N - 1; i < len; i++) {
    let s = 0;
    for (let j = i - N + 1; j <= i; j++) s += closes[j];
    const mean = s / N;
    let sq = 0;
    for (let j = i - N + 1; j <= i; j++) {
      const d = closes[j] - mean;
      sq += d * d;
    }
    const sd = Math.sqrt(sq / N);
    up[i] = mean + k * sd;
    low[i] = mean - k * sd;
  }
  for (let i = 0; i < N - 1; i++) { up[i] = NaN; low[i] = NaN; }
  return { mid, up, low };
}

/* ---------------------- Nadaraya-Watson 包络 ---------------------- */

/**
 * 高斯核：w(d) = exp(-d^2 / (2h^2))
 * h（带宽）单位是「根」。h 越大曲线越平滑、越滞后；h 越小越贴价格。
 */
function nwGauss(d, h) {
  return Math.exp(-(d * d) / (2 * h * h));
}

/**
 * NW 包络（端点/因果口径，对应 Pine 的 repaint = false）
 * ------------------------------------------------------
 * 对每根 bar i：
 *   center[i] = Σ_j close[j]·w(i-j) / Σ_j w(i-j)   j ∈ [i-radius, i]
 * 只回看、不回补，所以第 i 根算出来之后历史值永不再变（因果）。
 * 带宽：
 *   mae   = SMA(|close - center|, maeLen)   残差平均绝对值 ≈ 波动尺度
 *   up    = center + mult·mae
 *   low   = center - mult·mae
 *
 * 与 Pine 原版的差异（有意为之）：
 *  1. Pine 端点模式里 src[j] 用的是绝对索引，长图上会错位；
 *     这里改为「最近 radius 根」，且分母按实际可用的权重归一（起点不塌陷）。
 *  2. maeLen 默认 100 而不是 499：本站每品种只有约 400 根日线，
 *     maeLen=499 会让整条包络没有有效值（永远画不出来）。
 *     想更贴近原脚本可在调用处传 maeLen: 499（需先加长取数天数）。
 *  3. radius 默认 4h：h=8 时 d=32 的权重已衰减到 3.4e-4，截断无可见误差。
 *
 * 只做端点模式、不提供重绘模式：重绘要对窗口内每根 bar 重算 O(radius^2)
 * 次，41 张卡片会明显卡顿；且历史值会随新数据改写，不适合网格横向对比。
 */
function nwBand(closes, opts) {
  const o = opts || {};
  const len = closes.length;
  const h = Math.max(0.5, Number(o.h) > 0 ? Number(o.h) : 8);
  const mult = Number.isFinite(Number(o.mult)) ? Number(o.mult) : 3;
  const radius = Math.max(1, Math.floor(o.radius > 0 ? o.radius : Math.ceil(4 * h)));
  const maeLen = Math.max(2, Math.floor(o.maeLen > 0 ? Math.min(o.maeLen, len) : Math.min(100, len)));

  const center = new Float64Array(len);
  const up = new Float64Array(len);
  const low = new Float64Array(len);
  const mae = new Float64Array(len);
  if (!len) { up.fill(NaN); low.fill(NaN); mae.fill(NaN); return { center, up, low, mae }; }

  // 核权重查表，偏移 0..radius
  const w = new Float64Array(radius + 1);
  for (let d = 0; d <= radius; d++) w[d] = nwGauss(d, h);

  for (let i = 0; i < len; i++) {
    let sum = 0;
    let sw = 0;
    const from = Math.max(0, i - radius);
    for (let j = i; j >= from; j--) {
      const k = w[i - j];
      sum += closes[j] * k;
      sw += k;
    }
    center[i] = sw > 0 ? sum / sw : closes[i];
  }

  // 残差 -> 平均绝对误差
  // 前 maeLen-1 根用「扩展窗口」平均（分母 = i+1），满窗后转为严格滚动。
  // 严格 SMA 口径会让开头 maeLen 根全部为 NaN：本站每品种仅约 400 根日线，
  // 那等于丢掉四分之一历史、默认 130 根视图里包络几乎不出现，故有意放宽。
  let acc = 0;
  for (let i = 0; i < len; i++) {
    acc += Math.abs(closes[i] - center[i]);
    if (i >= maeLen) acc -= Math.abs(closes[i - maeLen] - center[i - maeLen]);
    mae[i] = acc / Math.min(i + 1, maeLen);
  }

  for (let i = 0; i < len; i++) {
    if (Number.isNaN(mae[i])) { up[i] = NaN; low[i] = NaN; continue; }
    up[i] = center[i] + mae[i] * mult;
    low[i] = center[i] - mae[i] * mult;
  }
  return { center, up, low, mae };
}

/**
 * 带外突破信号（收盘价穿越上下轨的那一根）。
 *   bull[i] = 1  收盘由轨内向上突破上轨（强势外扩）
 *   bear[i] = 1  收盘由轨内向下跌破下轨（弱势外扩）
 * 注意 Pine 原版把 ▼ 画在「跌破下轨」上（延续信号），
 * 这里按直觉改成 ▲ 标上破 / ▼ 标下破，方向与颜色一致。
 */
function nwSignals(closes, band) {
  const len = closes.length;
  const bull = new Uint8Array(len);
  const bear = new Uint8Array(len);
  if (!band) return { bull, bear };
  for (let i = 1; i < len; i++) {
    const u = band.up[i];
    const d = band.low[i];
    if (Number.isNaN(u) || Number.isNaN(d)) continue;
    if (closes[i - 1] <= u && closes[i] > u) bull[i] = 1;
    if (closes[i - 1] >= d && closes[i] < d) bear[i] = 1;
  }
  return { bull, bear };
}

/** NW 默认参数，app.js 与 assess() 共用，避免两处口径不一致。 */
const NW_DEFAULTS = { h: 8, mult: 3, maeLen: 100 };

/** MACD：快慢 EMA 之差 + 信号线。 */
function macdCalc(closes, fast, slow, sig) {
  const ef = ema(closes, fast);
  const es = ema(closes, slow);
  const line = new Float64Array(closes.length);
  for (let i = 0; i < closes.length; i++) line[i] = ef[i] - es[i];
  const signal = ema(line, sig);
  const hist = new Float64Array(closes.length);
  for (let i = 0; i < closes.length; i++) hist[i] = line[i] - signal[i];
  return { line, signal, hist };
}

/** RSI：Wilder 平滑。 */
function rsiCalc(closes, n) {
  const len = closes.length;
  const N = Math.max(1, Math.floor(n));
  const out = new Float64Array(len);
  out.fill(NaN);
  if (len <= N) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= N; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let ag = gain / N;
  let al = loss / N;
  out[N] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = N + 1; i < len; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    ag = (ag * (N - 1) + g) / N;
    al = (al * (N - 1) + l) / N;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

/**
 * Squeeze Momentum（LazyBear Pine 原文逐根复刻）
 * ------------------------------------------------
 * 对应脚本：Squeeze Momentum Indicator [LazyBear]（SQZMOM_LB）
 *     length  = 20  // BB Length
 *     mult    = 2.0 // BB MultFactor —— 原文定义了但未使用（属实）
 *     lengthKC= 20  // KC Length
 *     multKC  = 1.5 // KC MultFactor，同时原文也用它算 BB 的 dev
 *
 * 原文关键几行（注意 dev 用的是 multKC，不是 mult）：
 *     basis   = sma(close, length)
 *     dev     = multKC * stdev(close, length)
 *     upperBB = basis + dev ; lowerBB = basis - dev
 *     ma      = sma(close, lengthKC)
 *     rangema = sma(tr, lengthKC)
 *     upperKC = ma + rangema * multKC ; lowerKC = ma - rangema * multKC
 *
 * 挤压判定（三态，原文 sqzOn / sqzOff / noSqz）：
 *     sqzOn  = lowerBB > lowerKC and upperBB < upperKC   // BB 完全落入 KC 内
 *     sqzOff = lowerBB < lowerKC and upperBB > upperKC   // BB 完全包住 KC
 *     noSqz  = 两者皆假
 *
 * 动量柱（原文 val）不是「收盘价对回归线的残差」，而是先把价格换成
 * 「收盘价相对 (HH+LL)/2 与 sma(close) 的均值」的偏离 delta，再对 delta
 * 做 20 根线性回归取末端拟合值：
 *     val = linreg(close - avg(avg(highest(high,lengthKC), lowest(low,lengthKC)),
 *                              sma(close,lengthKC)),
 *                  lengthKC, 0)
 *
 * 只依赖 OHLC，不做平滑。
 *
 * @param {{h:ArrayLike<number>, l:ArrayLike<number>, c:ArrayLike<number>}} bars
 */
function squeezeMomentum(bars, opts) {
  const o = opts || {};
  const bbLen = Math.max(2, Math.floor(o.bbLen || 20));
  const kcLen = Math.max(2, Math.floor(o.kcLen || 20));
  const kcMult = o.kcMult == null ? 1.5 : o.kcMult;
  // 原文 dev 用 multKC；为保持「与原文一致」，bbMult 默认跟随 kcMult。
  const bbMult = o.bbMult == null ? kcMult : o.bbMult;
  const lrLen = Math.max(2, Math.floor(o.linregLen || kcLen));

  const h = bars.h, l = bars.l, c = bars.c;
  const len = c.length;
  const mom = new Float64Array(len).fill(NaN);
  const squeezeOn = new Uint8Array(len);
  const squeezeOff = new Uint8Array(len);
  const noSqz = new Uint8Array(len);
  const release = new Uint8Array(len);
  const bbUp = new Float64Array(len).fill(NaN);
  const bbLo = new Float64Array(len).fill(NaN);
  const kcUp = new Float64Array(len).fill(NaN);
  const kcLo = new Float64Array(len).fill(NaN);

  // 真实波幅（对应 Pine 的 tr），KC 用 SMA(tr)
  const tr = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    if (i === 0) { tr[i] = h[i] - l[i]; continue; }
    tr[i] = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  }

  // sma(close, n)：Pine 的 sma 是简单均值
  const smaClose = function (n) {
    const out = new Float64Array(len).fill(NaN);
    let s = 0;
    for (let i = 0; i < len; i++) {
      s += c[i];
      if (i >= n) s -= c[i - n];
      if (i >= n - 1) out[i] = s / n;
    }
    return out;
  };

  // BB：basis = sma(close, bbLen)，dev = bbMult * stdev(close, bbLen)（总体标准差）
  const bbBasis = smaClose(bbLen);
  for (let i = bbLen - 1; i < len; i++) {
    const mean = bbBasis[i];
    let sq = 0;
    for (let j = i - bbLen + 1; j <= i; j++) { const d = c[j] - mean; sq += d * d; }
    const sd = Math.sqrt(sq / bbLen);
    bbUp[i] = mean + bbMult * sd;
    bbLo[i] = mean - bbMult * sd;
  }

  // KC：ma = sma(close, kcLen)，rangema = sma(tr, kcLen)
  const kcMid = smaClose(kcLen);
  let ts = 0;
  for (let i = 0; i < len; i++) {
    ts += tr[i];
    if (i >= kcLen) ts -= tr[i - kcLen];
    if (i < kcLen - 1 || Number.isNaN(kcMid[i])) continue;
    const rng = (ts / kcLen) * kcMult;
    kcUp[i] = kcMid[i] + rng;
    kcLo[i] = kcMid[i] - rng;
  }

  // 三态挤压判定
  let prevOn = false;
  for (let i = 0; i < len; i++) {
    if (Number.isNaN(bbUp[i]) || Number.isNaN(kcUp[i])) continue;
    const on = bbLo[i] > kcLo[i] && bbUp[i] < kcUp[i];
    const off = bbLo[i] < kcLo[i] && bbUp[i] > kcUp[i];
    squeezeOn[i] = on ? 1 : 0;
    squeezeOff[i] = off ? 1 : 0;
    noSqz[i] = (!on && !off) ? 1 : 0;
    release[i] = (!on && prevOn) ? 1 : 0;
    prevOn = on;
  }

  // 动量：delta = close - avg( avg(HH(h,lrLen), LL(l,lrLen)) , sma(close,lrLen) )
  //        mom   = linreg(delta, lrLen, 0)（末端拟合值）
  const hh = new Float64Array(len).fill(NaN);
  const ll = new Float64Array(len).fill(NaN);
  const smaC = smaClose(lrLen);
  for (let i = lrLen - 1; i < len; i++) {
    let mx = -Infinity, mn = Infinity;
    for (let j = i - lrLen + 1; j <= i; j++) {
      if (h[j] > mx) mx = h[j];
      if (l[j] < mn) mn = l[j];
    }
    hh[i] = mx; ll[i] = mn;
  }
  const delta = new Float64Array(len).fill(NaN);
  for (let i = 0; i < len; i++) {
    if (Number.isNaN(hh[i]) || Number.isNaN(smaC[i])) continue;
    const mid = (hh[i] + ll[i]) / 2;
    delta[i] = c[i] - (mid + smaC[i]) / 2;
  }

  for (let i = lrLen - 1; i < len; i++) {
    if (Number.isNaN(delta[i]) || Number.isNaN(delta[i - lrLen + 1])) continue;
    const L = lrLen;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let k = 0; k < L; k++) {
      const xv = k;
      const yv = delta[i - L + 1 + k];
      sx += xv; sy += yv; sxx += xv * xv; sxy += xv * yv;
    }
    const den = L * sxx - sx * sx;
    const b = den === 0 ? 0 : (L * sxy - sx * sy) / den;
    const a = (sy - b * sx) / L;
    mom[i] = a + b * (L - 1); // offset = 0 → 末端拟合值
  }

  return { mom, squeezeOn, squeezeOff, noSqz, release, bbUp, bbLo, kcUp, kcLo };
}

/**
 * TD Setup 9（俗称 Magic 9）
 * -------------------------
 * DeMark Setup 的经典简化口径，只用收盘价：
 *   卖出结构 sell：close[i] > close[i-4] 连续计数
 *   买入结构 buy ：close[i] < close[i-4] 连续计数
 * 计数达到 9 为该结构的「完成」（setup completion），常作为趋势衰竭提示。
 *
 * 注意：严格版 DeMark 从第 9 根起要比较真实高/低点（perfected setup），
 * 本实现为「close vs close[4]」通用简化版，也是多数软件默认的 Magic 9。
 * 计数严格连续：条件不满足即归零，相等或反向都会打断。
 */
function tdSetup(closes) {
  const len = closes.length;
  const buy = new Int8Array(len);
  const sell = new Int8Array(len);
  let b = 0;
  let s2 = 0;
  for (let i = 0; i < len; i++) {
    if (i >= 4) {
      const prev = closes[i - 4];
      if (closes[i] < prev) { b += 1; s2 = 0; }
      else if (closes[i] > prev) { s2 += 1; b = 0; }
      else { b = 0; s2 = 0; }
    }
    buy[i] = b > 127 ? 127 : b;
    sell[i] = s2 > 127 ? 127 : s2;
  }
  return { buy, sell };
}

/* ============================ 周期聚合 ============================ */

/** 把日线按周/月/季聚合成 OHLCV，口径与看盘软件一致。 */
function resample(raw, tf) {
  if (!raw || tf === 'D' || !tf) return raw;
  const out = { dates: [], o: [], h: [], l: [], c: [], v: [] };
  let cur = null;
  const dates = raw.dates;
  for (let i = 0; i < dates.length; i++) {
    const iso = dates[i];
    let key;
    if (tf === 'W') {
      const d = new Date(iso + 'T00:00:00Z');
      const dow = (d.getUTCDay() + 6) % 7;
      d.setUTCDate(d.getUTCDate() - dow);
      key = d.toISOString().slice(0, 10);
    } else if (tf === 'M') {
      key = iso.slice(0, 7);
    } else if (tf === 'Q') {
      const m = parseInt(iso.slice(5, 7), 10);
      key = iso.slice(0, 4) + '-Q' + (Math.floor((m - 1) / 3) + 1);
    } else {
      key = iso;
    }
    if (key !== cur) {
      cur = key;
      out.dates.push(iso);
      out.o.push(raw.o[i]);
      out.h.push(raw.h[i]);
      out.l.push(raw.l[i]);
      out.c.push(raw.c[i]);
      out.v.push(raw.v ? raw.v[i] || 0 : 0);
    } else {
      const j = out.dates.length - 1;
      if (raw.h[i] > out.h[j]) out.h[j] = raw.h[i];
      if (raw.l[i] < out.l[j]) out.l[j] = raw.l[i];
      out.c[j] = raw.c[i];
      if (raw.v) out.v[j] += raw.v[i] || 0;
    }
  }
  return out;
}

/**
 * 按价格量级选小数位。
 *
 * >=10000 取整，>=1000 一位，>=0.1 两位（原有口径，保持不变）。
 * 0.1 以下（日元期货 0.0068、部分汇率）固定两位会把整段价格压成同一个数，
 * 因此按量级补足有效数字，保证至少 3 位有效数字：
 *   0.006339 -> 6 位小数 "0.006339"
 *   0.0062   -> 6 位小数 "0.006200"
 */
export function decimalsFor(price) {
  const p = Math.abs(price);
  if (!Number.isFinite(p) || p === 0) return 2;
  if (p >= 10000) return 0;
  if (p >= 1000) return 1;
  if (p >= 0.1) return 2;
  const d = 3 + Math.ceil(-Math.log10(p));
  return Math.max(2, Math.min(8, d));
}

/* ============================ 整体技术评估 ============================ */

/**
 * 把多个指标压缩成一个 -100..100 的分数，用于「整体技术评估」。
 *
 * 这是若干常用指标的加权合成，用途是快速归纳当前状态，
 * 不是预测模型，也不代表任何胜率或收益预期。
 *
 * 权重构成
 * · 价格 vs 均线   1.0   趋势方向
 * · MACD 柱        1.0   动量方向
 * · Squeeze 动量  1.0   连续强度（-1..1，原文 val/近100根平均绝对值·2）
 * · TD9 完成       1.0   衰竭提示（买入9 +1 / 卖出9 -1）
 * · NW 带内位置    0.5   -1..1（原用 BOLL，主图换 NW 后同步）
 */
export function assess(bars, opts) {
  const o = opts || {};
  const period = Math.max(2, Math.floor(o.period || 50));
  const method = o.method || 'cascade';
  const c = bars && bars.c;
  if (!c || c.length < 2) return null;
  const i = c.length - 1;

  const ma = twoPoleMA(c, period, method);
  const nw = nwBand(c, NW_DEFAULTS);
  const mc = macdCalc(c, 12, 26, 9);
  const sq = squeezeMomentum({ h: bars.h, l: bars.l, c: c });
  const td = tdSetup(c);

  const parts = {};
  let sum = 0;
  let wsum = 0;

  // 趋势：收盘在均线之上为正
  const mv = ma[i];
  if (!Number.isNaN(mv)) {
    parts.ma = c[i] >= mv ? 1 : -1;
    sum += parts.ma; wsum += 1;
  } else {
    parts.ma = 0;
  }

  // 动量：MACD 柱符号
  const hv = mc.hist[i];
  if (!Number.isNaN(hv)) {
    parts.macd = hv >= 0 ? 1 : -1;
    sum += parts.macd; wsum += 1;
  } else {
    parts.macd = 0;
  }

  // 强度：Squeeze 动量 val 的符号 + 相对幅度（以近 100 根 |val| 平均值为 1）
  let rv = sq.mom[i];
  if (Number.isFinite(rv)) {
    let acc = 0, cnt = 0;
    for (let k = Math.max(0, i - 99); k <= i; k++) {
      const m = sq.mom[k];
      if (Number.isFinite(m)) { acc += Math.abs(m); cnt += 1; }
    }
    const scale = cnt ? acc / cnt : 0;
    parts.squeeze = scale > 0 ? Math.max(-1, Math.min(1, rv / (2 * scale))) : 0;
    sum += parts.squeeze; wsum += 1;
  } else {
    parts.squeeze = 0;
  }

  // 衰竭：完成的 TD9
  const bv = td.buy[i];
  const sv = td.sell[i];
  parts.td = bv >= 9 ? 1 : sv >= 9 ? -1 : 0;
  sum += parts.td; wsum += 1;

  // 位置：NW 包络内相对位置，权重减半
  const up = nw.up[i];
  const lo = nw.low[i];
  if (!Number.isNaN(up) && !Number.isNaN(lo) && up > lo) {
    parts.band = Math.max(-1, Math.min(1, (2 * (c[i] - lo)) / (up - lo) - 1));
    sum += parts.band * 0.5; wsum += 0.5;
  } else {
    parts.band = 0;
  }

  const score = wsum > 0 ? Math.round((sum / wsum) * 100) : 0;
  return { score, label: assessLabel(score), parts };
}

/** 分数到文字等级。分档只为展示，不含概率含义。 */
export function assessLabel(score) {
  if (score >= 50) return '强烈看多';
  if (score >= 20) return '偏多';
  if (score > -20) return '中性';
  if (score > -50) return '偏空';
  return '强烈看空';
}

/* ============================ 模块导出 ============================ */

export {
  ema, sma, cascadeEMA, smaOfSma, twoPoleMA,
  wma, hma, dema, tema, zlema, kama, jma,
  bollinger, macdCalc, rsiCalc, squeezeMomentum, tdSetup,
  nwGauss, nwBand, nwSignals, NW_DEFAULTS,
  resample,
};
