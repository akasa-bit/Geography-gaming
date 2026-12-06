{
  const $ = (id) => document.getElementById(id);
  const small = Math.min(innerWidth, screen.width || innerWidth) < 600;
  const NX = small ? 240 : 320;
  const NY = small ? 120 : 128;
  const n = NX * NY;
  const DEPTH = 2;      // 水深 [m]
  const CELL = 5;       // 1格子の長さ [m]
  const K0 = 0.0008;    // 地形変化の速さ ×1 のときの侵食係数
  const CREF = 220;     // 土砂濃度の表示の基準(濃度 ÷ (CREF·K) が 1 で色がいっぱいになる)

  const sim = new LBM(NX, NY);
  sim.U = 0.07; sim.nu = 0.004;
  // 川底の摩擦係数 Cf は粒径 8 mm のときの値(約 0.0033)で一定にする。格子単位では Cf · (格子の長さ / 水深)
  sim.fric = CELL / (DEPTH * Math.pow(Sediment.grain(0.008, DEPTH).Cz, 2));
  const M = new Sediment.Morph(sim);

  const st = { tool: 3, brush: 4, view: 'mix', parts: true, paused: false, preset: 'meander', U: 1.5, d: 8, k: 1, sup: 0.1 };
  const undo = [];
  let G = Sediment.grain(st.d / 1000, DEPTH);

  // ---- 色 ----
  const hex = (h) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16));
  const ramp = (stops) => {
    const lut = new Uint8ClampedArray(256 * 3);
    for (let k = 0; k < 256; k++) {
      const t = k / 255;
      let a = 0;
      while (a < stops.length - 2 && t > stops[a + 1][0]) a++;
      const [t0, c0] = stops[a], [t1, c1] = stops[a + 1];
      const u = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
      for (let c = 0; c < 3; c++) lut[k * 3 + c] = c0[c] + (c1[c] - c0[c]) * u;
    }
    return lut;
  };
  // 流速 0〜2.5U
  const SPEED = ramp([[0, hex('#000000')], [0.16, hex('#061530')], [0.36, hex('#0c3f93')], [0.55, hex('#1879db')],
    [0.72, hex('#2cbde8')], [0.87, hex('#95eaf3')], [1, hex('#f6fffe')]]);
  // 流速/限界流速 0〜2(1 で色が変わる)
  const SHEAR = ramp([[0, hex('#000000')], [0.3, hex('#0b2247')], [0.495, hex('#2a5fa8')], [0.505, hex('#c2410c')],
    [0.7, hex('#ff8a1f')], [0.88, hex('#ffd76a')], [1, hex('#fffbe6')]]);
  const SED = hex('#f2b84b'), HOT = hex('#ff6a1a'), BAR = hex('#e4d9bd'), GAIN = hex('#35d6a4');

  const tex = new Float32Array(n);
  let seed = 20261206;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < n; i++) tex[i] = 0.84 + 0.16 * rnd();

  // ---- キャンバス ----
  const cv = $('sim');
  const ctx = cv.getContext('2d');
  const buf = document.createElement('canvas');
  buf.width = NX; buf.height = NY;
  const bctx = buf.getContext('2d');
  const img = bctx.createImageData(NX, NY);
  const px = img.data;
  $('tank').style.aspectRatio = NX + ' / ' + NY;
  let W = 0, H = 0, dpr = 1;
  const fit = () => {
    dpr = Math.min(devicePixelRatio || 1, 2);
    W = Math.round(cv.clientWidth * dpr); H = Math.round(cv.clientHeight * dpr);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  };
  const ro = new ResizeObserver(fit);
  ro.observe(cv);

  // 最初の岸の線(土と水の境目)
  let bankPath = new Path2D();
  const traceBank = () => {
    const p = new Path2D(), o = M.orig;
    for (let y = 1; y < NY - 1; y++) for (let x = 0; x < NX - 1; x++) {
      const i = y * NX + x, a = o[i] === 3;
      if (a !== (o[i + 1] === 3) && (o[i] === 0 || o[i + 1] === 0)) { p.moveTo(x + 1, NY - y); p.lineTo(x + 1, NY - y - 1); }
      if (y < NY - 2 && a !== (o[i + NX] === 3) && (o[i] === 0 || o[i + NX] === 0)) { p.moveTo(x, NY - y - 1); p.lineTo(x + 1, NY - y - 1); }
    }
    bankPath = p;
  };

  // ---- 粒子(流跡) ----
  const NP = Math.round(n / 40);
  const P = { x: new Float32Array(NP), y: new Float32Array(NP), ox: new Float32Array(NP), oy: new Float32Array(NP), age: new Uint16Array(NP) };
  const isWater = (x, y) => {
    const ix = Math.round(x), iy = Math.round(y);
    return ix >= 0 && ix < NX && iy > 0 && iy < NY - 1 && !sim.solid[iy * NX + ix];
  };
  const spawn = (k, anywhere) => {
    for (let t = 0; t < 40; t++) {
      const x = anywhere ? rnd() * (NX - 1) : rnd() * 6;
      const y = 1 + rnd() * (NY - 3);
      if (isWater(x, y)) { P.x[k] = P.ox[k] = x; P.y[k] = P.oy[k] = y; P.age[k] = 0; return; }
    }
    P.x[k] = P.ox[k] = -1;
  };
  const vel = (x, y) => {
    const x0 = Math.max(0, Math.min(NX - 2, Math.floor(x))), y0 = Math.max(0, Math.min(NY - 2, Math.floor(y)));
    const fx = x - x0, fy = y - y0, i = y0 * NX + x0;
    const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
    return [sim.ux[i] * w00 + sim.ux[i + 1] * w10 + sim.ux[i + NX] * w01 + sim.ux[i + NX + 1] * w11,
      sim.uy[i] * w00 + sim.uy[i + 1] * w10 + sim.uy[i + NX] * w01 + sim.uy[i + NX + 1] * w11];
  };
  const moveParts = (steps) => {
    for (let k = 0; k < NP; k++) {
      if (P.x[k] < 0) { spawn(k, false); continue; }
      P.ox[k] = P.x[k]; P.oy[k] = P.y[k];
      const [u1, v1] = vel(P.x[k], P.y[k]);
      const [u2, v2] = vel(P.x[k] + u1 * steps * 0.5, P.y[k] + v1 * steps * 0.5);
      P.x[k] += u2 * steps; P.y[k] += v2 * steps;
      P.age[k]++;
      if (P.x[k] >= NX - 1 || P.x[k] < 0 || !isWater(P.x[k], P.y[k]) || P.age[k] > 2400) spawn(k, rnd() < 0.3);
    }
  };

  // ---- 描画 ----
  let maxLocal = 0; // 水路の中の最大流速 / U₀
  const render = () => {
    const U = sim.U, s = sim.solid, ux = sim.ux, uy = sim.uy, c = M.c, ex = M.ex, m = M.m, o = M.orig, dep = M.dep, al = M.alpha;
    const view = st.view, kS = 255 / (2.5 * U), kR = 255 / 2 * M.ratio / M.uRef(), cref = 1 / (CREF * M.K);
    let top = 0;
    for (let y = 0; y < NY; y++) {
      const row = (NY - 1 - y) * NX;
      for (let x = 0; x < NX; x++) {
        const i = y * NX + x, q = (row + x) * 4, sv = s[i], t = tex[i];
        let r, g, b;
        if (sv === 3) {
          // 土: 削れている最中の岸は橙に光る
          const hd = 0.8 + 0.5 * (M.hard[i] - 0.8), f = 0.45 + 0.55 * m[i];
          r = 50 * t * hd * f; g = 39 * t * hd * f; b = 27 * t * hd * f;
          const e = ex[i];
          if (e > 0 && view !== 'change') { const a = Math.min(1, 0.35 + e * 0.5); r += (HOT[0] - r) * a; g += (HOT[1] - g) * a; b += (HOT[2] - b) * a; }
        } else if (sv === 2) { r = 150 * t; g = 156 * t; b = 162 * t; }
        else if (sv === 1) { r = 22 * t; g = 19 * t; b = 16 * t; }
        else {
          const sp = Math.sqrt(ux[i] * ux[i] + uy[i] * uy[i]);
          if (sp > top) top = sp;
          if (view === 'shear') {
            let k = sp * kR; k = k > 255 ? 255 : k | 0;
            r = SHEAR[k * 3]; g = SHEAR[k * 3 + 1]; b = SHEAR[k * 3 + 2];
          } else if (view === 'change') {
            if (o[i] === 3) { r = 255; g = 106; b = 26; } else { r = 5; g = 16; b = 38; }
            const a = dep[i];
            if (a > 0.02) { r += (GAIN[0] - r) * a; g += (GAIN[1] - g) * a; b += (GAIN[2] - b) * a; }
          } else {
            let k = sp * kS; k = k > 255 ? 255 : k | 0;
            r = SPEED[k * 3]; g = SPEED[k * 3 + 1]; b = SPEED[k * 3 + 2];
            // 運ばれている土砂: 濃度 × 土砂の速さの割合(= 運ばれる量)。川底をゆっくり転がる礫は濃くたまるが、運ばれる量は同じ
            let a = c[i] * al[i] * cref;
            if (a > 0) { a = a > 1 ? 0.85 : 0.85 * Math.pow(a, 0.8); r += (SED[0] - r) * a; g += (SED[1] - g) * a; b += (SED[2] - b) * a; }
            // 堆積: たまるほど砂の色に近づき、水深いっぱいで州になる
            a = dep[i];
            if (a > 0.02) { a = a > 0.97 ? 1 : 0.15 + 0.8 * a; r += (BAR[0] * t - r) * a; g += (BAR[1] * t - g) * a; b += (BAR[2] * t - b) * a; }
          }
        }
        px[q] = r; px[q + 1] = g; px[q + 2] = b; px[q + 3] = 255;
      }
    }
    maxLocal = top / U;
    bctx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(buf, 0, 0, W, H);
    const sx = W / NX, sy = H / NY;
    // 最初の岸の線
    ctx.save();
    ctx.scale(sx, sy);
    ctx.strokeStyle = view === 'change' ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.3)';
    ctx.lineWidth = Math.max(1, dpr) / sx;
    ctx.setLineDash([2, 2]);
    ctx.stroke(bankPath);
    ctx.restore();
    if (st.parts && view !== 'change') {
      ctx.strokeStyle = 'rgba(235,250,255,0.55)';
      ctx.lineWidth = Math.max(1, dpr * 0.9);
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (let k = 0; k < NP; k++) {
        if (P.x[k] < 0 || P.age[k] === 0) continue;
        const ax = (P.ox[k] + 0.5) * sx, ay = (NY - 0.5 - P.oy[k]) * sy;
        let bx = (P.x[k] + 0.5) * sx;
        const by = (NY - 0.5 - P.y[k]) * sy;
        if (Math.abs(bx - ax) + Math.abs(by - ay) < 0.6) bx += 0.6;
        ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
      }
      ctx.stroke();
    }
  };

  // ---- 粒径と流速 ----
  const CLASSES = [[0.125, '極細砂'], [0.25, '細砂'], [0.5, '中砂'], [1, '粗砂'], [2, '極粗砂'], [4, '細礫'], [64, '中礫'], [1e9, '大礫']];
  const className = (d) => CLASSES.find((c) => d < c[0])[1];
  const dOf = (v) => 0.1 * Math.pow(1000, v / 100);      // スライダー 0〜100 → 0.1〜100 mm
  const fmtD = (d) => (d < 1 ? d.toFixed(2) : d < 10 ? d.toFixed(1) : d.toFixed(0)) + ' mm';
  const MODES = {
    rest: ['沈んで止まる', '流速が限界より遅い'],
    carry: ['運搬だけ', '岸は削れないが、浮いた砂は沈まない'],
    bed: ['掃流', '川底を転がる・跳ねる'],
    mixed: ['掃流と浮遊', '底を跳ねつつ、一部は水中に浮く'],
    susp: ['浮遊', '水中に浮いたまま運ばれる'],
  };
  const applyPhysics = () => {
    G = Sediment.grain(st.d / 1000, DEPTH);
    M.setGrain(G, st.U, CELL, DEPTH);
    M.K = K0 * st.k;
    M.cin = st.sup * CREF * M.K;   // 上流から入る土砂。表示の「運ばれる土砂」と同じ単位
    $('uc').textContent = G.uC.toFixed(2) + ' m/s';
    $('uc-l').textContent = `粒径 ${fmtD(st.d)}(${className(st.d)})が動き出す流速`;
    const md = Sediment.mode(G, st.U), [name, how] = MODES[md.key];
    $('mode').textContent = name;
    $('mode-l').textContent = md.key === 'rest' ? `${how}(流入 ${st.U.toFixed(1)} m/s)` : `${how}(ラウス数 ${md.P.toFixed(1)})`;
    drawChart();
  };

  // ---- 収支 ----
  const showStats = () => {
    const e = M.eroded, tr = M.inTransit(), out = M.exported + M.removed, dp = M.depStock(), all = e + M.supplied;
    $('area').textContent = Math.round(e * CELL * CELL * DEPTH).toLocaleString('ja-JP') + ' m³';
    $('area-l').textContent = sim.time <= M.warm ? '流れが整うのを待っています' : M.maxRatio > 1 ? `侵食中: 岸近くの流速は最大で限界の ${M.maxRatio.toFixed(2)} 倍` : `侵食なし: 岸近くの流速は最大でも限界の ${M.maxRatio.toFixed(2)} 倍`;
    $('dep').textContent = Math.round(dp * CELL * CELL * DEPTH).toLocaleString('ja-JP') + ' m³';
    if (all > 0.5) {
      $('dep-l').textContent = `川に入った土砂の ${Math.round(100 * dp / all)}%。流出 ${Math.round(100 * out / all)}%、運搬中 ${Math.round(100 * tr / all)}%(収支の誤差 ${(Math.abs(tr + out + dp - all) / all * 100).toFixed(4)}%)`;
    } else $('dep-l').textContent = 'まだ土砂がありません';
  };

  // ---- 流速と粒径の図 ----
  const chart = $('chart');
  const drawChart = () => {
    const Wc = chart.clientWidth, Hc = chart.clientHeight;
    if (!Wc) return;
    const mL = 46, mR = 14, mT = 12, mB = 36, w = Wc - mL - mR, h = Hc - mT - mB;
    const X = (d) => mL + w * Math.log10(d / 0.1) / 3, Y = (u) => mT + h * (1 - Math.log10(u / 0.1) / 2);
    const cl = (u) => Math.min(10, Math.max(0.1, u));
    const ds = []; for (let k = 0; k <= 60; k++) ds.push(0.1 * Math.pow(1000, k / 60));
    const gs = ds.map((d) => Sediment.grain(d / 1000, DEPTH));
    const line = (f) => ds.map((d, k) => `${k ? 'L' : 'M'}${X(d).toFixed(1)},${Y(cl(f(gs[k]))).toFixed(1)}`).join('');
    const upper = (g) => Math.max(g.uC, g.uSusp);
    const x0 = X(0.1), x1 = X(100), yb = Y(0.1), yt = Y(10);
    let s = '';
    s += `<path d="${line((g) => g.uC)}L${x1},${yb}L${x0},${yb}Z" fill="#0f3a48"/>`;
    s += `<path d="${line((g) => g.uD)}L${x1},${yb}L${x0},${yb}Z" fill="#2a2618"/>`;
    s += `<path d="${line((g) => g.uC)}L${ds.slice().reverse().map((d, k) => `${X(d).toFixed(1)},${Y(cl(upper(gs[60 - k]))).toFixed(1)}`).join('L')}Z" fill="#4a3312"/>`;
    s += `<path d="${line(upper)}L${x1},${yt}L${x0},${yt}Z" fill="#0f3a48"/>`;
    for (const d of [0.1, 1, 10, 100]) s += `<line x1="${X(d)}" x2="${X(d)}" y1="${yt}" y2="${yb}" stroke="#ffffff14"/><text x="${X(d)}" y="${yb + 16}" text-anchor="${d === 0.1 ? 'start' : d === 100 ? 'end' : 'middle'}">${d}</text>`;
    for (const u of [0.1, 1, 10]) s += `<line x1="${x0}" x2="${x1}" y1="${Y(u)}" y2="${Y(u)}" stroke="#ffffff14"/><text x="${x0 - 6}" y="${Y(u) + 4}" text-anchor="end">${u}</text>`;
    s += `<path d="${line((g) => g.uD)}" fill="none" stroke="#e4d9bd" stroke-width="1.5" stroke-dasharray="4 3"/>`;
    s += `<path d="${line((g) => g.uC)}" fill="none" stroke="#ff8a1f" stroke-width="2"/>`;
    s += `<path d="${line(upper)}" fill="none" stroke="#3fcdec" stroke-width="2"/>`;
    s += `<text x="${x1 - 8}" y="${yb - 10}" text-anchor="end" class="z">堆積(沈んで止まる)</text>`;
    s += `<text x="${X(30)}" y="${Y(4.2)}" text-anchor="middle" class="z">侵食と運搬(掃流)</text>`;
    s += `<text x="${x0 + 8}" y="${yt + 20}" class="z">侵食と運搬(浮遊)</text>`;
    s += `<text x="${(x0 + x1) / 2}" y="${Hc - 4}" text-anchor="middle">粒径 [mm]</text>`;
    s += `<text transform="translate(12,${(yt + yb) / 2}) rotate(-90)" text-anchor="middle">流速 [m/s]</text>`;
    // いまの条件: 点 = 流入の流速、縦線 = 水路の中の流速の幅
    const px0 = X(st.d), top = cl(st.U * Math.max(1, maxLocal));
    s += `<line x1="${px0}" x2="${px0}" y1="${Y(top)}" y2="${yb}" stroke="#fff" stroke-width="1.5" stroke-dasharray="3 3"/>`;
    s += `<line x1="${px0 - 5}" x2="${px0 + 5}" y1="${Y(top)}" y2="${Y(top)}" stroke="#fff" stroke-width="1.5"/>`;
    s += `<circle cx="${px0}" cy="${Y(cl(st.U))}" r="6" fill="#fff" stroke="#000" stroke-width="2"/>`;
    chart.innerHTML = s;
  };
  const roChart = new ResizeObserver(drawChart);
  roChart.observe(chart);

  // ---- 地形 ----
  const snap = () => ({ solid: sim.solid.slice(), m: M.m.slice(), orig: M.orig.slice(), dep: M.dep.slice() });
  const pushUndo = () => { undo.push(snap()); if (undo.length > 20) undo.shift(); };
  const restore = (sn) => {
    for (let i = 0; i < n; i++) {
      if (sim.solid[i] !== sn.solid[i]) M.paint(i, sn.solid[i]);
      M.m[i] = sn.m[i]; M.orig[i] = sn.orig[i]; M.ex[i] = 0;
    }
    // たまっていた土砂も元に戻す。増減した分は収支の「取り除いた量」に入れる
    const before = M.depStock();
    M.dep.set(sn.dep); M.refresh();
    M.removed += before - M.depStock();
    traceBank();
  };
  const loadPreset = (name, keepUndo) => {
    if (!keepUndo) pushUndo();
    M.build(name, 12345);
    for (let k = 0; k < NP; k++) spawn(k, true);
    st.preset = name;
    traceBank();
    document.querySelectorAll('#presets button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.p === name));
  };
  // 最初の地形(ひな形 + 手で描いた分)に戻す
  const rewind = () => {
    pushUndo();
    for (let i = 0; i < n; i++) if (sim.solid[i] !== 1) { sim.solid[i] = M.orig[i]; }
    sim.resetFlow();
    M.capture();
    for (let k = 0; k < NP; k++) spawn(k, true);
  };

  // ---- ポインタ ----
  const toGrid = (e) => {
    const r = cv.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width * NX - 0.5, NY - 0.5 - (e.clientY - r.top) / r.height * NY];
  };
  let drawing = false, last = null;
  const stroke = (a, b) => {
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]), mm = Math.max(1, Math.ceil(d / 0.7)), r = st.brush;
    for (let k = 0; k <= mm; k++) {
      const x = a[0] + (b[0] - a[0]) * k / mm, y = a[1] + (b[1] - a[1]) * k / mm;
      for (let yy = Math.floor(y - r); yy <= y + r; yy++)
        for (let xx = Math.floor(x - r); xx <= x + r; xx++) {
          if ((xx - x) ** 2 + (yy - y) ** 2 > r * r) continue;
          const ix = Math.round(xx), iy = Math.round(yy);
          if (ix < M.x0 || ix > M.x1 || iy < 1 || iy > NY - 2) continue;
          const i = iy * NX + ix;
          M.paint(i, st.tool);
          M.orig[i] = st.tool;
        }
    }
  };
  const probe = (g) => {
    const x = Math.round(g[0]), y = Math.round(g[1]);
    if (x < 0 || x >= NX || y < 0 || y >= NY) return;
    const i = y * NX + x, sv = sim.solid[i];
    if (sv === 3) { $('probe').textContent = `土(残り ${Math.round(M.m[i] * 100)}%, 削れにくさ ${M.hard[i].toFixed(2)})` + (M.ex[i] > 0 ? ` 侵食中: 掃流力は限界の ${(M.ex[i] + 1).toFixed(2)} 倍` : ''); return; }
    if (sv) { $('probe').textContent = sv === 2 ? '岩(削れない)' : '外枠'; return; }
    // 浅瀬の上の実際の流速 = 流れの計算の流速 ÷ 残りの水深の割合
    const sp = Math.hypot(sim.ux[i], sim.uy[i]) / Math.max(1 - M.dep[i], M.emin) / M.uRef() * st.U;
    $('probe').textContent = `流速 ${sp.toFixed(2)} m/s(限界の ${(sp / G.uC).toFixed(2)} 倍)  運ばれる土砂 ${Math.max(0, M.c[i] * M.alpha[i] / (CREF * M.K)).toFixed(2)}` +
      (M.dep[i] > 0.005 ? `  堆積 ${(M.dep[i] * DEPTH).toFixed(2)} m` + (M.dep[i] > 0.97 ? '(水面まで積もった州)' : `(水深の ${Math.round(M.dep[i] * 100)}%)`) : '');
  };
  cv.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    cv.setPointerCapture(e.pointerId);
    pushUndo();
    drawing = true; last = toGrid(e);
    stroke(last, last);
  });
  cv.addEventListener('pointermove', (e) => {
    const g = toGrid(e);
    if (drawing) { stroke(last, g); last = g; }
    probe(g);
  });
  const end = () => { if (drawing) { drawing = false; traceBank(); } };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---- 操作パネル ----
  const seg = (id, key, after, num) => {
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      st[key] = num ? +b.dataset.v : b.dataset.v;
      $(id).querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b));
      if (after) after();
    });
  };
  seg('tool', 'tool', null, true);
  const LEG = {
    mix: ['流速(青)と運ばれる土砂(黄)。橙は削られている岸、白っぽい砂色は堆積', 'mix', ['遅い', '', '速い', '', '土砂']],
    shear: ['流速 ÷ 限界流速(1 を超えた所で土砂が動く)', 'shear', ['0', '0.5', '1', '1.5', '2']],
    change: ['橙: 削られた所  緑: 堆積した所(濃いほど厚い)。点線は最初の岸', 'change', ['侵食', '', '', '', '堆積']],
  };
  const legend = () => {
    const [t, cls, ticks] = LEG[st.view];
    $('leg-t').textContent = t;
    $('leg-bar').className = 'bar ' + cls;
    $('leg-k').innerHTML = ticks.map((s) => `<span>${s}</span>`).join('');
  };
  seg('view', 'view', legend);
  $('presets').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) loadPreset(b.dataset.p); });
  $('undo').addEventListener('click', () => { if (undo.length) restore(undo.pop()); });
  $('brush').addEventListener('input', (e) => { st.brush = +e.target.value; $('brush-v').textContent = st.brush * 2 * CELL + ' m'; });
  const readSliders = () => {
    st.U = +$('u').value / 10; st.d = dOf(+$('d').value); st.k = Math.pow(2, +$('k').value / 2); st.sup = +$('s').value / 20;
    $('s-v').textContent = st.sup ? st.sup.toFixed(2) : 'なし';
    $('u-v').textContent = st.U.toFixed(1) + ' m/s';
    $('d-v').textContent = `${fmtD(st.d)}(${className(st.d)})`;
    $('k-v').textContent = '×' + (st.k < 1 ? st.k.toFixed(2) : st.k.toFixed(1));
    applyPhysics();
  };
  ['u', 'd', 'k', 's'].forEach((id) => $(id).addEventListener('input', readSliders));
  $('parts').addEventListener('change', (e) => { st.parts = e.target.checked; });
  $('helical').addEventListener('change', (e) => { M.helical = e.target.checked; });
  $('depo').addEventListener('change', (e) => { M.deposit = e.target.checked; });
  const setPause = (p) => { st.paused = p; $('pause').textContent = p ? '再開' : '一時停止'; $('pause').setAttribute('aria-pressed', p); };
  $('pause').addEventListener('click', () => setPause(!st.paused));
  $('rewind').addEventListener('click', rewind);
  addEventListener('keydown', (e) => {
    if (e.target.closest && e.target.closest('input')) return;
    if (e.code === 'Space') { e.preventDefault(); setPause(!st.paused); }
    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && undo.length) { e.preventDefault(); restore(undo.pop()); }
  });

  window.claude?.hot?.snapshot?.(() => ({ preset: st.preset, u: $('u').value, d: $('d').value, k: $('k').value, s: $('s').value, view: st.view, helical: M.helical, deposit: M.deposit }));

  // ---- ループ ----
  let msPerStep = 4, tLast = performance.now(), stepsWin = 0, statT = 0, chartT = 0;
  const loop = () => {
    if (!st.paused) {
      const steps = Math.max(1, Math.min(10, Math.floor(13 / msPerStep)));
      const t0 = performance.now();
      for (let k = 0; k < steps; k++) { sim.step(); M.step(); }
      msPerStep = msPerStep * 0.9 + ((performance.now() - t0) / steps) * 0.1;
      stepsWin += steps;
      if (sim.unstable) {
        sim.resetFlow();
        $('probe').textContent = '計算が破綻しかけたので、流れだけ初期化しました(地形はそのまま)。';
      }
      if (st.parts) moveParts(steps);
    }
    render();
    const now = performance.now();
    if (now - statT > 300) {
      statT = now;
      showStats();
      if (now - chartT > 1000) { chartT = now; drawChart(); }
      if (now - tLast > 1000) {
        $('perf').textContent = `${Math.round(stepsWin / ((now - tLast) / 1000))} ステップ/秒 · 計 ${sim.time.toLocaleString('ja-JP')}`;
        tLast = now; stepsWin = 0;
      }
    }
    requestAnimationFrame(loop);
  };

  const start = (data) => {
    fit();
    if (data && data.preset) {
      $('u').value = data.u; $('d').value = data.d; $('k').value = data.k;
      st.view = data.view || 'mix';
      $('view').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.v === st.view));
      if (data.s !== undefined) $('s').value = data.s;
      if (data.helical === false) { M.helical = false; $('helical').checked = false; }
      if (data.deposit === false) { M.deposit = false; $('depo').checked = false; }
    }
    loadPreset((data && data.preset) || 'meander', true);
    readSliders();
    legend();
    requestAnimationFrame(loop);
  };
  window.claude?.hot?.ready ? window.claude.hot.ready(start) : start(window.claude?.hot?.data ?? {});
}
