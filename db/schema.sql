-- 2-morrow 데이터 설계 (Supabase / PostgreSQL)
-- 원칙: 앱 기능이나 개인 맞춤에 실제로 쓰는 칸만 둔다. 이메일·실명·전화번호·위치는 받지 않는다.

-- 계정
create table if not exists users (
  id            uuid primary key default gen_random_uuid(),
  username      text not null unique check (username ~ '^[a-z0-9_]{3,20}$'),
  password_hash text not null,            -- scrypt 해시 (원문 비밀번호는 저장하지 않음)
  password_salt text not null,
  created_at    timestamptz not null default now()
);

-- 개인 설정 + AI가 기록에서 배운 값
create table if not exists profiles (
  user_id           uuid primary key references users(id) on delete cascade,
  prep_min          int  not null default 30,     -- 준비 시간
  travel_min        int  not null default 30,     -- 첫 일정까지 이동 시간
  breakfast_min     int  not null default 20,     -- 아침식사 시간
  default_breakfast boolean not null default true,
  day_start         time not null default '08:00',-- 할 일을 넣을 수 있는 시간 시작
  day_end           time not null default '23:00',
  free_wake         time not null default '08:30',-- 기상 시간 (첫 일정이 이르면 더 일찍)
  earliest_wake     time not null default '05:30',
  auto_plan         boolean not null default true,
  cleanup_stale     boolean not null default true, -- 오래 밀린 할 일 정리
  stale_days        int not null default 3,
  notify            boolean not null default false,
  wake_notify       boolean not null default true,
  event_remind_min  int,                           -- 일정 기본 알림 (null = 끔)
  task_remind_min   int,
  duration_factor   numeric(3,2) not null default 1.00, -- 학습: 예상 대비 실제 걸린 시간 배율
  timezone          text not null default 'Asia/Seoul',
  focus_peak        text check (focus_peak in ('morning','afternoon','evening','night')), -- 학습: 할 일을 주로 끝내는 시간대
  updated_at        timestamptz not null default now()
);

-- 일정 (고정 / 급한 일정)
create table if not exists events (
  id            text primary key,
  user_id       uuid not null references users(id) on delete cascade,
  date          date not null,
  start_time    time not null,
  end_time      time not null check (end_time > start_time),
  title         text not null,
  kind          text not null default 'fixed' check (kind in ('fixed','sudden')),
  memo          text not null default '',
  remind_min    int,           -- null = 기본값 따름, -1 = 알림 끔
  original_time text,          -- 바뀐 일정이면 원래 시간 (예: '10:30–12:00')
  series_id     text,          -- 요일 반복으로 함께 만든 일정 묶음
  created_at    timestamptz not null default now()
);
create index if not exists events_user_date on events (user_id, date);

-- 할 일 (날짜에 묶이지 않음, 언제 할지는 task_blocks)
create table if not exists tasks (
  id          text primary key,
  user_id     uuid not null references users(id) on delete cascade,
  title       text not null,
  est_min     int  not null check (est_min between 5 and 600), -- 예상 시간
  priority    smallint not null default 2 check (priority between 1 and 3),
  due_date    date,
  memo        text not null default '',
  remind_min  int,
  done_at     timestamptz,     -- 완료 시각 (학습: 집중 시간대)
  feel        text check (feel in ('shorter','same','longer')), -- 학습: 예상 대비 체감 시간
  carry_count int not null default 0, -- 학습: 다음 날로 미뤄진 횟수
  archived_at timestamptz,             -- 오래 밀려서 정리된 시각 (자동 배치에서 빠짐)
  created_at  timestamptz not null default now()
);
create index if not exists tasks_user on tasks (user_id, done_at);

-- AI/자동 배치 결과: 할 일을 어느 날 몇 시에 할지
create table if not exists task_blocks (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references users(id) on delete cascade,
  task_id    text not null references tasks(id) on delete cascade,
  date       date not null,
  start_time time not null,
  end_time   time not null check (end_time > start_time),
  placed_by  text not null default 'AI' check (placed_by in ('AI','자동'))
);
create index if not exists task_blocks_user_date on task_blocks (user_id, date);

-- 날짜별 기록: 아침식사 여부, 그날 AI 조언
create table if not exists day_logs (
  user_id   uuid not null references users(id) on delete cascade,
  date      date not null,
  breakfast boolean,
  plan_tip  text,
  primary key (user_id, date)
);

-- 알림 받을 기기 (웹 푸시 구독)
create table if not exists push_devices (
  endpoint   text primary key,
  user_id    uuid not null references users(id) on delete cascade,
  p256dh     text not null,
  auth       text not null,
  created_at timestamptz not null default now()
);

-- 서버만 접근: Supabase 공개 API(anon 키)로는 읽거나 쓸 수 없게 막음
alter table users        enable row level security;
alter table profiles     enable row level security;
alter table events       enable row level security;
alter table tasks        enable row level security;
alter table task_blocks  enable row level security;
alter table day_logs     enable row level security;
alter table push_devices enable row level security;

-- 이후 추가된 칸 (이미 만든 DB용)
alter table events add column if not exists series_id text;
alter table tasks add column if not exists archived_at timestamptz;
alter table profiles add column if not exists cleanup_stale boolean not null default true;
alter table profiles add column if not exists stale_days int not null default 3;
alter table events add column if not exists color text;            -- 사용자가 고른 색 (null = 자동)
alter table events add column if not exists icon text;             -- 사용자가 고른 아이콘 (null = 제목으로 자동)
alter table events add column if not exists priority smallint not null default 2;
alter table tasks add column if not exists color text;
alter table tasks add column if not exists icon text;
alter table tasks add column if not exists memo_only boolean not null default false; -- 시간 안 잡고 메모로만
alter table profiles add column if not exists theme text;          -- basic / pastel / dark (null = 아직 안 고름)
alter table profiles add column if not exists color_by text not null default 'type'; -- 자동 색 기준: type(종류) / priority(중요도)
alter table profiles add column if not exists carry_high text not null default 'now';  -- 못 끝낸 할 일 처리(중요도 높음)
alter table profiles add column if not exists carry_mid text not null default 'last';
alter table profiles add column if not exists carry_low text not null default 'next';
alter table profiles add column if not exists due_notify boolean not null default true; -- 마감까지 못 끝낸 할 일 알림
alter table profiles add column if not exists connect_key_hash text; -- 시리·단축어 연결 키(해시만 저장)
alter table profiles add column if not exists connect_key_at timestamptz;

-- 함께 쓰기: 초대 코드로 같은 달력을 쓰는 사람들 (한 사람은 한 달력에만)
create table if not exists share_groups (
  id          uuid primary key default gen_random_uuid(),
  invite_code text not null unique,                  -- 초대 코드 (예: K7QM2P), 새로 만들면 바뀜
  created_by  uuid references users(id) on delete set null,
  created_at  timestamptz not null default now()
);
create table if not exists share_members (
  group_id  uuid not null references share_groups(id) on delete cascade,
  user_id   uuid not null unique references users(id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
-- 함께 쓰는 일정: assignee가 비어 있으면 ‘함께’(모두의 시간표), 있으면 그 사람의 일정
create table if not exists shared_events (
  id         text primary key,
  group_id   uuid not null references share_groups(id) on delete cascade,
  created_by uuid references users(id) on delete set null,
  assignee   uuid references users(id) on delete cascade,
  date       date not null,
  start_time time not null,
  end_time   time not null check (end_time > start_time),
  title      text not null,
  memo       text not null default '',
  priority   smallint not null default 2,
  color      text,
  icon       text,
  updated_at timestamptz not null default now()
);
create index if not exists shared_events_group_date on shared_events (group_id, date);
alter table share_groups  enable row level security;
alter table share_members enable row level security;
alter table shared_events enable row level security;
