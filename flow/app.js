{
  const $ = (id) => document.getElementById(id);
  const small = Math.min(innerWidth, screen.width || innerWidth) < 600;
  const NX = small ? 240 : 320;
  const NY = small ? 120 : 128;
  const sim = new LBM(NX, NY);
  const n = NX * NY;

  // ---- 状態 ----
  const st = { tool: 'add', brush: 4, view: 'speed', parts: true, paused: false, spf: 8, preset: 'piers' };
  const undo = [];
  let stats = null;
  const resetStats = () => {
    stats = { t: 0, mFx: 0, mFy: 0, mU: sim.U, amp: 0, sign: 0, cross: [] };
  };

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
  const SPEED = ramp([[0, hex('#000000')], [0.16, hex('#061530')], [0.36, hex('#0c3f93')], [0.55, hex('#1879db')],
    [0.72, hex('#2cbde8')], [0.87, hex('#95eaf3')], [1, hex('#f6fffe')]]);
  const DIV = ramp([[0, hex('#9fd8ff')], [0.2, hex('#2f7bff')], [0.42, hex('#0a1a3d')], [0.5, hex('#000000')],
    [0.58, hex('#3d120a')], [0.8, hex('#ff5a3c')], [1, hex('#ffd2c4')]]);

  // 岩の質感(固定の乱数)
  const tex = new Float32Array(n);
  let seed = 20261206;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < n; i++) tex[i] = 0.82 + 0.18 * rnd();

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

  // ---- 粒子(流跡) ----
  const NP = Math.round(n / 22);
  const P = { x: new Float32Array(NP), y: new Float32Array(NP), ox: new Float32Array(NP), oy: new Float32Array(NP), age: new Uint16Array(NP) };
  const isWater = (x, y) => {
    const ix = Math.round(x), iy = Math.round(y);
    return ix >= 0 && ix < NX && iy > 0 && iy < NY - 1 && !sim.solid[iy * NX + ix];
  };
  const spawn = (k, anywhere) => {
    for (let t = 0; t < 30; t++) {
      const x = anywhere ? rnd() * (NX - 1) : rnd() * 6;
      const y = 1 + rnd() * (NY - 3);
      if (isWater(x, y)) { P.x[k] = P.ox[k] = x; P.y[k] = P.oy[k] = y; P.age[k] = 0; return; }
    }
    P.x[k] = P.ox[k] = -1;
  };
  for (let k = 0; k < NP; k++) spawn(k, true);
  const vel = (x, y) => {
    const x0 = Math.max(0, Math.min(NX - 2, Math.floor(x))), y0 = Math.max(0, Math.min(NY - 2, Math.floor(y)));
    const fx = x - x0, fy = y - y0, i = y0 * NX + x0;
    const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
    return [sim.ux[i] * w00 + sim.ux[i + 1] * w10 + sim.ux[i + NX] * w01 + sim.ux[i + NX + 1] * w11,
      sim.uy[i] * w00 + sim.uy[i + 1] * w10 + sim.uy[i + NX] * w01 + sim.uy[i + NX + 1] * w11];
  };
  const moveParts = (steps) => {
    for (let k = 0; k < NP; k++) {
      P.ox[k] = P.x[k]; P.oy[k] = P.y[k];
      // 2次のルンゲ–クッタ法で流れに乗せる
      const [u1, v1] = vel(P.x[k], P.y[k]);
      const [u2, v2] = vel(P.x[k] + u1 * steps * 0.5, P.y[k] + v1 * steps * 0.5);
      P.x[k] += u2 * steps; P.y[k] += v2 * steps;
      P.age[k]++;
      if (P.x[k] >= NX - 1 || P.x[k] < 0 || !isWater(P.x[k], P.y[k]) || P.age[k] > 2400) spawn(k, rnd() < 0.3 || rnd() > sim.Uin / sim.U); // 流入が絞られたら上流端から出す粒子も減らす
    }
  };

  // ---- 描画 ----
  const lenScale = () => Math.max(8, sim.frontal().maxRun || 0);
  let Lref = 12;
  const render = () => {
    const U = sim.U, s = sim.solid, ux = sim.ux, uy = sim.uy, rho = sim.rho;
    const view = st.view;
    // 速度は 0〜2U₀、渦度は ωL/U₀ = ±3、圧力係数 Cp = (ρ−1)c²/(½U₀²) = ±1.5 を色の端にとる
    const kS = 255 / (2 * U), kW = 127.5 * Lref / (3 * U), kP = 127.5 / 1.5 / 3 / (0.5 * U * U);
    for (let y = 0; y < NY; y++) {
      const row = (NY - 1 - y) * NX; // 画面の上 = 格子の y 大
      for (let x = 0; x < NX; x++) {
        const i = y * NX + x, o = (row + x) * 4;
        const sv = s[i];
        if (sv) {
          if (sv === 2) { const t = tex[i]; px[o] = 150 * t; px[o + 1] = 156 * t; px[o + 2] = 162 * t; }
          else { const t = tex[i]; px[o] = 46 * t; px[o + 1] = 40 * t; px[o + 2] = 33 * t; }
          px[o + 3] = 255; continue;
        }
        let k;
        if (view === 'speed') {
          k = Math.sqrt(ux[i] * ux[i] + uy[i] * uy[i]) * kS;
        } else if (view === 'vort') {
          const xl = x > 0 ? i - 1 : i, xr = x < NX - 1 ? i + 1 : i;
          const w = (uy[xr] - uy[xl]) / (xr - xl || 1) - (ux[i + NX] - ux[i - NX]) / 2;
          k = 127.5 + w * kW;
        } else {
          k = 127.5 + (rho[i] - 1) * kP;
        }
        k = k < 0 ? 0 : k > 255 ? 255 : k | 0;
        const lut = view === 'speed' ? SPEED : DIV;
        px[o] = lut[k * 3]; px[o + 1] = lut[k * 3 + 1]; px[o + 2] = lut[k * 3 + 2]; px[o + 3] = 255;
      }
    }
    bctx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(buf, 0, 0, W, H);
    if (st.parts) {
      const sx = W / NX, sy = H / NY;
      ctx.strokeStyle = 'rgba(235,250,255,0.6)';
      ctx.lineWidth = Math.max(1, dpr * 0.9);
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (let k = 0; k < NP; k++) {
        if (P.x[k] < 0 || P.age[k] === 0) continue;
        const ax = (P.ox[k] + 0.5) * sx, ay = (NY - 0.5 - P.oy[k]) * sy;
        let bx = (P.x[k] + 0.5) * sx, by = (NY - 0.5 - P.y[k]) * sy;
        if (Math.abs(bx - ax) + Math.abs(by - ay) < 0.6) bx += 0.6;
        ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
      }
      ctx.stroke();
    }
  };

  // ---- 統計(抗力係数・ストローハル数) ----
  const track = () => {
    const s = stats;
    s.t++;
    const k1 = 1 / 1500, k2 = 1 / 400;
    s.mFx += (sim.fx - s.mFx) * (s.t < 1500 ? 1 / s.t : k1);
    // 接近流速: 上流の吸収層のすぐ下流の断面で測った平均流速(障害物でせき止められると U₀ より遅くなる)
    if (s.t % 10 === 1) {
      const xa = sim.sponge.inL + 4;
      let m = 0, c = 0;
      for (let y = 1; y < NY - 1; y++) { const i = y * NX + xa; if (!sim.solid[i]) { m += sim.ux[i]; c++; } }
      if (c) s.mU += (m / c - s.mU) * (s.t < 1500 ? 0.2 : 0.02);
    }
    s.mFy += (sim.fy - s.mFy) * (s.t < 400 ? 1 / s.t : k2);
    const d = sim.fy - s.mFy;
    s.amp += (Math.abs(d) - s.amp) * k2;
    const th = 0.3 * s.amp;
    if (s.t > 2000 && s.amp > 1e-6) {
      if (s.sign <= 0 && d > th) { s.sign = 1; s.cross.push(sim.time); if (s.cross.length > 7) s.cross.shift(); }
      else if (s.sign >= 0 && d < -th) s.sign = -1;
    }
  };
  const fmt = (v, d) => (isFinite(v) ? v.toFixed(d) : '—');
  let fr = sim.frontal();
  const showStats = () => {
    const U = stats.mU > 0.2 * sim.U ? stats.mU : sim.U, nu = sim.nu;
    const L = fr.maxRun || (NY - 2);
    $('re').textContent = Math.round(U * L / nu).toLocaleString('ja-JP');
    $('re-l').textContent = (fr.maxRun ? `L = 障害物の幅 ${L} 格子` : `L = 川幅 ${L} 格子`) + `, 接近流速 ${(U / sim.U).toFixed(2)} U₀`;
    $('ma').textContent = fmt(U * Math.sqrt(3), 3);
    const s = stats;
    const choked = sim.Uin < 0.97 * sim.U;
    if (choked) $('re-l').textContent += '(せき止めで流入が減少)';
    const slow = U < 0.5 * sim.U;
    if (fr.total && slow) {
      $('cd').textContent = '—'; $('cd-l').textContent = '流れがせき止められて測れません';
      $('st').textContent = '—'; $('st-l').textContent = '流れがせき止められて測れません';
      return;
    }
    if (fr.total && s.t > 3000) {
      $('cd').textContent = fmt(s.mFx / (0.5 * U * U * fr.total), 2);
      $('cd-l').textContent = `投影幅 ${fr.total} 格子で割った値`;
    } else {
      $('cd').textContent = '—';
      $('cd-l').textContent = fr.total ? '測定中' : '障害物なし';
    }
    const c = s.cross;
    if (fr.total && c.length >= 4) {
      const per = (c[c.length - 1] - c[0]) / (c.length - 1);
      $('st').textContent = fmt(fr.maxRun / (U * per), 3);
      $('st-l').textContent = `渦の放出周期 ${Math.round(per)} ステップ`;
    } else {
      $('st').textContent = '—';
      $('st-l').textContent = fr.total ? '渦の放出を待っています' : '障害物なし';
    }
  };

  // ---- 障害物 ----
  const clearObstacles = () => { for (let i = 0; i < n; i++) if (sim.solid[i] > 1) sim.setSolid(i, 0); };
  const putSolid = (x, y, v) => {
    x = Math.round(x); y = Math.round(y);
    if (x < 3 || x > NX - 4 || y < 1 || y > NY - 2) return;
    sim.setSolid(y * NX + x, v);
  };
  const disc = (cx, cy, r, v) => {
    for (let y = Math.floor(cy - r); y <= cy + r; y++)
      for (let x = Math.floor(cx - r); x <= cx + r; x++)
        if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) putSolid(x, y, v);
  };
  const ell = (cx, cy, a, b, v, egg = 0) => {
    for (let y = Math.floor(cy - b - 1); y <= cy + b + 1; y++)
      for (let x = Math.floor(cx - a); x <= cx + a; x++) {
        const dx = (x - cx) / a, bb = b * (1 - egg * dx);
        if (dx * dx + ((y - cy) / bb) ** 2 <= 1) putSolid(x, y, v);
      }
  };
  const PRESETS = {
    piers: () => { for (let k = 1; k <= 4; k++) ell(NX * 0.24, NY * k / 5 + 0.6, NY * 0.055, NY * 0.028, 2); },
    cylinder: () => disc(NX * 0.2, NY / 2 + 0.7, NY * 0.08, 2),
    bar: () => ell(NX * 0.42, NY * 0.53, NX * 0.15, NY * 0.13, 2, 0.45),
    groyne: () => {
      for (let k = 0; k < 4; k++) {
        const x0 = NX * (0.2 + 0.14 * k);
        for (let y = NY - 2; y > NY * 0.68; y--) for (let t = 0; t < 3; t++) putSolid(x0 + t, y, 2);
      }
    },
    meander: () => {
      const A = NY * 0.2, hw = NY * 0.24, lam = NX * 0.62;
      for (let y = 1; y < NY - 1; y++) for (let x = 0; x < NX; x++) {
        const yc = NY / 2 + A * Math.sin(2 * Math.PI * (x / lam - 0.08));
        if (Math.abs(y - yc) > hw) sim.setSolid(y * NX + x, 3);
      }
    },
    rocks: () => {
      seed = 7;
      for (let k = 0; k < 14; k++) disc(NX * (0.15 + 0.5 * rnd()), 6 + rnd() * (NY - 12), 2 + rnd() * NY * 0.045, 2);
    },
    none: () => {},
  };
  const changed = () => { fr = sim.frontal(); Lref = lenScale(); resetStats(); };
  const loadPreset = (name) => {
    undo.push(sim.solid.slice());
    if (undo.length > 30) undo.shift();
    clearObstacles();
    PRESETS[name]();
    sim.resetFlow();
    for (let k = 0; k < NP; k++) spawn(k, true);
    st.preset = name;
    changed();
    document.querySelectorAll('#presets button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.p === name));
  };
  const restore = (snap) => {
    for (let i = 0; i < n; i++) if (sim.solid[i] !== snap[i] && sim.solid[i] !== 1) sim.setSolid(i, snap[i]);
    changed();
  };

  // ---- ポインタ ----
  const toGrid = (e) => {
    const r = cv.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width * NX - 0.5, NY - 0.5 - (e.clientY - r.top) / r.height * NY];
  };
  let drawing = false, last = null;
  const stroke = (a, b) => {
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]), m = Math.max(1, Math.ceil(d / 0.7));
    for (let k = 0; k <= m; k++) {
      const x = a[0] + (b[0] - a[0]) * k / m, y = a[1] + (b[1] - a[1]) * k / m;
      const r = st.brush;
      for (let yy = Math.floor(y - r); yy <= y + r; yy++)
        for (let xx = Math.floor(x - r); xx <= x + r; xx++)
          if ((xx - x) ** 2 + (yy - y) ** 2 <= r * r) {
            const i = Math.round(yy) * NX + Math.round(xx);
            if (st.tool === 'add') putSolid(xx, yy, 2);
            else if (i >= 0 && i < n && sim.solid[i] > 1) sim.setSolid(i, 0);
          }
    }
  };
  const probe = (g) => {
    const x = Math.round(g[0]), y = Math.round(g[1]);
    if (x < 0 || x >= NX || y < 0 || y >= NY) return;
    const i = y * NX + x;
    if (sim.solid[i]) { $('probe').textContent = `(${x}, ${y}) ${sim.solid[i] === 2 ? '障害物' : '岸'}`; return; }
    const sp = Math.hypot(sim.ux[i], sim.uy[i]) / sim.U;
    const ang = Math.atan2(sim.uy[i], sim.ux[i]) * 180 / Math.PI;
    const cp = (sim.rho[i] - 1) / 3 / (0.5 * sim.U ** 2);
    $('probe').textContent = `(${x}, ${y})  流速 ${sp.toFixed(2)} U₀  向き ${ang >= 0 ? '+' : ''}${ang.toFixed(0)}°  圧力係数 Cp ${cp.toFixed(2)}`;
  };
  cv.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    cv.setPointerCapture(e.pointerId);
    undo.push(sim.solid.slice());
    if (undo.length > 30) undo.shift();
    drawing = true; last = toGrid(e);
    stroke(last, last); changed();
  });
  cv.addEventListener('pointermove', (e) => {
    const g = toGrid(e);
    if (drawing) { stroke(last, g); last = g; changed(); }
    probe(g);
  });
  const end = () => { drawing = false; };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---- 操作パネル ----
  const seg = (id, key, after) => {
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      st[key] = b.dataset.v;
      $(id).querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b));
      if (after) after();
    });
  };
  seg('tool', 'tool');
  const LEG = {
    speed: ['流速 |u| / U₀', ['0', '0.5', '1', '1.5', '2']],
    vort: ['渦度 ωL / U₀(青: 時計回り, 赤: 反時計回り)', ['−3', '', '0', '', '+3']],
    press: ['圧力係数 Cp(青: 低圧, 赤: 高圧)', ['−1.5', '', '0', '', '+1.5']],
  };
  const legend = () => {
    const [t, ticks] = LEG[st.view];
    $('leg-t').textContent = t;
    $('leg-bar').className = 'bar ' + st.view;
    $('leg-k').innerHTML = ticks.map((s) => `<span>${s}</span>`).join('');
  };
  seg('view', 'view', legend);
  $('presets').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) loadPreset(b.dataset.p); });
  $('undo').addEventListener('click', () => { if (undo.length) restore(undo.pop()); });
  $('clear').addEventListener('click', () => { undo.push(sim.solid.slice()); clearObstacles(); changed(); });
  $('brush').addEventListener('input', (e) => { st.brush = +e.target.value; $('brush-v').textContent = st.brush * 2 + ' 格子'; });
  const nuOf = (v) => 0.004 * Math.pow(25, v / 100);
  const setU = () => { sim.U = +$('u').value / 1000; $('u-v').textContent = sim.U.toFixed(3); resetStats(); };
  const setNu = () => { sim.nu = nuOf(+$('nu').value); $('nu-v').textContent = sim.nu.toFixed(4); resetStats(); };
  $('u').addEventListener('input', setU);
  $('nu').addEventListener('input', setNu);
  $('spf').addEventListener('input', (e) => { st.spf = +e.target.value; $('spf-v').textContent = st.spf + ' 段/コマ'; });
  $('parts').addEventListener('change', (e) => { st.parts = e.target.checked; });
  const setPause = (p) => { st.paused = p; $('pause').textContent = p ? '再開' : '一時停止'; $('pause').setAttribute('aria-pressed', p); };
  $('pause').addEventListener('click', () => setPause(!st.paused));
  $('reset').addEventListener('click', () => { sim.resetFlow(); for (let k = 0; k < NP; k++) spawn(k, true); resetStats(); });
  addEventListener('keydown', (e) => {
    if (e.target.closest && e.target.closest('input')) return;
    if (e.code === 'Space') { e.preventDefault(); setPause(!st.paused); }
    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && undo.length) { e.preventDefault(); restore(undo.pop()); }
  });

  // ---- 引き継ぎ(再読み込み後も障害物を残す) ----
  const pack = () => {
    let out = '', cur = sim.solid[0] > 1 ? sim.solid[0] : 0, run = 0;
    for (let i = 0; i < n; i++) {
      const v = sim.solid[i] > 1 ? sim.solid[i] : 0;
      if (v === cur) run++; else { out += cur + ':' + run + ','; cur = v; run = 1; }
    }
    return out + cur + ':' + run;
  };
  const unpack = (str) => {
    let i = 0;
    for (const part of str.split(',')) {
      const [v, r] = part.split(':').map(Number);
      for (let k = 0; k < r && i < n; k++, i++) if (v && sim.solid[i] !== 1) sim.solid[i] = v;
    }
  };
  window.claude?.hot?.snapshot?.(() => ({ nx: NX, ny: NY, solid: pack(), u: $('u').value, nu: $('nu').value, view: st.view, preset: st.preset }));

  // ---- ループ ----
  let msPerStep = 4, frames = 0, tLast = performance.now(), stepsWin = 0, mlups = 0, statT = 0;
  const loop = () => {
    if (!st.paused) {
      const budget = 13;
      const steps = Math.max(1, Math.min(st.spf, Math.floor(budget / msPerStep)));
      const t0 = performance.now();
      for (let k = 0; k < steps; k++) { sim.step(); track(); }
      const dt = performance.now() - t0;
      msPerStep = msPerStep * 0.9 + (dt / steps) * 0.1;
      stepsWin += steps;
      if (sim.unstable) {
        sim.resetFlow(); resetStats();
        $('probe').textContent = '計算が破綻しかけたので流れを初期化しました。粘性を上げるか、流入速度を下げてください。';
      }
      if (st.parts) moveParts(steps);
    }
    render();
    frames++;
    const now = performance.now();
    if (now - statT > 250) {
      statT = now;
      showStats();
      if (now - tLast > 1000) {
        mlups = stepsWin * n / ((now - tLast) / 1000) / 1e6;
        $('perf').textContent = `${mlups.toFixed(1)} M格子更新/秒 · ${sim.time.toLocaleString('ja-JP')} ステップ`;
        tLast = now; stepsWin = 0;
      }
    }
    requestAnimationFrame(loop);
  };

  const start = (data) => {
    fit();
    if (data && data.solid && data.nx === NX && data.ny === NY) {
      unpack(data.solid);
      $('u').value = data.u; $('nu').value = data.nu;
      st.view = data.view || 'speed'; st.preset = data.preset;
      $('view').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.v === st.view));
      document.querySelectorAll('#presets button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.p === st.preset));
      setU(); setNu(); sim.resetFlow(); changed();
    } else {
      setU(); setNu(); loadPreset('piers');
    }
    legend();
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) st.spf = 4;
    requestAnimationFrame(loop);
  };
  resetStats();
  window.claude?.hot?.ready ? window.claude.hot.ready(start) : start(window.claude?.hot?.data ?? {});
}
