// 3D Surface Nets meshing, Marching Triangles silhouette extraction, and eye rig solver.

export const VIEW = Object.freeze({ yaw: 24, pitch: 12, roll: 6 })

const DEG = Math.PI / 180

// Compose Rz(roll) * Ry(yaw) * Rx(pitch) using basis vectors in +X right, +Y up, +Z front.
export function makeRotator(yawDeg = 0, pitchDeg = 0, rollDeg = 0) {
  const y = yawDeg * DEG
  const p = pitchDeg * DEG
  const r = rollDeg * DEG
  const cy = Math.cos(y), sy = Math.sin(y)
  const cp = Math.cos(p), sp = Math.sin(p)
  const cr = Math.cos(r), sr = Math.sin(r)

  const rotVec = (vx, vy, vz) => {
    // Rx(p): y -> +z
    const y1 = vy * cp - vz * sp
    const z1 = vy * sp + vz * cp
    const x1 = vx
    // Ry(y): z -> +x
    const x2 = x1 * cy + z1 * sy
    const z2 = -x1 * sy + z1 * cy
    const y2 = y1
    // Rz(r): y -> +x (clockwise screen roll)
    const x3 = x2 * cr + y2 * sr
    const y3 = -x2 * sr + y2 * cr
    const z3 = z2
    return [x3, y3, z3]
  }

  const bx = rotVec(1, 0, 0)
  const by = rotVec(0, 1, 0)
  const bz = rotVec(0, 0, 1)

  // Matrix M columns are bx, by, bz.
  return [
    bx[0], by[0], bz[0],
    bx[1], by[1], bz[1],
    bx[2], by[2], bz[2],
  ]
}

export function applyMat(m, x, y, z) {
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ]
}

function estimateGradient(evalSdf, x, y, z, eps) {
  const gx = evalSdf(x + eps, y, z) - evalSdf(x - eps, y, z)
  const gy = evalSdf(x, y + eps, z) - evalSdf(x, y - eps, z)
  const gz = evalSdf(x, y, z + eps) - evalSdf(x, y, z - eps)
  const len = Math.hypot(gx, gy, gz)
  if (len < 1e-8) return [0, 0, 1, 0]
  const inv = 1 / len
  return [gx * inv, gy * inv, gz * inv, len / (2 * eps)]
}

const CUBE_EDGES = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
]

const CORNER_OFFSETS = [
  [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
  [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
]

/**
 * Progressive or synchronous 3D Surface Nets mesher.
 * Produces a closed 2-manifold triangle mesh with outward normals & canonical box scale.
 */
export function createMeshStepper(compiled, opts = {}) {
  const bound = opts.bound ?? compiled.bound ?? 1.45
  const cell = opts.cell ?? compiled.cell ?? 0.11
  const evalSdf = compiled.evalSdf
  const N = Math.max(8, Math.min(48, Math.round((2 * bound) / cell)))
  const step = (2 * bound) / N
  const n1 = N + 1
  const n1Sq = n1 * n1
  const totalGrid = n1 * n1 * n1

  const field = new Float32Array(totalGrid)
  const voxelVert = new Int32Array(N * N * N).fill(-1)
  const positions = []
  const normals = []
  const indices = []

  const gridIdx = (ix, iy, iz) => ix + n1 * (iy + n1 * iz)
  const voxIdx = (vx, vy, vz) => vx + N * (vy + N * vz)

  let phase = 'sample'
  let sliceZ = 0
  let meshSliceZ = 0
  let result = null

  const sampleStep = (budgetSlices = 4) => {
    const end = Math.min(n1, sliceZ + budgetSlices)
    for (let iz = sliceZ; iz < end; iz += 1) {
      const z = -bound + iz * step
      const borderZ = iz === 0 || iz === N
      for (let iy = 0; iy < n1; iy += 1) {
        const y = -bound + iy * step
        const borderY = borderZ || iy === 0 || iy === N
        for (let ix = 0; ix < n1; ix += 1) {
          let v = evalSdf(-bound + ix * step, y, z)
          if ((borderY || ix === 0 || ix === N) && v < 1e-4) v = 1e-4
          field[gridIdx(ix, iy, iz)] = v
        }
      }
    }
    sliceZ = end
    if (sliceZ >= n1) phase = 'verts'
  }

  const vertsStep = (budgetSlices = 4) => {
    const start = meshSliceZ
    const end = Math.min(N, start + budgetSlices)
    const cornerVals = new Float32Array(8)
    const eps = step * 0.35

    for (let vz = start; vz < end; vz += 1) {
      const z0 = -bound + vz * step
      for (let vy = 0; vy < N; vy += 1) {
        const y0 = -bound + vy * step
        for (let vx = 0; vx < N; vx += 1) {
          const x0 = -bound + vx * step
          let mask = 0
          for (let c = 0; c < 8; c += 1) {
            const [dx, dy, dz] = CORNER_OFFSETS[c]
            const v = field[gridIdx(vx + dx, vy + dy, vz + dz)]
            cornerVals[c] = v
            if (v < 0) mask |= 1 << c
          }
          if (mask === 0 || mask === 255) continue

          let sx = 0, sy = 0, sz = 0, count = 0
          for (let e = 0; e < 12; e += 1) {
            const [a, b] = CUBE_EDGES[e]
            const va = cornerVals[a]
            const vb = cornerVals[b]
            if ((va < 0) === (vb < 0)) continue
            const denom = va - vb
            const t = Math.abs(denom) < 1e-9 ? 0.5 : Math.max(0, Math.min(1, va / denom))
            const oa = CORNER_OFFSETS[a]
            const ob = CORNER_OFFSETS[b]
            sx += oa[0] + (ob[0] - oa[0]) * t
            sy += oa[1] + (ob[1] - oa[1]) * t
            sz += oa[2] + (ob[2] - oa[2]) * t
            count += 1
          }
          if (count === 0) continue

          let px = x0 + (sx / count) * step
          let py = y0 + (sy / count) * step
          let pz = z0 + (sz / count) * step

          // Two damped Newton steps snap the dual vertex onto the exact zero-isosurface.
          for (let it = 0; it < 2; it += 1) {
            const d = evalSdf(px, py, pz)
            const [gx, gy, gz, gMag] = estimateGradient(evalSdf, px, py, pz, eps)
            if (gMag < 1e-5) break
            const maxMove = step * 0.45
            const delta = Math.max(-maxMove, Math.min(maxMove, d / gMag))
            px = Math.max(x0 - step * 0.15, Math.min(x0 + step * 1.15, px - gx * delta))
            py = Math.max(y0 - step * 0.15, Math.min(y0 + step * 1.15, py - gy * delta))
            pz = Math.max(z0 - step * 0.15, Math.min(z0 + step * 1.15, pz - gz * delta))
          }

          const [nx, ny, nz] = estimateGradient(evalSdf, px, py, pz, eps)
          const vi = positions.length / 3
          positions.push(px, py, pz)
          normals.push(nx, ny, nz)
          voxelVert[voxIdx(vx, vy, vz)] = vi
        }
      }
    }
    meshSliceZ = end
    if (meshSliceZ >= N) phase = 'quads'
  }

  const emitQuad = (i0, i1, i2, i3, flip) => {
    if (i0 < 0 || i1 < 0 || i2 < 0 || i3 < 0) return
    if (!flip) {
      indices.push(i0, i1, i2, i0, i2, i3)
    } else {
      indices.push(i0, i3, i2, i0, i2, i1)
    }
  }

  const buildQuadsAndFinalize = () => {
    for (let iz = 1; iz < N; iz += 1) {
      for (let iy = 1; iy < N; iy += 1) {
        for (let ix = 0; ix < N; ix += 1) {
          const v0 = field[gridIdx(ix, iy, iz)] < 0
          const v1 = field[gridIdx(ix + 1, iy, iz)] < 0
          if (v0 !== v1) {
            emitQuad(
              voxelVert[voxIdx(ix, iy - 1, iz - 1)],
              voxelVert[voxIdx(ix, iy, iz - 1)],
              voxelVert[voxIdx(ix, iy, iz)],
              voxelVert[voxIdx(ix, iy - 1, iz)],
              !v0,
            )
          }
        }
      }
    }
    for (let iz = 1; iz < N; iz += 1) {
      for (let iy = 0; iy < N; iy += 1) {
        for (let ix = 1; ix < N; ix += 1) {
          const v0 = field[gridIdx(ix, iy, iz)] < 0
          const v1 = field[gridIdx(ix, iy + 1, iz)] < 0
          if (v0 !== v1) {
            emitQuad(
              voxelVert[voxIdx(ix - 1, iy, iz - 1)],
              voxelVert[voxIdx(ix - 1, iy, iz)],
              voxelVert[voxIdx(ix, iy, iz)],
              voxelVert[voxIdx(ix, iy, iz - 1)],
              !v0,
            )
          }
        }
      }
    }
    for (let iz = 0; iz < N; iz += 1) {
      for (let iy = 1; iy < N; iy += 1) {
        for (let ix = 1; ix < N; ix += 1) {
          const v0 = field[gridIdx(ix, iy, iz)] < 0
          const v1 = field[gridIdx(ix, iy, iz + 1)] < 0
          if (v0 !== v1) {
            emitQuad(
              voxelVert[voxIdx(ix - 1, iy - 1, iz)],
              voxelVert[voxIdx(ix, iy - 1, iz)],
              voxelVert[voxIdx(ix, iy, iz)],
              voxelVert[voxIdx(ix - 1, iy, iz)],
              !v0,
            )
          }
        }
      }
    }

    const posArr = new Float32Array(positions)
    const normArr = new Float32Array(normals)
    const idxArr = new Uint32Array(indices)
    const viewNorm = computeViewNormalization(posArr)

    result = {
      positions: posArr,
      normals: normArr,
      indices: idxArr,
      vertexCount: positions.length / 3,
      triCount: indices.length / 3,
      ...viewNorm,
    }
    phase = 'done'
  }

  return {
    get done() { return phase === 'done' },
    get result() { return result },
    step(budgetSlices = 6) {
      if (phase === 'done') return result
      if (phase === 'sample') sampleStep(budgetSlices)
      else if (phase === 'verts') vertsStep(budgetSlices)
      else if (phase === 'quads') buildQuadsAndFinalize()
      return result
    },
    finish() {
      while (phase !== 'done') {
        if (phase === 'sample') sampleStep(N + 2)
        else if (phase === 'verts') vertsStep(N + 2)
        else buildQuadsAndFinalize()
      }
      return result
    },
  }
}

export function buildMesh(compiled, opts = {}) {
  return createMeshStepper(compiled, opts).finish()
}

function computeViewNormalization(positions) {
  if (positions.length === 0) {
    return { scale: 36, offsetX: 0, offsetY: 0, bounds: { minX: -1, maxX: 1, minY: -1, maxY: 1 } }
  }
  const rot = makeRotator(VIEW.yaw, VIEW.pitch, VIEW.roll)
  let minX = Infinity, maxX = -Infinity
  let minY = Infinity, maxY = -Infinity
  for (let i = 0; i < positions.length; i += 3) {
    const [rx, ry] = applyMat(rot, positions[i], positions[i + 1], positions[i + 2])
    if (rx < minX) minX = rx
    if (rx > maxX) maxX = rx
    if (ry < minY) minY = ry
    if (ry > maxY) maxY = ry
  }
  const span = Math.max(maxX - minX, maxY - minY, 0.5)
  const scale = 76 / span
  const offsetX = -(minX + maxX) * 0.5
  const offsetY = -(minY + maxY) * 0.5
  return { scale, offsetX, offsetY, bounds: { minX, maxX, minY, maxY } }
}

/**
 * Marching Triangles 2D silhouette contour extraction over `nz === 0` horizon edges.
 * Returns array of closed loops (each loop = flat [x0, y0, x1, y1, ...] in 100x100 SVG space).
 * Uses canonical undirected edge keys so adjacent triangles stitch into exact closed contours,
 * supporting inner holes (e.g. lantern ring) with opposite winding for `nonzero` fillRule.
 */
export function extractSilhouette(mesh, pose = {}, outSize = 100) {
  const { positions, normals, indices, scale, offsetX, offsetY } = mesh
  const vertexCount = positions.length / 3
  if (vertexCount === 0 || indices.length === 0) return []

  const yaw = VIEW.yaw + (pose.yaw ?? 0)
  const pitch = VIEW.pitch + (pose.pitch ?? 0)
  const roll = VIEW.roll + (pose.roll ?? 0)
  const rot = makeRotator(yaw, pitch, roll)

  const sx = new Float32Array(vertexCount)
  const sy = new Float32Array(vertexCount)
  const nz = new Float32Array(vertexCount)

  const half = outSize * 0.5
  const tx = pose.x ?? 0
  const ty = pose.y ?? 0
  const sc = (pose.scale ?? 1)
  const effScale = scale * sc * (outSize / 100)
  const sq = pose.sq ?? 0
  const scaleX = effScale * (1 + sq * 0.7)
  const scaleY = effScale * (1 - sq * 0.7)

  const eps = 1e-6
  for (let i = 0; i < vertexCount; i += 1) {
    const i3 = i * 3
    const [rx, ry] = applyMat(rot, positions[i3] + offsetX, positions[i3 + 1] + offsetY, positions[i3 + 2])
    const nrz = rot[6] * normals[i3] + rot[7] * normals[i3 + 1] + rot[8] * normals[i3 + 2]
    sx[i] = half + tx + rx * scaleX
    sy[i] = half + ty - ry * scaleY // invert Y for screen/SVG downward +Y
    nz[i] = Math.abs(nrz) < eps ? (nrz >= 0 ? eps : -eps) : nrz
  }

  const edgeKey = (u, v) => (u < v ? `${u}:${v}` : `${v}:${u}`)
  const crossNodes = new Map()
  const getCross = (u, v) => {
    const k = edgeKey(u, v)
    let pt = crossNodes.get(k)
    if (!pt) {
      const nu = nz[u], nv = nz[v]
      const t = Math.max(0, Math.min(1, nu / (nu - nv)))
      pt = [k, sx[u] + (sx[v] - sx[u]) * t, sy[u] + (sy[v] - sy[u]) * t]
      crossNodes.set(k, pt)
    }
    return pt
  }

  // Directed segments indexed by start key; oriented so interior (nz > 0) sits on the left in +Y-up (or right in screen +Y-down).
  const adj = new Map()
  const addEdge = (fromNode, toNode) => {
    let list = adj.get(fromNode[0])
    if (!list) {
      list = []
      adj.set(fromNode[0], list)
    }
    list.push([fromNode, toNode])
  }

  for (let t = 0; t < indices.length; t += 3) {
    const tri = [indices[t], indices[t + 1], indices[t + 2]]
    let fromNode = null
    let toNode = null
    for (let e = 0; e < 3; e += 1) {
      const u = tri[e]
      const v = tri[(e + 1) % 3]
      if (nz[u] > 0 && nz[v] < 0) fromNode = getCross(u, v)
      else if (nz[u] < 0 && nz[v] > 0) toNode = getCross(u, v)
    }
    if (fromNode && toNode) addEdge(fromNode, toNode)
  }

  const loops = []
  for (const [startKey, edges] of adj.entries()) {
    while (edges.length > 0) {
      const [firstFrom, firstTo] = edges.pop()
      const pts = [firstFrom[1], firstFrom[2], firstTo[1], firstTo[2]]
      let curKey = firstTo[0]
      let guard = 0
      while (curKey !== startKey && guard < 4096) {
        guard += 1
        const nextList = adj.get(curKey)
        if (!nextList || nextList.length === 0) break
        const [, nextTo] = nextList.pop()
        if (nextTo[0] === startKey) break
        pts.push(nextTo[1], nextTo[2])
        curKey = nextTo[0]
      }
      if (pts.length >= 6) loops.push(pts)
    }
  }

  return loops
}

export function silhouetteArea(loop) {
  let area = 0
  const n = loop.length
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n
    area += loop[i] * loop[j + 1] - loop[j] * loop[i + 1]
  }
  return area * 0.5
}

export function loopsToSvgPath(loops) {
  if (!loops || loops.length === 0) return ''
  const parts = []
  for (const pts of loops) {
    if (pts.length < 6) continue
    let s = `M${pts[0].toFixed(2)} ${pts[1].toFixed(2)}`
    for (let i = 2; i < pts.length; i += 2) {
      s += `L${pts[i].toFixed(2)} ${pts[i + 1].toFixed(2)}`
    }
    s += 'Z'
    parts.push(s)
  }
  return parts.join('')
}

function rayTriangleHit(ox, oy, oz, dx, dy, dz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az
  const hx = dy * e2z - dz * e2y
  const hy = dz * e2x - dx * e2z
  const hz = dx * e2y - dy * e2x
  const a = e1x * hx + e1y * hy + e1z * hz
  if (Math.abs(a) < 1e-7) return null
  const f = 1 / a
  const sx = ox - ax, sy = oy - ay, sz = oz - az
  const u = f * (sx * hx + sy * hy + sz * hz)
  if (u < 0 || u > 1) return null
  const qx = sy * e1z - sz * e1y
  const qy = sz * e1x - sx * e1z
  const qz = sx * e1y - sy * e1x
  const v = f * (dx * qx + dy * qy + dz * qz)
  if (v < 0 || u + v > 1) return null
  const t = f * (e2x * qx + e2y * qy + e2z * qz)
  if (t <= 1e-4) return null
  return { t, u, v, w: 1 - u - v }
}

/**
 * Computes front-surface anchor points & 16-direction safe gaze limits per eye.
 */
export function computeEyeRig(compiled, mesh) {
  const { positions, normals, indices } = mesh
  const evalSdf = compiled.evalSdf
  const rayDir = compiled.eyes?.rayDir || [0, 0, -1]
  const rLen = Math.hypot(rayDir[0], rayDir[1], rayDir[2]) || 1
  const dx = rayDir[0] / rLen, dy = rayDir[1] / rLen, dz = rayDir[2] / rLen
  const maxRatio = compiled.eyes?.maxRadiusRatio ?? 0.88

  const solveOne = (anchor) => {
    const ox = anchor[0] - dx * 2.5
    const oy = anchor[1] - dy * 2.5
    const oz = anchor[2] - dz * 2.5
    let bestT = Infinity
    let hitPos = [...anchor]
    let hitNorm = [0, 0, 1]

    for (let t = 0; t < indices.length; t += 3) {
      const i0 = indices[t] * 3, i1 = indices[t + 1] * 3, i2 = indices[t + 2] * 3
      const hit = rayTriangleHit(
        ox, oy, oz, dx, dy, dz,
        positions[i0], positions[i0 + 1], positions[i0 + 2],
        positions[i1], positions[i1 + 1], positions[i1 + 2],
        positions[i2], positions[i2 + 1], positions[i2 + 2],
      )
      if (hit && hit.t < bestT) {
        bestT = hit.t
        const { u, v, w } = hit
        hitPos = [
          w * positions[i0] + u * positions[i1] + v * positions[i2],
          w * positions[i0 + 1] + u * positions[i1 + 1] + v * positions[i2 + 1],
          w * positions[i0 + 2] + u * positions[i1 + 2] + v * positions[i2 + 2],
        ]
        const nx = w * normals[i0] + u * normals[i1] + v * normals[i2]
        const ny = w * normals[i0 + 1] + u * normals[i1 + 1] + v * normals[i2 + 1]
        const nz = w * normals[i0 + 2] + u * normals[i1 + 2] + v * normals[i2 + 2]
        const nl = Math.hypot(nx, ny, nz) || 1
        hitNorm = [nx / nl, ny / nl, nz / nl]
      }
    }

    if (!Number.isFinite(bestT)) {
      // Closest mesh vertex fallback if ray just missed edge
      let bestDist = Infinity
      for (let i = 0; i < positions.length; i += 3) {
        const d = Math.hypot(positions[i] - anchor[0], positions[i + 1] - anchor[1], positions[i + 2] - anchor[2])
        if (d < bestDist) {
          bestDist = d
          hitPos = [positions[i], positions[i + 1], positions[i + 2]]
          hitNorm = [normals[i], normals[i + 1], normals[i + 2]]
        }
      }
    }

    // Orthonormal tangent basis (tx, ty) on surface around hitNorm
    const upX = Math.abs(hitNorm[1]) < 0.9 ? 0 : 1
    const upY = Math.abs(hitNorm[1]) < 0.9 ? 1 : 0
    const upZ = 0
    let txX = upY * hitNorm[2] - upZ * hitNorm[1]
    let txY = upZ * hitNorm[0] - upX * hitNorm[2]
    let txZ = upX * hitNorm[1] - upY * hitNorm[0]
    const txL = Math.hypot(txX, txY, txZ) || 1
    txX /= txL; txY /= txL; txZ /= txL
    const tyX = hitNorm[1] * txZ - hitNorm[2] * txY
    const tyY = hitNorm[2] * txX - hitNorm[0] * txZ
    const tyZ = hitNorm[0] * txY - hitNorm[1] * txX

    // March 16 polar directions in tangent plane to locate safe surface radius (avoiding rim spill).
    const safeRadii = new Float32Array(16)
    const maxMarch = 0.28 * maxRatio
    const stepLen = 0.03
    for (let dir = 0; dir < 16; dir += 1) {
      const ang = (Math.PI * 2 * dir) / 16
      const ca = Math.cos(ang), sa = Math.sin(ang)
      const ux = txX * ca + tyX * sa
      const uy = txY * ca + tyY * sa
      const uz = txZ * ca + tyZ * sa
      let safe = 0
      for (let s = stepLen; s <= maxMarch; s += stepLen) {
        const px = hitPos[0] + ux * s
        const py = hitPos[1] + uy * s
        const pz = hitPos[2] + uz * s
        const d = evalSdf(px, py, pz)
        const [gx, gy, gz, gm] = estimateGradient(evalSdf, px, py, pz, 0.025)
        if (gm < 1e-4) break
        const sx = px - gx * d, sy = py - gy * d, sz = pz - gz * d
        if (Math.hypot(sx - px, sy - py, sz - pz) > 0.14) break
        const dotN = gx * hitNorm[0] + gy * hitNorm[1] + gz * hitNorm[2]
        if (dotN < 0.58) break
        safe = s
      }
      safeRadii[dir] = safe
    }

    return {
      pos: hitPos,
      norm: hitNorm,
      tx: [txX, txY, txZ],
      ty: [tyX, tyY, tyZ],
      safeRadii,
    }
  }

  return {
    left: solveOne(compiled.eyes.left),
    right: solveOne(compiled.eyes.right),
  }
}

export function clampGazeToSafeRig(eyeRigItem, gx, gy) {
  const len = Math.hypot(gx, gy)
  if (len < 1e-5) return [0, 0]
  let ang = Math.atan2(gy, gx)
  if (ang < 0) ang += Math.PI * 2
  const idxF = (ang / (Math.PI * 2)) * 16
  const i0 = Math.floor(idxF) % 16
  const i1 = (i0 + 1) % 16
  const frac = idxF - Math.floor(idxF)
  const r0 = eyeRigItem.safeRadii[i0]
  const r1 = eyeRigItem.safeRadii[i1]
  const maxR = r0 + (r1 - r0) * frac
  const target = Math.min(len * maxR, maxR)
  return [(gx / len) * target, (gy / len) * target]
}

export function projectPoint(mesh, p3, pose = {}, outSize = 100) {
  const yaw = VIEW.yaw + (pose.yaw ?? 0)
  const pitch = VIEW.pitch + (pose.pitch ?? 0)
  const roll = VIEW.roll + (pose.roll ?? 0)
  const rot = makeRotator(yaw, pitch, roll)
  const [rx, ry, rz] = applyMat(rot, p3[0] + mesh.offsetX, p3[1] + mesh.offsetY, p3[2])
  const half = outSize * 0.5
  const effScale = mesh.scale * (pose.scale ?? 1) * (outSize / 100)
  const sq = pose.sq ?? 0
  return [
    half + (pose.x ?? 0) + rx * effScale * (1 + sq * 0.7),
    half + (pose.y ?? 0) - ry * effScale * (1 - sq * 0.7),
    rz,
  ]
}

export function projectNormalZ(n3, pose = {}) {
  const yaw = VIEW.yaw + (pose.yaw ?? 0)
  const pitch = VIEW.pitch + (pose.pitch ?? 0)
  const roll = VIEW.roll + (pose.roll ?? 0)
  const rot = makeRotator(yaw, pitch, roll)
  const [rx, ry, rz] = applyMat(rot, n3[0], n3[1], n3[2])
  const len = Math.hypot(rx, ry, rz) || 1
  return rz / len
}
