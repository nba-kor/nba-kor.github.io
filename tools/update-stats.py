#!/usr/bin/env python3
"""바이퍼스 스탯표 엑셀(TNABR_덩크시티_스탯표_*.xlsx)을 data/stats.json 으로 옮긴다. 화면은 /stats/ (assets/stats.js).

    uv run --no-project --with openpyxl python tools/update-stats.py "<스탯표.xlsx>"

읽는 시트: 기본스탯(50레벨 · 명함 · 잠재 없음 — 안내 시트대로), 파트너,돌파,의상, 잠재, 안내(기준일).
최종스탯 시트는 읽어서 검산에만 쓴다 — 지금 엑셀에 골라 둔 돌파 · 파트너 · 의상 · 잠재를 assets/stats.js 와 같은 식
(기본 + 뚫은 돌파 + 파트너 5 + 의상 + 잠재 이름 괄호 속 수치 × 10)으로 다시 계산해 엑셀 값과 다른 캐릭터를 알린다.
엑셀 계산식은 기본스탯을 6돌로 보고 덜 뚫은 만큼 빼서, 늘 돌파 전부만큼 낮다 — 그만큼 더해 맞춰 본다.
몇 명이면 엑셀 수식 쪽 실수(S2.5 엑셀은 골밑 지배 · 플로어 제너럴 · 은밀한 지원의 수식이 이름과 다르다 — data/potentials.json 은
이름과 같다), 거의 다면 시트 모양이 바뀐 것이다.
Top5 시트는 안 읽는다 — 화면에서 열 머리를 눌러 정렬하면 같은 걸 본다.
"""
import json, re, sys
from pathlib import Path
import openpyxl

ROOT = Path(__file__).resolve().parent.parent
POS = ['', 'PG', 'SG', 'SF', 'PF', 'C']
GROUP = {'A': '공격력', 'B': '수비력', 'C': '운동능력'}   # 기본스탯 1행의 표시 → 2행의 합계 열 이름
WEAR = ['상의', '하의', '헤드', '페이스', '핸드', '백', '신발']
POT = {'red': '빨강잠재', 'green': '초록잠재', 'blue': '파랑잠재'}   # 엑셀의 이름 정의(드롭다운 목록)
# 엑셀 이름 → data/players.json · upcoming.json 의 id (짧은 이름 · 이름 · 별명으로 못 찾는 것만). 얼굴 그림에만 쓴다
ALIAS = {
    '시카고 로즈': 'derrick-rose', '할리데이': 'jrue-holiday', '티맥': 'tracy-mcgrady', '알렌': 'ray-allen',
    '앤트맨': 'anthony-edwards', '아테스트': 'metta-world-peace', '자잭주': 'jaren-jackson-jr', '브룩로페즈': 'brook-lopez',
    '테이텀(포워드)': 'jayson-tatum', '테이텀(가드)': 'jayson-tatum', '클블릅': 'james', '인디폴조지': 'blqz',
}
ALIAS_SHORT = {'윌리엄슨': '자이언', '앰비드': '엠비드'}


def headers(ws, row=2):
    """열 이름 → 열 번호(처음 나온 것)."""
    out = {}
    for c in ws[row]:
        if isinstance(c.value, str): out.setdefault(c.value.strip(), c.column)
    return out


def rows(ws, col):
    """캐릭터 열이 빌 때까지 3행부터."""
    r = 3
    while ws.cell(r, col).value: yield r; r += 1


def main(path):
    wb = openpyxl.load_workbook(path, data_only=True)
    base, pt, fin = wb['기본스탯'], wb['파트너,돌파,의상'], wb['최종스탯']
    hb = headers(base)
    stats = [base.cell(2, c).value for c in range(hb['덩크'], hb['파워'] + 1)]
    def stat(s):
        s = s.strip()
        s = {'안정': '안정성'}.get(s, s)
        assert s in stats, f'모르는 스탯 이름: {s}'
        return s
    def bonus(text, scale=1):   # '레이업+2' · '자동 포격기(3점+1.6 드리블+0.6)' → [['레이업', 2]] · [['3점', 16], ['드리블', 6]]
        num = lambda v: int(x) if (x := round(float(v) * scale, 2)) == int(x) else x
        return [[stat(k), num(v)] for k, v in re.findall(r'([^\s(+]+)\s*\+\s*([\d.]+)', text)]

    groups = {}
    for name in GROUP.values():
        mark = base.cell(1, hb[name]).value
        groups[name] = [s for i, s in enumerate(stats) if base.cell(1, hb['덩크'] + i).value == mark]
    assert sorted(sum(groups.values(), [])) == sorted(stats), groups

    players = []
    for f in ('players.json', 'upcoming.json'): players += json.loads((ROOT / 'data' / f).read_text())['players']
    ids = {}
    for p in players:
        for k in ('short', 'name', 'nickname'):
            if p.get(k): ids.setdefault(p[k], p['id'])

    hp = headers(pt)
    extra = {pt.cell(r, hp['캐릭터']).value: r for r in rows(pt, hp['캐릭터'])}
    chars, missing = [], []
    for r in rows(base, hb['캐릭터']):
        name = base.cell(r, hb['캐릭터']).value.strip()
        e = extra[name]
        pid = ALIAS.get(name) or ids.get(ALIAS_SHORT.get(name, name))
        if not pid: missing.append(name)
        chars.append({
            'name': name, 'id': pid, 'pos': POS.index(base.cell(r, hb['포지션']).value),
            'kr': base.cell(r, hb['출시']).value == 'O',
            'base': [base.cell(r, hb['덩크'] + i).value for i in range(len(stats))],
            'partners': [stat(v) for k in ('파트너1', '파트너2', '파트너3') if (v := pt.cell(e, hp[k]).value)],
            'breaks': [bonus(pt.cell(e, hp[f'{n}돌']).value)[0] for n in range(1, 7)],
        })
    wear = [[w, [bonus(pt.cell(r, hp[w]).value)[0] for r in range(3, 7)]] for w in WEAR]

    # 잠재력 = [이름, 10칸 보너스, 아이콘 id] — 아이콘은 data/potentials.json(잠재력추천) 에서 이름(띄어쓰기 무시) · 색으로 찾는다
    site = {re.sub(r'\s', '', p['name']): p for p in json.loads((ROOT / 'data' / 'potentials.json').read_text())['potentials']}
    pots = {}
    for color, dn in POT.items():
        sheet, ref = next(wb.defined_names[dn].destinations)
        pots[color] = []
        for (c,) in wb[sheet][ref.replace('$', '')]:
            name = re.sub(r'\s*\(.*', '', c.value)
            p = site.get(re.sub(r'\s', '', name))
            if not p or p['color'] != color: print(f'잠재력 아이콘을 못 찾음 — {name}({color}): data/potentials.json 의 이름 · 색을 확인')
            pots[color].append([name, bonus(c.value, 10), p['id'] if p and p['color'] == color else None])

    check(fin, stats, chars, wear, pots, bonus)
    day = next(m for row in wb['안내'].iter_rows(values_only=True) for v in row if isinstance(v, str) and (m := re.search(r'(\d{4})/(\d\d)/(\d\d)', v)))
    out = {
        'updatedAt': '-'.join(day.groups()),
        'source': Path(path).name,
        'note': '자동 생성 파일 — 직접 고치지 말고 tools/update-stats.py 를 다시 돌리세요.',
        'stats': stats, 'groups': groups, 'wear': wear, 'pots': pots, 'chars': chars,
    }
    (ROOT / 'data' / 'stats.json').write_text(json.dumps(out, ensure_ascii=False, separators=(',', ':')) + '\n')
    print(f'data/stats.json — 캐릭터 {len(chars)}명, {out["updatedAt"]} 기준')
    if missing: print('얼굴을 못 찾은 캐릭터(ALIAS 에 더하면 된다):', ', '.join(missing))


def check(ws, stats, chars, wear, pots, bonus):
    """엑셀 최종스탯 시트의 지금 고른 값으로 assets/stats.js 의 final() 과 같은 계산을 해 엑셀 값과 맞춰 본다."""
    h = headers(ws)
    for r, c in zip(rows(ws, h['캐릭터']), chars):
        assert ws.cell(r, h['캐릭터']).value.strip() == c['name'], (r, c['name'])
        v = dict(zip(stats, c['base']))
        lv = ws.cell(r, h['돌파']).value
        lv = 0 if lv == '명함' else int(lv[0])
        for s, n in c['breaks'][:lv]: v[s] += n
        if (p := ws.cell(r, h['파트너']).value): v[p] += 5
        for w, opts in wear:
            if (got := ws.cell(r, h[w]).value):
                b = bonus(got)[0]
                assert b in opts, (c['name'], w, got)
                v[b[0]] += b[1]
        for color, key in POT.items():
            if (got := ws.cell(r, h[key]).value):
                for s, n in next(b for nm, b, _ in pots[color] if got.startswith(nm)): v[s] += n
        want = [ws.cell(r, h['덩크'] + i).value for i in range(len(stats))]
        for s, n in c['breaks']: want[stats.index(s)] += n   # 엑셀은 기본을 6돌로 본다(위 설명)
        diff = [f'{s} {v[s]:g}≠{x:g}' for s, x in zip(stats, want) if round(v[s], 2) != round(x, 2)]
        if diff: print(f'엑셀 최종스탯과 다름 — {c["name"]}: {", ".join(diff)} (이 계산 ≠ 엑셀)')


if __name__ == '__main__':
    main(sys.argv[1])
