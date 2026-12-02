// 향우회 — 캐릭터별 커뮤니티: 게시판(분류 · 답변 상태 · 캐릭터 필터, 최신순) · 글(질문답변은 쓴 사람이 댓글 하나를 채택) · 내공 랭킹 · 내 글에 달린 댓글(알림).
// 글에는 참조(다른 게시판 글 · 글 안에서 만든 잠재력 · 전술)를 붙인다.
// 게시판 공용 부분은 board.js, 잠재력 판은 potboard.js, 코트는 court.js, 알림을 3분마다 묻는 것은 auth.js 의 watchReplies(사이트 어느 페이지에서나)
import { mountTop, loadKakao, faceOf, shareFace, encodeState } from './app.js?v=21e084d3'
import { api, notifyOn, setNotify, watchReplies, SUPABASE_URL } from './auth.js?v=653410db'
import { $, h, P, ago, loadData, startAuth, loggedIn, charGrid, listView, itemView, showItem, sheet, faces, data, auth, me } from './board.js?v=5e31a102'
import { viewer, thinRoutes } from './court.js?v=81584c40'
import { loadPotentials, newSlots, slotEditor, boardView, totalsView, usedView, summaryView, totals, plus } from './potboard.js?v=6b4bb629'

let cfg, catName, tactics   // data/club.json · 분류 id → 이름 · data/tactics.json(기본 전술 이름)
const SEEN = 'club.seen'   // 알림 탭에서 마지막으로 본 댓글 id — 탭의 빨간 숫자
const store = {
  get: k => { try { return localStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { localStorage.setItem(k, v) } catch {} },
}
const postUrl = x => `${location.origin}/club/?p=${x.id}`
const catTag = id => h('span', { className: `vd-cat is-${id}` }, catName.get(id) || id)
const stateTag = x => x.category === 'qna' && h('span', { className: `cl-state${x.adopted ? ' is-done' : ''}` }, x.adopted ? '답변완료' : '답변대기')
/** 오늘 쓴 글은 시:분, 올해는 월.일, 그 전은 연.월.일 (DC 갤러리처럼) */
const when = ms => {
  const d = new Date(ms), now = new Date(), p = n => String(n).padStart(2, '0')
  if (d.toDateString() === now.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`
  return `${d.getFullYear() === now.getFullYear() ? '' : `${String(d.getFullYear()).slice(2)}.`}${p(d.getMonth() + 1)}.${p(d.getDate())}`
}
/** 목록 한 줄: 번호 · 분류 · 제목 [댓글] 상태 · 향우회 · 글쓴이 · 작성일 · 조회 · 추천 — 줄 머리는 club/index.html 의 .cl-head */
const row = x => {
  const char = P(x.chars[0])
  return h('a', { className: 'cl-row', href: `?p=${x.id}` },
    h('span', { className: 'cl-no' }, x.id),
    h('span', { className: 'cl-cat' }, catTag(x.category)),
    h('span', { className: 'cl-title' }, h('b', {}, x.title), x.images.length > 0 && h('i', { title: `사진 ${x.images.length}장` }, '🖼'), x.comments > 0 && h('em', {}, `[${x.comments}]`), stateTag(x)),
    h('span', { className: 'cl-who', title: `${char.name} 향우회` }, h('img', { src: faceOf(char), alt: '' }), char.short || char.name),
    h('span', { className: 'cl-author' }, x.author),
    h('span', { className: 'cl-date', title: new Date(x.createdAt).toLocaleString('ko-KR') }, when(x.createdAt)),
    h('span', { className: 'cl-views' }, x.views),
    h('span', { className: 'cl-likes' }, x.likes))
}

// ---------------------------------------------------------------- 그림 — 웹용으로 줄여 올리고(Storage 공개 버킷 club) 이름만 글 · 댓글에

const imgUrl = name => `${SUPABASE_URL}/storage/v1/object/public/club/${name}`
const SIDE = 1280, TARGET = 200 * 1024   // 긴 변 1280px · 200KB 아래로(서버 한도 300KB)

/** 그림 파일 → WebP(안 되는 브라우저는 JPEG) Blob. 긴 변 1280px · 품질 0.75 에서 시작해 200KB 를 넘으면 0.8배씩 줄인다.
 *  다시 그리므로 사진 속 위치 정보(EXIF)는 빠지고, 움직이는 GIF 는 첫 장면만 남는다 */
async function shrink(file) {
  let bmp
  try { bmp = await createImageBitmap(file) } catch { throw new Error('이 그림은 읽을 수 없어요 — PNG · JPEG · WebP 로 올려 주세요') }
  let scale = Math.min(1, SIDE / Math.max(bmp.width, bmp.height)), blob
  for (let i = 0; i < 6; i++) {
    const c = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(bmp.width * scale)), height: Math.max(1, Math.round(bmp.height * scale)) })
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height)
    blob = await new Promise(r => c.toBlob(r, 'image/webp', 0.75))
    if (blob?.type !== 'image/webp') blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.8))   // 옛 사파리는 WebP 로 못 굽는다
    if (blob.size <= TARGET) break
    scale *= 0.8
  }
  bmp.close()
  return blob
}

/**
 * 그림 고르기 — 📷 버튼 · 붙여넣기(클립보드) · 끌어 놓기. 넣는 즉시 줄여서 올리고 이름만 들고 있다.
 * kept = 고치는 글에 이미 있던 그림(빼도 바로 지우지 않는다 — 저장하면 서버가 지운다). 새로 올린 것을 빼면 바로 지운다
 */
function imagePicker(max, kept = []) {
  const items = kept.map(name => ({ name, kept: true }))
  const input = h('input', { type: 'file', accept: 'image/*', multiple: max > 1, hidden: true, onchange: () => { add([...input.files]); input.value = '' } })
  const btn = h('button', { type: 'button', className: 'cl-attach-btn', onclick: () => input.click() })
  const thumbs = h('div', { className: 'cl-thumbs' }), err = h('small', { className: 'rc-err', hidden: true })
  const paint = () => {
    btn.textContent = `📷 사진 ${items.length}/${max}`
    btn.disabled = items.length >= max
    thumbs.replaceChildren(...items.map(it => h('span', { className: `cl-thumb${it.busy ? ' is-busy' : ''}` },
      h('img', { src: it.url || imgUrl(it.name), alt: '' }),
      !it.busy && h('button', { type: 'button', 'aria-label': '사진 빼기', onclick: () => drop1(it) }, '✕'))))
  }
  async function add(files) {
    files = files.filter(f => f.type.startsWith('image/'))
    if (!files.length || !await loggedIn()) return
    err.hidden = true
    if (files.length > max - items.length) { err.textContent = `사진은 ${max}장까지 붙일 수 있어요`; err.hidden = false }
    for (const f of files.slice(0, max - items.length)) {
      const it = { url: URL.createObjectURL(f), busy: true }
      items.push(it)
      paint()
      try { it.name = (await api('/club/images', { method: 'POST', withToken: true, raw: await shrink(f) })).name }
      catch (e) { items.splice(items.indexOf(it), 1); err.textContent = e.message; err.hidden = false }
      it.busy = false
      paint()
    }
  }
  const forget = it => api(`/club/images/${it.name}`, { method: 'DELETE', withToken: true }).catch(() => {})
  function drop1(it) {
    items.splice(items.indexOf(it), 1)
    paint()
    if (!it.kept) forget(it)
  }
  paint()
  return {
    el: h('div', { className: 'cl-attach' }, thumbs, h('div', { className: 'cl-attach-row' }, btn, input, err)),
    values: () => items.filter(it => it.name && !it.busy).map(it => it.name),
    busy: () => items.some(it => it.busy),
    discard: () => items.filter(it => !it.kept && it.name).forEach(forget),   // 글쓰기를 취소했다
    paste: e => {
      const files = [...e.clipboardData?.files || []].filter(f => f.type.startsWith('image/'))
      if (!files.length) return
      if (!e.clipboardData.types.includes('text/plain')) e.preventDefault()   // 글자와 같이 온 그림(문서 복사)은 글자도 붙인다
      add(files)
    },
    drop: e => { const files = [...e.dataTransfer?.files || []]; if (files.length) { e.preventDefault(); add(files) } },
  }
}

/** 글 · 댓글의 그림 — 누르면 원본 크기로 새 탭 */
const gallery = (names, small = false) => names?.length > 0 && h('div', { className: `cl-imgs${small ? ' is-small' : ''}` },
  names.map(n => h('a', { href: imgUrl(n), target: '_blank', rel: 'noopener' }, h('img', { src: imgUrl(n), alt: '', loading: 'lazy' }))))

const q = new URLSearchParams(location.search)
const view = /^\d+$/.test(q.get('p') || '') ? 'post' : q.has('rank') ? 'rank' : q.has('alerts') ? 'alerts' : 'list'
const SECTION = { list: '#list-view', rank: '#rank-view', alerts: '#alerts-view', post: '#item-view' }

// ---------------------------------------------------------------- 게시판

let cat = q.get('cat') || '', state = ['open', 'done'].includes(q.get('state')) ? q.get('state') : ''   // state = open 답변대기 | done 답변완료 (질문답변일 때만)

function showList() {
  const reload = listView({
    sort: 'new', pageSize: 30, remember: true,
    load: async qs => { const r = await api(`/club?${qs}`); return { items: r.club, total: r.total } },
    card: row,
    empty: who => `아직 ${who}${cat ? `${catName.get(cat)} ` : ''}글이 없어요. 첫 글을 써 보세요!`,
    extra: () => ({ ...(cat && { cat }), ...(cat === 'qna' && state && { state }) }),
  })
  const pills = (box, items, get, set) => {
    const btns = items.map(([id, name]) => h('button', { type: 'button', onclick: () => { set(id); paint(); reload() } }, name))
    const paint = () => btns.forEach((b, i) => b.setAttribute('aria-pressed', items[i][0] === get()))
    paint()
    $(box).replaceChildren(...btns)
    return paint
  }
  const paintState = pills('#filter-state', [['', '전체'], ['open', '답변대기'], ['done', '답변완료']], () => state, id => { state = id })
  pills('#filter-cats', [['', '전체'], ...cfg.categories.map(c => [c.id, c.name])], () => cat, id => {
    cat = id
    state = ''
    paintState()
    $('#filter-state').hidden = cat !== 'qna'
  })
  $('#filter-state').hidden = cat !== 'qna'
}

// ---------------------------------------------------------------- 내공 랭킹

function showRank() {
  let char = '', seq = 0
  $('#rank-points').textContent = `+${cfg.points}`
  const load = async () => {
    const my = ++seq, box = $('#rank-list')
    $('#rank-title').textContent = `${char ? `${P(char).name} 향우회` : '전체'} 내공 랭킹`
    let ranking
    try { ({ ranking } = await api(`/club/ranking${char ? `?char=${char}` : ''}`)) }
    catch (e) { if (my === seq) box.replaceChildren(h('p', { className: 'rc-note rc-bad' }, e.message)); return }
    if (my !== seq) return
    box.replaceChildren(ranking.length ? h('ol', { className: 'cl-rank' }, ranking.map(r => h('li', { className: r.rank <= 3 ? `is-top${r.rank}` : '' },
      h('span', { className: 'cl-rank-no' }, ['🥇', '🥈', '🥉'][r.rank - 1] || r.rank),
      h('b', {}, r.name),
      h('small', { className: 'rc-muted' }, `채택 ${r.adopted}`),
      h('em', {}, `${r.points.toLocaleString()} 내공`))))
      : h('p', { className: 'rc-note' }, `아직 ${char ? `${P(char).name} 향우회에서 ` : ''}채택된 답변이 없어요. 질문답변 글에 답해 보세요!`))
  }
  $('#rank-chars').append(charGrid({ isOn: id => char === id, pick: id => { char = char === id ? '' : id; load() } }))
  load()
}

// ---------------------------------------------------------------- 알림

/** 알림 탭 옆 빨간 숫자 — 마지막으로 알림 탭을 본 뒤 내 글에 달린 댓글 수 */
async function badge() {
  if (auth !== 'in') return
  try {
    const { alerts } = await api('/club/alerts', { withToken: true }), n = alerts.filter(a => a.id > (+store.get(SEEN) || 0)).length
    $('#alert-count').textContent = n
    $('#alert-count').hidden = !n
  } catch {}
}

async function showAlerts() {
  const box = $('#alerts-list'), btn = $('#notify-btn')
  if (auth !== 'in') { btn.hidden = true; return box.replaceChildren(h('p', { className: 'rc-note' }, '로그인하면 내 글에 달린 댓글을 여기서 볼 수 있어요')) }
  let alerts
  try { ({ alerts } = await api('/club/alerts', { withToken: true })) }
  catch (e) { return box.replaceChildren(h('p', { className: 'rc-note rc-bad' }, e.message)) }
  const seen = +store.get(SEEN) || 0
  store.set(SEEN, String(Math.max(seen, alerts[0]?.id ?? 0)))
  box.replaceChildren(alerts.length ? h('ul', { className: 'cl-alerts' }, alerts.map(a => h('li', { className: a.id > seen ? 'is-new' : '' },
    h('a', { href: `?p=${a.postId}` },
      h('p', {}, h('b', {}, a.author), ' 님이 「', h('b', {}, a.title), '」에 댓글 · ', h('small', { className: 'rc-muted' }, ago(a.createdAt))),
      h('p', { className: 'cl-alert-body' }, a.body || '📷 사진')))))
    : h('p', { className: 'rc-note' }, '아직 내 글에 달린 댓글이 없어요'))

  btn.hidden = false
  const paint = () => { btn.textContent = notifyOn() ? '🔔 알림 켜짐 — 끄기' : '🔕 윈도우 알림 켜기'; btn.className = notifyOn() ? '' : 'primary' }
  paint()
  btn.onclick = async () => {
    if (notifyOn()) { setNotify(false); return paint() }
    if (typeof Notification === 'undefined') return alert('이 브라우저는 알림을 지원하지 않아요 — PC 크롬 · 엣지에서 켜 주세요')
    if (await Notification.requestPermission() !== 'granted') return alert('알림이 막혀 있어요 — 주소창 왼쪽의 사이트 설정에서 알림을 허용해 주세요')
    try { new Notification('🔔 향우회 알림을 켰어요', { body: '내 글에 댓글이 달리면 이렇게 알려 드려요', icon: '/assets/icon.png?v=2' }) }
    catch { return alert('이 브라우저(휴대폰)는 알림을 띄울 수 없어요 — PC 크롬 · 엣지에서 켜 주세요') }
    setNotify(true, alerts[0]?.id ?? 0)   // 지금까지 달린 댓글은 알리지 않는다
    watchReplies()
    paint()
  }
}

// ---------------------------------------------------------------- 카카오톡 공유

/** 피드 카드: 향우회 캐릭터 얼굴 + 분류 · 제목 */
function kakaoPayload(x) {
  const url = postUrl(x), link = { mobileWebUrl: url, webUrl: url }, char = P(x.chars[0])
  return {
    objectType: 'feed',
    content: {
      title: `[${catName.get(x.category)}] ${x.title}`, description: `${char.name} 향우회 · ${x.author} 님`,
      imageUrl: shareFace(char.id), imageWidth: 300, imageHeight: 300, link,
    },
    buttons: [{ title: '글 보기', link }],
  }
}

// ---------------------------------------------------------------- 참조 — 다른 게시판 글(번호) · 글 안에서 만든 잠재력 { kind: 'build' } · 전술 { kind: 'tactic' }

// 번호로 가리키는 게시판(server/index.mjs 의 REF_KINDS). 목록 API /api/<kind>?ids= 의 응답 키도 <kind>
const KINDS = {
  builds: { icon: '💡', name: '잠재력추천', url: id => `/potentials/?b=${id}` },
  tactics: { icon: '🏀', name: '커스텀 전술', url: id => `/tactics/?c=${id}` },
  videos: { icon: '🎬', name: '영상', url: id => `/videos/?v=${id}` },
  tiers: { icon: '📊', name: '티어표', url: id => `/tiers/?t=${id}` },
  combos: { icon: '🧩', name: '조합표', url: id => `/combos/?c=${id}` },
}
const refKey = r => `${r.kind} ${r.id}`
const ytThumb = id => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`   // 320×180
const refCache = new Map()   // 'kind id' → Promise<글 | null(지워졌다)>
/** 가리킨 글 하나. 커스텀 전술은 목록에 보드가 없어 글로 읽는다 */
function refItem(r) {
  const k = refKey(r)
  if (!refCache.has(k)) {
    refCache.set(k, (r.kind === 'tactics' ? api(`/tactics/${r.id}`).then(v => v.tactic) : api(`/${r.kind}?ids=${r.id}`).then(v => v[r.kind][0] || null))
      .catch(e => { if (e.status === 404) return null; refCache.delete(k); throw e }))
  }
  return refCache.get(k)
}
const presetName = id => tactics.presets.find(p => p.id === id)?.name
/** 글에 담긴 전술을 전술판에서 여는 주소 — 공유 링크(#보드)와 같다. 고친 보드로 열려 바로 커스텀 전술로 등록할 수도 있다 */
const tacticHash = r => `#${encodeState({ presetId: 'edit', base: r.preset, tokens: r.board.tokens })}`

/** 보기 전용 코트 + 재생 */
function courtView(tokens) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  s.setAttribute('viewBox', '0 0 500 470')
  s.setAttribute('role', 'img')
  s.setAttribute('aria-label', '전술판')
  const court = viewer(s, data.byId)
  court.show(structuredClone(tokens))   // 재생이 좌표를 바꾼다 — 글의 보드는 그대로
  return h('div', { className: 'rc-court' }, s, h('button', { type: 'button', className: 'rc-play', onclick: () => court.play() }, '▶ 재생'))
}
// 목록 카드의 작은 티어표(assets/tiers.js 의 miniBoard 와 같은 모양)
const miniTiers = tiers => h('div', { className: 'tl-mini' }, tiers.filter(t => t.ids.length).slice(0, 5).map(t => h('div', {},
  h('b', { style: `background:${t.color}` }, t.label),
  t.ids.slice(0, 8).map(id => h('img', { src: faceOf(P(id)), alt: '', title: P(id).name, loading: 'lazy' })),
  t.ids.length > 8 && h('small', {}, `+${t.ids.length - 8}`))))

const refHead = (icon, name, ...rest) => h('div', { className: 'cl-ref-head' }, h('span', { className: 'cl-ref-kind' }, `${icon} ${name}`), ...rest)
/** 가리킨 글의 카드 내용 — 머리(게시판 · 제목 · 작성자 · 추천) + 게시판마다 한눈에 볼 것 */
function refBody(r, x) {
  const K = KINDS[r.kind], href = K.url(x.id)
  const more = {
    builds: () => [x.chars.length > 0 && faces(x.chars), x.slots && summaryView(x.slots)],
    tactics: () => [courtView(x.board.tokens), x.body && h('p', { className: 'pt-body' }, x.body)],
    videos: () => [h('a', { className: 'vd-thumb cl-ref-thumb', href }, h('img', { src: ytThumb(x.youtube), alt: '', loading: 'lazy' }))],
    tiers: () => [miniTiers(x.tiers)],
    combos: () => [faces(x.chars)],
  }[r.kind]()
  return [refHead(K.icon, K.name, h('a', { href }, h('b', {}, x.title)), h('small', { className: 'rc-muted' }, `${x.author} · 👍 ${x.likes}`)), ...more,
    h('a', { className: 'cl-ref-link', href }, `${K.name}에서 보기 →`)]
}

/** 글 화면의 참조 카드 하나 — PC 는 한 줄에 둘, 직접 만든 잠재력(판 + 합계)만 한 줄을 다 쓴다(is-wide) */
function refCard(r) {
  if (r.kind === 'build') {
    return h('section', { className: 'card cl-ref is-wide' }, refHead('💡', '직접 만든 잠재력', h('small', { className: 'rc-muted' }, '전부 5레벨(MAX) 기준')),
      h('div', { className: 'pt-build' }, boardView(r.slots), h('div', {}, totalsView(r.slots), usedView(r.slots))))
  }
  if (r.kind === 'tactic') {
    return h('section', { className: 'card cl-ref' }, refHead('🏀', '직접 짠 전술', presetName(r.preset) && h('small', { className: 'rc-muted' }, `기반 전술 · ${presetName(r.preset)}`)),
      courtView(r.board.tokens), h('a', { className: 'cl-ref-link', href: `/tactics/${tacticHash(r)}` }, '전술판에서 열기 →'))
  }
  const K = KINDS[r.kind], box = h('section', { className: 'card cl-ref' }, refHead(K.icon, K.name), h('p', { className: 'rc-muted' }, '불러오는 중…'))
  refItem(r).then(x => box.replaceChildren(...x ? refBody(r, x) : [refHead(K.icon, K.name), h('p', { className: 'rc-muted' }, '지워진 글이에요')]),
    e => box.replaceChildren(refHead(K.icon, K.name), h('p', { className: 'rc-note rc-bad' }, e.message)))
  return box
}

const sheetHead = (title, hint) => h('div', { className: 'pm-head' }, h('div', {}, h('b', {}, title), h('small', {}, hint)))
const sheetErr = () => h('p', { className: 'rc-form-err', role: 'alert', hidden: true })
const say = (err, msg) => { err.textContent = msg; err.hidden = false }

/**
 * 게시판 글 가져오기 창 — 게시판 탭 · 이 향우회 캐릭터 글만 · 제목 찾기. taken = 이미 붙인 글('kind id'), done({ kind, id })
 * ponytail: 게시판마다 추천순 100개 안에서만 고르고 찾는다 — 글이 많아지면 서버에 제목 찾기(?q=)를 둔다
 */
function pickPost(char, taken, done) {
  let kind = 'builds', only = !!char, items = [], seq = 0
  const list = h('div', { className: 'pm-items cl-pick' })
  const find = h('input', { type: 'search', placeholder: '제목으로 찾기', 'aria-label': '제목으로 찾기', oninput: () => paint() })
  const tabs = h('div', { className: 'vd-cats', role: 'group', 'aria-label': '게시판' },
    Object.entries(KINDS).map(([k, K]) => h('button', { type: 'button', 'data-kind': k, onclick: () => { kind = k; load() } }, `${K.icon} ${K.name}`)))
  async function load() {
    for (const b of tabs.children) b.setAttribute('aria-pressed', b.dataset.kind === kind)
    const my = ++seq
    list.replaceChildren(h('p', { className: 'rc-muted' }, '불러오는 중…'))
    try {
      const r = await api(`/${kind}?sort=likes${only ? `&char=${char}` : ''}`)
      if (my === seq) { items = r[kind]; paint() }
    } catch (e) { if (my === seq) list.replaceChildren(h('p', { className: 'rc-note rc-bad' }, e.message)) }
  }
  function paint() {
    const q = find.value.trim().toLowerCase(), shown = items.filter(x => x.title.toLowerCase().includes(q))
    list.replaceChildren(...shown.length ? shown.map(x => h('button', {
      type: 'button', className: 'pm-item', disabled: taken.has(`${kind} ${x.id}`),
      onclick: () => {
        d.close()
        if (kind !== 'tactics') refCache.set(`${kind} ${x.id}`, Promise.resolve(x))   // 목록 행이 곧 글 카드 내용(커스텀 전술만 목록에 보드가 없다)
        done({ kind, id: x.id })
      },
    }, kind === 'videos' && h('img', { className: 'cl-pick-thumb', src: ytThumb(x.youtube), alt: '', loading: 'lazy' }),
      h('span', { className: 'cl-pick-text' }, h('b', {}, x.title), h('small', {}, `${x.author} · 👍 ${x.likes}`), kind === 'builds' && x.slots && summaryView(x.slots))))
      : [h('p', { className: 'rc-muted' }, q ? '찾는 제목이 없어요' : only ? `${P(char).name} 글이 없어요 — 「${P(char).name} 글만」을 끄면 전체에서 찾아요` : '아직 글이 없어요')])
  }
  const d = sheet('cl-sheet cl-pick-sheet',
    sheetHead('🔗 게시판 글 가져오기', '추천순 · 누르면 글에 붙어요'),
    tabs,
    h('div', { className: 'cl-pick-bar' },
      char && h('label', {}, h('input', { type: 'checkbox', checked: only, onchange: e => { only = e.target.checked; load() } }), ` ${P(char).name} 글만`),
      find),
    list,
    h('button', { type: 'button', className: 'pm-cancel', onclick: () => d.close() }, '취소'))
  load()
}

/** 잠재력 만들기 창 — 잠재력추천 글쓰기와 같은 30칸 판. 「글에 넣기」를 눌러야 붙는다(취소하면 그대로). from = 고칠 칸 */
function makeBuild(from, done) {
  const slots = newSlots(from), err = sheetErr()
  const d = sheet('cl-sheet pt',
    sheetHead('💡 잠재력 만들기', '판에서 칸을 누르고 잠재력을 고르세요 · 전부 5레벨(MAX) · 한 색을 다 채우려면 「10칸 모두」'),
    slotEditor(slots), err,
    h('div', { className: 'st-actions' },
      h('button', { type: 'button', onclick: () => d.close() }, '취소'),
      h('button', {
        type: 'button', className: 'primary',
        onclick: () => {
          if (!Object.values(slots).flat().some(Boolean)) return say(err, '잠재력을 한 칸 이상 넣어 주세요')
          d.close()
          done({ kind: 'build', slots })
        },
      }, '글에 넣기')))
}

const TACTICS_STORE = 'dc.tactics'   // 전술판이 보드를 고칠 때마다 저장하는 곳(assets/tactics.js 의 STORE)
/**
 * 전술 만들기 창 — 전술판을 창 안에 그대로 띄운다(/tactics/?embed — 머리 메뉴만 숨긴다). 전술판은 보드를 고칠 때마다 이 브라우저에 저장하므로
 * 「글에 넣기」 때 그걸 읽는다. 등록된 커스텀 전술을 그대로(선수도) 넣으면 그 글을 가리키고, 나머지는 보드째 글에 담는다.
 * from = 고칠 전술 — #보드 주소로 연다(공유 링크로 열 때처럼 전술판에 보던 보드가 이걸로 바뀐다)
 */
function makeTactic(from, done) {
  const err = sheetErr()
  const put = async () => {
    let s = null
    try { s = JSON.parse(localStorage.getItem(TACTICS_STORE)) } catch {}
    if (!s?.tokens?.length) return say(err, '코트에 선수를 한 명 이상 올려 주세요')
    const c = +(/^c:(\d+)$/.exec(s.presetId || '')?.[1] || 0)
    let base = s.presetId === 'edit' ? s.base : s.presetId
    if (c) {   // 커스텀 전술을 불러와 선수만 바꿨으면 보드째로(전술판은 선수만 바꾼 건 고친 것으로 안 본다)
      const x = await refItem({ kind: 'tactics', id: c }).catch(() => null)
      const ids = tokens => JSON.stringify(tokens.map(t => t.playerId ?? null))
      if (x && ids(x.board.tokens) === ids(s.tokens)) { d.close(); return done({ kind: 'tactics', id: c }) }
      base = x?.preset
    }
    d.close()
    done({ kind: 'tactic', board: { tokens: s.tokens.map(thinRoutes) }, preset: presetName(base) ? base : null })
  }
  const d = sheet('cl-sheet cl-tsheet',
    sheetHead('🏀 전술 만들기', '전술판에서 짜고 「글에 넣기」 — 프리셋 · 커스텀 전술을 불러와 고쳐도 돼요'),
    h('iframe', { src: `/tactics/?embed${from ? tacticHash(from) : ''}`, title: '전술판' }),
    err,
    h('div', { className: 'st-actions' },
      h('button', { type: 'button', onclick: () => d.close() }, '취소'),
      h('button', { type: 'button', className: 'primary', onclick: put }, '글에 넣기')))
}

/** 글쓰기의 참조 칸 — refs 를 그 자리에서 고친다. char() = 지금 고른 향우회 캐릭터(글 가져오기의 처음 필터) */
function refEditor(refs, char) {
  const box = h('div', { className: 'cl-attach' })
  const add = r => {
    if (r.id && refs.some(x => refKey(x) === refKey(r))) return alert('이미 붙인 글이에요')
    refs.push(r)
    paint()
  }
  const label = r => {
    if (r.kind === 'build') return [h('b', {}, '💡 직접 만든 잠재력'), h('small', {}, totals(r.slots).slice(0, 3).map(([k, v]) => `${k} ${plus(v)}`).join(' · '))]
    if (r.kind === 'tactic') return [h('b', {}, '🏀 직접 짠 전술'), h('small', {}, [presetName(r.preset) && `기반 · ${presetName(r.preset)}`, `선수 ${r.board.tokens.length}명`].filter(Boolean).join(' · '))]
    const K = KINDS[r.kind], t = h('small', {}, '…')
    refItem(r).then(x => { t.textContent = x ? x.title : '지워진 글' }, () => { t.textContent = `${r.id}번 글` })
    return [h('b', {}, `${K.icon} ${K.name}`), t]
  }
  function paint() {
    const full = refs.length >= cfg.refs, btn = (text, onclick) => h('button', { type: 'button', className: 'cl-attach-btn', disabled: full, onclick }, text)
    box.replaceChildren(
      h('ul', { className: 'cl-reflist' }, refs.map((r, i) => h('li', {}, h('span', {}, label(r)),
        r.kind === 'build' && h('button', { type: 'button', onclick: () => makeBuild(r.slots, v => { refs[i] = v; paint() }) }, '고치기'),
        r.kind === 'tactic' && h('button', { type: 'button', onclick: () => makeTactic(r, v => { refs[i] = v; paint() }) }, '고치기'),
        h('button', { type: 'button', 'aria-label': '참조 빼기', onclick: () => { refs.splice(i, 1); paint() } }, '✕')))),
      h('div', { className: 'cl-attach-row' },
        btn('🔗 게시판 글 가져오기', () => pickPost(char(), new Set(refs.map(refKey)), add)),
        btn('💡 잠재력 만들기', () => makeBuild(null, add)),
        btn('🏀 전술 만들기', () => makeTactic(null, add)),
        h('small', { className: 'rc-muted' }, `${refs.length}/${cfg.refs}`)))
  }
  paint()
  return box
}

// ---------------------------------------------------------------- 글

const postId = q.get('p')
/** 조회수는 이 탭에서 그 글을 처음 열 때만 올린다(새로고침 · 로그인 뒤 다시 읽기는 빼고) */
let counted = false
function viewOnce() {
  if (counted) return ''
  counted = true
  try { if (sessionStorage.getItem(`club.v${postId}`)) return ''; sessionStorage.setItem(`club.v${postId}`, '1') } catch {}
  return '?view=1'
}

async function adopt(x, c) {
  if (!confirm(`${c.author} 님의 답변을 채택할까요?\n답변한 사람에게 내공 +${cfg.points}. 채택은 바꿀 수 없고, 이 질문은 더 고치거나 지울 수 없어요.`)) return
  try { await api(`/club/${x.id}/adopt`, { method: 'POST', withToken: true, body: { comment: c.id } }); showPost() }
  catch (e) { alert(e.message) }
}

const showPost = () => showItem(`/club/${postId}${viewOnce()}`, ({ post: x, liked, comments }) => {
  document.title = `${x.title} · 향우회 · TNAB Vipers`
  const char = P(x.chars[0]), best = comments.find(c => c.id === x.adopted)
  const asking = x.category === 'qna' && !x.adopted && auth === 'in' && me.id === x.authorId   // 채택할 수 있는 사람이 보고 있다
  return itemView({
    path: `/club/${x.id}`, item: x, liked, listUrl: '/club/', reload: showPost, onEdit: () => openForm(x), locked: !!x.adopted,
    comments: [best, ...comments.filter(c => c !== best)].filter(Boolean).map(c => ({ ...c, locked: c === best })),   // 채택된 답변이 맨 위
    commentTail: c => c.locked ? h('span', { className: 'cl-best' }, `✅ 채택된 답변 · 내공 +${cfg.points}`)
      : asking && c.authorId !== me.id && h('button', { type: 'button', className: 'cl-adopt', onclick: () => adopt(x, c) }, '채택'),
    commentExtra: c => gallery(c.images, true), attach: imagePicker(cfg.images.comment),
    share: { payload: () => kakaoPayload(x), title: `${x.title} · 향우회`, url: postUrl(x) },
    body: [h('section', { className: 'card' },
      h('p', { className: 'cl-tags' }, catTag(x.category), stateTag(x), h('span', { className: 'cl-club' }, h('img', { src: faceOf(char), alt: '' }), `${char.name} 향우회`),
        h('span', { className: 'cl-hits' }, `조회 ${x.views} · 추천 ${x.likes}`)),
      h('p', { className: 'pt-body' }, x.body),
      gallery(x.images),
      asking && comments.some(c => c.authorId !== me.id) && h('p', { className: 'rc-note cl-hint' }, `마음에 드는 답변에 「채택」 을 눌러 주세요 — 답변한 사람에게 내공 +${cfg.points}`)),
      ...x.refs?.length ? [h('div', { className: 'cl-refs' }, x.refs.map(refCard))] : []],
  })
})

// ---------------------------------------------------------------- 글쓰기 · 고치기

let editing = null   // 고치는 글(없으면 새 글)
const form = () => $('#post-form')

function openForm(x = null) {
  editing = x
  const f = form(), el = f.elements
  f.char = x?.chars[0] || ''
  $('#form-title').textContent = x ? '글 수정' : '글쓰기'
  el.title.value = x?.title || ''
  el.body.value = x?.body || ''
  $('.rc-form-err', f).hidden = true
  $('#form-cats').replaceChildren(...cfg.categories.map(c => h('label', {},
    h('input', { type: 'radio', name: 'category', value: c.id, checked: (x?.category || cfg.categories[0].id) === c.id }), h('span', {}, c.name))))
  $('#form-chars').replaceChildren(charGrid({ isOn: id => f.char === id, pick: id => { f.char = id } }))
  f.picker = imagePicker(cfg.images.post, x?.images || [])
  $('#form-images').replaceChildren(f.picker.el)
  f.refs = structuredClone(x?.refs ?? [])
  $('#form-refs').replaceChildren(refEditor(f.refs, () => f.char))
  for (const s of ['#club-head', ...Object.values(SECTION)]) $(s).hidden = true
  $('#form-view').hidden = false
  scrollTo(0, 0)
}

function closeForm() {
  form().picker.discard()
  $('#form-view').hidden = true
  $('#club-head').hidden = view === 'post'
  $(SECTION[view]).hidden = false
}

function bindForm() {
  const f = form(), el = f.elements
  $('#form-cancel').onclick = closeForm
  f.addEventListener('paste', e => f.picker?.paste(e))
  f.addEventListener('dragover', e => e.preventDefault())
  f.addEventListener('drop', e => f.picker?.drop(e))
  f.onsubmit = async e => {
    e.preventDefault()
    const btn = $('[type=submit]', f), err = $('.rc-form-err', f)
    const v = { category: el.category.value, chars: f.char ? [f.char] : [], title: el.title.value, body: el.body.value, images: f.picker.values(), refs: f.refs }
    const bad = !v.chars.length ? '향우회 캐릭터를 골라 주세요' : !v.title.trim() ? '제목을 입력해 주세요' : !v.body.trim() ? '내용을 입력해 주세요'
      : f.picker.busy() ? '사진을 올리는 중이에요 — 잠깐만 기다려 주세요' : ''
    err.textContent = bad
    err.hidden = !bad
    if (bad || btn.disabled) return
    btn.disabled = true
    try {
      const { post } = await api(editing ? `/club/${editing.id}` : '/club', { method: editing ? 'PUT' : 'POST', withToken: true, body: v })
      location.href = `/club/?p=${post.id}`
    } catch (e) { err.textContent = e.message; err.hidden = false }
    finally { btn.disabled = false }
  }
}

// ---------------------------------------------------------------- 초기화

const boot = async () => {
  const json = f => fetch(f, { cache: 'no-cache' }).then(r => r.json())
  ;[, cfg, tactics] = await Promise.all([loadData(), json('/data/club.json'), json('/data/tactics.json'), loadPotentials()])
  catName = new Map(cfg.categories.map(c => [c.id, c.name]))
  if (!catName.has(cat)) cat = ''
  mountTop('/club/')
  loadKakao()
  bindForm()
  $('#new').onclick = async () => { if (await loggedIn()) openForm() }
  document.querySelector(`.cl-tabs [data-view="${view}"]`)?.setAttribute('aria-current', 'page')
  $('#club-head').hidden = view === 'post'
  $(SECTION[view]).hidden = view === 'post'   // 글은 showItem 이 연다
  // 「← 목록」 은 들어온 목록(그 쪽 · 필터)으로
  let ref = null
  try { ref = new URL(document.referrer) } catch {}
  if (view === 'post' && ref?.origin === location.origin && ref.pathname === '/club/' && !ref.searchParams.has('p')) $('#item-view .rc-back').href = ref.href
  startAuth('글을 쓰거나 추천 · 댓글을 달려면 로그인이 필요해요.', () => {
    if (view === 'post') showPost()
    else if (view === 'alerts') showAlerts()
    else badge()
  })
  if (view === 'list') showList()
  if (view === 'rank') showRank()
}

boot()
