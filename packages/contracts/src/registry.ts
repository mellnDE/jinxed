import { AgentMessage, AgentMessageDraft } from './agent-message';
import { AuditEvent } from './audit';
import { Classification, RiskClass, VerificationZone } from './common';
import { EventEnvelope } from './events';
import { IndependenceProfile } from './evidence';
import { AgentResult, HarnessCapabilities, Usage } from './harness';
import { ProviderConnectionSummary, ReworkFeedback } from './providers';
import { ActionRequest, PolicyDecision } from './policy';
import { CreateTaskInput, TaskInputSnapshot } from './task';
import { CoReviewVerdict, PlanProposal } from './orchestration';
import {
  AdversarialReviewReport,
  ArbitrationOutcomeSchema,
  ArbitrationVerdict,
  BlindReviewReport,
  Claim,
  Evidence,
  RunnerCheckReport,
} from './verification';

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
  // WP-08 (additive): verification, evidence and arbitration contracts
  BlindReviewReport,
  AdversarialReviewReport,
  ArbitrationVerdict,
  ArbitrationOutcome: ArbitrationOutcomeSchema,
  RunnerCheckReport,
  Claim,
  Evidence,
  // M2.5 (additive): provider connections & rework feedback contracts
  ReworkFeedback,
  ProviderConnectionSummary,
} as const;
