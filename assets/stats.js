// 스탯표 — 바이퍼스 스탯표 엑셀을 옮긴 data/stats.json(tools/update-stats.py 가 만든다)을 정렬 · 필터되는 표로 보인다.
// 캐릭터를 누르면 돌파 · 파트너 · 의상 · 잠재력을 골라 최종 스탯을 계산하고(엑셀의 최종스탯 시트), 고른 건 이 브라우저에 기억한다. 「일괄 설정」은 보이는 캐릭터 전부에 같은 걸,
// 「비교」는 체크한 캐릭터(몇 명이든)를 나란히 놓고 그 안에서도 내 설정을 바꾼다
import { loadPlayers, mountTop, mountFilters, loadFilter, faceOf, POS } from './app.js?v=21e084d3'
import { h, $, startAuth } from './board.js?v=3b429456'

const KEY = 'dc.stats'   // { 캐릭터 이름: { lv, partner, wear: { 상의: '3점+1' }, red, green, blue } } — 기본값(6돌 · 나머지 없음)은 안 적는다
const mine = JSON.parse(localStorage.getItem(KEY) || '{}')
const save = () => localStorage.setItem(KEY, JSON.stringify(mine))
const COLOR = { red: '빨강', green: '초록', blue: '파랑' }
const CMP = 'dc.stats.cmp'   // 비교에 담은 캐릭터 이름 — 담은 순서

mountTop('/stats/')
startAuth('', () => {})   // 머리의 로그인 · 이름 줄 — 다른 페이지와 같다
const [D, { byId }] = await Promise.all([fetch('/data/stats.json', { cache: 'no-cache' }).then(r => r.json()), loadPlayers()])
const COLS = [...D.stats, '오버롤', ...Object.keys(D.groups)]
const who = c => byId.get(c.id) ?? { name: c.name }
const label = ([k, n]) => `${k}+${n}`
const num = x => String(Math.round(x * 10) / 10)
const byName = new Map(D.chars.map(c => [c.name, c]))
let cmp = JSON.parse(localStorage.getItem(CMP) || '[]').filter(n => byName.has(n))   // 엑셀이 바뀌어 없어진 이름은 버린다
const saveCmp = () => localStorage.setItem(CMP, JSON.stringify(cmp))
/** 비교에 담기 / 빼기 */
function pick(list, on) {
  const names = list.map(c => c.name)
  cmp = on ? [...cmp, ...names.filter(n => !cmp.includes(n))] : cmp.filter(n => !names.includes(n))
  saveCmp()
  draw()
}
/** 늘어난 값 칸 — 초록 +, 빨강 − */
const delta = dv => { dv = Math.round(dv * 10) / 10; return h('td', { className: dv > 0 ? 'up' : dv < 0 ? 'down' : '' }, dv ? `${dv > 0 ? '+' : ''}${dv}` : '') }

/** 최종 = 기본(엑셀 안내대로 명함) + 뚫은 돌파 + 파트너 5 + 의상 + 잠재력(한 색 10칸을 모두 그 잠재력 5레벨로). 돌파를 안 고르면 6돌 */
function final(c, s = {}) {
  const v = Object.fromEntries(D.stats.map((k, i) => [k, c.base[i]]))
  const add = ([k, n]) => { v[k] += n }
  c.breaks.slice(0, s.lv ?? 6).forEach(b => add(b))
  if (s.partner) v[s.partner] += 5
  for (const [w, opts] of D.wear) { const o = opts.find(o => label(o) === s.wear?.[w]); if (o) add(o) }
  for (const col in D.pots) D.pots[col].find(([n]) => n === s[col])?.[1].forEach(b => add(b))
  return D.stats.map(k => v[k])
}
/** 표 한 줄 = 스탯 14개 + 오버롤 + 공격력 · 수비력 · 운동능력 */
function line(v) {
  const sum = ks => ks.reduce((a, k) => a + v[D.stats.indexOf(k)], 0)
  return [...v, sum(D.stats), ...Object.values(D.groups).map(sum)]
}
/** 보기 — base: 기본(명함), full: 기본(풀돌 = 6돌, 다른 건 없음), mine: 내 설정 */
const values = (c, m = mode) => line(m === 'mine' ? final(c, mine[c.name]) : m === 'full' ? final(c) : c.base)

/** 열마다 엑셀 조건부 서식처럼 하위 · 상위 10 · 20 · 30%(전체 캐릭터 중, 같은 값은 같이) → 1~6, 가운데는 0 */
function grader(all) {
  return COLS.map((_, j) => {
    const a = all.map(r => r[j]).sort((x, y) => x - y), n = a.length
    const k = p => Math.max(1, Math.floor(n * p)) - 1
    const [t1, t2, t3, b1, b2, b3] = [a[n - 1 - k(.1)], a[n - 1 - k(.2)], a[n - 1 - k(.3)], a[k(.1)], a[k(.2)], a[k(.3)]]
    return v => v >= t1 ? 6 : v >= t2 ? 5 : v >= t3 ? 4 : v <= b1 ? 1 : v <= b2 ? 2 : v <= b3 ? 3 : 0
  })
}

let mode = 'base', sorts = [], shown = []   // sorts: [{ j, desc }] 앞이 1순위 — j: -1 = 이름, 0.. = COLS 열. 비면 엑셀 순서
const arrow = desc => desc ? '▼' : '▲'
const sortName = j => j < 0 ? '캐릭터' : COLS[j]
/** 열 머리를 누를 때마다 정렬 안 함 → 첫 방향(숫자는 큰 순, 이름은 가나다) → 반대 → 안 함. 먼저 누른 열이 1순위, 다음이 2순위… */
function cycle(j) {
  const first = j !== -1, s = sorts.find(x => x.j === j)
  if (!s) sorts.push({ j, desc: first })
  else if (s.desc === first) s.desc = !first
  else sorts = sorts.filter(x => x !== s)
}
function draw() {
  const rows = new Map(D.chars.map(c => [c, values(c)]))
  const grade = grader([...rows.values()])
  const list = shown.map(r => r.c)
  const by = ({ j, desc }) => (a, b) => (j < 0 ? a.name.localeCompare(b.name, 'ko') : rows.get(a)[j] - rows.get(b)[j]) * (desc ? -1 : 1)
  const keys = sorts.map(by)
  if (keys.length) list.sort((a, b) => { for (const k of keys) { const r = k(a, b); if (r) return r } return 0 })   // 다 같으면 엑셀 순서(sort 는 안정적)

  const head = (text, j, title) => {
    const i = sorts.findIndex(x => x.j === j), s = sorts[i]
    return h('th', { scope: 'col', title: title ?? '', ...(i === 0 && { 'aria-sort': s.desc ? 'descending' : 'ascending' }) },
      h('button', { type: 'button', ...(s && { 'data-sort': `${arrow(s.desc)}${sorts.length > 1 ? i + 1 : ''}` }), onclick: () => { cycle(j); draw() } }, text))
  }
  $('#sorts').hidden = !sorts.length
  $('#sorts').replaceChildren(h('span', {}, '정렬'), ...sorts.map((x, i) => h('b', {}, `${i + 1}순위 ${sortName(x.j)} ${arrow(x.desc)}`)),
    h('button', { type: 'button', onclick: () => { sorts = []; draw() } }, '정렬 초기화'))
  const nameHead = head('캐릭터', -1)
  const picked = list.filter(c => cmp.includes(c.name)).length
  nameHead.prepend(h('input', { type: 'checkbox', className: 'st-pick', 'aria-label': '보이는 캐릭터 모두 비교에 담기', title: '보이는 캐릭터 모두 비교에 담기',
    checked: !!list.length && picked === list.length, indeterminate: picked > 0 && picked < list.length, onchange: e => pick(list, e.target.checked) }))
  const t = $('#table')
  t.replaceChildren(
    h('thead', {}, h('tr', {}, nameHead, h('th', { scope: 'col' }, '포지션'),
      COLS.map((k, j) => head(k, j, D.groups[k]?.join(' + ') ?? (k === '오버롤' ? '스탯 14개 합' : ''))))),
    h('tbody', {}, list.length ? list.map(c => h('tr', {},
      h('th', { scope: 'row' }, h('input', { type: 'checkbox', className: 'st-pick', 'aria-label': `${c.name} 비교에 담기`, checked: cmp.includes(c.name), onchange: e => pick([c], e.target.checked) }),
        h('button', { type: 'button', className: `st-who${mine[c.name] ? ' set' : ''}`, onclick: () => calc(c), title: `${c.name} — 최종 스탯 계산` },
        h('img', { src: faceOf(who(c)), alt: '', loading: 'lazy' }), h('span', {}, c.name), !c.kr && h('small', {}, '미출시'))),
      h('td', {}, h('span', { className: `pos pos-${c.pos}` }, POS[c.pos])),
      rows.get(c).map((v, j) => h('td', { className: `q${grade[j](v)}${j >= D.stats.length ? ' sum' : ''}` }, num(v))),
    )) : h('tr', {}, h('td', { colSpan: COLS.length + 2, className: 'st-empty' }, '조건에 맞는 캐릭터가 없어요'))),
  )
  document.querySelectorAll('[data-mode]').forEach(b => {
    b.setAttribute('aria-pressed', b.dataset.mode === mode)
    if (b.dataset.mode === 'mine') b.textContent = `내 설정 반영${Object.keys(mine).length ? ` (${Object.keys(mine).length}명)` : ''}`
  })
  $('#cmp').textContent = `비교${cmp.length ? ` (${cmp.length}명)` : ''}`
  $('#reset').disabled = !Object.keys(mine).length
}

const KEEP = '*'   // 일괄 설정의 「그대로」 — 캐릭터마다 고른 걸 둔다
const PARTNERS = D.stats.filter(k => D.chars.some(c => c.partners.includes(k)))
/** 고르기 칸 [설정 키, 이름, 보기] — c 가 없으면 일괄 설정(돌파 보너스는 캐릭터마다 달라 숫자만, 파트너는 모든 캐릭터 것) */
const fields = c => [
  ['lv', '돌파', [['0', '명함'], ...[1, 2, 3, 4, 5, 6].map(i => [String(i), c ? `${i}돌 · ${label(c.breaks[i - 1])}` : `${i}돌`])]],
  ['partner', c ? '파트너' : '파트너 (있는 캐릭터만)', [['', '없음'], ...(c?.partners ?? PARTNERS).map(k => [k, `${k}+5`])]],
  ...D.wear.map(([w, opts]) => [`wear:${w}`, w, [['', '없음'], ...opts.map(o => [label(o), label(o)])]]),
  ...Object.entries(D.pots).map(([col, list]) => [col, `${COLOR[col]} 잠재력`, [['', '없음'], ...list.map(([n, b]) => [n, `${n} (${b.map(label).join(' ')})`])]]),
]
const get = (s, k) => k === 'lv' ? String(s.lv ?? 6) : k.startsWith('wear:') ? s.wear?.[k.slice(5)] : s[k]
/** 고르기 칸 하나를 설정에 — 기본값(6돌 · 없음)은 적지 않는다 */
function put(s, k, v) {
  if (k.startsWith('wear:')) {
    s.wear = { ...s.wear }
    if (v) s.wear[k.slice(5)] = v; else delete s.wear[k.slice(5)]
    if (!Object.keys(s.wear).length) delete s.wear
  } else if (k === 'lv' ? v === '6' : !v) delete s[k]
  else s[k] = k === 'lv' ? +v : v
}
const store = (c, s) => { if (Object.keys(s).length) mine[c.name] = s; else delete mine[c.name] }
const iconOf = id => `/assets/potentials/${id}.png`
const potOf = (col, n) => D.pots[col].find(([x]) => x === n)
const POT_STATS = D.stats.filter(k => Object.values(D.pots).flat().some(([, b]) => b.some(([x]) => x === k)))
const potText = (col, v) => v === KEEP ? '그대로' : potOf(col, v)?.[0] ?? '없음'
/** 고르기 칸 묶음. 잠재력 셋은 숨은 칸 + 색 타일 — 타일을 누르면 잠재력 고르기 창. keep: 일괄 설정(「그대로」가 있다). 바꾼 뒤 form.sync() 로 타일을 다시 */
function formOf(list, value, onchange, keep = false) {
  const tiles = h('div', { className: 'st-pots' })
  const form = h('form', { className: 'st-form', onsubmit: e => e.preventDefault() },
    list.filter(([k]) => !D.pots[k]).map(([k, name, opts]) => h('label', { className: 'st-fld' }, h('span', {}, name),
      h('select', { name: k, onchange }, opts.map(([v, text]) => h('option', { value: v, selected: v === (value(k) ?? '') }, text))))),
    Object.keys(D.pots).map(col => h('input', { type: 'hidden', name: col, value: value(col) ?? '' })),
    h('div', { className: 'st-fld st-pots-fld' }, h('span', {}, '잠재력 — 색마다 10칸 세트'), tiles))
  const sync = () => tiles.replaceChildren(...Object.keys(D.pots).map(col => {
    const v = form.elements[col].value, id = potOf(col, v)?.[2]
    return h('button', { type: 'button', className: `st-pot is-${col}`, title: `${COLOR[col]} 잠재력 고르기`, onclick: () => potPicker(col, form, keep, () => { sync(); onchange?.() }) },
      id ? h('img', { src: iconOf(id), alt: '' }) : h('i'), h('span', {}, h('small', {}, COLOR[col]), potText(col, v)))
  }))
  sync()
  return Object.assign(form, { sync })
}
/** 창 틀 — 선수 메뉴(.pick-menu) 모양. 창 위에 창(비교 → 계산)도 된다 — 맨 위 것만 닫힌다 */
function sheet(cls, ...kids) {
  const d = h('dialog', { className: `pick-menu st-calc ${cls}`, tabIndex: -1 }, ...kids)
  d.onclick = e => { if (e.target === d) d.close() }   // 바깥(backdrop) 누르면 닫기
  d.onclose = () => d.remove()
  document.body.append(d)
  d.showModal()
  d.focus()   // 첫 칸에 포커스 테두리가 생기면 이미 고른 것처럼 보인다(pickMenu 와 같다)
  return d
}

/** 최종 스탯 계산 창 — after: 설정이 바뀔 때마다(비교 창이 다시 그린다) */
function calc(c, after) {
  const form = formOf(fields(c), k => get(mine[c.name] ?? {}, k), change)
  const out = h('table', { className: 'st-result' })
  const d = sheet('',
    h('div', { className: 'pm-head' }, h('img', { src: faceOf(who(c)), alt: '' }), h('div', {}, h('b', {}, c.name), h('small', {}, `${POS[c.pos]}${c.kr ? '' : ' · 미출시'} · 최종 스탯 계산`))),
    form,
    h('p', { className: 'st-hint' }, '잠재력은 한 색 10칸을 모두 그 잠재력(5레벨)으로 채운 값이에요. 고른 건 이 브라우저에 기억돼요.'),
    out,
    h('div', { className: 'st-actions' },
      h('button', { type: 'button', onclick: () => { for (const el of form.elements) if (el.name) el.value = el.name === 'lv' ? '6' : ''; form.sync(); change() } }, '초기화'),
      h('button', { type: 'button', className: 'primary', onclick: () => d.close() }, '닫기')),
  )
  function change() {
    const s = {}
    for (const el of form.elements) if (el.name) put(s, el.name, el.value)
    store(c, s)
    save()
    result()
    draw()
    after?.()
  }
  function result() {
    const a = line(c.base), b = line(final(c, mine[c.name]))
    out.replaceChildren(h('thead', {}, h('tr', {}, ['스탯', '명함', '최종', ''].map(t => h('th', { scope: 'col' }, t)))),
      h('tbody', {}, COLS.map((k, j) => h('tr', { className: j >= D.stats.length ? 'sum' : '' },
        h('th', { scope: 'row' }, k), h('td', {}, num(a[j])), h('td', {}, h('b', {}, num(b[j]))), delta(b[j] - a[j])))))
  }
  result()
}

/** 일괄 설정 창 — 지금 표에 보이는(필터한) 캐릭터 전부에. 「그대로」가 아닌 칸만 덮어쓴다 */
function bulk() {
  const targets = shown.map(r => r.c), n = targets.length
  const form = formOf(fields().map(([k, name, opts]) => [k, name, [[KEEP, '그대로'], ...opts]]), () => KEEP, null, true)
  const done = () => { save(); mode = 'mine'; draw(); d.close() }
  const d = sheet('',
    h('div', { className: 'pm-head' }, h('div', {}, h('b', {}, '일괄 설정'), h('small', {}, `지금 표에 보이는 ${n}명에 한꺼번에 — 포지션 · 검색 · 미출시 필터로 고른다`))),
    form,
    h('p', { className: 'st-hint' }, '「그대로」인 칸은 캐릭터마다 고른 걸 두고, 고른 칸만 바꿔요. 파트너는 그 파트너가 있는 캐릭터에만 들어가요.'),
    h('div', { className: 'st-actions' },
      h('button', { type: 'button', className: 'danger', disabled: !targets.some(c => mine[c.name]), onclick: () => {
        if (confirm(`보이는 ${n}명의 설정을 모두 지울까요?`)) { targets.forEach(c => delete mine[c.name]); done() }
      } }, '설정 지우기'),
      h('span', { className: 'spacer' }),
      h('button', { type: 'button', onclick: () => d.close() }, '취소'),
      h('button', { type: 'button', className: 'primary', disabled: !n, onclick: () => {
        for (const c of targets) {
          const s = structuredClone(mine[c.name] ?? {})
          for (const el of form.elements) if (el.name && el.value !== KEEP && (el.name !== 'partner' || !el.value || c.partners.includes(el.value))) put(s, el.name, el.value)
          store(c, s)
        }
        done()
      } }, `${n}명에 적용`)),
  )
}

/** 비교 창 — 담은 캐릭터를 열로 나란히. ★ = 줄마다 이 비교에서 가장 높은 값, 둘이면 차이 칸, 맨 아래 1위 스탯 수.
 *  스탯 이름을 누르면 그 스탯 순으로 열을 세우고, 캐릭터 이름을 누르면 계산 창이 위에 떠 내 설정을 바꾼다 */
function compare() {
  let m = 'mine', by = null, down = true   // 창 안의 보기 · 정렬(null = 담은 순서)
  const box = h('div', { className: 'st-cmp-wrap' })
  const MODES = [['base', '기본(명함)'], ['full', '기본(풀돌)'], ['mine', '내 설정']]
  const modes = MODES.map(([k, t]) => h('button', { type: 'button', onclick: () => { m = k; render() } }, t))
  const add = h('button', { type: 'button', onclick: () => picker(list => { cmp.push(...list.map(c => c.name)); changed() }) }, '+ 캐릭터 추가')
  const clear = h('button', { type: 'button', onclick: () => { cmp = []; changed() } }, '비우기')
  const png = async () => { const cv = await drawCompare(data()); return new Promise(r => cv.toBlob(r, 'image/png')) }
  const flash = (b, t) => { const was = b.textContent; b.textContent = t; setTimeout(() => { b.textContent = was }, 1500) }
  // 클립보드에는 PNG 만 된다. 사파리는 누른 그 순간에 write 를 불러야 해서 그림은 Promise 로 넘긴다
  const copy = h('button', { type: 'button', onclick: async () => {
    if (!navigator.clipboard?.write || !window.ClipboardItem) return alert('이 브라우저는 그림 복사가 안 돼요 — 「이미지 저장」을 써 주세요')
    try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png() })]); flash(copy, '복사했어요') }
    catch (e) { console.warn(e); alert('그림을 복사하지 못했어요 — 「이미지 저장」을 써 주세요') }
  } }, '이미지 복사')
  const save = h('button', { type: 'button', onclick: async () => {
    save.disabled = true
    try {
      const file = new File([await png()], `vipers-stats-compare-${D.updatedAt}.png`, { type: 'image/png' })
      // 아이폰 · 아이패드는 받기가 파일 앱으로 가서, 공유창의 「이미지 저장」(사진 앱)으로. 막히면(누른 지 오래) 받기로
      if (IOS && navigator.canShare?.({ files: [file] })) {
        try { await navigator.share({ files: [file] }); return } catch (e) { if (e.name === 'AbortError') return }
      }
      const a = h('a', { href: URL.createObjectURL(file), download: file.name })
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    } finally { save.disabled = false }
  } }, '이미지 저장')
  const d = sheet('st-cmp-box',
    h('div', { className: 'pm-head' }, h('div', {}, h('b', {}, '캐릭터 비교'), h('small', {}, '표에서 체크하거나 「+ 캐릭터 추가」로 — 몇 명이든'))),
    h('div', { className: 'st-cmp-bar' }, h('div', { className: 'pt-sort', role: 'group', 'aria-label': '보기' }, modes), add, clear),
    box,
    h('p', { className: 'st-hint' }, `★ = 이 비교에서 가장 높은 값 · 색 = 전체 ${D.chars.length}명 중 하위 · 상위 10 · 20 · 30%. 스탯 이름을 누르면 그 스탯 순으로, 캐릭터 이름을 누르면 그 캐릭터의 내 설정을 바꿔요.`),
    h('div', { className: 'st-actions' }, copy, save, h('span', { className: 'spacer' }), h('button', { type: 'button', className: 'primary', onclick: () => d.close() }, '닫기')),
  )
  function changed() { saveCmp(); draw(); render() }
  /** 지금 보이는 비교 — 창과 그림이 같이 쓴다 */
  function data() {
    const all = new Map(D.chars.map(c => [c, values(c, m)]))
    const list = cmp.map(n => byName.get(n))
    if (by != null) list.sort((a, b) => (all.get(a)[by] - all.get(b)[by]) * (down ? -1 : 1))
    return { m, all, list, grade: grader([...all.values()]), best: COLS.map((_, j) => Math.max(...list.map(c => all.get(c)[j]))) }
  }
  function render() {
    modes.forEach((b, i) => b.setAttribute('aria-pressed', MODES[i][0] === m))
    clear.disabled = copy.disabled = save.disabled = !cmp.length
    const { all, list, grade, best } = data()
    if (!list.length) return box.replaceChildren(h('p', { className: 'st-empty' }, '비교할 캐릭터가 없어요 — 표에서 캐릭터 앞 칸을 체크하거나 위에서 추가하세요'))
    const many = list.length > 1, two = list.length === 2
    const sortHead = (text, j) => h('th', { scope: 'row', ...(by === j && { 'aria-sort': down ? 'descending' : 'ascending' }) },
      h('button', { type: 'button', ...(by === j && { 'data-sort': arrow(down) }), onclick: () => {   // 큰 순 → 작은 순 → 담은 순서
        if (by !== j) { by = j; down = true } else if (down) down = false; else by = null
        render()
      } }, text))
    box.replaceChildren(h('table', { className: 'st-table st-cmp' },
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, h('button', { type: 'button', title: '담은 순서로', onclick: () => { by = null; render() } }, '스탯')),
        list.map(c => h('th', { scope: 'col' },
          h('span', { className: 'st-cmp-who' },
            h('button', { type: 'button', className: `st-who${mine[c.name] ? ' set' : ''}`, title: `${c.name} — 내 설정 바꾸기`, onclick: () => calc(c, render) },
              h('img', { src: faceOf(who(c)), alt: '' }), h('span', {}, c.name)),
            h('button', { type: 'button', className: 'st-x', title: '비교에서 빼기', 'aria-label': `${c.name} 비교에서 빼기`, onclick: () => { cmp = cmp.filter(n => n !== c.name); changed() } }, '×')),
          h('small', {}, `${POS[c.pos]}${c.kr ? '' : ' · 미출시'}`))),
        two && h('th', { scope: 'col', title: `${list[0].name} − ${list[1].name}` }, '차이'))),
      h('tbody', {}, COLS.map((k, j) => h('tr', {}, sortHead(k, j),
        list.map(c => { const v = all.get(c)[j]; return h('td', { className: `q${grade[j](v)}${j >= D.stats.length ? ' sum' : ''}` }, many && v === best[j] ? '★ ' : '', num(v)) }),
        two && delta(all.get(list[0])[j] - all.get(list[1])[j])))),
      many && h('tfoot', {}, h('tr', {}, h('th', { scope: 'row', title: `스탯 ${D.stats.length}개 중 이 비교에서 가장 높은 것` }, '1위 스탯'),
        list.map(c => h('td', {}, `${D.stats.filter((_, j) => all.get(c)[j] === best[j]).length}개`)), two && h('td'))),
    ))
  }
  render()
}

// ---------------------------------------------------------------- 비교 그림 — 아레나 편성표 그림처럼 캔버스에 직접 그린다(얼굴 · 아이콘은 같은 도메인이라 캔버스가 더럽혀지지 않는다)

const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
const Q_FILL = ['', '#da363340', '#db6d2840', '#d2992238', '#2ea04338', '#1f6feb40', '#8957e548']   // style.css 의 .q1~.q6 과 같은 색
const Q_TEXT = ['#e6edf3', '#ffa198', '#ffc680', '#f2cc60', '#7ee787', '#79c0ff', '#d2a8ff']
const FONT = '"Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif'
const MODE_NAME = { base: '기본(명함)', full: '기본(풀돌)', mine: '내 설정' }
const loadImg = src => new Promise(ok => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ok(null); i.src = src })
const lvText = (c, m) => m === 'base' ? '명함' : m === 'full' ? '6돌' : (mine[c.name]?.lv ?? 6) ? `${mine[c.name]?.lv ?? 6}돌` : '명함'

/** 비교 창에 보이는 그대로(보기 · 열 순서) — 머리(얼굴 · 이름 · 포지션 · 돌파 · 내 설정이면 파트너와 잠재력 아이콘) · 스탯 줄 · 1위 스탯 · 둘이면 차이 */
async function drawCompare({ m, all, list, grade, best }) {
  const n = list.length, many = n > 1, two = n === 2
  const PAD = 24, SW = 92, DW = 72, TOP = 82, HEAD = m === 'mine' ? 116 : 90, RH = 30
  const CW = Math.max(116, (440 - PAD * 2 - SW - (two ? DW : 0)) / n)   // 적게 담아도 그림 너비 440 — 아래 안내가 잘리지 않게
  const rows = [...COLS, ...(many ? ['1위 스탯'] : [])]
  const W = PAD * 2 + SW + n * CW + (two ? DW : 0), H = TOP + HEAD + rows.length * RH + 72
  const Z = Math.min(2, Math.sqrt(16e6 / (W * H)))   // ponytail: 캔버스 넓이 한계(iOS 약 1600만 px) — 많이 담으면 해상도를 낮춘다. 그래도 넘치면 나눠 그리기
  const faces = await Promise.all(list.map(c => loadImg(faceOf(who(c)))))
  const icons = await Promise.all(list.map(c => Promise.all(Object.keys(D.pots).map(col => {
    const id = m === 'mine' && potOf(col, mine[c.name]?.[col])?.[2]
    return id ? loadImg(iconOf(id)) : null
  }))))
  const cv = h('canvas', { width: Math.round(W * Z), height: Math.round(H * Z) }), g = cv.getContext('2d')
  g.scale(Z, Z)
  const rect = (x, y, w, hh, fill) => { g.fillStyle = fill; g.fillRect(x, y, w, hh) }
  /** 글자 — 넘치면 … 으로 줄이고, 쓴 너비를 돌려준다 */
  const text = (s, x, y, size, color, weight = 400, align = 'left', max = 1e4) => {
    g.font = `${weight} ${size}px ${FONT}`
    g.fillStyle = color
    g.textAlign = align
    let t = String(s)
    if (g.measureText(t).width > max) { while (t && g.measureText(`${t}…`).width > max) t = t.slice(0, -1); t += '…' }
    g.fillText(t, x, y)
    return g.measureText(t).width
  }
  const colX = i => PAD + SW + i * CW

  rect(0, 0, W, H, '#0d1117')
  const w = text('VIPERS', PAD, 42, 24, '#f5a623', 800)
  text('캐릭터 비교', PAD + w + 10, 42, 20, '#e6edf3', 700)
  text(`${MODE_NAME[m]} · ${n}명 · ${D.updatedAt} 스탯표 기준`, PAD, 66, 13, '#8b97a8')
  rect(PAD, TOP, W - PAD * 2, HEAD + rows.length * RH, '#161b22')
  rect(PAD, TOP, W - PAD * 2, HEAD, '#1c2230')

  list.forEach((c, i) => {
    const cx = colX(i) + CW / 2
    g.save(); g.beginPath(); g.arc(cx, TOP + 30, 21, 0, Math.PI * 2); g.fillStyle = '#0b0f16'; g.fill(); g.clip()
    if (faces[i]) g.drawImage(faces[i], cx - 21, TOP + 9, 42, 42)
    g.restore()
    text(c.name, cx, TOP + 70, 14, '#e6edf3', 700, 'center', CW - 10)
    const p = m === 'mine' && mine[c.name]?.partner
    text([POS[c.pos], lvText(c, m), p && `파트너 ${p}`].filter(Boolean).join(' · '), cx, TOP + 86, 11, '#8b97a8', 500, 'center', CW - 8)
    if (m === 'mine') icons[i].forEach((img, k) => {
      const x = cx - 37 + k * 26
      if (img) g.drawImage(img, x, TOP + 94, 22, 22)
      else { g.beginPath(); g.arc(x + 11, TOP + 105, 10, 0, Math.PI * 2); g.strokeStyle = '#2b3444'; g.stroke() }
    })
  })
  if (two) text('차이', colX(2) + DW / 2, TOP + HEAD / 2 + 5, 12, '#8b97a8', 600, 'center')

  rows.forEach((k, j) => {
    const y = TOP + HEAD + j * RH, sum = j >= D.stats.length
    rect(PAD, y, W - PAD * 2, 1, j === D.stats.length || j === COLS.length ? '#2b3444' : '#2b344466')
    text(k, PAD + 10, y + 20, 12.5, sum ? '#e6edf3' : '#8b97a8', sum ? 700 : 600)
    list.forEach((c, i) => {
      if (j === COLS.length) return text(`${D.stats.filter((_, s) => all.get(c)[s] === best[s]).length}개`, colX(i) + CW / 2, y + 20, 13, '#e6edf3', 700, 'center')
      const v = all.get(c)[j], q = grade[j](v), top = many && v === best[j]
      if (q) rect(colX(i), y + 1, CW, RH - 1, Q_FILL[q])
      text(`${top ? '★ ' : ''}${num(v)}`, colX(i) + CW / 2, y + 20, 13.5, Q_TEXT[q], sum || top ? 700 : 500, 'center')
    })
    if (two && j < COLS.length) {
      const dv = Math.round((all.get(list[0])[j] - all.get(list[1])[j]) * 10) / 10
      text(dv ? `${dv > 0 ? '+' : ''}${dv}` : '0', colX(2) + DW / 2, y + 20, 13, dv > 0 ? '#7ee787' : dv < 0 ? '#ffa198' : '#8b97a8', 600, 'center')
    }
  })
  rect(PAD + SW - 1, TOP, 1, HEAD + rows.length * RH, '#2b3444')
  text('★ = 이 비교에서 가장 높은 값', PAD, H - 40, 11.5, '#8b97a8')
  text(`색 = 전체 ${D.chars.length}명 중 하위 · 상위 10 · 20 · 30%`, PAD, H - 21, 11.5, '#8b97a8')
  text('nba-kor.github.io/stats', W - PAD, H - 40, 11.5, '#8b97a8', 600, 'right')
  return cv
}

/** 잠재력 고르기 창 — 잠재력추천처럼 색 탭 · 옵션 필터 · 아이콘 목록. 색마다 하나를 고르면 그 색 10칸을 모두 그것으로(세트).
 *  「확인」을 눌러야 form 의 숨은 칸에 들어간다. keep: 일괄 설정의 「그대로」 */
function potPicker(start, form, keep, done) {
  const pick = Object.fromEntries(Object.keys(D.pots).map(col => [col, form.elements[col].value]))
  const stats = new Set()
  let col = start
  const body = h('div', { className: 'pt-picker' })
  const d = sheet('st-potpick',
    h('div', { className: 'pm-head' }, h('div', {}, h('b', {}, '잠재력 고르기'), h('small', {}, '색마다 하나 — 그 색 10칸을 모두 그 잠재력(5레벨)으로 채운 값이에요'))),
    body,
    h('div', { className: 'st-actions' }, h('button', { type: 'button', onclick: () => d.close() }, '취소'),
      h('button', { type: 'button', className: 'primary', onclick: () => { for (const c in pick) form.elements[c].value = pick[c]; d.close(); done() } }, '확인')),
  )
  /** keep: 잠재력을 고른 것뿐이면 목록이 다시 만들어져도 스크롤 · 포커스를 그 자리에 */
  function render(keep) {
    const top = keep ? body.querySelector('.pt-pots')?.scrollTop : 0
    const hit = ([, b]) => !stats.size || b.some(([k]) => stats.has(k))
    const best = ([, b]) => Math.max(0, ...b.filter(([k]) => stats.has(k)).map(([, v]) => v))
    const list = D.pots[col].filter(hit).sort((a, b) => best(b) - best(a))
    const row = (v, icon, name, sub) => h('li', { className: pick[col] === v ? 'is-cur' : '' },
      h('button', { type: 'button', className: 'pt-pot', 'aria-pressed': pick[col] === v, onclick: () => { pick[col] = v; render(true) } }, icon, h('span', {}, h('b', {}, name), h('small', {}, sub))))
    body.className = `pt-picker is-${col}`
    body.replaceChildren(
      h('div', { className: 'pt-tabs', role: 'group', 'aria-label': '색깔' }, Object.keys(D.pots).map(c => h('button', {
        type: 'button', className: `is-${c}`, 'aria-pressed': c === col, onclick: () => { col = c; render() },
      }, `${COLOR[c]} ${pick[c] === KEEP ? '그대로' : pick[c] ? '10/10' : '0/10'}`))),
      h('p', { className: 'pt-cur' }, h('b', {}, `${COLOR[col]} 10칸`), ` · ${potText(col, pick[col])}`),
      h('div', { className: 'pt-stats', role: 'group', 'aria-label': '옵션 필터' }, POT_STATS.map(k => h('button', {
        type: 'button', 'aria-pressed': stats.has(k), onclick: () => { stats.has(k) ? stats.delete(k) : stats.add(k); render() },
      }, k)), stats.size > 0 && h('button', { type: 'button', className: 'pt-stats-clear', onclick: () => { stats.clear(); render() } }, '필터 해제')),
      h('ul', { className: 'pt-pots' },
        keep && row(KEEP, h('i', { className: 'pt-icon st-noicon' }), '그대로', '캐릭터마다 고른 걸 둬요'),
        row('', h('i', { className: 'pt-icon st-noicon' }), '없음', `${COLOR[col]} 잠재력 없이`),
        list.length ? list.map(([n, b, id]) => row(n, id ? h('img', { src: iconOf(id), alt: '', className: 'pt-icon', loading: 'lazy' }) : h('i', { className: 'pt-icon st-noicon' }), n,
          b.map(([k, v]) => h('i', { className: stats.has(k) ? 'is-hit' : '' }, `${k} +${v}`))))
          : h('li', { className: 'rc-muted' }, `${COLOR[col]}에는 이 옵션이 붙은 잠재력이 없어요`)))
    if (keep) {
      body.querySelector('.pt-pots').scrollTop = top
      body.querySelector('.is-cur .pt-pot')?.focus({ preventScroll: true })
    }
  }
  render()
}

/** 캐릭터 고르기 창 — 얼굴 격자에서 여러 명 누르고 「N명 추가」로 끝(done 에 고른 순서대로). 이미 담은 캐릭터는 빼고,
 *  표의 「미출시 선수 포함」이 꺼져 있으면 미출시도 뺀다 */
function picker(done) {
  const upcoming = loadFilter().upcoming
  const pool = D.chars.filter(c => !cmp.includes(c.name) && (upcoming || c.kr))
  const on = new Set()
  let pos = 0
  const tabs = [0, 1, 2, 3, 4, 5].map(i => h('button', { type: 'button', onclick: () => { pos = i; sync() } }, i ? POS[i] : '전체'))
  const btns = pool.map(c => h('button', { type: 'button', className: `pt-face${c.kr ? '' : ' cn'}`, title: c.kr ? c.name : `${c.name} (미출시)`, onclick: () => { on.has(c) ? on.delete(c) : on.add(c); sync() } },
    h('img', { src: faceOf(who(c)), alt: '', loading: 'lazy' }), h('span', {}, c.name)))
  const ok = h('button', { type: 'button', className: 'primary', onclick: () => { d.close(); done([...on]) } })
  const d = sheet('st-picker pt',
    h('div', { className: 'pm-head' }, h('div', {}, h('b', {}, '캐릭터 추가'),
      h('small', {}, upcoming ? '여러 명 고를 수 있어요 · 점선 테두리는 미출시' : '여러 명 고를 수 있어요 · 미출시 선수는 표의 「미출시 선수 포함」을 켜면 보여요'))),
    h('div', { className: 'rc-filter' }, tabs),
    pool.length ? h('div', { className: 'pt-grid' }, btns) : h('p', { className: 'st-empty' }, '더 담을 캐릭터가 없어요'),
    h('div', { className: 'st-actions' }, h('button', { type: 'button', onclick: () => d.close() }, '취소'), ok),
  )
  function sync() {
    tabs.forEach((b, i) => b.setAttribute('aria-pressed', i === pos))
    btns.forEach((b, i) => { b.hidden = pos > 0 && pool[i].pos !== pos; b.setAttribute('aria-pressed', on.has(pool[i])) })
    ok.textContent = on.size ? `${on.size}명 추가` : '추가'
    ok.disabled = !on.size
  }
  sync()
}

$('#stamp').textContent = `${D.updatedAt} 기준 · 캐릭터 ${D.chars.length}명`
$('#note').textContent = `${Object.entries(D.groups).map(([k, v]) => `${k} = ${v.join(' + ')}`).join(' · ')} · 오버롤 = 스탯 14개 합. ` +
  `색은 전체 ${D.chars.length}명(미출시 포함) 중 하위 · 상위 10 · 20 · 30%. 원본: VIPERS TNABR 캐릭터 스탯표(${D.source}) — 버그 · 건의는 오픈채팅방 바이퍼스৯ 에게.`
document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { mode = b.dataset.mode; draw() })
$('#bulk').onclick = bulk
$('#cmp').onclick = compare
$('#reset').onclick = () => {
  if (!confirm(`내 설정 ${Object.keys(mine).length}명을 모두 지울까요? (기본 · 6돌로 돌아가요)`)) return
  Object.keys(mine).forEach(k => delete mine[k])
  save()
  draw()
}
// 포지션 · 검색 · 미출시 필터는 전술판 · 티어표와 같은 것(같은 설정을 기억한다). 검색은 엑셀 이름 · 정식 이름 · 영문 이름으로
mountFilters($('#filters'), D.chars.map(c => ({ c, name: c.name, short: who(c).name ?? '', en: who(c).en, pos: c.pos, server: c.kr ? 'kr' : 'cn' })), list => { shown = list; draw() })
