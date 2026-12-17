// 덩크 둠즈데이 — 둠 같은 1인칭 슈팅. 격자 맵 한 장 · 무기 셋 · 수비 셋 + 보스. 3D 는 three.js(CDN, 다른 게임과 같은 주소), 적은 늘 나를 보는 그림(Sprite) — 선수 얼굴 + 캔버스로 그린 몸
import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js'
import { mountTop } from './app.js?v=978d9ad2'
import { startAuth } from './board.js?v=70edfcdd'
import { cutHead, skinOf } from './vipers.js?v=213863d9'
import { BALL, ballMat, tex } from './court3d.js?v=5e18d108'

mountTop('/doomsday/')
startAuth('', () => {})

// # 벽 · D 문 · K 잠긴 문 · P 시작 · r 수비수 s 슈터 c 센터 B 보스 · h 음료 a 공 3 3연발 패스 k 열쇠
const MAP = `
########################
#P...#......#..........#
#....#.r....#..s....a..#
#.a..D......D..........#
#....#....h.#...##...r.#
###D##..s...#...##.....#
#....#......#.......c..#
#.r..####D###..r.......#
#....#......#..........#
#..3.#.r..r.####D#######
#....D......#..........#
######..a...#.c..s...k.#
#.h..D......#..........#
#.c..#......#..r....r..#
#..h.#..s...#.a........#
##########K#############
#a....................h#
#......................#
#..s................s..#
#..........B...........#
#......................#
#......................#
#h....................a#
########################`.trim().split('\n')
const N = MAP.length, C = 3, H = 3.8, COURT = 15          // 칸 수 · 한 칸(m) · 벽 높이 · 이 줄부터 코트(보스 방)
const KIND = {
  r: { hp: 50, speed: 4.6, dmg: 9, reach: 1.9, h: 2.2, color: '#d6323a', faces: ['dennis-rodman', 'draymond-green', 'dillon-brooks', 'metta-world-peace'] },
  s: { hp: 50, speed: 2.8, dmg: 10, shots: 1, h: 2.2, color: '#1f9d6b', faces: ['ray-allen', 'james-harden', 'tyler-herro'] },
  c: { hp: 140, speed: 2.6, dmg: 18, reach: 2.2, h: 2.8, color: '#8b4fd0', faces: ['ben-wallace', 'alonzo-mourning', 'myles-turner'] },
  B: { hp: 900, speed: 3, dmg: 14, reach: 2.8, shots: 5, h: 3.6, color: '#e0a52a', faces: ['shaquille-o-neal'] },
}
const GUNS = [
  { name: '덩크', cost: 0, cd: 0.6 },
  { name: '농구공', cost: 1, cd: 0.34, balls: 1 },
  { name: '3연발 패스', cost: 3, cd: 0.75, balls: 3 },
]
const LEVELS = { easy: ['루키', 0.5], normal: ['올스타', 1], hard: ['MVP', 1.6] }   // 이름 · 받는 피해 배수
const HERO = 'allen-iverson'

const $ = id => document.getElementById(id)
const store = { get() { try { return JSON.parse(localStorage.getItem('doomsday.v1')) || {} } catch { return {} } }, set(v) { try { localStorage.setItem('doomsday.v1', JSON.stringify(v)) } catch {} } }
const cv = $('dd'), ui = $('dd-ui'), screenEl = cv.parentElement, rnd = Math.random
const fmt = s => `${s / 60 | 0}:${String(s % 60 | 0).padStart(2, '0')}`

// ---------------------------------------------------------------- 소리 — 파일 없이 짧은 음
let ac, muted = !!store.get().mute
function beep(f0, f1, dur, type = 'square', vol = 0.05) {
  if (muted || !ac) return
  const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime
  o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur)
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
  o.connect(g).connect(ac.destination); o.start(); o.stop(t + dur)
}

// ---------------------------------------------------------------- 장면
let renderer
try { renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: false }) } catch {}
const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(70, 1, 0.05, 90)
scene.background = new THREE.Color(0x0a0710); scene.fog = new THREE.Fog(0x0a0710, 8, 46)
scene.add(new THREE.HemisphereLight(0xfff2e0, 0x6a5a70, 2.2), cam)
const sun = new THREE.DirectionalLight(0xffd9b0, 1.3); sun.position.set(0.5, 1, 0.25); scene.add(sun)   // 벽의 방향마다 밝기가 달라 보이게
const lam = map => new THREE.MeshLambertMaterial({ map })
const pixel = (w, h, draw) => { const t = tex(w, h, draw); t.magFilter = THREE.NearestFilter; return t }

const WALLS = {
  brick: pixel(64, 64, (c, w, h) => {
    c.fillStyle = '#2d1a18'; c.fillRect(0, 0, w, h)
    for (let y = 0; y < 8; y++) for (let x = -1; x < 4; x++) { c.fillStyle = `hsl(${8 + rnd() * 8} 42% ${27 + rnd() * 9}%)`; c.fillRect(x * 16 + (y % 2) * 8 + 1, y * 8 + 1, 14, 6) }
  }),
  locker: pixel(64, 64, (c, w, h) => {
    c.fillStyle = '#17324f'; c.fillRect(0, 0, w, h)
    for (let x = 0; x < 4; x++) {
      c.fillStyle = '#2c5f92'; c.fillRect(x * 16 + 1, 4, 14, 56)
      c.fillStyle = '#17324f'; for (let y = 10; y < 20; y += 3) c.fillRect(x * 16 + 4, y, 8, 1)
      c.fillStyle = '#e0b040'; c.fillRect(x * 16 + 11, 34, 2, 5)
    }
  }),
  board: pixel(128, 128, (c, w, h) => {
    c.fillStyle = '#191423'; c.fillRect(0, 0, w, h)
    for (let i = 0; i < 90; i++) { c.fillStyle = `hsl(${rnd() * 360} 35% 38%)`; c.beginPath(); c.arc(rnd() * w, 10 + rnd() * 62, 5, 0, 7); c.fill() }   // 관중
    c.fillStyle = '#d6323a'; c.fillRect(0, 84, w, 40); c.fillStyle = '#fff'; c.font = 'italic 900 27px system-ui, sans-serif'; c.textAlign = 'center'; c.fillText('VIPERS', w / 2, 114)
  }),
}
const doorTex = (color, mark) => pixel(64, 64, (c, w, h) => {
  c.fillStyle = color; c.fillRect(0, 0, w, h); c.fillStyle = '#0006'; c.fillRect(30, 0, 4, h); c.strokeStyle = '#0008'; c.lineWidth = 4; c.strokeRect(2, 2, w - 4, h - 4)
  c.fillStyle = '#fff'; c.font = '900 22px system-ui, sans-serif'; c.textAlign = 'center'; c.fillText(mark, w / 2, 38)
})
const DOOR = { D: doorTex('#7a6a58', '◀▶'), K: doorTex('#b8892a', '🔒') }

const at = (x, z) => MAP[z / C | 0]?.[x / C | 0] ?? '#'
let doors = new Map()                                      // '칸x,칸z' → { mesh, open 0~1, lock }
const cellKey = (x, z) => `${x / C | 0},${z / C | 0}`
const solid = (x, z) => { const t = at(x, z); return t === '#' || ((t === 'D' || t === 'K') && doors.get(cellKey(x, z)).open < 0.6) }
const blocked = (x, z, r) => solid(x - r, z - r) || solid(x + r, z - r) || solid(x - r, z + r) || solid(x + r, z + r)
function walk(o, dx, dz, r) {                              // 축마다 따로 — 벽을 타고 미끄러진다
  if (!blocked(o.x + dx, o.z, r)) o.x += dx
  if (!blocked(o.x, o.z + dz, r)) o.z += dz
}
function sees(a, b) {
  const d = Math.hypot(b.x - a.x, b.z - a.z), n = Math.ceil(d / 0.4)
  for (let i = 1; i < n; i++) if (solid(a.x + (b.x - a.x) * i / n, a.z + (b.z - a.z) * i / n)) return false
  return true
}

function build() {
  const box = new THREE.BoxGeometry(C, H, C), list = { brick: [], locker: [], board: [] }, m4 = new THREE.Matrix4()
  MAP.forEach((row, z) => [...row].forEach((t, x) => { if (t === '#') list[z >= COURT ? 'board' : x < 6 ? 'locker' : 'brick'].push([x, z]) }))
  for (const k in list) {
    const im = new THREE.InstancedMesh(box, lam(WALLS[k]), list[k].length)
    list[k].forEach(([x, z], i) => im.setMatrixAt(i, m4.makeTranslation((x + 0.5) * C, H / 2, (z + 0.5) * C)))
    scene.add(im)
  }
  const S = N * C, y0 = (COURT + 1) / N
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(S, S), lam(tex(1536, 1536, (c, w) => {
    const u = w / N
    for (let z = 0; z < N; z++) for (let x = 0; x < N; x++) { c.fillStyle = (x + z) % 2 ? '#4a4450' : '#403a47'; c.fillRect(x * u, z * u, u, u) }
    for (let x = 0; x < N * 4; x++) { c.fillStyle = `hsl(30 48% ${40 + rnd() * 8}%)`; c.fillRect(x * u / 4, y0 * w, u / 4 + 1, w) }
    const t = y0 * w, hh = u * 7, mid = t + hh / 2
    c.strokeStyle = '#fff'; c.lineWidth = 5; c.fillStyle = '#c2452f'
    for (const x of [u, w - u * 5]) { c.fillRect(x, mid - u * 1.3, u * 4, u * 2.6); c.strokeRect(x, mid - u * 1.3, u * 4, u * 2.6) }
    c.strokeRect(u + 3, t + 3, w - u * 2 - 6, hh - 6)
    c.beginPath(); c.moveTo(w / 2, t); c.lineTo(w / 2, t + hh); c.stroke(); c.beginPath(); c.arc(w / 2, mid, u * 1.2, 0, 7); c.stroke()
  })))
  floor.rotation.x = -Math.PI / 2; floor.position.set(S / 2, 0, S / 2)
  const roof = new THREE.Mesh(new THREE.PlaneGeometry(S, S), new THREE.MeshBasicMaterial({ color: 0x1b1622 }))
  roof.rotation.x = Math.PI / 2; roof.position.set(S / 2, H, S / 2)
  scene.add(floor, roof)
  for (const [x, s] of [[C, 1], [S - C, -1]]) {            // 코트 양 끝 골대
    const bb = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.1, 1.8), new THREE.MeshLambertMaterial({ color: 0xf4f4f4 })), rim = new THREE.Mesh(new THREE.TorusGeometry(0.35, 0.04, 8, 20), new THREE.MeshBasicMaterial({ color: 0xff6a1a }))
    bb.position.set(x + s * 0.6, 2.95, (COURT + 4.5) * C); rim.position.set(x + s * 1.05, 2.6, (COURT + 4.5) * C); rim.rotation.x = Math.PI / 2
    scene.add(bb, rim)
  }
}

// ---------------------------------------------------------------- 그림 — 적 · 아이템
const loadImg = id => new Promise(ok => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ok(null); i.src = `/assets/players/${id}.png` })
/** 적 한 명의 그림 셋 — 걷기 둘 · 공격. 발밑이 그림 아래 끝 */
function paint(img, color) {
  const head = img && cutHead(img, true), skin = img ? skinOf(img)[0] : '#b9825a'
  return [0, 1, 2].map(f => tex(128, 192, c => {
    const line = (w, col, ...p) => { c.lineWidth = w; c.strokeStyle = col; c.beginPath(); c.moveTo(p[0], p[1]); for (let i = 2; i < p.length; i += 2) c.lineTo(p[i], p[i + 1]); c.stroke() }
    c.lineCap = c.lineJoin = 'round'
    const k = f === 1 ? -1 : 1, spread = f === 2 ? 0 : 7 * k
    for (const s of [-1, 1]) {
      const fy = 184 - (f === 2 ? 0 : s === k ? 10 : 0)
      line(15, skin, 64 + s * 13, 136, 64 + s * 17, fy - 4); line(13, '#f4f4f4', 64 + s * 17, fy - 12, 64 + s * 17, fy); line(13, '#18181c', 64 + s * 17, fy, 64 + s * 22, fy + 1)
      if (f === 2) line(13, skin, 64 + s * 24, 86, 64 + s * 46, 70, 64 + s * 42, 36)                       // 두 팔 번쩍
      else line(13, skin, 64 + s * 24, 86, 64 + s * 42, 104 + s * spread, 64 + s * 34, 124 + s * spread)
    }
    c.fillStyle = color; c.beginPath(); c.roundRect(38, 74, 52, 56, 12); c.fill(); c.fillRect(40, 122, 48, 30)
    c.fillStyle = '#0005'; c.fillRect(62, 140, 4, 12); c.fillRect(40, 124, 48, 4)
    c.fillStyle = '#fff'; c.font = '900 26px system-ui, sans-serif'; c.textAlign = 'center'; c.fillText(color === KIND.B.color ? '34' : '7', 64, 112)
    if (head) c.drawImage(head, 26, 2, 76, 81); else { c.fillStyle = skin; c.beginPath(); c.arc(64, 44, 28, 0, 7); c.fill() }
  }))
}
const emo = (ch, glow) => tex(96, 96, c => { const g = c.createRadialGradient(48, 48, 8, 48, 48, 47); g.addColorStop(0, glow); g.addColorStop(1, '#0000'); c.fillStyle = g; c.fillRect(0, 0, 96, 96); c.font = '54px system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(ch, 48, 52) })
const ITEM = { h: ['🥤', '#4cff88aa', '음료 +25'], a: ['🏀', '#ffa040aa', '농구공 +20'], 3: ['🎁', '#ff50e0aa', '3연발 패스를 얻었어요!'], k: ['🔑', '#ffe040cc', '코트 열쇠! 노란 문으로'] }
for (const k in ITEM) ITEM[k].tex = emo(ITEM[k][0], ITEM[k][1])
const spr = (map, w, h, x, z, y = 0) => { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map, alphaTest: 0.25 })); s.center.set(0.5, 0); s.scale.set(w, h, 1); s.position.set(x, y, z); return s }

// 손에 든 공 — 카메라에 붙는다
const hand = new THREE.Group(), held = [0, 1, 2].map(() => new THREE.Mesh(BALL, ballMat)), palms = [-1, 1].map(() => new THREE.Mesh(new THREE.SphereGeometry(0.075, 12, 10).scale(0.8, 1, 1.2), new THREE.MeshLambertMaterial({ color: '#8a5a3a' })))
hand.add(...held, ...palms); cam.add(hand)

// ---------------------------------------------------------------- 한 판
const foeBall = new THREE.MeshBasicMaterial({ color: 0xff4d4d })
let G = null, mode = 'menu', level = 'normal', art = null, flow = null, world = new THREE.Group(), msgT = 0
scene.add(world)

function drop(k, x, z) { const s = spr(ITEM[k].tex, 0.95, 0.95, x, z, 0.15); world.add(s); G.items.push({ k, x, z, s }) }
function spawn(k, x, z) {
  const K = KIND[k], set = art[k][rnd() * art[k].length | 0], s = spr(set[0], K.h * 128 / 192, K.h, x, z)
  world.add(s); G.foes.push({ k, K, set, s, x, z, hp: K.hp, on: false, cd: 0.6 + rnd(), wind: 0, hurt: 0, t: rnd() * 9, r: k === 'B' ? 0.9 : 0.5, gift: K.hp * 0.8 })
}
function start(lv) {
  level = lv
  world.traverse(o => o.isSprite && o.material.dispose()); world.clear(); doors = new Map()
  G = { x: 0, z: 0, yaw: Math.PI * 1.5, hp: 100, ammo: 40, gun: 1, has3: false, key: false, cd: 0, kick: 0, bob: 0, hurt: 0, t: 0, kills: 0, foes: [], balls: [], items: [], flowT: 0, won: 0 }
  MAP.forEach((row, z) => [...row].forEach((t, x) => {
    const px = (x + 0.5) * C, pz = (z + 0.5) * C
    if (t === 'P') { G.x = px; G.z = pz }
    else if (KIND[t]) spawn(t, px, pz)
    else if (ITEM[t]) drop(t, px, pz)
    else if (DOOR[t]) {
      const side = MAP[z][x - 1] === '#' && MAP[z][x + 1] === '#'          // 좌우가 벽이면 앞뒤로 지나는 문
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(side ? C : 0.5, H, side ? 0.5 : C), lam(DOOR[t])); mesh.position.set(px, H / 2, pz)
      world.add(mesh); doors.set(`${x},${z}`, { mesh, x: px, z: pz, open: 0, going: false, lock: t === 'K' })
    }
  }))
  G.total = G.foes.length
  play(); say('수비를 뚫고 열쇠를 찾아 코트로!')
}
const say = s => { $('dd-msg').textContent = s; msgT = 2.6 }

function buildFlow() {                                     // 내 자리에서 번지는 거리 — 안 보이는 적은 이걸 따라온다
  const f = new Int16Array(N * N).fill(-1), q = [(G.z / C | 0) * N + (G.x / C | 0)]; f[q[0]] = 0
  for (let i = 0; i < q.length; i++) for (const d of [1, -1, N, -N]) {
    const n = q[i] + d, x = (n % N + 0.5) * C, z = ((n / N | 0) + 0.5) * C
    if (f[n] < 0 && !solid(x, z)) { f[n] = f[q[i]] + 1; q.push(n) }
  }
  flow = f
}
function shoot(x, z, a, foe, dmg) {
  const m = new THREE.Mesh(BALL, foe ? foeBall : ballMat), v = foe ? 11 : 24
  m.scale.setScalar(1.5); world.add(m)
  G.balls.push({ x: x - Math.sin(a) * 0.6, z: z - Math.cos(a) * 0.6, vx: -Math.sin(a) * v, vz: -Math.cos(a) * v, y: 1.3, foe, dmg, life: 3, m })
}
function hit(e, dmg, a, push) {
  if (e.hp <= 0) return
  e.hp -= dmg; e.hurt = 0.14; e.on = true; walk(e, -Math.sin(a) * push, -Math.cos(a) * push, e.r)
  beep(220, 90, 0.1, 'sawtooth')
  if (e.k === 'B' && e.hp > 0 && e.hp < e.gift) { e.gift -= e.K.hp * 0.2; drop(rnd() < 0.35 ? 'h' : 'a', e.x, e.z); say('보스가 흔들려요!') }
  if (e.hp <= 0) {
    G.kills++; e.dead = 0; beep(300, 40, 0.35, 'sawtooth', 0.07)
    if (e.k === 'B') { G.won = 1.8; say('버저비터! 보스를 쓰러뜨렸어요') } else if (rnd() < 0.7) drop('a', e.x, e.z)
  }
}
function ouch(d) {
  if (G.won) return
  G.hp -= d * LEVELS[level][1]; G.hurt = 0.35; beep(140, 60, 0.18, 'square', 0.07)
  if (G.hp <= 0) { G.hp = 0; end(false) }
}
function pick(i) { if (G && (i !== 2 || G.has3)) { G.gun = i; G.cd = Math.max(G.cd, 0.15) } }
function fire() {
  let g = GUNS[G.gun]
  if (G.ammo < g.cost) { pick(G.ammo > 0 ? 1 : 0); return }
  G.ammo -= g.cost; G.cd = g.cd; G.kick = 1
  if (g.balls) {
    for (let i = 0; i < g.balls; i++) shoot(G.x, G.z, G.yaw + (i - (g.balls - 1) / 2) * 0.09, false, 25)
    beep(520, 180, 0.09)
  } else {
    beep(110, 45, 0.25, 'triangle', 0.14)
    walk(G, -Math.sin(G.yaw) * 0.5, -Math.cos(G.yaw) * 0.5, 0.5)
    for (const e of G.foes) {
      const dx = e.x - G.x, dz = e.z - G.z, d = Math.hypot(dx, dz)
      if (d < 3 + e.r && (-Math.sin(G.yaw) * dx - Math.cos(G.yaw) * dz) / d > 0.4 && sees(G, e)) hit(e, 40, G.yaw, 1)
    }
  }
  for (const e of G.foes) if (!e.on && Math.hypot(e.x - G.x, e.z - G.z) < 12 && sees(e, G)) e.on = true
}

// ---------------------------------------------------------------- 조작 — 키보드 + 마우스 / 왼쪽 절반 끌기 = 이동, 오른쪽 절반 끌기 = 시야
const keys = new Set(), touch = { move: null, mx: 0, my: 0 }
let firing = false
const typing = e => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)
addEventListener('keydown', e => {
  if (mode !== 'play' || typing(e) || e.ctrlKey || e.metaKey || e.altKey) return
  if (/^(Arrow|Space)/.test(e.code)) e.preventDefault()
  keys.add(e.code)
  if (/^Digit[123]$/.test(e.code)) pick(e.code[5] - 1)
  if (e.code === 'KeyP' || e.code === 'Escape') pause()
})
addEventListener('keyup', e => keys.delete(e.code))
const letGo = () => { keys.clear(); firing = false; touch.move = null; touch.mx = touch.my = 0; $('dd-stick').hidden = true }
addEventListener('blur', letGo)
document.addEventListener('visibilitychange', () => document.hidden && pause())
const locked = () => document.pointerLockElement === cv
const lock = () => { if (matchMedia('(pointer: fine)').matches) try { cv.requestPointerLock()?.catch?.(() => {}) } catch {} }
document.addEventListener('pointerlockchange', () => { if (!locked()) pause() })
document.addEventListener('mousemove', e => { if (mode === 'play' && locked()) G.yaw -= e.movementX * 0.0024 })
cv.addEventListener('wheel', e => { if (mode !== 'play') return; e.preventDefault(); if (Math.abs(e.deltaY) > 4) pick((G.gun + (e.deltaY > 0 ? 1 : 2)) % (G.has3 ? 3 : 2)) }, { passive: false })
const looks = new Map()                                    // 시야를 돌리는 손가락 → 마지막 x
const look = e => { if (looks.has(e.pointerId)) { if (mode === 'play') G.yaw -= (e.clientX - looks.get(e.pointerId)) * 0.0075; looks.set(e.pointerId, e.clientX) } }
cv.addEventListener('pointerdown', e => {
  if (mode !== 'play') return
  if (e.pointerType === 'mouse') { if (!locked()) lock(); if (e.button === 0) firing = true; return }
  cv.setPointerCapture(e.pointerId)
  const r = cv.getBoundingClientRect()
  if (e.clientX - r.left < r.width / 2 && touch.move === null) {
    Object.assign(touch, { move: e.pointerId, x: e.clientX, y: e.clientY }); const s = $('dd-stick'); s.hidden = false; s.style.left = `${e.clientX - r.left}px`; s.style.top = `${e.clientY - r.top}px`
  } else looks.set(e.pointerId, e.clientX)
})
cv.addEventListener('pointermove', e => {
  if (e.pointerId !== touch.move) return look(e)
  const dx = e.clientX - touch.x, dy = e.clientY - touch.y, k = 1 / Math.max(46, Math.hypot(dx, dy))
  touch.mx = dx * k; touch.my = dy * k
  $('dd-stick').firstElementChild.style.transform = `translate(${touch.mx * 34}px, ${touch.my * 34}px)`
})
const up = e => {
  looks.delete(e.pointerId)
  if (e.pointerId === touch.move) { touch.move = null; touch.mx = touch.my = 0; $('dd-stick').hidden = true; $('dd-stick').firstElementChild.style.transform = '' }
  if (e.pointerType === 'mouse') firing = false
}
addEventListener('pointerup', up); addEventListener('pointercancel', up)
const fb = $('dd-fire')                                    // 누른 채 끌면 쏘면서 시야도 돈다
fb.addEventListener('pointerdown', e => { e.preventDefault(); fb.setPointerCapture(e.pointerId); firing = true; looks.set(e.pointerId, e.clientX) })
fb.addEventListener('pointermove', look)
for (const t of ['pointerup', 'pointercancel']) fb.addEventListener(t, () => { firing = false })
$('dd-swap').addEventListener('click', () => mode === 'play' && pick((G.gun + 1) % (G.has3 ? 3 : 2)))
$('dd-pause').addEventListener('click', () => pause())
screenEl.addEventListener('contextmenu', e => e.preventDefault())

// ---------------------------------------------------------------- 움직임
function step(dt) {
  G.t += dt; G.cd -= dt; G.kick = Math.max(0, G.kick - dt * 4); G.hurt -= dt
  const k = c => keys.has(c) ? 1 : 0
  G.yaw += (k('ArrowLeft') - k('ArrowRight')) * 2.6 * dt
  let mx = k('KeyD') - k('KeyA') + touch.mx, mz = k('KeyS') + k('ArrowDown') - k('KeyW') - k('ArrowUp') + touch.my
  const ml = Math.hypot(mx, mz); if (ml > 1) { mx /= ml; mz /= ml }
  const s = Math.sin(G.yaw), c = Math.cos(G.yaw), v = 7.5 * dt
  walk(G, (mx * c + mz * s) * v, (mz * c - mx * s) * v, 0.5)
  G.bob += Math.min(1, ml) * dt * 11
  if ((firing || keys.has('Space')) && G.cd <= 0) fire()

  for (const d of doors.values()) {
    if (!d.going && Math.hypot(d.x - G.x, d.z - G.z) < 2.9) {
      if (d.lock && !G.key) { if (msgT < 0.5) say('잠겼어요 — 안쪽 방에서 열쇠를 찾아요') } else { d.going = true; beep(90, 180, 0.4, 'sawtooth', 0.04); if (d.lock) say('코트 입장 — 보스전!') }
    }
    if (d.going && d.open < 1) { d.open = Math.min(1, d.open + dt * 1.8); d.mesh.position.y = H / 2 + d.open * H }
  }
  if ((G.flowT -= dt) <= 0) { G.flowT = 0.25; buildFlow() }

  G.items = G.items.filter(it => {
    if (Math.hypot(it.x - G.x, it.z - G.z) > 1.3 || (it.k === 'h' && G.hp >= 100)) return true
    if (it.k === 'h') G.hp = Math.min(100, G.hp + 25); else if (it.k === 'a') G.ammo = Math.min(99, G.ammo + 20); else if (it.k === 'k') G.key = true; else { G.has3 = true; G.ammo = Math.min(99, G.ammo + 20); pick(2) }
    say(ITEM[it.k][2]); beep(600, 1200, 0.12, 'sine', 0.08); world.remove(it.s); return false
  })

  for (const e of G.foes) {
    if (e.hp <= 0) { e.dead += dt; e.s.scale.y = e.K.h * Math.max(0.12, 1 - e.dead * 3); if (e.dead > 1.2) world.remove(e.s); continue }
    const dx = G.x - e.x, dz = G.z - e.z, d = Math.hypot(dx, dz) || 1, see = d < 40 && sees(e, G), a = Math.atan2(-dx, -dz), K = e.K
    if (!e.on && see && d < 24) { e.on = true; e.cd = Math.max(e.cd, 0.7) }
    e.hurt -= dt; e.cd -= dt
    if (e.on && e.wind > 0) {
      if ((e.wind -= dt) <= 0) {
        if (e.far) { const n = K.shots; for (let i = 0; i < n; i++) shoot(e.x, e.z, a + (i - (n - 1) / 2) * 0.2, true, K.dmg); beep(300, 140, 0.12) }
        else if (d < K.reach + 0.6 && see) ouch(K.dmg)
        e.cd = e.far ? (e.k === 'B' ? 1.3 : 1.7) + rnd() * 0.8 : 0.8
      }
    } else if (e.on) {
      const near = K.reach && d < K.reach
      if (e.cd <= 0 && see && (near || K.shots)) { e.far = !near; e.wind = near ? 0.35 : 0.5 }
      else if (d > (K.reach ? K.reach * 0.8 : 7) || !see) {
        let tx = dx / d, tz = dz / d
        if (!see && flow) {                                // 이웃 칸 가운데 나와 가장 가까운 칸의 가운데로
          const i = (e.z / C | 0) * N + (e.x / C | 0); let b = i
          for (const n of [i + 1, i - 1, i + N, i - N]) if (flow[n] >= 0 && (flow[b] < 0 || flow[n] < flow[b])) b = n
          tx = (b % N + 0.5) * C - e.x; tz = ((b / N | 0) + 0.5) * C - e.z; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l
          if (flow[b] < 0) tx = tz = 0
        }
        walk(e, tx * K.speed * dt, tz * K.speed * dt, e.r); e.t += dt * 5
      }
      for (const o of G.foes) if (o !== e && o.hp > 0) { const ox = e.x - o.x, oz = e.z - o.z, l = Math.hypot(ox, oz); if (l > 0 && l < e.r + o.r) walk(e, ox / l * dt * 3, oz / l * dt * 3, e.r) }
    }
    e.s.position.set(e.x, 0, e.z); e.s.material.map = e.set[e.wind > 0 ? 2 : (e.t | 0) % 2]; e.s.material.color.set(e.hurt > 0 ? 0xff5050 : 0xffffff)
  }

  G.balls = G.balls.filter(b => {
    // 빠른 공이 얇은 몸 · 문을 건너뛰지 않게 나눠 움직인다
    for (let i = 0; i < 3 && b.life > 0; i++) {
      const nx = b.x + b.vx * dt / 3, nz = b.z + b.vz * dt / 3
      if (solid(nx, b.z)) { b.vx *= -0.5; b.life = Math.min(b.life, 0.25); b.off = true } else b.x = nx
      if (solid(b.x, nz)) { b.vz *= -0.5; b.life = Math.min(b.life, 0.25); b.off = true } else b.z = nz
      if (b.off) continue                                  // 벽에 튕긴 공은 힘이 없다
      if (b.foe) { if (Math.hypot(b.x - G.x, b.z - G.z) < 0.65) { ouch(b.dmg); b.life = 0 } }
      else { const e = G.foes.find(e => e.hp > 0 && Math.hypot(b.x - e.x, b.z - e.z) < e.r + 0.3); if (e) { hit(e, b.dmg, Math.atan2(-b.vx, -b.vz), 0.25); b.life = 0 } }
    }
    b.life -= dt; b.m.position.set(b.x, b.y, b.z); b.m.rotation.x -= dt * 14
    if (b.life <= 0) world.remove(b.m)
    return b.life > 0
  })
  if (G.won && (G.won -= dt) <= 0 && mode === 'play') end(true)
}

const face = $('dd-face'), setText = (id, s) => { const el = $(id); if (el.textContent !== s) el.textContent = s }
function hud(dt) {
  setText('dd-hp', String(Math.ceil(G.hp))); setText('dd-ammo', G.gun ? String(G.ammo) : '∞'); setText('dd-gun', GUNS[G.gun].name); setText('dd-keyed', G.key ? '🔑' : '')
  setText('dd-kill', `${G.kills}/${G.total}`)
  face.style.filter = `saturate(${0.4 + G.hp / 160}) sepia(${1 - G.hp / 100}) hue-rotate(${-(100 - G.hp) * 0.4}deg)`
  $('dd-hurt').style.opacity = Math.max(0, G.hurt) * 1.6
  if ((msgT -= dt) <= 0) setText('dd-msg', '')
  const b = G.foes.find(e => e.k === 'B'), on = b.on && b.hp > 0
  $('dd-boss').hidden = !on; if (on) $('dd-boss').firstElementChild.style.width = `${b.hp / b.K.hp * 100}%`
}
function view() {
  const dunk = G.gun === 0, kick = Math.sin(G.kick * Math.PI), y = 1.65 + Math.sin(G.bob) * 0.06 + (dunk ? kick * 0.45 : 0)
  cam.position.set(G.x, y, G.z); cam.rotation.set(dunk ? -kick * 0.12 : 0, G.yaw, 0, 'YXZ')
  hand.position.set(Math.cos(G.bob / 2) * 0.015, -0.3 + Math.abs(Math.sin(G.bob / 2)) * 0.015 + (dunk ? kick * 0.28 : 0), -0.62 - kick * 0.2)
  held.forEach((b, i) => { b.visible = i < (G.gun === 2 ? 3 : 1) && (dunk || G.ammo > i) && !(G.gun && G.kick > 0.35); b.position.set(G.gun === 2 ? (i - 1) * 0.17 : 0, G.gun === 2 && i === 1 ? 0.12 : 0, 0); b.scale.setScalar(G.gun === 2 ? 0.62 : 0.95) })
  palms.forEach((p, i) => p.position.set((i ? 1 : -1) * (G.gun === 2 ? 0.27 : 0.15), -0.03, 0.04))
}
function size() {
  const w = screenEl.clientWidth, h = screenEl.clientHeight
  if (!w || !h) return
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5)); renderer.setSize(w, h, false)
  cam.aspect = w / h; cam.fov = w < h ? 88 : 68; cam.updateProjectionMatrix()
}
let last = 0
function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000); last = now
  if (G) { if (mode === 'play') { step(dt); hud(dt) } view(); renderer.render(scene, cam) }
  requestAnimationFrame(frame)
}

// ---------------------------------------------------------------- 화면 — 시작 · 일시정지 · 끝
function show(html) { mode = mode === 'play' ? 'pause' : mode; letGo(); looks.clear(); ui.innerHTML = html; ui.hidden = false; screenEl.classList.remove('playing'); if (locked()) document.exitPointerLock() }
function play() { mode = 'play'; ui.hidden = true; screenEl.classList.add('playing'); ac ||= window.AudioContext ? new AudioContext() : null; ac?.resume(); lock() }
const soundBtn = () => `<button type="button" data-do="mute">${muted ? '🔇 소리 꺼짐' : '🔊 소리 켜짐'}</button>`
const levelBtns = () => { const best = store.get().best || {}; return `<div class="dd-row">${Object.entries(LEVELS).map(([k, [n]]) => `<button type="button" class="${k === 'normal' ? 'primary' : ''}" data-lv="${k}">${n}<small>${best[k] ? `최고 ${fmt(best[k])}` : '기록 없음'}</small></button>`).join('')}</div>` }
const menu = () => { mode = 'menu'; show(`<div class="dd-card"><h2>덩크 둠즈데이</h2><p>점령당한 경기장. 안쪽 방에서 열쇠를 찾아 코트의 보스를 쓰러뜨리세요.</p>${levelBtns()}<div class="dd-row">${soundBtn()}</div></div>`) }
function pause() { if (mode === 'play') show(`<div class="dd-card"><h2>일시정지</h2><div class="dd-row"><button type="button" class="primary" data-do="resume">계속하기</button><button type="button" data-do="menu">처음으로</button>${soundBtn()}</div></div>`) }
function end(win) {
  let rec = ''
  if (win) { const s = store.get(), old = s.best?.[level]; if (!old || G.t < old) { s.best = { ...s.best, [level]: G.t }; store.set(s); rec = ' · 새 기록!' } }
  hud(0); mode = 'over'
  show(`<div class="dd-card"><h2>${win ? '🏆 코트 탈환!' : '게임 오버'}</h2><p>${LEVELS[level][0]} · ${fmt(G.t)} · 쓰러뜨린 수비 ${G.kills}/${G.total}${rec}</p>${levelBtns()}</div>`)
}
ui.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return
  if (b.dataset.lv) start(b.dataset.lv)
  else if (b.dataset.do === 'resume') play()
  else if (b.dataset.do === 'menu') menu()
  else if (b.dataset.do === 'mute') { muted = !muted; store.set({ ...store.get(), mute: muted }); b.outerHTML = soundBtn() }
})

// 전체 화면 — 다른 게임과 같다
const stage = cv.closest('.slam-stage'), fsBtn = $('btn-fs'), vv = window.visualViewport
function fit() {
  const s = stage.style, on = vv && stage.classList.contains('full'), k = on ? vv.scale : 1
  s.left = on ? `${vv.offsetLeft}px` : ''; s.top = on ? `${vv.offsetTop}px` : ''
  s.width = on ? `${vv.width * k}px` : ''; s.height = on ? `${vv.height * k}px` : ''
  s.transform = on && k !== 1 ? `scale(${1 / k})` : ''
}
vv?.addEventListener('resize', fit); vv?.addEventListener('scroll', fit)
const setFull = on => { stage.classList.toggle('full', on); fsBtn.setAttribute('aria-label', on ? '전체 화면 끄기' : '전체 화면'); fit() }
fsBtn.addEventListener('click', async () => {
  fsBtn.blur()
  if (document.fullscreenElement) return document.exitFullscreen()
  const on = !stage.classList.contains('full')
  if (on && stage.requestFullscreen) try { await stage.requestFullscreen({ navigationUI: 'hide' }); screen.orientation?.lock?.('landscape').catch(() => {}) } catch {}
  setFull(on)
})
document.addEventListener('fullscreenchange', () => setFull(!!document.fullscreenElement))

if (!renderer) ui.innerHTML = '<p class="sv-note">이 브라우저에서는 3D(WebGL)를 쓸 수 없어요.</p>'
else {
  build(); size(); new ResizeObserver(size).observe(screenEl)
  const hero = await loadImg(HERO)
  if (hero) { face.getContext('2d').drawImage(cutHead(hero, true), 0, 0, 124, 132); palms.forEach(p => p.material.color.set(skinOf(hero)[0])) }
  art = Object.fromEntries(await Promise.all(Object.entries(KIND).map(async ([k, K]) => [k, (await Promise.all(K.faces.map(loadImg))).map(i => paint(i, K.color))])))
  menu(); requestAnimationFrame(frame)
}
