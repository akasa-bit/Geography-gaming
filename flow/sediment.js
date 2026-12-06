// 河川の侵食・運搬・堆積。流れのソルバー(lbm.js)の上にのせる。
//  - grain(): 粒径から、動き出す限界(シールズ数)・沈降速度などを求める
//  - Morph:  岸の侵食(超過掃流力に比例)、土砂濃度の移流拡散(D2Q5 格子ボルツマン法)、
//            流れが弱い所での堆積(沈降速度に比例)
(function (root) {
  'use strict';
  var G = 9.81, RHO = 1000, RHOS = 2650, NUW = 1.0e-6, KAPPA = 0.4;

  // d: 粒径 [m], h: 水深 [m]
  function grain(d, h) {
    var s = RHOS / RHO;
    var Dstar = d * Math.cbrt(G * (s - 1) / (NUW * NUW));               // 無次元粒径
    var theta = 0.30 / (1 + 1.2 * Dstar) + 0.055 * (1 - Math.exp(-0.020 * Dstar)); // 限界シールズ数 (Soulsby & Whitehouse 1997)
    var tauC = theta * (RHOS - RHO) * G * d;                             // 限界掃流力 [Pa]
    var ustarC = Math.sqrt(tauC / RHO);                                  // 限界摩擦速度 [m/s]
    var Cz = Math.log(11 * h / (2.5 * d)) / KAPPA;                       // 平均流速/摩擦速度 (Keulegan の対数則, 粗度 ks = 2.5d)
    var ws = NUW / d * (Math.sqrt(10.36 * 10.36 + 1.049 * Dstar * Dstar * Dstar) - 10.36); // 沈降速度 [m/s] (Soulsby 1997)
    return { d: d, Dstar: Dstar, theta: theta, tauC: tauC, ustarC: ustarC, Cz: Cz,
      uC: ustarC * Cz,      // 動き出す限界の平均流速 [m/s]
      ws: ws,
      uSusp: ws * Cz,       // 浮遊が始まる平均流速 [m/s] (摩擦速度 u* = 沈降速度 ws)
      uD: Math.min(ustarC, ws) * Cz }; // これより遅いと沈んで止まる平均流速 [m/s]
  }

  // 運ばれ方: ラウス数 P = ws / (κ u*) で分ける
  function mode(g, U) {
    if (U < g.uD) return { key: 'rest', P: Infinity };
    var P = g.ws / (KAPPA * U / g.Cz);
    if (U < g.uC) return { key: 'carry', P: P };   // 削れないが、浮いている分は沈まずに運ばれる(細かい砂だけ)
    return { key: P > 2.5 ? 'bed' : P > 1.2 ? 'mixed' : 'susp', P: P };
  }

  // 固体の種類(lbm.js と共通): 1 = 外枠, 2 = 岩(削れない), 3 = 土(削れる)
  function Morph(sim) {
    this.sim = sim;
    var n = sim.n;
    this.m = new Float32Array(n);        // 土の残り(1 = まるごと残っている)
    this.hard = new Float32Array(n).fill(1); // 場所ごとの削れにくさ
    this.orig = new Uint8Array(n);       // 最初の地形(侵食量の表示用)
    this.g = new Float32Array(5 * n);    // 土砂濃度の分布関数
    this.h = new Float32Array(5 * n);
    this.c = new Float32Array(n);        // 土砂濃度(水1格子あたりに含まれる、土の格子数)
    this.ex = new Float32Array(n);       // 岸の格子での τ/τc − 1(表示用)
    this.ratio = 1;      // 物理の流入速度 / 限界流速 uC
    this.K = 0.0015;     // 侵食の速さ(1ステップに削れる割合 / 超過1あたり)。地形変化の早回し係数
    this.D = 0.02;       // 土砂の拡散係数(格子単位)
    this.R = 3;          // 岸近くの流速を探す範囲(格子)
    this.every = 2;      // 侵食の計算は何ステップに1回か
    this.warm = 1500;    // 流れを初期化してからこのステップ数は削らない(動き始めの乱れを侵食に数えない)
    // らせん流(二次流)の補正。カーブでは外側の川底が深く掘れて速い流れが外へ寄るが、
    // 真上から見た2次元の計算には入らない。Ikeda・Parker・Sawai (1981) の線形理論で、
    // 十分長いカーブでの岸近くの流速の増減は  u_b/U = ½ (A + F²) · b · C
    //   (b: 川幅の半分, C: 曲率, F: フルード数, A: 洗掘係数 = 2.89 [須賀 1963, 日本の45のカーブ])
    this.helical = true;
    this.A = 2.89;
    this.F2 = 0.2;       // フルード数の2乗 U²/(gh)
    this.x0 = sim.sponge.inL + 2;                  // 削れる範囲(両端の吸収層は除く)
    this.x1 = sim.nx - 1 - sim.sponge.outL - 2;
    this.eroded = 0; this.exported = 0; this.removed = 0;
    this.maxRatio = 0;   // 岸近くの流速 / 限界流速 の最大(直近の侵食計算)

    // ---- 堆積 ----
    // 流速が「沈み始める流速 uD」を下回った所で、運ばれている土砂が川底に沈む(Krone 1962 の式の形):
    //   dc/dt = −(ws/h) · c · (1 − τ/τd),   τ/τd = (u/uD)²
    // 沈んだ分は dep にたまって川を浅くし、水深いっぱい(1)で頭打ちになる(水面すれすれの州)。
    // 州を固体にはしない(水路が完全にふさがると計算が続かないため)。浅瀬の扱い(残りの水深の割合 e = 1 − dep):
    //  - 流れの計算の流速 u は「単位幅流量 ÷ もとの水深」とみなす。浅瀬の上の実際の流速は v = u / e
    //  - 川底の摩擦は 1/e³ 倍。同じ水面勾配なら v ∝ √e、流量 ∝ e^1.5(シェジーの式)になる
    //  - 侵食と堆積の判定には v を使う。川全体が浅くなれば v が上がり、限界に戻った所で堆積が止まる。
    //    水が深い水路へよけられる所(カーブの内側など)は u が e より速く下がるので、州は水面まで育つ
    //  - 岸から R 格子以内では、岸の粘着で u が実際より小さく出るので、まわり R 格子以内の v の最大を使う
    this.deposit = true;
    this.dep = new Float32Array(n);      // 川底にたまった土砂(水深に対する割合)
    this.emin = 0.136;                   // e の下限(摩擦の倍率の上限 1/emin³ ≈ 400)
    this.v2 = new Float32Array(n);             // 判定に使う流速 v の2乗
    this.soft = 0.8;                     // 堆積した土砂の削れにくさ(固まっていないので、もとの土より削れやすい)
    this.ratioD = 1;     // 物理の流入速度 / 沈み始める流速 uD
    this.wsRate = 0.05;  // (沈降速度 / 水深) を1ステップあたりに直した値
    this.cin = 0;        // 上流から入ってくる水の土砂濃度
    this.supplied = 0;
    // 掃流の速さ。川底を転がる粒は水より遅い(Engelund & Fredsøe 1976): 粒の速さ = 10 u* (1 − 0.7 u*c/u*)
    // 浮遊している分は水と同じ速さ。ラウス数 P = Pc·uC/u が 2.5(掃流)→ 1.2(浮遊)の間でつなぐ
    this.slip = true;
    this.Cz = 17.5;      // 平均流速 / 摩擦速度
    this.Pc = 5;         // 限界流速のときのラウス数 ws / (κ u*c)
    this.um2 = new Float32Array(n);            // 判定に使う流速の2乗(岸の近くでは、まわり R 格子以内の v² の最大)
    this.tmp = new Float32Array(n);
    this.fac = new Float32Array(n).fill(1);    // らせん流の補正係数(水の格子)
    this.alpha = new Float32Array(n).fill(1);  // 土砂の速さ / 水の速さ
    this.phase = 0; this.facOn = false;
  }

  // 粒径 g (= grain() の結果) と、物理の流入速度 U [m/s]・格子の長さ cell [m]・水深 depth [m] から係数を決める
  Morph.prototype.setGrain = function (g, U, cell, depth) {
    this.ratio = U / g.uC;
    this.ratioD = U / g.uD;
    this.F2 = U * U / (G * depth);
    this.wsRate = (g.ws / depth) * (cell * this.sim.U / U);   // 1ステップの時間 = cell·(格子の流速)/U 秒
    this.Cz = g.Cz;
    this.Pc = g.ws / (KAPPA * g.ustarC);
  };

  // 現在の sim.solid を最初の地形として覚え、土砂と収支を初期化する
  Morph.prototype.capture = function () {
    var s = this.sim.solid, n = this.sim.n;
    for (var i = 0; i < n; i++) { this.orig[i] = s[i]; this.m[i] = s[i] === 3 ? 1 : 0; this.c[i] = 0; this.ex[i] = 0; }
    this.g.fill(0); this.h.fill(0);
    this.eroded = 0; this.exported = 0; this.removed = 0; this.supplied = 0;
    this.dep.fill(0); this.fac.fill(1); this.alpha.fill(1); this.facOn = false;
    if (!this.sim.fricMap) this.sim.fricMap = new Float32Array(n);
    this.sim.fricMap.fill(this.sim.fric || 0);
  };

  // 手で地形を変える。v: 0 = 水, 2 = 岩, 3 = 土
  Morph.prototype.paint = function (i, v) {
    var sim = this.sim, n = sim.n;
    if (sim.solid[i] === 1) return;
    if (sim.solid[i] === 0) {
      if (this.dep[i] > 0) { this.removed += this.dep[i]; this.dep[i] = 0; sim.fricMap[i] = sim.fric; } // たまっていた土砂は取り除く
      if (v === 0) return;
      // 水を埋める: そこにあった土砂は収支から外す
      for (var k = 0; k < 5; k++) this.removed += this.g[k * n + i];
      this.c[i] = 0;
    } else if (sim.solid[i] === v) return;
    // 土砂の分布関数は2枚のバッファを交互に使う。陸になる/水に戻る格子は両方とも空にする
    for (k = 0; k < 5; k++) { this.g[k * n + i] = 0; this.h[k * n + i] = 0; }
    sim.setSolid(i, v);
    this.m[i] = v === 3 ? 1 : 0;
    this.ex[i] = 0;
  };

  Morph.prototype.inTransit = function () {
    var s = this.sim.solid, n = this.sim.n, g = this.g, t = 0;
    for (var i = 0; i < n; i++) if (!s[i]) t += g[i] + g[n + i] + g[2 * n + i] + g[3 * n + i] + g[4 * n + i];
    return t;
  };

  // 流速を物理の値に直すときの基準(格子単位の流入速度)。
  // 水路がせばまって上流の水位の上限にかかると、ソルバーは流入量 Uin をしぼる。これは計算を守るための仕掛けなので、
  // 侵食と堆積の判定では「流量は上流で決まっていて変わらない」とみなし、しぼった後の Uin を基準にする
  Morph.prototype.uRef = function () {
    var sim = this.sim, u = sim.Uin === undefined ? sim.U : sim.Uin;
    return u > 0.25 * sim.U ? u : 0.25 * sim.U;
  };

  // dep を外から書きかえた後に呼ぶ: 陸の下の分を消し、浅瀬の摩擦を作り直す
  Morph.prototype.refresh = function () {
    var sim = this.sim, n = sim.n, dep = this.dep, fmap = sim.fricMap, fb = sim.fric || 0, emin = this.emin;
    for (var i = 0; i < n; i++) {
      if (sim.solid[i]) dep[i] = 0;
      var e = 1 - dep[i] > emin ? 1 - dep[i] : emin;
      fmap[i] = fb / (e * e * e);
    }
  };

  // 川底にたまっている土砂の合計
  Morph.prototype.depStock = function () {
    var s = this.sim.solid, n = this.sim.n, t = 0;
    for (var i = 0; i < n; i++) if (!s[i]) t += this.dep[i];
    return t;
  };

  // 流れを1ステップ進めた後に呼ぶ
  Morph.prototype.step = function () {
    var on = this.sim.time % this.every === 0;
    if (on) this.fields();
    this.transport();
    if (on && this.sim.time > this.warm) {
      if (this.deposit) this.settle();
      this.erode();
    }
  };

  // 堆積と運搬に使う場を更新する: um2(岸の近くでも使える流速)、fac(らせん流の補正)、alpha(土砂の速さ)
  Morph.prototype.fields = function () {
    var sim = this.sim, nx = sim.nx, ny = sim.ny, solid = sim.solid, UX = sim.ux, UY = sim.uy;
    var um2 = this.um2, tmp = this.tmp, fac = this.fac, al = this.alpha, R = this.R, x, y, i, k, v, w;
    // v = u / e。岸から R 格子以内は、まわり R 格子以内の最大に置きかえる(横→縦の順に最大をとる)
    var v2 = this.v2, dp = this.dep, emin = this.emin;
    for (i = nx; i < sim.n - nx; i++) {
      if (solid[i]) { v2[i] = 0; continue; }
      w = 1 - dp[i]; if (w < emin) w = emin;
      v2[i] = (UX[i] * UX[i] + UY[i] * UY[i]) / (w * w);
    }
    for (y = 1; y < ny - 1; y++) for (x = 0; x < nx; x++) {
      i = y * nx + x; v = 0;
      var a = x - R < 0 ? -x : -R, b = x + R > nx - 1 ? nx - 1 - x : R, near = 0;
      for (k = a; k <= b; k++) { w = v2[i + k]; if (w > v) v = w; if (solid[i + k]) near = 1; }
      tmp[i] = near ? -v : v;   // 符号で「この行の範囲に陸がある」を伝える
    }
    for (y = 1; y < ny - 1; y++) for (x = 0; x < nx; x++) {
      i = y * nx + x;
      if (solid[i]) { um2[i] = 0; continue; }
      v = 0; near = y - R < 1 || y + R > ny - 2 ? 1 : 0;
      a = y - R < 1 ? 1 - y : -R; b = y + R > ny - 2 ? ny - 2 - y : R;
      for (k = a; k <= b; k++) { w = tmp[i + k * nx]; if (w < 0) { w = -w; near = 1; } else if (w === 0 && solid[i + k * nx]) near = 1; if (w > v) v = w; }
      um2[i] = near ? v : v2[i];
    }
    // らせん流の補正: 川の中心より内側は遅く(たまりやすく)、外側は速い。
    // 1回に8行おきの行だけ、土砂かたまった土砂のある格子だけを更新する
    var hel = this.helical && this.deposit;
    if (hel) {
      this.facOn = true;
      var C = this.c, dep = this.dep;
      this.phase = (this.phase + 1) & 7;
      for (y = 1 + this.phase; y < ny - 1; y += 8) for (x = this.x0; x <= this.x1; x++) {
        i = y * nx + x;
        if (solid[i]) continue;
        if (um2[i] < 1e-8 || (C[i] < 1e-9 && dep[i] === 0)) { fac[i] = 1; continue; }
        // 断面をとる起点: まわりでいちばん速い格子(自分が本流の中なら自分)
        var js = i, top = UX[i] * UX[i] + UY[i] * UY[i];
        if (top < 0.6 * um2[i]) {
          var ya = y - R < 1 ? 1 : y - R, yb = y + R > ny - 2 ? ny - 2 : y + R;
          for (var yy = ya; yy <= yb; yy++) for (var xx = x - R; xx <= x + R; xx++) {
            var j = yy * nx + xx;
            if (solid[j]) continue;
            v = UX[j] * UX[j] + UY[j] * UY[j];
            if (v > top) { top = v; js = j; }
          }
        }
        fac[i] += 0.5 * ((top > 1e-8 ? this.bend(js, x, y, true) : 1) - fac[i]);   // 渦で向きがふらつくので、時間方向にならす
      }
    } else if (this.facOn) { fac.fill(1); this.facOn = false; }
    // 土砂の速さ / 水の速さ
    if (!(this.slip && this.deposit)) { if (this.alphaOn) { al.fill(1); this.alphaOn = false; } return; }
    this.alphaOn = true;
    var kE = this.ratio / this.uRef(), aB = 10 / this.Cz, Pc = this.Pc, x0 = this.x0, x1 = this.x1;
    for (y = 1; y < ny - 1; y++) for (x = 0; x < nx; x++) {
      i = y * nx + x;
      if (solid[i]) continue;
      if (x < x0 || x > x1) { al[i] = 1; continue; }   // 両端の吸収層では止めない
      var r = Math.sqrt(um2[i]) * fac[i] * kE;   // 流速 ÷ 限界流速
      var ab = r > 0.7 ? aB * (1 - 0.7 / r) : 0;
      if (ab > 1) ab = 1;
      w = r > 0 ? (2.5 - Pc / r) / 1.3 : 0;
      w = w < 0 ? 0 : w > 1 ? 1 : w;
      al[i] = ab + (1 - ab) * w;
    }
  };

  // 堆積と、たまった土砂の巻き上げ
  Morph.prototype.settle = function () {
    var sim = this.sim, nx = sim.nx, ny = sim.ny, n = sim.n, solid = sim.solid;
    var g = this.g, dep = this.dep, um2 = this.um2, fac = this.fac, fmap = sim.fricMap, fb = sim.fric || 0;
    var Un = this.uRef(), kD2 = (this.ratioD / Un) * (this.ratioD / Un), kE2 = (this.ratio / Un) * (this.ratio / Un);
    var rate = this.wsRate * this.every, Kdt = this.K * this.every / this.soft, emin = this.emin, e;
    for (var y = 1; y < ny - 1; y++) {
      for (var x = this.x0; x <= this.x1; x++) {
        var i = y * nx + x;
        if (solid[i]) continue;
        var d = dep[i], dq, v2 = um2[i] * fac[i] * fac[i], rd = v2 * kD2;
        if (rd < 1) {
          var c = g[i] + g[n + i] + g[2 * n + i] + g[3 * n + i] + g[4 * n + i];
          if (c < 1e-10) continue;
          dq = c * (1 - Math.exp(-rate * (1 - rd)));
          if (dq > 1 - d) dq = 1 - d;
          var s = 1 - dq / c;
          g[i] *= s; g[n + i] *= s; g[2 * n + i] *= s; g[3 * n + i] *= s; g[4 * n + i] *= s;
          d += dq;
        } else if (d > 0 && v2 * kE2 > 1) {
          dq = Kdt * (v2 * kE2 - 1);
          if (dq > d) dq = d;
          d -= dq; this.add(i, dq);
        } else continue;
        dep[i] = d;
        e = 1 - d > emin ? 1 - d : emin;
        fmap[i] = fb / (e * e * e);   // 浅くなった分だけ流れにくくする
      }
    }
  };

  // 土砂濃度 c の移流拡散: ∂c/∂t + u·∇c = D∇²c。固体の面は流束ゼロ(跳ね返し)
  Morph.prototype.transport = function () {
    var sim = this.sim, nx = sim.nx, ny = sim.ny, n = sim.n, solid = sim.solid, UX = sim.ux, UY = sim.uy;
    var g = this.g, h = this.h, C = this.c, AL = this.alpha, om = 1 / (3 * this.D + 0.5), out = 0, sup = 0, cin6 = this.cin / 6;
    for (var y = 1; y < ny - 1; y++) {
      for (var x = 0; x < nx; x++) {
        var i = y * nx + x;
        if (solid[i]) continue;
        var g0 = g[i], g1 = g[n + i], g2 = g[2 * n + i], g3 = g[3 * n + i], g4 = g[4 * n + i];
        var c = g0 + g1 + g2 + g3 + g4;
        C[i] = c;
        var a = c / 6, ux3 = 3 * AL[i] * UX[i], uy3 = 3 * AL[i] * UY[i];
        var p0 = g0 + om * (2 * a - g0);
        var p1 = g1 + om * (a * (1 + ux3) - g1), p3 = g3 + om * (a * (1 - ux3) - g3);
        var p2 = g2 + om * (a * (1 + uy3) - g2), p4 = g4 + om * (a * (1 - uy3) - g4);
        h[i] = p0;
        var j;
        if (x === nx - 1) { out += p1 - p3; h[3 * n + i] = p3; }           // 下流端: 勾配ゼロで流出
        else { j = i + 1; if (solid[j]) h[3 * n + i] = p1; else h[n + j] = p1; }
        if (x === 0) { out += p3; j = cin6 * (1 + ux3); h[n + i] = j; sup += j; } // 上流端: 濃度 cin の水が入る
        else { j = i - 1; if (solid[j]) h[n + i] = p3; else h[3 * n + j] = p3; }
        j = i + nx; if (solid[j]) h[4 * n + i] = p2; else h[2 * n + j] = p2;
        j = i - nx; if (solid[j]) h[2 * n + i] = p4; else h[4 * n + j] = p4;
      }
    }
    this.g = h; this.h = g;
    this.exported += out; this.supplied += sup;
  };

  // 岸の侵食: 土の格子が水に面していて、岸近くの流速が限界を超えたら
  //   dm/dt = −K · (τ/τc − 1) · (水に面した辺の数) / 削れにくさ,   τ/τc = (u/uC)²
  // 削れた分はとなりの水の格子に土砂として入る。残りが 0 になった格子は水になる
  Morph.prototype.erode = function () {
    var sim = this.sim, nx = sim.nx, ny = sim.ny, n = sim.n, solid = sim.solid, UX = sim.ux, UY = sim.uy;
    var g = this.g, m = this.m, ex = this.ex, R = this.R, V2 = this.v2;
    var Un = this.uRef(), k2 = (this.ratio / Un) * (this.ratio / Un), Kdt = this.K * this.every, top = 0, js = 0, hel = this.helical;
    for (var y = 1; y < ny - 1; y++) {
      for (var x = this.x0; x <= this.x1; x++) {
        var i = y * nx + x;
        if (solid[i] !== 3) continue;
        var nf = (solid[i + 1] ? 0 : 1) + (solid[i - 1] ? 0 : 1) + (solid[i + nx] ? 0 : 1) + (solid[i - nx] ? 0 : 1);
        if (!nf) { ex[i] = 0; continue; }
        var u2 = 0, ya = y - R < 1 ? 1 : y - R, yb = y + R > ny - 2 ? ny - 2 : y + R;
        for (var yy = ya; yy <= yb; yy++) {
          for (var xx = x - R; xx <= x + R; xx++) {
            var j = yy * nx + xx;
            if (solid[j]) continue;
            var v = V2[j];
            if (v > u2) { u2 = v; js = j; }
          }
        }
        var r2 = u2 * k2;                 // (v/uC)² = τ/τc
        if (hel && u2 > 1e-8) { var fac = this.bend(js, x, y, false); r2 *= fac * fac; }
        if (r2 > top) top = r2;
        ex[i] = r2 - 1;
        if (r2 <= 1) continue;
        var dm = Kdt * (r2 - 1) * nf / this.hard[i];
        if (dm > m[i]) dm = m[i];
        m[i] -= dm; this.eroded += dm;
        var q = dm / nf;
        if (!solid[i + 1]) this.add(i + 1, q);
        if (!solid[i - 1]) this.add(i - 1, q);
        if (!solid[i + nx]) this.add(i + nx, q);
        if (!solid[i - nx]) this.add(i - nx, q);
        if (m[i] <= 1e-6) {
          this.eroded += m[i]; this.add(i + (solid[i + 1] ? (solid[i - 1] ? (solid[i + nx] ? -nx : nx) : -1) : 1), m[i]);
          m[i] = 0; ex[i] = 0;
          sim.setSolid(i, 0);
          for (var k = 0; k < 5; k++) g[k * n + i] = 0;
        }
      }
    }
    this.maxRatio = Math.sqrt(top);
  };

  // 岸の格子 (px, py) に対する、らせん流の補正係数。js: 岸近くで流速が最大の水の格子
  // 曲率は、流れに直角な断面の真ん中(川の中心)で測る。岸のでっぱりを回りこむだけの局所的な曲がりは拾わない
  // water = true のときは水の格子用: 川の中心からの距離に比例させる(中心で 1)
  Morph.prototype.bend = function (js, px, py, water) {
    var sim = this.sim, nx = sim.nx, ny = sim.ny, solid = sim.solid, UX = sim.ux, UY = sim.uy;
    var xs = js % nx, ys = (js - xs) / nx, sp = Math.sqrt(UX[js] * UX[js] + UY[js] * UY[js]);
    if (sp < 1e-6) return 1;
    var nxl = -UY[js] / sp, nyl = UX[js] / sp, dist = [0, 0], t, cx, cy;   // 流れの左向きの法線
    var reach = water ? 48 : 80;   // 水の格子用は、岸が 48 格子(240 m)以内に見つからなければ川の断面とみなさない
    for (var k = 0; k < 2; k++) {
      var sg = k ? -1 : 1;
      for (t = 1; t < reach; t++) {
        cx = Math.round(xs + sg * nxl * t); cy = Math.round(ys + sg * nyl * t);
        if (cx < 0 || cx >= nx || cy < 1 || cy > ny - 2 || solid[cy * nx + cx]) break;
      }
      if (water && t === reach) return 1;
      dist[k] = t - 1;
    }
    var w = dist[0] + dist[1] + 1, half = (dist[0] - dist[1]) / 2;
    var mx = Math.round(xs + nxl * half), my = Math.round(ys + nyl * half);
    if (mx < 2 || mx > nx - 3 || my < 3 || my > ny - 4) return 1;
    var jm = my * nx + mx, u = UX[jm], v = UY[jm], q = Math.sqrt(u * u + v * v);
    if (q < 1e-4 || q < 0.5 * sp) return 1;   // 断面の真ん中が本流でない(中州の陰など)なら、ひとつの川の断面とみなせないので補正しない
    // 流線の曲率 κ = (u × (u·∇)u) / |u|³  (正 = 左へ曲がる)。差分は ±2 格子でとる
    var ux = (UX[jm + 2] - UX[jm - 2]) / 4, uy = (UX[jm + 2 * nx] - UX[jm - 2 * nx]) / 4;
    var vx = (UY[jm + 2] - UY[jm - 2]) / 4, vy = (UY[jm + 2 * nx] - UY[jm - 2 * nx]) / 4;
    var kap = (u * (u * vx + v * vy) - v * (u * ux + v * uy)) / (q * q * q);
    var off;
    if (water) {
      off = (px - xs) * nxl + (py - ys) * nyl - half;               // 中心から左へ測った距離
      off = off > w / 2 ? w / 2 : off < -w / 2 ? -w / 2 : off;
    } else off = (px - xs) * nxl + (py - ys) * nyl >= 0 ? w / 2 : -w / 2;   // 岸は流れの左か右か
    var fac = 1 - 0.5 * (this.A + this.F2) * off * kap;             // 曲がりの外側で 1 より大きい
    return fac < 0.3 ? 0.3 : fac > 2 ? 2 : fac;
  };

  Morph.prototype.add = function (j, q) {
    var n = this.sim.n, g = this.g, a = q / 6;
    g[j] += 2 * a; g[n + j] += a; g[2 * n + j] += a; g[3 * n + j] += a; g[4 * n + j] += a;
  };

  // ---- 地形のひな形 ----
  // 全体を土で埋めてから、中心線に沿って幅 2·hw の水路を掘る。両端の吸収層の中はまっすぐにしておく
  function smooth(t) { t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); }
  function carve(sim, yc, hw) {
    var nx = sim.nx, ny = sim.ny, x, y;
    for (y = 1; y < ny - 1; y++) for (x = 0; x < nx; x++) sim.solid[y * nx + x] = 3;
    for (var t = 0; t <= (nx - 1) * 4; t++) {
      var cx = t / 4, cy = yc(cx), r = typeof hw === 'function' ? hw(cx) : hw;
      for (y = Math.max(1, Math.floor(cy - r)); y <= Math.min(ny - 2, Math.ceil(cy + r)); y++)
        for (x = Math.max(0, Math.floor(cx - r)); x <= Math.min(nx - 1, Math.ceil(cx + r)); x++)
          if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r) sim.solid[y * nx + x] = 0;
    }
  }
  function rock(sim, test) {
    var nx = sim.nx, ny = sim.ny;
    for (var y = 1; y < ny - 1; y++) for (var x = 3; x < nx - 3; x++) if (test(x, y)) sim.solid[y * nx + x] = 2;
  }
  // 蛇行の中心線。波長は川幅の約11倍(実際の蛇行に多い比率)、曲がりは「川幅の半分 × 曲率 = 0.2」
  var MEANDER_HW = 0.045; // 川幅の半分 / ny
  function meanderLine(sim) {
    var nx = sim.nx, ny = sim.ny, a = sim.sponge.inL + 8, b = nx - 1 - sim.sponge.outL - 8, hw = ny * MEANDER_HW;
    var waves = Math.max(1, Math.floor((b - a) / (22 * hw) * 4) / 4), lam = (b - a) / waves, k = 2 * Math.PI / lam;
    var A = 0.2 / (hw * k * k);
    var f = function (x) { return ny / 2 + A * smooth((x - a) / 40) * smooth((b - x) / 40) * Math.sin(k * (x - a)); };
    f.a = a; f.b = b; f.lam = lam; f.A = A; f.hw = hw;
    return f;
  }
  var TERRAINS = {
    // 蛇行: カーブの外側(攻撃斜面)に速い流れが当たる
    meander: function (sim) { var yc = meanderLine(sim); carve(sim, yc, yc.hw); },
    // 護岸: 同じ蛇行で、2つ目のカーブの外側だけを岩(護岸)で固める
    revet: function (sim) {
      var yc = meanderLine(sim), nx = sim.nx;
      carve(sim, yc, yc.hw);
      rock(sim, function (x, y) {
        if (sim.solid[y * nx + x] !== 3 || x < yc.a + yc.lam * 0.55 || x > yc.a + yc.lam * 1.05) return false;
        if (y > yc(x)) return false; // 谷側のカーブの外側 = 下の岸
        for (var dy = 1; dy <= 3; dy++) for (var dx = -3; dx <= 3; dx++) if (!sim.solid[(y + dy) * nx + x + dx]) return true;
        return false;
      });
    },
    // 狭窄部: 川幅がせばまる所で流れが速くなる
    narrow: function (sim) {
      var ny = sim.ny, nx = sim.nx;
      carve(sim, function () { return ny / 2; }, function (x) { return ny * 0.24 - ny * 0.13 * Math.exp(-Math.pow((x - nx * 0.42) / (nx * 0.07), 2)); });
    },
    // 水制: 岸から突き出た岩が流れを対岸へ押しやる
    groyne: function (sim) {
      var ny = sim.ny, nx = sim.nx, hw = ny * 0.22;
      carve(sim, function () { return ny / 2; }, hw);
      for (var k = 0; k < 3; k++) (function (x0) {
        rock(sim, function (x, y) { return x >= x0 && x < x0 + 3 && y > ny / 2 + hw * 0.1 && y < ny / 2 + hw + 4; });
      })(Math.round(nx * (0.3 + 0.13 * k)));
    },
    // 河口: せまい川が広い水面に出て、流れが急に遅くなる
    mouth: function (sim) {
      var ny = sim.ny, nx = sim.nx;
      carve(sim, function () { return ny / 2; }, function (x) { return ny * (0.07 + 0.35 * smooth((x - nx * 0.33) / (nx * 0.05))); });
    },
    // 岩の中州: 流れが二手に分かれて両岸に寄る
    island: function (sim) {
      var ny = sim.ny, nx = sim.nx, hw = ny * 0.2;
      carve(sim, function () { return ny / 2; }, hw);
      rock(sim, function (x, y) { var dx = (x - nx * 0.4) / (nx * 0.07), dy = (y - ny / 2 - 0.5) / (hw * 0.5); return dx * dx + dy * dy <= 1; });
    },
  };
  // 地形を作り直す。seed で土の削れにくさのむら(±20%)を決める
  Morph.prototype.build = function (name, seed) {
    var sim = this.sim, nx = sim.nx, ny = sim.ny, x, y;
    TERRAINS[name](sim);
    for (x = 0; x < nx; x++) { sim.solid[x] = 1; sim.solid[(ny - 1) * nx + x] = 1; }
    var s = seed || 12345, cell = 10, gw = Math.ceil(nx / cell) + 2, gh = Math.ceil(ny / cell) + 2, grid = new Float32Array(gw * gh);
    for (var k = 0; k < grid.length; k++) { s = (s * 16807) % 2147483647; grid[k] = s / 2147483647; }
    for (y = 0; y < ny; y++) for (x = 0; x < nx; x++) {
      var fx = x / cell, fy = y / cell, ix = Math.floor(fx), iy = Math.floor(fy), tx = smooth(fx - ix), ty = smooth(fy - iy);
      var v = (grid[iy * gw + ix] * (1 - tx) + grid[iy * gw + ix + 1] * tx) * (1 - ty) + (grid[(iy + 1) * gw + ix] * (1 - tx) + grid[(iy + 1) * gw + ix + 1] * tx) * ty;
      this.hard[y * nx + x] = 0.8 + 0.4 * v;
    }
    sim.resetFlow();
    this.capture();
  };

  var api = { grain: grain, mode: mode, Morph: Morph, terrains: Object.keys(TERRAINS), meanderLine: meanderLine };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Sediment = api;
})(this);
