import { AgentMessage, AgentMessageDraft } from './agent-message';
import { AuditEvent } from './audit';
import { Classification, RiskClass, VerificationZone } from './common';
import { EventEnvelope } from './events';
import { IndependenceProfile } from './evidence';
import { AgentResult, HarnessCapabilities, Usage } from './harness';
import { ActionRequest, PolicyDecision } from './policy';
import { CreateTaskInput, TaskInputSnapshot } from './task';
import { CoReviewVerdict, PlanProposal } from './orchestration';

/** All frozen v1 contract schemas, exported to packages/contracts/schemas/v1/*.json. */
export const CONTRACT_SCHEMAS_V1 = {
  AgentMessage,
  AgentMessageDraft,
  AgentResult,
  HarnessCapabilities,
  Usage,
  ActionRequest,
  PolicyDecision,
  CreateTaskInput,
  TaskInputSnapshot,
  EventEnvelope,
  AuditEvent,
  IndependenceProfile,
  Classification,
  RiskClass,
  VerificationZone,
  // WP-07 (additive): orchestration output contracts
  PlanProposal,
  CoReviewVerdict,
} as const;
