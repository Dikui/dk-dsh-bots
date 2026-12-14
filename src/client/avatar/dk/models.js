import { capsule, ellipsoid, roundBox, roundCone, smin, sphere, torus } from '../sdf.js'
import { BUILTIN_BLUEPRINTS } from './blueprints.js'
import { DECAL_LIGHT } from '../models.js'

// Reuse the shared lazy rig builder, motion clock, reduced-motion logic and face tracks.
// Unlike upstream, dk-avatar/v1 uses local endpoints and rotations in radians.
function primitive({ shape, at, params: p, rot }) {
  const world = v => v.map((n, i) => at[i] + n)
  switch (shape) {
    case 'sphere': return sphere(at, p.r)
    case 'ellipsoid': return ellipsoid(at, [p.rx, p.ry, p.rz], (rot?.[2] ?? 0) * 180 / Math.PI)
    case 'capsule': return capsule(world(p.a), world(p.b), p.r)
    case 'roundCone': return roundCone(world(p.a), world(p.b), p.r1, p.r2)
    case 'roundBox': return roundBox(at, p.size, p.r)
    case 'torus': return torus(at, p.major, p.minor)
    default: throw new Error(`Unsupported dk-avatar primitive: ${shape}`)
  }
}

function model(bp) {
  const sdf = bp.primitives.reduce((prior, node) => {
    const part = primitive(node)
    if (!prior) return part
    if (node.op === 'smoothUnion') return smin(node.k, prior, part)
    return point => Math.min(prior(point), part(point))
  }, null)
  const paints = bp.decals.map(({ at, size, rot = 0, alpha }) => {
    const spot = ellipsoid(at, [size[0] / 2, size[1] / 2, 0.5], rot * 180 / Math.PI)
    return { region: p => Math.max(-p[2], spot(p)), fill: DECAL_LIGHT, opacity: alpha }
  })
  return {
    sdf, paints, cell: bp.cell, eyes: [bp.eyes.left, bp.eyes.right], eye: bp.eyeScale * 0.78,
    view: { yaw: 24, pitch: 12, roll: 6 },
  }
}

export const dkModels = () => Object.fromEntries(BUILTIN_BLUEPRINTS.map(bp => [`dk-${bp.id}`, model(bp)]))
