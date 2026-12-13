// 11-state behavioral pose/clip machine, per-channel springs, gaze/pet/poke choreography.
import { FACES, mixEye, blendableFaces } from './face.js'

export const BOT_STATES = Object.freeze([
  'resting', 'idle', 'listening', 'thinking', 'working',
  'calling', 'speaking', 'waiting', 'completed', 'error', 'celebrating',
])

const STATE_ALIASES = {
  rest: 'resting',
  asleep: 'resting',
  ready: 'idle',
  searching: 'calling',
  tool: 'calling',
  sending: 'speaking',
  relaying: 'calling',
  background: 'working',
  alert: 'waiting',
  done: 'completed',
  failed: 'error',
}

export function normalizeBotState(state) {
  if (!state) return 'idle'
  if (STATE_ALIASES[state]) return STATE_ALIASES[state]
  return BOT_STATES.includes(state) ? state : 'idle'
}

// Each state has distinct 18px-legible posture & motion rhythm; passive yaw never exceeds +-5 deg.
export const STATES = Object.freeze({
  resting: {
    face: 'asleep',
    pose: { y: 3.2, pitch: 8, roll: -4, sq: 0.05, yaw: -3, gx: 0, gy: 0 },
    ampY: 0.65,
    freq: 1.1,
    rockRoll: 1.2,
    nodPitch: 1.5,
    blink: false,
    settle: 0.45,
  },
  idle: {
    face: 'neutral',
    pose: { y: 0, pitch: 0, roll: 0, sq: 0, yaw: 0, gx: 0, gy: 0 },
    ampY: 1.1,
    freq: 1.9,
    rockRoll: 1.8,
    nodPitch: 1.4,
    blink: [2.6, 6.2],
    settle: 1.0,
  },
  listening: {
    face: 'wide',
    pose: { y: -1.4, pitch: -5, roll: 3, scale: 1.03, sq: -0.02, yaw: 4, gx: 0, gy: -0.1 },
    ampY: 1.0,
    freq: 2.3,
    rockRoll: 1.4,
    nodPitch: 1.8,
    blink: [2.4, 5.2],
    settle: 1.2,
  },
  thinking: {
    face: 'think',
    pose: { y: -0.8, pitch: -7, roll: 7, sq: 0, yaw: -4, gx: 0.35, gy: -0.58 },
    ampY: 1.3,
    freq: 1.55,
    rockRoll: 5.5,
    nodPitch: 3.0,
    blink: [3.2, 6.8],
    settle: 0.9,
  },
  working: {
    face: 'focus',
    pose: { y: 0.8, pitch: 7, roll: 0, sq: 0.03, yaw: 2, gx: 0, gy: 0.32 },
    ampY: 2.4,
    freq: 4.8,
    rockRoll: 3.2,
    nodPitch: 4.2,
    blink: [2.5, 5.8],
    settle: 1.3,
  },
  calling: {
    face: 'curious',
    pose: { y: -0.6, pitch: 4, roll: -7, sq: -0.02, yaw: -5, gx: -0.45, gy: -0.15 },
    ampY: 1.8,
    freq: 3.4,
    rockRoll: 4.5,
    nodPitch: 2.6,
    blink: [2.2, 4.8],
    settle: 1.25,
  },
  speaking: {
    face: 'content',
    pose: { y: -1.2, pitch: -2, roll: 2, scale: 1.02, sq: -0.03, yaw: 3, gx: 0.05, gy: 0 },
    ampY: 2.8,
    freq: 6.2,
    rockRoll: 2.8,
    nodPitch: 3.5,
    blink: [2.8, 5.6],
    settle: 1.35,
  },
  waiting: {
    face: 'worried',
    pose: { y: -2.0, pitch: -4, roll: -5, scale: 1.02, sq: -0.02, yaw: 4, gx: 0.15, gy: -0.2 },
    ampY: 2.6,
    freq: 2.9,
    rockRoll: 4.0,
    nodPitch: 2.2,
    blink: [2.0, 4.4],
    settle: 1.15,
  },
  completed: {
    face: 'happy',
    pose: { y: -1.8, pitch: -4, roll: 4, scale: 1.04, sq: -0.04, yaw: 2, gx: 0, gy: 0 },
    ampY: 2.2,
    freq: 3.2,
    rockRoll: 3.4,
    nodPitch: 3.8,
    blink: [3.2, 6.2],
    settle: 1.2,
  },
  error: {
    face: 'worried',
    pose: { y: 2.6, pitch: 9, roll: -7, scale: 0.96, sq: 0.05, yaw: -4, gx: 0, gy: 0.25 },
    ampY: 0.9,
    freq: 8.5,
    rockRoll: 6.0,
    nodPitch: 1.4,
    blink: [3.2, 6.5],
    shudder: true,
    settle: 1.3,
  },
  celebrating: {
    face: 'happy',
    pose: { y: -3.4, pitch: -6, roll: 5, scale: 1.06, sq: -0.06, yaw: 5, gx: 0, gy: -0.15 },
    ampY: 4.5,
    freq: 5.0,
    rockRoll: 7.5,
    nodPitch: 5.5,
    blink: [3.4, 6.8],
    sparkles: true,
    settle: 1.4,
  },
})

export const MOTION_TIERS = Object.freeze(['off', 'subtle', 'expressive'])

export function normalizeMotionTier(tier) {
  return MOTION_TIERS.includes(tier) ? tier : 'expressive'
}

export function sizeTierOf(px = 36) {
  if (px <= 16) return 'micro'
  if (px <= 28) return 'row'
  if (px <= 72) return 'card'
  return 'studio'
}

export function hashSeed(str = 'dk-bot') {
  let h = 2166136261 >>> 0
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return (h % 10000) / 10000
}

function springStep(cur, vel, target, stiffness, damping, dt) {
  const force = (target - cur) * stiffness - vel * damping
  const nextVel = vel + force * dt
  const nextCur = cur + nextVel * dt
  return [nextCur, nextVel]
}

const CHANNELS = ['x', 'y', 'scale', 'sq', 'yaw', 'pitch', 'roll', 'gx', 'gy']

export function createAvatarEngine(opts = {}) {
  const seed = hashSeed(opts.botId || opts.id || 'pebble')
  const phase = seed * Math.PI * 2
  let state = normalizeBotState(opts.state || 'idle')
  let motionTier = normalizeMotionTier(opts.motion || 'expressive')
  let sizePx = opts.size || 36
  let reducedMotion = Boolean(opts.reducedMotion)
  let time = seed * 10
  let lastActiveAt = time

  const cur = { x: 0, y: 0, scale: 1, sq: 0, yaw: 0, pitch: 0, roll: 0, gx: 0, gy: 0 }
  const vel = { x: 0, y: 0, scale: 0, sq: 0, yaw: 0, pitch: 0, roll: 0, gx: 0, gy: 0 }

  // Expression transitions & blink mask
  let currentFaceName = STATES[state].face
  let fromFaceName = currentFaceName
  let targetFaceName = currentFaceName
  let faceMix = 1
  let pendingSwap = null

  let nextBlinkAt = time + 2 + seed * 3
  let blinkPhase = 0 // 0 = open, >0 = closing/opening progress 0..1

  // Interactive channels: gaze (pointer vector), pet (stroke distance), poke (click streak)
  let pointerGx = 0
  let pointerGy = 0
  let hovering = false
  let petEnergy = 0
  let lastPointerX = null
  let lastPointerY = null
  let pokeCount = 0
  let pokeWindowUntil = -Infinity
  let transientUntil = -Infinity
  let transientFace = null

  let twirlCur = 0
  let twirlTarget = 0
  let twirlVel = 0

  const confetti = []

  const getEffectiveTier = () => {
    if (reducedMotion || motionTier === 'off' || sizeTierOf(sizePx) === 'micro') return 'off'
    return motionTier
  }

  const spawnConfetti = (count = 8) => {
    confetti.length = 0
    for (let i = 0; i < count; i += 1) {
      const a = (Math.PI * 2 * i) / count + seed
      confetti.push({
        x: 50,
        y: 44,
        vx: Math.cos(a) * (18 + (i % 3) * 8),
        vy: Math.sin(a) * (18 + (i % 2) * 8) - 24,
        life: 0,
        maxLife: 0.72 + (i % 3) * 0.12,
        r: 2.2 + (i % 2) * 0.9,
        hue: (i * 55 + Math.round(seed * 360)) % 360,
      })
    }
  }

  const requestFace = (name) => {
    const validName = FACES[name] ? name : 'neutral'
    if (validName === targetFaceName && !pendingSwap) return
    const curSet = FACES[currentFaceName]
    const nextSet = FACES[validName]
    if (blendableFaces(curSet, nextSet)) {
      fromFaceName = currentFaceName
      targetFaceName = validName
      faceMix = 0
      pendingSwap = null
    } else {
      // Cross between capsule & stroke hides smoothly under a quick blink.
      pendingSwap = validName
      if (blinkPhase === 0) blinkPhase = 0.01
    }
  }

  return {
    setState(nextState) {
      const norm = normalizeBotState(nextState)
      if (norm !== state) {
        state = norm
        lastActiveAt = time
        if (norm === 'celebrating' && getEffectiveTier() === 'expressive') {
          spawnConfetti(10)
        }
      }
    },
    getState() { return state },
    setMotionTier(tier) { motionTier = normalizeMotionTier(tier) },
    setSize(px) { sizePx = Number(px) || 36 },
    setReducedMotion(flag) { reducedMotion = Boolean(flag) },
    setPointer(nx, ny, inside = true) {
      hovering = Boolean(inside)
      lastActiveAt = time
      if (inside) {
        pointerGx = Math.max(-1, Math.min(1, nx))
        pointerGy = Math.max(-1, Math.min(1, ny))
        if (lastPointerX !== null && getEffectiveTier() === 'expressive') {
          const dist = Math.hypot(nx - lastPointerX, ny - lastPointerY)
          if (dist > 0.04) petEnergy = Math.min(1, petEnergy + dist * 0.55)
        }
        lastPointerX = nx
        lastPointerY = ny
      } else {
        pointerGx = 0
        pointerGy = 0
        lastPointerX = null
        lastPointerY = null
      }
    },
    poke() {
      lastActiveAt = time
      const tier = getEffectiveTier()
      if (tier === 'off') return { level: 0 }
      if (time < pokeWindowUntil) pokeCount += 1
      else pokeCount = 1
      pokeWindowUntil = time + 2.2

      if (tier === 'subtle') {
        transientFace = 'wide'
        transientUntil = time + 0.65
        vel.y -= 28
        return { level: 1 }
      }

      if (pokeCount === 1) {
        transientFace = 'surprised'
        transientUntil = time + 0.8
        twirlTarget += 360
        vel.y -= 55
        vel.sq += 1.4
      } else if (pokeCount === 2) {
        transientFace = 'wink'
        transientUntil = time + 0.95
        vel.y -= 70
        vel.roll += 95
      } else {
        transientFace = state === 'error' ? 'dizzy' : 'happy'
        transientUntil = time + 1.25
        twirlTarget += 720
        vel.y -= 85
        spawnConfetti(10)
      }
      return { level: pokeCount }
    },
    wake() {
      lastActiveAt = time
      if (state === 'resting') requestFace('peek')
    },
    step(dtRaw = 1 / 60) {
      const dt = Math.max(0.001, Math.min(0.05, dtRaw))
      time += dt
      const tier = getEffectiveTier()

      // 30s idle -> resting auto-settle unless overridden by transient interaction
      const activeStateKey = (state === 'idle' && !hovering && (time - lastActiveAt) > 30)
        ? 'resting'
        : state
      const spec = STATES[activeStateKey] || STATES.idle

      const desiredFace = (time < transientUntil && transientFace)
        ? transientFace
        : (petEnergy > 0.45 && tier === 'expressive' ? 'content' : spec.face)
      requestFace(desiredFace)

      if (tier === 'off') {
        const p = spec.pose || {}
        cur.x = p.x || 0
        cur.y = p.y || 0
        cur.scale = p.scale || 1
        cur.sq = p.sq || 0
        cur.yaw = Math.max(-5, Math.min(5, p.yaw || 0))
        cur.pitch = p.pitch || 0
        cur.roll = p.roll || 0
        cur.gx = 0
        cur.gy = 0
        twirlCur = 0
        twirlTarget = 0
        twirlVel = 0
        blinkPhase = 0
        confetti.length = 0
        if (pendingSwap) {
          currentFaceName = pendingSwap
          targetFaceName = pendingSwap
          pendingSwap = null
        } else {
          currentFaceName = targetFaceName
        }
        faceMix = 1
        return this.snapshot(activeStateKey, tier)
      }

      // Passive wave offsets scaled cleanly per tier & size
      const isCompact = sizeTierOf(sizePx) === 'row'
      const waveScale = (tier === 'subtle' ? 0.55 : 1.0) * (isCompact ? 1.15 : 1.0)
      const w1 = Math.sin(time * spec.freq + phase)
      const w2 = Math.cos(time * spec.freq * 0.5 + phase * 1.7)
      const base = spec.pose || {}

      let targetX = base.x || 0
      let targetY = (base.y || 0) + w1 * spec.ampY * waveScale
      let targetScale = (base.scale || 1) + (tier === 'expressive' ? Math.sin(time * 2.1 + phase) * 0.014 : 0)
      let targetSq = (base.sq || 0) - w1 * 0.018 * waveScale + (petEnergy * 0.06)
      // Enforce +-5 deg passive yaw bound
      const rawYaw = (base.yaw || 0) + w2 * 2.5 * waveScale + (hovering ? pointerGx * 4.5 : 0)
      const targetYaw = Math.max(-5, Math.min(5, rawYaw))
      const targetPitch = (base.pitch || 0) + w2 * spec.nodPitch * waveScale + (hovering ? pointerGy * 6 : 0)
      let targetRoll = (base.roll || 0) + w2 * spec.rockRoll * waveScale + (hovering ? pointerGx * 4 : 0)

      if (spec.shudder && tier === 'expressive') {
        targetX += Math.sin(time * 24) * 1.4
        targetRoll += Math.cos(time * 22) * 3.0
      }

      const targetGx = hovering ? pointerGx * 0.92 : (base.gx || 0) + w2 * 0.14
      const targetGy = hovering ? pointerGy * 0.92 : (base.gy || 0) + w1 * 0.08

      const targets = {
        x: targetX, y: targetY, scale: targetScale, sq: targetSq,
        yaw: targetYaw, pitch: targetPitch, roll: targetRoll,
        gx: targetGx, gy: targetGy,
      }

      const kStiff = 110 * (spec.settle || 1)
      const kDamp = 16 * Math.sqrt(spec.settle || 1)
      for (const ch of CHANNELS) {
        const [nc, nv] = springStep(cur[ch], vel[ch], targets[ch], kStiff, kDamp, dt)
        cur[ch] = nc
        vel[ch] = nv
      }

      // Interactive twirl impulse (360 / 720 degrees)
      if (Math.abs(twirlTarget - twirlCur) > 0.2 || Math.abs(twirlVel) > 0.2) {
        const [nt, nv] = springStep(twirlCur, twirlVel, twirlTarget, 85, 13, dt)
        twirlCur = nt
        twirlVel = nv
      } else {
        twirlCur = twirlTarget
        twirlVel = 0
      }

      // Decay pet energy
      petEnergy = Math.max(0, petEnergy - dt * 0.85)

      // Smooth blend between capsule faces
      if (faceMix < 1) {
        faceMix = Math.min(1, faceMix + dt * 6.5)
        if (faceMix >= 1) currentFaceName = targetFaceName
      }

      // Blink timer & mid-blink stroke swap
      if (spec.blink && blinkPhase === 0 && time >= nextBlinkAt) {
        blinkPhase = 0.01
      }
      if (blinkPhase > 0) {
        blinkPhase += dt * 5.8
        if (blinkPhase >= 0.5 && pendingSwap) {
          currentFaceName = pendingSwap
          fromFaceName = pendingSwap
          targetFaceName = pendingSwap
          faceMix = 1
          pendingSwap = null
        }
        if (blinkPhase >= 1) {
          blinkPhase = 0
          const range = spec.blink || [2.8, 6.0]
          nextBlinkAt = time + range[0] + ((Math.sin(time * 13.7 + seed) * 0.5 + 0.5) * (range[1] - range[0]))
        }
      }

      // Advance confetti particles
      for (let i = confetti.length - 1; i >= 0; i -= 1) {
        const c = confetti[i]
        c.life += dt
        if (c.life >= c.maxLife) {
          confetti.splice(i, 1)
          continue
        }
        c.vy += 65 * dt
        c.x += c.vx * dt
        c.y += c.vy * dt
      }

      return this.snapshot(activeStateKey, tier)
    },
    snapshot(activeStateKey = state, tier = getEffectiveTier()) {
      const closed = blinkPhase > 0 ? Math.sin(Math.min(1, blinkPhase) * Math.PI) : 0
      const baseA = FACES[fromFaceName] || FACES.neutral
      const baseB = FACES[targetFaceName] || FACES.neutral
      const eyes = [
        mixEye(baseA[0], baseB[0], faceMix),
        mixEye(baseA[1], baseB[1], faceMix),
      ]
      return {
        state: activeStateKey,
        motionTier: tier,
        faceName: targetFaceName,
        pose: {
          x: cur.x,
          y: cur.y,
          scale: cur.scale,
          sq: cur.sq,
          yaw: cur.yaw + twirlCur,
          pitch: cur.pitch,
          roll: cur.roll,
        },
        gaze: [cur.gx, cur.gy],
        closed,
        eyes,
        confetti: confetti.map((c) => ({ ...c })),
      }
    },
  }
}
