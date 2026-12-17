// 전술판 / 티어표 공통 모듈 — 선수 데이터 로딩, 목록 렌더, 포인터 드래그.

// 우클릭 메뉴를 막는다. 터치에서는 길게 누르기 메뉴도 같이 막혀,
// 칩을 꾹 눌러 드래그를 시작할 때 OS 메뉴가 끼어들지 않는 이점도 있다.
addEventListener('contextmenu', e => e.preventDefault())
// 브라우저 기본 드래그를 막는다 — 선수 얼굴(img)을 끌다 놓치면 브라우저가 그 그림 주소를 새 탭으로 열어 버린다.
// 드래그는 전부 아래 startDrag(포인터 이벤트)로 한다
addEventListener('dragstart', e => e.preventDefault())

// 같은 사이트 링크는 마우스를 올리면(휴대폰은 누르기 시작하면) 다음 페이지를 미리 그려 둔다 — 누르면 바로 열린다(크롬 · 엣지. 다른 브라우저는 그대로).
// /discord/ 는 디스코드로 넘기는 페이지라 뺀다. 페이지 사이 화면 전환은 style.css 의 @view-transition.
// ponytail: 미리 그린 페이지도 처음 읽기(API GET)를 부른다 — 함수 호출 수가 눈에 띄게 늘면 eagerness 를 'conservative'(누를 때만)로
if (HTMLScriptElement.supports?.('speculationrules')) {
  document.head.append(Object.assign(document.createElement('script'), {
    type: 'speculationrules',
    textContent: JSON.stringify({ prerender: [{ where: { and: [{ href_matches: '/*' }, { not: { href_matches: '/discord/*' } }] }, eagerness: 'moderate' }] }),
  }))
}

export const POS = ['', 'PG', 'SG', 'SF', 'PF', 'C']
export const POS_KO = ['', '포인트가드', '슈팅가드', '스몰포워드', '파워포워드', '센터']

const FILTER_KEY = 'dc.filter'

/** data/players.json(한국 출시) + data/upcoming.json(미출시)을 합쳐서 반환. 모든 페이지가 같은 순서 — 포지션(PG → C) → 이름(화면에 보이는 짧은 이름) 가나다 */
export async function loadPlayers() {
  const j = async (p, fallback) => fetch(p, { cache: 'no-cache' }).then(r => r.json()).catch(() => fallback)
  const [kr, up] = await Promise.all([
    j('/data/players.json', { players: [], updatedAt: '' }),
    j('/data/upcoming.json', { players: [] }),
  ])
  const name = p => p.short || p.name
  const players = [...kr.players, ...up.players.map(p => ({ ...p, server: p.server || 'cn' }))]
    .sort((a, b) => a.pos - b.pos || name(a).localeCompare(name(b), 'ko'))
  return { updatedAt: kr.updatedAt, players, byId: new Map(players.map(p => [p.id, p])) }
}

export const loadFilter = () => ({
  pos: 0, q: '', upcoming: false,
  ...(JSON.parse(localStorage.getItem(FILTER_KEY) || '{}')),
})
export const saveFilter = f => localStorage.setItem(FILTER_KEY, JSON.stringify(f))

export function applyFilter(players, f) {
  const q = f.q.trim().toLowerCase()
  return players.filter(p =>
    (f.upcoming || p.server === 'kr') &&
    (!f.pos || p.pos === f.pos) &&
    (!q || (p.name + p.short + (p.en || '') + (p.nickname || '')).toLowerCase().includes(q)))
}

/** 얼굴 이미지가 없는 선수(주로 미출시)는 이름 이니셜 아바타로 대체한다. */
export function faceOf(p) {
  if (p.img) return p.img
  const n = p.short || p.name || '?'
  const t = /[가-힣一-龥ぁ-ヿ]/.test(n) ? n.slice(0, 1) : n.slice(0, 2)   // 한글·한자는 한 글자면 충분
  const hue = [...(p.id || 'x')].reduce((a, c) => a + c.charCodeAt(0), 0) % 360
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><rect width="72" height="72" rx="36" fill="hsl(${hue},38%,32%)"/>` +
    `<text x="36" y="46" font-size="26" font-family="sans-serif" font-weight="700" fill="#e6edf3" text-anchor="middle">${t}</text></svg>`)
}

export function chipEl(p) {
  const el = document.createElement('div')
  el.className = 'chip'
  el.dataset.id = p.id
  el.dataset.server = p.server
  el.title = `${p.name}${p.en ? ` (${p.en})` : ''} · ${POS_KO[p.pos]}${p.height ? ` · ${p.height}cm` : ''}`
  el.innerHTML = `<img src="${faceOf(p)}" alt="" loading="lazy" draggable="false"><span class="nm"></span><span class="pos pos-${p.pos}"></span>`
  el.querySelector('.nm').textContent = p.short || p.name
  el.querySelector('.pos').textContent = POS[p.pos]
  return el
}

/**
 * 필터 UI(포지션 탭 / 검색 / 미출시 체크박스)를 붙이고, 변경 시 onChange(filtered)를 호출한다.
 * 필터 상태는 localStorage에 공유 저장되어 전술판·티어표가 같은 설정을 쓴다.
 */
export function mountFilters(root, players, onChange) {
  const f = loadFilter()
  root.innerHTML = `
    <div class="pos-tabs">
      ${[0, 1, 2, 3, 4, 5].map(i => `<button data-pos="${i}">${i ? POS[i] : '전체'}</button>`).join('')}
    </div>
    <input type="search" placeholder="선수 검색" value="">
    <label class="check"><input type="checkbox"> 미출시 선수 포함</label>`
  const search = root.querySelector('input[type=search]')
  const check = root.querySelector('input[type=checkbox]')
  search.value = f.q
  check.checked = f.upcoming

  const sync = () => {
    root.querySelectorAll('[data-pos]').forEach(b => b.classList.toggle('on', +b.dataset.pos === f.pos))
    saveFilter(f)
    onChange(applyFilter(players, f))
  }
  root.querySelectorAll('[data-pos]').forEach(b => b.onclick = () => { f.pos = +b.dataset.pos; sync() })
  search.oninput = () => { f.q = search.value; sync() }
  check.onchange = () => { f.upcoming = check.checked; sync() }
  sync()
  return () => sync()
}

/**
 * 포인터 기반 드래그(마우스 + 터치 공용).
 * ghost 를 만들어 손가락을 따라다니게 하고, 놓는 순간 onDrop(x, y, elementUnderPointer)을 부른다.
 */
export function startDrag(ev, source, { onDrop, onMove }) {
  if (ev.button > 0) return
  const touch = ev.pointerType !== 'mouse'
  const sx = ev.clientX, sy = ev.clientY
  let ghost = null, timer = 0

  const at = e => {
    ghost.style.left = `${e.clientX}px`
    ghost.style.top = `${e.clientY}px`
  }
  const begin = e => {
    clearTimeout(timer)
    ghost = source.cloneNode(true)
    ghost.classList.add('ghost')
    ghost.classList.remove('used')
    document.body.appendChild(ghost)
    try { source.setPointerCapture(ev.pointerId) } catch { /* 무시 */ }
    at(e)
  }
  const stop = () => {
    clearTimeout(timer)
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', stop)
    ghost?.remove()
    ghost = null
  }
  // 터치에서는 목록 세로 스크롤과 충돌하지 않도록 "꾹 누르거나 가로로 끌면" 드래그가 시작된다.
  const move = e => {
    if (!ghost) {
      const dx = e.clientX - sx, dy = e.clientY - sy
      if (!touch) { if (Math.hypot(dx, dy) > 5) begin(e); else return }
      else if (Math.abs(dx) > 8 && Math.abs(dx) >= Math.abs(dy)) begin(e)
      else if (Math.hypot(dx, dy) > 10) return stop()   // 세로 스크롤로 판단
      else return
    }
    e.preventDefault()
    at(e)
    onMove?.(e)
  }
  const up = e => {
    const dragged = !!ghost
    stop()
    if (!dragged) return
    // 끌어서 놓았으면 뒤따르는 click(누르기 메뉴)은 먹는다. click 이 안 오는 경우도 있어 한 박자 뒤에 걷는다
    const eat = c => { c.stopPropagation(); c.preventDefault() }
    window.addEventListener('click', eat, { capture: true, once: true })
    setTimeout(() => window.removeEventListener('click', eat, { capture: true }))
    onDrop(e.clientX, e.clientY, document.elementFromPoint(e.clientX, e.clientY))
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', stop)
  if (touch) timer = setTimeout(() => begin(ev), 350)   // 짧게 누르면 click(선택 메뉴), 꾹 누르면 드래그
}

/**
 * 선수를 눌렀을 때 뜨는 선택 메뉴(모바일에선 아래에서 올라오는 시트). 드래그가 어려운 터치 화면용.
 * items: [{ label, color?, img?, on?, pick() }] — label 은 사용자 글자일 수 있어 textContent 로만 넣는다. detail = 머리 아래에 붙일 노드(아레나 편성의 캐릭터 목록)
 */
export function pickMenu(p, title, items, detail) {
  const d = document.createElement('dialog')
  d.className = 'pick-menu'
  d.innerHTML = `<div class="pm-head"><img src="${faceOf(p)}" alt=""><div><b></b><small></small></div></div><div class="pm-items"></div><button type="button" class="pm-cancel">취소</button>`
  d.querySelector('.pm-head b').textContent = p.name
  d.querySelector('.pm-head small').textContent = title
  if (detail) d.querySelector('.pm-head').after(detail)
  for (const it of items) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = `pm-item${it.on ? ' on' : ''}`
    if (it.color) b.append(Object.assign(document.createElement('i'), { style: `background:${it.color}` }))
    if (it.img) b.append(Object.assign(document.createElement('img'), { src: it.img, alt: '' }))
    b.append(Object.assign(document.createElement('span'), { textContent: it.label }))
    b.onclick = () => { d.close(); it.pick() }
    d.querySelector('.pm-items').append(b)
  }
  d.querySelector('.pm-cancel').onclick = () => d.close()
  d.onclick = e => { if (e.target === d) d.close() }   // 바깥(backdrop) 누르면 닫기
  d.onclose = () => d.remove()
  d.tabIndex = -1
  document.body.append(d)
  d.showModal()
  d.focus()   // 첫 항목에 포커스 테두리가 생기면 이미 고른 것처럼 보인다
}

/** 상단 네비게이션 + 데이터 갱신일 표시. 머리 메뉴는 data-group(전략·공략 = 전술판 · 티어표 · 조합표 · 잠재력추천 · 스탯표, 커뮤니티 = 영상 자료실 · 향우회 · 게임들)에 든 페이지에서도 켜진다 */
export function mountTop(current, updatedAt) {
  const el = document.querySelector('.stamp')   // 홈 맨 아래
  if (el && updatedAt) el.textContent = `선수 데이터 ${updatedAt} 기준`
  // ☰ 메뉴에서 하위 메뉴가 있는 항목은 누르면 이동하지 않고 그 아래로 하위 메뉴를 펼친다(넓은 화면에서는 숨겨 두고 그대로 이동)
  const SUB = {
    '/tactics/': '<a href="/tactics/">전술판</a><a href="/tiers/">티어표</a><a href="/combos/">조합표</a><a href="/potentials/">잠재력추천</a><a href="/stats/">스탯표</a>',
    '/videos/': '<a href="/videos/">영상 자료실</a><a href="/club/">향우회</a><a href="/game/" data-group="/game/ /slam/ /street/ /survive/ /plaza/ /doomsday/">게임</a>',
  }
  const parents = [...document.querySelectorAll('.top nav > a')].filter(a => SUB[a.getAttribute('href')])
  parents.forEach(a => a.insertAdjacentHTML('afterend', `<div class="nav-sub">${SUB[a.getAttribute('href')]}</div>`))
  document.querySelectorAll('.top nav a, .subnav a').forEach(a => {
    if (a.getAttribute('href') === current || a.dataset.group?.split(' ').includes(current)) a.setAttribute('aria-current', 'page')
  })
  const narrow = matchMedia('(max-width: 560px)')
  parents.forEach(a => {
    a.setAttribute('aria-expanded', a.hasAttribute('aria-current'))   // 지금 페이지가 든 쪽은 펼쳐 둔다
    a.addEventListener('click', e => {
      if (!narrow.matches) return
      e.preventDefault()
      a.setAttribute('aria-expanded', a.getAttribute('aria-expanded') !== 'true')
    })
  })
  // 좁은 화면에서 옆으로 넘치는 하위 메뉴(커뮤니티 › 게임들)는 지금 페이지가 왼쪽 끝에 오게 민다. 줄 크기가 바뀔 때마다 다시 —
  // 접근 비밀번호 창이 가린 동안은 크기가 0 이고, 로그인 이름이 뒤늦게 붙으면 줄이 좁아진다
  const sub = document.querySelector('.subnav'), cur = [...document.querySelectorAll('.subnav a[aria-current]')].pop()
  if (sub && cur) new ResizeObserver(() => { sub.scrollLeft += cur.getBoundingClientRect().left - sub.getBoundingClientRect().left - 24 }).observe(sub)
  // 좁은 화면에서는 메뉴를 햄버거 버튼 뒤로 접는다(보이고 말고는 CSS 가 정한다).
  const top = document.querySelector('.top')
  const btn = Object.assign(document.createElement('button'), { className: 'menu-btn', textContent: '☰' })
  btn.setAttribute('aria-label', '메뉴')
  btn.setAttribute('aria-expanded', 'false')
  btn.onclick = () => btn.setAttribute('aria-expanded', top.classList.toggle('open'))
  top.append(btn)
}

/** URL 해시로 상태 공유. 한글이 들어가므로 UTF-8 → base64url. */
export const encodeState = o => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o))))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
export const decodeState = s => {
  try {
    const b = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(b, c => c.charCodeAt(0))))
  } catch { return null }
}

export async function share(state) {
  const url = `${location.origin}${location.pathname}#${encodeState(state)}`
  history.replaceState(null, '', `#${encodeState(state)}`)
  try {
    await navigator.clipboard.writeText(url)
    alert('공유 링크를 복사했습니다.')
  } catch {
    prompt('공유 링크', url)
  }
}

// ---------------------------------------------------------------- 공유 (팀원모집 · 잠재력추천)

// Kakao Developers > 앱 > 플랫폼 키 > JavaScript 키. 비우면 공유 버튼이 기기 공유 · 링크 복사로 대체된다.
export const KAKAO_JS_KEY = '8f89f3ef476f72827c9a875ad0c23a72'

// 카카오는 카드 이미지를 주소로 캐시한다 — assets/share 얼굴을 다시 구웠으면 이 숫자를 올려 새 주소로 보이게 한다.
// TNAB 봇(tnab/kakao_share.py 의 SHARE_FACES_VERSION)도 같은 숫자로 맞춘다
export const SHARE_FACES_VERSION = 2
export const shareFace = id => `${location.origin}/assets/share/${id}.jpg?v=${SHARE_FACES_VERSION}`

/** SDK 는 클릭 전에 미리 받아 둔다 (클릭 때 받으면 sendDefault 가 동기 호출이 못 된다) */
export function loadKakao() {
  if (!KAKAO_JS_KEY) return
  const s = Object.assign(document.createElement('script'), {
    src: 'https://t1.kakaocdn.net/kakao_js_sdk/2.8.3/kakao.min.js',
    integrity: 'sha384-oroumrnFVE0xtgqyDZJARgERibXg2C28380uaUZz2kHDS5CR7tu20eGiOU6GkTpy',
    crossOrigin: 'anonymous',
    onload: () => { if (!Kakao.isInitialized()) Kakao.init(KAKAO_JS_KEY) },
  })
  document.head.append(s)
}

// 카카오 디벨로퍼스 > 메시지 템플릿 빌더의 사용자 정의 리스트(4줄 · 5줄). 기본 리스트 템플릿은 3줄이 최대라 따로 만들었다.
// 변수: HEADER · HEADER_PATH · TITLEn · DESCn · IMGn · PATHn · BTN1 · BTN1_PATH · BTN2 · BTN2_PATH (링크는 사이트 도메인 뒤 경로만)
// 템플릿을 고치거나 지우면 여기 번호도 같이 — 비우면 그 줄 수는 기본 3줄 카드로 보낸다
// 버튼 두 개는 나란히라 이름이 5자를 넘으면 두 줄로 접힌다
export const KAKAO_LIST_TEMPLATES = { 4: 137568, 5: 137513 }

/**
 * 리스트 카드. 줄이 4~5개면 사용자 정의 템플릿, 그보다 적거나 주소에 # 가 있으면(템플릿 링크는 경로 · 쿼리만 받는다) 기본 리스트(3줄).
 * rows: [{ title, desc, img, url }] — 5개 넘으면 앞 5개. buttons: [{ title, url }] 2개(사용자 정의 템플릿은 버튼 2개로 만들었다)
 */
export function kakaoList({ header, url, rows, buttons }) {
  const n = Math.min(rows.length, 5), id = KAKAO_LIST_TEMPLATES[n]
  const path = u => { const x = new URL(u, location.origin); return (x.pathname + x.search).replace(/^\//, '') }
  if (id && ![url, ...rows.map(r => r.url), ...buttons.map(b => b.url)].some(u => u?.includes('#'))) {
    const args = { HEADER: header, HEADER_PATH: path(url) }
    rows.slice(0, n).forEach((r, i) => Object.assign(args, {
      [`TITLE${i + 1}`]: r.title, [`DESC${i + 1}`]: r.desc || ' ', [`IMG${i + 1}`]: r.img, [`PATH${i + 1}`]: path(r.url || url),
    }))
    buttons.forEach((b, i) => Object.assign(args, { [`BTN${i + 1}`]: b.title, [`BTN${i + 1}_PATH`]: path(b.url) }))
    return { templateId: id, templateArgs: args }
  }
  const link = u => ({ mobileWebUrl: u, webUrl: u })
  return {
    objectType: 'list', headerTitle: header, headerLink: link(url),
    contents: rows.slice(0, 3).map(r => ({ title: r.title, description: r.desc, imageUrl: r.img, link: link(r.url || url) })),
    buttons: buttons.map(b => ({ title: b.title, link: link(b.url) })),
  }
}

/** 카카오톡 공유. SDK 가 없으면 기기 공유창, 그것도 없으면 링크 복사.
 *  클릭 핸들러 안에서 동기로 불러야 PC 팝업이 차단되지 않는다 — 앞에 await 를 두지 말 것 */
export function shareKakao(btn, payload, { title, url }) {
  if (window.Kakao?.isInitialized?.()) {
    try {
      const p = payload()   // 사용자 정의 템플릿이면 { templateId, templateArgs }
      return p.templateId ? Kakao.Share.sendCustom(p) : Kakao.Share.sendDefault(p)
    } catch (e) { console.warn(e) }
  }
  if (navigator.share) return navigator.share({ title, url }).catch(() => {})
  copyLink(btn, url)
}

export async function copyLink(btn, url) {
  try {
    await navigator.clipboard.writeText(url)
    const label = btn.textContent
    btn.textContent = '복사했어요'
    setTimeout(() => { btn.textContent = label }, 1600)
  } catch {
    prompt('링크', url)
  }
}
