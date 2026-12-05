-- WP-09 review round 1 (M3a): the blind lock of migration 0021 covered 30 task-scoped tables but not the broker
-- tables. A pending blind reviewer could therefore count (overview "pending approvals") or read action requests,
-- executions, approvals and budget reservations raised by the execution of its subject tree. Add the same
-- RESTRICTIVE SELECT policies: rows tied to a hidden task are invisible to the blind principal; approvals and
-- executions follow the visibility of their action request (so a hidden request hides both). Rows without a task
-- (governance, project-level reservations) are unaffected. agent_instances, budgets and workers are project-level
-- (no task linkage) and carry no subject content; they stay visible by design (ADR-0025).
SET ROLE jinxed_owner;
SET search_path = jinxed;

CREATE POLICY action_requests_blind ON jinxed.action_requests AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (task_id IS NULL OR NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));

CREATE POLICY budget_reservations_blind ON jinxed.budget_reservations AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (task_id IS NULL OR NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));

-- The subquery runs under the caller's RLS on action_requests (including action_requests_blind above), so the row
-- is visible only when its request is visible to the same caller.
CREATE POLICY approvals_blind ON jinxed.approvals AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (EXISTS (SELECT 1 FROM jinxed.action_requests r
                  WHERE r.organization_id = approvals.organization_id AND r.project_id = approvals.project_id
                    AND r.id = approvals.action_request_id));

CREATE POLICY action_executions_blind ON jinxed.action_executions AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (EXISTS (SELECT 1 FROM jinxed.action_requests r
                  WHERE r.organization_id = action_executions.organization_id
                    AND r.project_id = action_executions.project_id
                    AND r.id = action_executions.action_request_id));

RESET ROLE;
