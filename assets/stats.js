// 스탯표 — 바이퍼스 스탯표 엑셀을 옮긴 data/stats.json(tools/update-stats.py 가 만든다)을 정렬 · 필터되는 표로 보인다.
// 캐릭터를 누르면 돌파 · 파트너 · 의상 · 잠재력을 골라 최종 스탯을 계산하고(엑셀의 최종스탯 시트), 고른 건 이 브라우저에 기억한다
import { loadPlayers, mountTop, mountFilters, faceOf, POS } from './app.js?v=21e084d3'
import { h, $, startAuth } from './board.js?v=3b429456'

const KEY = 'dc.stats'   // { 캐릭터 이름: { lv, partner, wear: { 상의: '3점+1' }, red, green, blue } } — 기본값(6돌 · 나머지 없음)은 안 적는다
const mine = JSON.parse(localStorage.getItem(KEY) || '{}')
const save = () => localStorage.setItem(KEY, JSON.stringify(mine))
const COLOR = { red: '빨강', green: '초록', blue: '파랑' }

mountTop('/stats/')
startAuth('', () => {})   // 머리의 로그인 · 이름 줄 — 다른 페이지와 같다
const [D, { byId }] = await Promise.all([fetch('/data/stats.json', { cache: 'no-cache' }).then(r => r.json()), loadPlayers()])
const COLS = [...D.stats, '오버롤', ...Object.keys(D.groups)]
const who = c => byId.get(c.id) ?? { name: c.name }
const label = ([k, n]) => `${k}+${n}`
const num = x => String(Math.round(x * 10) / 10)

/** 엑셀 최종스탯 시트와 같은 식 — 기본(6돌) − 아직 안 뚫은 돌파 + 파트너 5 + 의상 + 잠재력(한 색 10칸을 모두 그 잠재력 5레벨로) */
function final(c, s = {}) {
  const v = Object.fromEntries(D.stats.map((k, i) => [k, c.base[i]]))
  const add = ([k, n], sign = 1) => { v[k] += sign * n }
  c.breaks.slice(s.lv ?? 6).forEach(b => add(b, -1))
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
const values = c => line(mode === 'mine' ? final(c, mine[c.name]) : c.base)

/** 열마다 엑셀 조건부 서식처럼 하위 · 상위 10 · 20 · 30%(전체 캐릭터 중, 같은 값은 같이) → 1~6, 가운데는 0 */
function grader(all) {
  return COLS.map((_, j) => {
    const a = all.map(r => r[j]).sort((x, y) => x - y), n = a.length
    const k = p => Math.max(1, Math.floor(n * p)) - 1
    const [t1, t2, t3, b1, b2, b3] = [a[n - 1 - k(.1)], a[n - 1 - k(.2)], a[n - 1 - k(.3)], a[k(.1)], a[k(.2)], a[k(.3)]]
    return v => v >= t1 ? 6 : v >= t2 ? 5 : v >= t3 ? 4 : v <= b1 ? 1 : v <= b2 ? 2 : v <= b3 ? 3 : 0
  })
}

let mode = 'base', sortBy = null, desc = true, shown = []   // sortBy: null = 엑셀 순서, -1 = 이름, 0.. = COLS 열
function draw() {
  const rows = new Map(D.chars.map(c => [c, values(c)]))
  const grade = grader([...rows.values()])
  const list = shown.map(r => r.c)
  if (sortBy === -1) list.sort((a, b) => a.name.localeCompare(b.name, 'ko') * (desc ? -1 : 1))
  else if (sortBy != null) list.sort((a, b) => (rows.get(a)[sortBy] - rows.get(b)[sortBy]) * (desc ? -1 : 1))

  const head = (text, j, title) => h('th', { scope: 'col', title: title ?? '', ...(sortBy === j && { 'aria-sort': desc ? 'descending' : 'ascending' }) },
    h('button', { type: 'button', onclick: () => { desc = sortBy === j ? !desc : j !== -1; sortBy = j; draw() } }, text))
  const t = $('#table')
  t.replaceChildren(
    h('thead', {}, h('tr', {}, head('캐릭터', -1), h('th', { scope: 'col' }, '포지션'),
      COLS.map((k, j) => head(k, j, D.groups[k]?.join(' + ') ?? (k === '오버롤' ? '스탯 14개 합' : ''))))),
    h('tbody', {}, list.length ? list.map(c => h('tr', {},
      h('th', { scope: 'row' }, h('button', { type: 'button', className: `st-who${mine[c.name] ? ' set' : ''}`, onclick: () => calc(c), title: `${c.name} — 최종 스탯 계산` },
        h('img', { src: faceOf(who(c)), alt: '', loading: 'lazy' }), h('span', {}, c.name), !c.kr && h('small', {}, '미출시'))),
      h('td', {}, h('span', { className: `pos pos-${c.pos}` }, POS[c.pos])),
      rows.get(c).map((v, j) => h('td', { className: `q${grade[j](v)}${j >= D.stats.length ? ' sum' : ''}` }, num(v))),
    )) : h('tr', {}, h('td', { colSpan: COLS.length + 2, className: 'st-empty' }, '조건에 맞는 캐릭터가 없어요'))),
  )
  document.querySelectorAll('[data-mode]').forEach(b => {
    b.setAttribute('aria-pressed', b.dataset.mode === mode)
    if (b.dataset.mode === 'mine') b.textContent = `내 설정 반영${Object.keys(mine).length ? ` (${Object.keys(mine).length}명)` : ''}`
  })
}

/** 최종 스탯 계산 창 */
function calc(c) {
  const s = mine[c.name] ?? {}
  const sel = (name, opts, value) => h('label', { className: 'st-fld' }, h('span', {}, name),
    h('select', { name, onchange: change }, opts.map(([v, text]) => h('option', { value: v, selected: v === (value ?? '') }, text))))
  const form = h('form', { className: 'st-form', onsubmit: e => e.preventDefault() },
    sel('돌파', [['0', '명함'], ...c.breaks.map((b, i) => [String(i + 1), `${i + 1}돌 · ${label(b)}`])], String(s.lv ?? 6)),
    sel('파트너', [['', '없음'], ...c.partners.map(k => [k, `${k}+5`])], s.partner),
    D.wear.map(([w, opts]) => sel(w, [['', '없음'], ...opts.map(o => [label(o), label(o)])], s.wear?.[w])),
    Object.entries(D.pots).map(([col, list]) => sel(`${COLOR[col]} 잠재력`, [['', '없음'], ...list.map(([n, b]) => [n, `${n} (${b.map(label).join(' ')})`])], s[col])),
  )
  const out = h('table', { className: 'st-result' })
  const p = who(c)
  const d = h('dialog', { className: 'pick-menu st-calc' },
    h('div', { className: 'pm-head' }, h('img', { src: faceOf(p), alt: '' }), h('div', {}, h('b', {}, c.name), h('small', {}, `${POS[c.pos]}${c.kr ? '' : ' · 미출시'} · 최종 스탯 계산`))),
    form,
    h('p', { className: 'st-hint' }, '잠재력은 한 색 10칸을 모두 그 잠재력(5레벨)으로 채운 값이에요. 고른 건 이 브라우저에 기억돼요.'),
    out,
    h('div', { className: 'st-actions' },
      h('button', { type: 'button', onclick: () => { for (const el of form.elements) el.value = el.name === '돌파' ? '6' : ''; change() } }, '초기화'),
      h('button', { type: 'button', className: 'primary', onclick: () => d.close() }, '닫기')),
  )
  function change() {
    const f = form.elements, next = {}, wear = {}
    if (f['돌파'].value !== '6') next.lv = +f['돌파'].value
    if (f['파트너'].value) next.partner = f['파트너'].value
    for (const [w] of D.wear) if (f[w].value) wear[w] = f[w].value
    if (Object.keys(wear).length) next.wear = wear
    for (const col in D.pots) if (f[`${COLOR[col]} 잠재력`].value) next[col] = f[`${COLOR[col]} 잠재력`].value
    if (Object.keys(next).length) mine[c.name] = next; else delete mine[c.name]
    save()
    result(next)
    draw()
  }
  function result(st) {
    const a = line(c.base), b = line(final(c, st))
    out.replaceChildren(h('thead', {}, h('tr', {}, ['스탯', '기본', '최종', ''].map(t => h('th', { scope: 'col' }, t)))),
      h('tbody', {}, COLS.map((k, j) => {
        const dv = Math.round((b[j] - a[j]) * 10) / 10
        return h('tr', { className: j >= D.stats.length ? 'sum' : '' }, h('th', { scope: 'row' }, k), h('td', {}, num(a[j])), h('td', {}, h('b', {}, num(b[j]))),
          h('td', { className: dv > 0 ? 'up' : dv < 0 ? 'down' : '' }, dv ? `${dv > 0 ? '+' : ''}${dv}` : ''))
      })))
  }
  result(s)
  d.onclick = e => { if (e.target === d) d.close() }   // 바깥(backdrop) 누르면 닫기
  d.onclose = () => d.remove()
  d.tabIndex = -1
  document.body.append(d)
  d.showModal()
  d.focus()   // 첫 칸에 포커스 테두리가 생기면 이미 고른 것처럼 보인다(pickMenu 와 같다)
}

$('#stamp').textContent = `${D.updatedAt} 기준 · 캐릭터 ${D.chars.length}명`
$('#note').textContent = `${Object.entries(D.groups).map(([k, v]) => `${k} = ${v.join(' + ')}`).join(' · ')} · 오버롤 = 스탯 14개 합. ` +
  `색은 전체 ${D.chars.length}명(미출시 포함) 중 하위 · 상위 10 · 20 · 30%. 원본: VIPERS TNABR 캐릭터 스탯표(${D.source}) — 버그 · 건의는 오픈채팅방 바이퍼스৯ 에게.`
document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { mode = b.dataset.mode; draw() })
// 포지션 · 검색 · 미출시 필터는 전술판 · 티어표와 같은 것(같은 설정을 기억한다). 검색은 엑셀 이름 · 정식 이름 · 영문 이름으로
mountFilters($('#filters'), D.chars.map(c => ({ c, name: c.name, short: who(c).name ?? '', en: who(c).en, pos: c.pos, server: c.kr ? 'kr' : 'cn' })), list => { shown = list; draw() })
