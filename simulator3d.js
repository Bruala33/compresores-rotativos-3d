// ============================================================================
// 1. STATE & THERMODYNAMICS ENGINE
// ============================================================================
const state = {
  mode: 'screw',          // 'screw' | 'vane' | 'dual'
  playing: true,
  speed: 0.6,
  angle: 0.35,            // Primary shaft angle in radians (0 .. 2*PI cycles)
  p1: 1.0,                // Suction pressure (bar)
  pd: 3.0,                // Discharge line pressure (bar) - starts in over-compression (pd < pi)
  vi: 3.3,                // Built-in volume ratio V1 / V2
  n: 1.32,                // Polytropic exponent
  T1: 293.15,             // Suction temp (20 C in K)
  casingAlpha: 0.32,
  explode: 0.0,
  showGas: true,
  showParticles: true,
  showTracked: true,
  showLabels: true,
  // Orbit camera
  camYaw: 0.58,
  camPitch: 0.36,
  camDist: 6.4,
  camTarget: [0, 0, 0],
  camAutoTarget: null
};

// Sliding-vane physical geometry constants
const VANE_GEO = {
  Rs: 1.00,
  Rr: 0.72,
  e: 0.265,
  N: 8,
  L: 1.56,
  vaneThick: 0.032,
  vaneLen: 0.62,
  dPhi: (Math.PI * 2) / 8,
  suctionStart: (114 * Math.PI) / 180,
  suctionEnd: (247.5 * Math.PI) / 180,
  dischargeEnd: (67.5 * Math.PI) / 180
};

function vaneRTip(phi) {
  const s = Math.sin(phi);
  return -VANE_GEO.e * s + Math.sqrt(VANE_GEO.e * VANE_GEO.e * s * s + VANE_GEO.Rs * VANE_GEO.Rs - VANE_GEO.e * VANE_GEO.e);
}

function vaneCellArea(phiTrailing) {
  const steps = 16;
  const d = VANE_GEO.dPhi / steps;
  let area = 0;
  for (let i = 0; i < steps; i++) {
    const phi = phiTrailing + (i + 0.5) * d;
    const rt = vaneRTip(phi);
    area += 0.5 * (rt * rt - VANE_GEO.Rr * VANE_GEO.Rr) * d;
  }
  const h1 = Math.max(0, vaneRTip(phiTrailing) - VANE_GEO.Rr);
  const h2 = Math.max(0, vaneRTip(phiTrailing + VANE_GEO.dPhi) - VANE_GEO.Rr);
  area -= 0.5 * VANE_GEO.vaneThick * (h1 + h2);
  return Math.max(0.004, area);
}

// Precompute Vane max/min area
VANE_GEO.V1 = vaneCellArea((247.5 * Math.PI) / 180);
VANE_GEO.Vm = vaneCellArea((67.5 * Math.PI) / 180);
VANE_GEO.vmRatio = VANE_GEO.Vm / VANE_GEO.V1; // ~0.0263

// Compute exact discharge opening angle (leading vane angle) for current vi
function getVaneDischargeAngles(vi) {
  const targetA = VANE_GEO.V1 / vi;
  let trailDeg = 345;
  for (let deg = 247.5; deg <= 425; deg += 0.5) {
    if (vaneCellArea((deg * Math.PI) / 180) <= targetA) {
      trailDeg = deg;
      break;
    }
  }
  const trailRad = (trailDeg * Math.PI) / 180;
  const leadRad = trailRad + VANE_GEO.dPhi;
  return { trailRad, leadRad, leadDeg: (leadRad * 180 / Math.PI) % 360 };
}

function computeThermo(hasClearance) {
  const p1 = state.p1;
  const V1 = 1.0;
  const vi = state.vi;
  const n = state.n;
  const Vm = hasClearance ? VANE_GEO.vmRatio : 0.0;
  const V2 = Math.max(Vm + 0.03, V1 / vi);
  const effVi = V1 / V2;
  const pi = p1 * Math.pow(effVi, n);
  const pd = state.pd;
  const V4d = hasClearance ? Math.min(V1 * 0.65, Vm * Math.pow(pd / p1, 1 / n)) : 0.0;
  const V4i = hasClearance ? Math.min(V1 * 0.65, Vm * Math.pow(pi / p1, 1 / n)) : 0.0;
  const V2d = V1 * Math.pow(p1 / pd, 1 / n);

  // Ideal polytropic work to reach pd (with matched port / automatic valve)
  const suctionVol = Math.max(0.05, V1 - V4d);
  const wIdeal = (n / (n - 1)) * p1 * suctionVol * (Math.pow(pd / p1, (n - 1) / n) - 1);

  // Actual indicated work for fixed built-in volume ratio
  const wComp = (pi * V2 - p1 * V1) / (n - 1);
  const wDisch = pd * (V2 - Vm);
  const wReexp = hasClearance ? (pd * Vm - p1 * V4d) / (n - 1) : 0;
  const wSuct = p1 * (V1 - V4d);
  const wReal = Math.max(wIdeal, wComp + wDisch - wReexp - wSuct);

  const wLoss = Math.max(0, wReal - wIdeal);
  const lossPct = wReal > 1e-6 ? (wLoss / wReal) * 100 : 0;
  const effPct = wReal > 1e-6 ? (wIdeal / wReal) * 100 : 100;
  const TiC = state.T1 * Math.pow(effVi, n - 1) - 273.15;

  let regime = 'design';
  if (pd < pi - 0.12) regime = 'over';
  else if (pd > pi + 0.12) regime = 'under';

  return { p1, V1, V2, Vm, pi, pd, V2d, V4d, V4i, effVi, n, wIdeal, wReal, wLoss, lossPct, effPct, TiC, regime };
}

// Compute live thermodynamic state (V/V1, p, phaseId, phaseName, isShock) for a chamber at cycle progress u in [0, 1)
function evaluateScrewChamber(u) {
  const th = computeThermo(false);
  // Cycle phases in normalized chamber life u in [0, 1):
  // [0, 0.34]: Suction (V grows 0 -> 1 at p1)
  // [0.34, uDisch]: Internal compression (V shrinks 1 -> 1/vi along p*V^n = cte)
  // [uDisch, 1.0]: Discharge (V shrinks 1/vi -> 0 at pd; sudden jump right at uDisch)
  const uSuctEnd = 0.34;
  // Volume decreases linearly from uSuctEnd (V=1) to 1.0 (V=0)
  const uDisch = uSuctEnd + (1.0 - uSuctEnd) * (1.0 - th.V2);
  let V, p, phase, phaseCode, shock = false;

  if (u < uSuctEnd) {
    const f = u / uSuctEnd;
    V = f;
    p = th.p1;
    phaseCode = '0→1';
    phase = 'Admisión (p₁)';
  } else if (u < uDisch) {
    const f = (u - uSuctEnd) / (1.0 - uSuctEnd);
    V = Math.max(th.V2, 1.0 - f);
    p = th.p1 * Math.pow(1.0 / V, th.n);
    if (th.regime === 'over' && p > th.pd) {
      phaseCode = '1→2';
      phase = '¡Sobrecompresión! (p > p_d)';
      shock = true;
    } else {
      phaseCode = '1→2';
      phase = 'Compresión interna (pVⁿ=cte)';
    }
  } else if (u < uDisch + 0.032 && th.regime !== 'design') {
    const t = (u - uDisch) / 0.032;
    V = th.V2;
    p = th.pi + (th.pd - th.pi) * t;
    shock = true;
    if (th.regime === 'over') {
      phaseCode = '2→2*';
      phase = 'Expansión brusca (pᵢ → p_d)';
    } else {
      phaseCode = '2→2*';
      phase = 'Reflujo brusco (pᵢ → p_d)';
    }
  } else {
    const f = (u - uSuctEnd) / (1.0 - uSuctEnd);
    V = Math.max(0.0, 1.0 - f);
    p = th.pd;
    phaseCode = th.regime === 'design' ? '2→3' : "2*→3'";
    phase = 'Descarga a línea (p_d)';
  }
  return { V, p, phaseCode, phase, shock, uDisch, uSuctEnd, th };
}

function evaluateVaneChamber(phiTrailingRaw) {
  const th = computeThermo(true);
  const { trailRad: dischOpenTrail } = getVaneDischargeAngles(state.vi);
  // Normalize trailing vane angle relative to top dead seal (67.5 deg .. 427.5 deg)
  const sealStart = VANE_GEO.dischargeEnd; // 67.5 deg = 1.1781 rad
  let phi = ((phiTrailingRaw - sealStart) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) + sealStart;
  // Now phi in [67.5 deg, 427.5 deg)
  const area = vaneCellArea(phi);
  const V = Math.min(1.0, Math.max(th.Vm, area / VANE_GEO.V1));

  // Angles in [67.5 deg, 427.5 deg):
  const reexpEnd = sealStart + (12 * Math.PI) / 180; // ~79.5 deg
  const suctEnd = VANE_GEO.suctionEnd;              // 247.5 deg
  const dischEnd = sealStart + Math.PI * 2;         // 427.5 deg

  let p, phaseCode, phase, shock = false;

  if (phi < reexpEnd) {
    // Re-expansion across top sealing bridge
    const pStart = th.pd;
    const pExp = Math.max(th.p1, pStart * Math.pow(th.Vm / Math.max(th.Vm, V), th.n));
    const t = (phi - sealStart) / (reexpEnd - sealStart);
    p = pExp * (1 - t) + th.p1 * t;
    phaseCode = '3→4';
    phase = 'Re-expansión residual (Vₘ)';
  } else if (phi < suctEnd) {
    p = th.p1;
    phaseCode = '4→1';
    phase = 'Admisión (p₁)';
  } else if (phi < dischOpenTrail) {
    p = th.p1 * Math.pow(1.0 / Math.max(th.V2, V), th.n);
    if (th.regime === 'over' && p > th.pd) {
      phaseCode = '1→2';
      phase = '¡Sobrecompresión! (p > p_d)';
      shock = true;
    } else {
      phaseCode = '1→2';
      phase = 'Compresión interna (pVⁿ=cte)';
    }
  } else if (phi < dischOpenTrail + 0.10 && th.regime !== 'design') {
    const t = (phi - dischOpenTrail) / 0.10;
    p = th.pi + (th.pd - th.pi) * t;
    shock = true;
    phaseCode = '2→2*';
    phase = th.regime === 'over' ? 'Expansión brusca (pᵢ → p_d)' : 'Reflujo brusco (pᵢ → p_d)';
  } else {
    p = th.pd;
    phaseCode = th.regime === 'design' ? '2→3' : "2*→3'";
    phase = 'Descarga a línea (p_d)';
  }
  return { V, p, phaseCode, phase, shock, phi, dischOpenTrail, th };
}

// Thermodynamic pressure -> RGB color [r,g,b] in 0..1
function pressureToColor(p, p1, pRef, isOverShock) {
  if (isOverShock) {
    return [0.95, 0.14, 0.42]; // Vivid crimson-magenta for over-compression!
  }
  const t = Math.max(0, Math.min(1, (p - p1) / Math.max(0.6, pRef - p1)));
  // Scientific gradient: cyan -> emerald -> amber -> crimson-orange
  const stops = [
    [0.04, 0.72, 0.85], // 0.0 cyan
    [0.10, 0.76, 0.52], // 0.30 teal/emerald
    [0.96, 0.66, 0.08], // 0.66 amber
    [0.94, 0.24, 0.18]  // 1.00 vivid red-orange
  ];
  const pos = t * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(pos));
  const f = pos - idx;
  const a = stops[idx], b = stops[idx + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

// ============================================================================
// 2. COMPACT MATRIX MATH & 3D MESH BUILDER
// ============================================================================
const M4 = {
  identity() {
    return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
  },
  multiply(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        o[c*4+r] = a[r]*b[c*4] + a[4+r]*b[c*4+1] + a[8+r]*b[c*4+2] + a[12+r]*b[c*4+3];
      }
    }
    return o;
  },
  perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2);
    const nf = 1 / (near - far);
    return new Float32Array([
      f / aspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (far + near) * nf, -1,
      0, 0, 2 * far * near * nf, 0
    ]);
  },
  lookAt(eye, target, up) {
    let zx = eye[0]-target[0], zy = eye[1]-target[1], zz = eye[2]-target[2];
    let zl = Math.hypot(zx, zy, zz) || 1; zx/=zl; zy/=zl; zz/=zl;
    let xx = up[1]*zz - up[2]*zy, xy = up[2]*zx - up[0]*zz, xz = up[0]*zy - up[1]*zx;
    let xl = Math.hypot(xx, xy, xz) || 1; xx/=xl; xy/=xl; xz/=xl;
    let yx = zy*xz - zz*xy, yy = zz*xx - zx*xz, yz = zx*xy - zy*xx;
    return new Float32Array([
      xx, yx, zx, 0,
      xy, yy, zy, 0,
      xz, yz, zz, 0,
      -(xx*eye[0]+xy*eye[1]+xz*eye[2]),
      -(yx*eye[0]+yy*eye[1]+yz*eye[2]),
      -(zx*eye[0]+zy*eye[1]+zz*eye[2]),
      1
    ]);
  },
  translate(x, y, z) {
    return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, x,y,z,1]);
  },
  scale(x, y, z) {
    return new Float32Array([x,0,0,0, 0,y,0,0, 0,0,z,0, 0,0,0,1]);
  },
  rotateX(a) {
    const c = Math.cos(a), s = Math.sin(a);
    return new Float32Array([1,0,0,0, 0,c,s,0, 0,-s,c,0, 0,0,0,1]);
  },
  rotateY(a) {
    const c = Math.cos(a), s = Math.sin(a);
    return new Float32Array([c,0,-s,0, 0,1,0,0, s,0,c,0, 0,0,0,1]);
  },
  rotateZ(a) {
    const c = Math.cos(a), s = Math.sin(a);
    return new Float32Array([c,s,0,0, -s,c,0,0, 0,0,1,0, 0,0,0,1]);
  },
  normalMat3(m) {
    const a00=m[0],a01=m[1],a02=m[2], a10=m[4],a11=m[5],a12=m[6], a20=m[8],a21=m[9],a22=m[10];
    const b01 = a22*a11 - a12*a21;
    const b11 = -a22*a10 + a12*a20;
    const b21 = a21*a10 - a11*a20;
    let det = a00*b01 + a01*b11 + a02*b21;
    if (Math.abs(det) < 1e-8) det = 1;
    det = 1 / det;
    return new Float32Array([
      b01*det, (-a22*a01 + a02*a21)*det, (a12*a01 - a02*a11)*det,
      b11*det, (a22*a00 - a02*a20)*det, (-a12*a00 + a02*a10)*det,
      b21*det, (-a21*a00 + a01*a20)*det, (a11*a00 - a01*a10)*det
    ]);
  },
  project(pt, mvp, vpW, vpH) {
    const x = pt[0], y = pt[1], z = pt[2];
    const cx = mvp[0]*x + mvp[4]*y + mvp[8]*z + mvp[12];
    const cy = mvp[1]*x + mvp[5]*y + mvp[9]*z + mvp[13];
    const cz = mvp[2]*x + mvp[6]*y + mvp[10]*z + mvp[14];
    const cw = mvp[3]*x + mvp[7]*y + mvp[11]*z + mvp[15];
    if (cw <= 0.05) return null;
    const nx = cx / cw, ny = cy / cw, nz = cz / cw;
    if (nz < -1 || nz > 1) return null;
    return { x: (nx * 0.5 + 0.5) * vpW, y: (0.5 - ny * 0.5) * vpH, z: nz };
  }
};

class MeshBuilder {
  constructor() {
    this.pos = [];
    this.nor = [];
    this.idx = [];
  }
  v(x, y, z, nx, ny, nz) {
    const id = this.pos.length / 3;
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    return id;
  }
  tri(a, b, c) { this.idx.push(a, b, c); }
  quad(a, b, c, d) { this.idx.push(a, b, c, a, c, d); }

  addCylinder(r0, r1, z0, z1, segs = 32, caps = true, cx = 0, cy = 0) {
    const base = this.pos.length / 3;
    const dr = r0 - r1, dz = z1 - z0;
    const nl = Math.hypot(dz, dr) || 1;
    const nr = dz / nl, nz = dr / nl;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.v(cx + r0*ca, cy + r0*sa, z0, ca*nr, sa*nr, nz);
      this.v(cx + r1*ca, cy + r1*sa, z1, ca*nr, sa*nr, nz);
    }
    for (let i = 0; i < segs; i++) {
      const k = base + i * 2;
      this.quad(k, k + 2, k + 3, k + 1);
    }
    if (caps) {
      if (r0 > 1e-4) {
        const c0 = this.v(cx, cy, z0, 0, 0, -1);
        const start = this.pos.length / 3;
        for (let i = 0; i <= segs; i++) {
          const a = (i / segs) * Math.PI * 2;
          this.v(cx + r0*Math.cos(a), cy + r0*Math.sin(a), z0, 0, 0, -1);
        }
        for (let i = 0; i < segs; i++) this.tri(c0, start + i + 1, start + i);
      }
      if (r1 > 1e-4) {
        const c1 = this.v(cx, cy, z1, 0, 0, 1);
        const start = this.pos.length / 3;
        for (let i = 0; i <= segs; i++) {
          const a = (i / segs) * Math.PI * 2;
          this.v(cx + r1*Math.cos(a), cy + r1*Math.sin(a), z1, 0, 0, 1);
        }
        for (let i = 0; i < segs; i++) this.tri(c1, start + i, start + i + 1);
      }
    }
  }

  addTube(rIn, rOut, z0, z1, aStart, aEnd, segs = 32, cx = 0, cy = 0) {
    // Arc tube (hollow cylindrical sector)
    const addRingWall = (r, flip) => {
      const base = this.pos.length / 3;
      for (let i = 0; i <= segs; i++) {
        const a = aStart + (aEnd - aStart) * (i / segs);
        const ca = Math.cos(a), sa = Math.sin(a);
        const sgn = flip ? -1 : 1;
        this.v(cx + r*ca, cy + r*sa, z0, ca*sgn, sa*sgn, 0);
        this.v(cx + r*ca, cy + r*sa, z1, ca*sgn, sa*sgn, 0);
      }
      for (let i = 0; i < segs; i++) {
        const k = base + i * 2;
        if (!flip) this.quad(k, k + 2, k + 3, k + 1);
        else this.quad(k, k + 1, k + 3, k + 2);
      }
    };
    addRingWall(rOut, false);
    addRingWall(rIn, true);
    // Front & back annular caps
    const addCap = (z, nz) => {
      const base = this.pos.length / 3;
      for (let i = 0; i <= segs; i++) {
        const a = aStart + (aEnd - aStart) * (i / segs);
        const ca = Math.cos(a), sa = Math.sin(a);
        this.v(cx + rIn*ca, cy + rIn*sa, z, 0, 0, nz);
        this.v(cx + rOut*ca, cy + rOut*sa, z, 0, 0, nz);
      }
      for (let i = 0; i < segs; i++) {
        const k = base + i * 2;
        if (nz > 0) this.quad(k, k + 1, k + 3, k + 2);
        else this.quad(k, k + 2, k + 3, k + 1);
      }
    };
    addCap(z0, -1);
    addCap(z1, 1);
    // Side cut faces if partial arc
    if (Math.abs(aEnd - aStart) < Math.PI * 2 - 1e-3) {
      const addCut = (a, dir) => {
        const ca = Math.cos(a), sa = Math.sin(a);
        const nx = -sa * dir, ny = ca * dir;
        const p0 = this.v(cx + rIn*ca, cy + rIn*sa, z0, nx, ny, 0);
        const p1 = this.v(cx + rOut*ca, cy + rOut*sa, z0, nx, ny, 0);
        const p2 = this.v(cx + rOut*ca, cy + rOut*sa, z1, nx, ny, 0);
        const p3 = this.v(cx + rIn*ca, cy + rIn*sa, z1, nx, ny, 0);
        if (dir > 0) this.quad(p0, p1, p2, p3);
        else this.quad(p0, p3, p2, p1);
      };
      addCut(aStart, -1);
      addCut(aEnd, 1);
    }
  }

  addBox(x0, y0, z0, x1, y1, z1) {
    const face = (p0,p1,p2,p3, nx,ny,nz) => {
      const a = this.v(...p0, nx,ny,nz), b = this.v(...p1, nx,ny,nz), c = this.v(...p2, nx,ny,nz), d = this.v(...p3, nx,ny,nz);
      this.quad(a, b, c, d);
    };
    face([x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1], 0,0,1);
    face([x1,y0,z0],[x0,y0,z0],[x0,y1,z0],[x1,y1,z0], 0,0,-1);
    face([x0,y1,z1],[x1,y1,z1],[x1,y1,z0],[x0,y1,z0], 0,1,0);
    face([x0,y0,z0],[x1,y0,z0],[x1,y0,z1],[x0,y0,z1], 0,-1,0);
    face([x1,y0,z1],[x1,y0,z0],[x1,y1,z0],[x1,y1,z1], 1,0,0);
    face([x0,y0,z0],[x0,y0,z1],[x0,y1,z1],[x0,y1,z0], -1,0,0);
  }

  addArrow(len = 0.55, rShaft = 0.045, rHead = 0.115) {
    // Points along +Z from z=0 to z=len
    const headZ = len * 0.62;
    this.addCylinder(rShaft, rShaft, 0, headZ, 12, true);
    this.addCylinder(rHead, 0.002, headZ, len, 14, true);
  }

  addHelicalProfile(pts2D, z0, z1, twist0, twist1, segsZ = 56, smooth = true) {
    const N = pts2D.length;
    // Build grid of twisted 3D points
    const grid = [];
    for (let k = 0; k <= segsZ; k++) {
      const t = k / segsZ;
      const z = z0 + (z1 - z0) * t;
      const tw = twist0 + (twist1 - twist0) * t;
      const c = Math.cos(tw), s = Math.sin(tw);
      const ring = [];
      for (let i = 0; i < N; i++) {
        const px = pts2D[i][0], py = pts2D[i][1];
        ring.push([px * c - py * s, px * s + py * c, z]);
      }
      grid.push(ring);
    }

    const base = this.pos.length / 3;
    for (let k = 0; k <= segsZ; k++) {
      const kp = Math.max(0, k - 1), kn = Math.min(segsZ, k + 1);
      for (let i = 0; i <= N; i++) {
        const ii = i % N;
        const ip = (ii - 1 + N) % N, inx = (ii + 1) % N;
        const p = grid[k][ii];
        const pu = grid[k][inx], pm = grid[k][ip];
        const pv = grid[kn][ii], pd = grid[kp][ii];
        // Tangent along CCW profile: tu = pu - pm, along +Z: tv = pv - pd
        const tux = pu[0] - pm[0], tuy = pu[1] - pm[1], tuz = pu[2] - pm[2];
        const tvx = pv[0] - pd[0], tvy = pv[1] - pd[1], tvz = pv[2] - pd[2];
        // Cross tu x tv points outward for CCW 2D profile extruded in +Z!
        let nx = tuy * tvz - tuz * tvy;
        let ny = tuz * tvx - tux * tvz;
        let nz = tux * tvy - tuy * tvx;
        const nl = Math.hypot(nx, ny, nz) || 1;
        this.v(p[0], p[1], p[2], nx/nl, ny/nl, nz/nl);
      }
    }
    const stride = N + 1;
    for (let k = 0; k < segsZ; k++) {
      for (let i = 0; i < N; i++) {
        const a = base + k * stride + i;
        const b = a + 1;
        const c = a + stride + 1;
        const d = a + stride;
        this.quad(a, b, c, d);
      }
    }

    // Crisp flat end caps at z0 and z1
    const c0 = this.v(0, 0, z0, 0, 0, -1);
    const s0 = this.pos.length / 3;
    for (let i = 0; i <= N; i++) {
      const p = grid[0][i % N];
      this.v(p[0], p[1], z0, 0, 0, -1);
    }
    for (let i = 0; i < N; i++) this.tri(c0, s0 + i + 1, s0 + i);

    const c1 = this.v(0, 0, z1, 0, 0, 1);
    const s1 = this.pos.length / 3;
    for (let i = 0; i <= N; i++) {
      const p = grid[segsZ][i % N];
      this.v(p[0], p[1], z1, 0, 0, 1);
    }
    for (let i = 0; i < N; i++) this.tri(c1, s1 + i, s1 + i + 1);
  }

  addSpurGear(teeth, rRoot, rTip, z0, z1) {
    const pts = [];
    const per = 6;
    const total = teeth * per;
    for (let t = 0; t < teeth; t++) {
      const a0 = (t / teeth) * Math.PI * 2;
      const step = (Math.PI * 2) / teeth;
      const frac = [0.0, 0.14, 0.24, 0.50, 0.60, 0.78];
      const rads = [rRoot, rRoot, rTip, rTip, rRoot, rRoot];
      for (let j = 0; j < per; j++) {
        const a = a0 + frac[j] * step;
        pts.push([rads[j] * Math.cos(a), rads[j] * Math.sin(a)]);
      }
    }
    this.addHelicalProfile(pts, z0, z1, 0, 0, 1, false);
  }

  build(gl) {
    const vboPos = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vboPos);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(this.pos), gl.STATIC_DRAW);

    const vboNor = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vboNor);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(this.nor), gl.STATIC_DRAW);

    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(this.idx), gl.STATIC_DRAW);

    return { vboPos, vboNor, ibo, count: this.idx.length };
  }
}

// ============================================================================
// 3. EXACT CONJUGATE 4+6 TWIN-SCREW ROTOR VIRTUAL HOBBING GENERATOR
// ============================================================================
const SCREW_GEO = {
  z1: 4, z2: 6,
  Rp1: 0.60, Rp2: 0.90, C: 1.50,
  Rr1: 0.56, Ro1: 0.90, Ro2: 0.90,
  L: 3.20,
  wrapMale: (300 * Math.PI) / 180,
  wrapFemale: (200 * Math.PI) / 180
};

function generateTwinScrewProfiles() {
  const { z1, z2, Rp1, Rp2, C, Rr1, Ro1, Ro2 } = SCREW_GEO;

  // 1. Male profile: 4 bold convex SRM-like rounded lobes
  function maleRadius(th) {
    const sector = (Math.PI * 2) / z1;
    let u = (((th % sector) + sector) % sector) / sector;
    if (u > 0.5) u = 1 - u;
    const t = Math.min(1, u / 0.34);
    const h = Math.pow(0.5 * (1 + Math.cos(Math.PI * t)), 1.12);
    return Rr1 + (Ro1 - Rr1) * h;
  }

  const N1_hob = 360;
  const maleHobPts = [];
  for (let i = 0; i < N1_hob; i++) {
    const th = (i / N1_hob) * Math.PI * 2;
    const r = maleRadius(th);
    maleHobPts.push([r * Math.cos(th), r * Math.sin(th)]);
  }

  // Render resolution for male rotor (160 radial points)
  const N1 = 160;
  const malePts = [];
  for (let i = 0; i < N1; i++) {
    const th = (i / N1) * Math.PI * 2;
    const r = maleRadius(th);
    malePts.push([r * Math.cos(th), r * Math.sin(th)]);
  }

  // 2. Virtual CNC hobbing for exact conjugate 6-flute female rotor
  const N2 = 180; // 30 samples per flute
  const perFlute = N2 / z2;
  const singleFlute = new Float64Array(perFlute).fill(Ro2);
  const clearance = 0.015;
  const steps = 280;

  for (let s = 0; s < steps; s++) {
    const alpha = ((s / steps) - 0.5) * ((Math.PI * 2) / z1) * 2.1;
    const beta = -(z1 / z2) * alpha;
    const cB = Math.cos(-beta), sB = Math.sin(-beta);
    const cx = -C * cB, cy = -C * sB;
    const g = alpha - beta;
    const cG = Math.cos(g), sG = Math.sin(g);

    let px = 0, py = 0;
    for (let i = 0; i <= N1_hob; i++) {
      const p = maleHobPts[i % N1_hob];
      const x = cx + cG * p[0] - sG * p[1];
      const y = cy + sG * p[0] + cG * p[1];
      if (i > 0 && (x*x + y*y < 1.35 || px*px + py*py < 1.35)) {
        const sx = x - px, sy = y - py;
        for (let j = 0; j < perFlute; j++) {
          const phi = Math.PI + ((j - perFlute / 2) / N2) * Math.PI * 2;
          const dx = Math.cos(phi), dy = Math.sin(phi);
          const det = -dx * sy + dy * sx;
          if (Math.abs(det) < 1e-10) continue;
          const u = (dx * py - dy * px) / det;
          if (u >= -1e-4 && u <= 1 + 1e-4) {
            const t = (-px * sy + py * sx) / det;
            if (t > 0.25 && t - clearance < singleFlute[j]) {
              singleFlute[j] = t - clearance;
            }
          }
        }
      }
      px = x; py = y;
    }
  }

  // Slight corner smoothing on female flute shoulders for crisp specular reflections
  const smoothFlute = new Float64Array(perFlute);
  for (let j = 0; j < perFlute; j++) {
    const jm = Math.max(0, j - 1), jp = Math.min(perFlute - 1, j + 1);
    smoothFlute[j] = 0.2 * singleFlute[jm] + 0.6 * singleFlute[j] + 0.2 * singleFlute[jp];
  }

  const femPts = [];
  const femR = new Float64Array(N2);
  for (let f = 0; f < z2; f++) {
    for (let j = 0; j < perFlute; j++) {
      const idx = ((f * perFlute + j - perFlute / 2) % N2 + N2) % N2;
      femR[idx] = Math.min(Ro2, smoothFlute[j]);
    }
  }
  for (let i = 0; i < N2; i++) {
    const th = (i / N2) * Math.PI * 2;
    femPts.push([femR[i] * Math.cos(th), femR[i] * Math.sin(th)]);
  }

  return { malePts, femPts, femR };
}

// Build Figure-8 Twin-Bore Casing Contour (2D loop)
function buildFigure8Casing(gl) {
  const { C, L } = SCREW_GEO;
  const rIn = 0.945, rOut = 1.075;
  const halfC = C / 2; // 0.75
  // Intersection angle where the two bores meet at x = 0:
  // (0 - (-halfC))^2 + y^2 = r^2 -> cos(aCut) = halfC / r
  function fig8Loop(r, nPerSide = 44) {
    const aCut = Math.acos(Math.min(0.99, halfC / r));
    const pts = [];
    // Right bore (female, center +halfC) from -(PI - aCut) to +(PI - aCut)
    const aR0 = -(Math.PI - aCut), aR1 = (Math.PI - aCut);
    for (let i = 0; i <= nPerSide; i++) {
      const a = aR0 + (aR1 - aR0) * (i / nPerSide);
      pts.push([halfC + r * Math.cos(a), r * Math.sin(a)]);
    }
    // Left bore (male, center -halfC) from aCut to 2*PI - aCut
    const aL0 = aCut, aL1 = Math.PI * 2 - aCut;
    for (let i = 1; i < nPerSide; i++) {
      const a = aL0 + (aL1 - aL0) * (i / nPerSide);
      pts.push([-halfC + r * Math.cos(a), r * Math.sin(a)]);
    }
    return pts;
  }

  const inner = fig8Loop(rIn, 40);
  const outer = fig8Loop(rOut, 40);
  const N = inner.length;
  const z0 = -L / 2 - 0.06, z1 = L / 2 + 0.06;
  const mb = new MeshBuilder();

  // Outer wall
  const bOut = mb.pos.length / 3;
  for (let i = 0; i <= N; i++) {
    const p = outer[i % N], pp = outer[(i - 1 + N) % N], pn = outer[(i + 1) % N];
    const tx = pn[0] - pp[0], ty = pn[1] - pp[1];
    let nx = ty, ny = -tx;
    const nl = Math.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
    mb.v(p[0], p[1], z0, nx, ny, 0);
    mb.v(p[0], p[1], z1, nx, ny, 0);
  }
  for (let i = 0; i < N; i++) {
    const k = bOut + i * 2;
    mb.quad(k, k + 2, k + 3, k + 1);
  }

  // Inner wall
  const bIn = mb.pos.length / 3;
  for (let i = 0; i <= N; i++) {
    const p = inner[i % N], pp = inner[(i - 1 + N) % N], pn = inner[(i + 1) % N];
    const tx = pn[0] - pp[0], ty = pn[1] - pp[1];
    let nx = -ty, ny = tx;
    const nl = Math.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
    mb.v(p[0], p[1], z0, nx, ny, 0);
    mb.v(p[0], p[1], z1, nx, ny, 0);
  }
  for (let i = 0; i < N; i++) {
    const k = bIn + i * 2;
    mb.quad(k, k + 1, k + 3, k + 2);
  }

  // End rims at z0 and z1
  for (const [z, nz] of [[z0, -1], [z1, 1]]) {
    const bCap = mb.pos.length / 3;
    for (let i = 0; i <= N; i++) {
      const pi = inner[i % N], po = outer[i % N];
      mb.v(pi[0], pi[1], z, 0, 0, nz);
      mb.v(po[0], po[1], z, 0, 0, nz);
    }
    for (let i = 0; i < N; i++) {
      const k = bCap + i * 2;
      if (nz > 0) mb.quad(k, k + 1, k + 3, k + 2);
      else mb.quad(k, k + 2, k + 3, k + 1);
    }
  }

  // Mounting feet below figure-8 casing
  mb.addBox(-1.65, -1.24, -1.35, -1.10, -1.04, 1.35);
  mb.addBox(1.10, -1.24, -1.35, 1.65, -1.04, 1.35);

  return mb.build(gl);
}

// ============================================================================
// 4. WEBGL ENGINE & SHADERS (GLSL ES 1.00 - UNIVERSAL COMPATIBILITY)
// ============================================================================
let gl, progMesh, progPart;
let meshes = {};
let dynBuf = {};
let screwParticles = [];
let vaneParticles = [];

const VS_MESH = `
  attribute vec3 aPos;
  attribute vec3 aNor;
  uniform mat4 uMVP;
  uniform mat4 uModel;
  uniform mat3 uNormalMat;
  varying vec3 vNor;
  varying vec3 vWorldPos;
  void main() {
    vec4 wp = uModel * vec4(aPos, 1.0);
    vWorldPos = wp.xyz;
    vNor = normalize(uNormalMat * aNor);
    gl_Position = uMVP * vec4(aPos, 1.0);
  }
`;

const FS_MESH = `
  precision mediump float;
  varying vec3 vNor;
  varying vec3 vWorldPos;
  uniform vec3 uColor;
  uniform vec3 uEmissive;
  uniform float uAlpha;
  uniform float uMetal;
  uniform float uRough;
  uniform vec3 uCamPos;
  uniform float uLightTheme;

  void main() {
    vec3 N = normalize(gl_FrontFacing ? vNor : -vNor);
    vec3 V = normalize(uCamPos - vWorldPos);

    // Three-point studio + hemisphere industrial lighting
    vec3 L1 = normalize(vec3(0.55, 0.80, 0.72));
    vec3 L2 = normalize(vec3(-0.75, 0.35, -0.45));
    vec3 L3 = normalize(vec3(0.10, -0.85, 0.35));

    float diff1 = max(dot(N, L1), 0.0);
    float diff2 = max(dot(N, L2), 0.0) * 0.42;
    float diff3 = max(dot(N, L3), 0.0) * 0.22;

    // Hemisphere ambient
    float hemi = N.y * 0.5 + 0.5;
    vec3 skyCol = mix(vec3(0.24, 0.30, 0.42), vec3(0.45, 0.50, 0.58), uLightTheme);
    vec3 gndCol = mix(vec3(0.09, 0.11, 0.15), vec3(0.22, 0.24, 0.28), uLightTheme);
    vec3 amb = mix(gndCol, skyCol, hemi) * (0.48 + 0.20 * (1.0 - uMetal));

    // Specular (Blinn-Phong)
    vec3 H1 = normalize(L1 + V);
    vec3 H2 = normalize(L2 + V);
    float shininess = mix(110.0, 14.0, uRough);
    float spec1 = pow(max(dot(N, H1), 0.0), shininess) * mix(0.35, 1.05, uMetal);
    float spec2 = pow(max(dot(N, H2), 0.0), shininess * 0.6) * mix(0.14, 0.42, uMetal);

    // Fresnel rim highlight for crisp metallic silhouettes & glass housing
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
    vec3 rimCol = mix(vec3(0.58, 0.78, 1.0), vec3(0.85, 0.92, 1.0), uMetal);

    // Subtle machined stripe micro-variation
    float brush = 1.0 + 0.035 * sin(vWorldPos.z * 28.0 + vWorldPos.x * 8.0) * uMetal;

    vec3 diffCol = uColor * brush * (amb + vec3(1.0, 0.98, 0.95) * diff1 * 0.82 + vec3(0.70, 0.84, 1.0) * diff2 + vec3(1.0, 0.85, 0.72) * diff3);
    vec3 specCol = mix(vec3(1.0), uColor * 0.55 + vec3(0.45), uMetal) * (spec1 + spec2);
    vec3 col = diffCol + specCol + rimCol * fresnel * mix(0.22, 0.38, 1.0 - uAlpha) + uEmissive;

    gl_FragColor = vec4(col, uAlpha);
  }
`;

const VS_PART = `
  attribute vec3 aPos;
  attribute vec4 aCol;
  attribute float aSize;
  uniform mat4 uMVP;
  uniform float uPixelRatio;
  varying vec4 vCol;
  void main() {
    vCol = aCol;
    gl_Position = uMVP * vec4(aPos, 1.0);
    float dist = max(1.2, gl_Position.w);
    gl_PointSize = clamp((aSize * uPixelRatio * 240.0) / dist, 3.0, 26.0);
  }
`;

const FS_PART = `
  precision mediump float;
  varying vec4 vCol;
  void main() {
    vec2 c = gl_PointCoord * 2.0 - 1.0;
    float r2 = dot(c, c);
    if (r2 > 1.0) discard;
    float z = sqrt(1.0 - r2);
    vec3 n = vec3(c.x, -c.y, z);
    float diff = max(dot(n, normalize(vec3(0.4, 0.7, 0.8))), 0.25);
    float spec = pow(max(dot(n, normalize(vec3(0.3, 0.5, 1.0))), 0.0), 16.0) * 0.55;
    float alpha = vCol.a * smoothstep(1.0, 0.62, r2);
    gl_FragColor = vec4(vCol.rgb * (0.45 + 0.65 * diff) + vec3(spec), alpha);
  }
`;

function compileShader(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    console.error('Shader error:', gl.getShaderInfoLog(s));
  }
  return s;
}

function createProgram(vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compileShader(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compileShader(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    console.error('Program link error:', gl.getProgramInfoLog(p));
  }
  return p;
}

function initWebGL() {
  const canvas = document.getElementById('gl-canvas');
  gl = canvas.getContext('webgl', { antialias: true, alpha: false, preserveDrawingBuffer: false })
    || canvas.getContext('experimental-webgl', { antialias: true });
  if (!gl) {
    canvas.parentElement.innerHTML = '<div class="p-6 text-sm text-[var(--error)]">WebGL no disponible en este navegador.</div>';
    return false;
  }

  progMesh = createProgram(VS_MESH, FS_MESH);
  progMesh.loc = {
    aPos: gl.getAttribLocation(progMesh, 'aPos'),
    aNor: gl.getAttribLocation(progMesh, 'aNor'),
    uMVP: gl.getUniformLocation(progMesh, 'uMVP'),
    uModel: gl.getUniformLocation(progMesh, 'uModel'),
    uNormalMat: gl.getUniformLocation(progMesh, 'uNormalMat'),
    uColor: gl.getUniformLocation(progMesh, 'uColor'),
    uEmissive: gl.getUniformLocation(progMesh, 'uEmissive'),
    uAlpha: gl.getUniformLocation(progMesh, 'uAlpha'),
    uMetal: gl.getUniformLocation(progMesh, 'uMetal'),
    uRough: gl.getUniformLocation(progMesh, 'uRough'),
    uCamPos: gl.getUniformLocation(progMesh, 'uCamPos'),
    uLightTheme: gl.getUniformLocation(progMesh, 'uLightTheme')
  };

  progPart = createProgram(VS_PART, FS_PART);
  progPart.loc = {
    aPos: gl.getAttribLocation(progPart, 'aPos'),
    aCol: gl.getAttribLocation(progPart, 'aCol'),
    aSize: gl.getAttribLocation(progPart, 'aSize'),
    uMVP: gl.getUniformLocation(progPart, 'uMVP'),
    uPixelRatio: gl.getUniformLocation(progPart, 'uPixelRatio')
  };

  buildAllMeshes();
  initDynamicBuffers();
  initParticles();
  return true;
}

function buildAllMeshes() {
  // ---- A. SCREW COMPRESSOR MESHES ----
  const { malePts, femPts } = generateTwinScrewProfiles();
  const { L, wrapMale, wrapFemale } = SCREW_GEO;

  const mbMale = new MeshBuilder();
  mbMale.addHelicalProfile(malePts, -L/2, L/2, 0, -wrapMale, 62, true);
  meshes.screwMale = mbMale.build(gl);

  const mbFem = new MeshBuilder();
  mbFem.addHelicalProfile(femPts, -L/2, L/2, 0, +wrapFemale, 62, true);
  meshes.screwFemale = mbFem.build(gl);

  // Male & Female Shafts + Rear Drive coupling
  const mbShaftM = new MeshBuilder();
  mbShaftM.addCylinder(0.24, 0.24, -L/2 - 0.92, L/2 + 0.42, 24, true);
  mbShaftM.addCylinder(0.32, 0.32, -L/2 - 0.90, -L/2 - 0.66, 24, true); // drive coupling
  meshes.screwShaftM = mbShaftM.build(gl);

  const mbShaftF = new MeshBuilder();
  mbShaftF.addCylinder(0.24, 0.24, -L/2 - 0.65, L/2 + 0.42, 24, true);
  meshes.screwShaftF = mbShaftF.build(gl);

  // Bearings
  const mbBearing = new MeshBuilder();
  mbBearing.addTube(0.25, 0.44, -0.11, 0.11, 0, Math.PI * 2, 24);
  meshes.bearing = mbBearing.build(gl);

  // Synchronizing timing gears (16 teeth on male, 24 teeth on female -> exact 4:6 ratio!)
  const mbGearM = new MeshBuilder();
  mbGearM.addSpurGear(16, 0.54, 0.65, -0.11, 0.11);
  meshes.gearMale = mbGearM.build(gl);

  const mbGearF = new MeshBuilder();
  mbGearF.addSpurGear(24, 0.84, 0.95, -0.11, 0.11);
  meshes.gearFemale = mbGearF.build(gl);

  // Figure-8 Casing
  meshes.screwCasing = buildFigure8Casing(gl);

  // End Plates (Suction & Discharge covers)
  const mbEndPlate = new MeshBuilder();
  mbEndPlate.addTube(0.45, 1.07, -0.05, 0.05, 0, Math.PI * 2, 32, -0.75, 0);
  mbEndPlate.addTube(0.45, 1.07, -0.05, 0.05, 0, Math.PI * 2, 32, +0.75, 0);
  meshes.screwEndPlate = mbEndPlate.build(gl);

  // Suction & Discharge Pipes (Screw flanged nozzle + proportional Vane nozzle)
  const mbNozzle = new MeshBuilder();
  mbNozzle.addTube(0.30, 0.38, 0, 0.58, 0, Math.PI * 2, 24);
  mbNozzle.addTube(0.30, 0.48, 0.50, 0.60, 0, Math.PI * 2, 24);
  meshes.nozzle = mbNozzle.build(gl);

  const mbVaneNozzle = new MeshBuilder();
  mbVaneNozzle.addTube(0.20, 0.27, 0, 0.46, 0, Math.PI * 2, 24);
  mbVaneNozzle.addTube(0.20, 0.35, 0.39, 0.48, 0, Math.PI * 2, 24);
  meshes.vaneNozzle = mbVaneNozzle.build(gl);

  // 3D Flow Arrow
  const mbArrow = new MeshBuilder();
  mbArrow.addArrow(0.54, 0.042, 0.11);
  meshes.arrow = mbArrow.build(gl);

  // Slide-valve / discharge port highlight block for Screw
  const mbPortFrame = new MeshBuilder();
  mbPortFrame.addBox(-0.42, -0.46, -0.04, 0.42, -0.18, 0.04);
  meshes.screwPortBar = mbPortFrame.build(gl);

  // ---- B. SLIDING-VANE COMPRESSOR MESHES ----
  const { Rs, Rr, N, L: Lv, vaneThick, vaneLen } = VANE_GEO;

  // Eccentric Slotted Rotor: Central hub + 8 solid angular wedges leaving REAL radial slots!
  const mbVaneRotor = new MeshBuilder();
  const rHub = 0.30;
  mbVaneRotor.addCylinder(rHub, rHub, -Lv/2, Lv/2, 32, true);
  const slotHalfAngle = Math.asin((vaneThick * 0.72) / Rr); // slightly wider than vane for visible slot
  for (let k = 0; k < N; k++) {
    const a0 = k * VANE_GEO.dPhi + slotHalfAngle;
    const a1 = (k + 1) * VANE_GEO.dPhi - slotHalfAngle;
    mbVaneRotor.addTube(rHub - 0.01, Rr, -Lv/2, Lv/2, a0, a1, 10);
  }
  meshes.vaneRotor = mbVaneRotor.build(gl);

  // Vane Rotor Shaft
  const mbVaneShaft = new MeshBuilder();
  mbVaneShaft.addCylinder(0.20, 0.20, -Lv/2 - 0.75, Lv/2 + 0.55, 24, true);
  mbVaneShaft.addCylinder(0.28, 0.28, -Lv/2 - 0.72, -Lv/2 - 0.48, 24, true);
  meshes.vaneShaft = mbVaneShaft.build(gl);

  // Single Sliding Vane Blade (centered radially from x=0..vaneLen, thickness along Y, depth along Z)
  const mbVaneBlade = new MeshBuilder();
  const ht = vaneThick * 0.5;
  mbVaneBlade.addBox(0, -ht, -Lv/2 + 0.02, vaneLen - 0.025, ht, Lv/2 - 0.02);
  // Chamfered tip pad
  mbVaneBlade.addBox(vaneLen - 0.025, -ht * 0.65, -Lv/2 + 0.02, vaneLen, ht * 0.65, Lv/2 - 0.02);
  meshes.vaneBlade = mbVaneBlade.build(gl);

  // Under-vane spring / pressure assist strip
  const mbSpring = new MeshBuilder();
  mbSpring.addBox(0, -ht * 0.45, -Lv/2 + 0.16, 1.0, ht * 0.45, Lv/2 - 0.16);
  meshes.vaneSpring = mbSpring.build(gl);

  // Stator outer ribbed fins & mounting base (static parts)
  const mbStatorFins = new MeshBuilder();
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    const deg = (a * 180) / Math.PI;
    // Leave clean gaps at suction manifold (160..215 deg) and discharge manifold (10..65 deg) and bottom mount
    if ((deg > 152 && deg < 215) || (deg > 8 && deg < 70) || (deg > 248 && deg < 292)) continue;
    mbStatorFins.addTube(1.16, 1.32, -Lv/2 + 0.04, Lv/2 - 0.04, a - 0.042, a + 0.042, 2);
  }
  // Mounting feet base
  mbStatorFins.addBox(-0.92, -1.32, -Lv/2 - 0.06, 0.92, -1.14, Lv/2 + 0.06);
  mbStatorFins.addBox(-0.55, -1.16, -Lv/2 + 0.08, 0.55, -0.98, Lv/2 - 0.08);
  meshes.vaneStatorBase = mbStatorFins.build(gl);

  // Stator Front & Rear Translucent Covers
  const mbVaneCover = new MeshBuilder();
  mbVaneCover.addTube(0.24, 1.19, -0.055, 0.055, 0, Math.PI * 2, 48);
  meshes.vaneCover = mbVaneCover.build(gl);

  // Bolt head (reusable small hex cylinder)
  const mbBolt = new MeshBuilder();
  mbBolt.addCylinder(0.055, 0.055, -0.06, 0.06, 6, true);
  meshes.bolt = mbBolt.build(gl);

  // Rebuildable Stator Barrel (updates when vi changes discharge port arc!)
  rebuildVaneStatorBarrel();
}

let lastBuiltVi = -1;
function rebuildVaneStatorBarrel() {
  if (Math.abs(lastBuiltVi - state.vi) < 1e-4 && meshes.vaneStatorBarrel) return;
  lastBuiltVi = state.vi;
  const { Rs, L: Lv, suctionStart, suctionEnd, dischargeEnd } = VANE_GEO;
  const { leadRad } = getVaneDischargeAngles(state.vi);
  const dischOpen = leadRad % (Math.PI * 2); // ~4..45 deg

  // Build 3 solid stator arcs leaving PHYSICAL CUTOUTS for suction port & discharge port!
  const mb = new MeshBuilder();
  const rIn = Rs + 0.005, rOut = 1.17;
  // 1. Top sealing bridge: dischargeEnd (67.5 deg) -> suctionStart (114 deg)
  mb.addTube(rIn, rOut, -Lv/2 - 0.03, Lv/2 + 0.03, dischargeEnd, suctionStart, 14);
  // 2. Compression wall (bottom-right): suctionEnd (247.5 deg) -> 360 + dischOpen
  mb.addTube(rIn, rOut, -Lv/2 - 0.03, Lv/2 + 0.03, suctionEnd, Math.PI * 2 + dischOpen, 32);
  // Subtle recessed thin rim around ports so port boundaries look machined
  mb.addTube(rIn + 0.06, rOut, -Lv/2 - 0.03, -Lv/2 + 0.16, suctionStart, suctionEnd, 20);
  mb.addTube(rIn + 0.06, rOut, Lv/2 - 0.16, Lv/2 + 0.03, suctionStart, suctionEnd, 20);
  mb.addTube(rIn + 0.06, rOut, -Lv/2 - 0.03, -Lv/2 + 0.16, dischOpen, dischargeEnd, 14);
  mb.addTube(rIn + 0.06, rOut, Lv/2 - 0.16, Lv/2 + 0.03, dischOpen, dischargeEnd, 14);

  if (meshes.vaneStatorBarrel) {
    gl.deleteBuffer(meshes.vaneStatorBarrel.vboPos);
    gl.deleteBuffer(meshes.vaneStatorBarrel.vboNor);
    gl.deleteBuffer(meshes.vaneStatorBarrel.ibo);
  }
  meshes.vaneStatorBarrel = mb.build(gl);

  // Glowing port highlight arcs (suction & discharge)
  const mbSuctArc = new MeshBuilder();
  mbSuctArc.addTube(Rs + 0.012, Rs + 0.065, -Lv/2 + 0.16, Lv/2 - 0.16, suctionStart, suctionEnd, 22);
  if (meshes.vaneSuctArc) {
    gl.deleteBuffer(meshes.vaneSuctArc.vboPos); gl.deleteBuffer(meshes.vaneSuctArc.vboNor); gl.deleteBuffer(meshes.vaneSuctArc.ibo);
  }
  meshes.vaneSuctArc = mbSuctArc.build(gl);

  const mbDischArc = new MeshBuilder();
  mbDischArc.addTube(Rs + 0.012, Rs + 0.065, -Lv/2 + 0.16, Lv/2 - 0.16, dischOpen, dischargeEnd, 16);
  if (meshes.vaneDischArc) {
    gl.deleteBuffer(meshes.vaneDischArc.vboPos); gl.deleteBuffer(meshes.vaneDischArc.vboNor); gl.deleteBuffer(meshes.vaneDischArc.ibo);
  }
  meshes.vaneDischArc = mbDischArc.build(gl);
}

function initDynamicBuffers() {
  dynBuf.pos = gl.createBuffer();
  dynBuf.nor = gl.createBuffer();
  dynBuf.idx = gl.createBuffer();
  dynBuf.pPos = gl.createBuffer();
  dynBuf.pCol = gl.createBuffer();
  dynBuf.pSize = gl.createBuffer();
}

function initParticles() {
  // 300 helical gas particles for Screw Compressor
  screwParticles = [];
  for (let i = 0; i < 300; i++) {
    screwParticles.push({
      flute: i % 6,
      uOffset: Math.random(),
      rFrac: 0.2 + 0.72 * Math.random(),
      angJitter: (Math.random() - 0.5) * 0.24,
      size: 0.75 + Math.random() * 0.65
    });
  }
  // 260 crescent gas particles for Vane Compressor
  vaneParticles = [];
  for (let i = 0; i < 260; i++) {
    vaneParticles.push({
      cell: i % VANE_GEO.N,
      aFrac: 0.12 + 0.76 * Math.random(),
      rFrac: 0.15 + 0.75 * Math.random(),
      zFrac: (Math.random() - 0.5) * 0.86,
      size: 0.75 + Math.random() * 0.6
    });
  }
}

// ============================================================================
// 5. DRAWING PRIMITIVES & DYNAMIC 3D VOLUMETRIC GAS CHAMBERS
// ============================================================================
function drawMesh(mesh, model, vp, camPos, color, opts = {}) {
  const { alpha = 1.0, metal = 0.7, rough = 0.28, emissive = [0, 0, 0] } = opts;
  const mvp = M4.multiply(vp, model);
  const nmat = M4.normalMat3(model);
  const loc = progMesh.loc;

  gl.useProgram(progMesh);
  gl.uniformMatrix4fv(loc.uMVP, false, mvp);
  gl.uniformMatrix4fv(loc.uModel, false, model);
  gl.uniformMatrix3fv(loc.uNormalMat, false, nmat);
  gl.uniform3fv(loc.uColor, color);
  gl.uniform3fv(loc.uEmissive, emissive);
  gl.uniform1f(loc.uAlpha, alpha);
  gl.uniform1f(loc.uMetal, metal);
  gl.uniform1f(loc.uRough, rough);
  gl.uniform3fv(loc.uCamPos, camPos);
  gl.uniform1f(loc.uLightTheme, document.documentElement.classList.contains('light') ? 1.0 : 0.0);

  gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vboPos);
  gl.enableVertexAttribArray(loc.aPos);
  gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);

  gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vboNor);
  gl.enableVertexAttribArray(loc.aNor);
  gl.vertexAttribPointer(loc.aNor, 3, gl.FLOAT, false, 0, 0);

  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.ibo);
  gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
}

function drawDynamicMesh(mb, model, vp, camPos, color, opts = {}) {
  if (mb.idx.length === 0) return;
  const loc = progMesh.loc;
  gl.useProgram(progMesh);
  gl.uniformMatrix4fv(loc.uMVP, false, M4.multiply(vp, model));
  gl.uniformMatrix4fv(loc.uModel, false, model);
  gl.uniformMatrix3fv(loc.uNormalMat, false, M4.normalMat3(model));
  gl.uniform3fv(loc.uColor, color);
  gl.uniform3fv(loc.uEmissive, opts.emissive || [0,0,0]);
  gl.uniform1f(loc.uAlpha, opts.alpha ?? 0.5);
  gl.uniform1f(loc.uMetal, opts.metal ?? 0.1);
  gl.uniform1f(loc.uRough, opts.rough ?? 0.65);
  gl.uniform3fv(loc.uCamPos, camPos);
  gl.uniform1f(loc.uLightTheme, document.documentElement.classList.contains('light') ? 1.0 : 0.0);

  gl.bindBuffer(gl.ARRAY_BUFFER, dynBuf.pos);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mb.pos), gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(loc.aPos);
  gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);

  gl.bindBuffer(gl.ARRAY_BUFFER, dynBuf.nor);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mb.nor), gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(loc.aNor);
  gl.vertexAttribPointer(loc.aNor, 3, gl.FLOAT, false, 0, 0);

  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, dynBuf.idx);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(mb.idx), gl.DYNAMIC_DRAW);
  gl.drawElements(gl.TRIANGLES, mb.idx.length, gl.UNSIGNED_SHORT, 0);
}

function drawParticles(posArr, colArr, sizeArr, vp) {
  const count = sizeArr.length;
  if (count === 0) return;
  const loc = progPart.loc;
  gl.useProgram(progPart);
  gl.uniformMatrix4fv(loc.uMVP, false, vp);
  gl.uniform1f(loc.uPixelRatio, Math.min(2, window.devicePixelRatio || 1));

  gl.bindBuffer(gl.ARRAY_BUFFER, dynBuf.pPos);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(posArr), gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(loc.aPos);
  gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);

  gl.bindBuffer(gl.ARRAY_BUFFER, dynBuf.pCol);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(colArr), gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(loc.aCol);
  gl.vertexAttribPointer(loc.aCol, 4, gl.FLOAT, false, 0, 0);

  gl.bindBuffer(gl.ARRAY_BUFFER, dynBuf.pSize);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(sizeArr), gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(loc.aSize);
  gl.vertexAttribPointer(loc.aSize, 1, gl.FLOAT, false, 0, 0);

  gl.depthMask(false);
  gl.drawArrays(gl.POINTS, 0, count);
  gl.depthMask(true);
}

// ============================================================================
// 6. RENDERING SCENE A: TWIN-SCREW COMPRESSOR (4+6)
// ============================================================================
function renderScrewScene(vp, camPos, vpRect, collectLabels) {
  const { L, C, wrapFemale } = SCREW_GEO;
  const halfC = C / 2;
  const exp = state.explode;
  const th1 = state.angle;
  const th2 = -(4 / 6) * th1;
  const thInfo = computeThermo(false);

  // Tracked chamber cycle progress u in [0, 1) synchronized directly to shaft angle!
  const uTracked = ((state.angle / (Math.PI * 2)) % 1 + 1) % 1;
  const trackedState = evaluateScrewChamber(uTracked);

  // Axial position of discharge port edge controlled by vi:
  // Higher vi -> port opens closer to +L/2 (longer compression travel!)
  const zPortEdge = -L/2 + L * (0.34 + 0.66 * (1 - thInfo.V2));

  // --- OPAQUE METALLIC COMPONENTS ---
  gl.disable(gl.BLEND);
  gl.depthMask(true);

  // 1. Male Rotor (4 lobes, cool CNC steel-blue alloy)
  const mMale = M4.multiply(M4.translate(-halfC - exp * 0.55, 0, 0), M4.rotateZ(th1));
  drawMesh(meshes.screwMale, mMale, vp, camPos, [0.46, 0.64, 0.84], { metal: 0.84, rough: 0.24 });
  drawMesh(meshes.screwShaftM, mMale, vp, camPos, [0.68, 0.72, 0.78], { metal: 0.88, rough: 0.22 });

  // 2. Female Rotor (6 conjugate flutes, warm machined titanium-bronze alloy)
  const mFem = M4.multiply(M4.translate(+halfC + exp * 0.55, 0, 0), M4.rotateZ(th2));
  drawMesh(meshes.screwFemale, mFem, vp, camPos, [0.80, 0.65, 0.44], { metal: 0.82, rough: 0.26 });
  drawMesh(meshes.screwShaftF, mFem, vp, camPos, [0.68, 0.72, 0.78], { metal: 0.88, rough: 0.22 });

  // 3. Synchronizing Timing Gears at Rear (-Z) so helical rotors are front-and-center!
  const zGear = -L/2 - 0.44 - exp * 0.95;
  const mGearM = M4.multiply(M4.translate(-halfC - exp * 0.55, 0, zGear), M4.rotateZ(th1));
  const mGearF = M4.multiply(M4.translate(+halfC + exp * 0.55, 0, zGear), M4.rotateZ(th2 + Math.PI / 24));
  drawMesh(meshes.gearMale, mGearM, vp, camPos, [0.56, 0.62, 0.70], { metal: 0.85, rough: 0.30 });
  drawMesh(meshes.gearFemale, mGearF, vp, camPos, [0.76, 0.62, 0.40], { metal: 0.85, rough: 0.30 });

  // 4. Roller Bearings (4 brass rings)
  const bZ = [-L/2 - 0.24 - exp * 0.55, L/2 + 0.20 + exp * 0.55];
  for (const bz of bZ) {
    drawMesh(meshes.bearing, M4.translate(-halfC - exp * 0.55, 0, bz), vp, camPos, [0.82, 0.68, 0.30], { metal: 0.88, rough: 0.24 });
    drawMesh(meshes.bearing, M4.translate(+halfC + exp * 0.55, 0, bz), vp, camPos, [0.82, 0.68, 0.30], { metal: 0.88, rough: 0.24 });
  }

  // 5. Suction Nozzle (Top-Left at -Z suction end) & Discharge Nozzle (Bottom-Right at +Z discharge end)
  const mSuctPipe = M4.multiply(M4.translate(-0.22, 0.96 + exp * 0.75, -L/2 + 0.45), M4.rotateX(-Math.PI / 2));
  drawMesh(meshes.nozzle, mSuctPipe, vp, camPos, [0.24, 0.56, 0.72], { metal: 0.55, rough: 0.35 });

  const dischCol = thInfo.regime === 'over' ? [0.82, 0.22, 0.34] : [0.78, 0.42, 0.22];
  const mDischPipe = M4.multiply(M4.translate(0.18, -0.96 - exp * 0.75, zPortEdge * 0.45 + L * 0.24), M4.rotateX(Math.PI / 2));
  drawMesh(meshes.nozzle, mDischPipe, vp, camPos, dischCol, { metal: 0.55, rough: 0.35 });

  // Slide Valve / Discharge Port Indicator Bar (physically shifts along Z with vi!)
  const mPortBar = M4.translate(0.10, -0.78 - exp * 0.55, zPortEdge);
  const pulse = thInfo.regime === 'over' ? 0.25 + 0.22 * Math.sin(performance.now() * 0.012) : 0.12;
  drawMesh(meshes.screwPortBar, mPortBar, vp, camPos, dischCol, {
    metal: 0.4, rough: 0.3, emissive: [dischCol[0] * pulse, dischCol[1] * pulse * 0.4, dischCol[2] * pulse]
  });

  // 6. Animated 3D Flow Arrows (Suction IN & Discharge OUT)
  const flowPhase = (performance.now() * 0.0018 * (state.playing ? Math.max(0.4, state.speed) : 0.4)) % 1;
  for (let i = 0; i < 2; i++) {
    const f = (flowPhase + i * 0.5) % 1;
    // Suction arrows pointing down into inlet
    const yIn = 2.05 - f * 0.72 + exp * 0.75;
    const mArrIn = M4.multiply(M4.translate(-0.22, yIn, -L/2 + 0.45), M4.rotateX(Math.PI / 2));
    drawMesh(meshes.arrow, mArrIn, vp, camPos, [0.12, 0.78, 0.96], { metal: 0.2, rough: 0.4, emissive: [0.02, 0.18, 0.26] });

    // Discharge arrows pointing down out of outlet
    const yOut = -1.35 - f * 0.72 - exp * 0.75;
    const mArrOut = M4.multiply(M4.translate(0.18, yOut, zPortEdge * 0.45 + L * 0.24), M4.rotateX(Math.PI / 2));
    const outCol = pressureToColor(thInfo.pd, thInfo.p1, Math.max(thInfo.pi, thInfo.pd), false);
    drawMesh(meshes.arrow, mArrOut, vp, camPos, outCol, { metal: 0.2, rough: 0.4, emissive: [outCol[0]*0.3, outCol[1]*0.2, outCol[2]*0.15] });
  }

  // --- TRANSLUCENT VOLUMETRIC GAS POCKETS, PARTICLES & GLASS CASING ---
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  // 7. Volumetric Helical Interlobe Gas Pockets (inside female flutes, excluding meshing overlap)
  if (state.showGas) {
    gl.depthMask(false);
    const numSegs = 24;
    const rGasIn = 0.63, rGasOut = 0.90;
    const fluteHalfW = 0.18;
    const ident = M4.identity();

    for (let f = 0; f < 6; f++) {
      const isTrackedFlute = (f === 0) && state.showTracked;
      const baseAngle = f * (Math.PI * 2 / 6);

      for (let s = 0; s < numSegs; s++) {
        const u0 = s / numSegs;
        const u1 = (s + 1) / numSegs;
        const uMid = 0.5 * (u0 + u1);
        const twA = th2 + baseAngle + wrapFemale * u0;
        const twB = th2 + baseAngle + wrapFemale * u1;
        const twMid = 0.5 * (twA + twB);

        // Skip slice where male lobe currently fills the female flute (meshing zone around PI)
        if (Math.cos(twMid) < -0.66) continue;

        const zA = -L/2 + u0 * L;
        const zB = -L/2 + u1 * L;

        let highlight = false;
        if (isTrackedFlute) {
          const pocketSpan = Math.max(0.07, 0.24 * Math.max(0.20, trackedState.V));
          if (Math.abs(uMid - uTracked) < pocketSpan * 0.55) highlight = true;
        }

        const st = evaluateScrewChamber(uMid);
        const col = pressureToColor(st.p, thInfo.p1, Math.max(thInfo.pi, thInfo.pd), st.shock);

        const mb = new MeshBuilder();
        const fx = +halfC + exp * 0.55;
        const aA0 = twA - fluteHalfW, aA1 = twA + fluteHalfW;
        const aB0 = twB - fluteHalfW, aB1 = twB + fluteHalfW;

        // Outer curved helical skin
        const p0 = mb.v(fx + rGasOut*Math.cos(aA0), rGasOut*Math.sin(aA0), zA, Math.cos(aA0), Math.sin(aA0), 0);
        const p1 = mb.v(fx + rGasOut*Math.cos(aA1), rGasOut*Math.sin(aA1), zA, Math.cos(aA1), Math.sin(aA1), 0);
        const p2 = mb.v(fx + rGasOut*Math.cos(aB1), rGasOut*Math.sin(aB1), zB, Math.cos(aB1), Math.sin(aB1), 0);
        const p3 = mb.v(fx + rGasOut*Math.cos(aB0), rGasOut*Math.sin(aB0), zB, Math.cos(aB0), Math.sin(aB0), 0);
        mb.quad(p0, p1, p2, p3);

        // Add radial volumetric thickness (side walls + end faces) on highlighted tracked pocket!
        if (highlight) {
          const q0 = mb.v(fx + rGasIn*Math.cos(aA0), rGasIn*Math.sin(aA0), zA, -Math.sin(aA0), Math.cos(aA0), 0);
          const q1 = mb.v(fx + rGasIn*Math.cos(aA1), rGasIn*Math.sin(aA1), zA, Math.sin(aA1), -Math.cos(aA1), 0);
          const q2 = mb.v(fx + rGasIn*Math.cos(aB1), rGasIn*Math.sin(aB1), zB, Math.sin(aB1), -Math.cos(aB1), 0);
          const q3 = mb.v(fx + rGasIn*Math.cos(aB0), rGasIn*Math.sin(aB0), zB, -Math.sin(aB0), Math.cos(aB0), 0);
          mb.quad(q0, p0, p3, q3);
          mb.quad(p1, q1, q2, p2);
          mb.quad(q0, q1, p1, p0);
          mb.quad(p3, p2, q2, q3);
        }

        const alpha = highlight ? 0.78 : (0.14 + 0.24 * Math.min(1, (st.p - 1) / 4));
        const em = highlight ? [col[0]*0.55, col[1]*0.55, col[2]*0.55] : [col[0]*0.18, col[1]*0.18, col[2]*0.18];
        drawDynamicMesh(mb, ident, vp, camPos, col, { alpha, metal: 0.05, rough: 0.8, emissive: em });
      }
    }
    gl.depthMask(true);
  }

  // 8. Animated 3D Helical Gas Particles
  if (state.showParticles) {
    const pPos = [], pCol = [], pSize = [];
    const fx = +halfC + exp * 0.55;
    for (let i = 0; i < screwParticles.length; i++) {
      const pt = screwParticles[i];
      // Particle advances axially along helix with rotor rotation!
      const u = ((pt.uOffset + state.angle / (Math.PI * 2)) % 1 + 1) % 1;
      const st = evaluateScrewChamber(u);
      const z = -L/2 + u * L;
      const baseAngle = pt.flute * (Math.PI * 2 / 6);
      const ang = th2 + baseAngle + wrapFemale * u + pt.angJitter;
      // Radial packing tightens slightly during compression
      const r = 0.62 + pt.rFrac * 0.28;
      pPos.push(fx + r * Math.cos(ang), r * Math.sin(ang), z);
      const col = pressureToColor(st.p, thInfo.p1, Math.max(thInfo.pi, thInfo.pd), st.shock);
      const isTracked = state.showTracked && pt.flute === 0 && Math.abs(u - uTracked) < 0.11;
      pCol.push(col[0], col[1], col[2], isTracked ? 0.98 : 0.78);
      pSize.push(isTracked ? pt.size * 1.45 : pt.size);
    }
    drawParticles(pPos, pCol, pSize, vp);
  }

  // 9. Semi-Transparent Figure-8 Glass Casing & End Plates
  if (state.casingAlpha > 0.02) {
    gl.depthMask(false);
    const mCase = M4.translate(0, exp * 0.85, 0);
    drawMesh(meshes.screwCasing, mCase, vp, camPos, [0.58, 0.68, 0.78], { alpha: state.casingAlpha, metal: 0.45, rough: 0.22 });
    drawMesh(meshes.screwEndPlate, M4.translate(0, 0, -L/2 - 0.11 - exp * 0.85), vp, camPos, [0.52, 0.60, 0.70], { alpha: Math.min(0.85, state.casingAlpha + 0.16), metal: 0.65, rough: 0.30 });
    drawMesh(meshes.screwEndPlate, M4.translate(0, 0, +L/2 + 0.11 + exp * 0.85), vp, camPos, [0.52, 0.60, 0.70], { alpha: Math.min(0.85, state.casingAlpha + 0.16), metal: 0.65, rough: 0.30 });
    gl.depthMask(true);
  }

  gl.disable(gl.BLEND);

  // Collect 3D projected labels
  if (collectLabels) {
    const zTrack = -L/2 + uTracked * L;
    const angTrack = th2 + wrapFemale * uTracked;
    collectLabels.push(
      { pos: [-halfC - exp*0.55, 0.95, -0.35], text: 'Rotor Macho (4 lóbulos)', color: '#60a5fa' },
      { pos: [+halfC + exp*0.55, 0.95, 0.35], text: 'Rotor Hembra (6 canales)', color: '#fbbf24' },
      { pos: [-0.22, 1.72 + exp*0.75, -L/2 + 0.45], text: 'Admisión (p₁)', color: '#22d3ee' },
      { pos: [0.18, -1.72 - exp*0.75, zPortEdge * 0.45 + L * 0.24], text: thInfo.regime === 'over' ? 'Descarga · ¡Sobrecompresión!' : 'Lumbrera Descarga (vᵢ)', color: thInfo.regime === 'over' ? '#fb7185' : '#fb923c' },
      { pos: [0.0, 0.0, zGear], text: 'Engranajes sincron.', color: '#94a3b8' }
    );
    if (state.showTracked) {
      collectLabels.push({
        pos: [halfC + exp*0.55 + 0.86 * Math.cos(angTrack), 0.86 * Math.sin(angTrack), zTrack],
        text: `Cámara: ${trackedState.p.toFixed(1)} bar`,
        color: trackedState.shock ? '#fb7185' : '#34d399'
      });
    }
  }

  return trackedState;
}

// ============================================================================
// 7. RENDERING SCENE B: SLIDING-VANE COMPRESSOR (8 VANES)
// ============================================================================
function renderVaneScene(vp, camPos, vpRect, collectLabels) {
  rebuildVaneStatorBarrel();
  const { Rs, Rr, e, N, L: Lv, dPhi, vaneLen, suctionStart, suctionEnd, dischargeEnd } = VANE_GEO;
  const { leadRad } = getVaneDischargeAngles(state.vi);
  const dischOpen = leadRad % (Math.PI * 2);
  const exp = state.explode;
  const rotAng = state.angle; // CCW rotation!
  const thInfo = computeThermo(true);

  // Tracked chamber = cell 0 (between trailing vane 0 at rotAng and leading vane 1 at rotAng + dPhi)
  const trackedState = evaluateVaneChamber(rotAng);

  // --- OPAQUE METALLIC COMPONENTS ---
  gl.disable(gl.BLEND);
  gl.depthMask(true);

  // 1. Eccentric Slotted Rotor + Drive Shaft
  const mRotor = M4.multiply(M4.translate(0, e, -exp * 0.45), M4.rotateZ(rotAng));
  drawMesh(meshes.vaneRotor, mRotor, vp, camPos, [0.46, 0.62, 0.80], { metal: 0.84, rough: 0.25 });
  drawMesh(meshes.vaneShaft, mRotor, vp, camPos, [0.70, 0.74, 0.80], { metal: 0.88, rough: 0.22 });

  // 2. 8 Articulated Sliding Vanes + Under-Vane Springs!
  for (let k = 0; k < N; k++) {
    const phi = rotAng + k * dPhi;
    const rt = vaneRTip(phi);
    const rInner = rt - vaneLen;
    // Place vane along ray from rotor center (0, e) at angle phi, starting at radius rInner
    const mVane = M4.multiply(
      M4.multiply(M4.translate(0, e, exp * 0.25), M4.rotateZ(phi)),
      M4.translate(rInner, 0, 0)
    );
    const isBound = state.showTracked && (k === 0 || k === 1);
    const bladeCol = isBound ? [0.95, 0.76, 0.26] : [0.24, 0.27, 0.33];
    drawMesh(meshes.vaneBlade, mVane, vp, camPos, bladeCol, {
      metal: isBound ? 0.72 : 0.55,
      rough: 0.30,
      emissive: isBound ? [0.16, 0.11, 0.0] : [0, 0, 0]
    });

    // Under-vane spring / pressure pad bridging rotor hub (0.31) to rInner
    const sprLen = Math.max(0.03, rInner - 0.31);
    const mSpring = M4.multiply(
      M4.multiply(M4.translate(0, e, -exp * 0.20), M4.rotateZ(phi)),
      M4.multiply(M4.translate(0.31, 0, 0), M4.scale(sprLen, 1, 1))
    );
    drawMesh(meshes.vaneSpring, mSpring, vp, camPos, [0.92, 0.68, 0.18], { metal: 0.8, rough: 0.25 });
  }

  // 3. Stator Cooling Fins, Base & Ported Barrel
  const mStator = M4.translate(0, 0, 0);
  drawMesh(meshes.vaneStatorBase, mStator, vp, camPos, [0.34, 0.39, 0.46], { metal: 0.70, rough: 0.38 });
  drawMesh(meshes.vaneStatorBarrel, mStator, vp, camPos, [0.44, 0.50, 0.58], { metal: 0.74, rough: 0.32 });

  // Port glow markers (blue suction arc, orange/crimson discharge arc moving dynamically with vi!)
  drawMesh(meshes.vaneSuctArc, mStator, vp, camPos, [0.10, 0.76, 0.92], { metal: 0.2, rough: 0.4, emissive: [0.04, 0.26, 0.34] });
  const dCol = thInfo.regime === 'over' ? [0.94, 0.16, 0.42] : [0.95, 0.45, 0.14];
  const dPulse = thInfo.regime === 'over' ? 0.34 + 0.22 * Math.sin(performance.now() * 0.012) : 0.22;
  drawMesh(meshes.vaneDischArc, mStator, vp, camPos, dCol, { metal: 0.2, rough: 0.4, emissive: [dCol[0]*dPulse, dCol[1]*dPulse, dCol[2]*dPulse] });

  // 4. Intake & Discharge Flanged Manifolds (sleek proportional nozzles)
  const suctMid = 0.5 * (suctionStart + suctionEnd); // ~180 deg (left)
  const mSuctPipe = M4.multiply(
    M4.multiply(M4.rotateZ(suctMid), M4.translate(1.13 + exp * 0.45, 0, 0)),
    M4.rotateY(Math.PI / 2)
  );
  drawMesh(meshes.vaneNozzle, mSuctPipe, vp, camPos, [0.22, 0.56, 0.72], { metal: 0.55, rough: 0.35 });

  const dischMid = 0.5 * (dischOpen + dischargeEnd);
  const mDischPipe = M4.multiply(
    M4.multiply(M4.rotateZ(dischMid), M4.translate(1.13 + exp * 0.45, 0, 0)),
    M4.rotateY(Math.PI / 2)
  );
  drawMesh(meshes.vaneNozzle, mDischPipe, vp, camPos, dCol, { metal: 0.55, rough: 0.35 });

  // 5. Animated 3D Flow Arrows
  const flowPhase = (performance.now() * 0.0018 * (state.playing ? Math.max(0.4, state.speed) : 0.4)) % 1;
  for (let i = 0; i < 2; i++) {
    const f = (flowPhase + i * 0.5) % 1;
    // Inflow arrows moving inward along suction pipe
    const rIn = 1.92 - f * 0.56 + exp * 0.45;
    const mArrIn = M4.multiply(
      M4.multiply(M4.rotateZ(suctMid), M4.translate(rIn, 0, 0)),
      M4.rotateY(-Math.PI / 2)
    );
    drawMesh(meshes.arrow, mArrIn, vp, camPos, [0.12, 0.80, 0.96], { metal: 0.2, rough: 0.4, emissive: [0.02, 0.20, 0.28] });

    // Outflow arrows shooting outward along discharge pipe
    const rOut = 1.32 + f * 0.54 + exp * 0.45;
    const mArrOut = M4.multiply(
      M4.multiply(M4.rotateZ(dischMid), M4.translate(rOut, 0, 0)),
      M4.rotateY(Math.PI / 2)
    );
    const outCol = pressureToColor(thInfo.pd, thInfo.p1, Math.max(thInfo.pi, thInfo.pd), false);
    drawMesh(meshes.arrow, mArrOut, vp, camPos, outCol, { metal: 0.2, rough: 0.4, emissive: [outCol[0]*0.3, outCol[1]*0.2, outCol[2]*0.15] });
  }

  // Bolts on front flange ring
  for (let b = 0; b < 8; b++) {
    const ba = (b / 8) * Math.PI * 2 + 0.3;
    drawMesh(meshes.bolt, M4.translate(1.08 * Math.cos(ba), 1.08 * Math.sin(ba), Lv/2 + 0.14 + exp * 1.15), vp, camPos, [0.72, 0.75, 0.80], { metal: 0.85, rough: 0.25 });
  }

  // --- TRANSLUCENT 3D CRESCENT GAS CHAMBERS, PARTICLES & FRONT COVER ---
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  // 6. All 8 Live 3D Crescent Gas Chambers!
  if (state.showGas) {
    gl.depthMask(false);
    const ident = M4.identity();
    const zF = Lv/2 - 0.04, zB = -Lv/2 + 0.04;

    for (let k = 0; k < N; k++) {
      const phi0 = rotAng + k * dPhi + 0.032;
      const phi1 = rotAng + (k + 1) * dPhi - 0.032;
      const st = evaluateVaneChamber(rotAng + k * dPhi);
      const col = pressureToColor(st.p, thInfo.p1, Math.max(thInfo.pi, thInfo.pd), st.shock);
      const isTracked = state.showTracked && k === 0;

      // Build exact 3D crescent prism for cell k
      const mb = new MeshBuilder();
      const segs = 10;
      // Front face (facing +Z, most visible!) and back face (-Z) + outer rim
      const baseF = mb.pos.length / 3;
      for (let s = 0; s <= segs; s++) {
        const a = phi0 + (phi1 - phi0) * (s / segs);
        const ca = Math.cos(a), sa = Math.sin(a);
        const rt = Math.max(Rr + 0.015, vaneRTip(a) - 0.015);
        mb.v(Rr * ca, e + Rr * sa, zF, 0, 0, 1);
        mb.v(rt * ca, e + rt * sa, zF, 0, 0, 1);
      }
      for (let s = 0; s < segs; s++) {
        const j = baseF + s * 2;
        mb.quad(j, j + 1, j + 3, j + 2);
      }
      // Outer curved wall along Z
      const baseW = mb.pos.length / 3;
      for (let s = 0; s <= segs; s++) {
        const a = phi0 + (phi1 - phi0) * (s / segs);
        const ca = Math.cos(a), sa = Math.sin(a);
        const rt = Math.max(Rr + 0.015, vaneRTip(a) - 0.015);
        mb.v(rt * ca, e + rt * sa, zB, ca, sa, 0);
        mb.v(rt * ca, e + rt * sa, zF, ca, sa, 0);
      }
      for (let s = 0; s < segs; s++) {
        const j = baseW + s * 2;
        mb.quad(j, j + 2, j + 3, j + 1);
      }

      const alpha = isTracked ? 0.68 : (0.18 + 0.24 * Math.min(1, (st.p - 1) / 4));
      const em = isTracked ? [col[0]*0.42, col[1]*0.42, col[2]*0.42] : [col[0]*0.14, col[1]*0.14, col[2]*0.14];
      drawDynamicMesh(mb, ident, vp, camPos, col, { alpha, metal: 0.05, rough: 0.8, emissive: em });
    }
    gl.depthMask(true);
  }

  // 7. Animated 3D Gas Particles inside Crescent Cells
  if (state.showParticles) {
    const pPos = [], pCol = [], pSize = [];
    for (let i = 0; i < vaneParticles.length; i++) {
      const pt = vaneParticles[i];
      const phiBase = rotAng + pt.cell * dPhi;
      const st = evaluateVaneChamber(phiBase);
      const a = phiBase + pt.aFrac * dPhi;
      const rt = vaneRTip(a);
      const r = Rr + 0.02 + pt.rFrac * Math.max(0.01, rt - Rr - 0.04);
      pPos.push(r * Math.cos(a), e + r * Math.sin(a), pt.zFrac * Lv);
      const col = pressureToColor(st.p, thInfo.p1, Math.max(thInfo.pi, thInfo.pd), st.shock);
      const isTracked = state.showTracked && pt.cell === 0;
      pCol.push(col[0], col[1], col[2], isTracked ? 0.98 : 0.80);
      pSize.push(isTracked ? pt.size * 1.45 : pt.size);
    }
    drawParticles(pPos, pCol, pSize, vp);
  }

  // 8. Translucent Front & Rear Glass Covers
  if (state.casingAlpha > 0.02) {
    gl.depthMask(false);
    drawMesh(meshes.vaneCover, M4.translate(0, 0, +Lv/2 + 0.08 + exp * 1.15), vp, camPos, [0.58, 0.68, 0.78], { alpha: state.casingAlpha * 0.72, metal: 0.45, rough: 0.20 });
    drawMesh(meshes.vaneCover, M4.translate(0, 0, -Lv/2 - 0.08 - exp * 1.15), vp, camPos, [0.52, 0.60, 0.70], { alpha: Math.min(0.85, state.casingAlpha + 0.18), metal: 0.65, rough: 0.28 });
    gl.depthMask(true);
  }

  gl.disable(gl.BLEND);

  if (collectLabels) {
    const mid0 = rotAng + dPhi * 0.5;
    const rt0 = 0.5 * (Rr + vaneRTip(mid0));
    collectLabels.push(
      { pos: [0, 1.06, 0.1], text: 'Zona sellado (Vₘ)', color: '#94a3b8' },
      { pos: [0, e, 0.45], text: 'Rotor excéntrico', color: '#60a5fa' },
      { pos: [1.75 * Math.cos(suctMid), 1.75 * Math.sin(suctMid), 0], text: 'Admisión (p₁)', color: '#22d3ee' },
      { pos: [1.75 * Math.cos(dischMid), 1.75 * Math.sin(dischMid), 0], text: thInfo.regime === 'over' ? 'Descarga · ¡Sobrecomp.!' : 'Descarga (vᵢ)', color: thInfo.regime === 'over' ? '#fb7185' : '#fb923c' }
    );
    if (state.showTracked) {
      collectLabels.push({
        pos: [rt0 * Math.cos(mid0), e + rt0 * Math.sin(mid0), Lv/2 + 0.05],
        text: `Cámara: ${trackedState.p.toFixed(1)} bar`,
        color: trackedState.shock ? '#fb7185' : '#fbbf24'
      });
    }
  }

  return trackedState;
}

// ============================================================================
// 8. LIVE SYNCHRONIZED p-V DIAGRAM RENDERER (HiDPI 2D CANVAS)
// ============================================================================
function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function renderPVCanvas(trackedScrew, trackedVane) {
  const canvas = document.getElementById('pv-canvas');
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.max(240, Math.round(rect.width));
  const H = Math.max(200, Math.round(rect.height));
  if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
    canvas.width = W * dpr;
    canvas.height = H * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const isDual = state.mode === 'dual';
  const hasClearance = state.mode === 'vane';
  const th = computeThermo(hasClearance);
  const tracked = state.mode === 'vane' ? trackedVane : trackedScrew;

  const fg = cssVar('--foreground', '#e2e8f0');
  const muted = cssVar('--muted-foreground', '#94a3b8');
  const border = cssVar('--border', '#475569');
  const bg = cssVar('--card', '#0f172a');
  const cDesign = cssVar('--chart-1', '#38bdf8');
  const cOver = cssVar('--error', '#f43f5e');
  const cUnder = cssVar('--warning', '#f59e0b');
  const cWork = cssVar('--chart-2', '#22c55e');

  const m = { l: 46, r: 18, t: 18, b: 36 };
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;

  const pMax = Math.max(9.6, th.pi * 1.18, th.pd * 1.18);
  const xOf = V => m.l + (V / 1.07) * pw;
  const yOf = p => m.t + ph - (p / pMax) * ph;

  // Grid lines
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.28;
  for (let pTick = 2; pTick < pMax; pTick += 2) {
    const y = yOf(pTick);
    ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(W - m.r, y); ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // Axes
  ctx.strokeStyle = border;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(m.l, m.t - 4); ctx.lineTo(m.l, m.t + ph); ctx.lineTo(W - m.r + 4, m.t + ph);
  ctx.stroke();

  ctx.fillStyle = fg;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('p (bar)', m.l + 6, m.t - 6);
  ctx.fillText('V / V₁', W - m.r + 4, m.t + ph + 28);

  // Y ticks
  ctx.fillStyle = muted;
  ctx.font = '12px ui-monospace, monospace';
  ctx.textAlign = 'right';
  for (let pTick = 1; pTick <= pMax; pTick += (pTick === 1 ? 1 : 2)) {
    ctx.fillText(pTick.toFixed(0), m.l - 6, yOf(pTick) + 4);
  }
  // X ticks
  ctx.textAlign = 'center';
  ctx.fillText('0', xOf(0), m.t + ph + 16);
  ctx.fillText('V₂', xOf(th.V2), m.t + ph + 16);
  ctx.fillText('V₁', xOf(1), m.t + ph + 16);
  if (hasClearance || isDual) {
    ctx.fillText('Vₘ', xOf(VANE_GEO.vmRatio) + 6, m.t + ph + 28);
  }

  // Helper to draw a cycle for given clearance
  function drawCycle(clearance, isSecondaryOverlay) {
    const t = computeThermo(clearance);
    const steps = 42;

    // Compression curve V1 -> V2
    const compPts = [];
    for (let i = 0; i <= steps; i++) {
      const V = t.V1 + (t.V2 - t.V1) * (i / steps);
      const p = t.p1 * Math.pow(t.V1 / V, t.n);
      compPts.push([xOf(V), yOf(p)]);
    }

    // Re-expansion curve (Vm, pTop) -> (V4, p1)
    function reexpPts(pTop) {
      if (!clearance) return [[xOf(0), yOf(pTop)], [xOf(0), yOf(t.p1)]];
      const vEnd = Math.min(0.65, t.Vm * Math.pow(pTop / t.p1, 1 / t.n));
      const pts = [];
      for (let i = 0; i <= 16; i++) {
        const V = t.Vm + (vEnd - t.Vm) * (i / 16);
        const p = pTop * Math.pow(t.Vm / V, t.n);
        pts.push([xOf(V), yOf(p)]);
      }
      return pts;
    }

    if (isSecondaryOverlay) {
      // Draw subtle dashed overlay of vane clearance cycle in Dual mode
      const rx = reexpPts(t.pd);
      ctx.save();
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(xOf(t.V4d), yOf(t.p1));
      ctx.lineTo(xOf(t.V1), yOf(t.p1));
      compPts.forEach(pt => ctx.lineTo(pt[0], pt[1]));
      ctx.lineTo(xOf(t.V2), yOf(t.pd));
      ctx.lineTo(xOf(t.Vm), yOf(t.pd));
      rx.forEach(pt => ctx.lineTo(pt[0], pt[1]));
      ctx.stroke();
      ctx.restore();
      return;
    }

    // 1. Useful work shading
    const rxActual = reexpPts(t.pd);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(xOf(t.V4d), yOf(t.p1));
    ctx.lineTo(xOf(t.V1), yOf(t.p1));
    const vStop = Math.min(t.V1, Math.max(t.Vm, t.V2d));
    for (let i = 0; i <= 28; i++) {
      const V = t.V1 + (vStop - t.V1) * (i / 28);
      ctx.lineTo(xOf(V), yOf(t.p1 * Math.pow(t.V1 / V, t.n)));
    }
    ctx.lineTo(xOf(t.Vm), yOf(t.pd));
    rxActual.forEach(pt => ctx.lineTo(pt[0], pt[1]));
    ctx.closePath();
    ctx.fillStyle = cWork;
    ctx.globalAlpha = 0.12;
    ctx.fill();
    ctx.restore();

    // 2. Loss area shading (Over-compression triangle OR Under-compression wedge)
    if (t.regime === 'over') {
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i <= 24; i++) {
        const V = t.V2d + (t.V2 - t.V2d) * (i / 24);
        const p = t.p1 * Math.pow(t.V1 / V, t.n);
        if (i === 0) ctx.moveTo(xOf(V), yOf(p));
        else ctx.lineTo(xOf(V), yOf(p));
      }
      ctx.lineTo(xOf(t.V2), yOf(t.pd));
      ctx.closePath();
      ctx.fillStyle = cOver;
      ctx.globalAlpha = 0.28;
      ctx.fill();
      // Diagonal hatch lines inside over-compression spike
      ctx.clip();
      ctx.strokeStyle = cOver;
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = 1.2;
      for (let hx = xOf(t.V2) - 80; hx < xOf(t.V2d) + 80; hx += 7) {
        ctx.beginPath();
        ctx.moveTo(hx, yOf(t.pi) - 10);
        ctx.lineTo(hx + 70, yOf(t.pd) + 20);
        ctx.stroke();
      }
      ctx.restore();
    } else if (t.regime === 'under') {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(xOf(t.V2), yOf(t.pi));
      ctx.lineTo(xOf(t.V2), yOf(t.pd));
      ctx.lineTo(xOf(t.V2d), yOf(t.pd));
      for (let i = 0; i <= 20; i++) {
        const V = t.V2d + (t.V2 - t.V2d) * (i / 20);
        ctx.lineTo(xOf(V), yOf(t.p1 * Math.pow(t.V1 / V, t.n)));
      }
      ctx.closePath();
      ctx.fillStyle = cUnder;
      ctx.globalAlpha = 0.24;
      ctx.fill();
      ctx.restore();
    }

    // 3. Dashed reference lines for pi, pd, and V2
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1.1;
    // V2 vertical guide
    ctx.strokeStyle = muted;
    ctx.globalAlpha = 0.45;
    ctx.beginPath(); ctx.moveTo(xOf(t.V2), yOf(Math.max(t.pi, t.pd))); ctx.lineTo(xOf(t.V2), m.t + ph); ctx.stroke();
    // Design discharge line at pi (if off-design)
    if (t.regime !== 'design') {
      ctx.strokeStyle = cDesign;
      ctx.globalAlpha = 0.72;
      ctx.beginPath(); ctx.moveTo(xOf(t.V2), yOf(t.pi)); ctx.lineTo(xOf(t.Vm), yOf(t.pi)); ctx.stroke();
    }
    // Horizontal pd guide
    ctx.strokeStyle = t.regime === 'over' ? cOver : (t.regime === 'under' ? cUnder : cDesign);
    ctx.globalAlpha = 0.42;
    ctx.beginPath(); ctx.moveTo(m.l, yOf(t.pd)); ctx.lineTo(xOf(Math.max(t.V2, t.V2d)), yOf(t.pd)); ctx.stroke();
    ctx.restore();

    // 4. Main Real Cycle Outline
    const mainColor = t.regime === 'over' ? cOver : (t.regime === 'under' ? cUnder : cDesign);
    ctx.strokeStyle = mainColor;
    ctx.lineWidth = 2.4;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(xOf(t.V4d), yOf(t.p1));
    ctx.lineTo(xOf(t.V1), yOf(t.p1));
    compPts.forEach(pt => ctx.lineTo(pt[0], pt[1]));
    ctx.lineTo(xOf(t.V2), yOf(t.pd));
    ctx.lineTo(xOf(t.Vm), yOf(t.pd));
    rxActual.forEach(pt => ctx.lineTo(pt[0], pt[1]));
    ctx.stroke();

    // 5. State Point Markers & Labels (1, 2, 2*, 3/3', 0/4)
    function labelPt(x, y, txt, dx, dy, col = fg) {
      ctx.fillStyle = mainColor;
      ctx.beginPath(); ctx.arc(x, y, 3.2, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = col;
      ctx.font = '600 12px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(txt, x + dx, y + dy);
    }
    labelPt(xOf(t.V1), yOf(t.p1), '1', 4, -5);
    labelPt(xOf(t.V2), yOf(t.pi), '2 (pᵢ)', 5, -6, t.regime === 'over' ? cOver : fg);
    if (t.regime !== 'design') {
      labelPt(xOf(t.V2), yOf(t.pd), '2*', 5, t.regime === 'over' ? 13 : -6, mainColor);
    }
    labelPt(xOf(t.Vm), yOf(t.pd), t.regime === 'design' ? '3' : "3'", 5, -6);
    labelPt(xOf(t.V4d), yOf(t.p1), clearance ? '4' : '0', 5, -6);

    // Annotate loss zone clearly
    if (t.regime === 'over') {
      ctx.fillStyle = cOver;
      ctx.font = '600 12px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('Pérdida sobrecompresión', Math.min(W - 155, xOf(t.V2) + 12), Math.max(m.t + 16, yOf((t.pi + t.pd) * 0.54)));
    } else if (t.regime === 'under') {
      ctx.fillStyle = cUnder;
      ctx.font = '600 12px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('Reflujo (subcompresión)', Math.min(W - 155, xOf(t.V2) + 10), Math.max(m.t + 16, yOf((t.pi + t.pd) * 0.54)));
    }
  }

  drawCycle(hasClearance, false);
  if (isDual) drawCycle(true, true);

  // 6. Live Synchronized Glowing Marker(s)
  function drawLiveMarker(st, ringColor, labelTxt) {
    if (!st) return;
    const mx = xOf(st.V), my = yOf(st.p);
    // Subtle crosshairs
    ctx.save();
    ctx.strokeStyle = ringColor;
    ctx.globalAlpha = 0.35;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(m.l, my); ctx.lineTo(mx, my);
    ctx.moveTo(mx, m.t + ph); ctx.lineTo(mx, my);
    ctx.stroke();
    ctx.restore();

    // Pulsing glow halo
    const glowR = 9 + 2.5 * Math.sin(performance.now() * 0.01);
    ctx.beginPath();
    ctx.arc(mx, my, glowR, 0, Math.PI * 2);
    ctx.fillStyle = ringColor;
    ctx.globalAlpha = 0.25;
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.beginPath();
    ctx.arc(mx, my, 5.2, 0, Math.PI * 2);
    ctx.fillStyle = ringColor;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = bg;
    ctx.stroke();

    if (labelTxt) {
      ctx.fillStyle = ringColor;
      ctx.font = '600 12px system-ui, sans-serif';
      const nearRight = mx > W - 68;
      ctx.textAlign = nearRight ? 'right' : 'left';
      ctx.fillText(labelTxt, nearRight ? mx - 9 : mx + 9, my - 8);
    }
  }

  if (isDual) {
    drawLiveMarker(trackedScrew, '#22d3ee', 'Tornillo');
    drawLiveMarker(trackedVane, '#fbbf24', 'Paletas');
  } else {
    const col = tracked.shock ? cOver : '#10b981';
    drawLiveMarker(tracked, col, '');
  }
}

// ============================================================================
// 9. UI SYNC, 3D CALLOUT PROJECTION & MAIN ANIMATION LOOP
// ============================================================================
function updateTelemetry(tracked) {
  const hasClearance = state.mode === 'vane';
  const th = computeThermo(hasClearance);

  document.getElementById('kpi-pi').textContent = th.pi.toFixed(2) + ' bar';
  document.getElementById('kpi-pd').textContent = th.pd.toFixed(2) + ' bar';
  document.getElementById('kpi-temp').textContent = Math.round(th.TiC) + ' °C';
  document.getElementById('kpi-loss').textContent = th.lossPct.toFixed(1) + ' %';
  document.getElementById('kpi-loss').style.color = th.lossPct > 0.5 ? (th.regime === 'over' ? 'var(--error)' : 'var(--warning)') : 'var(--success)';
  document.getElementById('kpi-eff').textContent = th.effPct.toFixed(1) + ' %';
  document.getElementById('kpi-vol').textContent = tracked ? tracked.V.toFixed(2) : '0.00';

  document.getElementById('legend-pmax').textContent = 'pᵢ=' + th.pi.toFixed(1) + ' bar';

  // Phase HUD
  if (tracked) {
    const dot = document.getElementById('phase-dot');
    const c = pressureToColor(tracked.p, th.p1, Math.max(th.pi, th.pd), tracked.shock);
    dot.style.background = `rgb(${Math.round(c[0]*255)},${Math.round(c[1]*255)},${Math.round(c[2]*255)})`;
    const fmtPhase = tracked.phase.replace(/p_d/g, 'p<sub>d</sub>').replace(/p_i/g, 'p<sub>i</sub>');
    document.getElementById('phase-text').innerHTML = `Fase ${tracked.phaseCode}: ${fmtPhase} (${tracked.p.toFixed(2)} bar)`;
  }
  const deg = Math.round(((state.angle * 180 / Math.PI) % 360 + 360) % 360);
  document.getElementById('phase-angle').textContent = `θ = ${deg}°`;
  document.getElementById('val-angle').textContent = `${deg}°`;
  if (state.playing) document.getElementById('sl-angle').value = deg;

  // Regime badge & alert
  const badge = document.getElementById('regime-badge');
  const alertEl = document.getElementById('overcomp-alert');
  const expEl = document.getElementById('pv-explanation');

  ['design', 'over', 'under'].forEach(r => {
    const b = document.getElementById('pre-' + r);
    if (b) b.dataset.active = String(th.regime === r);
  });

  if (th.regime === 'over') {
    badge.innerHTML = 'Sobrecompresión (p<sub>d</sub> &lt; p<sub>i</sub>)';
    badge.style.color = 'var(--error)';
    badge.style.borderColor = 'var(--error)';
    alertEl.classList.remove('hidden');
    expEl.innerHTML = `Al ser <strong>p<sub>d</sub> (${th.pd.toFixed(2)} bar) &lt; p<sub>i</sub> (${th.pi.toFixed(2)} bar)</strong>, el gas atrapado sigue comprimiéndose hasta p<sub>i</sub> antes de alcanzar la lumbrera en V<sub>2</sub> y luego cae bruscamente (2→2*). El pico rayado representa <strong>${th.lossPct.toFixed(1)}%</strong> de trabajo perdido.`;
  } else if (th.regime === 'under') {
    badge.innerHTML = 'Subcompresión (p<sub>d</sub> &gt; p<sub>i</sub>)';
    badge.style.color = 'var(--warning)';
    badge.style.borderColor = 'var(--warning)';
    alertEl.classList.add('hidden');
    expEl.innerHTML = `Con <strong>p<sub>d</sub> (${th.pd.toFixed(2)} bar) &gt; p<sub>i</sub> (${th.pi.toFixed(2)} bar)</strong>, al destaparse la lumbrera entra gas a contracorriente desde la descarga, produciendo un salto isocórico ascendente (2→2*) con <strong>${th.lossPct.toFixed(1)}%</strong> de pérdida.`;
  } else {
    badge.innerHTML = 'Diseño óptimo (p<sub>d</sub> ≈ p<sub>i</sub>)';
    badge.style.color = 'var(--success)';
    badge.style.borderColor = 'var(--success)';
    alertEl.classList.add('hidden');
    expEl.innerHTML = `<strong>Condición de diseño:</strong> la compresión interna alcanza exactamente p<sub>i</sub> ≈ p<sub>d</sub> (${th.pi.toFixed(2)} bar) justo cuando se descubre la lumbrera en V<sub>2</sub>. Descarga suave sin pérdidas por desajuste.`;
  }
}

function renderProjectedLabels(items, vp, offsetX, viewW, viewH) {
  const layer = document.getElementById('labels-layer');
  if (!state.showLabels) { layer.innerHTML = ''; return; }
  let html = '';
  for (const it of items) {
    const pr = M4.project(it.pos, vp, viewW, viewH);
    if (!pr) continue;
    const x = offsetX + pr.x;
    const y = pr.y;
    if (x < offsetX + 12 || x > offsetX + viewW - 12 || y < 44 || y > viewH - 36) continue;
    html += `<div class="callout-dot" style="left:${x.toFixed(1)}px;top:${y.toFixed(1)}px;background:${it.color}"></div>`;
    html += `<div class="callout-pin" style="left:${x.toFixed(1)}px;top:${(y - 8).toFixed(1)}px;border-left:3px solid ${it.color}">${it.text}</div>`;
  }
  layer.innerHTML = html;
}

function updateLabelsVisibility() {
  if (!state.showLabels) document.getElementById('labels-layer').innerHTML = '';
}

let lastFrameTime = performance.now();

function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, (now - lastFrameTime) / 1000);
  lastFrameTime = now;

  if (state.playing) {
    state.angle = (state.angle + dt * 1.45 * state.speed) % (Math.PI * 2 * 6);
  }

  // Smooth camera preset transition
  if (state.camAutoTarget) {
    const t = state.camAutoTarget;
    state.camYaw += (t.yaw - state.camYaw) * 0.14;
    state.camPitch += (t.pitch - state.camPitch) * 0.14;
    state.camDist += (t.dist - state.camDist) * 0.14;
    if (Math.abs(t.yaw - state.camYaw) < 0.005 && Math.abs(t.pitch - state.camPitch) < 0.005) {
      state.camAutoTarget = null;
    }
  }

  const canvas = document.getElementById('gl-canvas');
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cW = Math.max(100, Math.round(rect.width * dpr));
  const cH = Math.max(100, Math.round(rect.height * dpr));
  if (canvas.width !== cW || canvas.height !== cH) {
    canvas.width = cW;
    canvas.height = cH;
  }

  // Adapt 3D viewport background nicely to light/dark host theme
  const isLight = document.documentElement.classList.contains('light');
  if (isLight) gl.clearColor(0.92, 0.94, 0.97, 1.0);
  else gl.clearColor(0.075, 0.095, 0.135, 1.0);

  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.SCISSOR_TEST);
  gl.viewport(0, 0, cW, cH);
  gl.scissor(0, 0, cW, cH);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  const eyeBase = (distScale = 1.0) => {
    const d = state.camDist * distScale;
    const cp = Math.cos(state.camPitch);
    return [
      state.camTarget[0] + d * cp * Math.sin(state.camYaw),
      state.camTarget[1] + d * Math.sin(state.camPitch),
      state.camTarget[2] + d * cp * Math.cos(state.camYaw)
    ];
  };

  let trackedScrew = null, trackedVane = null;

  if (state.mode === 'screw') {
    const camPos = eyeBase(1.0);
    const proj = M4.perspective((42 * Math.PI) / 180, cW / cH, 0.1, 60);
    const view = M4.lookAt(camPos, state.camTarget, [0, 1, 0]);
    const vp = M4.multiply(proj, view);
    const labels = [];
    trackedScrew = renderScrewScene(vp, camPos, { x: 0, w: rect.width, h: rect.height }, labels);
    renderProjectedLabels(labels, vp, 0, rect.width, rect.height);
  } else if (state.mode === 'vane') {
    const camPos = eyeBase(0.86);
    const proj = M4.perspective((42 * Math.PI) / 180, cW / cH, 0.1, 60);
    const view = M4.lookAt(camPos, [0, 0.08, 0], [0, 1, 0]);
    const vp = M4.multiply(proj, view);
    const labels = [];
    trackedVane = renderVaneScene(vp, camPos, { x: 0, w: rect.width, h: rect.height }, labels);
    renderProjectedLabels(labels, vp, 0, rect.width, rect.height);
  } else {
    // DUAL SIDE-BY-SIDE 3D VIEWPORT!
    const halfW = Math.floor(cW / 2);
    // Left half: Twin-Screw
    gl.viewport(0, 0, halfW - 1, cH);
    gl.scissor(0, 0, halfW - 1, cH);
    const camS = eyeBase(1.16);
    const vpS = M4.multiply(M4.perspective((44 * Math.PI) / 180, (halfW - 1) / cH, 0.1, 60), M4.lookAt(camS, [0, 0, 0], [0, 1, 0]));
    trackedScrew = renderScrewScene(vpS, camS, null, null);

    // Right half: Sliding-Vane
    gl.viewport(halfW + 1, 0, cW - halfW - 1, cH);
    gl.scissor(halfW + 1, 0, cW - halfW - 1, cH);
    const camV = eyeBase(0.98);
    const vpV = M4.multiply(M4.perspective((44 * Math.PI) / 180, (cW - halfW - 1) / cH, 0.1, 60), M4.lookAt(camV, [0, 0.08, 0], [0, 1, 0]));
    trackedVane = renderVaneScene(vpV, camV, null, null);

    document.getElementById('labels-layer').innerHTML = '';
  }

  gl.disable(gl.SCISSOR_TEST);

  const activeTracked = state.mode === 'vane' ? trackedVane : trackedScrew;
  renderPVCanvas(trackedScrew, trackedVane);
  updateTelemetry(activeTracked);
}

// ============================================================================
// 10. INTERACTIVE CONTROLS & ORBIT CAMERA HANDLERS
// ============================================================================
function setCompressorMode(m) {
  state.mode = m;
  ['screw', 'vane', 'dual'].forEach(k => {
    const el = document.getElementById('tab-' + k);
    el.setAttribute('data-active', String(k === m));
  });
  const dualBadges = document.getElementById('dual-badges');
  const dualDiv = document.getElementById('dual-divider');
  if (m === 'dual') {
    dualBadges.classList.remove('hidden');
    dualBadges.classList.add('grid');
    dualDiv.classList.remove('hidden');
    document.getElementById('pv-subtitle').textContent = 'Línea continua: Tornillo · Discontinua amarilla: Paletas (Vₘ)';
  } else {
    dualBadges.classList.add('hidden');
    dualBadges.classList.remove('grid');
    dualDiv.classList.add('hidden');
    document.getElementById('pv-subtitle').textContent = 'Punto brillante = cámara rastreada en 3D';
  }
  // Adjust default camera angle smoothly for best initial inspection
  if (m === 'vane') {
    state.camAutoTarget = { yaw: 0.24, pitch: 0.18, dist: 5.8 };
  } else if (m === 'screw') {
    state.camAutoTarget = { yaw: 0.62, pitch: 0.36, dist: 6.4 };
  } else {
    state.camAutoTarget = { yaw: 0.45, pitch: 0.26, dist: 6.5 };
  }
}

function setCameraPreset(p) {
  const isVane = state.mode === 'vane';
  if (p === 'iso') state.camAutoTarget = isVane ? { yaw: 0.32, pitch: 0.22, dist: 5.7 } : { yaw: 0.62, pitch: 0.36, dist: 6.4 };
  if (p === 'front') state.camAutoTarget = { yaw: 0.0, pitch: 0.02, dist: isVane ? 5.2 : 6.2 };
  if (p === 'side') state.camAutoTarget = { yaw: Math.PI / 2, pitch: 0.04, dist: isVane ? 5.6 : 6.6 };
  if (p === 'top') state.camAutoTarget = { yaw: 0.0, pitch: 1.42, dist: isVane ? 5.8 : 6.8 };
}

function togglePlay() {
  state.playing = !state.playing;
  document.getElementById('btn-play').textContent = state.playing ? '❚❚ Pausar' : '▶ Reproducir';
}

function stepAngle(deg) {
  state.playing = false;
  document.getElementById('btn-play').textContent = '▶ Reproducir';
  state.angle = (state.angle + (deg * Math.PI) / 180) % (Math.PI * 2 * 6);
}

function scrubAngle(deg) {
  state.playing = false;
  document.getElementById('btn-play').textContent = '▶ Reproducir';
  state.angle = (deg * Math.PI) / 180;
}

function setSpeed(s) {
  state.speed = s;
  document.querySelectorAll('.spd-btn').forEach(b => {
    const active = Number(b.dataset.spd) === s;
    b.style.backgroundColor = active ? 'var(--primary)' : 'transparent';
    b.style.color = active ? 'var(--primary-foreground)' : 'var(--muted-foreground)';
    b.style.borderColor = active ? 'var(--primary)' : 'var(--border)';
  });
}

function applyRegime(r) {
  const th = computeThermo(state.mode === 'vane');
  if (r === 'design') state.pd = Number(th.pi.toFixed(2));
  else if (r === 'over') state.pd = Number(Math.max(1.5, th.pi * 0.58).toFixed(2));
  else state.pd = Number(Math.min(8.8, th.pi * 1.42).toFixed(2));
  document.getElementById('sl-pd').value = state.pd;
  document.getElementById('val-pd').textContent = state.pd.toFixed(2) + ' bar';
}

function onSliderPd(val) {
  state.pd = val;
  document.getElementById('val-pd').textContent = val.toFixed(2) + ' bar';
}

function onSliderVi(val) {
  state.vi = val;
  document.getElementById('val-vi').textContent = val.toFixed(2);
}

function onSliderN(val) {
  state.n = val;
  document.getElementById('val-n').textContent = val.toFixed(2);
}

function bindOrbitControls() {
  const wrap = document.getElementById('viewport-wrap');
  let dragging = false, lastX = 0, lastY = 0;

  wrap.addEventListener('pointerdown', e => {
    if (e.target.tagName === 'BUTTON') return;
    dragging = true;
    lastX = e.clientX; lastY = e.clientY;
    state.camAutoTarget = null;
    wrap.setPointerCapture(e.pointerId);
  });
  wrap.addEventListener('pointermove', e => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    state.camYaw -= dx * 0.0075;
    state.camPitch = Math.max(-1.42, Math.min(1.42, state.camPitch + dy * 0.0075));
  });
  wrap.addEventListener('pointerup', () => { dragging = false; });
  wrap.addEventListener('pointercancel', () => { dragging = false; });
  wrap.addEventListener('wheel', e => {
    e.preventDefault();
    state.camAutoTarget = null;
    state.camDist = Math.max(3.2, Math.min(12.5, state.camDist * (1 + e.deltaY * 0.001)));
  }, { passive: false });
}

// Initialize everything
window.addEventListener('DOMContentLoaded', () => {
  if (initWebGL()) {
    bindOrbitControls();
    requestAnimationFrame(animate);
  }
});
window.addEventListener('themechange', () => {
  // Next animation frame automatically picks up updated theme tokens
});

// Zoom button helper for trackpad & mobile users
function zoomCamera(factor) {
  state.camAutoTarget = null;
  state.camDist = Math.max(3.2, Math.min(12.5, state.camDist * factor));
}
