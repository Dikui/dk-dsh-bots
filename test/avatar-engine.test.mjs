import test from 'node:test'
import assert from 'node:assert/strict'

import {
  sdSphere,
  sdEllipsoid,
  sdCapsule,
  sdRoundCone,
  sdRoundBox,
  sdTorus,
  sdSubtract,
  sdIntersect,
  smin,
  smax,
  validateBlueprint,
  compileBlueprint,
} from '../src/client/avatar/sdf.js'
import {
  buildMesh,
  computeEyeRig,
  clampGazeToSafeRig,
  extractSilhouette,
  silhouetteArea,
} from '../src/client/avatar/mesh.js'
import { BUILTIN_BLUEPRINTS } from '../src/client/avatar/blueprints.js'
import { CANONICAL_FACE_NAMES, FACES, eyePolygons } from '../src/client/avatar/face.js'
import { BOT_STATES, createAvatarEngine } from '../src/client/avatar/engine.js'
import { computeRenderPlan, getCompiledAsset } from '../src/client/avatar/render.js'

test('validateBlueprint accepts valid SDF and imageUrl specs and rejects invalid inputs', () => {
  assert.throws(() => validateBlueprint(null))
  assert.throws(() => validateBlueprint({ spec: 'wrong/v0', id: 'x', primitives: [], eyes: { left: [0, 0, 1], right: [0, 0, 1] } }))
  assert.throws(() => validateBlueprint({ spec: 'dk-avatar/v1', id: 'bad id!', primitives: [{ shape: 'sphere' }], eyes: { left: [0, 0, 1], right: [0, 0, 1] } }))
  assert.throws(() => validateBlueprint({ spec: 'dk-avatar/v1', id: 'no-eyes', primitives: [{ shape: 'sphere' }] }))
  assert.throws(() => validateBlueprint({ spec: 'dk-avatar/v1', id: 'bad-shape', primitives: [{ shape: 'pyramid' }], eyes: { left: [0, 0, 1], right: [0, 0, 1] } }))

  const sdfRes = validateBlueprint(BUILTIN_BLUEPRINTS[0])
  assert.equal(sdfRes.ok, true)
  assert.equal(sdfRes.mode, 'sdf')

  const imgRes = validateBlueprint({
    spec: 'dk-avatar/v1',
    id: 'img-avatar',
    label: 'Img',
    defaultInk: 'teal',
    imageUrl: 'data:image/svg+xml,<svg/>',
  })
  assert.equal(imgRes.ok, true)
  assert.equal(imgRes.mode, 'image')
  assert.equal(imgRes.warnings.length, 1)
})

test('SDF primitives and smooth CSG operations preserve sign conventions', () => {
  assert.ok(sdSphere(0, 0, 0, 0.5) < 0)
  assert.ok(sdSphere(0.8, 0, 0, 0.5) > 0)
  assert.ok(sdEllipsoid(0, 0, 0, 0.7, 0.5, 0.4) < 0)
  assert.ok(sdCapsule(0, 0.2, 0, [0, -0.3, 0], [0, 0.3, 0], 0.15) < 0)
  assert.ok(sdRoundCone(0, 0, 0, [0, -0.4, 0], [0, 0.4, 0], 0.3, 0.1) < 0)
  assert.ok(sdRoundBox(0.2, 0.2, 0.2, [0.5, 0.5, 0.5], 0.1) < 0)
  // On ring centerline of torus(major=0.5, minor=0.15), point (0.5, 0, 0) is inside; origin (0, 0, 0) is hollow outside!
  assert.ok(sdTorus(0.5, 0, 0, 0.5, 0.15) < 0)
  assert.ok(sdTorus(0, 0, 0, 0.5, 0.15) > 0)

  assert.ok(smin(0.1, 0.12, 0.2) < Math.min(0.1, 0.12))
  assert.ok(smax(0.1, 0.12, 0.2) > Math.max(0.1, 0.12))
  assert.equal(sdSubtract(-0.2, -0.4), 0.4)
  assert.equal(sdIntersect(-0.2, 0.1), 0.1)
})

test('All 6 built-in characters produce airtight Surface Nets manifold meshes and clean silhouettes', () => {
  assert.equal(BUILTIN_BLUEPRINTS.length, 6)
  for (const bp of BUILTIN_BLUEPRINTS) {
    const compiled = compileBlueprint(bp)
    const mesh = buildMesh(compiled)
    assert.ok(mesh.vertexCount > 300, `${bp.id} vertexCount`)
    assert.ok(mesh.triCount > 500, `${bp.id} triCount`)

    const directed = new Map()
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const tri = [mesh.indices[i], mesh.indices[i + 1], mesh.indices[i + 2]]
      for (let e = 0; e < 3; e += 1) {
        const key = `${tri[e]}->${tri[(e + 1) % 3]}`
        directed.set(key, (directed.get(key) || 0) + 1)
      }
    }
    for (const [k, count] of directed.entries()) {
      assert.equal(count, 1, `${bp.id} duplicate directed edge ${k}`)
      const [u, v] = k.split('->')
      assert.ok(directed.has(`${v}->${u}`), `${bp.id} unmatched half-edge ${k}`)
    }

    const loops = extractSilhouette(mesh, { yaw: 0, pitch: 0, roll: 0 })
    assert.ok(loops.length >= 1, `${bp.id} silhouette loops`)
    assert.ok(loops.some((l) => l.length >= 24), `${bp.id} major contour loop`)
  }

  // Verify `lantern` hollow top ring produces both negative outer shell area and positive inner hole area.
  const lanternAsset = getCompiledAsset('lantern')
  const lanternLoops = extractSilhouette(lanternAsset.mesh, { yaw: 0, pitch: 0, roll: 0 })
  const areas = lanternLoops.map(silhouetteArea)
  assert.ok(areas.some((a) => a < -1000), 'lantern outer shell area < -1000')
  assert.ok(areas.some((a) => a > 100), 'lantern hollow ring hole area > 100')
})

test('Eye rig raycast, 16-dir gaze safety clamping, and back-face occlusion work across expressions', () => {
  assert.equal(CANONICAL_FACE_NAMES.length, 12)
  for (const faceName of CANONICAL_FACE_NAMES) {
    const shapes = FACES[faceName]
    assert.equal(shapes.length, 2, `face ${faceName} has 2 eyes`)
    const polys = eyePolygons(shapes[0], 8.4, 16.0, -1, 0)
    assert.ok(polys.length >= 1 && polys[0].length >= 6)
  }

  const asset = getCompiledAsset('pebble')
  const rig = computeEyeRig(asset.compiled, asset.mesh)
  assert.equal(rig.left.safeRadii.length, 16)
  assert.ok(Math.min(...rig.left.safeRadii) > 0.05)

  const [cx, cy] = clampGazeToSafeRig(rig.left, 10, 0)
  assert.ok(cx > 0 && cx <= rig.left.safeRadii[0] + 1e-6)
  assert.ok(Math.abs(cy) < 1e-6)

  const planFront = computeRenderPlan('pebble', { pose: { yaw: 0 }, eyes: FACES.neutral, gaze: [0, 0], closed: 0 })
  assert.equal(planFront.eyePaths.length, 2)

  // Turning 180 deg moves both eyes onto the back surface (nz <= 0.08 -> hidden)
  const planBack = computeRenderPlan('pebble', { pose: { yaw: 180 }, eyes: FACES.neutral, gaze: [0, 0], closed: 0 })
  assert.equal(planBack.eyePaths.length, 0)
})

test('11-state behavioral engine, passive +-5 deg yaw bound, poke escalation, motion freeze, and image fallback', () => {
  assert.equal(BOT_STATES.length, 11)
  const eng = createAvatarEngine({ botId: 'test-bot', state: 'idle', motion: 'expressive' })

  for (const st of BOT_STATES) {
    eng.setState(st)
    for (let i = 0; i < 20; i += 1) {
      const frame = eng.step(1 / 30)
      assert.ok(frame.pose.yaw >= -5.2 && frame.pose.yaw <= 5.2, `passive state ${st} yaw stayed within +-5 deg (${frame.pose.yaw})`)
    }
  }

  // Escalating pokes trigger 360 -> wink -> 720 + confetti
  const p1 = eng.poke()
  assert.equal(p1.level, 1)
  const p2 = eng.poke()
  assert.equal(p2.level, 2)
  const p3 = eng.poke()
  assert.equal(p3.level, 3)
  let maxYaw = 0
  let sawConfetti = false
  for (let i = 0; i < 30; i += 1) {
    const f = eng.step(1 / 30)
    if (Math.abs(f.pose.yaw) > maxYaw) maxYaw = Math.abs(f.pose.yaw)
    if (f.confetti.length > 0) sawConfetti = true
  }
  assert.ok(maxYaw > 100, `twirl rotated past 100 deg (${maxYaw})`)
  assert.equal(sawConfetti, true)

  // Off / reducedMotion freezes pose channels & clears confetti
  eng.setReducedMotion(true)
  const frozenA = eng.step(1 / 30)
  const frozenB = eng.step(1 / 30)
  assert.equal(frozenA.motionTier, 'off')
  assert.equal(frozenA.closed, 0)
  assert.equal(frozenA.confetti.length, 0)
  assert.equal(frozenA.pose.y, frozenB.pose.y)
  assert.equal(frozenA.pose.yaw, frozenB.pose.yaw)

  // imageUrl flatTransform fallback
  const imgPlan = computeRenderPlan({
    spec: 'dk-avatar/v1',
    id: 'flat-test',
    label: 'Flat',
    defaultInk: 'teal',
    imageUrl: 'data:image/png;base64,iVBORw0KGgo=',
  }, { pose: { x: 2, y: -3, roll: 5, scale: 1.05 } })
  assert.equal(imgPlan.mode, 'image')
  assert.ok(imgPlan.flatTransform.includes('translate('))
  assert.ok(imgPlan.flatTransform.includes('rotate('))
})
