// 地形と川のシミュレーター: 画面と操作。計算本体は terrain.js。
(() => {
  'use strict';
  const { Terrain, presets, grain, G } = window.TerrainSim;
  const NX = 240, NY = 135, DX = 20, N = NX * NY;
  const sim = new Terrain(NX, NY, DX);
  const $ = (id) => document.getElementById(id);
  const cv = $('sim'), ctx = cv.getContext('2d');
  const off = document.createElement('canvas'); off.width = NX; off.height = NY;
  const octx = off.getContext('2d'), img = octx.createImageData(NX, NY), px = img.data;
  const lines = document.createElement('canvas'), lctx = lines.getContext('2d');
  const LC = new Uint8ClampedArray(N * 4), WC = new Uint8ClampedArray(N * 4), HT = new Float32Array(N), HW = new Float32Array(N);   // 立体表示用: 地面と水の色・高さ

  const MS = [5, 10, 25, 50, 100, 200, 400];
  const st = { preset: 'sea', Q: 60, d: 0.016, feed: 0.5e-3, M: 100, rain: 0, sea: 0, tool: 'up', brush: 4, view: 'flow',
    contour: true, parts: true, erode: true, paused: false, mode: '2d' };
  let zlo = 0, zhi = 1, zmin = 0, cint = 10, linesDirty = true, frame = 0, undo = [], ptr = null, hover = null, simRate = 0;

  // ---- 色 ----
  const hex = (s) => [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
  const ramp = (stops) => {
    const t = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      const v = i / 255; let k = 0;
      while (k < stops.length - 2 && v > stops[k + 1][0]) k++;
      const a = stops[k], b = stops[k + 1], f = Math.min(1, Math.max(0, (v - a[0]) / (b[0] - a[0])));
      for (let c = 0; c < 3; c++) t[i * 3 + c] = a[1][c] + (b[1][c] - a[1][c]) * f;
    }
    return t;
  };
  const css = (stops) => 'linear-gradient(90deg,' + stops.map((s) => `${s[1]} ${(s[0] * 100).toFixed(0)}%`).join(',') + ')';
  const S_SPEED = [[0, '#061530'], [0.25, '#0c3f93'], [0.48, '#1879db'], [0.68, '#2cbde8'], [0.85, '#95eaf3'], [1, '#f6fffe']];
  const S_DEPTH = [[0, '#0b1f33'], [0.3, '#14508f'], [0.6, '#2a8fd6'], [0.85, '#8fd3f5'], [1, '#eaf8ff']];
  const S_SHEAR = [[0, '#05101f'], [0.3, '#0b2247'], [0.495, '#2a5fa8'], [0.505, '#c2410c'], [0.7, '#ff8a1f'], [0.88, '#ffd76a'], [1, '#fffbe6']];
  const S_LAND = [[0, '#18261c'], [0.2, '#27351f'], [0.45, '#3f3b27'], [0.7, '#544a3c'], [0.88, '#6e6962'], [1, '#9a9893']];
  const mk = (s) => ramp(s.map((p) => [p[0], hex(p[1])]));
  const SPEED = mk(S_SPEED), DEPTH = mk(S_DEPTH), SHEAR = mk(S_SHEAR), LAND = mk(S_LAND);
  const SED = hex('#f2b84b'), BAR = hex('#e4d9bd'), CUT = hex('#ff8a1f'), GAIN = hex('#35d6a4'), ROCK = hex('#5f6d82');
  const UMAX = 5, HMAX = 4, CREF = 2e-2;

  // ---- 条件を計算に渡す ----
  function apply() {
    sim.setGrain(st.d); sim.feed = st.feed; sim.morfac = st.M; sim.rain = st.rain / 3.6e6; sim.erode = st.erode;
    for (const s of sim.sources) s.Q = st.Q;
    const sea = st.sea <= -5 ? -1e9 : st.sea;
    if (sea !== sim.sea) { sim.sea = sea; sim.fillSea(); }
  }
  function load(key) {
    st.preset = key;
    const P = sim.load(key);
    st.Q = P.Q; st.d = P.d; st.feed = P.feed; st.sea = P.sea < -1e8 ? -5 : P.sea; st.rain = 0;
    apply(); range(); undo = []; linesDirty = true; seedParts(true); syncUI();
  }
  function range() {
    zlo = 1e9; zhi = -1e9;
    for (let i = 0; i < N; i++) { const v = sim.z[i]; if (v < zlo) zlo = v; if (v > zhi) zhi = v; }
    zmin = zlo; if (zlo < -2) zlo = -2;
    const r = zhi - zlo; cint = r > 250 ? 20 : r > 120 ? 10 : r > 50 ? 5 : 2;
  }

  // ---- 描画 ----
  function shade() {
    const z = sim.z, z0 = sim.z0, zr = sim.zr, h = sim.h, u = sim.u, v = sim.v, c = sim.c, th = sim.th;
    const view = st.view, inv = 1 / (zhi - zlo);
    for (let y = 0; y < NY; y++) {
      const ym = y > 0 ? -NX : 0, yp = y < NY - 1 ? NX : 0;
      for (let x = 0; x < NX; x++) {
        const i = y * NX + x, xm = x > 0 ? -1 : 0, xp = x < NX - 1 ? 1 : 0;
        // 陰影: 左上から光を当てる(高さを 3 倍に強調)
        const sx = (z[i + xp] - z[i + xm]) / ((xp - xm) * DX), sy = (z[i + yp] - z[i + ym]) / ((yp - ym) / NX * DX);
        let sh = 0.78 - 2.6 * (sx + sy * 0.8); sh = sh < 0.42 ? 0.42 : sh > 1.5 ? 1.5 : sh;
        let t = (z[i] - zlo) * inv; t = t < 0 ? 0 : t > 1 ? 1 : t;
        const k = (t * 255 | 0) * 3;
        let r = LAND[k], g = LAND[k + 1], b = LAND[k + 2];
        const dz = z[i] - z0[i];
        if (view === 'change') {
          const m = (r + g + b) / 3 * 0.75; r = g = b = m;
          if (dz < -0.05) { const a = Math.min(1, Math.sqrt(-dz / 6)); r += (CUT[0] - r) * a; g += (CUT[1] - g) * a; b += (CUT[2] - b) * a; }
          else if (dz > 0.05) { const a = Math.min(1, Math.sqrt(dz / 6)); r += (GAIN[0] - r) * a; g += (GAIN[1] - g) * a; b += (GAIN[2] - b) * a; }
        } else {
          if (z[i] - zr[i] < 0.25) { r += (ROCK[0] - r) * 0.5; g += (ROCK[1] - g) * 0.5; b += (ROCK[2] - b) * 0.5; }   // 岩が出ている所
          else if (dz > 0.15) { const a = Math.min(0.55, dz * 0.25); r += (BAR[0] - r) * a; g += (BAR[1] - g) * a; b += (BAR[2] - b) * a; } // たまった土砂
        }
        r *= sh; g *= sh; b *= sh;
        const hi = h[i], o = i * 4;
        LC[o] = r; LC[o + 1] = g; LC[o + 2] = b; LC[o + 3] = 255; HT[i] = z[i];
        if (hi > 0.02) {
          let a = hi < 0.3 ? hi / 0.3 : 1, wr, wg, wb;
          if (view === 'depth') { let q = hi / HMAX; q = q > 1 ? 1 : q; const j = (q * 255 | 0) * 3; wr = DEPTH[j]; wg = DEPTH[j + 1]; wb = DEPTH[j + 2]; }
          else if (view === 'shear') {
            const e = th[i]; let q = e < 1 ? 0.5 * e : 0.5 + 0.5 * Math.min(1, (e - 1) / 9);
            const j = (q * 255 | 0) * 3; wr = SHEAR[j]; wg = SHEAR[j + 1]; wb = SHEAR[j + 2];
          } else {
            let q = Math.sqrt(u[i] * u[i] + v[i] * v[i]) / UMAX; q = q > 1 ? 1 : q;
            const j = (q * 255 | 0) * 3; wr = SPEED[j]; wg = SPEED[j + 1]; wb = SPEED[j + 2];
            if (view === 'flow') { let m = Math.sqrt(c[i] / CREF); m = m > 1 ? 0.55 : m * 0.55; wr += (SED[0] - wr) * m; wg += (SED[1] - wg) * m; wb += (SED[2] - wb) * m; }
            else a *= 0.45;
          }
          a *= 0.93;
          WC[o] = wr; WC[o + 1] = wg; WC[o + 2] = wb; WC[o + 3] = a * 255; HW[i] = z[i] + hi;
          r += (wr - r) * a; g += (wg - g) * a; b += (wb - b) * a;
        } else { WC[o + 3] = 0; HW[i] = z[i]; }
        px[o] = r > 255 ? 255 : r; px[o + 1] = g > 255 ? 255 : g; px[o + 2] = b > 255 ? 255 : b; px[o + 3] = 255;
      }
    }
  }
  function render() { shade(); if (st.mode === '3d') draw3d(); else draw2d(); }
  function draw2d() {
    octx.putImageData(img, 0, 0);
    const W = cv.width, H = cv.height;
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(off, 0, 0, W, H);
    if (st.contour) { if (linesDirty || frame % 45 === 0) contours(); ctx.drawImage(lines, 0, 0); }
    if (st.parts) drawParts();
    const sx = W / NX, sy = H / NY;
    // 水源の印
    ctx.lineWidth = Math.max(1.5, W / 700);
    for (const s of sim.sources) {
      ctx.beginPath(); ctx.arc((s.x + 0.5) * sx, (s.y + 0.5) * sy, 3.2 * sx, 0, 6.2832);
      ctx.strokeStyle = '#f6fffe'; ctx.stroke();
      ctx.beginPath(); ctx.arc((s.x + 0.5) * sx, (s.y + 0.5) * sy, 1.1 * sx, 0, 6.2832); ctx.fillStyle = '#f6fffe'; ctx.fill();
    }
    // 筆
    if (hover) { ctx.beginPath(); ctx.arc(hover.x * sx, hover.y * sy, st.brush * sx, 0, 6.2832); ctx.strokeStyle = '#ffffff88'; ctx.setLineDash([4, 4]); ctx.stroke(); ctx.setLineDash([]); }
  }

  // 等高線(格子ごとに線分を求める)
  function contours() {
    linesDirty = false;
    const W = cv.width, H = cv.height, sx = W / NX, sy = H / NY, z = sim.z;
    if (lines.width !== W || lines.height !== H) { lines.width = W; lines.height = H; }
    lctx.clearRect(0, 0, W, H);
    const thin = new Path2D(), bold = new Path2D(), big = cint * 5;
    const pt = [0, 0, 0, 0, 0, 0, 0, 0];
    for (let y = 0; y < NY - 1; y++) for (let x = 0; x < NX - 1; x++) {
      const i = y * NX + x, a = z[i], b = z[i + 1], c = z[i + NX + 1], d = z[i + NX];
      const lo = Math.min(a, b, c, d), hi = Math.max(a, b, c, d);
      for (let L = Math.ceil(lo / cint) * cint; L < hi; L += cint) {
        let n = 0;
        if ((a < L) !== (b < L)) { pt[n++] = x + (L - a) / (b - a); pt[n++] = y; }
        if ((b < L) !== (c < L)) { pt[n++] = x + 1; pt[n++] = y + (L - b) / (c - b); }
        if ((d < L) !== (c < L)) { pt[n++] = x + (L - d) / (c - d); pt[n++] = y + 1; }
        if ((a < L) !== (d < L)) { pt[n++] = x; pt[n++] = y + (L - a) / (d - a); }
        const p = Math.abs(L / big - Math.round(L / big)) < 1e-6 ? bold : thin;
        for (let k = 0; k + 3 < n; k += 4) { p.moveTo((pt[k] + 0.5) * sx, (pt[k + 1] + 0.5) * sy); p.lineTo((pt[k + 2] + 0.5) * sx, (pt[k + 3] + 0.5) * sy); }
      }
    }
    lctx.lineWidth = Math.max(1, W / 1400);
    lctx.strokeStyle = 'rgba(255,255,255,0.11)'; lctx.stroke(thin);
    lctx.strokeStyle = 'rgba(255,255,255,0.26)'; lctx.stroke(bold);
  }

  // ---- 立体表示(WebGL2)。色は上の shade() で作ったものをそのまま使い、高さだけ立体にする ----
  const gcv = $('gl'), GL = gcv.getContext('webgl2', { antialias: true, alpha: false });
  const cam = { yaw: -0.22, pitch: 0.68, dist: 6300, ex: 3, fov: 0.6, eye: [0, 0, 0], f: [0, 1, 0], r: [1, 0, 0], u: [0, 0, 1] };
  const G3 = {};
  const DV = new Float32Array(3 * 24000), DC = new Uint8Array(4 * 24000); let nd = 0;
  function init3d() {
    const gl = GL;
    const sh = (type, src) => { const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, `#version 300 es
      in vec2 aXY; in float aH; in vec4 aCol; uniform mat4 uM; uniform vec3 uS; out vec4 vC; out float vH;
      void main() { vC = aCol; vH = aH; gl_Position = uM * vec4(aXY.x * uS.x, (uS.y - aXY.y) * uS.x, aH * uS.z, 1.0); }`));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, `#version 300 es
      precision highp float; in vec4 vC; in float vH; uniform vec2 uC; out vec4 o;
      float line(float f) { float w = fwidth(f); return (1.0 - smoothstep(0.0, 1.4 * w, abs(fract(f + 0.5) - 0.5))) * (1.0 - smoothstep(0.25, 0.6, w)); }
      void main() { vec3 c = vC.rgb; if (uC.x > 0.0) { float f = vH / uC.x; c = mix(c, vec3(1.0), max(line(f) * 0.13, line(f / 5.0) * 0.3)); } o = vec4(c, vC.a); }`));
    gl.bindAttribLocation(prog, 0, 'aXY'); gl.bindAttribLocation(prog, 1, 'aH'); gl.bindAttribLocation(prog, 2, 'aCol');
    gl.linkProgram(prog); if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    G3.prog = prog; G3.uM = gl.getUniformLocation(prog, 'uM'); G3.uS = gl.getUniformLocation(prog, 'uS'); G3.uC = gl.getUniformLocation(prog, 'uC');
    const xy = new Float32Array(N * 2), idx = new Uint16Array((NX - 1) * (NY - 1) * 6);
    for (let y = 0, k = 0; y < NY; y++) for (let x = 0; x < NX; x++) { xy[k++] = x; xy[k++] = y; }
    for (let y = 0, k = 0; y < NY - 1; y++) for (let x = 0; x < NX - 1; x++) { const i = y * NX + x; idx[k++] = i; idx[k++] = i + NX; idx[k++] = i + 1; idx[k++] = i + 1; idx[k++] = i + NX; idx[k++] = i + NX + 1; }
    const buf = (data, usage, target) => { const b = gl.createBuffer(); gl.bindBuffer(target || gl.ARRAY_BUFFER, b); gl.bufferData(target || gl.ARRAY_BUFFER, data, usage); return b; };
    const bxy = buf(xy, gl.STATIC_DRAW); G3.n = idx.length;
    const grid = (hArr, cArr) => {
      const va = gl.createVertexArray(); gl.bindVertexArray(va);
      gl.bindBuffer(gl.ARRAY_BUFFER, bxy); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const bh = buf(hArr, gl.DYNAMIC_DRAW); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 0, 0);
      const bc = buf(cArr, gl.DYNAMIC_DRAW); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 0, 0);
      buf(idx, gl.STATIC_DRAW, gl.ELEMENT_ARRAY_BUFFER);
      return { va, bh, bc };
    };
    G3.land = grid(HT, LC); G3.water = grid(HW, WC);
    G3.vd = gl.createVertexArray(); gl.bindVertexArray(G3.vd);
    G3.bdv = buf(DV, gl.DYNAMIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 12, 0); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 12, 8);
    G3.bdc = buf(DC, gl.DYNAMIC_DRAW); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.bindVertexArray(null);
  }
  // 視点: 地図の中心のまわりを回る。投影 × 視野変換の行列を返し、向きを cam に残す(筆の位置を求めるのに使う)
  function camera(asp) {
    const ex = cam.ex, tx = (NX - 1) * DX / 2, ty = (NY - 1) * DX / 2, tz = (zlo + 0.25 * (zhi - zlo)) * ex;
    const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch), sy = Math.sin(cam.yaw), cy = Math.cos(cam.yaw);
    const e = cam.eye = [tx + cam.dist * cp * sy, ty - cam.dist * cp * cy, tz + cam.dist * sp];
    const f = cam.f = [-cp * sy, cp * cy, -sp], r = cam.r = [cy, sy, 0], u = cam.u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
    const t = 1 / Math.tan(cam.fov / 2), near = 60, far = 40000, a = (far + near) / (near - far), b = 2 * far * near / (near - far);
    const dot = (p) => p[0] * e[0] + p[1] * e[1] + p[2] * e[2], m = new Float32Array(16);
    // 視野変換の行(右, 上, −前)に投影を掛けたもの(列優先)
    const rows = [[r[0], r[1], r[2], -dot(r)], [u[0], u[1], u[2], -dot(u)], [-f[0], -f[1], -f[2], dot(f)]];
    for (let c = 0; c < 4; c++) { m[c * 4] = t / asp * rows[0][c]; m[c * 4 + 1] = t * rows[1][c]; m[c * 4 + 2] = a * rows[2][c] + (c === 3 ? b : 0); m[c * 4 + 3] = -rows[2][c]; }
    return m;
  }
  const surf = (x, y) => HW[Math.min(NY - 1, Math.max(0, Math.round(y))) * NX + Math.min(NX - 1, Math.max(0, Math.round(x)))];
  function vert(x, y, hgt, r, g, b, a) { if (nd >= 24000) return; DV[nd * 3] = x; DV[nd * 3 + 1] = y; DV[nd * 3 + 2] = hgt; DC[nd * 4] = r; DC[nd * 4 + 1] = g; DC[nd * 4 + 2] = b; DC[nd * 4 + 3] = a; nd++; }
  function flush(mode) {
    const gl = GL; if (!nd) return;
    gl.bindVertexArray(G3.vd);
    gl.bindBuffer(gl.ARRAY_BUFFER, G3.bdv); gl.bufferSubData(gl.ARRAY_BUFFER, 0, DV, 0, nd * 3);
    gl.bindBuffer(gl.ARRAY_BUFFER, G3.bdc); gl.bufferSubData(gl.ARRAY_BUFFER, 0, DC, 0, nd * 4);
    gl.drawArrays(mode, 0, nd); nd = 0;
  }
  // 模型の側面(地面の断面と、端に接している水の断面)
  function skirt(water) {
    const base = zmin - 0.08 * (zhi - zmin) - 4;
    const edge = (i, j, k) => {
      const xi = i % NX, yi = (i / NX) | 0, xj = j % NX, yj = (j / NX) | 0;
      if (water) {
        if (WC[i * 4 + 3] === 0 && WC[j * 4 + 3] === 0) return;
        const c = WC[i * 4 + 3] ? i * 4 : j * 4, r = WC[c] * 0.8, g = WC[c + 1] * 0.8, b = WC[c + 2] * 0.8;
        vert(xi, yi, HW[i], r, g, b, 200); vert(xj, yj, HW[j], r, g, b, 200); vert(xj, yj, HT[j], r, g, b, 200);
        vert(xi, yi, HW[i], r, g, b, 200); vert(xj, yj, HT[j], r, g, b, 200); vert(xi, yi, HT[i], r, g, b, 200);
      } else {
        const r = 58 * k, g = 50 * k, b = 40 * k;
        vert(xi, yi, HT[i], r, g, b, 255); vert(xj, yj, HT[j], r, g, b, 255); vert(xj, yj, base, r * 0.5, g * 0.5, b * 0.5, 255);
        vert(xi, yi, HT[i], r, g, b, 255); vert(xj, yj, base, r * 0.5, g * 0.5, b * 0.5, 255); vert(xi, yi, base, r * 0.5, g * 0.5, b * 0.5, 255);
      }
    };
    for (let x = 0; x < NX - 1; x++) { edge(x, x + 1, 0.55); edge((NY - 1) * NX + x, (NY - 1) * NX + x + 1, 1); }
    for (let y = 0; y < NY - 1; y++) { edge(y * NX, (y + 1) * NX, 0.7); edge(y * NX + NX - 1, (y + 1) * NX + NX - 1, 0.85); }
  }
  function draw3d() {
    const gl = GL, W = gcv.width, H = gcv.height;
    gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(G3.prog); gl.uniformMatrix4fv(G3.uM, false, camera(W / H)); gl.uniform3f(G3.uS, DX, NY - 1, cam.ex);
    gl.enable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.depthMask(true);
    const grid = (m, hArr, cArr) => {
      gl.bindVertexArray(m.va);
      gl.bindBuffer(gl.ARRAY_BUFFER, m.bh); gl.bufferSubData(gl.ARRAY_BUFFER, 0, hArr);
      gl.bindBuffer(gl.ARRAY_BUFFER, m.bc); gl.bufferSubData(gl.ARRAY_BUFFER, 0, cArr);
      gl.drawElements(gl.TRIANGLES, G3.n, gl.UNSIGNED_SHORT, 0);
    };
    gl.uniform2f(G3.uC, st.contour ? cint : 0, 0); grid(G3.land, HT, LC);
    gl.uniform2f(G3.uC, 0, 0); skirt(false); flush(gl.TRIANGLES);
    // 水(半透明)
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-1, -2);
    grid(G3.water, HW, WC); skirt(true); flush(gl.TRIANGLES);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    // 線: 流れの粒、水源、筆
    const lift = 1.2 / cam.ex + 0.3;
    if (st.parts) for (let k = 0; k < NP * 5; k += 5) {
      if (P[k + 4] <= 0) continue;
      const hgt = surf(P[k], P[k + 1]) + lift;
      vert(P[k + 2], P[k + 3], hgt, 246, 255, 254, 150); vert(P[k], P[k + 1], hgt, 246, 255, 254, 150);
    }
    const ring = (cx, cy, R, a) => { for (let k = 0; k < 40; k++) for (let e = 0; e < 2; e++) { const t = (k + e) / 40 * 6.2832, x = cx + R * Math.cos(t), y = cy + R * Math.sin(t); vert(x, y, surf(x, y) + lift * 2, 255, 255, 255, a); } };
    for (const s of sim.sources) { const z0 = surf(s.x, s.y); vert(s.x, s.y, z0, 255, 255, 255, 255); vert(s.x, s.y, z0 + 260 / cam.ex, 255, 255, 255, 255); ring(s.x, s.y, 3, 230); }
    if (hover && st.tool !== 'view') ring(hover.x - 0.5, hover.y - 0.5, st.brush, 150);
    flush(gl.LINES);
    gl.depthMask(true); gl.bindVertexArray(null);
  }
  // 画面上の点から視線をのばし、地表(水面)と交わる格子を求める
  function pick(ev) {
    const b = gcv.getBoundingClientRect(), px_ = ((ev.clientX - b.left) / b.width) * 2 - 1, py = 1 - ((ev.clientY - b.top) / b.height) * 2;
    const t = Math.tan(cam.fov / 2), a = t * b.width / b.height, e = cam.eye;
    const d = [0, 1, 2].map((k) => cam.f[k] + cam.r[k] * px_ * a + cam.u[k] * py * t), L = Math.hypot(d[0], d[1], d[2]);
    for (let s = 200; s < 30000; s += 8) {
      const X = e[0] + d[0] / L * s, Y = e[1] + d[1] / L * s, Z = e[2] + d[2] / L * s, cx = X / DX, cy = NY - 1 - Y / DX;
      if (cx < 0 || cy < 0 || cx > NX - 1 || cy > NY - 1) continue;
      if (Z <= HW[Math.round(cy) * NX + Math.round(cx)] * cam.ex) return { x: cx + 0.5, y: cy + 0.5 };
    }
    return null;
  }
  function setMode(m) {
    if (m === '3d' && !G3.prog) m = '2d';
    st.mode = m; cv.style.display = m === '3d' ? 'none' : ''; gcv.style.display = m === '3d' ? '' : 'none';
    if (m === '3d' && st.tool !== 'view') st.tool = 'view'; else if (m === '2d' && st.tool === 'view') st.tool = 'up';
    hover = null; resize(); syncUI();
  }

  // ---- 流れに乗る粒(流れの向きを見せるためのもの。計算には関係しない)----
  const NP = 1400, P = new Float32Array(NP * 5);    // x, y, 前の x, 前の y, 残り寿命
  function spawn(k) {
    for (let t = 0; t < 12; t++) {
      const x = Math.random() * (NX - 1), y = Math.random() * (NY - 1), i = (y | 0) * NX + (x | 0);
      if (sim.h[i] > 0.08 && sim.u[i] * sim.u[i] + sim.v[i] * sim.v[i] > 0.04) { P[k] = P[k + 2] = x; P[k + 1] = P[k + 3] = y; P[k + 4] = 40 + Math.random() * 80; return; }
    }
    P[k + 4] = -1;
  }
  function seedParts(clear) { for (let k = 0; k < NP * 5; k += 5) { if (clear) P[k + 4] = -1; } }
  function moveParts(dtSim) {
    const u = sim.u, v = sim.v, h = sim.h, n = Math.max(1, Math.min(6, Math.ceil(dtSim * 5 / DX))), dt = Math.min(dtSim, 6) / n / DX;
    for (let k = 0; k < NP * 5; k += 5) {
      if (P[k + 4] <= 0) { if (Math.random() < 0.08) spawn(k); continue; }
      let x = P[k], y = P[k + 1]; P[k + 2] = x; P[k + 3] = y;
      for (let s = 0; s < n; s++) {
        const i = (y | 0) * NX + (x | 0);
        if (!(h[i] > 0.05)) { P[k + 4] = 0; break; }
        x += u[i] * dt; y += v[i] * dt;
        if (x < 0 || y < 0 || x >= NX - 1 || y >= NY - 1) { P[k + 4] = 0; break; }
      }
      P[k] = x; P[k + 1] = y; P[k + 4] -= 1;
    }
  }
  function drawParts() {
    const sx = cv.width / NX, sy = cv.height / NY;
    ctx.beginPath();
    for (let k = 0; k < NP * 5; k += 5) {
      if (P[k + 4] <= 0) continue;
      ctx.moveTo((P[k + 2] + 0.5) * sx, (P[k + 3] + 0.5) * sy); ctx.lineTo((P[k] + 0.5) * sx, (P[k + 1] + 0.5) * sy);
    }
    ctx.strokeStyle = 'rgba(246,255,254,0.5)'; ctx.lineWidth = Math.max(1, cv.width / 1100); ctx.lineCap = 'round'; ctx.stroke();
  }

  // ---- 川の縦断面図 ----
  const pc = $('prof'), pctx = pc.getContext('2d');
  // 水源から、流量の大きい格子をたどって下る
  function trace() {
    const s0 = sim.sources[0]; if (!s0) return null;
    const h = sim.h, hu = sim.hu, hv = sim.hv, seen = new Uint8Array(N), path = [], dist = [];
    let x = s0.x | 0, y = s0.y | 0, d = 0;
    for (let k = 0; k < 1600; k++) {
      const i = y * NX + x; seen[i] = 1; path.push(i); dist.push(d);
      if (x <= 0 || y <= 0 || x >= NX - 1 || y >= NY - 1) break;
      if (sim.sea > -1e8 && sim.z[i] < sim.sea - 2.5 && k > 5) break;        // 海に出た
      const qx = hu[i], qy = hv[i], qm = Math.hypot(qx, qy) + 1e-9;
      let best = -1, bs = 0, bx = 0, by = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dxx = -1; dxx <= 1; dxx++) {
        if (!dxx && !dy) continue;
        const j = i + dy * NX + dxx; if (seen[j] || h[j] < 0.03) continue;
        const cos = (qx * dxx + qy * dy) / (qm * Math.hypot(dxx, dy));
        if (cos < -0.3) continue;
        const sc = (Math.hypot(hu[j], hv[j]) + 0.02) * (1.2 + cos);
        if (sc > bs) { bs = sc; best = j; bx = dxx; by = dy; }
      }
      if (best < 0) break;
      d += DX * Math.hypot(bx, by); x += bx; y += by;
    }
    return path.length > 8 ? { path, dist } : null;
  }
  const slope = (s) => s <= 1e-5 ? 'ほぼ水平' : s >= 0.1 ? `1/${(1 / s).toFixed(1)}` : `1/${Math.round(1 / s)}`;
  function profile() {
    const W = pc.width, H = pc.height, r = W / pc.clientWidth, t = trace();
    pctx.clearRect(0, 0, W, H);
    pctx.font = `${12 * r}px Inter, sans-serif`; pctx.textBaseline = 'middle';
    if (!t) { pctx.fillStyle = '#8d99a8'; pctx.fillText('水源から流れ出すと、川に沿った断面を表示します。', 12 * r, H / 2); $('prof-l').textContent = ''; return; }
    const { path, dist } = t, n = path.length, L = dist[n - 1], z = sim.z, z0 = sim.z0, h = sim.h;
    let lo = 1e9, hi = -1e9;
    for (const i of path) { lo = Math.min(lo, z[i], z0[i]); hi = Math.max(hi, z[i] + h[i], z0[i]); }
    if (sim.sea > -1e8) hi = Math.max(hi, sim.sea);
    const pad = (hi - lo) * 0.08 + 0.5; lo -= pad; hi += pad;
    const x0 = 44 * r, x1 = W - 10 * r, y0 = 10 * r, y1 = H - 22 * r;
    const X = (d) => x0 + (x1 - x0) * d / L, Y = (v) => y1 - (y1 - y0) * (v - lo) / (hi - lo);
    // 目盛り
    pctx.fillStyle = '#8d99a8'; pctx.strokeStyle = '#ffffff14'; pctx.lineWidth = r;
    const stepZ = [1, 2, 5, 10, 20, 50, 100].find((s) => (hi - lo) / s <= 5) || 100;
    pctx.textAlign = 'right';
    for (let v = Math.ceil(lo / stepZ) * stepZ; v <= hi; v += stepZ) { pctx.beginPath(); pctx.moveTo(x0, Y(v)); pctx.lineTo(x1, Y(v)); pctx.stroke(); pctx.fillText(v + ' m', x0 - 6 * r, Y(v)); }
    pctx.textAlign = 'center';
    const stepX = [200, 500, 1000, 2000].find((s) => L / s <= 6) || 2000;
    for (let d = 0; d <= L; d += stepX) pctx.fillText((d / 1000).toFixed(d % 1000 ? 1 : 0) + ' km', X(d), H - 9 * r);
    // 水
    pctx.beginPath(); pctx.moveTo(X(0), Y(z[path[0]]));
    for (let k = 0; k < n; k++) pctx.lineTo(X(dist[k]), Y(z[path[k]] + h[path[k]]));
    for (let k = n - 1; k >= 0; k--) pctx.lineTo(X(dist[k]), Y(z[path[k]]));
    pctx.fillStyle = '#1879db'; pctx.fill();
    // 川底
    pctx.beginPath(); pctx.moveTo(X(0), y1);
    for (let k = 0; k < n; k++) pctx.lineTo(X(dist[k]), Y(z[path[k]]));
    pctx.lineTo(X(L), y1); pctx.closePath(); pctx.fillStyle = '#4a4233'; pctx.fill();
    // 最初の川底
    pctx.beginPath();
    for (let k = 0; k < n; k++) { const px_ = X(dist[k]), py = Y(z0[path[k]]); if (k) pctx.lineTo(px_, py); else pctx.moveTo(px_, py); }
    pctx.setLineDash([4 * r, 3 * r]); pctx.strokeStyle = '#e7edf3aa'; pctx.lineWidth = 1.2 * r; pctx.stroke(); pctx.setLineDash([]);
    pctx.beginPath();
    for (let k = 0; k < n; k++) { const px_ = X(dist[k]), py = Y(z[path[k]] + h[path[k]]); if (k) pctx.lineTo(px_, py); else pctx.moveTo(px_, py); }
    pctx.strokeStyle = '#95eaf3'; pctx.lineWidth = 1.5 * r; pctx.stroke();
    // 区間ごとの勾配
    const seg = (a, b) => { const ka = Math.round(a * (n - 1)), kb = Math.round(b * (n - 1)); return (z[path[ka]] - z[path[kb]]) / Math.max(DX, dist[kb] - dist[ka]); };
    $('prof-l').textContent = `川の長さ ${(L / 1000).toFixed(2)} km、落差 ${(z[path[0]] - z[path[n - 1]]).toFixed(0)} m。川底の勾配は 上流 ${slope(seg(0, 1 / 3))}、中流 ${slope(seg(1 / 3, 2 / 3))}、下流 ${slope(seg(2 / 3, 1))}(1/100 は 100 m 進んで 1 m 下がる傾き)。`;
  }

  // ---- 統計・表示 ----
  const fmt = (v) => v >= 1e6 ? (v / 1e6).toFixed(2) + ' 百万 m³' : v >= 1e4 ? (v / 1e4).toFixed(1) + ' 万 m³' : v.toFixed(0) + ' m³';
  const dur = (s) => s >= 86400 * 365 ? (s / 86400 / 365).toFixed(1) + ' 年' : s >= 86400 * 2 ? (s / 86400).toFixed(1) + ' 日' : s >= 3600 ? (s / 3600).toFixed(1) + ' 時間' : (s / 60).toFixed(0) + ' 分';
  function stats() {
    const t = sim.totals(), M = sim.morfac;
    $('time').textContent = dur(sim.time);
    $('time-l').textContent = st.erode ? `地形は ${M} 倍の早回し(${dur(sim.time * M)}分)` : '地形の変化は止めています';
    let q = 0; for (const s of sim.sources) q += s.Q;
    const rainQ = sim.rain * N * DX * DX;
    $('q').textContent = (q + rainQ).toFixed(0) + ' m³/s';
    $('q-l').textContent = (rainQ > 0 ? `うち雨 ${rainQ.toFixed(0)}。` : '') + `外へ出る量 ${sim.qOut.toFixed(0)} m³/s`;
    $('ero').textContent = fmt(t.eroded);
    $('dep').textContent = fmt(t.deposited);
    const err = Math.abs(-t.dz / M + sim.sIn - t.susp - sim.sOut);
    $('ero-l').textContent = `海や地図の外へ出た量 ${fmt(sim.sOut * M)}`;
    $('dep-l').textContent = `上流から入った量 ${fmt(sim.sIn * M)}。収支の誤差 ${(err * M).toExponential(0)} m³`;
  }
  function probe() {
    const el = $('probe');
    if (!hover) { el.textContent = '地図の上にポインタを置くと、その地点の標高・水深・流速・勾配を表示します。'; return; }
    const x = Math.min(NX - 2, Math.max(1, hover.x | 0)), y = Math.min(NY - 2, Math.max(1, hover.y | 0)), i = y * NX + x;
    const z = sim.z, h = sim.h, hi = h[i];
    const wet = hi > 0.02, e = (j) => z[j] + (wet && h[j] > 0.02 ? h[j] : 0);
    const s = Math.hypot(e(i + 1) - e(i - 1), e(i + NX) - e(i - NX)) / (2 * DX);
    let t = `標高 ${z[i].toFixed(1)} m`;
    if (wet) {
      const sp = Math.hypot(sim.u[i], sim.v[i]), fr = sp / Math.sqrt(G * hi), th = sim.th[i];
      t += ` ・ 水深 ${hi.toFixed(2)} m ・ 流速 ${sp.toFixed(2)} m/s ・ 水面の勾配 ${slope(s)} ・ フルード数 ${fr.toFixed(2)}(${fr > 1 ? '射流' : '常流'})`;
      t += ` ・ 掃流力 限界の ${th.toFixed(2)} 倍(${th > 1 ? '川底の粒が動く' : '粒は動かない'})`;
    } else t += ` ・ 地面の勾配 ${slope(s)}(${(Math.atan(s) * 57.2958).toFixed(1)}°) ・ 水なし`;
    const dz = z[i] - sim.z0[i];
    if (Math.abs(dz) > 0.05) t += ` ・ ${dz < 0 ? '侵食' : '堆積'} ${Math.abs(dz).toFixed(1)} m`;
    if (z[i] - sim.zr[i] < 0.25) t += ' ・ 岩';
    el.textContent = t;
  }
  const LEG = {
    flow: ['流速(m/s)。黄色みは運ばれている土砂', S_SPEED, ['0', '1', '2', '3', '4', '5 以上']],
    depth: ['水深(m)', S_DEPTH, ['0', '1', '2', '3', '4 以上']],
    shear: ['掃流力 ÷ 限界掃流力(1 を超えると川底の粒が動く)', S_SHEAR, ['0', '0.5', '1', '5', '10 以上']],
    change: ['地形の変化', [[0, '#ff8a1f'], [0.45, '#55504a'], [0.55, '#55504a'], [1, '#35d6a4']], ['侵食 6 m', '', '変化なし', '', '堆積 6 m']]
  };
  function legend() {
    const L = LEG[st.view];
    $('leg-t').textContent = L[0]; $('leg-bar').style.background = css(L[1]);
    $('leg-k').innerHTML = L[2].map((s) => `<span>${s}</span>`).join('');
  }

  // ---- 操作 ----
  function snapshot() {
    undo.push({ z: sim.z.slice(), zr: sim.zr.slice(), z0: sim.z0.slice(), h: sim.h.slice(), hu: sim.hu.slice(), hv: sim.hv.slice(), hc: sim.hc.slice(),
      src: sim.sources.map((s) => ({ ...s })), b: [sim.wIn, sim.wOut, sim.sIn, sim.sOut, sim.time] });
    if (undo.length > 8) undo.shift();
  }
  function restore() {
    const s = undo.pop(); if (!s) return;
    sim.z.set(s.z); sim.zr.set(s.zr); sim.z0.set(s.z0); sim.h.set(s.h); sim.hu.set(s.hu); sim.hv.set(s.hv); sim.hc.set(s.hc);
    sim.sources = s.src; [sim.wIn, sim.wOut, sim.sIn, sim.sOut, sim.time] = s.b; linesDirty = true;
  }
  // 筆: 盛る・掘る・岩にする・土にする
  function paint(cx, cy) {
    const R = st.brush, z = sim.z, z0 = sim.z0, zr = sim.zr, tool = st.tool, amt = 0.22 + R * 0.03;
    for (let y = Math.max(0, Math.floor(cy - R)); y <= Math.min(NY - 1, Math.ceil(cy + R)); y++)
      for (let x = Math.max(0, Math.floor(cx - R)); x <= Math.min(NX - 1, Math.ceil(cx + R)); x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / R; if (d >= 1) continue;
        const i = y * NX + x, w = Math.cos(d * Math.PI / 2) ** 2;
        if (tool === 'up') { z[i] += amt * w; z0[i] += amt * w; }
        else if (tool === 'down') { z[i] -= amt * w; z0[i] -= amt * w; if (zr[i] > z[i]) zr[i] = z[i]; }
        else if (tool === 'rock') { if (d < 0.85) zr[i] = z[i]; }
        else if (tool === 'soil') { if (d < 0.85) zr[i] = Math.min(zr[i], z[i] - 30); }
      }
    linesDirty = true;
  }
  function toCell(ev) { const r = cv.getBoundingClientRect(); return { x: (ev.clientX - r.left) / r.width * NX, y: (ev.clientY - r.top) / r.height * NY }; }
  const locate = (ev) => st.mode === '3d' ? pick(ev) : toCell(ev);
  const pts = new Map(); let orbit = null, pinch = 0;
  const turn = (dx, dy) => { cam.yaw -= dx * 0.006; cam.pitch = Math.min(1.5, Math.max(0.12, cam.pitch + dy * 0.005)); };
  function down(ev) {
    ev.currentTarget.setPointerCapture(ev.pointerId); pts.set(ev.pointerId, [ev.clientX, ev.clientY]); ev.preventDefault();
    // 立体表示では「視点」の道具・右ボタン・2 本指で視点を動かす
    if (st.mode === '3d' && (st.tool === 'view' || ev.button !== 0 || pts.size > 1)) { ptr = null; orbit = [ev.clientX, ev.clientY]; pinch = 0; return; }
    const c = locate(ev); hover = c; if (!c) return;
    snapshot();
    if (st.tool === 'source') {
      const k = sim.sources.findIndex((s) => Math.hypot(s.x + 0.5 - c.x, s.y + 0.5 - c.y) < 4);
      if (k >= 0) sim.sources.splice(k, 1);
      else if (sim.sources.length < 6) sim.sources.push({ x: Math.min(NX - 3, Math.max(2, c.x | 0)), y: Math.min(NY - 3, Math.max(2, c.y | 0)), r: 1.5, Q: st.Q });
    } else ptr = c;
  }
  function move(ev) {
    if (pts.has(ev.pointerId)) pts.set(ev.pointerId, [ev.clientX, ev.clientY]);
    if (orbit) {
      if (pts.size >= 2) {
        const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]), mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
        if (pinch) { cam.dist = Math.min(14000, Math.max(900, cam.dist * pinch / Math.max(d, 1))); turn(mx - orbit[0], my - orbit[1]); }
        pinch = d; orbit = [mx, my];
      } else { turn(ev.clientX - orbit[0], ev.clientY - orbit[1]); orbit = [ev.clientX, ev.clientY]; }
      return;
    }
    const c = locate(ev); hover = c; if (ptr && c) ptr = c;
  }
  function end(ev) {
    pts.delete(ev.pointerId);
    if (!pts.size) { ptr = null; orbit = null; } else if (orbit) { const a = [...pts.values()][0]; orbit = [a[0], a[1]]; pinch = 0; }
  }
  for (const el of [cv, gcv]) {
    el.addEventListener('pointerdown', down); el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end); el.addEventListener('pointercancel', (ev) => { end(ev); hover = null; });
    el.addEventListener('pointerleave', (ev) => { if (ev.pointerType === 'mouse') hover = null; });
    el.addEventListener('contextmenu', (ev) => ev.preventDefault());
  }
  gcv.addEventListener('wheel', (ev) => { ev.preventDefault(); cam.dist = Math.min(14000, Math.max(900, cam.dist * Math.exp(ev.deltaY * 0.0012))); }, { passive: false });

  const dLog = (v) => 0.5e-3 * Math.pow(256, v / 100), dInv = (d) => Math.round(100 * Math.log(d / 0.5e-3) / Math.log(256));
  const dTxt = (d) => { const mm = d * 1e3; return (mm < 2 ? mm.toFixed(1) + ' mm(砂)' : mm < 64 ? mm.toFixed(0) + ' mm(礫)' : mm.toFixed(0) + ' mm(大きな礫)'); };
  function syncUI() {
    $('qs').value = st.Q; $('qs-v').textContent = st.Q + ' m³/s';
    $('rain').value = st.rain; $('rain-v').textContent = st.rain ? st.rain + ' mm/時' : 'なし';
    $('d').value = dInv(st.d); $('d-v').textContent = dTxt(st.d);
    $('feed').value = Math.round(st.feed * 4000); $('feed-v').textContent = st.feed ? `水 1 m³ に ${(st.feed * 1000).toFixed(2)} L` : 'なし';
    $('m').value = MS.indexOf(st.M); $('m-v').textContent = '×' + st.M;
    $('sea').value = st.sea; $('sea-v').textContent = st.sea <= -5 ? 'なし' : st.sea + ' m';
    $('brush').value = st.brush; $('brush-v').textContent = (st.brush * 2 * DX) + ' m';
    for (const b of document.querySelectorAll('#presets button')) b.setAttribute('aria-pressed', b.dataset.p === st.preset);
    for (const b of document.querySelectorAll('#tool button')) b.setAttribute('aria-pressed', b.dataset.v === st.tool);
    for (const b of document.querySelectorAll('#view button')) b.setAttribute('aria-pressed', b.dataset.v === st.view);
    for (const b of document.querySelectorAll('#mode button')) b.setAttribute('aria-pressed', b.dataset.v === st.mode);
    $('ex').value = cam.ex; $('ex-v').textContent = '×' + cam.ex; $('ex').disabled = st.mode !== '3d';
    document.querySelector('#tool button[data-v=view]').disabled = st.mode !== '3d';
    $('ax-l').textContent = st.mode === '3d' ? '白い柱と輪が水源' : '白い丸が水源';
    $('ax-r').textContent = st.mode === '3d' ? (st.tool === 'view' ? 'ドラッグで回転、ホイール・ピンチで拡大' : 'ドラッグで地形を作る(右ドラッグ・2 本指で回転)') : 'ドラッグで地形を作る';
    $('hint').textContent = HINT[st.preset];
    const g = grain(st.d);
    $('grain-l').textContent = `この粒が動き出す掃流力 ${g.tauC.toFixed(1)} Pa、沈む速さ ${(g.ws * 100).toFixed(0)} cm/s`;
    legend();
  }
  const HINT = {
    sea: '急な山地では川底が削られて谷が深くなり、勾配がゆるむ平野と河口に土砂がたまります。海面の高さを変えると、たまる場所が動きます。',
    fan: '岩の谷から平野に出ると、流れが広がって浅く遅くなり、礫を落とします。水路が埋まるたびに流れが向きを変え、扇形に積もります。',
    fall: '硬い岩の帯(青みがかった灰色)が段差を守り、その下流は深く掘られます。「土」の筆で岩を土に変えると、段差が上流へ後退します。',
    lake: '川が湖に入ると流れが止まり、土砂は入口にたまります(三角州)。出口の土の高まりが削られると、湖の水位が下がります。',
    plane: '傾いた平らな地面です。筆で山や谷やくぼ地を作り、水源を置いて、流れと地形の変わり方を試してください。'
  };
  const on = (id, f) => $(id).addEventListener('input', (e) => { f(+e.target.value); apply(); syncUI(); });
  on('qs', (v) => { st.Q = v; }); on('rain', (v) => { st.rain = v; }); on('d', (v) => { st.d = dLog(v); });
  on('feed', (v) => { st.feed = v / 4000; }); on('m', (v) => { st.M = MS[v]; }); on('sea', (v) => { st.sea = v; });
  on('brush', (v) => { st.brush = v; });
  $('presets').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) load(b.dataset.p); });
  $('tool').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { st.tool = b.dataset.v; syncUI(); } });
  $('mode').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.v); });
  on('ex', (v) => { cam.ex = v; });
  $('view').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { st.view = b.dataset.v; syncUI(); } });
  $('contour').addEventListener('change', (e) => { st.contour = e.target.checked; linesDirty = true; });
  $('parts').addEventListener('change', (e) => { st.parts = e.target.checked; });
  $('erode').addEventListener('change', (e) => { st.erode = e.target.checked; apply(); });
  $('pause').addEventListener('click', () => { st.paused = !st.paused; $('pause').setAttribute('aria-pressed', st.paused); $('pause').textContent = st.paused ? '再開' : '一時停止'; });
  $('undo').addEventListener('click', restore);
  $('rewind').addEventListener('click', () => { const keep = { ...st }; load(st.preset); Object.assign(st, { Q: keep.Q, d: keep.d, feed: keep.feed, rain: keep.rain, sea: keep.sea }); apply(); syncUI(); });
  $('drain').addEventListener('click', () => { snapshot(); sim.dry(); sim.fillSea(); });

  // ---- 大きさ ----
  function resize() {
    const r = Math.min(2, window.devicePixelRatio || 1);
    const el = st.mode === '3d' ? gcv : cv, w = Math.round(el.clientWidth * r);
    if (w && el.width !== w) { el.width = w; el.height = Math.round(w * NY / NX); linesDirty = true; }
    const pw = Math.round(pc.clientWidth * r);
    if (pw && pc.width !== pw) { pc.width = pw; pc.height = Math.round(pc.clientHeight * r); }
  }
  new ResizeObserver(resize).observe($('tank')); new ResizeObserver(resize).observe(pc);

  // ---- ループ: 1 コマ約 9 ms の範囲でできるだけ先へ進める ----
  let last = performance.now(), cost = 1.2, acc = 0, shown = 0;
  function tick(now) {
    const real = Math.min(0.1, (now - last) / 1000); last = now; frame++;
    let adv = 0;
    if (!st.paused && !document.hidden) {
      if (ptr && st.tool !== 'source') paint(ptr.x, ptr.y);
      const n = Math.max(1, Math.min(14, Math.floor(9 / cost))), t0 = performance.now();
      for (let k = 0; k < n; k++) { sim.step(); adv += sim.dt; }
      cost += ((performance.now() - t0) / n - cost) * 0.1;
      if (st.parts) moveParts(adv);
    } else if (ptr && st.tool !== 'source') paint(ptr.x, ptr.y);
    acc += adv; shown += real;
    if (shown > 0.5) { simRate = acc / shown; acc = 0; shown = 0; $('perf').textContent = st.paused ? '停止中' : `実時間の ${simRate.toFixed(0)} 倍の速さ`; }
    render();
    if (frame % 12 === 0) { stats(); probe(); }
    if (frame % 20 === 1) profile();
    requestAnimationFrame(tick);
  }
  window.__terrain = { sim, st, cam, load, render, profile, stats, apply, setMode };
  // 立体表示が使えない環境では、真上からの表示だけにする
  try { if (!GL) throw new Error('no webgl2'); init3d(); } catch (e) { G3.prog = null; document.querySelector('#mode button[data-v="3d"]').disabled = true; }
  gcv.style.display = 'none';
  resize(); load('sea'); setMode(G3.prog ? '3d' : '2d'); requestAnimationFrame(tick);
})();
