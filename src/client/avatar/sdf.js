// dk-avatar/v1 signed distance field primitives, CSG operations, and blueprint compiler.
// Coordinate system: +X right, +Y up, +Z toward viewer (model size ~2 units across).

const VALID_SHAPES = new Set(['sphere', 'ellipsoid', 'capsule', 'roundCone', 'roundBox', 'torus'])
const VALID_OPS = new Set(['union', 'smoothUnion', 'subtract', 'smoothSubtract', 'intersect'])

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v)
const isVec3 = (v) => Array.isArray(v) && v.length === 3 && v.every(isFiniteNum)

export function smin(a, b, k = 0.12) {
  if (!(k > 0)) return Math.min(a, b)
  const h = Math.max(k - Math.abs(a - b), 0) / k
  return Math.min(a, b) - h * h * k * 0.25
}

export function smax(a, b, k = 0.12) {
  if (!(k > 0)) return Math.max(a, b)
  const h = Math.max(k - Math.abs(a - b), 0) / k
  return Math.max(a, b) + h * h * k * 0.25
}

export const sdUnion = (a, b) => Math.min(a, b)
export const sdSubtract = (a, b) => Math.max(a, -b)
export const sdIntersect = (a, b) => Math.max(a, b)
export const sdSmoothUnion = (a, b, k = 0.12) => smin(a, b, k)
export const sdSmoothSubtract = (a, b, k = 0.12) => smax(a, -b, k)

export function sdSphere(x, y, z, r = 0.6) {
  return Math.hypot(x, y, z) - r
}

export function sdEllipsoid(x, y, z, rx = 0.7, ry = 0.6, rz = 0.6) {
  const ax = Math.max(rx, 1e-4)
  const ay = Math.max(ry, 1e-4)
  const az = Math.max(rz, 1e-4)
  const k0 = Math.hypot(x / ax, y / ay, z / az)
  if (k0 < 1e-6) return -Math.min(ax, ay, az)
  const k1 = Math.hypot(x / (ax * ax), y / (ay * ay), z / (az * az))
  return (k0 * (k0 - 1)) / Math.max(k1, 1e-6)
}

export function sdCapsule(x, y, z, a, b, r = 0.15) {
  const pax = x - a[0], pay = y - a[1], paz = z - a[2]
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2]
  const l2 = bax * bax + bay * bay + baz * baz
  if (l2 < 1e-12) return Math.hypot(pax, pay, paz) - r
  const t = clamp((pax * bax + pay * bay + paz * baz) / l2, 0, 1)
  return Math.hypot(pax - bax * t, pay - bay * t, paz - baz * t) - r
}

export function sdRoundCone(x, y, z, a, b, r1 = 0.3, r2 = 0.1) {
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2]
  const l2 = bax * bax + bay * bay + baz * baz
  if (l2 < 1e-12) return Math.hypot(x - a[0], y - a[1], z - a[2]) - Math.max(r1, r2)
  const rr = r1 - r2
  const a2 = l2 - rr * rr
  const il2 = 1 / l2
  const pax = x - a[0], pay = y - a[1], paz = z - a[2]
  const py = pax * bax + pay * bay + paz * baz
  const pz = py - l2
  const dx = pax * l2 - bax * py
  const dy = pay * l2 - bay * py
  const dz = paz * l2 - baz * py
  const x2 = dx * dx + dy * dy + dz * dz
  const y2 = py * py * l2
  const z2 = pz * pz * l2
  const k = Math.sign(rr) * rr * rr * x2
  if (Math.sign(pz) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - r2
  if (Math.sign(py) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - r1
  return (Math.sqrt(Math.max(0, x2 * a2 * il2)) + py * rr) * il2 - r1
}

export function sdRoundBox(x, y, z, size = [0.6, 0.5, 0.5], r = 0.15) {
  const rad = Math.max(0, r)
  const hx = Math.max(1e-4, size[0] - rad)
  const hy = Math.max(1e-4, size[1] - rad)
  const hz = Math.max(1e-4, size[2] - rad)
  const qx = Math.abs(x) - hx
  const qy = Math.abs(y) - hy
  const qz = Math.abs(z) - hz
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0))
  const inn = Math.min(Math.max(qx, qy, qz), 0)
  return out + inn - rad
}

export function sdTorus(x, y, z, major = 0.5, minor = 0.15) {
  const q = Math.hypot(x, y) - major
  return Math.hypot(q, z) - minor
}

function makeInvTransform(at = [0, 0, 0], rot = [0, 0, 0], scale = 1) {
  const s = isFiniteNum(scale) && scale > 1e-4 ? scale : 1
  const [tx, ty, tz] = at
  const [rx, ry, rz] = rot
  const cx = Math.cos(rx), sx = Math.sin(rx)
  const cy = Math.cos(ry), sy = Math.sin(ry)
  const cz = Math.cos(rz), sz = Math.sin(rz)
  // Forward rotation is Rz * Ry * Rx; inverse applies -tx,-ty,-tz, then Rx^T * Ry^T * Rz^T, then / s.
  const hasRot = rx !== 0 || ry !== 0 || rz !== 0
  return (x, y, z) => {
    let lx = (x - tx) / s
    let ly = (y - ty) / s
    let lz = (z - tz) / s
    if (!hasRot) return [lx, ly, lz]
    // Rz^T
    const x1 = lx * cz + ly * sz
    const y1 = -lx * sz + ly * cz
    const z1 = lz
    // Ry^T
    const x2 = x1 * cy - z1 * sy
    const y2 = y1
    const z2 = x1 * sy + z1 * cy
    // Rx^T
    const x3 = x2
    const y3 = y2 * cx + z2 * sx
    const z3 = -y2 * sx + z2 * cx
    return [x3, y3, z3]
  }
}

function compilePrimitive(node) {
  const inv = makeInvTransform(node.at || [0, 0, 0], node.rot || [0, 0, 0], node.scale ?? 1)
  const invScale = isFiniteNum(node.scale) && node.scale > 1e-4 ? node.scale : 1
  const p = node.params || {}
  let fn
  switch (node.shape) {
    case 'sphere':
      fn = (x, y, z) => sdSphere(x, y, z, p.r ?? 0.5)
      break
    case 'ellipsoid':
      fn = (x, y, z) => sdEllipsoid(x, y, z, p.rx ?? 0.6, p.ry ?? 0.5, p.rz ?? 0.5)
      break
    case 'capsule': {
      const a = p.a ?? [0, -(p.h ?? 0.6) / 2, 0]
      const b = p.b ?? [0, (p.h ?? 0.6) / 2, 0]
      const r = p.r ?? 0.14
      fn = (x, y, z) => sdCapsule(x, y, z, a, b, r)
      break
    }
    case 'roundCone': {
      const a = p.a ?? [0, -(p.h ?? 0.6) / 2, 0]
      const b = p.b ?? [0, (p.h ?? 0.6) / 2, 0]
      const r1 = p.r1 ?? 0.3
      const r2 = p.r2 ?? 0.1
      fn = (x, y, z) => sdRoundCone(x, y, z, a, b, r1, r2)
      break
    }
    case 'roundBox': {
      const size = p.size ?? [0.6, 0.5, 0.5]
      const r = p.r ?? 0.16
      fn = (x, y, z) => sdRoundBox(x, y, z, size, r)
      break
    }
    case 'torus':
      fn = (x, y, z) => sdTorus(x, y, z, p.major ?? 0.5, p.minor ?? 0.14)
      break
    default:
      throw new Error(`Unknown SDF primitive shape: ${node.shape}`)
  }
  const op = node.op || 'union'
  const k = isFiniteNum(node.k) ? node.k : 0.12
  return {
    op,
    k,
    eval(x, y, z) {
      const [lx, ly, lz] = inv(x, y, z)
      return fn(lx, ly, lz) * invScale
    },
  }
}

export function validateBlueprint(bp) {
  if (!bp || typeof bp !== 'object') {
    throw new Error('AvatarBlueprint must be a non-null object')
  }
  if (bp.spec !== 'dk-avatar/v1') {
    throw new Error(`Unsupported avatar spec "${bp.spec}", expected "dk-avatar/v1"`)
  }
  if (typeof bp.id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(bp.id)) {
    throw new Error(`Invalid blueprint id "${bp.id}"`)
  }
  if (bp.cell !== undefined && (!isFiniteNum(bp.cell) || bp.cell < 0.03 || bp.cell > 0.35)) {
    throw new Error(`Invalid grid cell ${bp.cell} (expected 0.03..0.35)`)
  }
  if (bp.bound !== undefined && (!isFiniteNum(bp.bound) || bp.bound < 0.6 || bp.bound > 3.5)) {
    throw new Error(`Invalid bound ${bp.bound} (expected 0.6..3.5)`)
  }
  if (bp.eyeScale !== undefined && (!isFiniteNum(bp.eyeScale) || bp.eyeScale < 0.4 || bp.eyeScale > 2.2)) {
    throw new Error(`Invalid eyeScale ${bp.eyeScale} (expected 0.4..2.2)`)
  }

  const hasPrimitives = Array.isArray(bp.primitives) && bp.primitives.length > 0
  const hasSdf = typeof bp.sdf === 'function'
  const hasImage = typeof bp.imageUrl === 'string' && bp.imageUrl.length > 0
  if (!hasPrimitives && !hasSdf && !hasImage) {
    throw new Error(`Blueprint "${bp.id}" must define primitives, sdf(p), or imageUrl`)
  }

  if (bp.primitives !== undefined) {
    if (!Array.isArray(bp.primitives)) {
      throw new Error(`Blueprint "${bp.id}" primitives must be an array`)
    }
    for (let i = 0; i < bp.primitives.length; i += 1) {
      const node = bp.primitives[i]
      if (!node || typeof node !== 'object') {
        throw new Error(`Primitive[${i}] in "${bp.id}" must be an object`)
      }
      if (!VALID_SHAPES.has(node.shape)) {
        throw new Error(`Primitive[${i}] in "${bp.id}" has unknown shape "${node.shape}"`)
      }
      if (node.op !== undefined && !VALID_OPS.has(node.op)) {
        throw new Error(`Primitive[${i}] in "${bp.id}" has unknown op "${node.op}"`)
      }
      if (node.at !== undefined && !isVec3(node.at)) {
        throw new Error(`Primitive[${i}] in "${bp.id}" has invalid "at" vec3`)
      }
      if (node.rot !== undefined && !isVec3(node.rot)) {
        throw new Error(`Primitive[${i}] in "${bp.id}" has invalid "rot" vec3`)
      }
      if (node.params && typeof node.params !== 'object') {
        throw new Error(`Primitive[${i}] in "${bp.id}" has invalid params`)
      }
    }
  }

  if (hasPrimitives || hasSdf) {
    if (!bp.eyes || !isVec3(bp.eyes.left) || !isVec3(bp.eyes.right)) {
      throw new Error(`3D SDF blueprint "${bp.id}" must define eyes.left and eyes.right as [x, y, z]`)
    }
  }

  const warnings = []
  if (hasImage && !hasPrimitives && !hasSdf) {
    warnings.push('Using flatTransform fallback for imageUrl blueprint')
  }
  return {
    ok: true,
    mode: hasPrimitives || hasSdf ? 'sdf' : 'image',
    warnings,
  }
}

export function compileBlueprint(bp) {
  const info = validateBlueprint(bp)
  if (info.mode === 'image') {
    return {
      mode: 'image',
      blueprint: bp,
      imageUrl: bp.imageUrl,
      evalSdf: null,
      decals: [],
      eyes: bp.eyes || null,
    }
  }
  const nodes = Array.isArray(bp.primitives) ? bp.primitives.map(compilePrimitive) : []
  const customSdf = typeof bp.sdf === 'function' ? bp.sdf : null

  const evalSdf = (x, y, z) => {
    let d = nodes.length > 0 ? nodes[0].eval(x, y, z) : Infinity
    for (let i = 1; i < nodes.length; i += 1) {
      const n = nodes[i]
      const nd = n.eval(x, y, z)
      switch (n.op) {
        case 'smoothUnion': d = smin(d, nd, n.k); break
        case 'subtract': d = Math.max(d, -nd); break
        case 'smoothSubtract': d = smax(d, -nd, n.k); break
        case 'intersect': d = Math.max(d, nd); break
        case 'union':
        default: d = Math.min(d, nd); break
      }
    }
    if (customSdf) {
      const cd = customSdf([x, y, z])
      d = nodes.length > 0 ? Math.min(d, cd) : cd
    }
    return d
  }

  return {
    mode: 'sdf',
    blueprint: bp,
    cell: bp.cell ?? 0.11,
    bound: bp.bound ?? 1.45,
    eyeScale: bp.eyeScale ?? 1.0,
    evalSdf,
    decals: Array.isArray(bp.decals) ? bp.decals : [],
    eyes: bp.eyes,
    customFace: typeof bp.customFace === 'function' ? bp.customFace : null,
  }
}
