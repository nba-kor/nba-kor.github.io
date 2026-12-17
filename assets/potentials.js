// 잠재력추천 — 빌드 목록(최신순(기본) · 추천순 · 포지션 · 캐릭터 필터) · 글(30칸 판 · 추천 · 댓글) · 쓰기 · 고치기. 게시판 공용 부분은 board.js
import { mountTop, loadKakao, faceOf, kakaoList, shareFace } from './app.js?v=7ca74055'
import { api } from './auth.js?v=653410db'
import { $, h, P, loadData, startAuth, loggedIn, charGrid, listView, card, itemView, showItem } from './board.js?v=1370d378'
import { cat, pot, loadPotentials, plus, statLine, ordered, totals, totalsView, newSlots, boardView, summaryView, usedView, slotEditor } from './potboard.js?v=6b74acf3'

// ---------------------------------------------------------------- 목록

const showList = () => {
  $('#list-view').hidden = false
  $('#new').onclick = async () => { if (await loggedIn()) openForm() }
  listView({
    sort: 'new',
    load: async qs => (await api(`/builds?${qs}`)).builds,
    card: b => card(`?b=${b.id}`, b, b.slots && summaryView(b.slots)),
    empty: who => `아직 ${who}빌드가 없어요. 첫 빌드를 올려 보세요!`,
  })
}

// ---------------------------------------------------------------- 카카오톡 공유

const buildUrl = b => `${location.origin}/potentials/?b=${b.id}`
/** 리스트 카드: 추천 캐릭터 + 능력치 합계 상위 3 → 빨강 · 초록 · 파랑 대표 잠재력 → 빌드 설명(있을 때만).
 *  설명이 있으면 5줄, 없으면 4줄. 쓴 색이 적어 줄이 모자라면 kakaoList 가 한 단계 작은 카드로 내린다 */
function kakaoPayload(b) {
  const url = buildUrl(b), img = id => `${location.origin}/assets/potentials/share/${id}.jpg`
  const count = new Map()
  for (const id of ordered(b.slots)) if (pot.has(id)) count.set(id, (count.get(id) || 0) + 1)
  const row = id => { const p = pot.get(id); return { title: `${p.name} ×${count.get(id)}`, desc: statLine(p), img: img(id) } }
  const body = b.body?.replace(/\s+/g, ' ').trim()   // 설명은 한 줄로 잘린다
  // 색마다 가장 많이 쓴 것(같으면 앞 칸 — Map 은 넣은 순서, 정렬은 안정적) → 나머지는 많이 쓴 순
  const byCount = [...count].sort((x, y) => y[1] - x[1]).map(([id]) => id)
  const tops = cat.colors.map(c => byCount.find(id => pot.get(id).color === c.id)).filter(Boolean)
  const top = totals(b.slots).slice(0, 3).map(([k, v]) => `${k} ${plus(v)}`).join(' · ')
  const rows = [
    { title: `추천: ${b.chars.map(id => P(id).name).join(' · ')}`, desc: top, img: shareFace(b.chars[0]) },
    ...tops.map(row),
    body && { title: '빌드 설명', desc: body, img: shareFace('logo') },
  ].filter(Boolean)
  return kakaoList({
    // 버튼은 둘이 나란히라 5자 이내(넘으면 두 줄로 접힌다)
    header: `💡 ${b.title} · 잠재력추천`, url, rows,
    buttons: [{ title: '빌드 보기', url }, { title: '빌드 목록', url: `${location.origin}/potentials/` }],
  })
}

// ---------------------------------------------------------------- 글

let view = 'list', buildId

const showBuild = () => showItem(`/builds/${buildId}`, ({ build: b, liked, comments }) => {
  document.title = `${b.title} · 잠재력추천 · TNAB Vipers`
  return itemView({
    path: `/builds/${b.id}`, item: b, liked, comments, listUrl: '/potentials/', reload: showBuild, onEdit: () => openForm(b),
    share: { payload: () => kakaoPayload(b), title: `${b.title} · 잠재력추천`, url: buildUrl(b) },
    body: [
      h('section', { className: 'card' },
        h('h3', {}, '추천 캐릭터'),
        h('div', { className: 'pt-charnames' }, b.chars.map(id => h('span', {}, h('img', { src: faceOf(P(id)), alt: '' }), P(id).name))),
        b.body && h('p', { className: 'pt-body' }, b.body)),
      h('section', { className: 'card' }, h('h3', {}, '잠재력 ', h('small', { className: 'rc-muted' }, `전부 ${cat.statsLevel}레벨(MAX) 기준`)),
        h('div', { className: 'pt-build' }, boardView(b.slots), h('div', {}, totalsView(b.slots), usedView(b.slots)))),
    ],
  })
})

// ---------------------------------------------------------------- 쓰기 · 고치기

let editing = null   // 고치는 글(없으면 새 글)

function openForm(b = null) {
  editing = b
  const form = $('#build-form'), chars = new Set(b?.chars || [])
  $('#form-title').textContent = b ? '빌드 수정' : '빌드 작성'
  form.elements.title.value = b?.title || ''
  form.elements.body.value = b?.body || ''
  $('.rc-form-err', form).hidden = true
  const grid = charGrid({
    isOn: id => chars.has(id),
    pick: id => { if (chars.has(id)) chars.delete(id); else if (chars.size < 5) chars.add(id) },
  })
  $('#form-chars').replaceChildren(grid)
  form.chars = chars
  form.slots = newSlots(b?.slots)
  $('#form-slots').replaceChildren(slotEditor(form.slots))
  $('#list-view').hidden = true
  $('#item-view').hidden = true
  $('#form-view').hidden = false
  scrollTo(0, 0)
}

function closeForm() {
  $('#form-view').hidden = true
  $(view === 'build' ? '#item-view' : '#list-view').hidden = false
}

function readForm(form) {
  return { title: form.elements.title.value, chars: [...form.chars], body: form.elements.body.value, slots: form.slots }
}

function bindForm() {
  const form = $('#build-form')
  $('#form-cancel').onclick = closeForm
  form.onsubmit = async e => {
    e.preventDefault()
    const btn = $('[type=submit]', form), err = $('.rc-form-err', form), v = readForm(form)
    const bad = !v.title.trim() ? '제목을 입력해 주세요' : !v.chars.length ? '추천 캐릭터를 1명 이상 골라 주세요'
      : !Object.values(v.slots).flat().some(Boolean) ? '잠재력을 한 칸 이상 넣어 주세요' : ''
    err.textContent = bad
    err.hidden = !bad
    if (bad || btn.disabled) return
    btn.disabled = true
    try {
      const { build } = await api(editing ? `/builds/${editing.id}` : '/builds', { method: editing ? 'PUT' : 'POST', withToken: true, body: v })
      location.href = `/potentials/?b=${build.id}`
    } catch (e) { err.textContent = e.message; err.hidden = false }
    finally { btn.disabled = false }
  }
}

// ---------------------------------------------------------------- 초기화

const boot = async () => {
  await Promise.all([loadData(), loadPotentials()])
  mountTop('/potentials/')
  loadKakao()
  bindForm()
  const id = new URLSearchParams(location.search).get('b')
  if (/^\d+$/.test(id || '')) { view = 'build'; buildId = id }
  startAuth('빌드를 쓰거나 추천 · 댓글을 달려면 로그인이 필요해요.', () => view === 'build' && showBuild())
  if (view === 'list') showList()
}

boot()
