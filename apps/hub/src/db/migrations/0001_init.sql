-- 기본키는 앱이 만든 TEXT id, 시각은 epoch 밀리초, JSON은 TEXT다.
-- 상태 컬럼에 CHECK를 걸지 않는다. 새 버전이 쓴 값을 직전 버전이 읽을 수 있어야 한다.
-- 삭제는 따라 지우지 않는다(ON DELETE CASCADE 없음).

CREATE TABLE projects (
  id            TEXT PRIMARY KEY NOT NULL,
  name          TEXT NOT NULL,
  folders       TEXT,
  origin_url    TEXT,
  base_branch   TEXT,
  merge_policy  TEXT,
  config        TEXT
);

CREATE TABLE works (
  id                TEXT PRIMARY KEY NOT NULL,
  project_id        TEXT NOT NULL,
  type              TEXT NOT NULL,
  lifetime          TEXT NOT NULL,
  name              TEXT NOT NULL,
  status            TEXT NOT NULL,
  trashed_at        INTEGER,
  trashed_from      TEXT,
  purged_at         INTEGER,
  -- 영구 삭제한 파일을 모두 지운 시각. 비어 있으면 남은 파일이 있을 수 있다.
  files_removed_at  INTEGER,
  restart_required  INTEGER NOT NULL DEFAULT 0,
  automation_level  TEXT NOT NULL DEFAULT 'L2',
  priority          INTEGER NOT NULL DEFAULT 0,
  data_policy       TEXT NOT NULL,
  current_version   INTEGER NOT NULL
);

CREATE TABLE work_versions (
  work_id      TEXT NOT NULL REFERENCES works (id),
  version      INTEGER NOT NULL,
  definition   TEXT NOT NULL,
  files_hash   TEXT NOT NULL,
  approved_at  INTEGER,
  PRIMARY KEY (work_id, version)
);

-- 토큰 원문은 저장하지 않는다.
CREATE TABLE work_tokens (
  token_hash  TEXT PRIMARY KEY NOT NULL,
  work_id     TEXT NOT NULL REFERENCES works (id),
  kind        TEXT NOT NULL,
  issued_at   INTEGER NOT NULL,
  revoked_at  INTEGER
);

CREATE TABLE sessions (
  work_id       TEXT PRIMARY KEY NOT NULL REFERENCES works (id),
  session_id    TEXT,
  status        TEXT NOT NULL,
  model         TEXT,
  context_used  INTEGER,
  last_seen_at  INTEGER,
  -- bridge 프로세스. session_id와 함께 어느 세션인지 가린다.
  instance_id   TEXT,
  -- 마지막으로 받아들인 bridge가 있는 창(HUB_WINDOW_ID). 다른 창의 hook은 세션을 바꾸지 못한다.
  window_id     TEXT,
  -- 확인 메시지에 ack가 온 시각
  ready_at      INTEGER,
  -- SessionEnd를 받은 시각. 세션이 다시 시작하거나 살아 있음을 보이면 비운다.
  ended_at      INTEGER
);

CREATE TABLE runs (
  id            TEXT PRIMARY KEY NOT NULL,
  work_id       TEXT NOT NULL REFERENCES works (id),
  version       INTEGER NOT NULL,
  trigger_kind  TEXT NOT NULL,
  request       TEXT,
  status        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  ended_at      INTEGER,
  -- 답을 못 받은 시작 요청을 다시 보내도 실행은 하나다. 영구 삭제해도 남긴다.
  request_id    TEXT UNIQUE,
  -- 1이면 받지 못한 사용량이 있을 수 있다.
  usage_partial INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX runs_by_work ON runs (work_id, created_at);
-- 도구를 쓸 때마다 지금 하는 실행을 찾는다. 조건은 ENDED_SQL과 글자까지 같아야 쓰인다.
CREATE INDEX runs_open ON runs (work_id) WHERE status NOT IN ('succeeded', 'failed', 'cancelled');

-- 다시 실행할 때는 attempt를 올린 새 행을 넣는다.
CREATE TABLE steps (
  id          TEXT PRIMARY KEY NOT NULL,
  run_id      TEXT NOT NULL REFERENCES runs (id),
  step_key    TEXT NOT NULL,
  kind        TEXT NOT NULL,
  status      TEXT NOT NULL,
  attempt     INTEGER NOT NULL DEFAULT 1,
  result      TEXT,
  feedback    TEXT,
  started_at  INTEGER,
  ended_at    INTEGER,
  UNIQUE (run_id, step_key, attempt)
);

CREATE TABLE jobs (
  id          TEXT PRIMARY KEY NOT NULL,
  step_id     TEXT NOT NULL REFERENCES steps (id),
  command     TEXT NOT NULL,
  state       TEXT NOT NULL,
  exit_code   INTEGER,
  log_path    TEXT,
  started_at  INTEGER,
  ended_at    INTEGER
);

CREATE INDEX jobs_by_step ON jobs (step_id);
-- 엔진이 1초마다 끝난 실행에 남은 작업을 찾는다.
CREATE INDEX jobs_by_state ON jobs (state);

CREATE TABLE artifacts (
  id       TEXT PRIMARY KEY NOT NULL,
  run_id   TEXT NOT NULL REFERENCES runs (id),
  step_id  TEXT NOT NULL REFERENCES steps (id),
  kind     TEXT NOT NULL,
  path     TEXT NOT NULL,
  sha256   TEXT NOT NULL,
  version  INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX artifacts_by_step ON artifacts (step_id);

-- 실행과 단계가 없는 승인(정의 변경 등)이 있어 run_id, step_id는 비울 수 있다.
CREATE TABLE approvals (
  id             TEXT PRIMARY KEY NOT NULL,
  work_id        TEXT NOT NULL REFERENCES works (id),
  run_id         TEXT REFERENCES runs (id),
  step_id        TEXT REFERENCES steps (id),
  kind           TEXT NOT NULL,
  request_id     TEXT,
  payload        TEXT,
  artifact_hash  TEXT,
  state          TEXT NOT NULL,
  reason         TEXT,
  decided_by     TEXT,
  decided_via    TEXT,
  decided_at     INTEGER,
  -- 도구 승인의 판정을 세션에 보낸 시각. 판정했는데 비어 있으면 아직 전하지 못했다.
  sent_at        INTEGER,
  created_at     INTEGER NOT NULL
);

CREATE INDEX approvals_by_step ON approvals (step_id);
CREATE INDEX approvals_by_request ON approvals (work_id, kind, request_id);
CREATE INDEX approvals_pending ON approvals (work_id, kind) WHERE state = 'pending';

-- 감사 기록이라 업무나 실행을 지워도 남는다. 그래서 외래 키를 두지 않는다.
CREATE TABLE effects (
  key           TEXT NOT NULL UNIQUE,
  run_id        TEXT NOT NULL,
  action        TEXT NOT NULL,
  target        TEXT NOT NULL,
  state         TEXT NOT NULL,
  result        TEXT,
  planned_path  TEXT,
  updated_at    INTEGER
);

CREATE TABLE messages (
  id           TEXT PRIMARY KEY NOT NULL,
  work_id      TEXT NOT NULL REFERENCES works (id),
  run_id       TEXT REFERENCES runs (id),
  step_id      TEXT REFERENCES steps (id),
  kind         TEXT NOT NULL,
  direction    TEXT NOT NULL,
  body         TEXT NOT NULL,
  state        TEXT NOT NULL,
  sent_at      INTEGER,
  -- 보낼 때 열려 있던 세션(instance_id:session_id). ack도 이 세션의 것으로 본다.
  session_key  TEXT,
  nudged_at    INTEGER,
  -- 답을 못 받은 요청을 다시 보내도 메시지는 하나다.
  request_id   TEXT UNIQUE,
  -- 세션의 답(reply)이 답한 메시지
  reply_to     TEXT REFERENCES messages (id),
  -- 보내기 전에 실행이 성공으로 끝난 메모를 request로 넘겨받은 실행
  next_run_id  TEXT REFERENCES runs (id),
  created_at   INTEGER NOT NULL
);

CREATE INDEX messages_by_run ON messages (run_id);
CREATE INDEX messages_by_step ON messages (step_id);
-- 엔진이 1초마다 보낼 메시지와 ack를 기다리는 메시지를 찾는다.
CREATE INDEX messages_by_state ON messages (state);
CREATE INDEX messages_by_reply ON messages (reply_to) WHERE reply_to IS NOT NULL;

-- 사용자가 터미널에서 직접 시킨 일은 실행이 없다.
CREATE TABLE subagent_runs (
  id          TEXT PRIMARY KEY NOT NULL,
  work_id     TEXT NOT NULL REFERENCES works (id),
  run_id      TEXT REFERENCES runs (id),
  agent_id    TEXT NOT NULL,
  agent_type  TEXT NOT NULL,
  status      TEXT NOT NULL,
  started_at  INTEGER,
  ended_at    INTEGER
);

CREATE INDEX subagent_runs_by_agent ON subagent_runs (work_id, agent_id);
CREATE INDEX subagent_runs_by_start ON subagent_runs (started_at);

-- 사용자가 터미널에서 직접 시킨 일은 실행과 단계가 없다.
CREATE TABLE tool_calls (
  id          TEXT PRIMARY KEY NOT NULL,
  work_id     TEXT NOT NULL REFERENCES works (id),
  run_id      TEXT REFERENCES runs (id),
  step_id     TEXT REFERENCES steps (id),
  agent_id    TEXT,
  -- Claude가 붙인 호출의 id
  tool_use_id TEXT,
  name        TEXT NOT NULL,
  -- 비밀값을 가리고 64KB까지만 넣는다.
  input       TEXT,
  output      TEXT,
  status      TEXT NOT NULL,
  started_at  INTEGER,
  ended_at    INTEGER,
  UNIQUE (work_id, tool_use_id)
);

CREATE INDEX tool_calls_running ON tool_calls (work_id) WHERE status = 'running';
-- 30일이 지난 것을 지운다.
CREATE INDEX tool_calls_by_start ON tool_calls (started_at);

-- 토큰 수. 업무를 영구 삭제해도 남긴다.
CREATE TABLE usage (
  id              TEXT PRIMARY KEY NOT NULL,
  work_id         TEXT NOT NULL REFERENCES works (id),
  run_id          TEXT REFERENCES runs (id),
  step_id         TEXT REFERENCES steps (id),
  -- Claude Code가 보낸 query_source 그대로다. 나누는 것은 읽을 때 한다.
  source          TEXT NOT NULL,
  agent_name      TEXT,
  model           TEXT,
  input           INTEGER NOT NULL,
  output          INTEGER NOT NULL,
  cache_read      INTEGER NOT NULL,
  cache_creation  INTEGER NOT NULL,
  request_id      TEXT UNIQUE,
  at              INTEGER NOT NULL
);

CREATE INDEX usage_by_run ON usage (run_id);

-- 창(HUB_WINDOW_ID)마다 마지막으로 받은 텔레메트리 이벤트의 번호. 창 하나가 Claude 프로세스 하나다. 건너뛰면 빠진 것이 있다.
CREATE TABLE usage_windows (
  work_id    TEXT NOT NULL REFERENCES works (id),
  window_id  TEXT NOT NULL,
  -- 이 업무를 맡은 적이 있는 창이면 1. 거절한 창의 사용량은 실행에 붙이지 않는다.
  accepted   INTEGER NOT NULL,
  last_seq   INTEGER NOT NULL,
  last_at    INTEGER NOT NULL,
  PRIMARY KEY (work_id, window_id)
);

CREATE TABLE leases (
  name        TEXT PRIMARY KEY NOT NULL,
  holder      TEXT NOT NULL,
  epoch       INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE TABLE events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  type        TEXT NOT NULL,
  work_id     TEXT,
  run_id      TEXT,
  payload     TEXT,
  created_at  INTEGER NOT NULL
);

CREATE INDEX events_by_run ON events (run_id, seq);
CREATE INDEX events_by_work ON events (work_id, type);

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, '이벤트는 고칠 수 없습니다');
END;

CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, '이벤트는 지울 수 없습니다');
END;

-- INSERT OR REPLACE는 삭제 트리거를 부르지 않고 기존 행을 바꾼다.
CREATE TRIGGER events_no_replace BEFORE INSERT ON events
WHEN EXISTS (SELECT 1 FROM events WHERE seq = NEW.seq)
BEGIN
  SELECT RAISE(ABORT, '이벤트는 고칠 수 없습니다');
END;

CREATE TABLE users (
  id             TEXT PRIMARY KEY NOT NULL,
  name           TEXT NOT NULL UNIQUE,
  password_hash  TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  totp_secret    TEXT NOT NULL,
  -- 마지막으로 받은 코드의 시간 칸. 한 번 쓴 코드는 다시 받지 않는다.
  totp_last_step INTEGER NOT NULL DEFAULT 0
);

-- 세션 비밀값 원문은 저장하지 않는다.
CREATE TABLE auth_sessions (
  id           TEXT PRIMARY KEY NOT NULL,
  user_id      TEXT NOT NULL REFERENCES users (id),
  secret_hash  TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  revoked_at   INTEGER
);
