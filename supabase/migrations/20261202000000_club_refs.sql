-- 향우회 글의 참조. 다른 게시판 글 { kind: builds | tactics | videos | tiers | combos, id } 와
-- 글 안에서 만든 잠재력 { kind: 'build', slots } · 전술 { kind: 'tactic', board, preset } 의 목록(5개까지 — 모양은 함수가 본다).
-- 가리킨 글이 지워져도 남는다 — 화면이 「지워진 글」로 보여 준다.

begin;

alter table public.club_posts add column refs jsonb not null default '[]';

notify pgrst, 'reload schema';

commit;
