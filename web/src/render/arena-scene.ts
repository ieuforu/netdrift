import * as THREE from 'three'
import type { GhostState, RenderCraft } from '../net/netcode'
import { ENTITY_FLAG_HIT_CONFIRM, ENTITY_FLAG_SHIELDED, type PulseState } from '../net/protocol'

const PALETTE = [
  0x00f0ff, // electric cyan (local primary)
  0xff9e00, // solar amber
  0xff2e93, // neon magenta
  0x00ff9d, // cyber emerald
  0x9d6cff, // ultraviolet
  0xff5858, // laser coral
]

const PILLARS: [number, number][] = [
  [-9.5, -9.5],
  [9.5, -9.5],
  [-9.5, 9.5],
  [9.5, 9.5],
]

const MAX_CRAFTS = 24
const MAX_PULSES = 64
const MAX_SPARKS = 220
const MAX_RINGS = 12

interface ShockRing {
  alive: boolean
  x: number
  z: number
  age: number
  maxAge: number
  color: THREE.Color
}

interface Spark {
  alive: boolean
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  life: number
  maxLife: number
  color: THREE.Color
}

function createCraftGeometry(): THREE.BufferGeometry {
  // Crisp swept-wing futuristic dart silhouette (100% procedural, zero GLB assets!)
  const shape = new THREE.Shape()
  shape.moveTo(0, 1.15) // sharp nose (+Z after rotation)
  shape.lineTo(0.82, -0.58)
  shape.lineTo(0.32, -0.4)
  shape.lineTo(0.24, -0.82)
  shape.lineTo(-0.24, -0.82)
  shape.lineTo(-0.32, -0.4)
  shape.lineTo(-0.82, -0.58)
  shape.closePath()

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.28,
    bevelEnabled: true,
    bevelThickness: 0.08,
    bevelSize: 0.06,
    bevelSegments: 2,
  })
  geo.rotateX(Math.PI / 2)
  geo.translate(0, 0.14, 0)
  geo.computeVertexNormals()
  return geo
}

function createFloorMaterial(arenaHalf: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uHalf: { value: arenaHalf },
    },
    vertexShader: /* glsl */ `
      varying vec2 vWorldXZ;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldXZ = wp.xz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uHalf;
      varying vec2 vWorldXZ;

      float gridLine(vec2 p, float stepSize, float width) {
        vec2 g = abs(fract(p / stepSize - 0.5) - 0.5) / fwidth(p / stepSize);
        float line = min(g.x, g.y);
        return 1.0 - min(line / width, 1.0);
      }

      void main() {
        float dist = length(vWorldXZ);
        float minor = gridLine(vWorldXZ, 2.0, 1.05);
        float major = gridLine(vWorldXZ, 8.0, 1.45);

        vec3 base = vec3(0.022, 0.032, 0.056);
        vec3 minorCol = vec3(0.05, 0.22, 0.34);
        vec3 majorCol = vec3(0.0, 0.72, 0.92);

        float radialFade = smoothstep(uHalf * 1.45, 2.0, dist);
        vec3 col = base;
        col += minorCol * minor * 0.42 * radialFade;
        col += majorCol * major * 0.55 * (0.35 + 0.65 * radialFade);

        // Subtle pulse rings radiating from arena center
        float ring = smoothstep(0.18, 0.0, abs(fract(dist * 0.055 - uTime * 0.14) - 0.5));
        col += vec3(0.0, 0.45, 0.65) * ring * 0.09 * radialFade;

        // Crisp glowing arena perimeter boundary
        vec2 edge = abs(vWorldXZ);
        float borderDist = max(edge.x, edge.y) - uHalf;
        float borderGlow = smoothstep(0.7, 0.0, abs(borderDist));
        col += vec3(0.0, 0.92, 1.0) * borderGlow * 0.7;

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  })
}

export class ArenaScene {
  readonly renderer: THREE.WebGLRenderer
  readonly scene: THREE.Scene
  readonly camera: THREE.PerspectiveCamera

  private readonly floorMat: THREE.ShaderMaterial
  private readonly craftMesh: THREE.InstancedMesh
  private readonly craftCoreMesh: THREE.InstancedMesh
  private readonly hpBgMesh: THREE.InstancedMesh
  private readonly hpFillMesh: THREE.InstancedMesh
  private readonly auraRingMesh: THREE.InstancedMesh
  private readonly pulseMesh: THREE.InstancedMesh
  private readonly sparkMesh: THREE.InstancedMesh
  private readonly ringMesh: THREE.InstancedMesh

  private readonly pixelTarget: THREE.WebGLRenderTarget
  private readonly postScene: THREE.Scene
  private readonly postCamera: THREE.OrthographicCamera
  private readonly postMat: THREE.ShaderMaterial
  private pixelFrameAcc = 0
  pixelMode = false

  private readonly ghostGroup: THREE.Group
  private readonly driftLine: THREE.Line
  private readonly driftPos: Float32Array
  private readonly reticle: THREE.Mesh
  private readonly reticleMat: THREE.MeshBasicMaterial

  private readonly sparks: Spark[] = []
  private readonly rings: ShockRing[] = []
  private readonly prevCraftPos = new Map<number, { x: number; z: number; colorHex: number }>()
  private readonly curCraftIds = new Set<number>()
  private sparkCursor = 0
  private ringCursor = 0
  private readonly dummy = new THREE.Object3D()
  private readonly tmpColor = new THREE.Color()
  private readonly hitColor = new THREE.Color(0xffffff)
  private readonly camTarget = new THREE.Vector3(0, 0, 0)
  private readonly camPos = new THREE.Vector3(0, 26, 20)

  private readonly mouseNdc = new THREE.Vector2(0, 0)
  private readonly rayOrigin = new THREE.Vector3()
  private readonly rayDir = new THREE.Vector3()
  readonly aimWorld = new THREE.Vector3(0, 0, 1)

  drawCalls = 0

  constructor(canvas: HTMLCanvasElement, arenaHalf: number, pillarRadius: number) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.setSize(window.innerWidth, window.innerHeight, false)
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.15

    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color(0x050810)
    this.scene.fog = new THREE.FogExp2(0x050810, 0.0115)

    this.camera = new THREE.PerspectiveCamera(46, window.innerWidth / window.innerHeight, 0.5, 160)
    this.camera.position.copy(this.camPos)
    this.camera.lookAt(0, 0, 0)

    // Minimal crisp 3-point neon lighting
    this.scene.add(new THREE.HemisphereLight(0x88d8ff, 0x0a1020, 0.9))
    const keyLight = new THREE.DirectionalLight(0xdaf6ff, 1.5)
    keyLight.position.set(16, 36, 18)
    this.scene.add(keyLight)
    const rimLight = new THREE.DirectionalLight(0xff4d9e, 0.7)
    rimLight.position.set(-20, 16, -22)
    this.scene.add(rimLight)

    // 1. Procedural neon grid floor (1 draw call)
    this.floorMat = createFloorMaterial(arenaHalf)
    const floorGeo = new THREE.PlaneGeometry(arenaHalf * 2.5, arenaHalf * 2.5)
    floorGeo.rotateX(-Math.PI / 2)
    this.scene.add(new THREE.Mesh(floorGeo, this.floorMat))

    // 2. Perimeter energy walls (1 InstancedMesh = 1 draw call)
    const wallGeo = new THREE.BoxGeometry(arenaHalf * 2, 1.35, 0.16)
    const wallMat = new THREE.MeshBasicMaterial({
      color: 0x00d9ff,
      transparent: true,
      opacity: 0.22,
    })
    const walls = new THREE.InstancedMesh(wallGeo, wallMat, 4)
    const wallSpecs: [number, number, number][] = [
      [0, -arenaHalf, 0],
      [0, arenaHalf, 0],
      [-arenaHalf, 0, Math.PI / 2],
      [arenaHalf, 0, Math.PI / 2],
    ]
    wallSpecs.forEach(([x, z, rot], i) => {
      this.dummy.position.set(x, 0.68, z)
      this.dummy.rotation.set(0, rot, 0)
      this.dummy.scale.set(1, 1, 1)
      this.dummy.updateMatrix()
      walls.setMatrixAt(i, this.dummy.matrix)
    })
    walls.instanceMatrix.needsUpdate = true
    this.scene.add(walls)

    // 3. 4 Octagonal Arena Pillars + Neon Halo Rings (2 draw calls total)
    const pillarGeo = new THREE.CylinderGeometry(pillarRadius, pillarRadius * 1.04, 2.8, 8)
    const pillarMat = new THREE.MeshStandardMaterial({
      color: 0x10182a,
      metalness: 0.7,
      roughness: 0.28,
      emissive: 0x071a2f,
      emissiveIntensity: 0.65,
    })
    const pillarMesh = new THREE.InstancedMesh(pillarGeo, pillarMat, PILLARS.length)

    const haloGeo = new THREE.TorusGeometry(pillarRadius * 1.02, 0.065, 8, 8)
    haloGeo.rotateX(Math.PI / 2)
    haloGeo.rotateY(Math.PI / 8)
    const haloMat = new THREE.MeshBasicMaterial({ color: 0x00e5ff })
    const haloMesh = new THREE.InstancedMesh(haloGeo, haloMat, PILLARS.length)

    PILLARS.forEach(([x, z], i) => {
      this.dummy.position.set(x, 1.4, z)
      this.dummy.rotation.set(0, Math.PI / 8, 0)
      this.dummy.scale.set(1, 1, 1)
      this.dummy.updateMatrix()
      pillarMesh.setMatrixAt(i, this.dummy.matrix)

      this.dummy.position.set(x, 2.82, z)
      this.dummy.rotation.set(0, 0, 0)
      this.dummy.updateMatrix()
      haloMesh.setMatrixAt(i, this.dummy.matrix)
    })
    pillarMesh.instanceMatrix.needsUpdate = true
    haloMesh.instanceMatrix.needsUpdate = true
    this.scene.add(pillarMesh, haloMesh)

    // 4. Instanced Hover-Crafts + Glowing Thruster Cores (2 draw calls for all players + bots!)
    const craftGeo = createCraftGeometry()
    const craftMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      metalness: 0.55,
      roughness: 0.22,
      emissive: 0x111a28,
      emissiveIntensity: 0.4,
    })
    this.craftMesh = new THREE.InstancedMesh(craftGeo, craftMat, MAX_CRAFTS)
    this.craftMesh.count = 0
    this.scene.add(this.craftMesh)

    const coreGeo = new THREE.SphereGeometry(0.28, 10, 8)
    const coreMat = new THREE.MeshBasicMaterial({ color: 0xffffff })
    this.craftCoreMesh = new THREE.InstancedMesh(coreGeo, coreMat, MAX_CRAFTS)
    this.craftCoreMesh.count = 0
    this.scene.add(this.craftCoreMesh)

    // 4b. Floating 3D HP Bars above every craft + Human/Shield Aura Rings (3 draw calls total)
    const hpBgGeo = new THREE.PlaneGeometry(1.7, 0.2)
    hpBgGeo.rotateX(-Math.PI / 4)
    const hpBgMat = new THREE.MeshBasicMaterial({
      color: 0x091322,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
    })
    this.hpBgMesh = new THREE.InstancedMesh(hpBgGeo, hpBgMat, MAX_CRAFTS)
    this.hpBgMesh.count = 0

    const hpFillGeo = new THREE.PlaneGeometry(1.58, 0.12)
    hpFillGeo.rotateX(-Math.PI / 4)
    const hpFillMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
    })
    this.hpFillMesh = new THREE.InstancedMesh(hpFillGeo, hpFillMat, MAX_CRAFTS)
    this.hpFillMesh.count = 0

    const auraGeo = new THREE.RingGeometry(1.18, 1.32, 28)
    auraGeo.rotateX(-Math.PI / 2)
    const auraMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.72,
    })
    this.auraRingMesh = new THREE.InstancedMesh(auraGeo, auraMat, MAX_CRAFTS * 2)
    this.auraRingMesh.count = 0
    this.scene.add(this.hpBgMesh, this.hpFillMesh, this.auraRingMesh)

    // 5. Server Truth Ghost Wireframe + Ground Ring + Drift Tether Line
    this.ghostGroup = new THREE.Group()
    const ghostWire = new THREE.Mesh(
      craftGeo,
      new THREE.MeshBasicMaterial({
        color: 0xffaa00,
        wireframe: true,
        transparent: true,
        opacity: 0.9,
      }),
    )
    const ghostRingGeo = new THREE.RingGeometry(0.95, 1.15, 24)
    ghostRingGeo.rotateX(-Math.PI / 2)
    const ghostRing = new THREE.Mesh(
      ghostRingGeo,
      new THREE.MeshBasicMaterial({
        color: 0xffaa00,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.72,
      }),
    )
    ghostRing.position.y = -0.34
    this.ghostGroup.add(ghostWire, ghostRing)
    this.ghostGroup.visible = false
    this.scene.add(this.ghostGroup)

    this.driftPos = new Float32Array(6)
    const driftGeo = new THREE.BufferGeometry()
    driftGeo.setAttribute('position', new THREE.BufferAttribute(this.driftPos, 3))
    this.driftLine = new THREE.Line(
      driftGeo,
      new THREE.LineBasicMaterial({ color: 0xff3b8d, transparent: true, opacity: 0.92 }),
    )
    this.driftLine.visible = false
    this.scene.add(this.driftLine)

    // 6. Instanced Plasma Bolts (1 draw call)
    const pulseGeo = new THREE.CapsuleGeometry(0.14, 0.85, 4, 8)
    pulseGeo.rotateX(Math.PI / 2)
    const pulseMat = new THREE.MeshBasicMaterial({ color: 0xffffff })
    this.pulseMesh = new THREE.InstancedMesh(pulseGeo, pulseMat, MAX_PULSES)
    this.pulseMesh.count = 0
    this.scene.add(this.pulseMesh)

    // 7. Zero-alloc Spark Particle Pool (1 draw call)
    const sparkGeo = new THREE.OctahedronGeometry(0.14, 0)
    const sparkMat = new THREE.MeshBasicMaterial({ color: 0xffffff })
    this.sparkMesh = new THREE.InstancedMesh(sparkGeo, sparkMat, MAX_SPARKS)
    this.sparkMesh.count = 0
    this.scene.add(this.sparkMesh)

    for (let i = 0; i < MAX_SPARKS; i++) {
      this.sparks.push({
        alive: false,
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        life: 0,
        maxLife: 0.3,
        color: new THREE.Color(0x00f0ff),
      })
    }

    // 8. Expanding Explosion Shockwave Rings (1 draw call)
    const shockGeo = new THREE.RingGeometry(0.75, 1.0, 28)
    shockGeo.rotateX(-Math.PI / 2)
    const shockMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.78,
    })
    this.ringMesh = new THREE.InstancedMesh(shockGeo, shockMat, MAX_RINGS)
    this.ringMesh.count = 0
    this.scene.add(this.ringMesh)
    for (let i = 0; i < MAX_RINGS; i++) {
      this.rings.push({
        alive: false,
        x: 0,
        z: 0,
        age: 0,
        maxAge: 0.45,
        color: new THREE.Color(0xff3b8d),
      })
    }

    // 9. Ground Aim Reticle (flashes bright pink/expanded on confirmed hits!)
    const retGeo = new THREE.RingGeometry(0.45, 0.58, 24)
    retGeo.rotateX(-Math.PI / 2)
    this.reticleMat = new THREE.MeshBasicMaterial({
      color: 0x00f0ff,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.78,
    })
    this.reticle = new THREE.Mesh(retGeo, this.reticleMat)
    this.reticle.position.y = 0.06
    this.scene.add(this.reticle)

    // 10. Pixel 2.5D Bayer Dither post-processing pipeline (240p chunky retro + 1px outline + 20fps cadence)
    const pixelW = 240
    const pixelH = Math.max(135, Math.round((pixelW * window.innerHeight) / Math.max(1, window.innerWidth)))
    this.pixelTarget = new THREE.WebGLRenderTarget(pixelW, pixelH, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
    })
    this.postScene = new THREE.Scene()
    this.postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
    this.postMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: this.pixelTarget.texture },
        uRes: { value: new THREE.Vector2(pixelW, pixelH) },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform vec2 uRes;
        varying vec2 vUv;

        float bayer4(vec2 p) {
          int x = int(mod(p.x, 4.0));
          int y = int(mod(p.y, 4.0));
          int i = y * 4 + x;
          if (i == 0) return 0.0 / 16.0;
          if (i == 1) return 8.0 / 16.0;
          if (i == 2) return 2.0 / 16.0;
          if (i == 3) return 10.0 / 16.0;
          if (i == 4) return 12.0 / 16.0;
          if (i == 5) return 4.0 / 16.0;
          if (i == 6) return 14.0 / 16.0;
          if (i == 7) return 6.0 / 16.0;
          if (i == 8) return 3.0 / 16.0;
          if (i == 9) return 11.0 / 16.0;
          if (i == 10) return 1.0 / 16.0;
          if (i == 11) return 9.0 / 16.0;
          if (i == 12) return 15.0 / 16.0;
          if (i == 13) return 7.0 / 16.0;
          if (i == 14) return 13.0 / 16.0;
          return 5.0 / 16.0;
        }

        float lumaOf(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

        void main() {
          vec2 pix = floor(vUv * uRes);
          vec2 uvSnap = (pix + 0.5) / uRes;
          vec2 px = 1.0 / uRes;
          vec3 col = texture2D(tDiffuse, uvSnap).rgb;

          // Lift pitch-black into retro dusk-indigo & warm up midtones so Bayer dither pops clearly
          float l = lumaOf(col);
          col = mix(vec3(0.08, 0.07, 0.17), col * 1.18 + vec3(0.04, 0.02, 0.06), smoothstep(0.02, 0.32, l));

          // Crisp 1px pixel-art dark outline on bright silhouettes
          float lN = lumaOf(texture2D(tDiffuse, uvSnap + vec2(0.0, px.y)).rgb);
          float lS = lumaOf(texture2D(tDiffuse, uvSnap - vec2(0.0, px.y)).rgb);
          float lE = lumaOf(texture2D(tDiffuse, uvSnap + vec2(px.x, 0.0)).rgb);
          float lW = lumaOf(texture2D(tDiffuse, uvSnap - vec2(px.x, 0.0)).rgb);
          float edge = max(max(lN, lS), max(lE, lW)) - l;
          if (edge > 0.28) {
            col *= 0.25;
          }

          // Strong 4x4 Bayer ordered dithering + crisp 5-tier pixel palette
          float d = (bayer4(pix) - 0.5) * 1.15;
          float steps = 5.0;
          col = clamp(floor(col * steps + d + 0.5) / steps, 0.0, 1.0);

          gl_FragColor = vec4(col, 1.0);
        }
      `,
    })
    this.postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.postMat))
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / Math.max(1, height)
    this.camera.updateProjectionMatrix()
    this.renderer.setSize(width, height, false)
    const pixelW = 240
    const pixelH = Math.max(135, Math.round((pixelW * height) / Math.max(1, width)))
    this.pixelTarget.setSize(pixelW, pixelH)
    this.postMat.uniforms.uRes.value.set(pixelW, pixelH)
  }

  setPointer(clientX: number, clientY: number): void {
    this.mouseNdc.x = (clientX / Math.max(1, window.innerWidth)) * 2 - 1
    this.mouseNdc.y = -(clientY / Math.max(1, window.innerHeight)) * 2 + 1
  }

  computeAimYaw(originX: number, originZ: number): number {
    this.rayOrigin.setFromMatrixPosition(this.camera.matrixWorld)
    this.rayDir.set(this.mouseNdc.x, this.mouseNdc.y, 0.5).unproject(this.camera).sub(this.rayOrigin)
    if (Math.abs(this.rayDir.y) > 1e-4) {
      const t = -this.rayOrigin.y / this.rayDir.y
      if (t > 0) {
        this.aimWorld.set(this.rayOrigin.x + this.rayDir.x * t, 0.06, this.rayOrigin.z + this.rayDir.z * t)
      }
    }
    this.reticle.position.set(this.aimWorld.x, 0.06, this.aimWorld.z)
    return Math.atan2(this.aimWorld.x - originX, this.aimWorld.z - originZ)
  }

  private emitSpark(
    x: number,
    z: number,
    vx: number,
    vz: number,
    colorHex: number,
    maxLife = 0.28,
  ): void {
    const s = this.sparks[this.sparkCursor]
    this.sparkCursor = (this.sparkCursor + 1) % MAX_SPARKS
    s.alive = true
    s.x = x
    s.y = 0.42
    s.z = z
    s.vx = vx
    s.vy = 0.4 + Math.random() * 1.4
    s.vz = vz
    s.life = maxLife
    s.maxLife = maxLife
    s.color.setHex(colorHex)
  }

  private emitExplosion(x: number, z: number, colorHex: number): void {
    const r = this.rings[this.ringCursor]
    this.ringCursor = (this.ringCursor + 1) % MAX_RINGS
    r.alive = true
    r.x = x
    r.z = z
    r.age = 0
    r.maxAge = 0.46
    r.color.setHex(colorHex)

    for (let k = 0; k < 22; k++) {
      const ang = (k / 22) * Math.PI * 2 + Math.random() * 0.2
      const spd = 6 + Math.random() * 10
      this.emitSpark(x, z, Math.cos(ang) * spd, Math.sin(ang) * spd, k % 3 === 0 ? 0xffffff : colorHex, 0.48)
    }
  }

  render(dt: number, elapsedSec: number, crafts: RenderCraft[], pulses: PulseState[], ghost: GhostState): void {
    this.floorMat.uniforms.uTime.value = elapsedSec

    let localCraft: RenderCraft | null = null
    const craftCount = Math.min(crafts.length, MAX_CRAFTS)
    let auraCount = 0
    this.curCraftIds.clear()

    for (let i = 0; i < craftCount; i++) {
      const c = crafts[i]
      if (c.isLocal) localCraft = c

      const colorHex = c.isLocal ? PALETTE[0] : PALETTE[(c.colorIdx % (PALETTE.length - 1)) + 1]
      this.curCraftIds.add(c.id)
      this.prevCraftPos.set(c.id, { x: c.x, z: c.z, colorHex })
      const hitFlash = (c.flags & 4) !== 0
      const boosting = (c.flags & 2) !== 0
      const shielded = (c.flags & ENTITY_FLAG_SHIELDED) !== 0

      // Dynamic banking roll based on perpendicular drift velocity
      const rightX = Math.cos(c.yaw)
      const rightZ = -Math.sin(c.yaw)
      const lateralSpeed = c.vx * rightX + c.vz * rightZ
      const bankRoll = Math.max(-0.42, Math.min(0.42, -lateralSpeed * 0.032))
      const hoverY = 0.45 + Math.sin(elapsedSec * 4.5 + c.id) * 0.06

      this.dummy.position.set(c.x, hoverY, c.z)
      this.dummy.rotation.set(0, c.yaw, bankRoll)
      const s = boosting ? 1.09 : 1.0
      this.dummy.scale.set(s, s, s)
      this.dummy.updateMatrix()
      this.craftMesh.setMatrixAt(i, this.dummy.matrix)
      this.craftMesh.setColorAt(i, hitFlash ? this.hitColor : this.tmpColor.setHex(colorHex))

      // Floating HP bar above every ship
      const maxHp = c.isBot ? 3 : 5
      const hpRatio = Math.max(0.02, Math.min(1, c.hp / maxHp))
      this.dummy.position.set(c.x, 1.48, c.z - 0.72)
      this.dummy.rotation.set(0, 0, 0)
      this.dummy.scale.set(1, 1, 1)
      this.dummy.updateMatrix()
      this.hpBgMesh.setMatrixAt(i, this.dummy.matrix)

      const fillWidthOffset = (1 - hpRatio) * -0.79
      this.dummy.position.set(c.x + fillWidthOffset, 1.5, c.z - 0.71)
      this.dummy.scale.set(hpRatio, 1, 1)
      this.dummy.updateMatrix()
      this.hpFillMesh.setMatrixAt(i, this.dummy.matrix)
      const hpHex = hpRatio > 0.55 ? (c.isBot ? 0x00ff9d : 0x00f0ff) : hpRatio > 0.28 ? 0xffaa00 : 0xff3b8d
      this.hpFillMesh.setColorAt(i, this.tmpColor.setHex(hpHex))

      // Distinct ground aura ring for human players + pulsing shield ring during spawn protection
      if (!c.isBot && auraCount < MAX_CRAFTS * 2) {
        this.dummy.position.set(c.x, 0.07, c.z)
        this.dummy.rotation.set(0, 0, 0)
        this.dummy.scale.set(0.92, 1, 0.92)
        this.dummy.updateMatrix()
        this.auraRingMesh.setMatrixAt(auraCount, this.dummy.matrix)
        this.auraRingMesh.setColorAt(auraCount, this.tmpColor.setHex(c.isLocal ? 0x00f0ff : 0xff2e93))
        auraCount++
      }
      if (shielded && auraCount < MAX_CRAFTS * 2) {
        const pulse = 1.15 + Math.sin(elapsedSec * 16) * 0.1
        this.dummy.position.set(c.x, 0.35, c.z)
        this.dummy.rotation.set(0, 0, 0)
        this.dummy.scale.set(pulse, 1, pulse)
        this.dummy.updateMatrix()
        this.auraRingMesh.setMatrixAt(auraCount, this.dummy.matrix)
        this.auraRingMesh.setColorAt(auraCount, this.hitColor)
        auraCount++
      }

      // Glowing thruster core behind craft
      const backX = c.x - Math.sin(c.yaw) * 0.78
      const backZ = c.z - Math.cos(c.yaw) * 0.78
      this.dummy.position.set(backX, hoverY, backZ)
      this.dummy.rotation.set(0, c.yaw, 0)
      const coreScale = boosting ? 1.55 : 0.78
      this.dummy.scale.set(coreScale, coreScale * 0.7, coreScale * 1.4)
      this.dummy.updateMatrix()
      this.craftCoreMesh.setMatrixAt(i, this.dummy.matrix)
      this.craftCoreMesh.setColorAt(
        i,
        this.tmpColor.setHex(boosting ? 0xffffff : colorHex),
      )

      // Emit thruster & hit sparks
      const speed = Math.hypot(c.vx, c.vz)
      if (boosting || (speed > 6 && Math.random() < 0.45)) {
        const spread = boosting ? 3.5 : 1.2
        this.emitSpark(
          backX,
          backZ,
          -Math.sin(c.yaw) * (boosting ? 9 : 4) + (Math.random() - 0.5) * spread,
          -Math.cos(c.yaw) * (boosting ? 9 : 4) + (Math.random() - 0.5) * spread,
          boosting ? 0xffffff : colorHex,
          boosting ? 0.34 : 0.2,
        )
      }
      if (hitFlash && Math.random() < 0.6) {
        const ang = Math.random() * Math.PI * 2
        this.emitSpark(c.x, c.z, Math.cos(ang) * 8, Math.sin(ang) * 8, 0xff3b8d, 0.35)
      }
    }

    this.craftMesh.count = craftCount
    this.craftCoreMesh.count = craftCount
    this.hpBgMesh.count = craftCount
    this.hpFillMesh.count = craftCount
    this.auraRingMesh.count = auraCount
    this.craftMesh.instanceMatrix.needsUpdate = true
    this.craftCoreMesh.instanceMatrix.needsUpdate = true
    this.hpBgMesh.instanceMatrix.needsUpdate = true
    this.hpFillMesh.instanceMatrix.needsUpdate = true
    this.auraRingMesh.instanceMatrix.needsUpdate = true
    if (this.craftMesh.instanceColor) this.craftMesh.instanceColor.needsUpdate = true
    if (this.craftCoreMesh.instanceColor) this.craftCoreMesh.instanceColor.needsUpdate = true
    if (this.hpFillMesh.instanceColor) this.hpFillMesh.instanceColor.needsUpdate = true
    if (this.auraRingMesh.instanceColor) this.auraRingMesh.instanceColor.needsUpdate = true

    // Reticle hitmarker flash when local player lands a hit
    const hitConfirm = Boolean(localCraft && (localCraft.flags & ENTITY_FLAG_HIT_CONFIRM) !== 0)
    this.reticleMat.color.setHex(hitConfirm ? 0xff3b8d : 0x00f0ff)
    const retScale = hitConfirm ? 1.45 : 1.0
    this.reticle.scale.set(retScale, 1, retScale)

    // Detect destroyed crafts and emit expanding neon shockwave + radial sparks
    for (const [id, prev] of this.prevCraftPos) {
      if (!this.curCraftIds.has(id)) {
        this.emitExplosion(prev.x, prev.z, prev.colorHex)
        this.prevCraftPos.delete(id)
      }
    }

    let activeRings = 0
    for (let i = 0; i < MAX_RINGS; i++) {
      const r = this.rings[i]
      if (!r.alive) continue
      r.age += dt
      if (r.age >= r.maxAge) {
        r.alive = false
        continue
      }
      const p = r.age / r.maxAge
      const easeOut = 1 - (1 - p) * (1 - p)
      const scale = 0.8 + easeOut * 4.4
      this.dummy.position.set(r.x, 0.12, r.z)
      this.dummy.rotation.set(0, 0, 0)
      this.dummy.scale.set(scale, 1, scale)
      this.dummy.updateMatrix()
      this.ringMesh.setMatrixAt(activeRings, this.dummy.matrix)
      this.ringMesh.setColorAt(activeRings, this.tmpColor.copy(r.color).multiplyScalar(1 - p))
      activeRings++
    }
    this.ringMesh.count = activeRings
    this.ringMesh.instanceMatrix.needsUpdate = true
    if (this.ringMesh.instanceColor) this.ringMesh.instanceColor.needsUpdate = true

    // Update Server Truth Ghost + Drift Vector Line
    if (ghost.active && localCraft) {
      this.ghostGroup.visible = true
      this.ghostGroup.position.set(ghost.x, 0.45, ghost.z)
      this.ghostGroup.rotation.set(0, ghost.yaw, 0)

      if (ghost.driftMeters > 0.14) {
        this.driftLine.visible = true
        this.driftPos[0] = localCraft.x
        this.driftPos[1] = 0.55
        this.driftPos[2] = localCraft.z
        this.driftPos[3] = ghost.x
        this.driftPos[4] = 0.55
        this.driftPos[5] = ghost.z
        ;(this.driftLine.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true
      } else {
        this.driftLine.visible = false
      }
    } else {
      this.ghostGroup.visible = false
      this.driftLine.visible = false
    }

    // Update Plasma Bolts
    const pulseCount = Math.min(pulses.length, MAX_PULSES)
    for (let i = 0; i < pulseCount; i++) {
      const p = pulses[i]
      this.dummy.position.set(p.x, 0.48, p.z)
      this.dummy.rotation.set(0, p.yaw, 0)
      this.dummy.scale.set(1, 1, 1)
      this.dummy.updateMatrix()
      this.pulseMesh.setMatrixAt(i, this.dummy.matrix)
      const isLocalBolt = localCraft && p.ownerId === localCraft.id
      this.pulseMesh.setColorAt(i, this.tmpColor.setHex(isLocalBolt ? 0x00f8ff : 0xff5a9d))
    }
    this.pulseMesh.count = pulseCount
    this.pulseMesh.instanceMatrix.needsUpdate = true
    if (this.pulseMesh.instanceColor) this.pulseMesh.instanceColor.needsUpdate = true

    // Update Spark Particles
    let activeSparks = 0
    for (let i = 0; i < MAX_SPARKS; i++) {
      const s = this.sparks[i]
      if (!s.alive) continue
      s.life -= dt
      if (s.life <= 0) {
        s.alive = false
        continue
      }
      s.x += s.vx * dt
      s.y = Math.max(0.05, s.y + s.vy * dt)
      s.z += s.vz * dt
      s.vy -= 5.5 * dt

      const ratio = s.life / s.maxLife
      this.dummy.position.set(s.x, s.y, s.z)
      this.dummy.rotation.set(s.life * 8, s.life * 6, 0)
      this.dummy.scale.setScalar(ratio * 1.1)
      this.dummy.updateMatrix()
      this.sparkMesh.setMatrixAt(activeSparks, this.dummy.matrix)
      this.sparkMesh.setColorAt(activeSparks, s.color)
      activeSparks++
    }
    this.sparkMesh.count = activeSparks
    this.sparkMesh.instanceMatrix.needsUpdate = true
    if (this.sparkMesh.instanceColor) this.sparkMesh.instanceColor.needsUpdate = true

    // Smooth camera follow with subtle cursor look-ahead
    const tx = localCraft ? localCraft.x * 0.65 + (this.aimWorld.x - localCraft.x) * 0.08 : 0
    const tz = localCraft ? localCraft.z * 0.65 + (this.aimWorld.z - localCraft.z) * 0.08 : 0
    const follow = 1 - Math.exp(-6.5 * dt)
    this.camTarget.x += (tx - this.camTarget.x) * follow
    this.camTarget.z += (tz - this.camTarget.z) * follow
    this.camera.position.set(this.camTarget.x, 25.5, this.camTarget.z + 18.5)
    this.camera.lookAt(this.camTarget.x, 0, this.camTarget.z - 1.2)

    if (this.pixelMode) {
      // Authentic stepped 20fps pixel-art animation cadence (matching pixel-vfx-codex 2.5D!)
      this.pixelFrameAcc += dt
      if (this.pixelFrameAcc >= 1 / 24) {
        this.pixelFrameAcc = 0
        this.renderer.setRenderTarget(this.pixelTarget)
        this.renderer.render(this.scene, this.camera)
        const sceneCalls = this.renderer.info.render.calls
        this.renderer.setRenderTarget(null)
        this.renderer.render(this.postScene, this.postCamera)
        this.drawCalls = sceneCalls + this.renderer.info.render.calls
      }
    } else {
      this.pixelFrameAcc = 1
      this.renderer.setRenderTarget(null)
      this.renderer.render(this.scene, this.camera)
      this.drawCalls = this.renderer.info.render.calls
    }
  }
}
