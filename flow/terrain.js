// 標高のある地形の上を流れる水と、その水による侵食・運搬・堆積。
//  - 流れ: 浅水方程式を有限体積法で解く(HLL 近似リーマン解法 + 静水圧再構成。Audusse ほか 2004 を
//          Chen & Noelle 2017 の方法で急な斜面にも使えるようにしたもの)。
//          乾いた地面・急流・跳水・静かな湖を、同じ式で扱える
//  - 土砂: 流れが運べる量(Meyer-Peter & Müller 1948 の流砂量式)と実際の濃度の差で、川底が削れたり積もったりする
//  - 斜面: 安息角より急になった土の斜面は崩れる
// 単位はすべて SI(m, s)。
(function (root) {
  'use strict';
  var G = 9.81, RHO = 1000, RHOS = 2650, NUW = 1.0e-6;

  // 粒径 d [m] の性質
  function grain(d) {
    var s = RHOS / RHO;
    var Dstar = d * Math.cbrt(G * (s - 1) / (NUW * NUW));                             // 無次元粒径
    var thetaC = 0.30 / (1 + 1.2 * Dstar) + 0.055 * (1 - Math.exp(-0.020 * Dstar));   // 限界シールズ数 (Soulsby & Whitehouse 1997)
    var ws = NUW / d * (Math.sqrt(10.36 * 10.36 + 1.049 * Dstar * Dstar * Dstar) - 10.36); // 沈降速度 (Soulsby 1997)
    return { d: d, Dstar: Dstar, thetaC: thetaC, ws: ws,
      nGrain: Math.pow(d, 1 / 6) / 26,                 // 粒そのものの粗さ(マニングの n。Strickler の式, MPM 1948)
      qRef: Math.sqrt((s - 1) * G * d * d * d),        // 流砂量を無次元にする基準 [m²/s]
      tauC: thetaC * (RHOS - RHO) * G * d };           // 限界掃流力 [Pa]
  }

  function Terrain(nx, ny, dx) {
    this.nx = nx; this.ny = ny; this.n = nx * ny; this.dx = dx;
    var n = this.n, F = Float64Array;
    this.z = new F(n);      // 地表(川底)の標高 [m]
    this.zr = new F(n);     // 硬い岩の上面の標高(これより下は削れない)
    this.z0 = new F(n);     // 最初の標高(変化の表示用)
    this.h = new F(n);      // 水深 [m]
    this.hu = new F(n); this.hv = new F(n);   // 単位幅流量 [m²/s]
    this.hc = new F(n);     // 水に含まれる土砂の体積(水深 × 濃度)[m]
    this.u = new F(n); this.v = new F(n);     // 流速 [m/s]
    this.c = new F(n);      // 土砂の濃度
    this.th = new Float32Array(n);            // シールズ数 / 限界シールズ数
    this.thp = new Float32Array(n);           // 1 つ前の時刻の th
    this.qp = new Float32Array(n); this.qn = new Float32Array(n);   // 1 つ前と今の単位幅流量
    this.qs = new Float32Array(n);            // 運ばれている土砂の量(単位幅あたり)[m²/s]
    this.dh = new F(n); this.dhu = new F(n); this.dhv = new F(n); this.dhc = new F(n);
    this.nMan = 0.03;       // 流れの抵抗(マニングの粗度係数。自然の川の標準的な値)
    this.cfl = 0.4;
    this.hmin = 1e-3;       // これより浅い水は動かさない [m]
    this.dtMax = 2;
    this.sea = -1e9;        // 海面の標高(端の格子で、これより低い所は海)
    this.rain = 0;          // 雨の強さ [m/s]
    this.sources = [];      // 水源 {x, y, r, Q [m³/s]}
    this.feed = 1e-3;       // 水源の水に含まれる土砂の体積濃度
    this.morfac = 50;       // 地形変化の早回し倍率(川底の変化だけを何倍にも速める)
    this.cmax = 0.05;       // 濃度の上限
    this.tanPhi = 0.7;      // 安息角(35°)の勾配
    this.smooth = true;     // 運べる量を、ならした掃流力から決める
    this.eps = 1.5;         // 河床勾配の効果の強さ
    this.side = 0.5;        // 岸の侵食: 削れる量のうち、隣の岸から取る割合
    this.erode = true;
    this.open = true;       // 外周から水が出ていけるか(false なら壁)
    this.setGrain(0.016);
    this.time = 0; this.dt = 0; this.steps = 0;
    this.wIn = 0; this.wOut = 0;       // 水の出入り [m³]
    this.sIn = 0; this.sOut = 0;       // 土砂の出入り(水に含まれる体積)[m³]
    this.edit = 0;                     // 手で足した(引いた)土の体積 [m³]
    this.qOut = 0;                     // 直近の流出量 [m³/s]
    this.capped = 0;                   // 安全弁が働いた回数
  }

  Terrain.prototype.setGrain = function (d) {
    this.g = grain(d);
    this.mu = Math.pow(Math.min(1, this.g.nGrain / this.nMan), 1.5);   // 全体の抵抗のうち、粒にかかる分(MPM の補正)
  };

  // 現在の地形を「最初の地形」として覚え、収支を初期化する
  Terrain.prototype.capture = function () {
    this.z0.set(this.z);
    this.wIn = this.wOut = this.sIn = this.sOut = this.edit = 0; this.time = 0; this.steps = 0;
  };
  Terrain.prototype.dry = function () { this.h.fill(0); this.hu.fill(0); this.hv.fill(0); this.hc.fill(0); this.u.fill(0); this.v.fill(0); this.c.fill(0); };

  // 流れが運べる土砂の濃度(早回しなし)。q: 単位幅流量, sp: 流速, h: 水深
  //   シールズ数 θ = τ / ((ρs − ρ) g d),  τ = ρ g n² u² / h^(1/3)(マニングの式)
  //   流砂量 qs = 8 (μθ − θc)^1.5 √((s − 1) g d³)(Meyer-Peter & Müller)
  Terrain.prototype.capacity = function (h, sp) {
    var g = this.g, th = this.nMan * this.nMan * sp * sp / (Math.cbrt(h) * 1.65 * g.d) * this.mu, ex = th - g.thetaC;
    if (ex <= 0) return 0;
    return 8 * ex * Math.sqrt(ex) * g.qRef / (h * sp);
  };

  Terrain.prototype.step = function () {
    var nx = this.nx, ny = this.ny, n = this.n, dx = this.dx, hmin = this.hmin;
    var z = this.z, h = this.h, hu = this.hu, hv = this.hv, hc = this.hc, U = this.u, V = this.v, C = this.c;
    var dh = this.dh, dhu = this.dhu, dhv = this.dhv, dhc = this.dhc;
    var i, j, x, y, smax = 1e-6, hi, a, b;

    // 流速・濃度と、時間刻み(CFL 条件)
    for (i = 0; i < n; i++) {
      hi = h[i];
      if (hi > hmin) {
        a = hu[i] / hi; b = hv[i] / hi; U[i] = a; V[i] = b; C[i] = hc[i] / hi;
        var cw = Math.sqrt(G * hi); a = (a < 0 ? -a : a) + cw; b = (b < 0 ? -b : b) + cw;
        if (a > smax) smax = a; if (b > smax) smax = b;
      } else { U[i] = 0; V[i] = 0; C[i] = 0; }
      dh[i] = 0; dhu[i] = 0; dhv[i] = 0; dhc[i] = 0;
    }
    var dt = this.cfl * dx / smax;
    if (dt > this.dtMax) dt = this.dtMax;
    this.dt = dt;
    var hL, hR, zL, zR, zf, hLs, hRs, uL, uR, cL, cR, sL, sR, qL, qR, Fh, Fm, Ft, inv, hg = 0.5 * G;

    // x 方向の面(i と i+1 の間)
    for (y = 0; y < ny; y++) {
      for (x = 0; x < nx - 1; x++) {
        i = y * nx + x; j = i + 1;
        hL = h[i]; hR = h[j];
        if (hL <= hmin && hR <= hmin) continue;
        zL = z[i]; zR = z[j]; zf = zL > zR ? zL : zR;
        a = hL + zL; b = hR + zR; if (b < a) a = b; if (a < zf) zf = a;     // 面の高さは、低い方の水面より上にはしない
        hLs = hL + zL - zf; if (hLs > hL) hLs = hL;
        hRs = hR + zR - zf; if (hRs > hR) hRs = hR;
        Fh = 0; Fm = 0; Ft = 0;
        if (hLs > 0 || hRs > 0) {
          uL = U[i]; uR = U[j]; cL = Math.sqrt(G * hLs); cR = Math.sqrt(G * hRs);
          if (hLs <= 0) { sL = uR - 2 * cR; sR = uR + cR; }
          else if (hRs <= 0) { sL = uL - cL; sR = uL + 2 * cL; }
          else { sL = uL - cL < uR - cR ? uL - cL : uR - cR; sR = uL + cL > uR + cR ? uL + cL : uR + cR; }
          qL = hLs * uL; qR = hRs * uR;
          if (sL >= 0) { Fh = qL; Fm = qL * uL + hg * hLs * hLs; }
          else if (sR <= 0) { Fh = qR; Fm = qR * uR + hg * hRs * hRs; }
          else {
            inv = 1 / (sR - sL);
            Fh = (sR * qL - sL * qR + sL * sR * (hRs - hLs)) * inv;
            Fm = (sR * (qL * uL + hg * hLs * hLs) - sL * (qR * uR + hg * hRs * hRs) + sL * sR * (qR - qL)) * inv;
          }
          if (Fh > 0) { Ft = Fh * V[i]; a = Fh * C[i]; } else { Ft = Fh * V[j]; a = Fh * C[j]; }
          dh[i] -= Fh; dh[j] += Fh; dhv[i] -= Ft; dhv[j] += Ft; dhc[i] -= a; dhc[j] += a;
        }
        dhu[i] -= Fm + hg * (hL + hLs) * (zf - zL);
        dhu[j] += Fm + hg * (hR + hRs) * (zf - zR);
        // 段差の補正: 上の式だけだと、段差にかかる水圧を「低い側の水面」だけで見積もるので、斜面を流れ下る力が
        // 小さく出る(格子の段差が水深と同じくらいのとき最大で半分)。高い側から越えてくる水の分を足して、
        // 一様な斜面の流れで重力がちょうど g h S になるようにする(静止した水では 0 になる)
        if (zL > zR) { a = hR + zR; dhu[j] += hg * (zf - zR) * (hL + zL - (a > zL ? a : zL)); }
        else if (zR > zL) { a = hL + zL; dhu[i] -= hg * (zf - zL) * (hR + zR - (a > zR ? a : zR)); }
      }
    }
    // y 方向の面(i と i+nx の間)
    for (y = 0; y < ny - 1; y++) {
      for (x = 0; x < nx; x++) {
        i = y * nx + x; j = i + nx;
        hL = h[i]; hR = h[j];
        if (hL <= hmin && hR <= hmin) continue;
        zL = z[i]; zR = z[j]; zf = zL > zR ? zL : zR;
        a = hL + zL; b = hR + zR; if (b < a) a = b; if (a < zf) zf = a;     // 面の高さは、低い方の水面より上にはしない
        hLs = hL + zL - zf; if (hLs > hL) hLs = hL;
        hRs = hR + zR - zf; if (hRs > hR) hRs = hR;
        Fh = 0; Fm = 0; Ft = 0;
        if (hLs > 0 || hRs > 0) {
          uL = V[i]; uR = V[j]; cL = Math.sqrt(G * hLs); cR = Math.sqrt(G * hRs);
          if (hLs <= 0) { sL = uR - 2 * cR; sR = uR + cR; }
          else if (hRs <= 0) { sL = uL - cL; sR = uL + 2 * cL; }
          else { sL = uL - cL < uR - cR ? uL - cL : uR - cR; sR = uL + cL > uR + cR ? uL + cL : uR + cR; }
          qL = hLs * uL; qR = hRs * uR;
          if (sL >= 0) { Fh = qL; Fm = qL * uL + hg * hLs * hLs; }
          else if (sR <= 0) { Fh = qR; Fm = qR * uR + hg * hRs * hRs; }
          else {
            inv = 1 / (sR - sL);
            Fh = (sR * qL - sL * qR + sL * sR * (hRs - hLs)) * inv;
            Fm = (sR * (qL * uL + hg * hLs * hLs) - sL * (qR * uR + hg * hRs * hRs) + sL * sR * (qR - qL)) * inv;
          }
          if (Fh > 0) { Ft = Fh * U[i]; a = Fh * C[i]; } else { Ft = Fh * U[j]; a = Fh * C[j]; }
          dh[i] -= Fh; dh[j] += Fh; dhu[i] -= Ft; dhu[j] += Ft; dhc[i] -= a; dhc[j] += a;
        }
        dhv[i] -= Fm + hg * (hL + hLs) * (zf - zL);
        dhv[j] += Fm + hg * (hR + hRs) * (zf - zR);
        // 段差の補正: 上の式だけだと、段差にかかる水圧を「低い側の水面」だけで見積もるので、斜面を流れ下る力が
        // 小さく出る(格子の段差が水深と同じくらいのとき最大で半分)。高い側から越えてくる水の分を足して、
        // 一様な斜面の流れで重力がちょうど g h S になるようにする(静止した水では 0 になる)
        if (zL > zR) { a = hR + zR; dhv[j] += hg * (zf - zR) * (hL + zL - (a > zL ? a : zL)); }
        else if (zR > zL) { a = hL + zL; dhv[i] -= hg * (zf - zL) * (hR + zR - (a > zR ? a : zR)); }
      }
    }
    // 外周: 外側にも同じ勾配の斜面と同じ水深・流速の水が続いているとみなす。外向きの水はそのまま出ていく
    this.fo = 0; this.so = 0;
    for (y = 0; y < ny; y++) { this.edge(y * nx, 1, -1, dhu, dhv, U, V); this.edge(y * nx + nx - 1, -1, 1, dhu, dhv, U, V); }
    for (x = 0; x < nx; x++) { this.edge(x, nx, -1, dhv, dhu, V, U); this.edge((ny - 1) * nx + x, -nx, 1, dhv, dhu, V, U); }
    var out = this.fo, sout = this.so;
    this.wOut += out * dx * dt; this.sOut += sout * dx * dt; this.qOut = out * dx;

    // 更新: 流束 → 雨 → 摩擦(陰的)→ 土砂のやりとり
    var r = dt / dx, rain = this.rain * dt, n2 = G * this.nMan * this.nMan, gr = this.g, ws = gr.ws, M = this.morfac;
    var zr = this.zr, TH = this.th, QS = this.qs, ero = this.erode, cmax = this.cmax, thK = this.nMan * this.nMan * this.mu / (1.65 * gr.d), thC = gr.thetaC, q8 = 8 * gr.qRef;
    var sp, cb, th, ex, ceq, k, d, soil, wet = 0, clip = 0, lim = 0.05, side = this.side, smooth = this.smooth, TP = this.thp, QP = this.qp, QN = this.qn, nb, j1, j2, j3, j4;
    for (i = 0; i < n; i++) {
      hi = h[i] + r * dh[i] + rain;
      if (hi <= hmin) {
        // 乾いた: 残っていた土砂はその場に置いていく
        if (hi < 0) { clip -= hi; hi = 0; }
        h[i] = hi; hu[i] = 0; hv[i] = 0; TH[i] = 0; QS[i] = 0; QN[i] = 0;
        d = hc[i] + r * dhc[i];
        if (d !== 0) { if (ero) z[i] += d * M; else this.sOut += d * dx * dx; hc[i] = 0; }
        continue;
      }
      wet++;
      a = hu[i] + r * dhu[i]; b = hv[i] + r * dhv[i];
      cb = Math.cbrt(hi);
      // マニングの摩擦  −g n² |u| u / h^(4/3)。|u| には前の時刻の値を使う(流れが落ち着いたとき、重力とちょうどつり合う)
      sp = Math.sqrt(U[i] * U[i] + V[i] * V[i]);
      if (sp === 0) sp = Math.sqrt(a * a + b * b) / hi;
      k = 1 / (1 + dt * n2 * sp / (hi * cb));
      a *= k; b *= k; sp = Math.sqrt(a * a + b * b) / hi;
      h[i] = hi; hu[i] = a; hv[i] = b;
      d = hc[i] + r * dhc[i]; if (d < 0) d = 0;
      th = thK * sp * sp / cb;                      // シールズ数(粒にかかる分)
      TH[i] = th / thC;
      if (ero) {
        a = hi * sp;                                // 単位幅流量
        QN[i] = a;
        if (smooth) {
          // 運べる量は、まわり 3×3 格子でならした掃流力と流量から決める(格子 2 つ分の周期のでこぼこを育てないため)
          x = i % nx; a = 0; b = 0; ex = 0;
          for (j1 = -1; j1 <= 1; j1++) {
            j2 = i + j1 * nx; if (j2 < 0 || j2 >= n) continue;
            j3 = j1 ? 1 : 2;
            if (TP[j2] > 0) { a += 2 * j3 * TP[j2]; ex += 2 * j3 * QP[j2]; b += 2 * j3; }
            if (x > 0 && TP[j2 - 1] > 0) { a += j3 * TP[j2 - 1]; ex += j3 * QP[j2 - 1]; b += j3; }
            if (x < nx - 1 && TP[j2 + 1] > 0) { a += j3 * TP[j2 + 1]; ex += j3 * QP[j2 + 1]; b += j3; }
          }
          if (b > 0) { th = a / b * thC; a = ex / b; } else a = hi * sp;
        }
        ex = th - thC;
        ceq = ex > 0 && a > 1e-6 ? q8 * ex * Math.sqrt(ex) / a : 0;
        if (ceq > cmax) ceq = cmax;
        // 濃度は、沈降速度 ws の速さで「運べる濃度 ceq」に近づく: d(hc)/dt = ws (ceq − c)
        k = (hi * ceq - d) * (1 - Math.exp(-ws * dt / hi));   // 川底から水に入る量(負なら堆積)
        soil = (z[i] - zr[i]) / M;
        if (k > soil) k = soil > 0 ? soil : 0;
        soil = lim * hi / M;                                  // 1 ステップの川底の変化は水深の 5% まで(早回しの安全弁)
        if (k > soil) { k = soil; this.capped++; } else if (k < -soil) { k = -soil; this.capped++; }
        d += k;
        if (k > 0 && side > 0) {
          // 岸の侵食: 削れる量の一部(side)を、隣にある「水のほとんどない高い格子」から取る
          nb = 0; a = z[i]; b = 0.2 * hi; x = i % nx;
          j1 = x > 0 && h[i - 1] < b && z[i - 1] > a ? i - 1 : -1; j2 = x < nx - 1 && h[i + 1] < b && z[i + 1] > a ? i + 1 : -1;
          j3 = i >= nx && h[i - nx] < b && z[i - nx] > a ? i - nx : -1; j4 = i < n - nx && h[i + nx] < b && z[i + nx] > a ? i + nx : -1;
          nb = (j1 >= 0) + (j2 >= 0) + (j3 >= 0) + (j4 >= 0);
          if (nb) {
            ex = k * M * side / nb; b = 0;
            if (j1 >= 0) { th = z[j1] - zr[j1]; sp = 0.5 * (z[j1] - a); if (sp < th) th = sp; if (ex < th) th = ex; if (th > 0) { z[j1] -= th; b += th; } }
            if (j2 >= 0) { th = z[j2] - zr[j2]; sp = 0.5 * (z[j2] - a); if (sp < th) th = sp; if (ex < th) th = ex; if (th > 0) { z[j2] -= th; b += th; } }
            if (j3 >= 0) { th = z[j3] - zr[j3]; sp = 0.5 * (z[j3] - a); if (sp < th) th = sp; if (ex < th) th = ex; if (th > 0) { z[j3] -= th; b += th; } }
            if (j4 >= 0) { th = z[j4] - zr[j4]; sp = 0.5 * (z[j4] - a); if (sp < th) th = sp; if (ex < th) th = ex; if (th > 0) { z[j4] -= th; b += th; } }
            z[i] -= k * M - b;
          } else z[i] -= k * M;
        } else z[i] -= k * M;
      }
      hc[i] = d; QS[i] = d * sp;
    }
    this.thp.set(TH); a = this.qp; this.qp = this.qn; this.qn = a;
    this.wIn += rain * n * dx * dx + clip * dx * dx;
    this.wet = wet;

    this.addSources(dt);
    if (ero) { if (this.eps > 0) this.downslope(dt); if ((this.steps & 1) === 0) this.collapse(); }
    this.seaLevel();
    this.time += dt; this.steps++;
  };

  // 外周の格子 i(内側の隣は i + inner、外向きの符号 sg)の外側の面
  Terrain.prototype.edge = function (i, inner, sg, dn, dt_, N, Tn) {
    var h = this.h[i];
    if (h <= this.hmin) return;
    var hg = 0.5 * G, un = sg * N[i], Fh = 0, Fm = hg * h * h, a = 0;
    if (this.open && this.z[i] >= this.sea) {
      var drop = this.z[i + inner] - this.z[i]; if (drop < 0) drop = 0;
      a = drop - h; if (a < 0) a = 0;                  // 外側の水面より上に出ている段差
      var hR = h - (drop - a), cL = Math.sqrt(G * h), cR = Math.sqrt(G * hR), sL, sR;
      if (hR <= 0) { sL = un - cL; sR = un + 2 * cL; } else { sL = un - cL; sR = un + (cL > cR ? cL : cR); if (un - cR < sL) sL = un - cR; }
      var qL = h * un, qR = hR * un;
      if (sL >= 0) { Fh = qL; Fm = qL * un + hg * h * h; }
      else if (sR > 0) {
        Fh = (sR * qL - sL * qR + sL * sR * (hR - h)) / (sR - sL);
        Fm = (sR * (qL * un + hg * h * h) - sL * (qR * un + hg * hR * hR) + sL * sR * (qR - qL)) / (sR - sL);
      }
      if (Fh <= 0) { Fh = 0; Fm = hg * h * h; a = 0; }   // 入ってくる向きなら壁として扱う
    }
    dn[i] -= sg * (Fm - G * h * a);
    if (Fh > 0) { this.dh[i] -= Fh; dt_[i] -= Fh * Tn[i]; this.dhc[i] -= Fh * this.c[i]; this.fo += Fh; this.so += Fh * this.c[i]; }
  };

  // 水源: 円の中に流量 Q の水をわき出させる。水には体積濃度 feed の土砂を含ませる
  Terrain.prototype.addSources = function (dt) {
    var nx = this.nx, ny = this.ny, dx = this.dx, h = this.h, hc = this.hc, k, s, x, y, cells;
    for (k = 0; k < this.sources.length; k++) {
      s = this.sources[k];
      if (!(s.Q > 0)) continue;
      cells = [];
      for (y = Math.max(0, Math.floor(s.y - s.r)); y <= Math.min(ny - 1, Math.ceil(s.y + s.r)); y++)
        for (x = Math.max(0, Math.floor(s.x - s.r)); x <= Math.min(nx - 1, Math.ceil(s.x + s.r)); x++)
          if ((x - s.x) * (x - s.x) + (y - s.y) * (y - s.y) <= s.r * s.r + 0.3) cells.push(y * nx + x);
      if (!cells.length) continue;
      var add = s.Q * dt / (cells.length * dx * dx);
      for (var m = 0; m < cells.length; m++) {
        var i = cells[m], ce = this.erode ? this.feed : 0;
        h[i] += add; hc[i] += add * ce;
        this.sIn += add * ce * dx * dx;
      }
      this.wIn += s.Q * dt;
    }
  };

  // 河床勾配の効果: 傾いた川底を転がる粒は重力で低い方へ寄るので、土砂が動いている所では川底がならされる。
  //   隣り合う格子の間で、高い方から低い方へ  eps × (運ばれている土砂の量) × (川底の勾配)  だけ土砂を移す
  Terrain.prototype.downslope = function (dt) {
    var nx = this.nx, ny = this.ny, z = this.z, zr = this.zr, qs = this.qs, x, y, i, j, a, m, d;
    var kf = this.eps * this.morfac * dt / (this.dx * this.dx) * 0.5;
    for (var pass = 0; pass < 2; pass++) {
      var st = pass ? nx : 1, xe = pass ? nx : nx - 1, ye = pass ? ny - 1 : ny;
      for (y = 0; y < ye; y++) for (x = 0; x < xe; x++) {
        i = y * nx + x; j = i + st;
        a = qs[i] + qs[j];
        if (a <= 0) continue;
        a *= kf; if (a > 0.2) a = 0.2;
        d = z[i] - z[j]; m = a * d;
        if (m > 0) { d = z[i] - zr[i]; if (m > d) m = d; if (m > 0) { z[i] -= m; z[j] += m; } }
        else { m = -m; d = z[j] - zr[j]; if (m > d) m = d; if (m > 0) { z[j] -= m; z[i] += m; } }
      }
    }
  };

  // 安息角より急な土の斜面を崩す(高い方から低い方へ土を移す。体積は変わらない)。縦・横・斜めの 4 方向
  Terrain.prototype.collapse = function () {
    var nx = this.nx, ny = this.ny, z = this.z, zr = this.zr, x, y, i, j, d, m;
    var ST = [1, nx, nx + 1, nx - 1], X0 = [0, 0, 0, 1], X1 = [nx - 1, nx, nx - 1, nx], Y1 = [ny, ny - 1, ny - 1, ny - 1];
    for (var pass = 0; pass < 4; pass++) {
      var st = ST[pass], x0 = X0[pass], xe = X1[pass], ye = Y1[pass], lim = this.tanPhi * this.dx * (pass > 1 ? Math.SQRT2 : 1);
      for (y = 0; y < ye; y++) for (x = x0; x < xe; x++) {
        i = y * nx + x; j = i + st;
        d = z[i] - z[j];
        if (d > lim) { m = (d - lim) * 0.25; d = z[i] - zr[i]; if (m > d) m = d; if (m > 0) { z[i] -= m; z[j] += m; } }
        else if (d < -lim) { m = (-d - lim) * 0.25; d = z[j] - zr[j]; if (m > d) m = d; if (m > 0) { z[j] -= m; z[i] += m; } }
      }
    }
  };

  // 海: 外周で海面より低い格子は、水位を海面に保つ(海は無限に広いとみなす)
  Terrain.prototype.seaLevel = function () {
    var sea = this.sea;
    if (sea < -1e8) return;
    var nx = this.nx, ny = this.ny, dx2 = this.dx * this.dx, z = this.z, h = this.h, hc = this.hc, self = this;
    function fix(i) {
      if (z[i] >= sea && h[i] <= self.hmin) return;
      var t = sea - z[i]; if (t < 0) t = 0;
      var d = t - h[i];
      if (d > 0) self.wIn += d * dx2;
      else { self.wOut -= d * dx2; if (h[i] > 0) { var s = hc[i] * (-d / h[i]); hc[i] -= s; self.sOut += s * dx2; } }
      if (t <= self.hmin) { self.hu[i] = 0; self.hv[i] = 0; }
      h[i] = t;
    }
    for (var y = 0; y < ny; y++) { if (z[y * nx] < sea) fix(y * nx); if (z[y * nx + nx - 1] < sea) fix(y * nx + nx - 1); }
    for (var x = 1; x < nx - 1; x++) { if (z[x] < sea) fix(x); if (z[(ny - 1) * nx + x] < sea) fix((ny - 1) * nx + x); }
  };
  // 海面より低い所を海で満たす(地形を作った直後に呼ぶ)
  Terrain.prototype.fillSea = function () {
    if (this.sea < -1e8) return;
    for (var i = 0; i < this.n; i++) if (this.z[i] < this.sea && this.h[i] < this.sea - this.z[i]) { this.h[i] = this.sea - this.z[i]; }
  };

  // 体積の合計 [m³]
  Terrain.prototype.totals = function () {
    var n = this.n, dx2 = this.dx * this.dx, w = 0, s = 0, zs = 0, ero = 0, dep = 0, d;
    for (var i = 0; i < n; i++) { w += this.h[i]; s += this.hc[i]; d = this.z[i] - this.z0[i]; zs += d; if (d < 0) ero -= d; else dep += d; }
    return { water: w * dx2, susp: s * dx2, dz: zs * dx2, eroded: ero * dx2, deposited: dep * dx2 };
  };

  // ---- 地形のプリセット ----
  function hash(ix, iy, seed) { var t = Math.sin(ix * 127.1 + iy * 311.7 + seed * 74.7) * 43758.5453; return t - Math.floor(t); }
  function vnoise(x, y, seed) {
    var ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
    fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
    var a = hash(ix, iy, seed), b = hash(ix + 1, iy, seed), c = hash(ix, iy + 1, seed), d = hash(ix + 1, iy + 1, seed);
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  }
  // なめらかな起伏(−1〜1)。scale は最大の波長(格子数)
  function fbm(x, y, scale, seed) {
    var v = 0, amp = 1, tot = 0;
    for (var o = 0; o < 4; o++) { v += amp * (vnoise(x / scale, y / scale, seed + o * 13) * 2 - 1); tot += amp; amp *= 0.5; scale *= 0.5; }
    return v / tot;
  }
  function sstep(a, b, x) { var t = (x - a) / (b - a); t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); }

  // 各プリセットは f(x, y) → [標高, 土の厚さ] を返す関数と、条件(海面・水源・粒径など)を持つ
  var PRESETS = {
    // 山から平野をへて海へ。上流ほど急で、下流ほどゆるい
    sea: { name: '山から海へ', d: 0.004, Q: 80, feed: 0.5e-3, sea: 0, src: [[0.035, 0.5]],
      f: function (xs, ys, L, W) {
        var coast = 0.74, t = (coast - xs) / coast, zp = t > 0 ? 125 * Math.pow(t, 1.8) + 5 * t : -10 * sstep(0, 0.12, -t * coast);
        var yc = 0.5 + 0.12 * Math.sin(xs * 9) * sstep(0.0, 0.15, xs), dy = Math.abs(ys - yc) * W;
        var mount = sstep(0.1, 0.8, t);
        var wall = (75 * mount + 1.2) * (1 - Math.exp(-dy / 300));
        var rough = fbm(xs * 240, ys * 135, 28, 3);
        return [zp + wall + rough * (0.8 + 6 * mount), 10 + 30 * (1 - mount)];
      } },
    // 岩の谷から平野に出る所(谷口)。上流からの土砂が多い
    fan: { name: '扇状地', d: 0.032, Q: 60, feed: 3e-3, sea: -1e9, src: [[0.03, 0.5]],
      f: function (xs, ys, L, W) {
        var front = 0.3 + 0.03 * Math.sin(ys * 7), plain = 6 + (1 - xs) * L * 0.005;
        var up = xs < front ? (front - xs) * L * 0.035 : 0;
        var dy = Math.abs(ys - 0.5 - 0.03 * Math.sin(xs * 30)) * W, m = sstep(front + 0.04, front - 0.07, xs);
        var rough = fbm(xs * 240, ys * 135, 30, 7);
        var wall = m * (150 + 40 * rough) * (1 - Math.exp(-Math.max(0, dy - 50) / 260));
        return [plain + up * m + wall + rough * (0.5 + 4 * m), wall > 2 ? 0 : xs < front ? 4 : 40];
      } },
    // 硬い岩の層がつくる段差
    fall: { name: '滝', d: 0.016, Q: 60, feed: 0.2e-3, sea: -1e9, src: [[0.035, 0.5]],
      f: function (xs, ys, L, W) {
        var lip = 0.42 + 0.03 * Math.sin(ys * 9), base = 6 + (1 - xs) * L * 0.006;
        var step = 45 * sstep(lip + 0.022, lip - 0.0, xs);
        var yc = 0.5 + 0.07 * Math.sin(xs * 10 + 1) * sstep(0.03, 0.2, xs) + 0.03 * Math.sin(xs * 23);
        var dy = Math.abs(ys - yc) * W, valley = 14 * (1 - Math.exp(-dy / 260));
        var z = base + step + valley + fbm(xs * 240, ys * 135, 26, 11) * 1.2;
        var cap = xs > lip - 0.09 && xs < lip + 0.03;                // 硬い岩の帯
        return [z, cap ? 0 : 35];
      } },
    // 谷をせき止めた土の高まりと、その上流の湖
    lake: { name: '湖', d: 0.004, Q: 60, feed: 0.5e-3, sea: -1e9, src: [[0.035, 0.5]], fill: true,
      f: function (xs, ys, L, W) {
        var base = 10 + (1 - xs) * L * 0.012;
        var yc = 0.5 + 0.06 * Math.sin(xs * 9 + 0.5) * sstep(0.03, 0.2, xs);
        var dy = Math.abs(ys - yc) * W, valley = 60 * (1 - Math.exp(-dy / 420));
        var bx = (xs - 0.45) / 0.2, by = (ys - yc) / 0.34, basin = -20 * Math.exp(-(bx * bx + by * by) * 1.6);
        var dam = 14 * Math.exp(-Math.pow((xs - 0.68) / 0.035, 2));
        return [base + valley + basin + dam + fbm(xs * 240, ys * 135, 26, 5) * 1.0, 40];
      } },
    // 一様な斜面。自分で山や谷を作る
    plane: { name: '自由な斜面', d: 0.016, Q: 60, feed: 0.5e-3, sea: -1e9, src: [[0.04, 0.5]],
      f: function (xs, ys, L, W) {
        var dy = Math.abs(ys - 0.5) * W;
        return [8 + (1 - xs) * L * 0.02 + 6 * (1 - Math.exp(-dy / 500)) + fbm(xs * 240, ys * 135, 22, 2) * 1.5, 40];
      } }
  };

  // プリセットの地形を作る。Q は水源 1 つあたりの流量
  Terrain.prototype.load = function (key) {
    var P = PRESETS[key], nx = this.nx, ny = this.ny, L = (nx - 1) * this.dx, W = (ny - 1) * this.dx, x, y, r;
    for (y = 0; y < ny; y++) for (x = 0; x < nx; x++) {
      r = P.f(x / (nx - 1), y / (ny - 1), L, W);
      this.z[y * nx + x] = r[0]; this.zr[y * nx + x] = r[0] - r[1];
    }
    this.dry(); this.sea = P.sea; this.rain = 0; this.feed = P.feed; this.setGrain(P.d);
    this.sources = P.src.map(function (s) { return { x: Math.round(s[0] * (nx - 1)), y: Math.round(s[1] * (ny - 1)), r: 1.5, Q: P.Q }; });
    // 最初から安息角を超えている土の斜面をならしておく
    for (var k = 0; k < 400; k++) this.collapse();
    // 地図の端の 2 格子は削れない(出口の高さを固定する。川にとっての侵食基準面)
    for (y = 0; y < ny; y++) for (x = 0; x < nx; x++) if (x < 2 || y < 2 || x >= nx - 2 || y >= ny - 2) this.zr[y * nx + x] = this.z[y * nx + x];
    if (P.fill) this.fillBasins();
    this.fillSea();
    this.capture(); this.capped = 0;
    return P;
  };

  // くぼ地を、あふれる高さまで水で満たす(湖を最初から作っておく)。外周から水位を伝えていく方法
  Terrain.prototype.fillBasins = function () {
    var nx = this.nx, ny = this.ny, n = this.n, z = this.z, w = new Float64Array(n), i, x, y, ch = true, v, m;
    for (i = 0; i < n; i++) w[i] = 1e9;
    for (y = 0; y < ny; y++) { w[y * nx] = z[y * nx]; w[y * nx + nx - 1] = z[y * nx + nx - 1]; }
    for (x = 0; x < nx; x++) { w[x] = z[x]; w[(ny - 1) * nx + x] = z[(ny - 1) * nx + x]; }
    function relax(i) {
      m = w[i - 1]; if (w[i + 1] < m) m = w[i + 1]; if (w[i - nx] < m) m = w[i - nx]; if (w[i + nx] < m) m = w[i + nx];
      v = z[i] > m ? z[i] : m;
      if (v < w[i] - 1e-9) { w[i] = v; ch = true; }
    }
    while (ch) {
      ch = false;
      for (y = 1; y < ny - 1; y++) for (x = 1; x < nx - 1; x++) relax(y * nx + x);
      for (y = ny - 2; y > 0; y--) for (x = nx - 2; x > 0; x--) relax(y * nx + x);
    }
    for (i = 0; i < n; i++) { v = w[i] - z[i] - 0.05; if (v > 0.3) this.h[i] = v; }   // 浅い水たまりは作らない
  };

  var api = { grain: grain, Terrain: Terrain, G: G, presets: PRESETS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TerrainSim = api;
})(this);
