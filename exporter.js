/* High-quality CPU renderer for outer-billiards (stage one & stage two).
 * Shared by the page's "高画质导出" dialog (runs in Web Workers, tiled) and by node tests.
 * Double precision; arbitrary n (practically up to a few thousand), polygons up to 12 vertices,
 * supersampling S x S, pure-hue or reference-like 2D colour wheel, optional seam lines.
 *
 * renderBand(job) is SELF-CONTAINED (no outside identifiers) so its source can be stringified
 * into a Blob Worker.
 */
(function (root) {
  'use strict';

  function renderBand(job) {
    'use strict';
    const TAU = Math.PI * 2;
    const VH = 5.4, BRIGHT = 0.70;
    const W = job.W, H = job.H, y0 = job.y0, y1 = job.y1, S = job.S | 0;
    const stage = job.stage, cx = job.cx, cy = job.cy, zoom = job.zoom;
    const n = job.n, pal = job.pal | 0, sing = job.sing;
    const circle = !!job.circle, radius = job.radius || 0;
    const KX = job.KX || [], KY = job.KY || [], m = job.m || 0;
    const bx = job.ballX, by = job.ballY;
    const wpp = (VH / zoom) / H;            // world units per output pixel
    const pw = VH / (900 * zoom);           // "reference CSS pixel" in world -> proportional widths
    const markerR = 8.6 * pw;               // ball marker radius (world)  (~0.95% of image height)
    const rimW = 1.6 * pw;
    const hgt = y1 - y0;
    const out = new Uint8ClampedArray(hgt * W * 4);
    const hvx = new Float64Array(13), hvy = new Float64Array(13);
    const c3 = new Float64Array(3);
    const r3 = new Float64Array(3);
    const s2l = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const l2s = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
    const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

    function hue2rgb(h, o) {
      for (let k = 0; k < 3; k++) {
        const off = k === 0 ? 0 : (k === 1 ? 2 / 3 : 1 / 3);
        let x = (h + off) % 1; if (x < 0) x += 1;
        let v = Math.abs(x * 6 - 3) - 1;
        o[k] = v < 0 ? 0 : (v > 1 ? 1 : v);
      }
    }
    // Base colouring C0(q): pal 0 = pure hue * 0.70; pal 1 = reference-like 2D wheel
    // (hue = direction + offset, near |q| pale/light, far |q| dark & saturated).
    function paletteColor(qx, qy, o) {
      const ang = Math.atan2(qy, qx) / TAU + 0.5;
      hue2rgb(ang + (pal === 1 ? 0.707 : 0), c3);
      if (pal === 1) {
        // vivid fit (see index.html paletteColor): star stays pale, mid range saturated & brighter
        const rr = Math.sqrt(qx * qx + qy * qy);
        const S = 0.08 + 0.92 * Math.pow(Math.min(1, rr / 1.25), 1.2);
        const V = 0.46 + 0.48 * Math.exp(-Math.pow(rr / 2.2, 1.6));
        const base = V * (1 - S);
        o[0] = base + V * S * c3[0]; o[1] = base + V * S * c3[1]; o[2] = base + V * S * c3[2];
      } else {
        o[0] = c3[0] * BRIGHT; o[1] = c3[1] * BRIGHT; o[2] = c3[2] * BRIGHT;
      }
    }
    function tableSD(x, y) {
      if (circle) return Math.sqrt(x * x + y * y) - radius;
      let sd = -1e30;
      for (let i = 0; i < m; i++) {
        const j = i + 1 === m ? 0 : i + 1;
        const ex = KX[j] - KX[i], ey = KY[j] - KY[i];
        const L = Math.sqrt(ex * ex + ey * ey);
        // outward normal of a CCW edge
        sd = Math.max(sd, ((x - KX[i]) * ey + (y - KY[i]) * (-ex)) / L);
      }
      return sd;
    }
    function seamDist(x, y) {
      if (circle) return 1e9;
      let best = 1e9;
      for (let i = 0; i < m; i++) {
        const j = i + 1 === m ? 0 : i + 1;
        const a = KX[i], b = KY[i];
        const ex = KX[j] - a, ey = KY[j] - b;
        const L = Math.sqrt(ex * ex + ey * ey);
        if (L < 1e-9) continue;
        const ux = ex / L, uy = ey / L;
        const dx = x - KX[j], dy = y - KY[j];
        const t = Math.max(0, dx * ux + dy * uy);
        const ddx = dx - ux * t, ddy = dy - uy * t;
        const d = Math.sqrt(ddx * ddx + ddy * ddy);
        if (d < best) best = d;
      }
      return best;
    }
    // One colour sample in sRGB [0,1], written into o.
    function colorAt(x, y, o) {
      const sd = tableSD(x, y);
      if (stage === 2) {
        // ---- K_x = conv(K u {x}) ----
        let hn;
        if (sd <= 0) {
          hn = m;
          for (let i = 0; i < m; i++) { hvx[i] = KX[i]; hvy[i] = KY[i]; }
        } else {
          let bL = -1e30, bR = 1e30, tL = 0, tR = 0;
          for (let i = 0; i < m; i++) {
            const ip = i === 0 ? m - 1 : i - 1, inx = i + 1 === m ? 0 : i + 1;
            const dx = KX[i] - x, dy = KY[i] - y;
            const a = dx * (KY[inx] - KY[i]) - dy * (KX[inx] - KX[i]);
            const b = dx * (KY[ip] - KY[i]) - dy * (KX[ip] - KX[i]);
            const mn = a < b ? a : b, mx = a > b ? a : b;
            if (mn > bL) { bL = mn; tL = i; }
            if (mx < bR) { bR = mx; tR = i; }
          }
          const chain = ((tR - tL + m) % m) + 1;
          hn = chain + 1;
          hvx[0] = x; hvy[0] = y;
          for (let k = 0; k < chain; k++) { const idx = (tL + k) % m; hvx[k + 1] = KX[idx]; hvy[k + 1] = KY[idx]; }
        }
        // enclosed?  P inside K_x -> black
        let enclosed = true;
        for (let i = 0; i < hn; i++) {
          const j = i + 1 === hn ? 0 : i + 1;
          if ((hvx[j] - hvx[i]) * (by - hvy[i]) - (hvy[j] - hvy[i]) * (bx - hvx[i]) < -1e-6) { enclosed = false; break; }
        }
        if (enclosed) {
          o[0] = 0; o[1] = 0; o[2] = 0;
        } else {
          let qx = bx, qy = by;
          for (let k = 0; k < n; k++) {
            let best = 1e30, bvx = hvx[0], bvy = hvy[0];
            for (let i = 0; i < hn; i++) {
              const ip = i === 0 ? hn - 1 : i - 1, inx = i + 1 === hn ? 0 : i + 1;
              const dx = hvx[i] - qx, dy = hvy[i] - qy;
              const a = dx * (hvy[inx] - hvy[i]) - dy * (hvx[inx] - hvx[i]);
              const b = dx * (hvy[ip] - hvy[i]) - dy * (hvx[ip] - hvx[i]);
              const mx = a > b ? a : b;
              if (mx < best) { best = mx; bvx = hvx[i]; bvy = hvy[i]; }
            }
            qx = 2 * bvx - qx; qy = 2 * bvy - qy;
          }
          paletteColor(qx, qy, o);
        }
        // green felt original table on top (anti-aliased by half a pixel)
        const tg = 1 - smooth(-wpp, wpp, sd);
        if (tg > 0) { o[0] += (25 / 255 - o[0]) * tg; o[1] += (137 / 255 - o[1]) * tg; o[2] += (61 / 255 - o[2]) * tg; }
        // white ball marker with a thin dark rim
        const bdx = x - bx, bdy = y - by;
        const bd = Math.sqrt(bdx * bdx + bdy * bdy);
        const darkA = 1 - smooth(markerR * 1.18 - wpp, markerR * 1.18 + wpp, bd);
        if (darkA > 0) { const k = darkA * 0.92; o[0] += (0.02 - o[0]) * k; o[1] += (0.02 - o[1]) * k; o[2] += (0.025 - o[2]) * k; }
        const whiteA = 1 - smooth(markerR - wpp, markerR + wpp, bd);
        if (whiteA > 0) { o[0] += (0.97 - o[0]) * whiteA; o[1] += (0.97 - o[1]) * whiteA; o[2] += (0.98 - o[2]) * whiteA; }
        return;
      }
      // ---- stage one ----
      let qx, qy;
      if (circle) {
        qx = x; qy = y;
        const RR = radius * radius;
        for (let k = 0; k < n; k++) {
          const d2 = qx * qx + qy * qy;
          const cc = radius * Math.sqrt(Math.max(d2 - RR, 0)) / d2;
          const tx = (RR / d2) * qx + cc * qy, ty = (RR / d2) * qy - cc * qx;
          qx = 2 * tx - qx; qy = 2 * ty - qy;
        }
        const seam = 1e9;
        paletteColor(qx, qy, o);
        // shadow, table, rim
        o[0] *= 1 - 0.5 * Math.exp(-Math.max(sd, 0) * 9 * zoom);
        o[1] *= 1 - 0.5 * Math.exp(-Math.max(sd, 0) * 9 * zoom);
        o[2] *= 1 - 0.5 * Math.exp(-Math.max(sd, 0) * 9 * zoom);
        void seam;
      } else {
        qx = x; qy = y;
        let seam = 1e9;
        for (let k = 0; k < n; k++) {
          if (sing) { const sd2 = seamDist(qx, qy); if (sd2 < seam) seam = sd2; }
          let best = 1e30, bvx = KX[0], bvy = KY[0];
          for (let i = 0; i < m; i++) {
            const ip = i === 0 ? m - 1 : i - 1, inx = i + 1 === m ? 0 : i + 1;
            const dx = KX[i] - qx, dy = KY[i] - qy;
            const a = dx * (KY[inx] - KY[i]) - dy * (KX[inx] - KX[i]);
            const b = dx * (KY[ip] - KY[i]) - dy * (KX[ip] - KX[i]);
            const mx = a > b ? a : b;
            if (mx < best) { best = mx; bvx = KX[i]; bvy = KY[i]; }
          }
          qx = 2 * bvx - qx; qy = 2 * bvy - qy;
        }
        paletteColor(qx, qy, o);
        const shadow = 1 - 0.5 * Math.exp(-Math.max(sd, 0) * 9 * zoom);
        o[0] *= shadow; o[1] *= shadow; o[2] *= shadow;
        if (sing && seam < 1e8) {
          const line = 1 - smooth(0.30, 1.00, seam / pw);
          const k = line * 0.92;
          o[0] += (0.95 - o[0]) * k; o[1] += (0.95 - o[1]) * k; o[2] += (0.97 - o[2]) * k;
        }
      }
      // stage-one table (dark gradient) + rim
      const ty = smooth(-1.6, 1.6, y);
      const tr = 0.027 + (0.105 - 0.027) * ty, tg2 = 0.035 + (0.125 - 0.035) * ty, tb = 0.051 + (0.188 - 0.051) * ty;
      const inside = 1 - smooth(-wpp, wpp, sd);
      if (inside > 0) { o[0] += (tr - o[0]) * inside; o[1] += (tg2 - o[1]) * inside; o[2] += (tb - o[2]) * inside; }
      const rim = 1 - smooth(rimW - wpp, rimW + wpp, Math.abs(sd));
      if (rim > 0) { const k = rim * 0.95; o[0] += (0.90 - o[0]) * k; o[1] += (0.90 - o[1]) * k; o[2] += (0.92 - o[2]) * k; }
    }

    let idx = 0;
    const invS = 1 / S;
    for (let py = y0; py < y1; py++) {
      for (let px = 0; px < W; px++) {
        let ar = 0, ag = 0, ab = 0;
        for (let sy = 0; sy < S; sy++) {
          const wy = cy + (H / 2 - (py + (sy + 0.5) * invS)) * wpp;
          for (let sx = 0; sx < S; sx++) {
            const wx = cx + (px + (sx + 0.5) * invS - W / 2) * wpp;
            colorAt(wx, wy, r3);
            ar += s2l(r3[0]); ag += s2l(r3[1]); ab += s2l(r3[2]);
          }
        }
        const inv = 1 / (S * S);
        out[idx++] = Math.round(l2s(ar * inv) * 255);
        out[idx++] = Math.round(l2s(ag * inv) * 255);
        out[idx++] = Math.round(l2s(ab * inv) * 255);
        out[idx++] = 255;
      }
    }
    return out;
  }

  function makeWorkerSource() {
    return 'const renderBand = ' + renderBand.toString() + ';\n' +
      'self.onmessage = function (e) { var j = e.data; var buf = renderBand(j); self.postMessage({ jobId: j.jobId, y0: j.y0, y1: j.y1, buf: buf }, [buf.buffer]); };\n';
  }

  const API = { renderBand: renderBand, makeWorkerSource: makeWorkerSource, VH: 5.4 };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.HQ = API;
})(typeof self !== 'undefined' ? self : this);
