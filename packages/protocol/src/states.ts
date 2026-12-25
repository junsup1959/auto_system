export type RunStatus =
  | 'queued' | 'running' | 'waiting_approval' | 'waiting_input' | 'waiting_session'
  | 'waiting_work' | 'waiting_limit' | 'needs_check' | 'succeeded' | 'failed' | 'cancelled'

export type StepStatus =
  | 'pending' | 'running' | 'waiting' | 'needs_check' | 'succeeded' | 'failed' | 'cancelled'

export type WorkStatus = 'draft' | 'active' | 'paused' | 'archived' | 'trashed'

export type MessageState = 'queued' | 'sent' | 'unconfirmed' | 'acked' | 'done' | 'cancelled'

export type EffectState = 'planned' | 'done' | 'failed' | 'needs_check'

export type ApprovalState = 'pending' | 'approved' | 'changes_requested' | 'rejected' | 'invalidated'
