import {invoke} from '@tauri-apps/api/core'
import type {DiagnosticEnvironment} from './diagnosticEnvironment'
import type {DiagnosticRecord} from './diagnostics'
import type {FeedbackImage} from './feedbackImages'

export type FeedbackCategory = 'bug' | 'suggestion' | 'copyright' | 'other'
export type FeedbackAccount = {uid: string; accountSession: string}
export type FeedbackPolicy = {version: string; title: string; sections: [heading: string, body: string][]}
export type FeedbackDiagnostic = {schemaVersion: 1; operation: string; records: DiagnosticRecord[]}
export type FeedbackInput = {
  category: FeedbackCategory
  title: string
  message: string
  contact?: string
  email?: string
  consent: true
  policyVersion: string
  accountSession: string
  anonymous: boolean
  environment?: DiagnosticEnvironment
  diagnostic?: FeedbackDiagnostic
  images: FeedbackImage[]
}

export type TrackedFeedback = {localId: string; id?: string; title: string; description?: string; createdAt: string}
export type FeedbackResolutionAnswer = 'resolved' | 'unresolved'
export type FeedbackResolution = {
  completionRevision: string
  completedAt: string
  answer: FeedbackResolutionAnswer
  answeredAt: string
  reason?: string
}
export type FeedbackFollowUp = {id: string; body?: string; createdAt: string; imageCount: number; hasDiagnostic: boolean}
export type FeedbackFollowUpInput = {requestId: string; message?: string; diagnostic?: FeedbackDiagnostic; images: FeedbackImage[]}
export type FeedbackUpdate = {localId: string; updateRevision: string}
export type FeedbackStatus = {
  id: string
  status: 'new' | 'in_progress' | 'resolved' | 'closed'
  description?: string
  createdAt: string
  statusChangedAt?: string
  completedAt?: string
  replies: {id: string; body: string; createdAt: string}[]
  followUps?: FeedbackFollowUp[]
  canFollowUp?: boolean
  updateRevision?: string
  resolutionCheck?: {completionRevision: string; answer?: FeedbackResolutionAnswer; answeredAt?: string}
  resolutionHistory?: FeedbackResolution[]
}

export const readFeedbackPolicy = () => invoke<FeedbackPolicy>('get_feedback_policy')
export const readFeedbackAccount = () => invoke<FeedbackAccount | null>('feedback_account')
export const sendFeedback = (input: FeedbackInput) => invoke<{id: string}>('submit_app_feedback', {input})
export const previewFeedbackDiagnostic = (accountSession: string, operation: string) => invoke<FeedbackDiagnostic>('preview_feedback_diagnostic', {accountSession, operation})
export const readTrackedFeedback = (accountSession: string) => invoke<TrackedFeedback[]>('list_tracked_feedback', {accountSession})
export const readTrackedFeedbackStatus = (accountSession: string, localId: string) => invoke<FeedbackStatus>('get_tracked_feedback_status', {accountSession, localId})
export const readTrackedFeedbackUpdates = (accountSession: string) => invoke<FeedbackUpdate[]>('get_tracked_feedback_updates', {accountSession})
export const submitTrackedFeedbackFollowUp = (accountSession: string, localId: string, input: FeedbackFollowUpInput) => invoke<FeedbackStatus>('submit_tracked_feedback_follow_up', {accountSession, localId, input})
export const confirmTrackedFeedback = (accountSession: string, localId: string, completionRevision: string, answer: FeedbackResolutionAnswer, reason?: string) => invoke<FeedbackStatus>('confirm_tracked_feedback', {accountSession, localId, completionRevision, answer, reason})
export const openFeedbackLink = (destination: 'author' | 'website' | 'group') => invoke<void>('feedback_open_link', {destination})
