// 팀원모집 API 테스트 — createHandler 를 Node 에서 직접 부른다(HTTP 서버 없이 Request → Response).
//   docker compose up -d && node --test server/test.mjs
// DB 테스트는 compose 의 로컬 Supabase(http://localhost:54321, compose.yaml 의 로컬 service_role 키)를 쓴다. 떠 있지 않으면
// 이유를 달고 건너뛴다. SUPABASE_URL · SUPABASE_SECRET_KEY 로 바꿀 수 있지만 로컬 주소가 아니면 DB 테스트를 돌리지 않는다.
// 로컬에는 Supabase Auth 가 없다 — 웹 로그인(/auth/v1/user) · 웹훅 · 디스코드 REST 는 가짜 fetch 가 받는다.
// DB 는 비우지 않는다 — 대신 앱마다 먼 미래의 서로 다른 시계(now)를 줘서, 목록 · 음성채널 예약 · 요청 수 제한이 그 테스트 것만 보게 한다
// (팀 만들기 · 가입의 만료 청소는 앞 테스트의 팀을 지운다). 디스코드 ID 는 실행마다 새로 만들어 지난 실행의 프로필 · 파티와 겹치지 않는다.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createHandler } from './index.mjs'
import { createNotifier, voiceRooms } from './discord.mjs'

const data = f => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url)))
const CFG = data('recruit.json')
const TTL = CFG.ttlHours * 3_600_000
const UPCOMING = data('upcoming.json').players[0].id
const PLAYERS = new Map(data('players.json').players.map(p => [p.id, p]))
const GUILD = '100'
const SITE = 'https://site.test'
const HOUR = 3_600_000, MIN = 60_000
const BOT_KEY = 'test-only-tnab-bot-key-0123456789abcdef'   // 32자 이상
const PUB = 'sb_publishable_test'
const ctrl = n => String.fromCharCode(n)
const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// ---------------------------------------------------------------- 로컬 Supabase

// compose.yaml 의 PGRST_JWT_SECRET — 로컬 전용 값이라 여기 적어도 된다. 역할별 키를 만들어 권한을 확인한다
const LOCAL_JWT_SECRET = 'nba-kor-local-only-postgrest-jwt-secret-0914'
const jwt = role => {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role })}`
  return `${head}.${createHmac('sha256', LOCAL_JWT_SECRET).update(head).digest('base64url')}`
}
const SUPA = process.env.SUPABASE_URL || 'http://localhost:54321'
const KEY = process.env.SUPABASE_SECRET_KEY || jwt('service_role')
const rest = (path, { key = KEY, ...o } = {}) =>
  fetch(`${SUPA}/rest/v1${path}`, { ...o, headers: { ...(key && { apikey: key }), 'content-type': 'application/json', ...o.headers } })
const rows = async path => (await rest(path)).json()

let noDb = false, clockBase = 0
if (!['web', 'rest', 'localhost', '127.0.0.1'].includes(URL.parse(SUPA)?.hostname)) noDb = `SUPABASE_URL(${SUPA}) 이 로컬이 아니라 DB 테스트는 건너뜁니다 — 운영 DB 에는 테스트를 돌리지 않는다`
else {
  try {
    const latest = async (table, col) => {
      const r = await rest(`/${table}?select=${col}&order=${col}.desc&limit=1`, { signal: AbortSignal.timeout(5000) })
      if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
      return (await r.json())[0]?.[col] ?? 0
    }
    // 2100년 이후, 그리고 지난 실행이 남긴 팀 · 요청 수 기록보다 뒤에서 시작한다 → 다시 돌려도 창(TTL · 10분)이 겹치지 않는다
    clockBase = Math.max(4_102_444_800_000, await latest('recruit_teams', 'created_at') + 1e9, await latest('recruit_hits', 'reset_at') + 1e9, await latest('arena_signups', 'updated_at') + 1e9,
      await latest('recruit_profiles', 'updated_at') + 1e9)   // 아레나 미신청은 최근에 고친 프로필부터 센다 — 지난 실행의 프로필보다 뒤에서
  } catch (e) { noDb = `Data API(${SUPA}) 에 연결할 수 없어 DB 테스트는 건너뜁니다(docker compose up -d): ${e.message}` }
}
if (noDb) console.log(`# ${noDb}`)
const dbTest = (name, fn) => test(name, { skip: noDb }, fn)
// 앱(테스트)마다 1e9ms(약 11일) 떨어진 시계 — TTL(3시간)보다 한참 멀어 서로의 팀이 안 보인다. 목록은 now 보다 나중에 만든 팀을 빼므로 실제 화면에도 안 섞인다
let clocks = 0
const futureBase = () => clockBase + ++clocks * 1e9
const futureClock = () => { const base = futureBase(), t0 = Date.now(); return () => base + Date.now() - t0 }

// 디스코드 ID(18자리 문자열) — 실행 시각 13자리 + 순번 5자리. 프로필 · 파티는 DB 에 남으므로 실행마다 달라야 한다
const RUN = String(Date.now())
let ids = 0
const uid = () => `${RUN}${String(++ids).padStart(5, '0')}`

// ---------------------------------------------------------------- 신원

/** 가짜 Auth 가 돌려주는 사용자. user_metadata 에는 일부러 다른 ID · 이름을 넣는다(사용자가 고칠 수 있는 값이라 서버가 쓰면 안 된다) */
const fakeUuid = id => `00000000-0000-4000-8000-${id.slice(-12)}`
const authUser = (id, { name = `웹${id.slice(-4)}`, uuid = fakeUuid(id), data } = {}) => ({
  id: uuid, aud: 'authenticated', role: 'authenticated', email: null,
  user_metadata: { provider_id: '11111111111111111', sub: '11111111111111111', full_name: '위조 이름', custom_claims: { global_name: '위조 이름' } },
  identities: [{
    identity_id: '10000000-0000-4000-8000-000000000000', id, user_id: uuid, provider: 'discord',
    identity_data: data ?? { sub: id, provider_id: id, name: 'handle', full_name: 'handle', custom_claims: { global_name: name } },
  }],
})
// 웹 = Bearer 토큰(가짜 Auth 가 web.<id>[.<이름>] 을 알아본다), 봇 = 봇 키 + 헤더
const web = (id, name) => ({ authorization: `Bearer web.${id}${name ? `.${encodeURIComponent(name)}` : ''}` })
const bot = (id, name = `봇${id.slice(-4)}`, admin) => ({
  authorization: `Bot ${BOT_KEY}`, 'x-discord-user': id, 'x-discord-name': encodeURIComponent(name), ...(admin && { 'x-discord-admin': '1' }),
})
const LOGIN = { error: '로그인해 주세요' }
const AUTH_DOWN = { error: '로그인 서버에 연결할 수 없어요' }

// ---------------------------------------------------------------- 공용 준비물

const logs = []
const log = (...a) => logs.push(a.map(String).join(' '))
const responses = []   // 모든 API 응답 본문 — 토큰 · auth_user_id 가 새지 않았는지 마지막에 훑는다

// 카테고리 1 안: 2(0) 3(1) 4(2) 11(2) · 다른 카테고리 7 · 채팅 6 · 스테이지 12 · 카테고리 자신 1
const CHANNELS = [
  { id: '1', type: 4, name: '음성', position: 0 },
  { id: '2', type: 2, name: '음성 1', parent_id: '1', position: 0 },
  { id: '3', type: 2, name: '음성 2', parent_id: '1', position: 1 },
  { id: '4', type: 2, name: '음성 3', parent_id: '1', position: 2 },
  { id: '11', type: 2, name: '음성 4', parent_id: '1', position: 2 },   // 같은 position 이면 id 큰 쪽(문자열 비교면 '4' 가 앞선다)
  { id: '7', type: 2, name: '다른 방', parent_id: '8', position: 20 },
  { id: '6', type: 0, name: '채팅', parent_id: '1', position: 30 },
  { id: '12', type: 13, name: '스테이지', parent_id: '1', position: 40 },
]
const BOT = { DISCORD_BOT_TOKEN: 'bot-token', DISCORD_VOICE_CATEGORY_ID: '1' }

/**
 * 가짜 바깥세상. 경로 /auth/v1/user = Supabase Auth(authReply 로 응답을 바꾼다), https://hook.test = 웹훅(reply),
 * https://discord.com = 채널 목록(channels), http://db.test = 가짜 Data API(db(url, init) → [status, body]), 그 밖(로컬 Data API)은 진짜 fetch.
 */
function fakeNet({ channels = CHANNELS, db } = {}) {
  const net = {
    hooks: [], discord: [], auth: [], out: [], storage: [], reply: () => [204], outReply: () => [204], storageReply: () => [200, { Key: 'ok' }],
    authReply: token => {
      const [kind, id, name] = token.split('.')
      return kind === 'web' && id ? json(200, authUser(id, name ? { name: decodeURIComponent(name) } : {})) : json(403, { code: 403, error_code: 'bad_jwt', msg: 'invalid JWT' })
    },
  }
  net.fetch = async (url, init = {}) => {
    const u = new URL(url)
    if (u.pathname === '/auth/v1/user') {
      net.auth.push({ url: String(url), headers: init.headers, signal: init.signal })
      return net.authReply(init.headers.authorization.replace(/^Bearer /, ''))
    }
    // 탈퇴 · 카카오 연결 해제 — Auth 관리 API(사용자 삭제) · 신원 삭제 · 카카오 연결 끊기. outReply 로 응답을 바꾼다
    if (u.pathname.startsWith('/auth/v1/') || u.origin === 'https://kapi.kakao.com') {
      net.out.push({ method: init.method, url: String(url), headers: init.headers, body: init.body && String(init.body) })
      const [status, body] = net.outReply(u)
      return json(status, body)
    }
    // Storage(향우회 그림) — 로컬 compose 에는 없다. storageReply 로 응답을 바꾼다
    if (u.pathname.startsWith('/storage/v1/')) {
      net.storage.push({ method: init.method, path: u.pathname, headers: init.headers, body: init.body })
      const [status, body] = net.storageReply(u)
      return json(status, body)
    }
    if (u.origin === 'https://hook.test') {
      net.hooks.push({ url: u.pathname + u.search, headers: init.headers, body: JSON.parse(init.body) })
      const [status, body] = net.reply()
      return json(status, body)
    }
    if (u.origin === 'https://discord.com') {
      net.discord.push({ url: String(url), headers: init.headers, signal: init.signal })
      return typeof channels === 'function' ? channels(u, init) : json(200, channels)
    }
    if (u.origin === 'http://db.test') {
      const [status, body] = await db(u, init)
      return new Response(body || null, { status, headers: { 'content-type': 'application/json' } })
    }
    return fetch(url, init)
  }
  return net
}
// 요청 수 제한(recruit_hit)은 1, 프로필 · 접근 비밀번호(꺼짐) · 마스터 조회는 "없음" 으로 답하는 가짜 DB — DB 없이 신원 · 검증 · 404 · 413 을 본다
const EMPTY = new Set(['/rest/v1/recruit_profiles', '/rest/v1/site_gate', '/rest/v1/site_masters', '/rest/v1/site_admins'])
const FAKE_DB = u => u.pathname === '/rest/v1/rpc/recruit_hit' ? [200, '1'] : EMPTY.has(u.pathname) ? [200, '[]'] : [503, '']

let appNo = 0
/** 앱 하나 = 시계 하나 · 웹훅 경로 하나 */
function start({ env = {}, now = futureClock(), log: logTo = log, channels, db, potentials } = {}) {
  const n = ++appNo, pending = []
  const net = fakeNet({ channels, db })
  const handler = createHandler({
    env: {
      SUPABASE_URL: db ? 'http://db.test' : SUPA, SUPABASE_SECRET_KEY: db ? 'sb_secret_test' : KEY, SUPABASE_PUBLISHABLE_KEY: PUB, TNAB_BOT_KEY: BOT_KEY,
      SITE_URL: SITE + '/', DISCORD_GUILD_ID: GUILD, DISCORD_WEBHOOK_URL: `https://hook.test/${n}`, ...env,
    },
    now, fetch: net.fetch, log: logTo, potentials,
    waitUntil: p => pending.push(p),
  })
  const api = async (method, path, body, { as, headers } = {}) => {
    const res = await handler(new Request(`http://api.test${path}`, {
      method,
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...as, ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }))
    const text = await res.text()
    responses.push(text)
    return { status: res.status, headers: res.headers, text, body: text ? JSON.parse(text) : null }
  }
  // 응답 뒤로 넘긴 일(디스코드 알림)이 다 끝날 때까지
  const idle = async () => { while (pending.length) await Promise.all(pending.splice(0)) }
  return { api, handler, net, idle, hooks: () => net.hooks.map(h => h.body), pending }
}

const ROOM = { title: '', mic: 'required', mode: 'fun', memo: '' }
const entry = (o = {}) => ({ nick: '보노', tier: '골드', char: 'bl', ...o })
const boardToken = (o = {}) => ({
  key: 'o1', side: 'off', label: '볼 핸들러', playerId: 'bl', x: 0.12345, y: 0.4567, evil: '<script>',
  routes: [{ kind: 'move', pts: [[0.5, 0.66], [-0.2, 1.7]], color: 'red' }], ...o,
})

const PROFILE_KEYS = ['userId', 'name', 'mic', 'entries', 'updatedAt']
const VIEW_KEYS = ['id', 'room', 'tactic', 'voice', 'status', 'size', 'createdAt', 'expiresAt', 'members']
const MEMBER_KEYS = ['userId', 'name', 'mic', 'entries', 'leader', 'joinedAt', 'kind']
const count = list => list.reduce((c, v) => ({ ...c, [v]: (c[v] || 0) + 1 }), {})

/** 프로필을 등록한 사람 하나. kind 'web' | 'bot' */
async function person(api, { kind = 'web', name, mic = true, entries } = {}) {
  const id = uid(), as = kind === 'bot' ? bot(id, name) : web(id, name)
  const r = await api('PUT', '/api/me/profile', { mic, entries: entries ?? [entry({ nick: `n${id.slice(-5)}` })] }, { as })
  assert.equal(r.status, 200, r.text)
  return { id, as, name: r.body.profile.name }
}
const create = (api, who, tactic = { preset: 'pnr' }, room = {}) => api('POST', '/api/teams', { room: { ...ROOM, ...room }, tactic }, { as: who.as })
const me = (api, who) => api('GET', '/api/me', undefined, { as: who.as })
const quick = (api, who) => api('POST', '/api/teams/quick', undefined, { as: who.as })
const teamApi = (api, id) => ({
  get: () => api('GET', `/api/teams/${id}`),
  join: who => api('POST', `/api/teams/${id}/members`, undefined, { as: who.as }),
  kick: (userId, who) => api('DELETE', `/api/teams/${id}/members/${userId}`, undefined, { as: who?.as }),
  disband: who => api('DELETE', `/api/teams/${id}`, undefined, { as: who?.as }),
  extend: who => api('POST', `/api/teams/${id}/extend`, undefined, { as: who?.as }),
})
const userIds = team => team.members.map(m => m.userId)

// ---------------------------------------------------------------- 음성채널 후보 (디스코드 REST)

// voiceRooms 는 워커(모듈) 안에서 1분 기억한다 — 테스트마다 다른 서버 ID 를 써서 서로의 기억을 피한다
test('음성채널 후보: 음성채널(type 2)만 · 카테고리 안만 · 끝 방부터(position 큰 순, 같으면 id 큰 순) · 봇 헤더', async () => {
  const net = fakeNet(), nlogs = []
  const rooms = await voiceRooms({ botToken: 'tok', guildId: 'g-parse', categoryId: '1', fetch: net.fetch, now: () => 0, log: m => nlogs.push(m) })
  assert.deepEqual(rooms, [{ id: '11', name: '음성 4' }, { id: '4', name: '음성 3' }, { id: '3', name: '음성 2' }, { id: '2', name: '음성 1' }])
  const [call] = net.discord
  assert.equal(call.url, 'https://discord.com/api/v10/guilds/g-parse/channels')
  assert.equal(call.headers.authorization, 'Bot tok')
  assert.match(call.headers['user-agent'], /^DiscordBot \(https:\/\/nba-kor\.github\.io, [\d.]+\)$/)
  assert.ok(call.signal instanceof AbortSignal, '응답 없는 디스코드가 팀 만들기를 붙잡지 않게 시간 제한')
  assert.deepEqual(nlogs, [])

  const all = await voiceRooms({ botToken: 'tok', guildId: 'g-all', fetch: net.fetch, now: () => 0 })
  assert.deepEqual(all.map(r => r.id), ['7', '11', '4', '3', '2'], '카테고리를 안 주면 서버의 음성채널 전부')

  // 이상한 항목은 버리고 멀쩡한 것만
  const odd = fakeNet({ channels: [null, 5, { id: 'x1', type: 2, name: 'a' }, { id: '9', type: 2 }, { id: '99999999999999999999', type: 2, name: '큰 id', position: 1 }, { id: '5', type: 2, name: '작은 id', position: 1 }] })
  assert.deepEqual((await voiceRooms({ botToken: 'tok', guildId: 'g-odd', fetch: odd.fetch, now: () => 0 })).map(r => r.id), ['99999999999999999999', '5'])
})

test('음성채널 후보: 서버의 잠수(AFK) 채널은 뺀다 · 서버 정보를 못 읽으면 거르지 않고 그대로', async () => {
  const guild = afk => (u, init) => u.pathname.endsWith('/channels') ? json(200, CHANNELS) : afk(u, init)
  const afk = fakeNet({ channels: guild(() => json(200, { id: 'g-afk', afk_channel_id: '11' })) })
  assert.deepEqual((await voiceRooms({ botToken: 'tok', guildId: 'g-afk', categoryId: '1', fetch: afk.fetch, now: () => 0 })).map(r => r.id), ['4', '3', '2'])
  assert.deepEqual(afk.discord.map(c => [c.url, c.headers.authorization]), [
    ['https://discord.com/api/v10/guilds/g-afk/channels', 'Bot tok'], ['https://discord.com/api/v10/guilds/g-afk', 'Bot tok'],
  ])
  for (const [reply, why] of [[() => { throw new TypeError('fetch failed') }, '연결 실패'], [() => json(403, { code: 50001 }), '403'], [() => json(200, null), '빈 응답']]) {
    const net = fakeNet({ channels: guild(reply) })
    const rooms = await voiceRooms({ botToken: 'tok', guildId: `g-afk-${why}`, categoryId: '1', fetch: net.fetch, now: () => 0 })
    assert.deepEqual(rooms.map(r => r.id), ['11', '4', '3', '2'], why)
  }
})

test('음성채널 후보: 봇 토큰 · 서버 ID 가 없으면 부르지 않고 []', async () => {
  const net = fakeNet()
  assert.deepEqual(await voiceRooms({ botToken: '', guildId: 'g-none', fetch: net.fetch }), [])
  assert.deepEqual(await voiceRooms({ botToken: 'tok', guildId: '', fetch: net.fetch }), [])
  assert.equal(net.discord.length, 0)
})

test('음성채널 후보: 1분 기억 · 실패는 [] + 로그 · 401 도 1분 기억(다시 안 부름) · 연결 실패는 기억 안 함', async () => {
  let clock = 1_000_000, reply = () => json(200, CHANNELS)
  const net = fakeNet({ channels: () => reply() }), nlogs = []
  const call = (guildId = 'g-memo') => voiceRooms({ botToken: 'tok', guildId, categoryId: '1', fetch: net.fetch, now: () => clock, log: m => nlogs.push(m) })

  assert.equal((await call()).length, 4)
  clock += 59_999
  reply = () => json(200, [])
  assert.equal((await call()).length, 4, '1분 안에는 기억한 목록')
  assert.equal(net.discord.length, 2, '채널 목록 + 서버 정보(잠수 채널)')
  clock += 1
  assert.deepEqual(await call(), [], '1분이 지나면 다시 부른다')
  assert.equal(net.discord.length, 4)

  reply = () => json(401, { message: '401: Unauthorized', code: 0 })
  assert.deepEqual(await call('g-401'), [])
  assert.ok(nlogs.some(l => l.includes('401')), nlogs.join('\n'))
  clock += 30_000
  reply = () => json(200, CHANNELS)
  assert.deepEqual(await call('g-401'), [], '401 뒤 1분은 디스코드를 다시 부르지 않는다(틀린 요청이 쌓이면 Cloudflare 가 막는다)')
  assert.equal(net.discord.length, 6)

  reply = () => { throw new TypeError('fetch failed') }
  assert.deepEqual(await call('g-down'), [])
  reply = () => json(200, CHANNELS)
  assert.equal((await call('g-down')).length, 4, '연결 실패는 기억하지 않아 다음 팀 만들 때 다시 부른다')

  reply = () => json(200, { message: 'not a list' })
  clock += 60_000
  assert.deepEqual(await call('g-down'), [], '목록이 아닌 응답')
  assert.ok(!nlogs.join('\n').includes('tok'), '봇 토큰은 로그에 없다')
})

// ---------------------------------------------------------------- 알림 (웹훅 payload)

const POS = ['', 'PG', 'SG', 'SF', 'PF', 'C']
const charName = id => `${POS[PLAYERS.get(id).pos]} ${PLAYERS.get(id).name}`

test('알림: 방 마이크 3단계 · 멤버 줄(이름 · 티어 · 대표 캐릭터 · 마이크 O/X) · 모집 완료만 파티원 멘션 · 이탈 · 해제', async () => {
  const net = fakeNet(), pending = []
  const n = createNotifier({ webhookUrl: 'https://hook.test/n', siteUrl: SITE, guildId: GUILD, players: PLAYERS, modes: CFG.modes, fetch: net.fetch, waitUntil: p => pending.push(p), log })
  const mem = (userId, name, o = {}) => ({ userId, name, mic: true, entries: [entry({ nick: name })], leader: false, joinedAt: 0, ...o })
  const A = mem('111111111111111111', 'Bono<@1>', { leader: true, entries: [entry({ nick: '보노_*' }), entry({ char: 'klfd' })] })
  const B = mem('22222222222222222222', '@everyone', { mic: false, entries: [entry({ tier: '전성기', char: 'sga' })] })
  const C = mem('33333333333333333', 'c')
  const team = (members, room = {}, tactic = { preset: 'high-low', name: '하이-로우', board: null }) => ({
    id: 'AbCdEfGh', room: { ...ROOM, ...room }, tactic, voice: { id: '11', name: '음성 4' }, status: 'open', size: 3, createdAt: 0, expiresAt: TTL, members,
  })
  n.teamCreated(team([A], { title: '빡겜 *3판*만', mode: 'serious', memo: '디코 필수\n<@123> - 매너' }))
  n.memberJoined(team([A, B], { mic: 'listen' }), B.userId, 2)
  n.memberJoined(team([A, B, C], { mic: 'off' }), C.userId, 3)
  n.memberJoined(team([A, B, C]), B.userId, 2)   // 다시 읽은 뷰에 뒤이은 가입이 섞여도 인원은 RPC 가 센 count 로 — 완료가 두 번 안 간다
  n.memberLeft(team([A, B]), C, 'leave')
  n.memberLeft(team([A]), B, 'kick')
  n.memberLeft(team([A]), B, 'move')
  for (const why of ['disband', 'leader', 'move', 'admin']) n.teamDisbanded(team([A, B], {}, { preset: null, name: '', board: null }), why)
  while (pending.length) await Promise.all(pending.splice(0))

  const sent = net.hooks.map(h => h.body)
  assert.equal(sent.length, 11)
  for (const h of net.hooks) {
    assert.match(h.url, /^\/n\?wait=true$/)
    assert.match(h.headers['user-agent'], /^DiscordBot \(/)
    assert.equal(h.body.username, 'NBA 덩크 시티 팀원모집')
  }
  const full = sent[2]
  sent.forEach((b, i) => i !== 2 && assert.deepEqual([b.allowed_mentions, b.content], [{ parse: [] }, undefined], `${i}: 모집 완료 말고는 멘션 없음`))
  assert.deepEqual(full.allowed_mentions, { users: [A.userId, B.userId, C.userId] }, '멘션 대상 = 파티원 ID(문자열)만')
  assert.equal(full.content, `<@${A.userId}> <@${B.userId}> <@${C.userId}>`)

  const lineA = `**Bono\\<\\@1\\>** (골드) · PG 라멜로 볼 외 1개 · 마이크 O`
  const lineB = `**\\@everyone** (전성기) · ${charName('sga')} · 마이크 X`
  const lineC = `**c** (골드) · PG 라멜로 볼 · 마이크 O`
  const [e1, e2, e3, e4, l1, l2, l3, d1, d2, d3, d4] = sent.map(b => b.embeds[0])
  assert.equal(e1.title, '🏀 팀원 모집 시작 · 빡겜 3판만', '제목은 방 제목 우선 · 이스케이프 대신 마크다운 기호를 뺀다')
  assert.equal(e1.url, `${SITE}/recruit/?t=AbCdEfGh`)
  assert.equal(e1.color, 0xf5a623)
  assert.equal(e1.description, `🎙️ 마이크 필수 · 빡겜 · 전술 하이\\-로우\n\n${lineA}\n\n모집 1/3`)
  assert.deepEqual(e1.fields, [
    { name: '음성채널', value: `<#11>\n[바로 들어가기](https://discord.com/channels/${GUILD}/11)` }, { name: '메모', value: '디코 필수\n\\<\\@123\\> \\- 매너' },
  ])
  assert.deepEqual(e1.thumbnail, { url: `${SITE}/assets/players/bl.png` })

  assert.deepEqual([e2.title, e2.color, e2.description], ['✅ 팀원 합류 · 하이-로우 (2/3)', 0x4d9eff, `🎧 듣코가능 · 즐겜 · 전술 하이\\-로우\n\n${lineB}`])
  assert.deepEqual(e2.fields, [], '메모가 없으면 메모 필드도 없다')
  assert.deepEqual([e3.title, e3.color], ['🎉 모집 완료 · 하이-로우', 0x35c6a7])
  assert.equal(e3.description, `🔇 마이크 필요없음 · 즐겜 · 전술 하이\\-로우\n\n${lineA}\n${lineB}\n${lineC}`)
  assert.ok(!/(^|[^\\])[<@]/.test(e3.description), '멘션이 될 수 있는 < @ 는 설명에서 전부 이스케이프')
  assert.deepEqual(e3.fields, [{ name: '음성채널', value: `<#11> 로 모여주세요\n[바로 들어가기](https://discord.com/channels/${GUILD}/11)` }])
  assert.equal(e4.title, '✅ 팀원 합류 · 하이-로우 (2/3)')

  assert.deepEqual([l1.title, l1.color, l1.description], ['👋 팀원 이탈 · 하이-로우 (2/3)', 0x8a94a6, `🎙️ 마이크 필수 · 즐겜 · 전술 하이\\-로우\n\n${lineC}\n팀에서 나갔어요`])
  assert.deepEqual([l2.title, l2.description.split('\n').at(-1)], ['👋 팀원 이탈 · 하이-로우 (1/3)', '팀장이 내보냈어요'])
  assert.equal(l3.description.split('\n').at(-1), '다른 팀으로 옮겼어요')
  assert.deepEqual([d1.title, d1.color, d1.description], ['🛑 팀 해제 · 전술 자유', 0xe5534b, '🎙️ 마이크 필수 · 즐겜 · 전술 자유\n\n팀장이 팀을 해제했어요'])
  assert.deepEqual([d2, d3, d4].map(d => d.description.split('\n\n')[1]), ['팀장이 나가서 팀이 해제됐어요', '팀장이 다른 팀으로 옮겨 팀이 해제됐어요', '관리자가 팀을 해제했어요'])
})

test('알림: 음성채널 없음 문구 · 웹훅 429 는 한 번 기다렸다 재시도(30초 넘게 기다리라면 버림) · 404 면 끈다 · 로그에 URL 없음', async () => {
  const net = fakeNet(), nlogs = [], pending = []
  const n = createNotifier({
    webhookUrl: 'https://hook.test/notify', siteUrl: SITE, guildId: GUILD, players: PLAYERS, modes: CFG.modes,
    fetch: net.fetch, waitUntil: p => pending.push(p), log: m => nlogs.push(m),
  })
  const idle = async () => { while (pending.length) await Promise.all(pending.splice(0)) }
  const sent = () => net.hooks.map(h => h.body)
  const team = (name = '', room = {}) => ({
    id: 'AbCdEfGh', room: { ...ROOM, ...room }, tactic: { preset: null, name, board: null },
    voice: null, status: 'open', size: 3, createdAt: 0, expiresAt: TTL,
    members: [{ userId: '111111111111111111', name: 'solo', mic: false, entries: [entry()], leader: true, joinedAt: 0 }],
  })

  let first = true
  net.reply = () => first ? (first = false, [429, { retry_after: 0.05 }]) : [204]
  n.teamCreated(team())
  await idle()
  assert.equal(sent().length, 2)
  assert.deepEqual(sent()[0], sent()[1])
  assert.equal(sent()[0].embeds[0].title, '🏀 팀원 모집 시작 · 전술 자유')
  assert.deepEqual(sent()[0].embeds[0].fields, [{ name: '음성채널', value: '빈 음성채널이 없어요 — 자유롭게 모여주세요' }])
  assert.equal(sent()[0].embeds[0].description, '🎙️ 마이크 필수 · 즐겜 · 전술 자유\n\n**solo** (골드) · PG 라멜로 볼 · 마이크 X\n\n모집 1/3')

  // retry_after 도 Retry-After 헤더도 없는 429 → 1초 쉬고 재시도 · 방 제목이 없으면 보드 이름, 마크다운 기호는 제목에서 뺀다
  first = true
  net.reply = () => first ? (first = false, [429, {}]) : [204]
  let at = Date.now()
  n.teamCreated(team('**우리_전술** <@1>', { title: '*_*' }))
  await idle()
  assert.ok(Date.now() - at >= 900, `재시도까지 ${Date.now() - at}ms`)
  assert.equal(sent().length, 4)
  assert.equal(sent()[3].embeds[0].title, '🏀 팀원 모집 시작 · 우리전술 1')
  assert.ok(sent()[3].embeds[0].description.startsWith('🎙️ 마이크 필수 · 즐겜 · 전술 \\*\\*우리\\_전술\\*\\* \\<\\@1\\>\n\n'))

  // 한 시간 기다리라는 429 → 기다리지 않고 그 알림만 버린다(큐가 막히지 않는다)
  first = true
  net.reply = () => first ? (first = false, [429, { retry_after: 3600, global: true }]) : [204]
  at = Date.now()
  n.teamCreated(team())
  n.teamCreated(team('다음 알림'))
  await idle()
  assert.ok(Date.now() - at < 2000, `큐가 ${Date.now() - at}ms 막혔다`)
  assert.deepEqual(sent().slice(4).map(b => b.embeds[0].title), ['🏀 팀원 모집 시작 · 전술 자유', '🏀 팀원 모집 시작 · 다음 알림'], '버린 알림은 재시도하지 않는다')
  assert.ok(nlogs.some(l => l.includes('3600')), nlogs.join('\n'))

  net.reply = () => [404, { message: 'Unknown Webhook' }]
  n.teamCreated(team())
  await idle()
  n.teamCreated(team())
  await idle()
  assert.equal(sent().length, 7, '404 뒤로는 보내지 않는다')
  assert.ok(nlogs.some(l => l.includes('404')))

  // Deno 의 fetch 오류 문구는 요청 URL 을 통째로 싣는다 — 웹훅 토큰 · 봇 채널 주소가 로그에 남지 않게
  const deno = async url => { throw new TypeError(`error sending request for url (${url}): client error (Connect): dns error: failed`) }
  const dlogs = [], dpending = []
  const leak = createNotifier({
    webhookUrl: 'https://hook.test/api/webhooks/1/SECRET_HOOK_TOKEN', siteUrl: SITE, guildId: GUILD, players: PLAYERS, modes: CFG.modes,
    fetch: deno, waitUntil: p => dpending.push(p), log: m => dlogs.push(m),
  })
  leak.teamCreated(team())
  await Promise.all(dpending)
  assert.deepEqual(await voiceRooms({ botToken: 'tok', guildId: 'g-deno', fetch: deno, now: () => 0, log: m => dlogs.push(m) }), [])
  assert.deepEqual(dlogs, [
    '디스코드 웹훅 오류: error sending request for url (<url>): client error (Connect): dns error: failed',
    '디스코드 채널 목록 오류: error sending request for url (<url>): client error (Connect): dns error: failed',
  ])
})

// ---------------------------------------------------------------- 신원 (DB 없이)

test('웹 신원: Auth(/auth/v1/user)로 토큰 확인 · 디스코드 ID 는 identities 에서만(user_metadata 무시) · 이름 고르기 · 60초 기억', async () => {
  let clock = 1_000_000
  const { api, net } = start({ db: FAKE_DB, now: () => clock })
  const id = uid()
  // 봇 헤더를 같이 보내도 웹 토큰이면 Auth 의 신원만 쓴다
  const r = await api('GET', '/api/me', undefined, { as: web(id), headers: { 'x-discord-user': '99999999999999999', 'x-discord-admin': '1' } })
  assert.deepEqual([r.status, r.body], [200, { user: { id, name: `웹${id.slice(-4)}` }, profile: null, teamId: null, admin: false }])
  const [call] = net.auth
  assert.equal(call.url, 'http://db.test/auth/v1/user')
  assert.deepEqual([call.headers.apikey, call.headers.authorization], [PUB, `Bearer web.${id}`])
  assert.ok(call.signal instanceof AbortSignal)

  // SUPABASE_AUTH_URL 이 있으면 로그인 확인만 거기로(로컬 compose → 클라우드 Auth), DB 는 그대로 SUPABASE_URL
  const other = start({ db: FAKE_DB, now: () => clock, env: { SUPABASE_AUTH_URL: 'https://auth.test/' } })
  assert.equal((await other.api('GET', '/api/me', undefined, { as: web(id) })).status, 200)
  assert.equal(other.net.auth[0].url, 'https://auth.test/auth/v1/user')

  // 같은 토큰은 60초 기억(sha256 키) — 지나면 다시 묻는다 · 다른 토큰은 따로
  await api('GET', '/api/me', undefined, { as: web(id) })
  clock += 59_999
  await api('GET', '/api/me', undefined, { as: web(id) })
  assert.equal(net.auth.length, 1)
  clock += 1
  await api('GET', '/api/me', undefined, { as: web(id) })
  assert.equal(net.auth.length, 2)
  await api('GET', '/api/me', undefined, { as: web(id, '다른 토큰') })
  assert.equal(net.auth.length, 3)

  const user = async (body, status = 200) => {
    net.authReply = () => json(status, body)
    return api('GET', '/api/me', undefined, { as: web(uid()) })
  }
  const name = async data => (await user(authUser('12345678901234567', { data }))).body.user.name
  assert.equal(await name({ custom_claims: { global_name: ' 전역 ' }, full_name: 'full', name: 'name' }), '전역')
  assert.equal(await name({ full_name: 'full', name: 'name' }), 'full')
  assert.equal(await name({ name: 'name' }), 'name')
  assert.equal(await name({}), 'Discord 사용자')
  assert.equal(await name({ full_name: '   ', name: ['x'] }), 'Discord 사용자')
  assert.equal(await name({ name: `줄${ctrl(10)}바꿈` }), '줄바꿈')
  assert.equal(await name({ name: '가'.repeat(81) }), '가'.repeat(80), '80자로 자른다')
  assert.equal((await user(authUser('12345678901234567890'))).body.user.id, '12345678901234567890', '20자리 ID 도 문자열 그대로')

  // 디스코드 신원이 없으면 401 — user_metadata 의 provider_id · 이름은 믿지 않는다
  const u = authUser('12345678901234567')
  for (const [body, why] of [
    [{ ...u, identities: [{ ...u.identities[0], provider: 'google' }] }, '구글 계정뿐'],
    [{ ...u, identities: [] }, '신원 없음'],
    [{ ...u, identities: undefined }, 'identities 없음'],
    [{ ...u, identities: [{ ...u.identities[0], id: 12345678901234567 }] }, '숫자 ID'],
    [{ ...u, identities: [{ ...u.identities[0], id: 'abc' }] }, '이상한 ID'],
  ]) assert.deepEqual([(await user(body)).status, (await user(body)).body], [401, LOGIN], why)

  // Auth 가 401 · 403 = 로그인 필요, 5xx · 연결 실패 · 이상한 응답 = 503. 실패는 기억하지 않는다
  assert.deepEqual([(await user({ msg: 'expired' }, 401)).status, (await user({ msg: 'bad_jwt' }, 403)).status], [401, 401])
  for (const [reply, why] of [
    [() => json(500, {}), '500'], [() => json(404, {}), '404(로컬 compose 처럼 Auth 가 없음)'], [() => { throw new TypeError('fetch failed http://db.test/auth') }, '연결 실패'],
    [() => new Response('<html>', { status: 200 }), 'JSON 아님'], [() => json(200, null), 'null'],
  ]) {
    net.authReply = reply
    const who = web(uid()), before = net.auth.length
    assert.deepEqual([(await api('GET', '/api/me', undefined, { as: who })).body, (await api('GET', '/api/me', undefined, { as: who })).body], [AUTH_DOWN, AUTH_DOWN], why)
    assert.equal(net.auth.length, before + 2, `${why}: 실패는 기억하지 않는다`)
  }

  // 인증 헤더가 없거나 모양이 틀리면 Auth 를 부르지 않고 401
  const calls = net.auth.length
  for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: 'Bearer' }, { authorization: 'Bearer a b' }, { authorization: 'Token web.1' }]) {
    const r2 = await api('GET', '/api/me', undefined, { headers })
    assert.deepEqual([r2.status, r2.body], [401, LOGIN], JSON.stringify(headers))
  }
  assert.equal(net.auth.length, calls)
})

test('웹 신원: 카카오만 있으면 k<회원번호> · 이름은 user_metadata.nickname(없거나 링크면 기본값) · 디스코드도 있으면 디스코드 ID', async () => {
  const { api, net } = start({ db: FAKE_DB })
  const kakao = (id, meta) => ({ id: 'aaaaaaaa-0000-4000-8000-000000000001', user_metadata: meta, identities: [{ id, provider: 'kakao', identity_data: { name: '실명' } }] })
  const user = async body => { net.authReply = () => json(200, body); return api('GET', '/api/me', undefined, { as: web(uid()) }) }
  assert.deepEqual((await user(kakao('4321', { nickname: ' 보노 ' }))).body.user, { id: 'k4321', name: '보노' })
  assert.equal((await user(kakao('4321', {}))).body.user.name, '카카오 사용자', '카카오 닉네임(대개 실명)은 쓰지 않는다')
  assert.equal((await user(kakao('4321', { nickname: 'discord.gg/x' }))).body.user.name, '카카오 사용자')
  assert.equal((await user(kakao('4321', { nickname: '가'.repeat(40) }))).body.user.name, '가'.repeat(32))
  const both = authUser('12345678901234567')
  both.identities.push(kakao('4321').identities[0])
  assert.equal((await user(both)).body.user.id, '12345678901234567', '디스코드에 카카오를 연결해도 디스코드 ID')
  for (const id of ['abc', 4321, '1'.repeat(21)]) assert.equal((await user(kakao(id, {}))).status, 401, String(id))
})

test('카카오 연결 해제: 디스코드에 붙인 카카오만 · Auth 신원 삭제(본인 토큰) → 카카오 연결 끊기(어드민 키) · 토큰 기억을 지운다', async () => {
  const { api, net } = start({ db: FAKE_DB, env: { KAKAO_ADMIN_KEY: 'kakao-admin' } })
  const id = uid(), KI = '20000000-0000-4000-8000-000000000000', kakao = { identity_id: KI, id: '4321', provider: 'kakao', identity_data: {} }
  let n = 0
  // 같은 토큰은 60초 기억하니 응답을 바꿀 때마다 토큰도 바꾼다
  const unlink = async (body, extra) => { net.authReply = () => json(200, body); return api('DELETE', '/api/me/kakao', undefined, { as: web(id, `t${++n}`), ...extra }) }
  const both = () => { const u = authUser(id); u.identities.push(kakao); return u }

  assert.deepEqual((await unlink(authUser(id))).body, { error: '연결된 카카오 로그인이 없어요' })
  assert.equal((await unlink({ id: fakeUuid(id), user_metadata: {}, identities: [kakao] })).status, 400, '카카오로만 로그인한 계정은 탈퇴로')
  assert.equal((await api('DELETE', '/api/me/kakao', undefined, { as: bot(id) })).status, 400, '봇은 로그인 정보가 없다')
  assert.equal(net.out.length, 0)

  const r = await unlink(both())
  assert.deepEqual([r.status, r.body], [200, { ok: true }])
  const [gone, kak] = net.out
  assert.deepEqual([gone.method, gone.url, gone.headers], ['DELETE', `http://db.test/auth/v1/user/identities/${KI}`, { apikey: PUB, authorization: `Bearer web.${id}.t${n}` }])
  assert.deepEqual([kak.method, kak.url, kak.headers, kak.body], ['POST', 'https://kapi.kakao.com/v1/user/unlink', { authorization: 'KakaoAK kakao-admin' }, 'target_id_type=user_id&target_id=4321'])
  const calls = net.auth.length
  await api('GET', '/api/me', undefined, { as: web(id, `t${n}`) })
  assert.equal(net.auth.length, calls + 1, '해제한 토큰은 기억에서 지워 다음 요청이 Auth 에 다시 묻는다')

  // Auth 가 거절하면 503 이고 카카오 쪽은 안 끊는다 · 이미 없으면(404) 그대로 성공
  net.out.length = 0
  net.outReply = () => [422, { msg: 'single_identity_not_deletable' }]
  assert.deepEqual((await unlink(both())).body, { error: '카카오 연결 해제에 실패했어요. 잠시 뒤에 다시 시도해 주세요' })
  assert.equal(net.out.length, 1)
  net.outReply = () => [404, {}]
  assert.equal((await unlink(both())).status, 200)

  // 어드민 키가 없으면 카카오 연결 끊기는 건너뛰고(로그) 해제는 된다
  const other = start({ db: FAKE_DB })
  other.net.authReply = () => json(200, both())
  assert.equal((await other.api('DELETE', '/api/me/kakao', undefined, { as: web(id) })).status, 200)
  assert.deepEqual(other.net.out.map(c => c.url), [`http://db.test/auth/v1/user/identities/${KI}`])
  assert.ok(logs.includes('KAKAO_ADMIN_KEY 가 없어 카카오 연결 끊기를 건너뜁니다'))
})

test('웹 신원: 서버 별명이 있으면 그것을 이름으로(없거나 서버 밖이면 계정 이름) · 10분 기억 · 봇은 안 부른다', async () => {
  let clock = 1_000_000
  const id = uid(), seen = []
  const member = (u) => {
    seen.push(u.pathname)
    return u.pathname.endsWith(`/members/${id}`)
      ? json(200, { nick: '  길드별명 ', user: { global_name: '계정이름' } })
      : json(404, { message: 'Unknown Member' })
  }
  const { api } = start({ db: FAKE_DB, now: () => clock, env: { DISCORD_BOT_TOKEN: 'tok' }, channels: member })
  const name = async (as, app = api) => (await app('GET', '/api/me', undefined, { as })).body.user.name

  assert.equal(await name(web(id)), '길드별명', '앞뒤 공백은 자른다')
  assert.deepEqual(seen, [`/api/v10/guilds/${GUILD}/members/${id}`])

  // 같은 워커에서 10분은 다시 안 부른다(토큰 기억 60초와 별개 — 토큰을 바꿔서 확인한다)
  clock += 5 * 60_000
  assert.equal(await name(web(id, '계정이름')), '길드별명')
  assert.equal(seen.length, 1, '10분 안에는 디스코드를 다시 안 부른다')
  clock += 6 * 60_000
  assert.equal(await name(web(id, '계정이름')), '길드별명')
  assert.equal(seen.length, 2, '10분이 지나면 다시 본다')

  // 서버에 없는 사람(404) · 봇 토큰이 없는 서버는 계정 이름 그대로
  const outsider = uid()
  assert.equal(await name(web(outsider, '바깥사람')), '바깥사람')
  const noBot = start({ db: FAKE_DB, now: () => clock, channels: member })
  assert.equal(await name(web(uid(), '토큰없음'), noBot.api), '토큰없음')

  // 봇 신원은 헤더 이름(=봇이 보낸 서버 별명)을 그대로 쓴다 — 디스코드를 부르지 않는다
  const before = seen.length
  assert.equal(await name(bot(id, '봇이 준 별명')), '봇이 준 별명')
  assert.equal(seen.length, before, '봇 요청은 디스코드를 안 부른다')
})

test('웹 신원: 기억은 500개까지(넘치면 비움) · publishable key 고르기 · 키가 없으면 Auth 를 안 부르고 503 · health 의 login', async () => {
  const app = start({ db: FAKE_DB, now: () => 0 })
  const first = web(uid())
  await app.api('GET', '/api/me', undefined, { as: first })
  for (let i = 0; i < 499; i++) await app.api('GET', '/api/me', undefined, { as: web(uid()) })
  await app.api('GET', '/api/me', undefined, { as: first })
  assert.equal(app.net.auth.length, 500, '500개까지는 기억')
  await app.api('GET', '/api/me', undefined, { as: web(uid()) })   // 501번째 → 비우고 넣는다
  await app.api('GET', '/api/me', undefined, { as: first })
  assert.equal(app.net.auth.length, 502)

  const keys = start({ db: FAKE_DB, env: { SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: 'sb_publishable_keys' }), SUPABASE_PUBLISHABLE_KEY: 'fallback' } })
  await keys.api('GET', '/api/me', undefined, { as: web(uid()) })
  assert.equal(keys.net.auth[0].headers.apikey, 'sb_publishable_keys', 'SUPABASE_PUBLISHABLE_KEYS 의 default 가 먼저')
  assert.deepEqual((await keys.api('GET', '/api/health')).body, { ok: true, voice: false, login: true })

  const none = start({ db: FAKE_DB, env: { SUPABASE_PUBLISHABLE_KEY: '' }, log: () => {} })
  const r = await none.api('GET', '/api/me', undefined, { as: web(uid()) })
  assert.deepEqual([r.status, r.body, none.net.auth.length], [503, AUTH_DOWN, 0])
  assert.deepEqual((await none.api('GET', '/api/health')).body, { ok: true, voice: false, login: false })
  const botOnly = await none.api('GET', '/api/me', undefined, { as: bot(uid()) })
  assert.equal(botOnly.status, 200, '웹 로그인이 꺼져도 봇은 된다')
})

test('봇 신원: 봇 키(32자 이상 · timingSafeEqual) + X-Discord-User(17~20자리) + X-Discord-Name(퍼센트 인코딩) · Auth 는 안 부른다', async () => {
  const { api, net } = start({ db: FAKE_DB })
  const id = uid()
  const ok = await api('GET', '/api/me', undefined, { as: bot(id, '  보노 🏀 봇  ') })
  assert.deepEqual([ok.status, ok.body], [200, { user: { id, name: '보노 🏀 봇' }, profile: null, teamId: null, admin: false }], '디코드 · 앞뒤 공백 자르기')
  assert.equal((await api('GET', '/api/me', undefined, { as: bot('12345678901234567') })).status, 200, '17자리')
  assert.equal((await api('GET', '/api/me', undefined, { as: bot('99999999999999999999') })).body.user.id, '99999999999999999999', '20자리 — 정밀도 손실 없이 문자열')
  assert.equal((await api('GET', '/api/me', undefined, { as: bot(id, '가'.repeat(80)) })).status, 200, '이름 80자')
  assert.equal((await api('GET', '/api/me', undefined, { as: { ...bot(id), authorization: `bot ${BOT_KEY}` } })).status, 200, 'Bot 은 대소문자 무시')

  for (const [as, why] of [
    [{ ...bot(id), authorization: `Bot ${BOT_KEY.slice(0, -1)}x` }, '같은 길이 틀린 키'],
    [{ ...bot(id), authorization: `Bot ${BOT_KEY}x` }, '더 긴 키'],
    [{ ...bot(id), authorization: 'Bot short' }, '짧은 키'],
    [{ ...bot(id), authorization: `Bearer ${BOT_KEY}` }, '봇 키를 Bearer 로(가짜 Auth 가 거절)'],
  ]) assert.deepEqual([(await api('GET', '/api/me', undefined, { as })).status, (await api('GET', '/api/me', undefined, { as })).body], [401, LOGIN], why)
  // 서버 키가 32자보다 짧거나 없으면 봇 인증을 끈다 — 헤더가 그 키와 똑같아도 401
  for (const TNAB_BOT_KEY of ['a'.repeat(31), '']) {
    const off = start({ db: FAKE_DB, env: { TNAB_BOT_KEY } })
    const r = await off.api('GET', '/api/me', undefined, { as: { ...bot(id), authorization: `Bot ${TNAB_BOT_KEY || 'x'}` } })
    assert.deepEqual([r.status, r.body], [401, LOGIN], `서버 키 ${TNAB_BOT_KEY.length}자`)
  }

  for (const [headers, why] of [
    [{ 'x-discord-user': '1234567890123456' }, '16자리'], [{ 'x-discord-user': '123456789012345678901' }, '21자리'], [{ 'x-discord-user': '12345678901234567a' }, '문자'],
    [{ 'x-discord-user': '' }, '빈 값'], [{ 'x-discord-user': '-12345678901234567' }, '음수'], [{ 'x-discord-user': '1.2345678901234567e17' }, '지수 표기'],
  ]) {
    const r = await api('GET', '/api/me', undefined, { as: bot(id), headers })
    assert.deepEqual([r.status, r.body], [400, { error: '디스코드 사용자 ID 가 잘못됐어요' }], why)
  }
  for (const [name, why] of [['%E0%A4%A', '깨진 퍼센트 인코딩'], ['', '빈 이름'], ['%20%20', '공백뿐'], [encodeURIComponent('가'.repeat(81)), '81자'], ['a%0Ab', '줄바꿈'], ['a%00b', 'NUL']]) {
    const r = await api('GET', '/api/me', undefined, { as: { ...bot(id), 'x-discord-name': name } })
    assert.deepEqual([r.status, r.body], [400, { error: '디스코드 이름이 잘못됐어요' }], why)
  }
  const { 'x-discord-name': _, ...noName } = bot(id)
  assert.equal((await api('GET', '/api/me', undefined, { as: noName })).status, 400, '이름 헤더 없음')
  assert.equal(net.auth.length, 2, 'Auth 는 Bearer 로 보낸 두 번만(실패는 기억하지 않는다)')
})

// ---------------------------------------------------------------- 검증 (DB 없이 — 요청 수 제한 · 프로필 조회만 가짜 DB 가 답한다)

test('검증: 프로필(마이크 O/X · 계정 1~maxEntries 줄) 이 잘못되면 400', async () => {
  const { api } = start({ db: FAKE_DB })
  const as = bot(uid())
  const bad = async (body, why, error) => {
    const r = await api('PUT', '/api/me/profile', body, { as })
    assert.equal(r.status, 400, why)
    assert.equal(typeof r.body.error, 'string', why)
    if (error) assert.equal(r.body.error, error, why)
  }
  const ok = { mic: true, entries: [entry()] }
  assert.notEqual((await api('PUT', '/api/me/profile', { ...ok, entries: [entry({ roles: ['mid', 'allpos'] })] }, { as })).status, 400, '2순위 올포는 된다')
  await bad({ entries: [entry()] }, '마이크 없음', '마이크 사용 여부를 골라 주세요')
  await bad({ ...ok, mic: 'true' }, '마이크 문자열')
  await bad({ ...ok, mic: 1 }, '마이크 숫자')
  await bad({ ...ok, mic: null }, '마이크 null')
  await bad({ ...ok, entries: [entry({ tier: '마스터' })] }, '없는 티어(티어는 안 적어도 되지만 적으면 목록 안에서)')
  await bad({ ...ok, entries: [entry({ char: 'nope' })] }, '없는 캐릭터')
  for (const [roles, why] of [[['x'], '없는 포지션'], [['scorer', 'mid', 'center'], '포지션 3개'], [['mid', 'mid'], '같은 포지션 두 번'], [['allpos', 'mid'], '1순위가 올포면 2순위 없이'], ['scorer', '포지션이 배열 아님']]) await bad({ ...ok, entries: [entry({ roles })] }, why)
  for (const breakthrough of [0, 8, 2.5, '3']) await bad({ ...ok, entries: [entry({ breakthrough })] }, `레벨 ${breakthrough}`)
  await bad({ ...ok, entries: [entry({ char: UPCOMING })] }, '미출시 캐릭터')
  await bad({ ...ok, entries: Array.from({ length: CFG.maxEntries + 1 }, (_, i) => entry({ nick: `n${i}` })) }, `${CFG.maxEntries + 1}개`)
  await bad({ ...ok, entries: [] }, '0개')
  await bad({ ...ok, entries: [entry(), entry()] }, '같은 닉네임·캐릭터 중복')
  await bad({ ...ok, entries: [entry({ nick: 'discord.gg/abc' })] }, '닉네임에 링크')
  await bad({ ...ok, entries: [entry({ nick: 'www.evil.test' })] }, 'www 링크')
  await bad({ ...ok, entries: [entry({ nick: `a${ctrl(7)}b` })] }, '제어문자')
  await bad({ ...ok, entries: [entry({ nick: 'a\nb' })] }, '닉네임 줄바꿈')
  await bad({ ...ok, entries: [entry({ nick: '   ' })] }, '공백뿐인 닉네임')
  await bad({ ...ok, entries: [entry({ nick: 'ㄱ'.repeat(21) })] }, '닉네임 21자')
  await bad({ ...ok, entries: [entry({ nick: ['보노'] })] }, '문자열 아닌 닉네임')
  await bad({ ...ok, entries: [entry({ char: ['bl'] })] }, '배열 캐릭터')
  await bad({ ...ok, entries: [null] }, '계정 줄이 null')
  await bad({ ...ok, entries: 'bl' }, 'entries 가 배열 아님')
  await bad(null, '본문 null')
  await bad([], '배열 본문')
  await bad('{"mic":', '깨진 JSON')
  await bad('', '빈 본문')
  const plain = await api('PUT', '/api/me/profile', JSON.stringify(ok), { as, headers: { 'content-type': 'text/plain' } })
  assert.equal(plain.status, 415)
})

test('검증: 방 설정(제목 · 마이크 필수/듣코가능/필요없음 · 즐겜/빡겜 · 메모) · 전술 · 보드가 잘못되면 400 · 맞으면 프로필 확인(428)까지 간다', async () => {
  const { api } = start({ db: FAKE_DB })
  const as = bot(uid())
  const post = body => api('POST', '/api/teams', body, { as })
  const { mic, ...noMic } = ROOM
  const { mode, ...noMode } = ROOM
  for (const [room, why] of [
    [undefined, '방 설정 없음'], ['fun', '방 설정이 객체 아님'],
    [noMic, '마이크 없음'], [{ ...ROOM, mic: true }, '옛 마이크 boolean'], [{ ...ROOM, mic: false }, '옛 마이크 false'], [{ ...ROOM, mic: 'on' }, '없는 마이크'],
    [{ ...ROOM, mic: ['off'] }, '배열 마이크'], [{ ...ROOM, mic: 'toString' }, '프로토타입 이름 마이크'],
    [noMode, '모드 없음'], [{ ...ROOM, mode: 'hard' }, '없는 모드'], [{ ...ROOM, mode: ['fun'] }, '배열 모드'], [{ ...ROOM, mode: 'toString' }, '프로토타입 이름'],
    [{ ...ROOM, title: 'ㄱ'.repeat(CFG.limits.title + 1) }, '제목 31자'], [{ ...ROOM, title: 'discord.gg/x' }, '제목에 링크'],
    [{ ...ROOM, title: '한 줄\n두 줄' }, '제목 줄바꿈'], [{ ...ROOM, title: 3 }, '제목이 숫자'],
    [{ ...ROOM, memo: 'ㄱ'.repeat(CFG.limits.memo + 1) }, '메모 101자'], [{ ...ROOM, memo: '여기로 https://evil.test' }, '메모에 링크'],
    [{ ...ROOM, memo: '윈도 줄바꿈\r\nx' }, '메모에 \\r'], [{ ...ROOM, memo: `탭${ctrl(9)}문자` }, '메모에 탭'], [{ ...ROOM, memo: ['메모'] }, '배열 메모'],
  ]) {
    const r = await post({ room, tactic: { preset: 'pnr' } })
    assert.equal(r.status, 400, why)
    assert.equal(typeof r.body.error, 'string', why)
  }
  assert.equal((await post({ room: { ...ROOM, mic: 'on' } })).body.error, '마이크 조건을 골라 주세요')

  for (const [tactic, why] of [
    [{ preset: 'nope' }, '없는 프리셋'], [{ preset: ['pnr'] }, '배열 프리셋'], ['pnr', '전술이 객체 아님'],
    [{ board: { tokens: [] }, name: 'x'.repeat(31) }, '전술 이름 31자'], [{ board: { tokens: [] }, name: 'https://x.test' }, '전술 이름에 링크'],
  ]) assert.equal((await post({ room: ROOM, tactic })).status, 400, why)

  const token = boardToken
  for (const [board, why] of [
    [{ tokens: Array.from({ length: 7 }, () => token()) }, '토큰 7개'], [{ tokens: [token({ key: 'x9' })] }, '잘못된 key'], [{ tokens: [token({ key: ['o1'] })] }, '배열 key'],
    [{ tokens: [token({ side: 'mid' })] }, '잘못된 side'], [{ tokens: [token({ label: 'ㄱ'.repeat(21) })] }, '이름표 21자'], [{ tokens: [token({ playerId: 'Bad_ID' })] }, '잘못된 playerId'],
    [{ tokens: [token({ x: '0.5' })] }, '문자열 좌표'], [{ tokens: [token({ y: null })] }, 'null 좌표'],
    [{ tokens: [token({ routes: Array.from({ length: 9 }, () => ({ kind: 'move', pts: [[0, 0], [1, 1]] })) })] }, '동선 9개'],
    [{ tokens: [token({ routes: [{ kind: 'dribble', pts: [[0, 0], [1, 1]] }] })] }, '없는 동선 종류'],
    [{ tokens: [token({ routes: [{ kind: 'pass', pts: [[0, 0]] }] })] }, '점 1개'],
    [{ tokens: [token({ routes: [{ kind: 'pass', pts: Array.from({ length: 81 }, () => [0, 0]) }] })] }, '점 81개'],
    [{ tokens: [token({ routes: [{ kind: 'pass', pts: [[0, 0], [1, 1, 1]] }] })] }, '점 좌표 3개'],
    [{ tokens: [token({ routes: undefined })] }, 'routes 없음'], [{ tokens: 'x' }, 'tokens 가 배열 아님'], [[], '보드가 배열'],
  ]) assert.equal((await post({ room: ROOM, tactic: { board } })).status, 400, why)

  assert.equal((await post('{"room":')).status, 400, '깨진 JSON')
  assert.equal((await post([])).status, 400, '배열 본문')
  assert.equal((await post('')).status, 400, '빈 본문')
  assert.equal((await api('POST', '/api/teams', JSON.stringify({ room: ROOM }), { as, headers: { 'content-type': 'text/plain' } })).status, 415)
  for (const mic of Object.keys(CFG.mics)) {
    const r = await post({ room: { ...ROOM, mic } })
    assert.deepEqual([r.status, r.body], [428, { error: '먼저 프로필을 등록해 주세요' }], `${mic}: 검증을 통과하고 프로필이 없어 428`)
  }
  for (const path of ['/api/teams/AAAAAAAA/members', '/api/teams/quick']) {
    assert.deepEqual((await api('POST', path, undefined, { as })).body, { error: '먼저 프로필을 등록해 주세요' }, path)
  }
})

// ---------------------------------------------------------------- 프로필 (DB)

dbTest('프로필: 저장 · 다시 저장 · /me · 표시 이름은 본인이 고른다(안 보내면 유지 · 디스코드 이름이 바뀌어도 유지) · auth_user_id 는 저장만(응답엔 없음) · 봇 저장은 연결을 안 지운다', async () => {
  let clock = futureBase()
  const { api, net } = start({ now: () => clock })
  const id = uid(), as = web(id)
  assert.deepEqual((await api('GET', '/api/me', undefined, { as })).body, { user: { id, name: `웹${id.slice(-4)}` }, profile: null, teamId: null, admin: false })

  const saved = await api('PUT', '/api/me/profile', {
    mic: false, entries: [{ ...entry({ nick: '  보노 ' }), extra: 1 }, entry({ nick: '😀'.repeat(20), tier: '실버', char: 'klfd' })], name: '  보노보노 ', userId: '1', evil: 1,
  }, { as })
  assert.equal(saved.status, 200)
  assert.deepEqual(Object.keys(saved.body), ['profile'])
  assert.deepEqual(Object.keys(saved.body.profile), PROFILE_KEYS)
  const want = { userId: id, name: '보노보노', mic: false, entries: [entry(), entry({ nick: '😀'.repeat(20), tier: '실버', char: 'klfd' })], updatedAt: clock }
  assert.deepEqual(saved.body.profile, want, '닉네임 · 표시 이름 앞뒤 공백 자르기 · 모르는 필드 버리기')
  const got = await api('GET', '/api/me', undefined, { as })
  assert.deepEqual(got.body, { user: { id, name: `웹${id.slice(-4)}` }, profile: want, teamId: null, admin: false }, 'user.name 은 신원, profile.name 은 본인이 고른 이름')
  let [row] = await rows(`/recruit_profiles?select=*&discord_user_id=eq.${id}`)
  assert.deepEqual([row.auth_user_id, row.discord_name, row.created_at, row.updated_at], [fakeUuid(id), want.name, clock, clock])

  clock += MIN
  const again = await api('PUT', '/api/me/profile', { mic: true, entries: [entry({ char: 'sga' })] }, { as })
  assert.deepEqual(again.body.profile, { ...want, mic: true, entries: [entry({ char: 'sga' })], updatedAt: clock }, '덮어쓴다 — 이름을 안 보내면 저장된 이름 그대로')

  // 디스코드에서 이름을 바꿔도 표시 이름은 그대로다. 서버 별명이 계정 이름과 다를 수 있어 본인이 고른 이름을 지킨다
  const renamed = await api('GET', '/api/me', undefined, { as: web(id, '새 이름') })
  assert.deepEqual([renamed.body.user.name, renamed.body.profile.name], ['새 이름', '보노보노'])
  ;[row] = await rows(`/recruit_profiles?select=*&discord_user_id=eq.${id}`)
  assert.deepEqual([row.discord_name, row.created_at], ['보노보노', clock - MIN])

  // 봇이 저장해도(이름을 안 보낸다) 표시 이름은 그대로, 웹 계정 연결(auth_user_id)도 그대로
  const viaBot = await api('PUT', '/api/me/profile', { mic: false, entries: [entry()] }, { as: bot(id, '봇 이름') })
  assert.equal(viaBot.body.profile.name, '보노보노')
  ;[row] = await rows(`/recruit_profiles?select=*&discord_user_id=eq.${id}`)
  assert.deepEqual([row.auth_user_id, row.discord_name, row.mic], [fakeUuid(id), '보노보노', false])

  assert.equal((await api('GET', '/api/me', undefined, { as: bot(id, '봇 이름') })).body.profile.mic, false, '웹 · 봇이 같은 프로필')

  // 이름 바꾸기 · 형식
  clock += MIN
  assert.equal((await api('PUT', '/api/me/profile', { name: '길드별명', mic: true, entries: [entry()] }, { as })).body.profile.name, '길드별명')
  assert.equal((await api('GET', '/api/me', undefined, { as: bot(id, '봇 이름') })).body.profile.name, '길드별명', '봇도 같은 이름을 본다')
  for (const [name, why] of [[' ', '빈 이름'], ['x'.repeat(33), '33자'], ['http://a.b', '링크'], ['한\n줄', '줄바꿈']]) {
    assert.equal((await api('PUT', '/api/me/profile', { name, mic: true, entries: [entry()] }, { as })).status, 400, why)
  }

  // 같은 웹 계정(auth uuid)이 다른 디스코드 ID 로 옮겨 붙으면 옛 프로필의 연결만 끊는다(unique 충돌 500 대신)
  const other = uid()
  net.authReply = () => json(200, authUser(other, { uuid: fakeUuid(id) }))
  assert.equal((await api('PUT', '/api/me/profile', { mic: true, entries: [entry()] }, { as: web(other, 'relink') })).status, 200)
  const linked = await rows(`/recruit_profiles?select=discord_user_id,auth_user_id&discord_user_id=in.(${id},${other})&order=discord_user_id`)
  assert.deepEqual(linked, [{ discord_user_id: id, auth_user_id: null }, { discord_user_id: other, auth_user_id: fakeUuid(id) }])
})

// ---------------------------------------------------------------- 팀 만들기 · 음성채널 배정

dbTest('팀 만들기: 팀 뷰 모양(팀원 = 프로필) · 방 마이크 3단계 · 끝 방부터 배정, 잡힌 방은 건너뜀, 해제하면 풀림 · 동시에 만들어도 방이 안 겹친다', async () => {
  const { api } = start({ env: BOT })
  const lead = await person(api, { kind: 'bot', name: '팀장 봇', mic: false, entries: [entry(), entry({ char: 'klfd' })] })
  const a = await create(api, lead, { preset: 'pnr' }, { title: '  같이 3판 ', mic: 'listen', mode: 'serious', memo: ' 첫 줄\n둘째 줄 ' })
  assert.equal(a.status, 201)
  assert.deepEqual(Object.keys(a.body), ['team', 'left'])
  assert.equal(a.body.left, null)
  const { team } = a.body
  assert.deepEqual(Object.keys(team), VIEW_KEYS)
  assert.deepEqual(team.room, { title: '같이 3판', mic: 'listen', mode: 'serious', memo: '첫 줄\n둘째 줄' }, '앞뒤 공백만 자르고 줄바꿈은 둔다')
  assert.deepEqual(team.voice, { id: '11', name: '음성 4', url: `https://discord.com/channels/${GUILD}/11` })
  assert.deepEqual([team.status, team.size, team.expiresAt - team.createdAt], ['open', 3, TTL])
  assert.match(team.id, /^[A-Za-z0-9_-]{8}$/)
  assert.deepEqual(team.members.map(m => Object.keys(m)), [MEMBER_KEYS])
  assert.deepEqual(team.members[0], { userId: lead.id, name: '팀장 봇', mic: false, entries: [entry(), entry({ char: 'klfd' })], leader: true, joinedAt: team.createdAt, kind: 'user' })
  assert.equal((await me(api, lead)).body.teamId, team.id)
  assert.deepEqual((await api('GET', `/api/teams/${team.id}`)).body, team)

  // 방 마이크 3단계 — 각각 그대로 저장된다
  const leads = await Promise.all([1, 2, 3, 4].map(() => person(api)))
  const made = []
  for (const [i, mic] of ['required', 'off', 'required', 'listen'].entries()) made.push((await create(api, leads[i], {}, { mic })).body.team)
  assert.deepEqual(made.map(t => t.room.mic), ['required', 'off', 'required', 'listen'])
  assert.deepEqual(made.map(t => t.voice?.id ?? null), ['4', '3', '2', null], '빈 방이 없으면 voice 없이 만든다')

  assert.deepEqual((await teamApi(api, team.id).disband(lead)).body, { ok: true })
  assert.equal((await create(api, await person(api))).body.team.voice.id, '11', '해제한 팀의 방은 다시 배정된다')

  // 동시에 만들어도 같은 방을 두 팀에 주지 않는다(DB 잠금) — 빈 방 4 · 3 을 세 팀이 다툰다
  await teamApi(api, made[0].id).disband(leads[0])
  await teamApi(api, made[1].id).disband(leads[1])
  const racers = await Promise.all([1, 2, 3].map(() => person(api)))
  const rs = await Promise.all(racers.map(p => create(api, p)))
  assert.deepEqual(rs.map(r => r.status), [201, 201, 201])
  assert.deepEqual(rs.map(r => r.body.team.voice?.id ?? '').sort(), ['', '3', '4'])
})

dbTest('팀 만들기: 방 3개에 10팀이 동시에 → 서로 다른 방 3개 + 나머지는 voice null', async () => {
  const { api, net } = start({ env: BOT, channels: CHANNELS.filter(c => ['2', '3', '4'].includes(c.id)) })
  const leads = await Promise.all(Array.from({ length: 10 }, () => person(api)))
  const rs = await Promise.all(leads.map(p => create(api, p)))
  assert.deepEqual(rs.map(r => r.status), Array(10).fill(201))
  const got = rs.map(r => r.body.team.voice?.id ?? null)
  assert.deepEqual(got.filter(Boolean).sort(), ['2', '3', '4'])
  assert.equal(got.filter(v => v === null).length, 7)
  assert.ok(net.discord.length >= 1)
})

dbTest('팀 만들기: 봇이 없거나 디스코드가 실패하면 voice null · health 의 voice 는 봇 설정 여부 · 프로필이 없으면 428', async () => {
  const none = start()
  const broken = start({ env: { ...BOT, DISCORD_GUILD_ID: 'g-broken' }, channels: () => json(403, { message: 'Missing Access', code: 50001 }) })
  const ok = start({ env: BOT })
  assert.equal((await create(none.api, await person(none.api))).body.team.voice, null)
  assert.equal(none.net.discord.length, 0, '봇이 없으면 디스코드를 부르지 않는다')
  const r = await create(broken.api, await person(broken.api))
  assert.deepEqual([r.status, r.body.team.voice], [201, null], '디스코드 오류로 팀 만들기가 실패하지 않는다')
  assert.deepEqual((await none.api('GET', '/api/health')).body, { ok: true, voice: false, login: true })
  assert.deepEqual((await ok.api('GET', '/api/health')).body, { ok: true, voice: true, login: true })

  const nobody = { id: uid() }
  nobody.as = web(nobody.id)
  const no = await create(ok.api, nobody)
  assert.deepEqual([no.status, no.body], [428, { error: '먼저 프로필을 등록해 주세요' }])
  const { team } = (await create(ok.api, await person(ok.api))).body
  assert.equal((await teamApi(ok.api, team.id).join(nobody)).status, 428)
  assert.equal((await quick(ok.api, nobody)).status, 428)
  assert.equal((await teamApi(ok.api, team.id).get()).body.members.length, 1)
})

dbTest('검증(DB): 코드포인트 길이 · 공백 자르기 · 모르는 필드 버리기 · 전술판 보드 허용 필드만, 좌표 반올림·자르기', async () => {
  const { api } = start()
  const p = await person(api)
  const ok = await create(api, p, {}, { title: '😀'.repeat(30), memo: '😀'.repeat(100) })
  assert.equal(ok.status, 201)
  assert.deepEqual([ok.body.team.room.title, ok.body.team.room.memo], ['😀'.repeat(30), '😀'.repeat(100)])
  const trimmed = await api('POST', '/api/teams', { room: { ...ROOM, extra: 'x', title: undefined, memo: null }, tactic: { preset: 'pnr' }, evil: 1 }, { as: p.as })
  assert.deepEqual(trimmed.body.team.room, { title: '', mic: 'required', mode: 'fun', memo: '' })

  const r = await create(api, p, { preset: 'pnr', board: { tokens: [boardToken(), boardToken({ key: 'd1', side: 'def', playerId: null, routes: [] })], extra: 1 }, name: '' })
  assert.equal(r.status, 201)
  assert.deepEqual(r.body.team.tactic, {
    preset: 'pnr', name: '픽 앤 롤',
    board: {
      tokens: [
        { key: 'o1', side: 'off', label: '볼 핸들러', playerId: 'bl', x: 0.123, y: 0.457, routes: [{ kind: 'move', pts: [[0.5, 0.66], [0, 1]] }] },
        { key: 'd1', side: 'def', label: '볼 핸들러', playerId: null, x: 0.123, y: 0.457, routes: [] },
      ],
    },
  })
})

dbTest('팀 정보 수정(팀장만 · 방 설정 통째로 · 전술은 보냈을 때만) · 참가 캐릭터 바꾸기(본인만)', async () => {
  const { api } = start()
  const two = n => [entry({ nick: `본${n}`, char: 'bl' }), entry({ nick: `부${n}`, char: 'bk' })]
  const lead = await person(api, { entries: two('a') }), mate = await person(api, { entries: two('b') })
  const c = await create(api, lead)
  const id = c.body.team.id, T = teamApi(api, id)
  assert.equal((await T.join(mate)).status, 201)
  const put = (who, body, path = '') => api('PUT', `/api/teams/${id}${path}`, body, { as: who.as })

  const room = { title: '바뀐 제목', mic: 'off', mode: 'serious', memo: '둘째 줄\n메모' }
  assert.equal((await put(mate, { room })).status, 403)
  assert.equal((await put(lead, { room: { ...room, mic: 'x' } })).status, 400)
  const e = await put(lead, { room })
  assert.equal(e.status, 200, e.text)
  assert.deepEqual(e.body.team.room, room)
  assert.equal(e.body.team.tactic.preset, 'pnr')                            // 전술을 안 보내면 그대로
  assert.equal(e.body.team.members.length, 2)                               // 팀원 · 음성채널 · 남은 시간은 그대로
  assert.equal(e.body.team.expiresAt, c.body.team.expiresAt)
  assert.equal((await put(lead, { room, tactic: { preset: 'iso' } })).body.team.tactic.name, '아이솔레이션')
  assert.equal((await put(lead, { room, tactic: null })).body.team.tactic.name, '')   // 전술 자유로

  // 캐릭터: 본인만, 프로필에 있는 줄만. 0 으로 되돌릴 수도 있다
  const me = `/members/${mate.id}`
  assert.equal((await put(lead, { entry: 1 }, me)).status, 403)
  assert.equal((await put(mate, { entry: 2 }, me)).status, 400)
  assert.equal((await put(mate, { entry: 1 }, me)).body.team.members[1].entries[0].nick, '부b')
  assert.equal((await put(mate, { entry: 0 }, me)).body.team.members[1].entries[0].nick, '본b')
  assert.equal((await put(lead, { entry: 1 }, `/members/${lead.id}`)).body.team.members[0].entries[0].nick, '부a')
  assert.equal((await put(mate, { entry: 1 }, '/members/1')).status, 403)   // 남의 줄
})

dbTest('팀 전술에 커스텀 전술 번호: 보드와 같이 오면 저장 · 보드 없으면 버림 · 숫자가 아니면 400', async () => {
  const { api } = start()
  const board = { tokens: [boardToken()] }
  const make = async tactic => api('POST', '/api/teams', { room: ROOM, tactic }, { as: (await person(api)).as })
  const a = await make({ preset: 'pnr', board, name: '더블 스크린', custom: 7 })
  assert.equal(a.status, 201, a.text)
  assert.deepEqual([a.body.team.tactic.custom, a.body.team.tactic.name], [7, '더블 스크린'])
  assert.equal((await make({ preset: 'pnr', custom: 7 })).body.team.tactic.custom, undefined)
  for (const bad of ['7', 0, 1.5]) assert.equal((await make({ preset: 'pnr', board, custom: bad })).status, 400, String(bad))
})

dbTest('전술 이름 만들기: 보드면 이름 > 프리셋 이름 > 커스텀 전술, 보드 없으면 프리셋 이름만 · 목록에는 보드 없음', async () => {
  const { api } = start()
  const p = await person(api)
  const name = async tactic => (await create(api, p, tactic)).body.team.tactic
  const board = { tokens: [] }
  assert.deepEqual(await name({ preset: 'pnr' }), { preset: 'pnr', name: '픽 앤 롤', board: null })
  assert.deepEqual(await name({ preset: 'pnr', name: '무시됨' }), { preset: 'pnr', name: '픽 앤 롤', board: null })
  assert.deepEqual(await name({ preset: '', name: '무시됨' }), { preset: null, name: '', board: null })
  assert.deepEqual(await name({}), { preset: null, name: '', board: null })
  assert.deepEqual((await api('POST', '/api/teams', { room: ROOM }, { as: p.as })).body.team.tactic, { preset: null, name: '', board: null }, '전술 생략')
  assert.equal((await name({ board, preset: 'pnr', name: '  우리 전술 ' })).name, '우리 전술')
  assert.equal((await name({ board, preset: 'zone' })).name, '2-1 지역방어')
  assert.equal((await name({ board, name: '' })).name, '커스텀 전술')

  const drawn = { tokens: [{ key: 'o1', side: 'off', label: '', playerId: null, x: 0.5, y: 0.5, routes: [] }] }
  const { id } = (await create(api, p, { preset: 'pnr', board: drawn })).body.team
  const { teams } = (await api('GET', '/api/teams')).body
  assert.deepEqual(teams.map(t => t.id), [id], '1인 1파티 — 만들 때마다 앞 팀은 해제돼 마지막 팀만 남는다')
  assert.deepEqual(Object.keys(teams[0]), VIEW_KEYS)
  assert.deepEqual(teams[0].tactic, { preset: 'pnr', name: '픽 앤 롤' }, '목록에는 보드를 싣지 않는다')
  assert.deepEqual((await api('GET', `/api/teams/${id}`)).body.tactic.board, drawn, '팀 화면에는 그대로')
})

// ---------------------------------------------------------------- 가입 · 빠른 참가 · 1인 1파티

dbTest('가입 → 모집 완료 → 4번째 409 · 같은 팀 다시 409 · 알림(시작 · 합류 · 완료 멘션) · waitUntil', async () => {
  const { api, idle, hooks, pending } = start({ env: BOT })
  const lead = await person(api, { name: 'Bono<@123>' }), a = await person(api, { kind: 'bot', name: 'A 봇', mic: false }), b = await person(api)
  const late = await person(api)
  const { body: { team } } = await create(api, lead, { preset: 'high-low' }, { title: '빡겜 *3판*만', mode: 'serious' })
  assert.ok(pending.length >= 1, '알림은 waitUntil 로 넘긴다(응답 뒤에도 워커가 살아 있게)')
  const tm = teamApi(api, team.id)

  const j1 = await tm.join(a)
  assert.equal(j1.status, 201)
  assert.deepEqual(Object.keys(j1.body), ['team', 'left'])
  assert.deepEqual([j1.body.left, j1.body.team.status, userIds(j1.body.team)], [null, 'open', [lead.id, a.id]])
  assert.deepEqual(j1.body.team.members[1], { userId: a.id, name: 'A 봇', mic: false, entries: j1.body.team.members[1].entries, leader: false, joinedAt: j1.body.team.members[1].joinedAt, kind: 'user' })
  for (const who of [a, lead]) assert.deepEqual([(await tm.join(who)).status, (await tm.join(who)).body], [409, { error: '이미 이 팀에 있어요' }])
  const j2 = await tm.join(b)
  assert.deepEqual([j2.status, j2.body.team.status, userIds(j2.body.team)], [201, 'full', [lead.id, a.id, b.id]])
  const j3 = await tm.join(late)
  assert.deepEqual([j3.status, j3.body], [409, { error: '이미 다 찬 팀이에요' }])
  assert.equal((await me(api, late)).body.teamId, null)

  await idle()
  const [started, joined, full, ...rest] = hooks()
  assert.equal(rest.length, 0, '거절된 가입은 알림이 없다')
  assert.equal(started.embeds[0].title, '🏀 팀원 모집 시작 · 빡겜 3판만')
  assert.ok(started.embeds[0].description.includes('**Bono\\<\\@123\\>** (골드) · PG 라멜로 볼 · 마이크 O'))
  assert.equal(joined.embeds[0].title, '✅ 팀원 합류 · 빡겜 3판만 (2/3)')
  assert.ok(joined.embeds[0].description.endsWith('**A 봇** (골드) · PG 라멜로 볼 · 마이크 X'))
  assert.equal(full.embeds[0].title, '🎉 모집 완료 · 빡겜 3판만')
  assert.deepEqual([full.content, full.allowed_mentions], [`<@${lead.id}> <@${a.id}> <@${b.id}>`, { users: [lead.id, a.id, b.id] }])
  assert.deepEqual([started.allowed_mentions, joined.allowed_mentions], [{ parse: [] }, { parse: [] }])
})

dbTest('빠른 참가: 가장 오래된 모집 중 팀(내 팀 · 다 찬 팀 · 만료 제외) · 없으면 404', async () => {
  let clock = futureBase()
  const { api } = start({ now: () => clock })
  const [l1, l2, l3, a, b, c, d] = await Promise.all(Array.from({ length: 7 }, () => person(api)))
  const t1 = (await create(api, l1)).body.team
  clock += 1000
  const t2 = (await create(api, l2)).body.team
  clock += 1000
  const t3 = (await create(api, l3)).body.team
  await teamApi(api, t1.id).join(a)
  await teamApi(api, t1.id).join(b)   // t1 은 다 참

  const q = await quick(api, c)
  assert.deepEqual([q.status, q.body.team.id, q.body.left], [201, t2.id, null], '다 찬 t1 을 건너뛰고 t2')
  const mine = await quick(api, l2)
  assert.deepEqual([mine.status, mine.body.team.id, mine.body.left], [201, t3.id, { teamId: t2.id, disbanded: true }], '내 팀(t2)은 건너뛰고, 옮기면 내 팀은 해제')
  assert.equal((await teamApi(api, t2.id).get()).status, 404)
  assert.equal((await me(api, c)).body.teamId, null, 't2 가 해제돼 c 도 팀이 없다')

  const q2 = await quick(api, d)
  assert.deepEqual([q2.status, q2.body.team.status, userIds(q2.body.team)], [201, 'full', [l3.id, l2.id, d.id]])
  const none = await quick(api, c)
  assert.deepEqual([none.status, none.body], [404, { error: '참가할 수 있는 모집 중인 팀이 없어요' }])
  clock = t3.expiresAt
  const l4 = await person(api)
  clock += 1
  await create(api, l4)   // 만료 뒤에 만든 팀만 남는다
  assert.equal((await quick(api, c)).body.team.members[0].userId, l4.id)
})

dbTest('서브 캐릭터로 만들기 · 가입: 그 줄이 팀에서 맨 앞(entries[0]) · 없는 줄은 400 · 안 보내면 대표 · 프로필에서 그 줄이 빠지면 대표로', async () => {
  const { api, idle, hooks } = start()
  const two = n => [entry({ nick: `본${n}`, char: 'bl' }), entry({ nick: `부${n}`, char: 'bk', tier: '다이아' })]
  const lead = await person(api, { entries: two('a') }), mate = await person(api, { entries: two('b') }), plain = await person(api)

  const c = await api('POST', '/api/teams', { room: ROOM, tactic: { preset: 'pnr' }, entry: 1 }, { as: lead.as })
  assert.equal(c.status, 201, c.text)
  assert.deepEqual(c.body.team.members[0].entries.map(e => e.char), ['bk', 'bl'])
  const T = teamApi(api, c.body.team.id)

  for (const bad of [2, -1, 1.5, '1']) {
    const r = await api('POST', `/api/teams/${c.body.team.id}/members`, { entry: bad }, { as: mate.as })
    assert.deepEqual([r.status, r.body.error], [400, '참가할 캐릭터를 다시 골라 주세요'], String(bad))
  }
  assert.equal((await api('POST', `/api/teams/${c.body.team.id}/members`, { entry: 1 }, { as: plain.as })).status, 400)   // 한 줄짜리 프로필
  const j = await api('POST', `/api/teams/${c.body.team.id}/members`, { entry: 1 }, { as: mate.as })
  assert.equal(j.status, 201, j.text)
  assert.equal((await T.join(plain)).status, 201)   // 본문 없이 = 대표
  const team = (await T.get()).body
  assert.deepEqual(team.members.map(m => m.entries[0].nick), ['부a', '부b', `n${plain.id.slice(-5)}`])
  await idle()
  const [started, joined] = hooks().map(x => x.embeds[0].description)
  assert.match(started, /\(다이아\) · SG 데빈 부커/)   // 알림도 고른 캐릭터로 — 모집 시작(팀장) · 합류(팀원)
  assert.match(joined, /\(다이아\) · SG 데빈 부커/)

  // 프로필에서 부계정 줄을 지우면 그 파티에서는 대표로 보인다
  assert.equal((await api('PUT', '/api/me/profile', { mic: true, entries: two('b').slice(0, 1) }, { as: mate.as })).status, 200)
  assert.equal((await T.get()).body.members[1].entries[0].nick, '본b')
})

dbTest('1인 1파티: 팀원이 다른 팀에 가입하거나 팀을 만들면 기존 팀에서만 빠진다(left · 이탈 알림)', async () => {
  const { api, idle, hooks } = start()
  const l1 = await person(api), l2 = await person(api, { kind: 'bot' }), a = await person(api), b = await person(api, { kind: 'bot' })
  const t1 = (await create(api, l1, { preset: 'pnr' })).body.team
  const t2 = (await create(api, l2, { preset: 'zone' })).body.team
  await teamApi(api, t1.id).join(a)
  await teamApi(api, t1.id).join(b)

  const moved = await teamApi(api, t2.id).join(a)
  assert.deepEqual([moved.status, moved.body.left, userIds(moved.body.team)], [201, { teamId: t1.id, disbanded: false }, [l2.id, a.id]])
  const after = (await teamApi(api, t1.id).get()).body
  assert.deepEqual([after.status, userIds(after)], ['open', [l1.id, b.id]], '다 찬 팀에서 빠지면 다시 모집 중')
  assert.equal((await me(api, a)).body.teamId, t2.id)

  const made = await create(api, b)
  assert.deepEqual([made.status, made.body.left], [201, { teamId: t1.id, disbanded: false }])
  assert.deepEqual(userIds((await teamApi(api, t1.id).get()).body), [l1.id])
  assert.equal((await rows(`/recruit_members?select=team_id&discord_user_id=in.(${a.id},${b.id})`)).length, 2, '한 사람 = 한 줄')

  await idle()
  assert.deepEqual(hooks().map(h => h.embeds[0].title), [
    '🏀 팀원 모집 시작 · 픽 앤 롤', '🏀 팀원 모집 시작 · 2-1 지역방어', '✅ 팀원 합류 · 픽 앤 롤 (2/3)', '🎉 모집 완료 · 픽 앤 롤',
    '👋 팀원 이탈 · 픽 앤 롤 (2/3)', '✅ 팀원 합류 · 2-1 지역방어 (2/3)', '👋 팀원 이탈 · 픽 앤 롤 (1/3)', '🏀 팀원 모집 시작 · 픽 앤 롤',
  ])
  const left = hooks()[4].embeds[0]
  assert.ok(left.description.endsWith('다른 팀으로 옮겼어요') && left.description.includes(`**${a.name}**`), left.description)
})

dbTest('1인 1파티: 팀장이 다른 팀에 가입하거나 새 팀을 만들면 기존 팀은 해제된다(팀원도 팀 없음 · 해제 알림)', async () => {
  const { api, idle, hooks } = start({ env: BOT })
  const l1 = await person(api), l2 = await person(api, { kind: 'bot' }), a = await person(api), b = await person(api)
  const t1 = (await create(api, l1, { preset: 'pnr' })).body.team
  await teamApi(api, t1.id).join(a)
  const t2 = (await create(api, l2, { preset: 'zone' })).body.team

  const moved = await teamApi(api, t2.id).join(l1)
  assert.deepEqual([moved.status, moved.body.left, userIds(moved.body.team)], [201, { teamId: t1.id, disbanded: true }, [l2.id, l1.id]])
  assert.equal((await teamApi(api, t1.id).get()).status, 404)
  assert.deepEqual(await rows(`/recruit_members?select=discord_user_id&team_id=eq.${t1.id}`), [], '팀원 행도 cascade')
  assert.equal((await me(api, a)).body.teamId, null)
  assert.equal(moved.body.team.voice.id, '4', '해제된 t1 의 방(11)은 풀린다')
  assert.equal((await create(api, a)).body.team.voice.id, '11')

  await teamApi(api, t2.id).join(b)
  const again = await create(api, l2)
  assert.deepEqual([again.status, again.body.left], [201, { teamId: t2.id, disbanded: true }])
  assert.deepEqual([(await me(api, l1)).body.teamId, (await me(api, b)).body.teamId], [null, null])
  assert.equal((await me(api, l2)).body.teamId, again.body.team.id)

  await idle()
  const titles = hooks().map(h => h.embeds[0].title)
  assert.deepEqual(titles.filter(t => t.startsWith('🛑')), ['🛑 팀 해제 · 픽 앤 롤', '🛑 팀 해제 · 2-1 지역방어'])
  const disband = hooks().find(h => h.embeds[0].title === '🛑 팀 해제 · 픽 앤 롤').embeds[0]
  assert.ok(disband.description.endsWith('팀장이 다른 팀으로 옮겨 팀이 해제됐어요'))
  assert.ok(titles.indexOf('🛑 팀 해제 · 픽 앤 롤') < titles.indexOf('✅ 팀원 합류 · 2-1 지역방어 (2/3)'), '옛 팀 알림이 먼저')
})

dbTest('동시 가입 10건 → 남은 자리(2)만큼만 201, 나머지 409 · 알림은 합류 하나 + 완료 하나', async () => {
  const { api, idle, hooks } = start()
  const lead = await person(api)
  const racers = await Promise.all(Array.from({ length: 10 }, (_, i) => person(api, { kind: i % 2 ? 'bot' : 'web' })))
  const { body: { team } } = await create(api, lead)
  const rs = await Promise.all(racers.map(p => teamApi(api, team.id).join(p)))
  assert.deepEqual(count(rs.map(r => r.status)), { 201: 2, 409: 8 })
  assert.ok(rs.filter(r => r.status === 409).every(r => r.body.error === '이미 다 찬 팀이에요'), JSON.stringify(rs.map(r => r.body.error)))
  const got = (await api('GET', `/api/teams/${team.id}`)).body
  assert.deepEqual([got.status, got.members.length], ['full', 3])
  await idle()
  // 두 가입이 서로의 다시 읽기에 끼어도 "모집 완료" 가 두 번 가지 않는다(도착 순서는 바뀔 수 있다)
  assert.deepEqual(hooks().map(b => b.embeds[0].title).sort(), ['✅ 팀원 합류 · 픽 앤 롤 (2/3)', '🎉 모집 완료 · 픽 앤 롤', '🏀 팀원 모집 시작 · 픽 앤 롤'].sort())
})

dbTest('동시에: 같은 사람이 만들기 · 가입 · 가입 · 만들기 · 빠른 참가를 한꺼번에 보내도 한 팀에만 남는다', async () => {
  const { api } = start()
  const la = await person(api), lb = await person(api)
  const ta = (await create(api, la)).body.team, tb = (await create(api, lb)).body.team
  for (let round = 0; round < 5; round++) {
    const u = await person(api, { kind: round % 2 ? 'bot' : 'web' })
    const rs = await Promise.all([create(api, u), teamApi(api, ta.id).join(u), teamApi(api, tb.id).join(u), create(api, u), quick(api, u)])
    // 만든 팀이 다시 읽기 전에 같은 사람의 다음 요청으로 해제되면 404, 빠른 참가가 먼저 그 팀에 넣었으면 가입이 409(이미 이 팀) — 상태는 멀쩡해야 한다
    assert.ok(rs.every(r => [201, 404, 409].includes(r.status)), rs.map(r => `${r.status} ${r.text}`).join('\n'))
    const mine = await rows(`/recruit_members?select=team_id,leader&discord_user_id=eq.${u.id}`)
    assert.equal(mine.length, 1, `${round}: 한 사람 = 한 팀`)
    assert.equal((await me(api, u)).body.teamId, mine[0].team_id)
    const led = await rows(`/recruit_members?select=team_id&leader=is.true&discord_user_id=eq.${u.id}`)
    assert.ok(led.length <= 1)
    for (const r of rs) if (r.status === 201 && r.body.team.id !== mine[0].team_id && r.body.team.members[0].userId === u.id) {
      assert.equal((await teamApi(api, r.body.team.id).get()).status, 404, '남지 않은 내 팀은 해제됐다')
    }
    await teamApi(api, mine[0].team_id).kick(u.id, u)   // 다음 판을 위해 비운다(팀장이면 해제)
  }
  assert.deepEqual([userIds((await teamApi(api, ta.id).get()).body), userIds((await teamApi(api, tb.id).get()).body)], [[la.id], [lb.id]])
})

// ---------------------------------------------------------------- 관리: 방출 · 나가기 · 해제 · 연장

dbTest('권한: 방출(팀장) · 나가기(본인) · 해제(팀장 · 봇 관리자) · 연장(팀장) — 팀원 · 남 · 봇 관리자는 그 밖에 못 한다 · 401 · 404', async () => {
  const { api, idle, hooks } = start()
  const lead = await person(api), a = await person(api, { kind: 'bot' }), b = await person(api), out = await person(api), outBot = await person(api, { kind: 'bot' })
  const admin = { id: uid() }
  admin.as = bot(admin.id, '관리자', true)
  const { body: { team } } = await create(api, lead)
  const tm = teamApi(api, team.id)
  await tm.join(a)
  await tm.join(b)

  for (const [r, why] of [[tm.kick(a.id), '방출'], [tm.disband(), '해제'], [tm.extend(), '연장'], [tm.kick(a.id, { as: { authorization: 'Bearer nope' } }), '가짜 토큰']]) {
    assert.deepEqual([(await r).status, (await r).body], [401, LOGIN], why)
  }
  const kickOnly = { error: '팀장만 다른 팀원을 내보낼 수 있어요' }
  for (const [r, body, why] of [
    [tm.kick(a.id, b), kickOnly, '팀원이 다른 팀원'], [tm.kick(lead.id, a), kickOnly, '팀원이 팀장'], [tm.kick(a.id, out), kickOnly, '남'],
    [tm.kick(a.id, admin), kickOnly, '봇 관리자도 방출은 못 한다'],
    [tm.disband(a), { error: '팀장만 팀을 해제할 수 있어요' }, '팀원 해제'], [tm.disband(out), { error: '팀장만 팀을 해제할 수 있어요' }, '남 해제'],
    [tm.disband(outBot), { error: '팀장만 팀을 해제할 수 있어요' }, '관리자 헤더 없는 봇'],
    [tm.disband({ as: { ...bot(admin.id), 'x-discord-admin': 'true' } }), { error: '팀장만 팀을 해제할 수 있어요' }, 'X-Discord-Admin 은 1 만'],
    [tm.disband({ as: { ...web(out.id), 'x-discord-admin': '1' } }), { error: '팀장만 팀을 해제할 수 있어요' }, '웹 요청의 관리자 헤더는 무시'],
    [tm.extend(a), { error: '팀장만 연장할 수 있어요' }, '팀원 연장'], [tm.extend(admin), { error: '팀장만 연장할 수 있어요' }, '봇 관리자 연장'],
  ]) assert.deepEqual([(await r).status, (await r).body], [403, body], why)
  assert.deepEqual(userIds((await tm.get()).body), [lead.id, a.id, b.id], '아무것도 바뀌지 않았다')
  assert.deepEqual((await tm.kick(out.id, lead)).body, { error: '팀원을 찾을 수 없어요' })
  for (const bad of ['abc', '1', '123456789012345678901', '%20']) assert.equal((await tm.kick(bad, lead)).status, 404, bad)

  const left = await tm.kick(a.id, a)
  assert.deepEqual([left.status, left.body.ok, userIds(left.body.team), left.body.team.status], [200, true, [lead.id, b.id], 'open'])
  assert.equal((await tm.kick(a.id, a)).status, 404, '나간 뒤에는 없는 팀원')
  assert.equal((await me(api, a)).body.teamId, null)
  const kicked = await tm.kick(b.id, lead)
  assert.deepEqual([kicked.status, userIds(kicked.body.team)], [200, [lead.id]])
  const rejoin = await teamApi(api, team.id).join(b)
  assert.deepEqual([rejoin.status, rejoin.body.left], [201, null], '방출돼도 다시 가입할 수 있다')

  const ext = await tm.extend(lead)
  assert.equal(ext.status, 200)
  const off = await tm.disband(admin)
  assert.deepEqual([off.status, off.body], [200, { ok: true }], '봇 + X-Discord-Admin: 1 은 남의 팀도 해제')
  assert.equal((await tm.get()).status, 404)
  assert.deepEqual([(await me(api, lead)).body.teamId, (await me(api, b)).body.teamId], [null, null])

  // 팀장이 본인을 빼면 해제
  const t2 = (await create(api, lead)).body.team
  await teamApi(api, t2.id).join(a)
  const self = await teamApi(api, t2.id).kick(lead.id, lead)
  assert.deepEqual([self.status, self.body], [200, { ok: true, team: null }])
  assert.equal((await teamApi(api, t2.id).get()).status, 404)
  const t3 = (await create(api, out)).body.team
  assert.deepEqual((await teamApi(api, t3.id).disband(out)).body, { ok: true })

  await idle()
  const tail = hooks().map(h => h.embeds[0]).filter(e => /^(👋|🛑)/.test(e.title)).map(e => `${e.title} | ${e.description.split('\n').at(-1)}`)
  assert.deepEqual(tail, [
    '👋 팀원 이탈 · 픽 앤 롤 (2/3) | 팀에서 나갔어요', '👋 팀원 이탈 · 픽 앤 롤 (1/3) | 팀장이 내보냈어요',
    '🛑 팀 해제 · 픽 앤 롤 | 관리자가 팀을 해제했어요', '🛑 팀 해제 · 픽 앤 롤 | 팀장이 나가서 팀이 해제됐어요', '🛑 팀 해제 · 픽 앤 롤 | 팀장이 팀을 해제했어요',
  ])
})

dbTest('연장: 팀장 → 만료 = 지금 + 3시간(더하지 않는다) · 만료된 팀은 연장 · 가입 · 관리 404', async () => {
  let clock = futureBase()
  const { api } = start({ now: () => clock })
  const lead = await person(api), a = await person(api)
  const { body: { team } } = await create(api, lead)
  const tm = teamApi(api, team.id)
  assert.equal(team.expiresAt, clock + TTL)

  clock += HOUR
  const ext = await tm.extend(lead)
  assert.equal(ext.status, 200)
  assert.deepEqual(Object.keys(ext.body), ['team'])
  assert.deepEqual([ext.body.team.expiresAt, ext.body.team.createdAt], [clock + TTL, team.createdAt])
  clock += 30 * MIN
  assert.equal((await tm.extend(lead)).body.team.expiresAt, clock + TTL)
  assert.equal((await tm.extend(lead)).body.team.expiresAt, clock + TTL, '연달아 눌러도 최대 3시간')

  clock += TTL - 1
  assert.equal((await tm.get()).status, 200, '연장한 만큼 더 보인다')
  assert.equal((await api('GET', '/api/teams')).body.teams[0].expiresAt, clock + 1)
  assert.equal((await me(api, lead)).body.teamId, team.id)
  clock += 1
  assert.equal((await tm.get()).status, 404, '만료 시각이 되면 없는 팀')
  assert.equal((await me(api, lead)).body.teamId, null, '지우기 전에도 /me 에는 팀이 없다')
  for (const r of [tm.extend(lead), tm.join(a), tm.disband(lead), tm.kick(lead.id, lead)]) assert.equal((await r).status, 404)
  assert.deepEqual((await create(api, lead)).body.left, null, '만료된 팀은 청소돼 left 도 없다')
})

// ---------------------------------------------------------------- 목록 순서 · 만료 · 청소 · 404

dbTest('목록: 모집 중(오래된 순) 먼저 · 다 찬 팀은 뒤로 · 빠지면 다시 앞으로 · 만료된 팀은 안 보이고 방도 풀린다', async () => {
  let clock = futureBase()
  const { api } = start({ env: BOT, now: () => clock, channels: CHANNELS.filter(c => c.id !== '3') })
  const label = new Map()
  const mk = async name => {
    const p = await person(api)
    label.set(p.id, name)
    clock += 1000
    return { p, team: (await create(api, p)).body.team }
  }
  const a = await mk('a'), b = await mk('b'), c = await mk('c'), d = await mk('d')
  assert.deepEqual([a, b, c, d].map(x => x.team.voice?.id ?? null), ['11', '4', '2', null])
  const fill = async x => Promise.all([1, 2].map(async () => { const p = await person(api); await teamApi(api, x.team.id).join(p); return p }))
  const [a1] = await fill(a)
  await fill(c)
  const order = async () => (await api('GET', '/api/teams')).body.teams.map(x => [label.get(x.members[0].userId), x.status])

  assert.deepEqual(await order(), [['b', 'open'], ['d', 'open'], ['a', 'full'], ['c', 'full']])
  await mk('e')
  assert.deepEqual(await order(), [['b', 'open'], ['d', 'open'], ['e', 'open'], ['a', 'full'], ['c', 'full']], '새 방은 모집 중 맨 아래')

  const out = await teamApi(api, a.team.id).kick(a1.id, a.p)
  assert.equal(out.body.team.status, 'open')
  assert.deepEqual(await order(), [['a', 'open'], ['b', 'open'], ['d', 'open'], ['e', 'open'], ['c', 'full']], '다 찬 팀에서 빠지면 만든 순서 자리로 돌아간다')

  clock = a.team.expiresAt   // 정확히 만료 시각 = 만료
  assert.equal((await teamApi(api, a.team.id).get()).status, 404)
  assert.deepEqual(await order(), [['b', 'open'], ['d', 'open'], ['e', 'open'], ['c', 'full']])
  assert.equal((await mk('next')).team.voice.id, '11', '만료된 팀이 잡았던 끝 방')
})

dbTest('만료 청소: 팀을 만들 때 RPC 가 만료된 팀(팀원 cascade)과 창이 끝난 요청 수 기록을 지운다 · 만료 전 팀은 남는다', async () => {
  let clock = futureBase()
  const { api } = start({ now: () => clock })
  const g = await person(api), m = await person(api), s = await person(api), trigger = await person(api)
  const gone = (await create(api, g)).body.team
  await teamApi(api, gone.id).join(m)
  clock += 1
  const stay = (await create(api, s)).body.team
  const teamRows = async () => (await rows(`/recruit_teams?select=id&id=in.(${gone.id},${stay.id})&order=created_at`)).map(r => r.id)
  const hitRow = () => rows(`/recruit_hits?select=n&key=eq.${encodeURIComponent(`w ${g.id}`)}`)

  clock = gone.expiresAt
  assert.equal((await teamApi(api, gone.id).get()).status, 404, '지우기 전에도 안 보인다')
  assert.deepEqual(await teamRows(), [gone.id, stay.id], '읽기만으로는 지우지 않는다')
  assert.equal((await hitRow()).length, 1)
  assert.deepEqual((await api('GET', '/api/teams')).body.teams.map(x => x.id), [stay.id])

  await create(api, trigger)
  assert.deepEqual(await teamRows(), [stay.id], '만료된 팀만 지워졌다')
  assert.deepEqual(await rows(`/recruit_members?select=discord_user_id&team_id=eq.${gone.id}`), [], '팀원도 cascade')
  assert.deepEqual(await hitRow(), [], '창이 끝난 요청 수 기록도 지워졌다')
  assert.equal((await teamApi(api, stay.id).get()).status, 200)
  assert.equal((await rows(`/recruit_profiles?select=discord_user_id&discord_user_id=eq.${g.id}`)).length, 1, '프로필은 남는다')
})

test('404: 잘못된 id · 없는 주소(신원 확인 전)', async () => {
  const { api, net } = start({ db: FAKE_DB })
  for (const [m, p] of [
    ['GET', '/api/teams/short'], ['GET', '/api/teams/AAAAAAAA%2F'], ['GET', '/api/nope'], ['GET', '/api/teams/AAAAAAAA/extra'], ['PUT', '/api/teams'],
    ['DELETE', '/api/teams'], ['GET', '/api/teams/AAAAAAAA/members'], ['GET', '/api/teams/AAAAAAAA/extend'], ['DELETE', '/api/teams/AAAAAAAA/extend'],
    ['POST', '/api/teams/AAAAAAAA/extend/1'], ['POST', '/api/teams/AAAAAAAA/members/1'], ['POST', '/api/teams/bad/extend'], ['DELETE', '/api/teams/bad/members/1'],
    ['GET', '/api/teams/quick'], ['DELETE', '/api/teams/quick'], ['POST', '/api/teams/quick/members'], ['POST', '/api/teams/quick/extend'],
    ['PUT', '/api/me'], ['POST', '/api/me'], ['GET', '/api/me/profile'], ['POST', '/api/me/profile'], ['GET', '/api/me/'], ['PUT', '/api/me/profile/x'],
    ['GET', '/'], ['GET', '/recruit/api/health'], ['GET', '//api/health'],
  ]) {
    const r = await api(m, p, undefined, { as: web(uid()) })
    assert.equal(r.status, 404, `${m} ${p}`)
    assert.equal(typeof r.body.error, 'string')
  }
  assert.equal(net.auth.length, 0)
})

dbTest('404: 없는 팀', async () => {
  const { api } = start()
  const p = await person(api)
  for (const r of [
    api('GET', '/api/teams/AAAAAAAA'), teamApi(api, 'AAAAAAAA').join(p), teamApi(api, 'AAAAAAAA').disband(p), teamApi(api, 'AAAAAAAA').extend(p),
    teamApi(api, 'AAAAAAAA').kick(p.id, p),
  ]) assert.deepEqual([(await r).status, (await r).body], [404, { error: '팀을 찾을 수 없어요' }])
})

// ---------------------------------------------------------------- Data API 권한

dbTest('Data API 권한: anon · authenticated 키나 키 없이는 팀원모집 표 · RPC 를 못 쓴다(secret key 만 된다) · 옛 함수는 없다', async () => {
  const compose = readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8')
  assert.ok(compose.includes(`SUPABASE_SECRET_KEY: ${jwt('service_role')}`), 'compose.yaml 의 api SUPABASE_SECRET_KEY 는 LOCAL_JWT_SECRET 으로 서명한 service_role 키여야 한다')
  assert.match(compose, /TNAB_BOT_KEY: (\S{32,})/, 'compose.yaml 에 로컬 봇 키(32자 이상)')
  const post = body => ({ method: 'POST', body: JSON.stringify(body) })
  const someone = '123456789012345678'
  for (const [who, key] of [['anon', jwt('anon')], ['authenticated', jwt('authenticated')], ['키 없음', null]]) {
    for (const [path, o] of [
      ['/recruit_profiles?select=discord_user_id,auth_user_id&limit=1', {}],
      ['/recruit_teams?select=id&limit=1', {}],
      ['/recruit_teams?select=id&recruit_member_count=lt.3', {}],
      ['/recruit_members?select=discord_user_id&limit=1', {}],
      ['/recruit_hits?select=key&limit=1', {}],
      ['/site_gate?select=code,token&limit=1', {}],
      ['/site_masters?select=user_id&limit=1', {}],
      ['/site_masters', post({ user_id: someone })],
      ['/site_admins?select=user_id&limit=1', {}],
      ['/site_admins', post({ user_id: someone })],
      ['/arena_signups?select=user_id&limit=1', {}],
      ['/audit_log?select=action&limit=1', {}],
      ['/audit_log', post({ at: 0, action: 'PUT /api/x', status: 200 })],
      ['/arena_plans?select=plan&limit=1', {}],
      ['/slam_reports?select=match&limit=1', {}],
      ['/slam_matches?select=match&limit=1', {}],
      ['/slam_ranking?select=name&limit=1', {}],
      ['/survive_saves?select=user_id&limit=1', {}],
      ['/survive_saves', post({ user_id: someone, ach: {}, stats: {}, updated_at: 0 })],
      ['/survive_best?select=user_id&limit=1', {}],
      ['/survive_ranking?select=name&limit=1', {}],
      ['/survive_best', post({ user_id: someone, map: 'park', name: 'x', hero: 'james', secs: 1, kills: 1, lvl: 1, at: 0 })],
      ['/slam_matches', post({ match: 'AAAAAAAA', at: 0, home_id: someone, home_name: 'x', home_team: 0, home_score: 1, away_id: '1', away_name: 'y', away_team: 1, away_score: 0 })],
      ['/arena_plans', post({ week: '2100-01-02', plan: {}, updated_at: 0, updated_by: someone })],
      ['/site_gate', post({ id: 1, code: '1234', token: 'x', changed_at: 0, changed_by: someone })],
      ['/recruit_profiles', post({ discord_user_id: someone, discord_name: 'x', mic: true, entries: [], created_at: 0, updated_at: 0 })],
      ['/recruit_teams', post({ id: 'AAAAAAAA', room: {}, tactic: {}, created_at: 0, expires_at: 0 })],
      ['/recruit_members', post({ team_id: 'AAAAAAAA', discord_user_id: someone, joined_at: 0 })],
      ['/recruit_hits', post({ key: 'x', n: 0, reset_at: 0 })],
      ['/recruit_profiles?discord_user_id=eq.1', { method: 'PATCH', body: JSON.stringify({ discord_name: 'x' }) }],
      ['/recruit_teams?expires_at=lte.9999999999999', { method: 'DELETE' }],
      ['/recruit_members?joined_at=lte.9999999999999', { method: 'DELETE' }],
      ['/recruit_hits?reset_at=lte.9999999999999', { method: 'DELETE' }],
      ['/rpc/recruit_hit', post({ p_key: 'x', p_now: 0, p_window: 1, p_add: -100 })],
      ['/rpc/recruit_upsert_profile', post({ p_user: someone, p_auth: null, p_name: 'x', p_mic: true, p_entries: [], p_now: 0 })],
      ['/rpc/recruit_create_team', post({ p_id: 'AAAAAAAA', p_actor: someone, p_room: {}, p_tactic: {}, p_rooms: [], p_now: 0, p_expires_at: 0 })],
      ['/rpc/recruit_join_team', post({ p_team: 'AAAAAAAA', p_actor: someone, p_now: 0, p_size: 3 })],
    ]) {
      const r = await rest(path, { key, ...o })
      assert.ok([401, 403].includes(r.status), `${who} ${o.method || 'GET'} ${path} → ${r.status} ${await r.text()}`)
    }
  }
  assert.equal((await rest('/recruit_profiles?select=discord_user_id&limit=1')).status, 200, 'secret key 는 된다')
  // 옛 비밀번호 · 토큰 시그니처는 없어졌다 — 두 벌이 남으면 PostgREST 가 어느 쪽을 부를지 헷갈린다
  for (const [path, body] of [
    ['/rpc/recruit_create_team', { p_id: 'AAAAAAAA', p_room: {}, p_tactic: {}, p_rooms: [], p_password_hash: 'x', p_discord: 'x', p_entries: [], p_token_hash: 'x', p_now: 0, p_expires_at: 0 }],
    ['/rpc/recruit_join_team', { p_team: 'AAAAAAAA', p_discord: 'x', p_entries: [], p_token_hash: 'x', p_now: 0, p_size: 3 }],
  ]) {
    const old = await rest(path, post(body))
    assert.equal(old.status, 404, await old.text())
  }
  const cols = await rest('/recruit_teams?select=password_hash&limit=1')
  assert.equal(cols.status, 400, '옛 password_hash 열도 없다')
  // 디스코드 ID 형식은 DB 도 막는다
  const badId = await rest('/rpc/recruit_upsert_profile', post({ p_user: '123', p_auth: null, p_name: 'x', p_mic: true, p_entries: [], p_now: 0 }))
  assert.equal(badId.status, 400, await badId.text())
})

// ---------------------------------------------------------------- HTTP 가장자리

test('CORS: 목록에 있는 Origin 만 그대로 돌려준다(에러 포함) · preflight 204(PUT 포함) · 없는 Origin 은 허용 헤더 없음 · CORS_ORIGIN 없으면 헤더 없음', async () => {
  const site = 'https://nba-kor.github.io', local = 'http://localhost:8000', evil = 'https://evil.test'
  const on = start({ env: { CORS_ORIGIN: ` ${site} , ${local}` }, db: FAKE_DB })
  const off = start({ db: FAKE_DB })
  const call = (app, method, path, origin, headers = {}) => app.handler(new Request(`http://api.test${path}`, { method, headers: { ...(origin && { origin }), ...headers } }))

  for (const origin of [site, local]) {
    const pre = await call(on, 'OPTIONS', '/api/me/profile', origin, { 'access-control-request-method': 'PUT', 'access-control-request-headers': 'authorization, content-type' })
    assert.equal(pre.status, 204)
    assert.equal(pre.headers.get('access-control-allow-origin'), origin)
    assert.equal(pre.headers.get('access-control-allow-methods'), 'GET, POST, PUT, DELETE, OPTIONS')
    assert.equal(pre.headers.get('access-control-allow-headers'), 'authorization, content-type')
    assert.equal(pre.headers.get('access-control-max-age'), '600')
    assert.equal(pre.headers.get('vary'), 'Origin')
    assert.equal(await pre.text(), '')
    const ok = await call(on, 'GET', '/api/health', origin)
    assert.deepEqual([ok.status, ok.headers.get('access-control-allow-origin'), ok.headers.get('vary')], [200, origin, 'Origin'])
    const err = await call(on, 'GET', '/api/teams/AAAA', origin)
    assert.deepEqual([err.status, err.headers.get('access-control-allow-origin')], [404, origin], '에러 응답에도')
    const unauth = await call(on, 'GET', '/api/me', origin)
    assert.deepEqual([unauth.status, unauth.headers.get('access-control-allow-origin')], [401, origin], '401 에도 — 화면이 "로그인해 주세요" 를 읽는다')
  }

  const pre = await call(on, 'OPTIONS', '/api/teams', evil, { 'access-control-request-method': 'POST' })
  assert.equal(pre.status, 204)
  for (const h of ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers']) assert.equal(pre.headers.get(h), null, h)
  const denied = await call(on, 'GET', '/api/health', evil)
  assert.deepEqual([denied.status, denied.headers.get('access-control-allow-origin'), denied.headers.get('vary')], [200, null, 'Origin'])
  assert.equal((await call(on, 'GET', '/api/health', null)).headers.get('access-control-allow-origin'), null, 'Origin 없음(같은 도메인 · curl · 봇)')
  assert.equal((await call(on, 'GET', '/api/health', `${site}.evil.test`)).headers.get('access-control-allow-origin'), null, '앞부분만 같은 Origin')

  const offPre = await call(off, 'OPTIONS', '/api/teams', site)
  assert.equal(offPre.status, 204)
  assert.equal(offPre.headers.get('access-control-allow-origin'), null)
  assert.equal((await call(off, 'GET', '/api/health', site)).headers.get('access-control-allow-origin'), null)
  assert.equal((await call(off, 'GET', '/api/health', site)).headers.get('vary'), null)
})

test('413: 32KB 넘는 본문 (content-length · 스트림 둘 다) · 본문을 안 쓰는 요청은 읽지 않는다', async () => {
  const { api, handler } = start({ db: FAKE_DB })
  const as = bot(uid())
  const big = JSON.stringify({ room: ROOM, pad: 'x'.repeat(33 * 1024) })
  const r = await api('POST', '/api/teams', big, { as })
  assert.deepEqual([r.status, typeof r.body.error], [413, 'string'])
  assert.equal((await api('PUT', '/api/me/profile', JSON.stringify({ mic: true, pad: 'x'.repeat(33 * 1024) }), { as })).status, 413)
  assert.equal((await api('POST', '/api/teams', '{}', { as, headers: { 'content-length': String(40 * 1024) } })).status, 413, 'content-length 만 봐도 거절')
  const join = await api('POST', '/api/teams/AAAAAAAA/members', 'x'.repeat(33 * 1024), { as, headers: { 'content-type': 'text/plain' } })
  assert.equal(join.status, 428, '가입은 본문을 무시한다(415 · 413 아님)')

  let pulled = 0
  const chunk = new TextEncoder().encode('x'.repeat(8 * 1024))
  const endless = await handler(new Request('http://api.test/api/teams', {
    method: 'POST', duplex: 'half', headers: { 'content-type': 'application/json', ...as },
    body: new ReadableStream({ pull(c) { pulled++; c.enqueue(chunk) } }),   // 끝나지 않는 스트림 — 다 읽으려 들면 테스트가 멈춘다
  }))
  assert.equal(endless.status, 413)
  assert.ok(pulled <= 8, `넘친 뒤로는 더 읽지 않는다(${pulled}번 읽음)`)
  assert.equal((await api('GET', '/api/health')).status, 200)
})

dbTest('요청 수 제한: 한 사람(디스코드 ID) 당 PUT · POST · DELETE 30번 / 10분(DB 가 센다) · 웹 · 봇이 같은 ID 면 같이 · GET · 인증 실패는 안 센다', async () => {
  let clock = futureBase()
  const { api } = start({ now: () => clock })
  const id = uid(), other = uid()
  for (let i = 0; i < 15; i++) assert.equal((await api('PUT', '/api/me/profile', {}, { as: web(id) })).status, 400)
  for (let i = 0; i < 15; i++) assert.equal((await api('POST', '/api/teams', {}, { as: bot(id) })).status, 400)
  const r = await api('PUT', '/api/me/profile', {}, { as: web(id) })
  assert.deepEqual([r.status, r.body], [429, { error: '요청이 너무 많아요. 잠시 뒤에 다시 시도해 주세요' }])
  for (const [m, p] of [['DELETE', '/api/teams/AAAAAAAA'], ['POST', '/api/teams/quick'], ['POST', '/api/teams/AAAAAAAA/extend'], ['DELETE', `/api/teams/AAAAAAAA/members/${id}`]]) {
    assert.equal((await api(m, p, undefined, { as: bot(id) })).status, 429, `${m} ${p}`)
  }
  assert.equal((await api('GET', '/api/me', undefined, { as: web(id) })).status, 200, 'GET 은 세지 않는다')
  assert.equal((await api('GET', '/api/teams')).status, 200)
  assert.equal((await api('PUT', '/api/me/profile', {}, { as: bot(other) })).status, 400, '다른 사람')
  assert.equal((await api('PUT', '/api/me/profile', {}, { as: { ...bot(id), authorization: 'Bot wrong' } })).status, 401, '인증 실패가 먼저')
  const [row] = await rows(`/recruit_hits?select=n&key=eq.${encodeURIComponent(`w ${id}`)}`)
  assert.equal(row.n, 35)
  clock += 10 * MIN
  assert.equal((await api('PUT', '/api/me/profile', {}, { as: web(id) })).status, 400, '10분 지나면 풀린다')
})

dbTest('요청 수 제한: 워커 여럿이 같은 사람 요청 40개를 동시에 받아도 정확히 30개만 통과', async () => {
  const clock = futureClock()
  const apps = Array.from({ length: 5 }, () => start({ now: clock }))
  const id = uid()
  const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => apps[i % apps.length].api('PUT', '/api/me/profile', {}, { as: bot(id) })))
  assert.deepEqual(count(rs.map(r => r.status)), { 400: 30, 429: 10 })
})

// ---------------------------------------------------------------- Data API 오류 (DB 없이 — 끊긴 연결 · 가짜 PostgREST)

const DB_DOWN = '모집 서버 DB 에 연결할 수 없어요'

test('Data API 에 닿지 않으면 503 · 키는 로그에 없다', async () => {
  const dlogs = []
  // Deno 는 fetch 오류 문구에 URL 을 싣는다
  const down = u => { throw new TypeError(`error sending request for url (${u}): client error (Connect)`) }
  const { api } = start({ db: down, env: { SUPABASE_SECRET_KEY: 'sb_secret_leak' }, log: (...a) => dlogs.push(a.map(String).join(' ')) })
  const as = bot(uid())
  for (const [m, p, body, who] of [
    ['GET', '/api/teams'], ['GET', '/api/teams/AAAAAAAA'], ['GET', '/api/me', undefined, as], ['GET', '/api/me', undefined, web(uid())],
    ['PUT', '/api/me/profile', { mic: true, entries: [entry()] }, as], ['POST', '/api/teams', { room: ROOM }, as], ['POST', '/api/teams/AAAAAAAA/members', undefined, as],
    ['POST', '/api/teams/quick', undefined, as], ['POST', '/api/teams/AAAAAAAA/extend', undefined, as], ['DELETE', '/api/teams/AAAAAAAA', undefined, as],
    ['DELETE', `/api/teams/AAAAAAAA/members/${as['x-discord-user']}`, undefined, as],
  ]) {
    const r = await api(m, p, body, { as: who })
    assert.deepEqual([r.status, r.body], [503, { error: DB_DOWN }], `${m} ${p}`)
  }
  assert.equal((await api('GET', '/api/health')).status, 200, 'health 는 DB 를 안 쓴다')
  assert.ok(dlogs.length && !dlogs.join('\n').includes('sb_secret_leak'), dlogs.join('\n'))
  assert.ok(dlogs.every(l => l.includes('(<url>)') && !l.includes('db.test')), dlogs.join('\n'))
})

test('Data API 오류 → HTTP: PT404 · PT409(full · already) · PT428 은 사용자 문구, 5xx · 프록시 오류는 503, 그 밖은 500 · RPC 요청 모양 · secret key 고르기', async () => {
  const id = '123456789012345678'
  const member = (uid, leader) => ({ discord_user_id: uid, leader, joined_at: 0, profile: { discord_name: uid, mic: true, entries: [entry()] } })
  const row = {
    id: 'AAAAAAAA', room: ROOM, tactic: { preset: null, name: '', board: null }, voice: null, created_at: 0, expires_at: TTL,
    members: [member('111111111111111111', true), member(id, false)],
  }
  const seen = []
  let rpc = [200, JSON.stringify({ left: null, count: 2 })]
  const db = (u, init) => {
    seen.push({ method: init.method, path: u.pathname + u.search, headers: init.headers, body: init.body && JSON.parse(init.body) })
    if (u.pathname === '/rest/v1/rpc/recruit_hit') return [200, '1']
    if (u.pathname === '/rest/v1/recruit_profiles') return init.method === 'PATCH' ? [204, ''] : [200, JSON.stringify([{ discord_name: '봇', mic: true, entries: [entry()], updated_at: 0, member: null }])]
    if (u.pathname === '/rest/v1/rpc/recruit_create_team') return [200, JSON.stringify({ voice: { id: '11', name: '음성 4' }, left: null })]
    if (u.pathname === '/rest/v1/rpc/recruit_upsert_profile') return [200, '']
    return u.pathname.startsWith('/rest/v1/rpc/') ? (typeof rpc === 'function' ? rpc() : rpc) : init.method === 'DELETE' ? [204, ''] : [200, JSON.stringify([row])]
  }
  const elogs = []
  const keys = JSON.stringify({ default: 'sb_secret_from_keys', other: 'sb_secret_other' })
  const { api } = start({
    db, env: { ...BOT, DISCORD_GUILD_ID: 'g-shape', SUPABASE_SECRET_KEYS: keys, SUPABASE_SECRET_KEY: 'sb_secret_fallback' }, now: () => 0,
    log: (...a) => elogs.push(a.map(String).join(' ')),
  })
  const as = bot(id, '봇')
  const join = () => api('POST', '/api/teams/AAAAAAAA/members', undefined, { as })

  const ok = await join()
  assert.deepEqual([ok.status, ok.body.left, ok.body.team.status, userIds(ok.body.team)], [201, null, 'open', ['111111111111111111', id]])
  assert.deepEqual(seen.find(s => s.path === '/rest/v1/rpc/recruit_hit').body, { p_key: `w ${id}`, p_now: 0, p_window: 600_000, p_add: 1 })
  const call = seen.find(s => s.path === '/rest/v1/rpc/recruit_join_team')
  assert.deepEqual(call.body, { p_team: 'AAAAAAAA', p_actor: id, p_now: 0, p_size: 3, p_entry: 0, p_guest: null, p_pw: null })
  assert.equal(call.headers.apikey, 'sb_secret_from_keys', 'SUPABASE_SECRET_KEYS 의 default 가 먼저')
  assert.equal(call.headers.authorization, undefined, 'secret key 는 Authorization 에 싣지 않는다')
  assert.deepEqual([call.headers['content-type'], call.headers.accept], ['application/json', 'application/json'])
  assert.ok(seen.every(s => s.path.startsWith('/rest/v1/recruit_') || s.path.startsWith('/rest/v1/rpc/') || s.path === '/rest/v1/audit_log'), seen.map(s => s.path).join('\n'))
  assert.deepEqual(seen.find(s => s.path === '/rest/v1/audit_log').body, { at: 0, user_id: id, user_name: '봇', action: 'POST /api/teams/AAAAAAAA/members', status: 201, label: '모집 팀 가입', target: null, detail: null }, '감사 로그 한 줄')
  assert.ok(!seen.some(s => s.method === 'PATCH'), '읽기만으로 프로필을 고치지 않는다')
  assert.ok(seen.every(s => !s.path.includes('auth_user_id')), 'auth_user_id 는 읽지 않는다')

  // 디스코드 이름이 달라도 프로필은 그대로다 — 표시 이름은 본인이 화면에서만 바꾼다
  seen.length = 0
  await api('POST', '/api/teams/AAAAAAAA/members', undefined, { as: bot(id, '새 이름') })
  assert.deepEqual(seen.filter(s => s.method === 'PATCH'), [], '신원 이름으로 덮어쓰지 않는다')

  // 팀 만들기 · 프로필 저장 RPC 모양
  seen.length = 0
  assert.equal((await api('POST', '/api/teams', { room: ROOM, tactic: { preset: 'pnr' } }, { as })).status, 201)
  const cr = seen.find(s => s.path === '/rest/v1/rpc/recruit_create_team').body
  assert.deepEqual(Object.keys(cr).sort(), ['p_actor', 'p_entry', 'p_expires_at', 'p_guest', 'p_id', 'p_now', 'p_pw', 'p_room', 'p_rooms', 'p_tactic'])
  assert.deepEqual([cr.p_actor, cr.p_expires_at, cr.p_room], [id, TTL, ROOM])
  assert.deepEqual(cr.p_rooms, [{ id: '11', name: '음성 4' }, { id: '4', name: '음성 3' }, { id: '3', name: '음성 2' }, { id: '2', name: '음성 1' }])
  assert.equal((await api('PUT', '/api/me/profile', { mic: false, entries: [entry()] }, { as })).status, 200)
  assert.deepEqual(seen.find(s => s.path === '/rest/v1/rpc/recruit_upsert_profile').body, { p_user: id, p_auth: null, p_name: '봇', p_mic: false, p_entries: [entry()], p_now: 0 })

  // SUPABASE_SECRET_KEYS 가 없거나 깨졌으면 SUPABASE_SECRET_KEY
  for (const SUPABASE_SECRET_KEYS of ['', '{not json', '{}', 'null']) {
    const s2 = []
    const app = start({ db: (u, init) => (s2.push(init.headers.apikey), [200, '1']), env: { SUPABASE_SECRET_KEYS, SUPABASE_SECRET_KEY: 'sb_secret_fallback' } })
    await app.api('PUT', '/api/me/profile', {}, { as: bot(uid()) })
    assert.deepEqual(s2, ['sb_secret_fallback'], JSON.stringify(SUPABASE_SECRET_KEYS))
  }

  const pg = (code, message) => JSON.stringify({ code, details: null, hint: null, message })
  for (const [reply, status, error] of [
    [[404, pg('PT404', 'not_found')], 404, '팀을 찾을 수 없어요'],
    [[409, pg('PT409', 'full')], 409, '이미 다 찬 팀이에요'],
    [[409, pg('PT409', 'already')], 409, '이미 이 팀에 있어요'],
    [[428, pg('PT428', 'no_profile')], 428, '먼저 프로필을 등록해 주세요'],
    [[500, pg('55P03', 'canceling statement due to lock timeout')], 503, DB_DOWN],
    [[502, '<html>502 Bad Gateway</html>'], 503, DB_DOWN],
    [[409, pg('PT409', 'closed')], 500, '서버 오류가 났어요'],
    [[409, pg('23505', 'duplicate key value violates unique constraint "recruit_members_discord_user_id_key"')], 500, '서버 오류가 났어요'],
    [[401, pg('PGRST301', 'No suitable key or wrong key type')], 500, '서버 오류가 났어요'],
  ]) {
    rpc = reply
    const r = await join()
    assert.deepEqual([r.status, r.body], [status, { error }], reply.join(' '))
  }
  assert.equal(elogs.filter(l => l.startsWith('API 오류')).length, 3, '500 은 로그에 남긴다')

  // PGRST303(앞단이 찍은 임시 JWT 의 발급 시각이 DB 시계보다 앞섬) — 운영에서 함수가 막 켜졌을 때 났다. 잠깐 뒤 다시 보낸다
  const skew = [401, pg('PGRST303', 'JWT issued at future')]
  let left = 1
  rpc = () => left-- > 0 ? skew : [200, JSON.stringify({ left: null, count: 2 })]
  const retried = await join()
  assert.deepEqual([retried.status, left], [201, -1], '한 번 거절돼도 다시 보내 성공한다')
  rpc = skew
  const calls = seen.length
  const stuck = await join()
  assert.deepEqual([stuck.status, stuck.body], [503, { error: DB_DOWN }], '계속 어긋나면 500 이 아니라 503(다시 시도할 수 있는 오류)')
  assert.equal(seen.slice(calls).filter(s => s.path === '/rest/v1/rpc/recruit_join_team').length, 3, '처음 + 두 번 더')
  assert.ok(!elogs.join('\n').includes('sb_secret_'), '키는 로그에 남기지 않는다')
})

dbTest('비회원: 간이 프로필 + 비밀번호로 만들기 · 가입 → Guest 신원으로 관리 · 틀린 비밀번호 403 · 5번 틀리면 그 IP 만 429 · 계정 일은 못 한다', async () => {
  let ip = '1.2.3.4'
  const app = start(), { api, idle, hooks } = app
  const ipApp = createHandler({ env: { SUPABASE_URL: SUPA, SUPABASE_SECRET_KEY: KEY, SUPABASE_PUBLISHABLE_KEY: PUB }, now: futureClock(), fetch: app.net.fetch, log, ipOf: () => ip })
  const guestProfile = (name, o = {}) => ({ name, mic: false, entries: [entry({ nick: name }), entry({ nick: name, char: 'klfd' })], ...o })
  const as = (member, pw) => ({ authorization: `Guest ${member}:${encodeURIComponent(pw)}` })

  // 만들기 — 본문 검증(이름 · 비밀번호 4~32자) · 참가 캐릭터 · 응답의 member
  for (const [body, why] of [
    [{ guest: guestProfile('비회원'), password: '123' }, '짧은 비밀번호'], [{ guest: guestProfile('비회원'), password: '    ' }, '공백 비밀번호'],
    [{ guest: guestProfile('비회원'), password: 'x'.repeat(33) }, '긴 비밀번호'], [{ guest: { mic: true, entries: [entry()] }, password: '1234' }, '이름 없음'],
    [{ guest: guestProfile('비회원', { entries: [] }), password: '1234' }, '캐릭터 없음'],
  ]) assert.equal((await api('POST', '/api/teams', { room: ROOM, tactic: null, ...body })).status, 400, why)
  assert.equal((await api('POST', '/api/teams', 'room=x', { headers: { 'content-type': 'text/plain' } })).status, 415, 'JSON 이 아니면 세기 전에 거절')
  const made = await api('POST', '/api/teams', { room: ROOM, tactic: null, guest: guestProfile('비회원 팀장'), password: '비번 1234', entry: 1 })
  assert.equal(made.status, 201, made.text)
  const { team, member: lead } = made.body
  assert.match(lead, /^g\d+$/)
  assert.deepEqual(team.members.map(m => [m.userId, m.name, m.kind, m.entries[0].char]), [[lead, '비회원 팀장', 'guest', 'klfd']])
  const tm = teamApi(api, team.id), leadAs = { as: as(lead, '비번 1234') }

  // Guest 신원 — 비밀번호 확인(GET me) · 틀리면 403 · 계정 일(프로필 · 게시판)은 401
  assert.deepEqual((await api('GET', '/api/me', undefined, leadAs)).body, { user: { id: lead, name: '비회원 팀장' }, profile: null, teamId: null })
  assert.deepEqual((await api('GET', '/api/me', undefined, { as: as(lead, '틀림') })).body, { error: '비밀번호가 맞지 않아요' })
  assert.equal((await api('PUT', '/api/me/profile', { mic: true, entries: [entry()] }, leadAs)).status, 401)
  assert.equal((await api('POST', '/api/builds', {}, leadAs)).status, 401)
  assert.equal((await api('GET', '/api/me', undefined, { as: as('g999999999', '비번 1234') })).status, 401, '없는 팀원')

  // 팀장 관리 — 수정 · 연장 · 직접 넣기(계정 아님 · 마이크 모름) · 자동완성
  assert.equal((await api('PUT', `/api/teams/${team.id}`, { room: { ...ROOM, title: '비회원 방' } }, leadAs)).body.team.room.title, '비회원 방')
  assert.equal((await tm.extend(leadAs)).status, 200)
  const acct = await person(api, { name: `자동완성${RUN}` })   // 프로필은 DB 에 남으므로 실행마다 다른 이름
  assert.equal((await api('GET', `/api/profiles?q=${RUN}`)).status, 401, '자동완성은 신원이 있어야')
  const found = await api('GET', `/api/profiles?q=${encodeURIComponent(`완성${RUN}`)}`, undefined, leadAs)
  assert.deepEqual(found.body.profiles.map(p => p.name), [`자동완성${RUN}`])
  assert.deepEqual((await api('GET', '/api/profiles?q=*', undefined, leadAs)).body, { profiles: [] })
  for (const [add, why] of [[{ nick: '', char: 'bl' }, '닉네임'], [{ nick: 'x', char: 'nope' }, '캐릭터'], [{ nick: 'x', char: 'bl', tier: '없는 티어' }, '티어']]) {
    assert.equal((await api('POST', `/api/teams/${team.id}/members`, { add }, leadAs)).status, 400, why)
  }
  const add = await api('POST', `/api/teams/${team.id}/members`, { add: { nick: '친구', char: 'bl' } }, leadAs)
  assert.equal(add.status, 201, add.text)
  const friend = add.body.team.members[1]
  assert.deepEqual([friend.name, friend.mic, friend.kind, friend.entries], ['친구', null, 'added', [{ nick: '친구', tier: '', char: 'bl' }]])
  assert.equal((await api('POST', `/api/teams/${team.id}/members`, { add: { nick: 'x', char: 'bl' } }, { as: acct.as })).status, 403, '팀장만 넣는다')
  assert.equal((await api('POST', `/api/teams/${team.id}/members`, { add: { nick: 'x', char: 'bl' } })).status, 401)
  assert.equal((await api('GET', '/api/me', undefined, { as: as(friend.userId, 'x'.repeat(4)) })).status, 401, '팀장이 넣은 팀원은 비밀번호가 없다')

  // 비회원 가입 → 다 참 → 계정 멘션만 · 팀원은 나가기만, 팀장은 방출
  const joined = await api('POST', `/api/teams/${team.id}/members`, { guest: guestProfile('비회원 팀원'), password: 'pass' })
  assert.equal(joined.status, 201, joined.text)
  const g2 = joined.body.member
  assert.equal(joined.body.team.status, 'full')
  await idle()
  const full = hooks().at(-1)
  assert.match(full.embeds[0].title, /모집 완료/)
  assert.deepEqual(full.allowed_mentions, { parse: [] }, '디스코드 계정이 없으면 아무도 멘션하지 않는다')
  assert.match(full.embeds[0].description, /\*\*친구\*\* · /, '모르는 티어 · 마이크는 줄에서 뺀다')
  assert.equal((await api('PUT', `/api/teams/${team.id}/members/${g2}`, { entry: 1 }, { as: as(g2, 'pass') })).body.team.members[2].entries[0].char, 'klfd')
  assert.equal((await tm.kick(friend.userId, { as: as(g2, 'pass') })).status, 403, '팀원은 남을 못 뺀다')
  assert.equal((await tm.kick(g2, { as: as(lead, 'pass') })).status, 403, '다른 팀원의 비밀번호로는 그 팀원일 뿐')
  assert.deepEqual(userIds((await tm.kick(friend.userId, leadAs)).body.team), [lead, g2])
  assert.deepEqual(userIds((await tm.kick(g2, { as: as(g2, 'pass') })).body.team), [lead])

  // 틀린 비밀번호: 한 IP 가 5번 넘게 틀리면 그 IP 만 10분 잠김 — 다른 IP 의 팀장은 그대로 쓴다
  const ipApi = (h, ...a) => ipApp(new Request(`http://api.test/api/me`, { headers: as(...a) })).then(r => r.status)
  for (let i = 0; i < 5; i++) assert.equal(await ipApi(ipApp, lead, '틀림'), 403)
  assert.equal(await ipApi(ipApp, lead, '비번 1234'), 429, '맞는 비밀번호도 그 IP 에서는 잠김')
  ip = '5.6.7.8'
  assert.equal(await ipApi(ipApp, lead, '비번 1234'), 200)
  assert.equal((await tm.disband(leadAs)).status, 200, '비회원 팀장이 해제')
})

dbTest('접근 비밀번호: 꺼져 있으면 누구나 · 마스터만 정하고 본다 · 켜지면 모든 API 가 ?g=토큰(봇 키는 빼고) · 10번 틀리면 그 IP 만 429 · 바꾸면 옛 토큰은 거절', async () => {
  let ip = '5.6.7.8'
  const app = start(), clock = futureClock()
  // 워커 하나 = 핸들러 하나(접근 비밀번호 줄을 30초 기억한다)
  const worker = () => createHandler({ env: { SUPABASE_URL: SUPA, SUPABASE_SECRET_KEY: KEY, SUPABASE_PUBLISHABLE_KEY: PUB, TNAB_BOT_KEY: BOT_KEY }, now: clock, fetch: app.net.fetch, log, ipOf: () => ip })
  const call = async (h, method, path, body, headers = {}) => {
    const res = await h(new Request(`http://api.test${path}`, {
      method, headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }))
    const text = await res.text()
    responses.push(text)
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  await rest('/site_gate?id=eq.1', { method: 'DELETE' })   // 지난 실행이 중간에 죽었으면 남아 있다
  const boss = uid(), other = await person(app.api)
  assert.equal((await rest('/site_masters', { method: 'POST', body: JSON.stringify({ user_id: boss, note: 'test' }) })).status, 201)
  try {
    // 꺼져 있으면 누구나 · 비밀번호를 넣어도 token null
    const w1 = worker()
    assert.deepEqual((await call(w1, 'GET', '/api/gate')).body, { on: false, ok: true })
    assert.equal((await call(w1, 'GET', '/api/teams')).status, 200)
    assert.deepEqual((await call(w1, 'POST', '/api/gate', { code: 'x' })).body, { token: null })

    // 마스터만 보고 바꾼다
    assert.deepEqual(Object.entries((await call(w1, 'GET', '/api/me', undefined, web(boss))).body).filter(([k]) => ['master', 'gate'].includes(k)), [['master', true], ['gate', null]])
    const plain = (await call(w1, 'GET', '/api/me', undefined, other.as)).body
    assert.deepEqual(['master' in plain, 'gate' in plain], [false, false], '마스터가 아니면 둘 다 없다')
    assert.equal((await call(w1, 'PUT', '/api/gate', { code: '1234' })).status, 401)
    assert.equal((await call(w1, 'PUT', '/api/gate', { code: '1234' }, other.as)).status, 403)
    assert.equal((await call(w1, 'PUT', '/api/gate', 'code=1234', { 'content-type': 'text/plain', ...web(boss) })).status, 415)
    for (const code of ['123', '   12  ', 'x'.repeat(33), `12${ctrl(10)}34`, 1234, null]) {
      assert.equal((await call(w1, 'PUT', '/api/gate', { code }, web(boss))).status, 400, JSON.stringify(code))
    }
    const set = await call(w1, 'PUT', '/api/gate', { code: '  비번 7788 ' }, web(boss))
    assert.deepEqual([set.status, set.body.code, typeof set.body.token], [200, '비번 7788', 'string'])
    const token = set.body.token

    // 켜졌다 — 처음 뜬 워커는 바로 안다. 신원 · 게시판 · 404 보다 먼저 막는다. health · 봇 키는 그대로
    const w2 = worker()
    const no = await call(w2, 'GET', '/api/teams')
    assert.deepEqual([no.status, no.body], [401, { error: '접근 비밀번호를 입력해 주세요', gate: true }])
    for (const [m, p, as] of [['GET', '/api/builds'], ['GET', '/api/me', other.as], ['GET', '/api/nope'], ['POST', '/api/teams', web(boss)]]) {
      assert.equal((await call(w2, m, p, undefined, as)).status, 401, `${m} ${p}`)
    }
    assert.equal((await call(w2, 'GET', `/api/teams?g=${token}`)).status, 200)
    assert.equal((await call(w2, 'GET', '/api/teams', undefined, bot(uid()))).status, 200, '봇 키가 맞으면 비밀번호 없이')
    assert.equal((await call(w2, 'GET', '/api/teams', undefined, { authorization: 'Bot not-the-key' })).status, 401, '틀린 봇 키는 아니다')
    assert.equal((await call(w2, 'GET', '/api/health')).status, 200)
    assert.deepEqual((await call(w2, 'GET', `/api/gate?g=${token}`)).body, { on: true, ok: true })
    assert.deepEqual((await call(w2, 'GET', '/api/gate?g=old')).body, { on: true, ok: false })
    const bossMe = (await call(w2, 'GET', `/api/me?g=${token}`, undefined, web(boss))).body
    assert.deepEqual([bossMe.master, bossMe.gate.code, typeof bossMe.gate.changedAt], [true, '비번 7788', 'number'])
    assert.ok(!JSON.stringify(bossMe).includes(token), '/me 에는 토큰이 없다')

    // 비밀번호 → 토큰(앞뒤 공백은 뗀다). 한 IP 가 10번 틀리면 맞는 비밀번호도 10분 막힌다 · 다른 IP 는 된다 · JSON 이 아니면 세기 전에 415
    assert.equal((await call(w2, 'POST', '/api/gate', 'code=x', { 'content-type': 'text/plain' })).status, 415)
    assert.deepEqual((await call(w2, 'POST', '/api/gate', { code: ' 비번 7788' })).body, { token })
    for (let i = 0; i < 10; i++) assert.equal((await call(w2, 'POST', '/api/gate', { code: `틀림${i}` })).status, 403)
    assert.equal((await call(w2, 'POST', '/api/gate', { code: '비번 7788' })).status, 429)
    ip = '5.6.7.9'
    assert.deepEqual((await call(w2, 'POST', '/api/gate', { code: '비번 7788' })).body, { token })

    // 바꾸면 새 토큰 — 옛 토큰은 거절(바꾼 워커는 바로)
    const again = await call(w2, 'PUT', '/api/gate', { code: '5555' }, web(boss))
    assert.equal(again.status, 200)
    assert.notEqual(again.body.token, token)
    assert.equal((await call(w2, 'GET', `/api/teams?g=${token}`)).status, 401)
    assert.equal((await call(w2, 'GET', `/api/teams?g=${again.body.token}`)).status, 200)
    assert.deepEqual((await call(w2, 'POST', '/api/gate', { code: '비번 7788' })).status, 403, '옛 비밀번호도')
  } finally {
    await rest('/site_gate?id=eq.1', { method: 'DELETE' })
    await rest(`/site_masters?user_id=eq.${boss}`, { method: 'DELETE' })
  }
})

test('응답 어디에도 토큰 · 봇 키 · auth_user_id · 옛 비밀번호 필드가 없다', () => {
  const all = responses.join('\n')
  for (const secret of [BOT_KEY, 'Bearer', 'web.', 'auth_user_id', 'authUserId', '00000000-0000-4000-8000', PUB, 'sb_secret', 'password', 'token_hash', 'pw_hash', 'scrypt$', '비번 1234']) {
    assert.ok(!all.includes(secret), secret)
  }
  assert.ok(responses.length > (noDb ? 150 : 500), responses.length)
})

test('서버 오류(500)는 한 번도 나지 않았다', () => {
  assert.deepEqual(logs.filter(l => l.startsWith('API 오류')), [])
})

// ---------------------------------------------------------------- 잠재력추천

const CAT = {
  slots: 10,
  colors: [{ id: 'red', name: '빨강' }, { id: 'green', name: '초록' }, { id: 'blue', name: '파랑' }],
  potentials: [{ id: 'r1', color: 'red', name: '빨강1' }, { id: 'g1', color: 'green', name: '초록1' }, { id: 'b1', color: 'blue', name: '파랑1' }],
}
const row = (...xs) => [...xs, ...Array(10 - xs.length).fill(null)]
const BUILD = { title: '픽앤롤 빌드', chars: ['bl'], body: '스크린 받고\n들어갈 때', slots: { red: row('r1', 'r1'), green: row(), blue: row('b1') } }

test('감사 로그 내용: 한글 이름 · 프로필 · 아레나 신청 · 편성표 바뀐 줄', async () => {
  const { auditLabel, profileChanges, signupChanges, planChanges } = await import('./index.mjs')
  assert.deepEqual(['DELETE /api/builds/12/comments/5', 'POST /api/teams/quick', 'DELETE /api/teams/AbC/members/g12', 'PUT /api/members/123', 'POST /api/tiers/3/like', 'PUT /api/x'].map(auditLabel),
    ['잠재력추천 댓글 삭제', '모집 빠른 참가', '모집 팀 나가기 · 내보내기', '멤버 등급 변경', '티어표 추천', null])
  assert.deepEqual(profileChanges(
    { discord_name: '갑', mic: true, entries: [{ nick: '본', char: 'bl', roles: ['scorer'] }, { nick: '부', char: 'sga' }] },
    { name: '을', mic: false, entries: [{ nick: '새', char: 'sga', roles: ['mid'] }, { nick: '본', char: 'bl', roles: ['allpos'], breakthrough: 3 }, { nick: '본', char: 'kl', roles: ['allpos'] }] }), [
    '표시 이름: 갑 → 을', '마이크: 사용 → 안 함', '본계정: 본 → 새', '계정 추가 새: 포지션 중열 · 알렉산더',
    '본 포지션: 스코어러 → 올포', '본 캐릭터 +탐슨', '본 라멜로 볼 레벨: - → 3', '계정 삭제 부'])
  assert.deepEqual(profileChanges({ discord_name: '갑', mic: true, entries: [{ nick: '본', char: 'bl' }, { nick: '본', char: 'kl' }] },
    { name: '갑', mic: true, entries: [{ nick: '본', char: 'kl' }, { nick: '본', char: 'bl' }] }), ['본 대표 캐릭터: 라멜로 볼 → 탐슨'])
  assert.deepEqual(signupChanges(null, { slots: ['sat1', 'sunfa'], nicks: ['A', 'B'], memo: '' }), ['시간: 토 1차 · 일 FA', '계정: A, B'])
  assert.deepEqual(signupChanges({ slots: ['sat1'], nicks: ['A'], memo: '' }, { slots: ['sat1', 'sun2'], nicks: ['A'], memo: '늦어요' }), ['시간: 토 1차 → 토 1차 · 일 2차', '메모: - → 늦어요'])
  const p = (u, n) => ({ u, n })
  assert.deepEqual(planChanges(
    { sat1: [[p('1', 'A'), p('2', 'B')], [p('3', 'C')]], sun1: [[p('5', 'E')]] },
    { sat1: [[p('1', 'A')], [p('3', 'C'), p('4', 'D')]], sat2: [[p('2', 'B')]], sun2: [[p('1', 'A2')]] }),
    ['B: 토 1차 1팀 → 토 2차 1팀', '−E: 일 1차 1팀', '+D: 토 1차 2팀', '+A2: 일 2차 1팀'])
  assert.deepEqual(planChanges(undefined, { sat1: [[p('1', 'A')]] }), ['+A: 토 1차 1팀'], '처음 저장')
  assert.deepEqual(planChanges({ sat1: [[p('9', 'Z')], [p('1', 'A')]] }, { sat1: [[p('1', 'A')]] }), ['−Z: 토 1차 1팀', 'A: 토 1차 2팀 → 1팀'], '앞 팀이 비어 번호가 당겨지면 옮긴 것으로')
  assert.deepEqual(planChanges({ done: [p('1', 'A')] }, { done: [p('2', 'B')] }), ['+B: 팀 없이 완료', '−A: 팀 없이 완료'])
})

test('아레나 주: 그 주 토요일(KST) · 일요일 21:30 이 지나면 다음 주 · 연말을 넘는다', async () => {
  const { arenaWeek } = await import('./index.mjs')
  for (const [at, week] of [
    ['2026-10-19T00:00+09:00', '2026-10-24'], ['2026-10-23T23:59+09:00', '2026-10-24'], ['2026-10-24T19:30+09:00', '2026-10-24'],
    ['2026-10-25T21:29+09:00', '2026-10-24'], ['2026-10-25T21:30+09:00', '2026-10-31'], ['2026-10-25T23:59+09:00', '2026-10-31'],
    ['2026-10-24T14:59Z', '2026-10-24'], ['2026-10-25T12:30Z', '2026-10-31'], ['2026-12-28T09:00+09:00', '2027-01-02'],
  ]) assert.equal(arenaWeek(Date.parse(at)), week, at)
})

dbTest('아레나: 신청(시간대 · 내 프로필 계정 · 자율참여 · 사유불참은 혼자) · 보기는 공개 · 미신청 · 프로필을 고치면 신청에도 · 편성표는 관리자만(같은 시간대 한 사람 한 번 · 3명 · 409) · 이력', async () => {
  const { arenaWeek } = await import('./index.mjs')
  let clock = futureBase()
  const { api } = start({ now: () => clock })
  const week = arenaWeek(clock)
  const a = await person(api, { name: `아레나A${RUN}`, entries: [
    entry({ nick: 'A본', tier: '', roles: ['scorer'], breakthrough: 5 }), entry({ nick: 'A본', char: 'sga', tier: '', roles: ['scorer'] }), entry({ nick: 'A부', char: 'klfd', tier: '', roles: ['center', 'mid'] }),
  ] })
  const b = await person(api, { name: `아레나B${RUN}`, entries: [entry({ nick: `B${RUN}`, roles: ['mid'] })] })
  const c = await person(api, { name: `아레나C${RUN}`, entries: [entry({ nick: `C${RUN}`, roles: ['scorer'] })] })
  const boss = await person(api, { name: `아레나관리${RUN}`, entries: [entry({ nick: `관리${RUN}` })] })
  const five = await person(api, { name: `아레나다섯${RUN}`, entries: [1, 2, 3, 4, 5].map(i => entry({ nick: `다섯${i}`, roles: ['mid'] })) })
  const signup = (who, body) => api('PUT', '/api/arena/signup', body, { as: who.as })
  const view = (w = '') => api('GET', `/api/arena${w}`).then(r => r.body)
  const plan = (who, p, version) => api('PUT', '/api/arena/plan', { week, version, plan: p }, { as: who.as })

  // 신청 검증
  for (const [body, why] of [
    [{ slots: [], nicks: ['A본'] }, '시간대 없음'], [{ slots: ['mon1'], nicks: ['A본'] }, '없는 시간대'], [{ slots: ['sat15'], nicks: ['A본'] }, '없앤 시간대(1.5차)'], [{ slots: ['sat1', 'sat1'], nicks: ['A본'] }, '같은 시간대 두 번'],
    [{ slots: ['absent', 'sat1'], nicks: ['A본'] }, '사유불참 + 시간대'], [{ slots: ['free', 'sat1'], nicks: ['A본'] }, '자율참여 + 시간대'], [{ slots: ['free', 'absent'], nicks: [] }, '자율참여 + 사유불참'], [{ slots: ['sat1'], nicks: [] }, '계정 없음'], [{ slots: ['sat1'], nicks: [`B${RUN}`] }, '남의 계정'],
    [{ slots: ['sat1'], nicks: ['A본', 'A본'] }, '같은 계정 두 번'], [{ slots: ['sat1'], nicks: ['A본'], memo: 'x'.repeat(51) }, '메모 51자'], [{ slots: 'sat1', nicks: ['A본'] }, '시간대가 배열 아님'],
  ]) assert.equal((await signup(a, body)).status, 400, why)
  assert.equal((await api('PUT', '/api/arena/signup', { slots: ['sat1'], nicks: ['x'] }, { as: web(uid()) })).status, 428, '프로필 없음')
  const noRole = await signup(boss, { slots: ['sat1'], nicks: [`관리${RUN}`] })
  assert.deepEqual([noRole.status, noRole.body.error], [400, `「관리${RUN}」 계정의 주력 포지션(1순위)을 정해 주세요`], '집계표가 1순위로 나눈다')
  assert.equal((await api('PUT', '/api/arena/signup', { slots: ['sat1'], nicks: ['x'] })).status, 401, '로그인 없음')
  const tooMany = await signup(five, { slots: ['sat1'], nicks: [1, 2, 3, 4, 5].map(i => `다섯${i}`) })
  assert.deepEqual([tooMany.status, tooMany.body.error], [400, '아레나전 참가 계정은 4개까지예요'], '한 주에 뛸 수 있는 시간대가 4번')

  const okA = await signup(a, { slots: ['sunfa', 'sun2', 'sat1', 'satfa'], nicks: ['A부', 'A본'], memo: ' 늦을 수도 ' })
  assert.deepEqual([okA.status, okA.body], [200, { week, signup: { slots: ['sat1', 'sun2', 'satfa', 'sunfa'], nicks: ['A부', 'A본'], memo: '늦을 수도', updatedAt: clock } }], '시간대는 정해진 순서로')
  clock += MIN
  assert.equal((await signup(b, { slots: ['sat1', 'sat2'], nicks: [`B${RUN}`] })).status, 200)
  assert.equal((await signup(c, { slots: ['absent'], nicks: ['무시된다'], memo: '출장' })).status, 200, '사유불참은 계정을 안 본다')

  let v = await view()
  assert.deepEqual([v.week, v.current, v.plan, v.planAt], [week, week, {}, null])
  assert.deepEqual(v.signups.map(s => [s.userId, s.owner, s.slots, s.accounts]), [
    [a.id, 'A본', ['sat1', 'sun2', 'satfa', 'sunfa'], [{ nick: 'A부', roles: ['center', 'mid'], chars: ['klfd'], bt: {} }, { nick: 'A본', roles: ['scorer'], chars: ['bl', 'sga'], bt: { bl: 5 } }]],
    [b.id, `B${RUN}`, ['sat1', 'sat2'], [{ nick: `B${RUN}`, roles: ['mid'], chars: ['bl'], bt: {} }]],
    [c.id, `C${RUN}`, ['absent'], []],
  ], '신청 순서 · 소유자 = 본계 닉네임 · 계정의 포지션 · 캐릭터 · 레벨은 프로필에서')
  assert.ok(v.missing.includes(`관리${RUN}`) && !v.missing.includes(`C${RUN}`), '미신청 = 프로필은 있는데 신청이 없는 사람(본계 닉네임) — 사유불참도 신청이다')
  clock += MIN
  assert.equal((await signup(a, { slots: ['sat1', 'sun2', 'satfa', 'sunfa'], nicks: ['A부', 'A본'] })).status, 200)
  assert.equal((await view()).signups[0].userId, a.id, '다시 저장해도 신청 순서 그대로')

  // 편성표 — 관리자만
  const p1 = { sat1: [[{ u: a.id, n: 'A본' }, { u: b.id, n: `B${RUN}` }], []], sat2: [[{ u: a.id, n: 'A부' }]] }   // 1차 · 2차는 안 겹친다
  assert.equal((await plan(a, p1, null)).status, 403, '관리자가 아니면 403')
  assert.equal((await rest('/site_admins', { method: 'POST', body: JSON.stringify({ user_id: boss.id, note: 'test' }) })).status, 201)
  assert.equal((await api('GET', '/api/me', undefined, { as: boss.as })).body.admin, true)
  for (const [p, status, why] of [
    [{ sat1: [[{ u: a.id, n: 'A본' }], [{ u: a.id, n: 'A부' }]] }, 400, '같은 시간대에 한 사람 두 계정'],
    [{ sat15: [[{ u: a.id, n: 'A본' }]] }, 400, '없앤 시간대(1.5차)'],
    [{ sat1: [[{ u: a.id, n: 'A본' }, { u: boss.id, n: `관리${RUN}` }]] }, 409, '신청 안 한 계정'],
    [{ sat1: [[{ u: a.id, n: 'A본' }, { u: b.id, n: `B${RUN}` }, { u: a.id, n: 'A부' }, { u: b.id, n: `B${RUN}` }]] }, 400, '4명'],
    [{ mon1: [] }, 400, '없는 시간대'], [{ sat1: [{ u: a.id, n: 'A본' }] }, 400, '팀이 배열 아님'], [[], 400, '배열 편성표'],
    [{ done: [{ u: boss.id, n: `관리${RUN}` }] }, 409, '팀 없이 완료도 신청한 계정만'], [{ done: { u: a.id, n: 'A본' } }, 400, '팀 없이 완료가 배열 아님'],
  ]) assert.equal((await plan(boss, p, null)).status, status, why)
  assert.equal((await api('PUT', '/api/arena/plan', { week: '2000-01-01', version: null, plan: p1 }, { as: boss.as })).status, 409, '지난 주')
  clock += MIN
  const saved = await plan(boss, p1, null)
  assert.deepEqual([saved.status, saved.body], [200, { plan: { sat1: [[{ u: a.id, n: 'A본' }, { u: b.id, n: `B${RUN}` }]], sat2: [[{ u: a.id, n: 'A부' }]] }, planAt: clock }], '빈 팀은 버린다')
  assert.equal((await plan(boss, p1, null)).status, 409, '읽은 뒤 누가 저장했으면(버전이 다르면) 409')
  assert.deepEqual([(await view()).planAt, (await view()).plan.sat1], [clock, saved.body.plan.sat1], '편성표는 누구나 본다')
  clock += MIN
  const done = await plan(boss, { ...p1, done: [{ u: b.id, n: `B${RUN}` }, { u: b.id, n: `B${RUN}` }] }, saved.body.planAt)
  assert.deepEqual([done.status, done.body.plan.done], [200, [{ u: b.id, n: `B${RUN}` }]], '팀 없이 완료 — 한 계정에 한 번')
  await rest(`/arena_plans?week=eq.${week}`, { method: 'PATCH', body: JSON.stringify({ plan: { ...done.body.plan, sat15: [[{ u: a.id, n: 'A본' }]] } }) })
  assert.equal('sat15' in (await view()).plan, false, '없앤 시간대(1.5차)는 저장돼 있어도 편성표에서 안 보인다(지난 이력에는 남는다)')
  await rest(`/arena_plans?week=eq.${week}`, { method: 'PATCH', body: JSON.stringify({ plan: done.body.plan }) })

  // 프로필에서 계정을 빼면 신청 · 편성표에서도 안 보인다
  clock += MIN
  await api('PUT', '/api/me/profile', { mic: true, entries: [entry({ nick: 'A본', char: 'sga', tier: '', roles: ['allpos'] })] }, { as: a.as })   // 올포는 1순위 하나로
  v = await view()
  assert.deepEqual(v.signups[0].accounts, [{ nick: 'A본', roles: ['allpos'], chars: ['sga'], bt: {} }])
  assert.deepEqual(v.plan.sat2, [[]], 'A부 가 빠졌다')
  // 신청 취소 → 편성표에서도 빠진다
  assert.equal((await api('DELETE', '/api/arena/signup', undefined, { as: b.as })).status, 200)
  v = await view()
  assert.deepEqual([v.signups.map(s => s.userId), v.plan.sat1, v.plan.done], [[a.id, c.id], [[{ u: a.id, n: 'A본' }]], []], '팀 없이 완료에서도 빠진다')
  assert.ok(v.missing.includes(`B${RUN}`), '취소하면 미신청')

  // 이력 · 지난 주는 보기만
  const mine = await api('GET', '/api/arena/mine', undefined, { as: a.as })
  assert.deepEqual(mine.body, { current: week, history: [{ week, slots: ['sat1', 'sun2', 'satfa', 'sunfa'], nicks: ['A부', 'A본'], memo: '', assigned: [{ slot: 'sat1', team: 1, nick: 'A본' }, { slot: 'sat2', team: 1, nick: 'A부' }] }] }, '이력은 저장된 편성표 그대로')
  clock += 8 * 24 * HOUR
  assert.notEqual(arenaWeek(clock), week)
  const past = await view(`?w=${week}`)
  assert.deepEqual([past.week, past.missing, past.signups.length], [week, [], 2], '지난 주: 미신청은 안 센다')
  const weekly = (await api('GET', '/api/arena/weekly')).body.weeks, [last, now] = weekly.slice(-2)
  assert.deepEqual([weekly.length <= 8, now.week, now.sat, last.week, last.sat, last.sun], [true, arenaWeek(clock), 0, week, 1, 1], '주별 참여: 이번 주(진행 중)까지 · 그날 시간대(FA 포함)를 신청한 사람(사유불참 · 취소 빼고)')
  assert.ok(last.members >= 5, '그 주까지 가입한 멤버')
  assert.equal((await plan(boss, p1, clock)).status, 409, '지난 주 편성표는 못 고친다')
  assert.deepEqual((await view()).signups, [], '이번 주는 새로')
  await rest(`/site_admins?user_id=eq.${boss.id}`, { method: 'DELETE' })
})

dbTest('덩크 아케이드: 두 사람이 서로를 가리키는 같은 결과를 올려야 기록 · 다르면 409 · 검증 · 보기는 공개(최근 대전 · 랭킹)', async () => {
  let clock = futureBase()
  const { api } = start({ now: () => clock })
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(k => person(api, { name: `슬램${k}${RUN}` })))
  const match = `m${RUN}`
  const report = (who, o) => api('POST', '/api/slam', { match, teams: [0, 2], score: [21, 18], ...o }, { as: who.as })
  // 검증 — 나 자신 · 같은 팀 · 점수 · 경기 번호 · 로그인
  for (const o of [{ opp: a.id, host: true }, { opp: b.id, host: true, teams: [1, 1] }, { opp: b.id, host: true, score: [-1, 3] }, { opp: b.id, host: true, teams: [0, 4] },
    { opp: b.id, host: 'yes' }, { opp: b.id, host: true, match: 'x' }, { opp: 'abc', host: true }]) {
    assert.equal((await report(a, o)).status, 400, JSON.stringify(o))
  }
  assert.equal((await api('POST', '/api/slam', { match, opp: b.id, host: true, teams: [0, 2], score: [1, 0] })).status, 401)
  assert.deepEqual((await report(a, { opp: b.id, host: true })).body, { recorded: false })   // 한쪽만 — 아직 기록되지 않는다
  assert.equal((await report(c, { opp: a.id, host: false })).status, 409, '방장은 다른 사람(B)과 했다고 올렸다')
  assert.equal((await report(b, { opp: a.id, host: false, score: [18, 21] })).status, 409, '점수가 다르다')
  assert.equal((await report(b, { opp: a.id, host: true })).status, 409, '둘 다 방장일 수 없다')
  clock += 1000
  const ok = await report(b, { opp: a.id, host: false })
  assert.equal(ok.status, 201, ok.text)
  assert.deepEqual(ok.body, { recorded: true })
  assert.deepEqual(await rows(`/slam_reports?select=user_id&match=eq.${match}`), [], '기록하면 두 결과를 지운다')
  assert.deepEqual((await report(a, { opp: b.id, host: true })).body, { recorded: false }, '이미 기록된 경기를 다시 올려도 두 번 기록되지 않는다')
  assert.equal((await rows(`/slam_matches?select=id&match=eq.${match}`)).length, 1)
  // 보기 — 로그인 없이. 가장 최근 경기가 맨 위, 방장이 home
  const v = await api('GET', '/api/slam')
  assert.equal(v.status, 200)
  assert.deepEqual(v.body.recent[0], { at: clock, home: { name: a.name, team: 0, score: 21 }, away: { name: b.name, team: 2, score: 18 } })
  const rank = await rows(`/slam_ranking?select=name,wins,losses,draws,games&user_id=in.(${a.id},${b.id})&order=wins.desc`)
  assert.deepEqual(rank, [{ name: a.name, wins: 1, losses: 0, draws: 0, games: 1 }, { name: b.name, wins: 0, losses: 1, draws: 0, games: 1 }])
  assert.ok(v.body.ranking.every(r => Object.keys(r).join() === 'name,wins,losses,draws,games'), 'ID 는 내보내지 않는다')
  // 하루 지난 한쪽 결과는 다음 올리기 때 지운다
  clock += 86_400_001
  await api('POST', '/api/slam', { match: `n${RUN}`, opp: a.id, host: false, teams: [1, 3], score: [3, 3] }, { as: c.as })
  assert.deepEqual(await rows(`/slam_reports?select=user_id&match=eq.${match}`), [])
})

dbTest('덩크 서바이버: 업적 · 기록은 로그인한 사람마다 — 합쳐서 저장(업적은 먼저 단 시각, 기록은 큰 쪽) · 검증 · 감사 로그 없음', async () => {
  const { api } = start()
  const [a, b] = await Promise.all(['A', 'B'].map(k => person(api, { name: `서바${k}${RUN}` })))
  const save = (who, body) => api('PUT', '/api/survive', body, { as: who.as })
  assert.equal((await api('GET', '/api/survive')).status, 401)
  assert.equal((await save({ as: {} }, { ach: {}, stats: {} })).status, 401)
  assert.deepEqual((await api('GET', '/api/survive', undefined, { as: a.as })).body, { ach: {}, stats: {} }, '처음엔 빈 저장')
  for (const body of [null, { ach: {} }, { ach: [], stats: {} }, { ach: { 'Bad-Key': 1 }, stats: {} }, { ach: {}, stats: { kills: -1 } }, { ach: {}, stats: { kills: 1.5 } },
    { ach: {}, stats: { kills: '9' } }, { ach: Object.fromEntries(Array.from({ length: 401 }, (_, i) => [`a${i}`, 1])), stats: {} }]) {
    assert.equal((await save(a, body)).status, 400, JSON.stringify(body)?.slice(0, 80))
  }
  const one = await save(a, { ach: { run1: 500, surv5: 900 }, stats: { kills: 300, best_0: 320 } })
  assert.equal(one.status, 200, one.text)
  // 옛 기기(업적 하나 · 작은 기록)가 올려도 줄지 않는다 — 업적은 먼저 단 시각, 기록은 큰 쪽
  const two = await save(a, { ach: { run1: 100, lv20: 2000 }, stats: { kills: 120, runs: 4 } })
  assert.deepEqual(two.body, { ach: { run1: 100, surv5: 900, lv20: 2000 }, stats: { kills: 300, best_0: 320, runs: 4 } })
  assert.deepEqual((await api('GET', '/api/survive', undefined, { as: a.as })).body, two.body)
  assert.deepEqual((await api('GET', '/api/survive', undefined, { as: b.as })).body, { ach: {}, stats: {} }, '남의 저장은 안 보인다')
  assert.deepEqual(await rows(`/audit_log?select=action&user_id=eq.${a.id}&action=eq.PUT%20%2Fapi%2Fsurvive`), [], '판마다 오는 저장은 감사 로그에 안 남긴다')
})

dbTest('덩크 서바이버 랭킹: 맵마다 사람마다 최고 기록 한 줄(오래 버틴 순 → 많이 쓰러뜨린 순) · 검증 · 보기는 공개 · 로그인하면 내 순위', async () => {
  const { api } = start()
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(k => person(api, { name: `랭킹${k}${RUN}` })))
  const map = 'roof', run = (who, o) => api('POST', '/api/survive/run', { map, hero: 'james', secs: 300, kills: 900, lvl: 20, ...o }, { as: who.as })
  assert.equal((await api('POST', '/api/survive/run', { map, hero: 'james', secs: 1, kills: 1, lvl: 1 })).status, 401)
  for (const o of [{ map: 'moon' }, { hero: 'nobody' }, { secs: 1801 }, { secs: -1 }, { kills: 1.5 }, { lvl: '3' }, { secs: 10, kills: 5000 }, { map: 'chal', secs: 86401 },
    { skills: 'block' }, { skills: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, { skills: ['Block'] }, { skills: ['block++'] }, { skills: ['block', 'block'] }, { skills: [1] }]) {
    assert.equal((await run(a, o)).status, 400, JSON.stringify(o))
  }
  const ch = await run(a, { map: 'chal', secs: 3600, kills: 9000, hero: 'sga' })   // 챌린지는 30분을 넘겨도 된다 · 새 캐릭터
  assert.equal(ch.status, 200, ch.text)
  assert.equal(ch.body.mine.secs, 3600)
  // 로컬 DB 에는 지난 실행의 기록도 있다 — 이번 실행 것은 그보다 높게(1800초 + 처치 수로 가린다)
  const top = (await rows(`/survive_best?select=kills&map=eq.${map}&secs=eq.1800&order=kills.desc&limit=1`))[0]?.kills ?? 0
  const K = top + 1000
  const r1 = await run(a, { secs: 1800, kills: K, hero: 'klfd', skills: ['three+', 'block', 'press'] })
  assert.equal(r1.status, 200, r1.text)
  assert.deepEqual(r1.body, { best: true, mine: { rank: 1, hero: 'klfd', secs: 1800, kills: K, lvl: 20 }, pts: Math.round((Math.floor(K / 150) + 40 + 300) * 1.5) }, '포인트 — 처치/150 + 레벨×2 + 초/6, 30분 생존 1.5배')
  assert.equal(ch.body.pts, Math.floor(9000 / 150) + 40 + 600, '챌린지는 1.5배가 없다')
  assert.deepEqual((await run(a, { secs: 1700, kills: K + 500 })).body.best, false, '더 짧게 버틴 판은 기록이 안 바뀐다')
  assert.deepEqual((await run(b, { secs: 1800, kills: K + 10 })).body.mine.rank, 1, '같은 시간이면 많이 쓰러뜨린 쪽이 위')
  assert.deepEqual((await run(c, { secs: 1800, kills: K + 10 })).body.mine.rank, 1, '똑같으면 같은 순위')
  assert.equal((await run(a, { secs: 1800, kills: K + 20, lvl: 99, skills: ['three+', 'block+', 'press', 'dunk'] })).body.mine.rank, 1, '더 나아지면 바꾼다')
  // 보기 — 로그인 없이. 맵마다, ID 는 내보내지 않는다
  const v = await api('GET', '/api/survive/ranking')
  assert.equal(v.status, 200)
  assert.deepEqual(Object.keys(v.body.ranking), ['park', 'arena', 'roof', 'chal'])
  assert.equal(v.body.mine, undefined)
  assert.deepEqual(v.body.ranking.roof.slice(0, 3).map(r => [r.rank, r.name, r.kills]), [[1, a.name, K + 20], [2, b.name, K + 10], [2, c.name, K + 10]])
  assert.ok(v.body.ranking.roof.every(r => Object.keys(r).join() === 'rank,name,hero,secs,kills,lvl,skills'))
  assert.deepEqual(v.body.ranking.roof.slice(0, 2).map(r => r.skills), [['three+', 'block+', 'press', 'dunk'], []], '그 기록의 스킬 — 안 보낸 판은 빈 목록')
  const m = await api('GET', '/api/survive/ranking', undefined, { as: b.as })
  assert.deepEqual(m.body.mine, { roof: { rank: 2, hero: 'james', secs: 1800, kills: K + 10, lvl: 20 } }, '로그인하면 내 기록 · 순위')
  assert.deepEqual(await rows(`/audit_log?select=action&user_id=eq.${a.id}&action=eq.POST%20%2Fapi%2Fsurvive%2Frun`), [], '판마다 오는 기록은 감사 로그에 안 남긴다')
  // 리더보드 — 최근 기록(판마다 한 줄, 포인트) · 구매 내역. 보기는 공개, 로그인하면 내 것도. ID 는 내보내지 않는다
  const buy = (who, body) => api('POST', '/api/survive/buy', body, { as: who.as })
  assert.equal((await api('POST', '/api/survive/buy', { skin: 'fit_gold', price: 2600 })).status, 401)
  for (const body of [null, { skin: 'Bad-Skin', price: 10 }, { skin: 'fit_gold' }, { skin: 'fit_gold', price: 0 }, { skin: 'fit_gold', price: 1.5 }, { skin: 'fit_gold', price: '9' }]) assert.equal((await buy(a, body)).status, 400, JSON.stringify(body))
  assert.equal((await buy(a, { skin: 'fit_gold', price: 2600 })).status, 200)
  assert.equal((await buy(a, { skin: 'fit_gold', price: 2600 })).status, 200, '같은 스킨을 또 올려도 한 줄')
  assert.equal((await buy(b, { skin: 'ball_cat', price: 4000 })).status, 200)
  const lg = await api('GET', '/api/survive/log')
  assert.equal(lg.status, 200)
  assert.equal(lg.body.mine, undefined)
  assert.ok(lg.body.runs.every(r => Object.keys(r).join() === 'name,map,hero,secs,kills,lvl,skills,pts,at'))
  assert.deepEqual(lg.body.buys.slice(0, 2).map(x => [x.name, x.skin, x.price]), [[b.name, 'ball_cat', 4000], [a.name, 'fit_gold', 2600]], '최근 구매 — 새 것부터')
  const la = await api('GET', '/api/survive/log', undefined, { as: a.as })
  assert.deepEqual(la.body.mine.buys.map(x => x.skin), ['fit_gold'], '내 구매는 내 것만')
  assert.equal(la.body.mine.runs[0].kills, K + 20, '내 최근 기록 — 새 것부터')
  assert.equal(la.body.mine.runs[0].pts, Math.round((Math.floor((K + 20) / 150) + 99 * 2 + 300) * 1.5))
  assert.ok(la.body.mine.runs.every(r => r.name === a.name))
  assert.deepEqual(await rows(`/audit_log?select=action&user_id=eq.${a.id}&action=eq.POST%20%2Fapi%2Fsurvive%2Fbuy`), [], '구매도 감사 로그에 안 남긴다')
})

dbTest('감사 로그: 바꾼 요청(성공)만 누가 · 무엇을 · 무엇에 · 바뀐 내용 — 읽기 · 실패는 안 남긴다 · 함수 키로도 못 고친다 · 보기는 슈퍼관리자만(최근 것부터 · 사람별 · 더 보기)', async () => {
  const { api, idle } = start({ potentials: CAT })
  const id = uid(), as = web(id, '감사'), boss = uid(), bossAs = web(boss, '보스')
  const rows = async () => (await rest(`/audit_log?select=user_id,user_name,action,status,label,target,detail&user_id=eq.${id}&order=id`)).json()
  assert.equal((await api('PUT', '/api/me/profile', { mic: true, entries: [entry()] }, { as })).status, 200)
  assert.equal((await api('PUT', '/api/me/profile', { mic: false, entries: [entry({ roles: ['allpos'], breakthrough: 3 }), entry({ nick: '부캐', char: 'sga' })] }, { as })).status, 200)
  assert.equal((await api('GET', '/api/me', undefined, { as })).status, 200)
  assert.equal((await api('PUT', '/api/me/profile', { mic: 'x', entries: [entry()] }, { as })).status, 400)
  const b = await api('POST', '/api/builds', BUILD, { as }), bid = b.body.build.id
  assert.equal(b.status, 201)
  assert.equal((await api('DELETE', `/api/builds/${bid}`, undefined, { as })).status, 200)
  await idle()
  const me = { user_id: id, user_name: '감사' }
  assert.deepEqual(await rows(), [
    { ...me, action: 'PUT /api/me/profile', status: 200, label: '프로필 저장', target: '감사', detail: ['프로필 만듦 — 이름 감사 · 마이크 사용', '계정 보노: 포지션 없음 · 라멜로 볼'] },
    { ...me, action: 'PUT /api/me/profile', status: 200, label: '프로필 저장', target: '감사', detail: ['마이크: 사용 → 안 함', '보노 포지션: 없음 → 올포', '보노 라멜로 볼 레벨: - → 3', '계정 추가 부캐: 포지션 없음 · 알렉산더'] },
    { ...me, action: 'POST /api/builds', status: 201, label: '잠재력추천 글 쓰기', target: `#${bid} 픽앤롤 빌드`, detail: ['캐릭터: 라멜로 볼'] },
    { ...me, action: `DELETE /api/builds/${bid}`, status: 200, label: '잠재력추천 글 삭제', target: `#${bid} 픽앤롤 빌드`, detail: null },
  ])
  assert.equal((await rest(`/audit_log?user_id=eq.${id}`, { method: 'DELETE' })).ok, false, '지울 수 없다')
  assert.equal((await rest(`/audit_log?user_id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ user_name: 'x' }) })).ok, false, '고칠 수 없다')
  assert.equal((await rows()).length, 4)

  // 보기 — 슈퍼관리자만. 최근 것부터 · ?who= 그 사람만 · ?before= 더 보기
  assert.equal((await api('GET', '/api/audit', undefined, { as })).status, 403)
  assert.equal((await rest('/site_masters', { method: 'POST', body: JSON.stringify({ user_id: boss, note: 'test' }) })).status, 201)
  try {
    const all = await api('GET', `/api/audit?who=${id}`, undefined, { as: bossAs })
    assert.equal(all.status, 200)
    assert.deepEqual(all.body.logs.map(l => l.label), ['잠재력추천 글 삭제', '잠재력추천 글 쓰기', '프로필 저장', '프로필 저장'])
    assert.deepEqual(Object.keys(all.body.logs[0]).sort(), ['action', 'at', 'detail', 'id', 'label', 'target', 'userId', 'userName'])
    assert.deepEqual(all.body.logs[0].detail, [], '바뀐 내용 줄이 없으면 빈 배열')
    const more = await api('GET', `/api/audit?who=${id}&before=${all.body.logs[1].id}`, undefined, { as: bossAs })
    assert.deepEqual([more.body.logs.map(l => l.label), more.body.next], [['프로필 저장', '프로필 저장'], null])
    assert.equal((await api('POST', '/api/audit', {}, { as: bossAs })).status, 404)
  } finally { await rest(`/site_masters?user_id=eq.${boss}`, { method: 'DELETE' }) }
})

test('멤버 관리: 로그인 수단 — Auth 사용자 목록의 providers 를 프로필의 auth_user_id 로 잇고(디스코드 먼저), 못 읽으면 ID 로 짐작', async () => {
  const [admin, both, bot, kakao] = ['100000000000000001', '100000000000000002', '100000000000000003', 'k4242']
  const rows = {
    '/rest/v1/site_admins': [{ user_id: admin }],
    '/rest/v1/recruit_profiles': [admin, both, bot, kakao].map(id => ({ discord_user_id: id, discord_name: id, auth_user_id: id === bot ? null : fakeUuid(id), entries: [], created_at: 0, updated_at: 0 })),
  }
  const app = start({ db: u => [200, u.pathname === '/rest/v1/rpc/recruit_hit' ? '1' : JSON.stringify(rows[u.pathname] ?? [])] })
  const users = [[admin, ['discord']], [both, ['kakao', 'discord']], [kakao, ['kakao']]].map(([id, providers]) => ({ id: fakeUuid(id), app_metadata: { providers } }))
  const logins = async reply => {
    app.net.outReply = u => u.pathname === '/auth/v1/admin/users' ? reply : [204]
    const r = await app.api('GET', '/api/members', undefined, { as: web(admin) })
    assert.equal(r.status, 200, r.text)
    return Object.fromEntries(r.body.members.map(m => [m.userId, m.logins]))
  }
  assert.deepEqual(await logins([200, { users }]), { [admin]: ['discord'], [both]: ['discord', 'kakao'], [bot]: ['discord'], [kakao]: ['kakao'] })
  const call = app.net.out.find(o => o.url.includes('/auth/v1/admin/users'))
  assert.deepEqual([new URL(call.url).search, call.headers.apikey], ['?per_page=1000', 'sb_secret_test'])
  assert.deepEqual(await logins([500, {}]), { [admin]: ['discord'], [both]: ['discord'], [bot]: ['discord'], [kakao]: ['kakao'] }, 'Auth 장애 — 목록은 그대로')
})

dbTest('멤버 관리: 관리자만 · 목록(등급 · 본계정 · 계정 수 · 마지막 신청 주) · 임명 · 해제 · 탈퇴(프로필 · 신청 · 권한 · 이끌던 팀) · 슈퍼관리자와 본인은 못 바꾼다', async () => {
  const { arenaWeek } = await import('./index.mjs')
  const clock = futureBase()
  const { api } = start({ now: () => clock })
  const boss = await person(api, { name: `멤버보스${RUN}`, entries: [entry({ nick: `보스${RUN}`, roles: ['scorer'] })] })
  const adm = await person(api, { name: `멤버관리${RUN}`, entries: [entry({ nick: `관리${RUN}`, roles: ['mid'] })] })
  const m1 = await person(api, { name: `멤버1${RUN}`, entries: [entry({ nick: `일${RUN}`, roles: ['center'] }), entry({ nick: `일부${RUN}`, char: 'sga' })] })
  const m2 = await person(api, { name: `멤버2${RUN}`, entries: [entry({ nick: `이${RUN}`, roles: ['scorer'] })] })
  const post = body => ({ method: 'POST', body: JSON.stringify(body) })
  assert.equal((await rest('/site_masters', post({ user_id: boss.id, note: 'test' }))).status, 201)
  assert.equal((await rest('/site_admins', post({ user_id: adm.id, note: 'test' }))).status, 201)
  const list = who => api('GET', '/api/members', undefined, { as: who.as })
  const setRole = (who, id, role) => api('PUT', `/api/members/${id}`, { role }, { as: who.as })
  const kick = (who, id) => api('DELETE', `/api/members/${id}`, undefined, { as: who.as })

  assert.equal((await api('GET', '/api/members')).status, 401)
  assert.equal((await list(m1)).status, 403, '일반 멤버는 못 본다')
  assert.equal((await setRole(m1, m2.id, 'admin')).status, 403)
  assert.equal((await kick(m1, m2.id)).status, 403)

  assert.equal((await api('PUT', '/api/arena/signup', { slots: ['sat1'], nicks: [`일${RUN}`] }, { as: m1.as })).status, 200)
  const team = await create(api, m1)   // 팀원모집 팀장 — 탈퇴하면 팀도 해제
  assert.equal(team.status, 201)
  let l = (await list(adm)).body.members
  const at = id => l.findIndex(m => m.userId === id)
  assert.deepEqual(l[at(m1.id)], { userId: m1.id, name: m1.name, main: `일${RUN}`, accounts: 2, role: 'member', lastWeek: arenaWeek(clock), attend: { now: 'in', streak: 1, missed: 0, total: 1 }, updatedAt: clock, logins: ['discord'] })
  assert.deepEqual([l[at(boss.id)].role, l[at(adm.id)].role, l[at(m2.id)].lastWeek], ['master', 'admin', null])
  assert.ok(at(boss.id) < at(adm.id) && at(adm.id) < at(m1.id), '슈퍼관리자 → 관리자 → 멤버 순')

  // 출석: 이번 주에 아직 신청 안 한 m2 — 지난주(자율참여 — 출석이다) · 2주 전 · 4주 전에 나왔고 3주 전은 사유불참 → 사유불참은 건너뛰어 3주 연속(이번 주는 아직)
  const cur = arenaWeek(clock), wk = n => new Date(Date.parse(`${cur}T00:00:00Z`) - n * 7 * 86_400_000).toISOString().slice(0, 10)
  const sign = (u, week, slots = ['sat1']) => rest('/arena_signups', post({ week, user_id: u, slots, nicks: [], updated_at: clock }))
  for (const r of [await sign(m2.id, wk(1), ['free']), await sign(m2.id, wk(2)), await sign(m2.id, wk(3), ['absent']), await sign(m2.id, wk(4))]) assert.equal(r.status, 201)
  // adm — 5주 전에 가입, 그 뒤로 한 번도 안 나왔고 2주 전만 사유불참 → 사유불참 주는 빼고 4주째 미참석(이번 주 사유불참도 안 센다)
  await rest(`/recruit_profiles?discord_user_id=eq.${adm.id}`, { method: 'PATCH', body: JSON.stringify({ created_at: clock - 35 * 86_400_000 }) })
  for (const r of [await sign(adm.id, cur, ['absent']), await sign(adm.id, wk(2), ['absent'])]) assert.equal(r.status, 201)
  l = (await list(boss)).body.members
  assert.deepEqual(l[at(m2.id)].attend, { now: null, streak: 3, missed: 0, total: 3 })
  assert.deepEqual(l[at(adm.id)].attend, { now: 'absent', streak: 0, missed: 4, total: 0 })
  assert.deepEqual(l[at(boss.id)].attend, { now: null, streak: 0, missed: 0, total: 0 }, '이번 주에 가입 — 셀 주가 없다')

  // 임명 · 해제 — 관리자가 된 사람은 바로 관리할 수 있다
  assert.deepEqual((await setRole(adm, m2.id, 'admin')).body, { userId: m2.id, role: 'admin' })
  assert.equal((await list(m2)).status, 200)
  assert.equal((await api('GET', '/api/me', undefined, { as: m2.as })).body.admin, true)
  assert.equal((await setRole(m2, m2.id, 'member')).status, 400, '본인은 못 바꾼다')
  assert.deepEqual((await setRole(adm, m2.id, 'member')).body, { userId: m2.id, role: 'member' })
  assert.equal((await list(m2)).status, 403)

  // 슈퍼관리자 · 본인 · 형식
  for (const [r, status, why] of [
    [await setRole(adm, boss.id, 'member'), 403, '슈퍼관리자 등급'], [await kick(adm, boss.id), 403, '슈퍼관리자 탈퇴'],
    [await kick(adm, adm.id), 400, '본인 탈퇴'], [await setRole(adm, m2.id, 'master'), 400, '없는 등급'],
    [await setRole(adm, '123456789012345678', 'admin'), 404, '없는 멤버'], [await kick(adm, 'nope'), 404, 'ID 형식'],
  ]) assert.equal(r.status, status, why)

  // 탈퇴 — 프로필 · 아레나 신청 · 이끌던 팀이 없어진다. 관리자를 탈퇴시키면 권한도 빠진다
  assert.deepEqual((await kick(adm, m1.id)).body, { ok: true })
  assert.deepEqual(await rows(`/recruit_profiles?select=discord_user_id&discord_user_id=eq.${m1.id}`), [])
  assert.deepEqual(await rows(`/arena_signups?select=user_id&user_id=eq.${m1.id}`), [])
  assert.equal((await api('GET', `/api/teams/${team.body.team.id}`)).status, 404)
  assert.equal((await api('GET', '/api/me', undefined, { as: m1.as })).body.profile, null, '다시 들어오면 새로 가입')
  await setRole(adm, m2.id, 'admin')
  assert.equal((await kick(boss, m2.id)).status, 200)
  assert.deepEqual(await rows(`/site_admins?select=user_id&user_id=eq.${m2.id}`), [])
  l = (await list(boss)).body.members
  assert.ok(at(m1.id) < 0 && at(m2.id) < 0)

  await rest(`/site_masters?user_id=eq.${boss.id}`, { method: 'DELETE' })
  await rest(`/site_admins?user_id=eq.${adm.id}`, { method: 'DELETE' })
})

dbTest('본인 탈퇴: 프로필 · 신청 · 이끌던 팀 · 관리자 권한 → 카카오 연결 끊기 → 로그인 정보(Auth 관리 API, secret key) · 슈퍼관리자 · 봇은 못 한다', async () => {
  const clock = futureBase()
  const { api, net, idle } = start({ now: () => clock, env: { KAKAO_ADMIN_KEY: 'kakao-admin' } })
  const post = body => ({ method: 'POST', body: JSON.stringify(body) })
  const withKakao = new Set(), plain = net.authReply
  net.authReply = token => {
    const id = token.split('.')[1]
    if (!withKakao.has(id)) return plain(token)
    const u = authUser(id)
    u.identities.push({ identity_id: '20000000-0000-4000-8000-000000000000', id: '4321', user_id: u.id, provider: 'kakao', identity_data: {} })
    return json(200, u)
  }
  const quit = who => api('DELETE', '/api/me', undefined, { as: who.as })
  const a = await person(api, { name: `탈퇴${RUN}`, entries: [entry({ nick: `탈${RUN}`, roles: ['scorer'] })] })
  withKakao.add(a.id)
  a.as = web(a.id, 'kakao')   // 새 토큰 — 같은 토큰은 60초 기억해서 카카오를 붙이기 전 신원이 남아 있다
  assert.equal((await rest('/site_admins', post({ user_id: a.id, note: 'test' }))).status, 201)
  assert.equal((await api('PUT', '/api/arena/signup', { slots: ['sat1'], nicks: [`탈${RUN}`] }, { as: a.as })).status, 200)
  assert.equal((await api('PUT', '/api/survive', { ach: { run1: 1 }, stats: {} }, { as: a.as })).status, 200)
  assert.equal((await api('POST', '/api/survive/run', { map: 'park', hero: 'james', secs: 60, kills: 50, lvl: 5 }, { as: a.as })).status, 200)
  const team = await create(api, a)
  assert.equal(team.status, 201)

  assert.deepEqual((await quit(a)).body, { ok: true })
  assert.deepEqual(await rows(`/recruit_profiles?select=discord_user_id&discord_user_id=eq.${a.id}`), [])
  assert.deepEqual(await rows(`/arena_signups?select=user_id&user_id=eq.${a.id}`), [])
  assert.deepEqual(await rows(`/site_admins?select=user_id&user_id=eq.${a.id}`), [])
  assert.deepEqual(await rows(`/survive_saves?select=user_id&user_id=eq.${a.id}`), [], '덩크 서바이버 업적도 지운다')
  assert.deepEqual(await rows(`/survive_best?select=user_id&user_id=eq.${a.id}`), [], '덩크 서바이버 랭킹 기록도 지운다')
  assert.deepEqual(await rows(`/survive_runs?select=user_id&user_id=eq.${a.id}`), [], '덩크 서바이버 최근 기록도 지운다')
  assert.equal((await api('GET', `/api/teams/${team.body.team.id}`)).status, 404, '이끌던 팀은 해제')
  const [kak, del] = net.out
  assert.deepEqual([kak.url, kak.headers, kak.body], ['https://kapi.kakao.com/v1/user/unlink', { authorization: 'KakaoAK kakao-admin' }, 'target_id_type=user_id&target_id=4321'])
  assert.deepEqual([del.method, del.url, del.headers], ['DELETE', `${SUPA}/auth/v1/admin/users/${fakeUuid(a.id)}`, { apikey: KEY }], 'secret key 는 apikey 에만(Authorization 에 못 싣는다)')
  await idle()
  const [log] = await rows(`/audit_log?select=label,target,detail&user_id=eq.${a.id}&action=eq.DELETE%20%2Fapi%2Fme`)
  assert.deepEqual(log, { label: '본인 탈퇴', target: `탈퇴${RUN}`, detail: ['프로필 · 게임 계정 · 아레나 신청 · 관리자 권한 삭제', '이끌던 모집 팀 해제', '로그인 정보 삭제(디스코드 · 카카오)'] })

  // 로그인 정보를 못 지우면 503 — 사이트 데이터는 이미 지웠고, 아직 로그인돼 있으니 다시 누르면 된다(이미 없으면 404 도 성공)
  const b = await person(api, { name: `탈퇴2${RUN}` })
  net.outReply = () => [500, {}]
  assert.deepEqual((await quit(b)).body, { error: '로그인 정보 삭제에 실패했어요. 잠시 뒤에 다시 시도해 주세요' })
  assert.deepEqual(await rows(`/recruit_profiles?select=discord_user_id&discord_user_id=eq.${b.id}`), [])
  net.outReply = () => [404, {}]
  assert.equal((await quit(b)).status, 200)

  // 슈퍼관리자 · 봇은 못 한다(아무것도 안 지운다)
  net.out.length = 0
  const boss = await person(api, { name: `탈퇴보스${RUN}` }), robot = await person(api, { kind: 'bot', name: `탈퇴봇${RUN}` })
  assert.equal((await rest('/site_masters', post({ user_id: boss.id, note: 'test' }))).status, 201)
  assert.deepEqual([(await quit(boss)).status, (await quit(robot)).status], [403, 400])
  assert.equal((await rows(`/recruit_profiles?select=discord_user_id&discord_user_id=in.(${boss.id},${robot.id})`)).length, 2)
  assert.equal(net.out.length, 0)
})

dbTest('잠재력추천: 글 · 검증 · 필터 · 추천 · 댓글 · 권한', async () => {
  const { api } = start({ potentials: CAT })
  const a = { id: uid() }, b = { id: uid() }
  a.as = web(a.id, '작성자'); b.as = web(b.id, '구경꾼')
  const pos = PLAYERS.get('bl').pos

  assert.deepEqual((await api('POST', '/api/builds', BUILD)).body, LOGIN)
  const bad = async (patch, msg) => {
    const r = await api('POST', '/api/builds', { ...BUILD, ...patch }, { as: a.as })
    assert.equal(r.status, 400, r.text)
    assert.match(r.body.error, msg)
  }
  await bad({ title: '' }, /제목/)
  await bad({ chars: [] }, /추천 캐릭터/)
  await bad({ chars: ['bl', 'bl'] }, /추천 캐릭터/)
  await bad({ chars: ['없는캐릭'] }, /추천 캐릭터/)
  await bad({ slots: { ...BUILD.slots, red: row('g1') } }, /빨강 칸에 없는/)   // 색이 다른 잠재력
  await bad({ slots: { ...BUILD.slots, red: row({ p: 'r1', lv: 5 }) } }, /빨강 칸에 없는/)   // 옛 { p, lv } 모양
  await bad({ slots: { ...BUILD.slots, red: row().slice(1) } }, /빨강 잠재력 칸/)
  await bad({ slots: { red: row(), green: row(), blue: row() } }, /한 칸 이상/)

  const c = await api('POST', '/api/builds', { ...BUILD, evil: 1 }, { as: a.as })
  assert.equal(c.status, 201, c.text)
  const id = c.body.build.id
  assert.equal(c.body.build.author, '작성자')
  assert.equal(c.body.build.body, '스크린 받고\n들어갈 때')
  assert.equal(c.body.build.evil, undefined)

  // 목록: 공개 · 필터 · 정렬
  const list = async qs => (await api('GET', `/api/builds${qs}`)).body.builds
  const [first] = await list('')
  assert.equal(first.id, id)
  assert.deepEqual(first.slots, BUILD.slots)
  assert.ok((await list('?char=bl')).some(x => x.id === id))
  assert.ok(!(await list(`?char=${[...PLAYERS.keys()].find(k => k !== 'bl')}`)).some(x => x.id === id))
  assert.ok((await list(`?pos=${pos}`)).some(x => x.id === id))
  assert.ok(!(await list(`?pos=${pos % 5 + 1}`)).some(x => x.id === id))

  // 추천 켜기 · 끄기, 내가 추천했는지는 토큰을 붙였을 때만
  const like = who => api('POST', `/api/builds/${id}/like`, undefined, { as: who.as })
  assert.deepEqual((await like(b)).body, { liked: true, likes: 1 })
  assert.deepEqual((await like(a)).body, { liked: true, likes: 2 })
  assert.deepEqual((await like(b)).body, { liked: false, likes: 1 })
  assert.equal((await api('GET', `/api/builds/${id}`, undefined, { as: a.as })).body.liked, true)
  assert.equal((await api('GET', `/api/builds/${id}`)).body.liked, false)
  assert.equal((await api('GET', `/api/builds/${id}`, undefined, { as: { authorization: 'Bearer nope' } })).body.liked, false)
  assert.equal((await api('POST', '/api/builds/999999999999/like', undefined, { as: b.as })).status, 404)

  // 댓글: 로그인해야 쓰고, 지우기는 쓴 사람만
  assert.deepEqual((await api('POST', `/api/builds/${id}/comments`, { body: '좋아요' })).body, LOGIN)
  assert.equal((await api('POST', `/api/builds/${id}/comments`, { body: ' ' }, { as: b.as })).status, 400)
  assert.equal((await api('POST', `/api/builds/${id}/comments`, { body: '좋아요' }, { as: b.as })).status, 201)
  let d = (await api('GET', `/api/builds/${id}`)).body
  assert.equal(d.build.comments, 1)
  assert.deepEqual(d.comments.map(x => [x.author, x.body]), [['구경꾼', '좋아요']])
  const cid = d.comments[0].id
  assert.equal((await api('DELETE', `/api/builds/${id}/comments/${cid}`, undefined, { as: a.as })).status, 403)
  assert.equal((await api('DELETE', `/api/builds/${id}/comments/${cid}`, undefined, { as: b.as })).status, 200)
  assert.equal((await api('GET', `/api/builds/${id}`)).body.build.comments, 0)

  // 추천순: 추천 1 인 이 글이 방금 쓴 추천 0 글보다 앞
  const c2 = await api('POST', '/api/builds', BUILD, { as: b.as })
  const byLikes = await list('?sort=likes')
  assert.ok(byLikes.findIndex(x => x.id === id) < byLikes.findIndex(x => x.id === c2.body.build.id))

  // 고치기 · 지우기는 쓴 사람만. 지우면 추천 · 댓글도 같이 없어진다
  assert.equal((await api('PUT', `/api/builds/${id}`, { ...BUILD, title: '남의 글' }, { as: b.as })).status, 403)
  const e = await api('PUT', `/api/builds/${id}`, { ...BUILD, title: '고친 제목' }, { as: a.as })
  assert.equal(e.body.build.title, '고친 제목')
  assert.equal(e.body.build.likes, 1)
  assert.equal((await api('DELETE', `/api/builds/${id}`, undefined, { as: b.as })).status, 403)
  assert.equal((await api('DELETE', `/api/builds/${id}`, undefined, { as: a.as })).status, 200)
  assert.equal((await api('GET', `/api/builds/${id}`)).status, 404)
  assert.deepEqual(await rows(`/potential_likes?build_id=eq.${id}`), [])
  await api('DELETE', `/api/builds/${c2.body.build.id}`, undefined, { as: b.as })
})

// ---------------------------------------------------------------- 영상

dbTest('영상: 유튜브 주소 · 분류 · 중복 · 필터 · 추천 · 댓글 · 권한', async () => {
  const { api } = start()
  const a = { id: uid() }, b = { id: uid() }
  a.as = web(a.id, '올린이'); b.as = web(b.id, '구경꾼')
  // 실행마다 다른 영상 id — youtube 는 unique 라 지난 실행의 글과 겹치면 409
  const vid = n => `${RUN.slice(-8)}${String(n).padStart(3, '_')}`
  const V = { url: `https://youtu.be/${vid(1)}?t=30`, title: '픽앤롤 강의', category: 'lecture', chars: ['bl'], body: '' }

  assert.deepEqual((await api('POST', '/api/videos', V)).body, LOGIN)
  const bad = async (patch, msg) => {
    const r = await api('POST', '/api/videos', { ...V, ...patch }, { as: a.as })
    assert.equal(r.status, 400, r.text)
    assert.match(r.body.error, msg)
  }
  await bad({ url: 'https://vimeo.com/123' }, /유튜브/)
  await bad({ url: `https://youtube.com/watch?v=${vid(1)}x` }, /유튜브/)   // 12자
  await bad({ category: 'nope' }, /분류/)
  await bad({ chars: ['bl', 'bl'] }, /캐릭터/)
  await bad({ title: '' }, /제목/)

  // 주소 모양은 여러 가지 — 전부 같은 id 로
  for (const [n, url] of [[2, `https://www.youtube.com/watch?feature=share&v=${vid(2)}`], [3, `m.youtube.com/shorts/${vid(3)}`], [4, `https://www.youtube.com/live/${vid(4)}?si=x`]]) {
    const r = await api('POST', '/api/videos', { ...V, url, chars: [], category: 'highlight' }, { as: a.as })
    assert.equal(r.status, 201, r.text)
    assert.equal(r.body.video.youtube, vid(n))
    assert.deepEqual(r.body.video.chars, [])
  }
  const c = await api('POST', '/api/videos', V, { as: a.as })
  assert.equal(c.status, 201, c.text)
  const id = c.body.video.id
  assert.deepEqual([c.body.video.youtube, c.body.video.category, c.body.video.author], [vid(1), 'lecture', '올린이'])
  assert.equal((await api('POST', '/api/videos', { ...V, url: `https://www.youtube.com/watch?v=${vid(1)}` }, { as: b.as })).status, 409)

  // 목록: 분류 · 캐릭터 필터, limit
  const list = async qs => (await api('GET', `/api/videos${qs}`)).body.videos
  // 이전 · 다음 = 올린 순서. 방금 올린 글은 다음이 없고, 이전은 바로 앞에 올린 글
  const nav = (await api('GET', `/api/videos/${id}`)).body
  assert.equal(nav.next, null)
  assert.deepEqual(nav.prev, { id: id - 1, title: V.title })   // 앞 반복에서 올린 vid(4)
  assert.equal((await api('GET', `/api/videos/${id - 1}`)).body.next.id, id)
  assert.equal((await api('GET', '/api/builds/999999999999')).body.prev, undefined)   // 잠재력추천에는 없다
  const lectures = await list('?cat=lecture&limit=2')
  assert.equal(lectures[0].id, id)
  assert.ok(lectures.length <= 2 && lectures.every(x => x.category === 'lecture'))
  assert.ok((await list('?char=bl')).some(x => x.id === id))
  assert.ok(!(await list('?cat=highlight')).some(x => x.id === id))

  // 추천 · 댓글 · 권한은 잠재력추천과 같은 코드 — 한 번씩만
  assert.deepEqual((await api('POST', `/api/videos/${id}/like`, undefined, { as: b.as })).body, { liked: true, likes: 1 })
  assert.equal((await api('POST', `/api/videos/${id}/comments`, { body: '잘 봤어요' }, { as: b.as })).status, 201)
  const d = (await api('GET', `/api/videos/${id}`, undefined, { as: b.as })).body
  assert.deepEqual([d.liked, d.video.comments, d.comments[0].body], [true, 1, '잘 봤어요'])
  assert.equal((await api('PUT', `/api/videos/${id}`, { ...V, title: '남의 글' }, { as: b.as })).status, 403)
  assert.equal((await api('PUT', `/api/videos/${id}`, { ...V, title: '고친 제목' }, { as: a.as })).body.video.title, '고친 제목')   // 자기 영상 id 는 중복 아님
  for (const x of await list('')) if (x.authorId === a.id) assert.equal((await api('DELETE', `/api/videos/${x.id}`, undefined, { as: a.as })).status, 200)
  assert.equal((await api('GET', `/api/videos/${id}`)).status, 404)
  assert.deepEqual(await rows(`/video_comments?video_id=eq.${id}`), [])
})

// ---------------------------------------------------------------- 커스텀 전술

dbTest('커스텀 전술: 보드 검증 · 좋아요순 목록 · 댓글 없음 · 권한', async () => {
  const { api } = start()
  const a = { id: uid() }, b = { id: uid() }
  a.as = web(a.id, '전술가'); b.as = web(b.id, '구경꾼')
  const T = { title: '내 픽앤롤', body: '스크린 뒤 숏롤\n코너는 45도로', preset: 'pnr', board: { tokens: [boardToken(), boardToken({ key: 'd1', side: 'def', playerId: 'nope', routes: [] })] } }

  assert.deepEqual((await api('POST', '/api/tactics', T)).body, LOGIN)
  const bad = async (patch, msg) => {
    const r = await api('POST', '/api/tactics', { ...T, ...patch }, { as: a.as })
    assert.equal(r.status, 400, r.text)
    assert.match(r.body.error, msg)
  }
  await bad({ title: '' }, /전술 이름/)
  await bad({ body: '' }, /전술 설명/)
  await bad({ board: { tokens: [] } }, /한 명 이상/)
  await bad({ preset: 'nope' }, /없는 전술/)

  const c = await api('POST', '/api/tactics', T, { as: a.as })
  assert.equal(c.status, 201, c.text)
  const t = c.body.tactic
  assert.deepEqual([t.title, t.author, t.preset, t.chars], ['내 픽앤롤', '전술가', 'pnr', ['bl']])   // 없는 선수 id 는 chars 에서 빠진다
  assert.equal(t.board.tokens[0].evil, undefined)                                                   // 보드는 서버가 다시 만든다
  assert.deepEqual(t.board.tokens[0].routes[0].pts, [[0.5, 0.66], [0, 1]])                          // 코트 밖 좌표는 잘린다

  // 좋아요순 목록 — 방금 올린 두 개 중 좋아요 1 인 쪽이 앞. 목록에는 보드가 없다
  const t2 = (await api('POST', '/api/tactics', { ...T, title: '두 번째' }, { as: b.as })).body.tactic
  assert.deepEqual((await api('POST', `/api/tactics/${t.id}/like`, undefined, { as: b.as })).body, { liked: true, likes: 1 })
  const list = (await api('GET', '/api/tactics?sort=likes')).body.tactics
  assert.ok(list.findIndex(x => x.id === t.id) < list.findIndex(x => x.id === t2.id))
  assert.equal(list[0].board, undefined)
  const d = (await api('GET', `/api/tactics/${t.id}`, undefined, { as: b.as })).body
  assert.deepEqual([d.liked, d.comments, d.prev], [true, [], undefined])
  assert.equal((await api('POST', `/api/tactics/${t.id}/comments`, { body: 'x' }, { as: b.as })).status, 404)   // 댓글은 없다

  assert.equal((await api('DELETE', `/api/tactics/${t.id}`, undefined, { as: b.as })).status, 403)
  for (const [x, who] of [[t, a], [t2, b]]) assert.equal((await api('DELETE', `/api/tactics/${x.id}`, undefined, { as: who.as })).status, 200)
  assert.deepEqual(await rows(`/custom_tactic_likes?tactic_id=eq.${t.id}`), [])
})

// ---------------------------------------------------------------- 티어표

dbTest('티어표: 검증 · 미출시 선수 · 최신순/추천순 · 댓글 · 권한', async () => {
  const { api } = start()
  const a = { id: uid() }, b = { id: uid() }
  a.as = web(a.id, '티어장인'); b.as = web(b.id, '구경꾼')
  const cn = data('upcoming.json').players.find(p => p.server !== 'kr').id
  const T = { title: '내 티어', body: '솔랭 기준', tiers: [{ label: 'S', color: '#ff7f7f', ids: ['bl', cn] }, { label: 'A', color: '#ffbf7f', ids: [] }] }

  assert.deepEqual((await api('POST', '/api/tiers', T)).body, LOGIN)
  const bad = async (patch, msg) => {
    const r = await api('POST', '/api/tiers', { ...T, ...patch }, { as: a.as })
    assert.equal(r.status, 400, r.text)
    assert.match(r.body.error, msg)
  }
  await bad({ title: '' }, /제목/)
  await bad({ tiers: [] }, /1~12줄/)
  await bad({ tiers: [{ label: 'S', color: 'red', ids: ['bl'] }] }, /티어 정보/)
  await bad({ tiers: [{ label: 'S', color: '#ffffff', ids: ['nope'] }] }, /없는 선수/)
  await bad({ tiers: [{ label: 'S', color: '#ffffff', ids: ['bl'] }, { label: 'A', color: '#ffffff', ids: ['bl'] }] }, /두 번/)
  await bad({ tiers: [{ label: 'S', color: '#ffffff', ids: [] }] }, /한 명 이상/)

  const c = await api('POST', '/api/tiers', T, { as: a.as })
  assert.equal(c.status, 201, c.text)
  const t = c.body.tier
  assert.deepEqual([t.author, t.chars, t.tiers[0].ids], ['티어장인', ['bl'], ['bl', cn]])   // chars 는 한국 서버 선수만

  const t2 = (await api('POST', '/api/tiers', { ...T, title: '두 번째' }, { as: b.as })).body.tier
  assert.deepEqual((await api('POST', `/api/tiers/${t.id}/like`, undefined, { as: b.as })).body, { liked: true, likes: 1 })
  const list = async sort => (await api('GET', `/api/tiers?sort=${sort}`)).body.tiers
  const at = (l, x) => l.findIndex(y => y.id === x.id)
  const [byNew, byLikes] = [await list('new'), await list('likes')]
  assert.ok(at(byNew, t2) < at(byNew, t) && at(byLikes, t) < at(byLikes, t2))
  assert.deepEqual(byNew[at(byNew, t)].tiers, t.tiers)   // 목록 카드도 티어를 그린다
  assert.equal((await api('POST', `/api/tiers/${t.id}/comments`, { body: '동의' }, { as: b.as })).status, 201)
  const d = (await api('GET', `/api/tiers/${t.id}`, undefined, { as: b.as })).body
  assert.deepEqual([d.liked, d.tier.comments, d.comments[0].body], [true, 1, '동의'])

  assert.equal((await api('PUT', `/api/tiers/${t.id}`, T, { as: b.as })).status, 403)
  assert.equal((await api('PUT', `/api/tiers/${t.id}`, { ...T, title: '고침' }, { as: a.as })).body.tier.title, '고침')
  for (const [x, who] of [[t, a], [t2, b]]) assert.equal((await api('DELETE', `/api/tiers/${x.id}`, undefined, { as: who.as })).status, 200)
  assert.deepEqual(await rows(`/tier_list_comments?list_id=eq.${t.id}`), [])
})

// ---------------------------------------------------------------- 조합표

dbTest('조합표: 검증 · 추천 잠재력 · 상대 조합(3명 세트) · ids 목록 · 댓글 · 권한', async () => {
  const { api } = start()
  const a = { id: uid() }, b = { id: uid() }
  a.as = web(a.id, '조합장인'); b.as = web(b.id, '구경꾼')
  const [p1, p2, p3, p4, p5, p6] = [...PLAYERS.keys()]
  const C = {
    title: '스페이싱 조합', body: '외곽 셋', chars: [p1, p2, p3], builds: [7, null, null],
    matchups: { easy: { chars: [p4], combos: [[p4, p5, p6]] }, hard: { chars: [p5], combos: [] } },
  }

  assert.deepEqual((await api('POST', '/api/combos', C)).body, LOGIN)
  const bad = async (patch, msg) => {
    const r = await api('POST', '/api/combos', { ...C, ...patch }, { as: a.as })
    assert.equal(r.status, 400, r.text)
    assert.match(r.body.error, msg)
  }
  const set = [p1, p2, p3]
  await bad({ title: '' }, /조합 이름/)
  await bad({ chars: [p1, p2] }, /3명 골라/)
  await bad({ chars: [p1, p1, p2] }, /3명 골라/)
  await bad({ builds: [1, 2] }, /추천 잠재력/)
  await bad({ builds: ['1', null, null] }, /추천 잠재력/)
  await bad({ matchups: { easy: { chars: [p4] }, hard: { chars: [p4] } } }, /같이 넣었어요/)
  await bad({ matchups: { easy: { combos: [set] }, hard: { combos: [[p3, p1, p2]] } } }, /같이 넣었어요/)   // 순서만 다르면 같은 조합
  await bad({ matchups: { easy: { combos: [set, [p2, p3, p1]] } } }, /두 번/)
  await bad({ matchups: { easy: { combos: [[p1, p2]] } } }, /편한 조합 선수를 3명/)
  await bad({ matchups: { easy: { combos: [3] } } }, /편한 조합 선수를 3명/)
  await bad({ matchups: { easy: { combos: Array(11).fill(set) } } }, /10개까지/)
  await bad({ matchups: { hard: { chars: ['nope'] } } }, /힘든 캐릭터/)

  const c = await api('POST', '/api/combos', { ...C, tiers: ['골드'], evil: 1 }, { as: a.as })
  assert.equal(c.status, 201, c.text)
  const x = c.body.combo
  assert.deepEqual([x.author, x.chars, x.builds, x.matchups.easy, x.tiers, x.evil], ['조합장인', C.chars, C.builds, C.matchups.easy, undefined, undefined])
  // 선택 칸은 비워도 된다
  const min = (await api('POST', '/api/combos', { title: '최소', chars: [p3, p4, p5] }, { as: b.as })).body.combo
  assert.deepEqual([min.builds, min.matchups, min.body], [[null, null, null], { easy: { chars: [], combos: [] }, hard: { chars: [], combos: [] } }, ''])
  const y = (await api('PUT', `/api/combos/${x.id}`, { ...C, matchups: { ...C.matchups, hard: { chars: [p5], combos: [set] } } }, { as: a.as })).body.combo
  assert.deepEqual(y.matchups.hard.combos, [set])

  // ?ids= 로 고른 글만 — 없는 번호는 빠진다. 다른 게시판도 같다
  const ids = (await api('GET', `/api/combos?ids=${min.id},${x.id},999999999999`)).body.combos.map(z => z.id).sort()
  assert.deepEqual(ids, [x.id, min.id].sort())
  assert.equal((await api('GET', '/api/combos?ids=1;drop')).status, 200)   // 모양이 틀리면 무시
  assert.ok((await api('GET', `/api/combos?char=${p5}`)).body.combos.some(z => z.id === min.id))

  assert.deepEqual((await api('POST', `/api/combos/${x.id}/like`, undefined, { as: b.as })).body, { liked: true, likes: 1 })
  assert.equal((await api('POST', `/api/combos/${x.id}/comments`, { body: '좋은 조합' }, { as: b.as })).status, 201)
  const d = (await api('GET', `/api/combos/${x.id}`, undefined, { as: b.as })).body
  assert.deepEqual([d.liked, d.combo.comments, d.comments[0].body], [true, 1, '좋은 조합'])

  assert.equal((await api('PUT', `/api/combos/${x.id}`, C, { as: b.as })).status, 403)
  for (const [z, who] of [[x, a], [min, b]]) assert.equal((await api('DELETE', `/api/combos/${z.id}`, undefined, { as: who.as })).status, 200)
  assert.deepEqual(await rows(`/combo_comments?combo_id=eq.${x.id}`), [])
})

// ---------------------------------------------------------------- 향우회

dbTest('향우회: 글 · 분류 · 답변 상태 · 채택 · 잠금 · 내공 랭킹 · 알림 · 조회수 · 쪽 나누기', async () => {
  const { api } = start()
  const a = { id: uid() }, b = { id: uid() }, c = { id: uid() }
  a.as = web(a.id, '질문러'); b.as = web(b.id, `답변왕${RUN}`); c.as = web(c.id, '구경꾼')
  const Q = { category: 'qna', chars: ['bl'], title: '스크린 언제 걸어요?', body: '픽앤롤\n타이밍' }

  assert.deepEqual((await api('POST', '/api/club', Q)).body, LOGIN)
  for (const [patch, msg] of [[{ category: 'nope' }, /분류/], [{ chars: [] }, /향우회 캐릭터/], [{ chars: ['bl', 'weisblk'] }, /향우회 캐릭터/], [{ body: '' }, /내용/]]) {
    const r = await api('POST', '/api/club', { ...Q, ...patch }, { as: a.as })
    assert.equal(r.status, 400, r.text)
    assert.match(r.body.error, msg)
  }
  const q = (await api('POST', '/api/club', Q, { as: a.as })).body.post
  assert.deepEqual([q.category, q.adopted, q.body], ['qna', null, '픽앤롤\n타이밍'])
  const tip = (await api('POST', '/api/club', { ...Q, category: 'tip', title: '꿀팁' }, { as: a.as })).body.post

  const list = async qs => (await api('GET', `/api/club${qs}`)).body.club.map(x => x.id)
  assert.ok((await list('?cat=qna&char=bl')).includes(q.id))
  assert.ok(!(await list('?cat=qna')).includes(tip.id))
  assert.ok((await list('?state=open')).includes(q.id))
  assert.ok(!(await list('?state=open')).includes(tip.id))   // 상태는 질문답변 글만

  // 댓글 — 알림은 내 글에 달린 남의 댓글만
  const say = (who, body) => api('POST', `/api/club/${q.id}/comments`, { body }, { as: who.as })
  for (const [who, body] of [[b, '들어가기 직전에'], [a, '고마워요'], [c, '아무 때나']]) assert.equal((await say(who, body)).status, 201)
  const cs = (await api('GET', `/api/club/${q.id}`)).body.comments, [cb, ca, cc] = cs.map(x => x.id)
  assert.deepEqual((await api('GET', '/api/club/alerts', undefined, { as: a.as })).body.alerts.map(x => [x.id, x.postId, x.title, x.author]),
    [[cc, q.id, Q.title, '구경꾼'], [cb, q.id, Q.title, `답변왕${RUN}`]])
  assert.deepEqual((await api('GET', '/api/club/alerts', undefined, { as: b.as })).body.alerts, [])
  assert.equal((await api('GET', '/api/club/alerts')).status, 401)

  // 채택 — 질문 쓴 사람이 남의 댓글 하나만, 한 번만
  const adopt = (who, comment, id = q.id) => api('POST', `/api/club/${id}/adopt`, { comment }, { as: who.as })
  assert.equal((await adopt(c, cb)).status, 403)
  assert.equal((await adopt(a, ca)).status, 400)
  assert.equal((await adopt(a, 999999999999)).status, 404)
  assert.equal((await adopt(a, cb, tip.id)).status, 400)
  assert.equal((await api('POST', `/api/builds/${q.id}/adopt`, { comment: cb }, { as: a.as })).status, 404)   // 다른 게시판엔 없다
  const ok = await adopt(a, cb)
  assert.equal(ok.status, 200, ok.text)
  assert.equal(ok.body.post.adopted, cb)
  assert.equal((await adopt(a, cc)).status, 409)
  assert.ok((await list('?state=done')).includes(q.id))
  assert.ok(!(await list('?state=open')).includes(q.id))

  // 채택된 질문 · 답변은 못 고치고 못 지운다. 다른 댓글은 지울 수 있다
  assert.equal((await api('PUT', `/api/club/${q.id}`, Q, { as: a.as })).status, 409)
  assert.equal((await api('DELETE', `/api/club/${q.id}`, undefined, { as: a.as })).status, 409)
  assert.equal((await api('DELETE', `/api/club/${q.id}/comments/${cb}`, undefined, { as: b.as })).status, 409)
  assert.equal((await api('DELETE', `/api/club/${q.id}/comments/${cc}`, undefined, { as: c.as })).status, 200)

  // 내공 랭킹 — 캐릭터마다 · 전체, 채택 하나에 10
  const rank = async qs => (await api('GET', `/api/club/ranking${qs}`)).body.ranking.find(r => r.name === `답변왕${RUN}`)
  for (const qs of ['?char=bl', '']) assert.deepEqual(await rank(qs), { name: `답변왕${RUN}`, adopted: 1, points: 10, rank: (await rank(qs)).rank })
  assert.equal(await rank('?char=weisblk'), undefined)
  const all = (await api('GET', '/api/club/ranking')).body.ranking
  assert.ok(all.every((r, i) => !i || r.adopted < all[i - 1].adopted ? r.rank === i + 1 : r.rank === all[i - 1].rank))

  // 조회수 — ?view=1 일 때만 오른다
  assert.equal((await api('GET', `/api/club/${tip.id}?view=1`)).body.post.views, 1)
  assert.equal((await api('GET', `/api/club/${tip.id}`)).body.post.views, 1)
  assert.equal((await api('GET', `/api/club?char=bl&cat=tip`)).body.club.find(x => x.id === tip.id).views, 1)

  // 쪽 나누기 — ?page 면 전체 글 수(total)도, limit 개씩 건너뛴다
  const pg = async n => (await api('GET', `/api/club?limit=1&page=${n}`)).body
  const [p1, p2] = [await pg(1), await pg(2)]
  assert.ok(p1.total >= 2, JSON.stringify(p1))
  assert.equal(p1.club.length, 1)
  assert.ok(p2.club[0].id < p1.club[0].id)
  assert.equal((await api('GET', '/api/club?limit=1')).body.total, undefined)

  assert.equal((await api('DELETE', `/api/club/${tip.id}`, undefined, { as: a.as })).status, 200)
})

dbTest('향우회 참조: 다른 게시판 글 · 글 안에서 만든 잠재력 · 전술', async () => {
  const { api } = start({ potentials: CAT })
  const a = { id: uid() }
  a.as = web(a.id, '참조러')
  const P = { category: 'qna', chars: ['bl'], title: '이 빌드 어때요?', body: '봐 주세요' }
  const tok = { key: 'o1', side: 'off', label: '볼핸들러', playerId: 'bl', x: 0.5, y: 2, routes: [{ kind: 'move', pts: [[0.5, 0.7], [0.4, 0.3]] }] }
  const refs = [
    { kind: 'builds', id: 3 }, { kind: 'videos', id: 3 }, { kind: 'tactics', id: 7 }, { kind: 'tiers', id: 1 },
    { kind: 'build', slots: BUILD.slots, evil: 1 },
    { kind: 'tactic', board: { tokens: [tok] }, preset: 'pnr' },
  ]
  const bad = async (refs, msg) => {
    const r = await api('POST', '/api/club', { ...P, refs }, { as: a.as })
    assert.equal(r.status, 400, r.text)
    assert.match(r.body.error, msg)
  }
  await bad(refs, /5개까지/)
  await bad([{ kind: 'builds', id: 3 }, { kind: 'builds', id: 3 }], /두 번/)
  await bad([{ kind: 'teams', id: 3 }], /참조 정보/)
  await bad([{ kind: 'builds', id: '3' }], /참조 정보/)
  await bad([{ kind: 'builds', id: 0 }], /참조 정보/)
  await bad(['builds'], /참조 정보/)
  await bad([{ kind: 'build', slots: { red: row(), green: row(), blue: row() } }], /한 칸 이상/)
  await bad([{ kind: 'build', slots: { ...BUILD.slots, red: row('g1') } }], /빨강 칸에 없는/)
  await bad([{ kind: 'tactic', board: { tokens: [] } }], /한 명 이상/)
  await bad([{ kind: 'tactic', board: { tokens: [tok] }, preset: 'nope' }], /없는 전술/)

  // 다른 게시판 번호 · 다른 종류의 같은 번호는 된다. 만든 것은 검증한 모양으로(모르는 칸은 빼고, 좌표는 코트 안으로)
  const c = await api('POST', '/api/club', { ...P, refs: refs.slice(1) }, { as: a.as })
  assert.equal(c.status, 201, c.text)
  const want = [
    { kind: 'videos', id: 3 }, { kind: 'tactics', id: 7 }, { kind: 'tiers', id: 1 },
    { kind: 'build', slots: BUILD.slots },
    { kind: 'tactic', board: { tokens: [{ ...tok, y: 1 }] }, preset: 'pnr' },
  ]
  assert.deepEqual(c.body.post.refs, want)
  const id = c.body.post.id
  assert.deepEqual((await api('GET', `/api/club/${id}`)).body.post.refs, want)
  assert.equal((await api('GET', '/api/club?cat=qna&char=bl')).body.club.find(x => x.id === id).refs, undefined, '목록에는 안 싣는다')

  // 고치기 — 빼면 빠지고, 안 보내면 없는 것으로
  assert.equal((await api('PUT', `/api/club/${id}`, { ...P, refs: [{ kind: 'combos', id: 2 }] }, { as: a.as })).status, 200)
  assert.deepEqual((await api('GET', `/api/club/${id}`)).body.post.refs, [{ kind: 'combos', id: 2 }])
  assert.equal((await api('PUT', `/api/club/${id}`, P, { as: a.as })).status, 200)
  assert.deepEqual((await api('GET', `/api/club/${id}`)).body.post.refs, [])
  assert.equal((await api('DELETE', `/api/club/${id}`, undefined, { as: a.as })).status, 200)
})

dbTest('향우회 그림: 올리기 · 검사 · 글 · 댓글에 붙이기 · 지우면 Storage 에서도', async () => {
  const app = start(), { api, net, idle } = app
  const a = { id: uid() }, b = { id: uid() }
  a.as = web(a.id, '그림러'); b.as = web(b.id, '댓글러')
  const up = (who, bytes, type = 'image/webp') => app.handler(new Request('http://api.test/api/club/images', { method: 'POST', headers: { ...who?.as, 'content-type': type }, body: bytes }))
    .then(async r => ({ status: r.status, body: await r.json() }))
  const webp = n => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 '), Buffer.alloc(n)])

  assert.equal((await up(null, webp(10))).status, 401)
  assert.equal((await up(a, Buffer.from('\x89PNG\r\n\x1a\n0000'), 'image/png')).status, 415)
  assert.equal((await up(a, webp(300 * 1024))).status, 413)
  assert.equal(net.storage.length, 0)
  const [i1, i2] = [(await up(a, webp(100))).body.name, (await up(a, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]), 'image/jpeg')).body.name]
  assert.match(i1, new RegExp(`^${a.id}_[A-Za-z0-9_-]{16}\\.webp$`))
  assert.match(i2, /\.jpg$/)
  assert.deepEqual(net.storage.map(x => [x.method, x.path, x.headers['content-type'], x.headers.apikey]),
    [['POST', `/storage/v1/object/club/${i1}`, 'image/webp', KEY], ['POST', `/storage/v1/object/club/${i2}`, 'image/jpeg', KEY]])
  const bi = (await up(b, webp(10))).body.name
  net.storageReply = () => [500, { error: 'boom' }]
  assert.equal((await up(a, webp(10))).status, 503)
  net.storageReply = () => [200, {}]

  // 글 — 내가 올린 그림만, 5장까지
  const P = { category: 'free', chars: ['bl'], title: '사진', body: '봐 주세요' }
  assert.equal((await api('POST', '/api/club', { ...P, images: [bi] }, { as: a.as })).status, 400)
  assert.equal((await api('POST', '/api/club', { ...P, images: ['../evil.webp'] }, { as: a.as })).status, 400)
  assert.equal((await api('POST', '/api/club', { ...P, images: Array(6).fill(0).map((_, k) => `${a.id}_${'x'.repeat(15)}${k}.webp`) }, { as: a.as })).status, 400)
  const post = (await api('POST', '/api/club', { ...P, images: [i1, i2] }, { as: a.as })).body.post
  assert.deepEqual(post.images, [i1, i2])
  assert.deepEqual((await api('GET', '/api/club?cat=free&char=bl')).body.club.find(x => x.id === post.id).images, [i1, i2])

  // 댓글 — 그림만 달아도 된다(1장까지)
  const say = (who, body) => api('POST', `/api/club/${post.id}/comments`, body, { as: who.as })
  assert.equal((await say(b, { body: '', images: [] })).status, 400)
  assert.equal((await say(b, { body: '', images: [bi, bi] })).status, 400)
  assert.equal((await say(b, { body: '', images: [i1] })).status, 400)   // 남의 그림
  assert.equal((await say(b, { body: '', images: [bi] })).status, 201)
  const [c] = (await api('GET', `/api/club/${post.id}`)).body.comments
  assert.deepEqual([c.body, c.images], ['', [bi]])

  // 고쳐서 뺀 그림 · 지운 댓글 · 지운 글의 그림은 Storage 에서도
  const drops = async () => { await idle(); const d = net.storage.filter(x => x.method === 'DELETE').map(x => JSON.parse(x.body).prefixes); net.storage.length = 0; return d }
  net.storage.length = 0
  assert.equal((await api('PUT', `/api/club/${post.id}`, { ...P, images: [i2] }, { as: a.as })).status, 200)
  assert.deepEqual(await drops(), [[i1]])
  const extra = (await up(b, webp(10))).body.name
  assert.equal((await say(b, { body: '하나 더', images: [extra] })).status, 201)
  const cid = (await api('GET', `/api/club/${post.id}`)).body.comments.find(x => x.body === '하나 더').id
  assert.equal((await api('DELETE', `/api/club/${post.id}/comments/${cid}`, undefined, { as: b.as })).status, 200)
  assert.deepEqual(await drops(), [[extra]])
  assert.equal((await api('DELETE', `/api/club/${post.id}`, undefined, { as: a.as })).status, 200)
  assert.deepEqual(await drops(), [[i2, bi]])

  // 붙이기 전에 뺀 그림 — 내 것만
  assert.equal((await api('DELETE', `/api/club/images/${bi}`, undefined, { as: a.as })).status, 404)
  assert.equal((await api('DELETE', `/api/club/images/${i1}`, undefined, { as: a.as })).status, 200)
  assert.deepEqual(await drops(), [[i1]])
})
