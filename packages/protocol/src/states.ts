export type RunStatus =
  | 'queued' | 'running' | 'waiting_approval' | 'waiting_input' | 'waiting_session'
  | 'waiting_work' | 'waiting_limit' | 'needs_check' | 'succeeded' | 'failed' | 'cancelled'

export type StepStatus =
  | 'pending' | 'running' | 'waiting' | 'needs_check' | 'succeeded' | 'failed' | 'cancelled'

export type WorkStatus = 'draft' | 'active' | 'paused' | 'archived' | 'trashed'

export type MessageState = 'queued' | 'sent' | 'unconfirmed' | 'acked' | 'done' | 'cancelled'

/** checking은 확인 메시지의 ack를 기다리는 것, no_channel은 기한 안에 ack가 없는 것이다. connected만 일을 받는다. */
export type SessionState = 'offline' | 'checking' | 'no_channel' | 'connected'

export type EffectState = 'planned' | 'done' | 'failed' | 'needs_check'

export type ApprovalState = 'pending' | 'approved' | 'changes_requested' | 'rejected' | 'invalidated'
