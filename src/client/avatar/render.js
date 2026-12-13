// Headless & DOM SVG frame planner + renderer for dk-avatar/v1 3D SDF and imageUrl fallback.
import { compileBlueprint } from './sdf.js'
import {
  buildMesh,
  computeEyeRig,
  clampGazeToSafeRig,
  extractSilhouette,
  loopsToSvgPath,
  projectPoint,
  projectNormalZ,
  silhouetteArea,
} from './mesh.js'
import { eyePolygons } from './face.js'
import { resolveInkColors, getAvatarBlueprint } from './blueprints.js'

const assetCache = new Map()

export function getCompiledAsset(blueprintOrId) {
  const bp = typeof blueprintOrId === 'string' ? getAvatarBlueprint(blueprintOrId) : blueprintOrId
  const cacheKey = bp.spec === 'dk-avatar/v1' && bp.id ? `${bp.id}:${bp.cell ?? ''}:${bp.bound ?? ''}:${bp.primitives?.length ?? 0}:${bp.imageUrl ?? ''}` : null
  if (cacheKey && assetCache.has(cacheKey)) {
    const cached = assetCache.get(cacheKey)
    if (cached.blueprint === bp) return cached
  }
  const compiled = compileBlueprint(bp)
  if (compiled.mode === 'image') {
    const asset = { mode: 'image', blueprint: bp, compiled }
    if (cacheKey) assetCache.set(cacheKey, asset)
    return asset
  }
  const mesh = buildMesh(compiled)
  const eyeRig = computeEyeRig(compiled, mesh)
  const asset = { mode: 'sdf', blueprint: bp, compiled, mesh, eyeRig }
  if (cacheKey) assetCache.set(cacheKey, asset)
  return asset
}

function polyToPath(pts, ox = 0, oy = 0, sx = 1, sy = 1) {
  if (!pts || pts.length < 6) return ''
  let d = `M${(ox + pts[0] * sx).toFixed(2)} ${(oy + pts[1] * sy).toFixed(2)}`
  for (let i = 2; i < pts.length; i += 2) {
    d += `L${(ox + pts[i] * sx).toFixed(2)} ${(oy + pts[i + 1] * sy).toFixed(2)}`
  }
  return `${d}Z`
}

export function computeRenderPlan(blueprintOrId, frame, opts = {}) {
  const asset = getCompiledAsset(blueprintOrId)
  const dark = opts.dark !== false
  const inkId = opts.ink || asset.blueprint.defaultInk || 'teal'
  const { fill, eyeFill, ink } = resolveInkColors(inkId, dark)
  const size = opts.size || 36
  const pose = frame?.pose || {}

  if (asset.mode === 'image') {
    const tx = (pose.x || 0) * 0.6
    const ty = (pose.y || 0) * 0.6
    const rotZ = (pose.roll || 0) + (pose.yaw || 0) * 0.25
    const sx = (pose.scale || 1) * (1 + (pose.sq || 0) * 0.5)
    const sy = (pose.scale || 1) * (1 - (pose.sq || 0) * 0.5)
    return {
      mode: 'image',
      viewBox: '0 0 100 100',
      size,
      fill,
      eyeFill,
      ink,
      imageUrl: asset.compiled.imageUrl,
      flatTransform: `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) rotate(${rotZ.toFixed(2)}deg) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`,
      loops: [],
      bodyPath: '',
      eyePaths: [],
      decals: [],
      confetti: frame?.confetti || [],
    }
  }

  const { mesh, eyeRig, compiled } = asset
  const loops = extractSilhouette(mesh, pose, 100)
  const bodyPath = loopsToSvgPath(loops)
  const areas = loops.map(silhouetteArea)

  const eyeScale = compiled.eyeScale || 1
  // Normalized capsule width/height in 100-unit canvas box (~8.8 x 16.2 for clear small-row legibility)
  const baseW = 8.4 * eyeScale
  const baseH = 16.0 * eyeScale
  const [gx, gy] = frame?.gaze || [0, 0]
  const closed = frame?.closed || 0
  const shapes = frame?.eyes || []

  const eyePaths = []
  const sides = [
    { idx: 0, rig: eyeRig.left, side: -1 },
    { idx: 1, rig: eyeRig.right, side: 1 },
  ]
  for (const { idx, rig, side } of sides) {
    const [offX, offY] = clampGazeToSafeRig(rig, gx, gy)
    const p3 = [
      rig.pos[0] + rig.tx[0] * offX + rig.ty[0] * offY,
      rig.pos[1] + rig.tx[1] * offX + rig.ty[1] * offY,
      rig.pos[2] + rig.tx[2] * offX + rig.ty[2] * offY,
    ]
    const [px, py] = projectPoint(mesh, p3, pose, 100)
    const nz = projectNormalZ(rig.norm, pose)

    if (nz <= 0.08) continue
    const shape = shapes[idx] || { kind: 'capsule', w: 1, h: 1, dx: 0, dy: 0, top: 0, topTilt: 0, bottom: 0, bottomTilt: 0, bottomCurve: 0 }
    const perspW = Math.max(0.32, Math.min(1, nz * 1.08))
    const polys = eyePolygons(shape, baseW * perspW, baseH, side, closed)
    const opacity = nz < 0.22 ? Math.max(0, (nz - 0.08) / 0.14) : 1
    for (const poly of polys) {
      eyePaths.push({
        d: polyToPath(poly, px, py, 1, 1),
        opacity: Number(opacity.toFixed(3)),
        nz: Number(nz.toFixed(3)),
      })
    }
  }

  // Optional subtle inner decals (clipped to body silhouette, occluded when facing back)
  const decals = []
  for (const dec of compiled.decals) {
    const [dx, dy] = projectPoint(mesh, dec.at, pose, 100)
    const decNz = projectNormalZ([0, 0, 1], pose)
    if (decNz <= 0.08) continue
    const rx = (dec.size?.[0] || 0.2) * mesh.scale * 0.5 * (pose.scale ?? 1)
    const ry = (dec.size?.[1] || 0.1) * mesh.scale * 0.5 * (pose.scale ?? 1)
    decals.push({
      kind: dec.kind || 'ellipse',
      cx: Number(dx.toFixed(2)),
      cy: Number(dy.toFixed(2)),
      rx: Number(rx.toFixed(2)),
      ry: Number(ry.toFixed(2)),
      rot: Number((((dec.rot || 0) * 180) / Math.PI + (pose.roll || 0)).toFixed(2)),
      fill: dec.tone === 'ink' ? eyeFill : '#FFFFFF',
      opacity: dec.alpha ?? 0.18,
    })
  }

  // Optional customFace hook (returns extra SVG primitives in 100x100 space)
  let customOverlays = []
  if (compiled.customFace) {
    try {
      const extra = compiled.customFace({
        pose,
        size,
        fill,
        eyeFill,
        loops,
        project: (p3) => projectPoint(mesh, p3, pose, 100),
      })
      if (Array.isArray(extra)) customOverlays = extra
    } catch {
      // Custom hook exceptions never break core avatar rendering.
    }
  }

  return {
    mode: 'sdf',
    viewBox: '0 0 100 100',
    size,
    fill,
    eyeFill,
    ink,
    loops,
    areas,
    bodyPath,
    eyePaths,
    decals,
    customOverlays,
    confetti: frame?.confetti || [],
  }
}

export function renderPlanToSvgDom(svgEl, plan) {
  if (!svgEl || !plan) return
  const ns = 'http://www.w3.org/2000/svg'
  svgEl.setAttribute('viewBox', plan.viewBox || '0 0 100 100')
  svgEl.setAttribute('width', String(plan.size || 36))
  svgEl.setAttribute('height', String(plan.size || 36))
  while (svgEl.firstChild) svgEl.removeChild(svgEl.firstChild)

  if (plan.mode === 'image') {
    const img = svgEl.ownerDocument.createElementNS(ns, 'image')
    img.setAttribute('href', plan.imageUrl)
    img.setAttribute('x', '8')
    img.setAttribute('y', '8')
    img.setAttribute('width', '84')
    img.setAttribute('height', '84')
    img.style.transformOrigin = '50% 50%'
    img.style.transform = plan.flatTransform
    svgEl.appendChild(img)
    return
  }

  if (plan.bodyPath) {
    const body = svgEl.ownerDocument.createElementNS(ns, 'path')
    body.setAttribute('d', plan.bodyPath)
    body.setAttribute('fill', `var(--bt-avatar-body, ${plan.fill})`)
    body.setAttribute('fill-rule', 'nonzero')
    svgEl.appendChild(body)
  }

  for (const dec of plan.decals) {
    const el = svgEl.ownerDocument.createElementNS(ns, 'ellipse')
    el.setAttribute('cx', String(dec.cx))
    el.setAttribute('cy', String(dec.cy))
    el.setAttribute('rx', String(dec.rx))
    el.setAttribute('ry', String(dec.ry))
    el.setAttribute('fill', dec.fill)
    el.setAttribute('opacity', String(dec.opacity))
    if (dec.rot) el.setAttribute('transform', `rotate(${dec.rot} ${dec.cx} ${dec.cy})`)
    svgEl.appendChild(el)
  }

  for (const eye of plan.eyePaths) {
    const p = svgEl.ownerDocument.createElementNS(ns, 'path')
    p.setAttribute('d', eye.d)
    p.setAttribute('fill', `var(--bt-avatar-eye, ${plan.eyeFill})`)
    if (eye.opacity < 1) p.setAttribute('opacity', String(eye.opacity))
    svgEl.appendChild(p)
  }

  for (const c of plan.confetti) {
    const dot = svgEl.ownerDocument.createElementNS(ns, 'circle')
    dot.setAttribute('cx', c.x.toFixed(1))
    dot.setAttribute('cy', c.y.toFixed(1))
    dot.setAttribute('r', c.r.toFixed(1))
    dot.setAttribute('fill', `hsl(${c.hue}, 86%, 64%)`)
    dot.setAttribute('opacity', String(Math.max(0, 1 - c.life / c.maxLife).toFixed(2)))
    svgEl.appendChild(dot)
  }
}
