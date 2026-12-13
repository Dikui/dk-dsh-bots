// 12 canonical facial expressions + 3 interactive micro-expressions.
// Capsule eyes smoothly interpolate across expressions; stroke eyes swap cleanly under a blink.

const CAPSULE = {
  kind: 'capsule',
  w: 1,
  h: 1,
  dx: 0,
  dy: 0,
  top: 0,
  topTilt: 0,
  bottom: 0,
  bottomTilt: 0,
  bottomCurve: 0,
}

const eye = (shape) => ({ ...CAPSULE, ...shape })
const both = (shape) => [eye(shape), eye(shape)]

export const FACES = Object.freeze({
  // 12 canonical expressions
  neutral: both({}),
  wide: both({ w: 1.10, h: 1.12 }),
  surprised: both({ w: 1.20, h: 1.20 }),
  focus: both({ top: 0.30, h: 0.98 }),
  think: [
    eye({ bottom: 0.20, bottomTilt: 8, top: 0.06 }),
    eye({ bottom: 0.26, bottomTilt: 8, top: 0.16 }),
  ],
  curious: [
    eye({ w: 1.08, h: 1.10 }),
    eye({ w: 0.92, h: 0.86, top: 0.18, topTilt: -8 }),
  ],
  content: both({ w: 1.08, h: 0.72, dy: 0.08, bottom: 0.08, bottomCurve: 0.06 }),
  sleepy: both({ top: 0.56, topTilt: 10 }),
  worried: both({ top: 0.24, topTilt: 18, h: 0.95 }),
  determined: both({ top: 0.28, topTilt: -16 }),
  happy: [{ kind: 'stroke', curve: 'arch' }, { kind: 'stroke', curve: 'arch' }],
  asleep: [{ kind: 'stroke', curve: 'rest' }, { kind: 'stroke', curve: 'rest' }],
  // 3 transient interaction expressions
  wink: [{ kind: 'stroke', curve: 'arch' }, eye({ w: 1.04, h: 1.04 })],
  peek: [{ kind: 'stroke', curve: 'rest' }, eye({ w: 0.96, top: 0.46, topTilt: 4, bottom: 0.06, bottomCurve: 0.03 })],
  dizzy: [{ kind: 'stroke', curve: 'cross' }, { kind: 'stroke', curve: 'cross' }],
})

export const CANONICAL_FACE_NAMES = Object.freeze([
  'neutral', 'wide', 'surprised', 'focus', 'think', 'curious',
  'content', 'sleepy', 'worried', 'determined', 'happy', 'asleep',
])

export const ALL_FACE_NAMES = Object.freeze(Object.keys(FACES))

export function mixEye(a, b, t) {
  if (t <= 0) return a
  if (t >= 1) return b
  if (a.kind !== 'capsule' || b.kind !== 'capsule') return t < 0.5 ? a : b
  const out = { kind: 'capsule' }
  for (const key of Object.keys(CAPSULE)) {
    if (key !== 'kind') out[key] = a[key] + (b[key] - a[key]) * t
  }
  return out
}

export function blendableFaces(a, b) {
  return a.every((s, idx) => s.kind === 'capsule' && b[idx]?.kind === 'capsule')
}

const CAP_POINTS = 12
const SIDE_POINTS = 6
const LID_ROUND = 0.6
const EYE_POINTS = 44

function capsulePoly(W, H) {
  const r = W * 0.5
  const a = Math.max(0, H * 0.5 - r)
  const ry = Math.min(r, H * 0.5)
  const pts = []
  for (let i = 0; i <= CAP_POINTS; i += 1) {
    const ang = Math.PI + (Math.PI * i) / CAP_POINTS
    pts.push(Math.cos(ang) * r, -a + Math.sin(ang) * ry)
  }
  for (let i = 1; i < SIDE_POINTS; i += 1) pts.push(r, -a + (2 * a * i) / SIDE_POINTS)
  for (let i = 0; i <= CAP_POINTS; i += 1) {
    const ang = (Math.PI * i) / CAP_POINTS
    pts.push(Math.cos(ang) * r, a + Math.sin(ang) * ry)
  }
  for (let i = 1; i < SIDE_POINTS; i += 1) pts.push(-r, a - (2 * a * i) / SIDE_POINTS)
  return pts
}

function lidOf(y0, slope, bow, width) {
  const at = (x) => {
    const k = (2 * x) / width
    return y0 + slope * x - bow * Math.max(0, 1 - k * k)
  }
  const tilt = (x) => {
    const k = (2 * x) / width
    return slope + (Math.abs(k) < 1 ? (8 * bow * x) / (width * width) : 0)
  }
  return {
    at,
    distance: (x, y, side) => (side * (at(x) - y)) / Math.hypot(1, tilt(x)),
  }
}

function smoothMax(a, b, k) {
  if (k <= 0) return Math.max(a, b)
  const h = Math.max(k - Math.abs(a - b), 0) / k
  return Math.max(a, b) + (h * h * k) * 0.25
}

function edgeAlong(fn, reach) {
  let lo = 0, hi = reach
  let flo = fn(lo), fhi = fn(hi)
  if (flo >= 0) return 0
  let t = hi, last = 0
  for (let i = 0; i < 20; i += 1) {
    t = (lo * fhi - hi * flo) / (fhi - flo)
    const ft = fn(t)
    if (Math.abs(ft) < 1e-4) break
    if (ft < 0) { lo = t; flo = ft; if (last < 0) fhi *= 0.5; last = -1 }
    else { hi = t; fhi = ft; if (last > 0) flo *= 0.5; last = 1 }
  }
  return t
}

function liddedEyePoly(w, h, top, bottom) {
  const r = w * 0.5
  const a = Math.max(0, h * 0.5 - r)
  const ry = Math.min(r, h * 0.5)
  const deepest = (lid) => [-r, 0, r].map((x) => lid.at(x))
  const kTop = top ? Math.min(LID_ROUND * w, Math.max(0, Math.max(...deepest(top)) + h * 0.5)) : 0
  const kBottom = bottom ? Math.min(LID_ROUND * w, Math.max(0, h * 0.5 - Math.min(...deepest(bottom)))) : 0
  const body = (x, y) => (a > 0 ? Math.hypot(x, Math.max(Math.abs(y) - a, 0)) - r : (Math.hypot(x / r, y / ry) - 1) * ry)
  const inside = (x, y) => {
    let d = body(x, y)
    if (top) d = smoothMax(d, top.distance(x, y, 1), kTop)
    if (bottom) d = smoothMax(d, bottom.distance(x, y, -1), kBottom)
    return d
  }
  const upper = top ? Math.max(-h * 0.5, top.at(0)) : -h * 0.5
  const lower = bottom ? Math.min(h * 0.5, bottom.at(0)) : h * 0.5
  const cy = (upper + lower) * 0.5
  const reach = Math.hypot(w, h)
  const pts = []
  for (let i = 0; i < EYE_POINTS; i += 1) {
    const ang = Math.PI + (Math.PI * 2 * i) / EYE_POINTS
    const dx = Math.cos(ang), dy = Math.sin(ang)
    const t = edgeAlong((s) => inside(dx * s, cy + dy * s), reach)
    pts.push(dx * t, cy + dy * t)
  }
  return pts
}

function strokeToPoly(centerline, width, out) {
  const n = centerline.length / 2
  const left = [], right = []
  const half = width * 0.5
  for (let i = 0; i < n; i += 1) {
    const i0 = Math.max(0, i - 1)
    const i1 = Math.min(n - 1, i + 1)
    let tx = centerline[i1 * 2] - centerline[i0 * 2]
    let ty = centerline[i1 * 2 + 1] - centerline[i0 * 2 + 1]
    const l = Math.hypot(tx, ty) || 1
    tx /= l; ty /= l
    const x = centerline[i * 2], y = centerline[i * 2 + 1]
    left.push(x - ty * half, y + tx * half)
    right.push(x + ty * half, y - tx * half)
  }
  const pts = [...left]
  const cap = (cx, cy, from) => {
    for (let k = 1; k < 6; k += 1) {
      const ang = from - (Math.PI * k) / 6
      pts.push(cx + Math.cos(ang) * half, cy + Math.sin(ang) * half)
    }
  }
  const ex = centerline[(n - 1) * 2], ey = centerline[(n - 1) * 2 + 1]
  cap(ex, ey, Math.atan2(left[left.length - 1] - ey, left[left.length - 2] - ex))
  for (let i = n - 1; i >= 0; i -= 1) pts.push(right[i * 2], right[i * 2 + 1])
  const sx = centerline[0], sy = centerline[1]
  cap(sx, sy, Math.atan2(right[1] - sy, right[0] - sx))
  out.push(pts)
}

function quadratic(x0, y0, cx, cy, x1, y1, steps = 10) {
  const pts = []
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    const m = 1 - t
    pts.push(m * m * x0 + 2 * m * t * cx + t * t * x1, m * m * y0 + 2 * m * t * cy + t * t * y1)
  }
  return pts
}

export function eyePolygons(shape, W, H, side, closed = 0) {
  const out = []
  if (shape.kind === 'capsule') {
    const w = W * shape.w
    const h = H * shape.h
    const inner = -side
    const top = shape.top > 0
      ? lidOf(-h * 0.5 + shape.top * h, Math.tan((shape.topTilt * Math.PI) / 180) * -inner, 0, w)
      : null
    const bottom = shape.bottom > 0
      ? lidOf(h * 0.5 - shape.bottom * h, Math.tan((shape.bottomTilt * Math.PI) / 180) * -inner, shape.bottomCurve * h, w)
      : null
    const pts = top || bottom ? liddedEyePoly(w, h, top, bottom) : capsulePoly(w, h)
    for (let i = 0; i < pts.length; i += 2) {
      pts[i] += shape.dx * W
      pts[i + 1] += shape.dy * H
    }
    out.push(pts)
  } else if (shape.curve === 'arch') {
    strokeToPoly(quadratic(-0.62 * W, 0.1 * H, 0, -0.32 * H, 0.62 * W, 0.1 * H, 12), 0.44 * W, out)
  } else if (shape.curve === 'rest') {
    strokeToPoly(quadratic(-0.6 * W, 0.02 * H, 0, 0.28 * H, 0.6 * W, 0.02 * H, 10), 0.36 * W, out)
  } else if (shape.curve === 'cross') {
    const r = 0.60 * W
    strokeToPoly([-r, -r, r, r], 0.34 * W, out)
    strokeToPoly([-r, r, r, -r], 0.34 * W, out)
  }

  if (closed > 0) {
    let top = Infinity, bottom = -Infinity
    for (const pts of out) {
      for (let i = 1; i < pts.length; i += 2) {
        if (pts[i] < top) top = pts[i]
        if (pts[i] > bottom) bottom = pts[i]
      }
    }
    const height = bottom - top
    const pivot = top + height * 0.62
    const slit = Math.min(1, (0.20 * W) / Math.max(height, 1e-6))
    const k = 1 - Math.min(1, closed) * (1 - slit)
    for (const pts of out) {
      for (let i = 1; i < pts.length; i += 2) {
        pts[i] = pivot + (pts[i] - pivot) * k
      }
    }
  }
  return out
}
