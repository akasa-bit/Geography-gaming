// 格子ボルツマン法 (D2Q9, BGK衝突 + Smagorinsky LES) による2次元非圧縮流れのソルバー。
// 低マッハ数の極限でナビエ–ストークス方程式を再現する(Chapman–Enskog 展開)。
// 単位はすべて格子単位: Δx = Δt = 1, 音速 cs = 1/√3, 動粘性係数 ν = (τ − 1/2)/3。
(function (root) {
  'use strict';
  var EX = [0, 1, 0, -1, 0, 1, -1, -1, 1];
  var EY = [0, 0, 1, 0, -1, 1, 1, -1, -1];
  var W = [4 / 9, 1 / 9, 1 / 9, 1 / 9, 1 / 9, 1 / 36, 1 / 36, 1 / 36, 1 / 36];
  var OPP = [0, 3, 4, 1, 2, 7, 8, 5, 6];

  // solid: 0 = 水, 1 = 岸(上下の壁), 2 = 障害物(力を集計する)
  function LBM(nx, ny) {
    this.nx = nx; this.ny = ny;
    var n = this.n = nx * ny;
    this.f = new Float32Array(9 * n);
    this.g = new Float32Array(9 * n);
    this.rho = new Float32Array(n);
    this.ux = new Float32Array(n);
    this.uy = new Float32Array(n);
    this.solid = new Uint8Array(n);
    this.post = new Float64Array(9);
    this.U = 0.1;      // 流入速度(格子単位)
    this.nu = 0.02;    // 動粘性係数(格子単位)
    this.cs = 0.1;     // Smagorinsky 定数(0 で純粋な BGK)
    this.fx = 0; this.fy = 0; // 直前の1ステップで障害物が受けた力
    this.time = 0;
    this.unstable = false;
    for (var x = 0; x < nx; x++) { this.solid[x] = 1; this.solid[(ny - 1) * nx + x] = 1; }
    this.resetFlow();
  }

  LBM.prototype.setEq = function (arr, i, rho, ux, uy) {
    var n = this.n, usq = 1.5 * (ux * ux + uy * uy);
    for (var q = 0; q < 9; q++) {
      var cu = 3 * (EX[q] * ux + EY[q] * uy);
      arr[q * n + i] = W[q] * rho * (1 + cu + 0.5 * cu * cu - usq);
    }
  };

  // 水のある所すべてを一様流(密度1, 速度U)にする
  LBM.prototype.resetFlow = function () {
    var n = this.n;
    for (var i = 0; i < n; i++) {
      if (this.solid[i]) { this.rho[i] = 1; this.ux[i] = 0; this.uy[i] = 0; continue; }
      this.setEq(this.f, i, 1, this.U, 0);
      this.rho[i] = 1; this.ux[i] = this.U; this.uy[i] = 0;
    }
    this.time = 0; this.unstable = false;
  };

  // 障害物を置く/消す。消した所は静止した水で埋める
  LBM.prototype.setSolid = function (i, v) {
    if (this.solid[i] === v || this.solid[i] === 1) return;
    this.solid[i] = v;
    if (v === 0) {
      this.setEq(this.f, i, 1, 0, 0);
      this.rho[i] = 1;
    }
    this.ux[i] = 0; this.uy[i] = 0;
  };

  LBM.prototype.step = function () {
    var nx = this.nx, ny = this.ny, n = this.n;
    var f = this.f, g = this.g, solid = this.solid, R = this.rho, UX = this.ux, UY = this.uy;
    var post = this.post;
    var U = this.U, tau0 = 3 * this.nu + 0.5, C = 18 * Math.SQRT2 * this.cs * this.cs;
    var x, y, i, j, s, q;

    // 境界: 上流端は速度 U の一様流(密度は隣の列から外挿)、
    // 下流端は圧力一定(密度 1、速度は隣の列から外挿 = 勾配ゼロ)
    for (y = 1; y < ny - 1; y++) {
      i = y * nx;
      if (!solid[i]) {
        var r0 = 0;
        if (!solid[i + 1]) for (q = 0; q < 9; q++) r0 += f[q * n + i + 1];
        this.setEq(f, i, r0 > 0.2 ? r0 : 1, U, 0);
      }
      var o = i + nx - 1, p = o - 1;
      if (!solid[o]) {
        var r = 0, mx = 0, my = 0;
        if (!solid[p]) for (q = 0; q < 9; q++) { var v = f[q * n + p]; r += v; mx += EX[q] * v; my += EY[q] * v; }
        if (r > 0.2) this.setEq(f, o, 1, mx / r, my / r);
        else this.setEq(f, o, 1, 0, 0);
      }
    }

    var Fx = 0, Fy = 0, bad = false;
    for (y = 1; y < ny - 1; y++) {
      for (x = 0; x < nx; x++) {
        i = y * nx + x;
        if (solid[i]) continue;
        var f0 = f[i], f1 = f[n + i], f2 = f[2 * n + i], f3 = f[3 * n + i], f4 = f[4 * n + i],
          f5 = f[5 * n + i], f6 = f[6 * n + i], f7 = f[7 * n + i], f8 = f[8 * n + i];
        var rho = f0 + f1 + f2 + f3 + f4 + f5 + f6 + f7 + f8;
        if (!(rho > 0.2 && rho < 5)) { bad = true; rho = 1; }
        var ux = (f1 - f3 + f5 - f6 - f7 + f8) / rho;
        var uy = (f2 - f4 + f5 + f6 - f7 - f8) / rho;
        R[i] = rho; UX[i] = ux; UY[i] = uy;

        var usq = 1.5 * (ux * ux + uy * uy);
        var a = W[0] * rho, b = W[1] * rho, c = W[5] * rho;
        var e0 = a * (1 - usq);
        var e1 = b * (1 + 3 * ux + 4.5 * ux * ux - usq);
        var e2 = b * (1 + 3 * uy + 4.5 * uy * uy - usq);
        var e3 = b * (1 - 3 * ux + 4.5 * ux * ux - usq);
        var e4 = b * (1 - 3 * uy + 4.5 * uy * uy - usq);
        var s5 = ux + uy, s6 = -ux + uy;
        var e5 = c * (1 + 3 * s5 + 4.5 * s5 * s5 - usq);
        var e6 = c * (1 + 3 * s6 + 4.5 * s6 * s6 - usq);
        var e7 = c * (1 - 3 * s5 + 4.5 * s5 * s5 - usq);
        var e8 = c * (1 - 3 * s6 + 4.5 * s6 * s6 - usq);

        // 非平衡応力 Π から乱流粘性(Smagorinsky)を足した緩和時間 τ を求める
        var tau = tau0;
        if (C > 0) {
          var n1 = f1 - e1, n2 = f2 - e2, n3 = f3 - e3, n4 = f4 - e4,
            n5 = f5 - e5, n6 = f6 - e6, n7 = f7 - e7, n8 = f8 - e8;
          var pxx = n1 + n3 + n5 + n6 + n7 + n8;
          var pyy = n2 + n4 + n5 + n6 + n7 + n8;
          var pxy = n5 - n6 + n7 - n8;
          var Q = Math.sqrt(pxx * pxx + pyy * pyy + 2 * pxy * pxy);
          tau = 0.5 * (tau0 + Math.sqrt(tau0 * tau0 + C * Q / rho));
        }
        var om = 1 / tau;
        var p0 = f0 + om * (e0 - f0), p1 = f1 + om * (e1 - f1), p2 = f2 + om * (e2 - f2),
          p3 = f3 + om * (e3 - f3), p4 = f4 + om * (e4 - f4), p5 = f5 + om * (e5 - f5),
          p6 = f6 + om * (e6 - f6), p7 = f7 + om * (e7 - f7), p8 = f8 + om * (e8 - f8);

        // 並進(押し出し型)。固体に向かう分布は跳ね返し(bounce-back)、障害物が受ける運動量を数える
        if (x > 0 && x < nx - 1) {
          g[i] = p0;
          j = i + 1; s = solid[j]; if (s) { g[3 * n + i] = p1; if (s === 2) { Fx += 2 * p1; } } else g[1 * n + j] = p1;
          j = i + nx; s = solid[j]; if (s) { g[4 * n + i] = p2; if (s === 2) { Fy += 2 * p2; } } else g[2 * n + j] = p2;
          j = i - 1; s = solid[j]; if (s) { g[1 * n + i] = p3; if (s === 2) { Fx -= 2 * p3; } } else g[3 * n + j] = p3;
          j = i - nx; s = solid[j]; if (s) { g[2 * n + i] = p4; if (s === 2) { Fy -= 2 * p4; } } else g[4 * n + j] = p4;
          j = i + 1 + nx; s = solid[j]; if (s) { g[7 * n + i] = p5; if (s === 2) { Fx += 2 * p5; Fy += 2 * p5; } } else g[5 * n + j] = p5;
          j = i - 1 + nx; s = solid[j]; if (s) { g[8 * n + i] = p6; if (s === 2) { Fx -= 2 * p6; Fy += 2 * p6; } } else g[6 * n + j] = p6;
          j = i - 1 - nx; s = solid[j]; if (s) { g[5 * n + i] = p7; if (s === 2) { Fx -= 2 * p7; Fy -= 2 * p7; } } else g[7 * n + j] = p7;
          j = i + 1 - nx; s = solid[j]; if (s) { g[6 * n + i] = p8; if (s === 2) { Fx += 2 * p8; Fy -= 2 * p8; } } else g[8 * n + j] = p8;
        } else {
          post[0] = p0; post[1] = p1; post[2] = p2; post[3] = p3; post[4] = p4; post[5] = p5; post[6] = p6; post[7] = p7; post[8] = p8;
          g[i] = p0;
          for (q = 1; q < 9; q++) {
            var xx = x + EX[q];
            if (xx < 0 || xx >= nx) continue;
            j = i + EX[q] + EY[q] * nx; s = solid[j];
            if (s) {
              g[OPP[q] * n + i] = post[q];
              if (s === 2) { Fx += 2 * post[q] * EX[q]; Fy += 2 * post[q] * EY[q]; }
            } else g[q * n + j] = post[q];
          }
        }
      }
    }
    this.f = g; this.g = f;
    this.fx = Fx; this.fy = Fy;
    this.time++;
    if (bad) this.unstable = true;
  };

  // 障害物の上下方向の投影: total = 障害物のある行の数, maxRun = いちばん長い連続部分(1つの物体の大きさ)
  LBM.prototype.frontal = function () {
    var nx = this.nx, ny = this.ny, total = 0, run = 0, maxRun = 0;
    for (var y = 1; y < ny - 1; y++) {
      var has = false;
      for (var x = 0; x < nx; x++) if (this.solid[y * nx + x] === 2) { has = true; break; }
      if (has) { total++; run++; if (run > maxRun) maxRun = run; } else run = 0;
    }
    return { total: total, maxRun: maxRun };
  };

  LBM.EX = EX; LBM.EY = EY; LBM.W = W; LBM.OPP = OPP;
  if (typeof module !== 'undefined' && module.exports) module.exports = LBM;
  else root.LBM = LBM;
})(this);
