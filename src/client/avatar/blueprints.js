// Dual-theme avatar ink palette and 6 original dk-avatar/v1 3D SDF blueprints.
import { validateBlueprint, compileBlueprint } from './sdf.js'

export const INKS = Object.freeze({
  teal: { id: 'teal', labelKey: 'teal', light: '#0F766E', dark: '#2DD4BF', eye: '#FFFFFF', eyeDark: '#062825' },
  slate: { id: 'slate', labelKey: 'slate', light: '#3B5998', dark: '#7CA3FF', eye: '#FFFFFF', eyeDark: '#0D172B' },
  moss: { id: 'moss', labelKey: 'moss', light: '#2F855A', dark: '#68D391', eye: '#FFFFFF', eyeDark: '#0B2418' },
  amber: { id: 'amber', labelKey: 'amber', light: '#C05621', dark: '#F6AD55', eye: '#FFFFFF', eyeDark: '#261306' },
  violet: { id: 'violet', labelKey: 'violet', light: '#6B46C1', dark: '#B794F4', eye: '#FFFFFF', eyeDark: '#190E33' },
  coral: { id: 'coral', labelKey: 'coral', light: '#C53030', dark: '#FC8181', eye: '#FFFFFF', eyeDark: '#2A0B0B' },
})

export function resolveInkColors(inkId = 'teal', dark = true) {
  const ink = INKS[inkId] || INKS.teal
  return {
    fill: dark ? ink.dark : ink.light,
    eyeFill: dark ? ink.eyeDark : ink.eye,
    ink,
  }
}

export const BUILTIN_BLUEPRINTS = Object.freeze([
  {
    spec: 'dk-avatar/v1',
    id: 'pebble',
    labelKey: 'pebble',
    defaultInk: 'teal',
    cell: 0.11,
    bound: 1.4,
    eyeScale: 1.0,
    // Soft plush stone silhouette with asymmetric nubby brow dome.
    primitives: [
      { shape: 'ellipsoid', op: 'union', at: [0, -0.08, 0], params: { rx: 0.84, ry: 0.68, rz: 0.64 } },
      { shape: 'sphere', op: 'smoothUnion', k: 0.22, at: [-0.28, 0.56, -0.04], params: { r: 0.28 } },
      { shape: 'sphere', op: 'smoothUnion', k: 0.22, at: [0.32, 0.50, -0.02], params: { r: 0.24 } },
    ],
    decals: [
      { kind: 'ellipse', at: [-0.28, -0.34, 0.58], size: [0.34, 0.16], rot: 0.18, tone: 'light', alpha: 0.18 },
    ],
    eyes: {
      left: [-0.24, 0.04, 0.65],
      right: [0.24, 0.04, 0.65],
    },
  },
  {
    spec: 'dk-avatar/v1',
    id: 'sprout',
    labelKey: 'sprout',
    defaultInk: 'moss',
    cell: 0.105,
    bound: 1.45,
    eyeScale: 0.96,
    // Teardrop bulb body crowned with two angled gentle sprout leaves.
    primitives: [
      { shape: 'roundCone', op: 'union', at: [0, -0.14, 0], params: { a: [0, -0.56, 0], b: [0, 0.48, 0], r1: 0.66, r2: 0.34 } },
      { shape: 'capsule', op: 'smoothUnion', k: 0.12, at: [0, 0.55, 0], params: { a: [0, -0.1, 0], b: [0, 0.24, 0], r: 0.09 } },
      { shape: 'ellipsoid', op: 'smoothUnion', k: 0.10, at: [-0.34, 0.78, 0], rot: [0, 0, -0.46], params: { rx: 0.38, ry: 0.16, rz: 0.14 } },
      { shape: 'ellipsoid', op: 'smoothUnion', k: 0.10, at: [0.32, 0.82, 0.02], rot: [0, 0, 0.52], params: { rx: 0.34, ry: 0.15, rz: 0.13 } },
    ],
    decals: [
      { kind: 'dot', at: [0, -0.45, 0.60], size: [0.20, 0.14], tone: 'light', alpha: 0.18 },
    ],
    eyes: {
      left: [-0.21, -0.12, 0.64],
      right: [0.21, -0.12, 0.64],
    },
  },
  {
    spec: 'dk-avatar/v1',
    id: 'radar',
    labelKey: 'radar',
    defaultInk: 'slate',
    cell: 0.105,
    bound: 1.45,
    eyeScale: 0.94,
    // Soft squircle console + slim antenna stalk + sensor sphere.
    primitives: [
      { shape: 'roundBox', op: 'union', at: [0, -0.16, 0], params: { size: [0.76, 0.58, 0.52], r: 0.28 } },
      { shape: 'capsule', op: 'smoothUnion', k: 0.08, at: [0, 0.52, 0], params: { a: [0, -0.20, 0], b: [0, 0.26, 0], r: 0.08 } },
      { shape: 'sphere', op: 'smoothUnion', k: 0.06, at: [0, 0.86, 0], params: { r: 0.19 } },
    ],
    decals: [
      { kind: 'capsule', at: [0, -0.48, 0.52], size: [0.38, 0.09], tone: 'light', alpha: 0.22 },
    ],
    eyes: {
      left: [-0.25, -0.12, 0.54],
      right: [0.25, -0.12, 0.54],
    },
  },
  {
    spec: 'dk-avatar/v1',
    id: 'cloud',
    labelKey: 'cloud',
    defaultInk: 'violet',
    cell: 0.11,
    bound: 1.5,
    eyeScale: 0.95,
    // Cumulus puff built from four smoothly melded ellipsoids.
    primitives: [
      { shape: 'ellipsoid', op: 'union', at: [0, -0.18, 0.04], params: { rx: 0.78, ry: 0.48, rz: 0.52 } },
      { shape: 'sphere', op: 'smoothUnion', k: 0.20, at: [-0.04, 0.34, -0.02], params: { r: 0.50 } },
      { shape: 'sphere', op: 'smoothUnion', k: 0.18, at: [-0.62, -0.06, -0.04], params: { r: 0.42 } },
      { shape: 'sphere', op: 'smoothUnion', k: 0.18, at: [0.62, -0.08, -0.04], params: { r: 0.40 } },
    ],
    decals: [],
    eyes: {
      left: [-0.24, -0.04, 0.56],
      right: [0.22, -0.04, 0.56],
    },
  },
  {
    spec: 'dk-avatar/v1',
    id: 'lantern',
    labelKey: 'lantern',
    defaultInk: 'amber',
    cell: 0.085,
    bound: 1.48,
    eyeScale: 0.92,
    // Rounded lantern body topped with a hollow vertical ring handle (demonstrates non-zero winding).
    primitives: [
      { shape: 'roundBox', op: 'union', at: [0, -0.26, 0], params: { size: [0.68, 0.52, 0.54], r: 0.34 } },
      { shape: 'roundBox', op: 'smoothUnion', k: 0.06, at: [0, 0.28, 0], params: { size: [0.46, 0.10, 0.44], r: 0.07 } },
      { shape: 'torus', op: 'union', at: [0, 0.72, 0], params: { major: 0.36, minor: 0.11 } },
    ],
    decals: [
      { kind: 'ellipse', at: [0, -0.52, 0.54], size: [0.36, 0.12], tone: 'light', alpha: 0.20 },
    ],
    eyes: {
      left: [-0.22, -0.24, 0.56],
      right: [0.22, -0.24, 0.56],
    },
  },
  {
    spec: 'dk-avatar/v1',
    id: 'acorn',
    labelKey: 'acorn',
    defaultInk: 'coral',
    cell: 0.105,
    bound: 1.45,
    eyeScale: 0.96,
    // Plump nut base + wide brimmed dome cap + jaunty tilted twig.
    primitives: [
      { shape: 'roundCone', op: 'union', at: [0, -0.26, 0], params: { a: [0, -0.56, 0], b: [0, 0.34, 0], r1: 0.44, r2: 0.68 } },
      { shape: 'ellipsoid', op: 'smoothUnion', k: 0.05, at: [0, 0.34, 0], params: { rx: 0.84, ry: 0.36, rz: 0.78 } },
      { shape: 'capsule', op: 'smoothUnion', k: 0.08, at: [0.02, 0.74, 0], params: { a: [0, -0.10, 0], b: [0.14, 0.22, 0], r: 0.09 } },
    ],
    decals: [
      { kind: 'ellipse', at: [-0.20, -0.46, 0.54], size: [0.24, 0.12], rot: 0.25, tone: 'light', alpha: 0.18 },
    ],
    eyes: {
      left: [-0.22, -0.16, 0.66],
      right: [0.22, -0.16, 0.66],
    },
  },
])

const registry = new Map()
for (const bp of BUILTIN_BLUEPRINTS) registry.set(bp.id, bp)

export function registerAvatarBlueprint(blueprint) {
  validateBlueprint(blueprint)
  registry.set(blueprint.id, blueprint)
  return compileBlueprint(blueprint)
}

export function getAvatarBlueprint(id = 'pebble') {
  return registry.get(id) || registry.get('pebble')
}

export function listAvatarBlueprints() {
  return [...registry.values()]
}
