// Interactive side-by-side SVG p-V diagrams for Section 2 (Screw vs Sliding-Vane)
(function () {
  let diagMode = 'both';
  let diagPdFrac = 0.48; // fraction of (pi - p1) for over-compression display

  function cssVar(name, fallback) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  }

  function buildDiagram(svgEl, opts) {
    const { hasClearance, n, vi, pdRatio, prefix } = opts;
    const W = 400, H = 290;
    const m = { l: 52, r: 22, t: 20, b: 42 };
    const pw = W - m.l - m.r;
    const ph = H - m.t - m.b;

    const p1 = 1.0;
    const V1 = 1.0;
    const Vm = hasClearance ? 0.065 : 0.0;
    const V2 = V1 / vi;
    const pi = p1 * Math.pow(V1 / V2, n);
    const pd = p1 + (pi - p1) * pdRatio;
    const V2d = V1 * Math.pow(p1 / pd, 1 / n);
    const V4 = hasClearance ? Vm * Math.pow(pi / p1, 1 / n) : 0.0;
    const V4d = hasClearance ? Vm * Math.pow(pd / p1, 1 / n) : 0.0;

    const pMax = pi * 1.18;
    const xOf = V => m.l + (V / 1.08) * pw;
    const yOf = p => m.t + ph - (p / pMax) * ph;

    const fg = cssVar('--foreground', '#e8eef7');
    const muted = cssVar('--muted-foreground', '#94a3b8');
    const border = cssVar('--border', '#475569');
    const bg = cssVar('--card', '#151c2a');
    const cDesign = cssVar('--chart-1', '#38bdf8');
    const cOver = cssVar('--error', '#f43f5e');
    const cWork = cssVar('--chart-2', '#22c55e');

    function compCurve(Va, Vb, steps) {
      const pts = [];
      for (let i = 0; i <= steps; i++) {
        const V = Va + (Vb - Va) * (i / steps);
        const p = p1 * Math.pow(V1 / V, n);
        pts.push([xOf(V), yOf(p)]);
      }
      return pts;
    }

    function reexpCurve(pTop, steps) {
      if (!hasClearance) return [[xOf(0), yOf(pTop)], [xOf(0), yOf(p1)]];
      const Vend = Vm * Math.pow(pTop / p1, 1 / n);
      const pts = [];
      for (let i = 0; i <= steps; i++) {
        const V = Vm + (Vend - Vm) * (i / steps);
        const p = pTop * Math.pow(Vm / V, n);
        pts.push([xOf(V), yOf(p)]);
      }
      return pts;
    }

    const toPath = pts => pts.map((pt, i) => (i === 0 ? 'M' : 'L') + pt[0].toFixed(1) + ',' + pt[1].toFixed(1)).join(' ');

    const cFull = compCurve(V1, V2, 42);
    const cSpike = compCurve(V2d, V2, 24);
    const rDesign = reexpCurve(pi, 16);
    const rOver = reexpCurve(pd, 16);

    const designPoly = [
      [xOf(V4), yOf(p1)],
      [xOf(V1), yOf(p1)],
      ...cFull,
      [xOf(Vm), yOf(pi)],
      ...rDesign
    ];

    const spikePoly = [
      ...cSpike,
      [xOf(V2), yOf(pd)],
      [xOf(V2d), yOf(pd)]
    ];

    const cToPd = compCurve(V1, V2d, 26);
    const overBasePoly = [
      [xOf(V4d), yOf(p1)],
      [xOf(V1), yOf(p1)],
      ...cToPd,
      [xOf(Vm), yOf(pd)],
      ...rOver
    ];

    const showDesign = diagMode === 'design' || diagMode === 'both';
    const showOver = diagMode === 'over' || diagMode === 'both';

    const pid = prefix + '-hatch';
    const aidBlue = prefix + '-arr-b';
    const aidRed = prefix + '-arr-r';

    let html = `
      <defs>
        <pattern id="${pid}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="6" stroke="${cOver}" stroke-width="1.6" stroke-opacity="0.58" />
        </pattern>
        <marker id="${aidBlue}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${cDesign}" />
        </marker>
        <marker id="${aidRed}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${cOver}" />
        </marker>
      </defs>

      <!-- Axes -->
      <line x1="${m.l}" y1="${m.t + ph}" x2="${W - m.r + 6}" y2="${m.t + ph}" stroke="${border}" stroke-width="1.5" />
      <line x1="${m.l}" y1="${m.t + ph}" x2="${m.l}" y2="${m.t - 4}" stroke="${border}" stroke-width="1.5" />
      <polygon points="${W - m.r + 10},${m.t + ph} ${W - m.r + 3},${m.t + ph - 3.5} ${W - m.r + 3},${m.t + ph + 3.5}" fill="${border}" />
      <polygon points="${m.l},${m.t - 9} ${m.l - 3.5},${m.t - 2} ${m.l + 3.5},${m.t - 2}" fill="${border}" />

      <text x="${m.l - 8}" y="${m.t - 2}" fill="${fg}" font-size="13" font-weight="700" text-anchor="end">p</text>
      <text x="${W - m.r + 4}" y="${m.t + ph + 18}" fill="${fg}" font-size="13" font-weight="700" text-anchor="end">V</text>

      <!-- Reference dashed lines -->
      <line x1="${m.l}" y1="${yOf(p1)}" x2="${xOf(V1)}" y2="${yOf(p1)}" stroke="${border}" stroke-dasharray="3,3" stroke-opacity="0.5" />
      <line x1="${xOf(V1)}" y1="${yOf(p1)}" x2="${xOf(V1)}" y2="${m.t + ph}" stroke="${border}" stroke-dasharray="3,3" stroke-opacity="0.55" />
      <line x1="${xOf(V2)}" y1="${yOf(pi)}" x2="${xOf(V2)}" y2="${m.t + ph}" stroke="${border}" stroke-dasharray="3,3" stroke-opacity="0.55" />
      ${hasClearance ? `<line x1="${xOf(Vm)}" y1="${yOf(pi)}" x2="${xOf(Vm)}" y2="${m.t + ph}" stroke="${border}" stroke-dasharray="2,3" stroke-opacity="0.55" />` : ''}

      <!-- Axis labels -->
      <text x="${m.l - 7}" y="${yOf(p1) + 4}" fill="${muted}" font-size="12" text-anchor="end">p₁</text>
      <text x="${m.l - 7}" y="${yOf(pi) + 4}" fill="${showDesign ? cDesign : muted}" font-size="12" font-weight="700" text-anchor="end">pᵢ</text>
      ${showOver ? `<text x="${m.l - 7}" y="${yOf(pd) + 4}" fill="${cOver}" font-size="12" font-weight="700" text-anchor="end">p<tspan dy="3" font-size="9.5">d</tspan></text>` : ''}

      <text x="${xOf(V1)}" y="${m.t + ph + 17}" fill="${muted}" font-size="12" text-anchor="middle">V₁</text>
      <text x="${xOf(V2)}" y="${m.t + ph + 17}" fill="${muted}" font-size="12" text-anchor="middle">V₂</text>
      ${hasClearance
        ? `<text x="${xOf(Vm) + 2}" y="${m.t + ph + 17}" fill="${muted}" font-size="12" text-anchor="middle">Vₘ</text>`
        : `<text x="${m.l}" y="${m.t + ph + 17}" fill="${muted}" font-size="12" text-anchor="middle">0</text>`}
    `;

    if (diagMode === 'design') {
      html += `<path d="${toPath(designPoly)} Z" fill="${cDesign}" fill-opacity="0.14" />`;
    } else if (showOver) {
      html += `<path d="${toPath(overBasePoly)} Z" fill="${cWork}" fill-opacity="0.11" />`;
      html += `<path d="${toPath(spikePoly)} Z" fill="url(#${pid})" stroke="${cOver}" stroke-width="1" stroke-opacity="0.45" />`;
    }

    if (showDesign) {
      const dash = diagMode === 'both' ? 'stroke-dasharray="5,4"' : '';
      const op = diagMode === 'both' ? '0.80' : '1';
      const sw = diagMode === 'both' ? '2' : '2.4';
      html += `<line x1="${xOf(V4)}" y1="${yOf(p1)}" x2="${xOf(V1)}" y2="${yOf(p1)}" stroke="${cDesign}" stroke-width="${sw}" stroke-opacity="${op}" ${dash} />`;
      html += `<path d="${toPath(cFull)}" fill="none" stroke="${cDesign}" stroke-width="${sw}" stroke-opacity="${op}" ${dash} />`;
      html += `<line x1="${xOf(V2)}" y1="${yOf(pi)}" x2="${xOf(Vm)}" y2="${yOf(pi)}" stroke="${cDesign}" stroke-width="${sw}" stroke-opacity="${op}" ${dash} />`;
      html += `<path d="${toPath(rDesign)}" fill="none" stroke="${cDesign}" stroke-width="${sw}" stroke-opacity="${op}" ${dash} />`;

      if (diagMode === 'design') {
        const midS = 0.5 * (xOf(V4) + xOf(V1));
        html += `<line x1="${midS - 12}" y1="${yOf(p1)}" x2="${midS + 10}" y2="${yOf(p1)}" stroke="${cDesign}" stroke-width="2" marker-end="url(#${aidBlue})" />`;
        const midD = 0.5 * (xOf(V2) + xOf(Vm));
        html += `<line x1="${midD + 10}" y1="${yOf(pi)}" x2="${midD - 10}" y2="${yOf(pi)}" stroke="${cDesign}" stroke-width="2" marker-end="url(#${aidBlue})" />`;
        const pMid = cFull[Math.floor(cFull.length * 0.48)];
        const pMidNext = cFull[Math.floor(cFull.length * 0.54)];
        html += `<line x1="${pMid[0]}" y1="${pMid[1]}" x2="${pMidNext[0]}" y2="${pMidNext[1]}" stroke="${cDesign}" stroke-width="2" marker-end="url(#${aidBlue})" />`;

        html += `<text x="${midS}" y="${yOf(p1) - 8}" fill="${fg}" font-size="12" text-anchor="middle">Admisión</text>`;
        html += `<text x="${midD}" y="${yOf(pi) - 8}" fill="${fg}" font-size="12" text-anchor="middle">Descarga</text>`;
        html += `<text x="${xOf(0.68)}" y="${yOf(p1 + (pi - p1) * 0.42)}" fill="${cDesign}" font-size="12" font-weight="700">p·Vⁿ = cte</text>`;
      }
    }

    if (showOver) {
      html += `<line x1="${m.l}" y1="${yOf(pd)}" x2="${xOf(V2d)}" y2="${yOf(pd)}" stroke="${cOver}" stroke-dasharray="3,3" stroke-opacity="0.45" />`;
      html += `<line x1="${xOf(V4d)}" y1="${yOf(p1)}" x2="${xOf(V1)}" y2="${yOf(p1)}" stroke="${cOver}" stroke-width="2.3" />`;
      html += `<path d="${toPath(cFull)}" fill="none" stroke="${cOver}" stroke-width="2.3" />`;
      html += `<line x1="${xOf(V2)}" y1="${yOf(pi)}" x2="${xOf(V2)}" y2="${yOf(pd) - 2}" stroke="${cOver}" stroke-width="2.5" marker-end="url(#${aidRed})" />`;
      html += `<line x1="${xOf(V2)}" y1="${yOf(pd)}" x2="${xOf(Vm)}" y2="${yOf(pd)}" stroke="${cOver}" stroke-width="2.3" />`;
      html += `<path d="${toPath(rOver)}" fill="none" stroke="${cOver}" stroke-width="2.3" />`;

      const sx = xOf(V2) + 8;
      const sy = yOf(pd + (pi - pd) * 0.55);
      html += `<text x="${xOf(0.55)}" y="${yOf(pi) + 4}" fill="${cOver}" font-size="12" font-weight="700">Sobrecompresión</text>`;
      html += `<text x="${xOf(0.55)}" y="${yOf(pi) + 19}" fill="${cOver}" font-size="12">(trabajo perdido)</text>`;
      html += `<line x1="${xOf(0.53)}" y1="${yOf(pi) + 8}" x2="${sx + 6}" y2="${sy}" stroke="${cOver}" stroke-width="1.15" stroke-opacity="0.85" />`;
    }

    function dot(x, y, color, label, dx, dy) {
      return `
        <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.6" fill="${color}" stroke="${bg}" stroke-width="1.3" />
        <text x="${(x + dx).toFixed(1)}" y="${(y + dy).toFixed(1)}" fill="${fg}" font-size="12" font-weight="700">${label}</text>
      `;
    }

    const mainCol = showOver ? cOver : cDesign;
    html += dot(xOf(V1), yOf(p1), mainCol, '1', 6, -4);
    html += dot(xOf(V2), yOf(pi), mainCol, '2', -4, -9);

    if (showDesign && !showOver) {
      html += dot(xOf(Vm), yOf(pi), cDesign, '3', 6, -7);
      html += dot(xOf(V4), yOf(p1), cDesign, hasClearance ? '4' : '0', 7, hasClearance ? 13 : -7);
    }
    if (showOver) {
      html += dot(xOf(V2), yOf(pd), cOver, '2*', 6, 14);
      html += dot(xOf(Vm), yOf(pd), cOver, "3'", 5, -7);
      if (hasClearance) {
        html += dot(xOf(V4d), yOf(p1), cOver, '4', 7, 14);
      } else {
        html += dot(xOf(0), yOf(p1), cOver, '0', 5, -7);
      }
    }

    svgEl.innerHTML = html;
  }

  function renderDiagrams() {
    const svgS = document.getElementById('svg-screw');
    const svgV = document.getElementById('svg-vane');
    if (!svgS || !svgV) return;

    buildDiagram(svgS, { hasClearance: false, n: 1.32, vi: 3.2, pdRatio: diagPdFrac, prefix: 'sc' });
    buildDiagram(svgV, { hasClearance: true, n: 1.30, vi: 2.7, pdRatio: diagPdFrac, prefix: 'vn' });

    const cap = document.getElementById('diag-caption');
    if (cap) {
      if (diagMode === 'design') {
        cap.innerHTML = '<strong>Condición de diseño (p<sub>d</sub> = p<sub>i</sub>):</strong> la compresión interna (1→2) alcanza exactamente la presión de la línea al abrirse la lumbrera fija en V<sub>2</sub>. La descarga (2→3) es suave y sin pérdidas por desajuste de presiones.';
      } else if (diagMode === 'over') {
        cap.innerHTML = '<strong>Sobrecompresión (p<sub>d</sub> &lt; p<sub>i</sub>):</strong> al no existir válvulas automáticas, el gas continúa comprimiéndose hasta p<sub>i</sub> en V<sub>2</sub> y sufre una caída brusca isocórica (2→2*) hasta p<sub>d</sub>. El área rayada roja es <strong>trabajo mecánico desperdiciado</strong>.';
      } else {
        cap.innerHTML = '<strong>Comparativa directa:</strong> en ambos compresores de relación de volumen fija (v<sub>i</sub>), operar con p<sub>d</sub> &lt; p<sub>i</sub> genera el <strong>pico triangular de sobrecompresión (2→2*)</strong>. En el de paletas aparece además un pequeño volumen residual V<sub>m</sub> (re-expansión 3→4).';
      }
    }
  }

  window.setDiagMode = function (next) {
    diagMode = next;
    ['both', 'design', 'over'].forEach(k => {
      const el = document.getElementById('diag-btn-' + k);
      if (el) el.setAttribute('data-active', String(k === next));
    });
    renderDiagrams();
  };

  window.setDiagPdFrac = function (pct) {
    diagPdFrac = pct / 100;
    const out = document.getElementById('diag-pd-val');
    if (out) out.textContent = pct + '%';
    if (diagMode === 'design') window.setDiagMode('both');
    else renderDiagrams();
  };

  window.renderStaticDiagrams = renderDiagrams;
  window.addEventListener('DOMContentLoaded', renderDiagrams);
  window.addEventListener('themechange', renderDiagrams);
})();
