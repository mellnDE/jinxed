import { expect, test, type Page } from '@playwright/test';

/**
 * M2.5 End-to-End Playwright checks for the Unified Multi-Agent & Subscription LLM Hub UI:
 * 1. /global/providers — create API provider (write-only secret never echoed in DOM), create
 *    subscription CLI preset (`operator_cli_session` + `operatorTermsAck`), probe catalog, toggle & delete.
 * 2. /projects/:id/settings — enable `allowOperatorAttested`, grant provider to project, issue
 *    subscription CLI (`claude-code` / `operator_cli_session`) worker enrollment token.
 * 3. /projects/:id/agents — verify all 14 harnesses are selectable (no G06 BLOCKED disabled labels)
 *    and register a subscription CLI agent definition (`operator_attested`).
 * 4. /projects/:id/overview — submit tasks selecting `peer_review` and `council` verification profiles.
 */

async function expectOkNotice(page: Page, okCode: string) {
  await expect(page).toHaveURL(new RegExp(`[?&]ok=${okCode.replace('.', '\\.')}`));
}

test.describe('M2.5 Providers, Subscription CLI Parity & Collaboration UI', () => {
  test.beforeEach(({ page }) => {
    page.on('pageerror', (err) => {
      throw new Error(`Uncaught page error: ${err.message}`);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        throw new Error(`Console error: ${msg.text()}`);
      }
    });
  });

  test('manages org providers, project grants, operator_attested policy, subscription CLI tokens/agents, and peer_review/council tasks', async ({
    page,
  }) => {
    // 1. /global/providers: create API provider + subscription CLI provider
    await page.goto('/global/providers');
    await expect(page.getByRole('heading', { name: 'Providers & LLMs' })).toBeVisible();

    const apiForm = page
      .locator('form[aria-label^="Add provider connection"]')
      .first();
    const syntheticKey = ['jinxed', 'dev-only', 'not-a-secret'].join('-');

    await apiForm.getByLabel('Connection name').fill('m25-e2e-openai-api');
    await apiForm.getByLabel('Harness / Provider').selectOption('openai-api');
    await apiForm.getByLabel('Capability status').selectOption('operator_attested');
    await apiForm.getByLabel(/API key/).fill(syntheticKey);
    await apiForm.getByLabel(/Default model/).fill('gpt-4.1');
    await apiForm.getByLabel(/Operator terms acknowledged/).check();
    await apiForm.getByRole('button', { name: 'Create provider' }).click();
    await expectOkNotice(page, 'provider.created');

    const apiRow = page.locator('tr[data-provider-name="m25-e2e-openai-api"]');
    await expect(apiRow).toBeVisible();
    await expect(apiRow).toContainText('stored (write-only)');
    await expect(apiRow).toContainText('operator_attested');
    // Write-only API key must never echo into page HTML
    expect(await page.content()).not.toContain(syntheticKey);

    // Probe models inline
    await apiRow.getByRole('button', { name: 'Probe models' }).click();
    await expect(apiRow.getByRole('status')).toContainText('catalog');

    // Toggle Disable -> Enable using optional version optimistic lock
    await apiRow.getByRole('button', { name: 'Disable' }).click();
    await expectOkNotice(page, 'provider.updated');
    await expect(page.locator('tr[data-provider-name="m25-e2e-openai-api"]')).toContainText(
      'DISABLED',
    );
    await page
      .locator('tr[data-provider-name="m25-e2e-openai-api"]')
      .getByRole('button', { name: 'Enable' })
      .click();
    await expectOkNotice(page, 'provider.updated');

    // Register operator subscription CLI provider (`claude-code` + `operator_cli_session`)
    const subForm = page
      .locator('form[aria-label^="Add provider connection"]')
      .first();
    await subForm.getByLabel('Connection name').fill('m25-e2e-claude-sub');
    await subForm.getByLabel('Harness / Provider').selectOption('claude-code');
    await subForm.getByLabel('Auth mode').selectOption('operator_cli_session');
    await subForm.getByLabel('Execution mode').selectOption('headless_cli');
    await subForm.getByLabel('Capability status').selectOption('operator_attested');
    await subForm.getByLabel(/Default model/).fill('claude-sonnet-4-6');
    await subForm.getByLabel(/Operator terms acknowledged/).check();
    await subForm.getByRole('button', { name: 'Create provider' }).click();
    await expectOkNotice(page, 'provider.created');

    const subRow = page.locator('tr[data-provider-name="m25-e2e-claude-sub"]');
    await expect(subRow).toBeVisible();
    await expect(subRow).toContainText('operator_cli_session');
    await expect(subRow).toContainText('operator_attested');

    // 2. Create project -> /settings: allowOperatorAttested + grant + subscription token
    await page.goto('/projects/new');
    await page.getByLabel('Name').fill('M2.5 E2E Collab Project');
    await page.getByLabel('Goal').fill('Verify M2.5 Web UI end-to-end');
    await page.getByLabel('Workspace').selectOption({ index: 0 });
    await page.getByRole('button', { name: 'Create project' }).click();
    await page.waitForURL(/\/projects\/[0-9a-f-]{36}\/overview/);
    const projectId = /\/projects\/([0-9a-f-]{36})\//.exec(page.url())![1]!;

    await page.goto(`/projects/${projectId}/settings`);
    const policyForm = page.getByTestId('operator-attested-form');
    await policyForm.getByRole('button', { name: 'Enable operator_attested' }).click();
    await expectOkNotice(page, 'project.policy_saved');
    await expect(page.locator('#providers')).toContainText('ALLOWED');

    const grantForm = page.getByTestId('grant-provider-form');
    const grantSelect = grantForm.getByLabel('Provider connection');
    const subOptionValue = await grantSelect
      .locator('option', { hasText: 'm25-e2e-claude-sub' })
      .first()
      .getAttribute('value');
    expect(subOptionValue).toBeTruthy();
    await grantSelect.selectOption(subOptionValue!);
    await grantForm.getByRole('button', { name: 'Grant provider' }).click();
    await expectOkNotice(page, 'grant.created');
    await expect(page.locator('tr[data-granted-provider="m25-e2e-claude-sub"]')).toBeVisible();

    // Issue subscription CLI worker enrollment token
    const tokenForm = page.getByRole('form', { name: 'Issue worker enrollment token' });
    await expect(tokenForm.locator('option[disabled]')).toHaveCount(0);
    await tokenForm.getByLabel('Harness').selectOption('claude-code');
    await tokenForm.getByLabel(/Model family/).fill('anthropic-sub');
    await tokenForm.getByLabel('Auth mode').selectOption('operator_cli_session');
    await tokenForm.getByLabel('Execution mode').selectOption('headless_cli');
    await tokenForm.getByLabel('Capability status').selectOption('operator_attested');
    await tokenForm.getByLabel(/Granted provider connection/).selectOption(subOptionValue!);
    await tokenForm.getByLabel(/Operator terms acknowledged/).check();
    await tokenForm.getByRole('button', { name: 'Issue enrollment token' }).click();
    await expect(page.getByTestId('enrollment-token')).toContainText(/^jxe_/);

    // 3. /projects/:id/agents: register two subscription CLI agent definitions (no disabled G06 options)
    await page.goto(`/projects/${projectId}/agents`);
    const regForm = page.getByRole('form', { name: 'Register an agent definition' });
    await expect(regForm.locator('option[disabled]')).toHaveCount(0);
    await regForm.getByLabel('Ref').fill('m25-e2e-claude-sub-agent');
    await regForm.getByLabel('Harness').selectOption('claude-code');
    await regForm.getByLabel('Model family').fill('anthropic-sub');
    await regForm.getByLabel('Auth mode').selectOption('operator_cli_session');
    await regForm.getByLabel('Execution mode').selectOption('headless_cli');
    await regForm.getByLabel('Capability status').selectOption('operator_attested');
    await regForm.getByLabel(/Provider connection/).selectOption(subOptionValue!);
    await regForm.getByLabel(/Default model/).fill('claude-sonnet-4-6');
    await regForm.getByLabel(/Operator terms acknowledged/).check();
    await regForm.getByRole('button', { name: 'Register definition' }).click();
    await expectOkNotice(page, 'agent.registered');
    await expect(page.locator('#definitions')).toContainText('m25-e2e-claude-sub-agent');

    await page.goto(`/projects/${projectId}/agents`);
    const regForm2 = page.getByRole('form', { name: 'Register an agent definition' });
    await regForm2.getByLabel('Ref').fill('m25-e2e-codex-sub-agent');
    await regForm2.getByLabel('Harness').selectOption('codex');
    await regForm2.getByLabel('Model family').fill('openai-sub');
    await regForm2.getByLabel('Auth mode').selectOption('operator_cli_session');
    await regForm2.getByLabel('Execution mode').selectOption('headless_cli');
    await regForm2.getByLabel('Capability status').selectOption('operator_attested');
    await regForm2.getByLabel(/Default model/).fill('codex-mini');
    await regForm2.getByLabel(/Operator terms acknowledged/).check();
    await regForm2.getByRole('button', { name: 'Register definition' }).click();
    await expectOkNotice(page, 'agent.registered');
    await expect(page.locator('#definitions')).toContainText('m25-e2e-codex-sub-agent');

    // 4. Configure budget & dual-subscription orchestration profile, activate project, verify peer_review & council tasks
    await page.goto(`/projects/${projectId}/settings`);
    const budgetForm = page.getByTestId('budget-form');
    await budgetForm.getByLabel('Token limit').fill('500000');
    await budgetForm.getByLabel(/Cost limit/).fill('0');
    await budgetForm.getByRole('button', { name: 'Save budget' }).click();
    await expectOkNotice(page, 'budget.saved');

    for (const [role, mode, ref] of [
      ['primary_orchestrator', 'SHARED_TEMPLATE', 'm25-e2e-claude-sub-agent'],
      ['co_orchestrator', 'SHARED_TEMPLATE', 'm25-e2e-codex-sub-agent'],
      ['executor', 'DYNAMIC', ''],
    ] as const) {
      await page.goto(`/projects/${projectId}/agents`);
      const assignForm = page.getByRole('form', { name: 'Assign a role' });
      await assignForm.getByLabel('Role').selectOption(role);
      await assignForm.getByLabel('Mode').selectOption(mode);
      await assignForm.getByLabel('Agent definition').selectOption(ref);
      await assignForm.getByRole('button', { name: 'Assign role' }).click();
      await expectOkNotice(page, 'assignment.created');
    }

    await page.goto(`/projects/${projectId}/orchestration`);
    const profileForm = page.getByRole('form', { name: 'Edit orchestration profile' });
    await profileForm.getByLabel(/Primary orchestrator/).selectOption('claude-code|anthropic-sub');
    await profileForm.getByLabel(/Co-Orchestrator/).selectOption('codex|openai-sub');
    await profileForm.getByRole('button', { name: 'Save new revision' }).click();
    await expectOkNotice(page, 'profile.saved');
    await page.getByRole('button', { name: 'Activate' }).click();
    await expectOkNotice(page, 'project.activated');

    // Submit a peer_review task and a council task
    for (const [title, profile] of [
      ['M2.5 Peer Review UI Task', 'peer_review'],
      ['M2.5 Council UI Task', 'council'],
    ] as const) {
      await page.goto(`/projects/${projectId}/overview`);
      await page.getByLabel('Title').fill(title);
      await page.getByLabel('Goal').fill(`Verify ${profile} task creation`);
      await page.getByLabel(/Acceptance criteria/).fill('Criterion A\nCriterion B');
      await page.getByLabel('Verification profile').selectOption(profile);
      await expect(page.getByTestId('policy-preview')).toBeVisible();
      await page.getByRole('button', { name: 'Submit task' }).click();
      await expectOkNotice(page, 'task.created');
    }

    // Cleanup test org providers created earlier so repeat runs start clean
    await page.goto('/global/providers');
    for (const name of ['m25-e2e-openai-api', 'm25-e2e-claude-sub']) {
      const row = page.locator(`tr[data-provider-name="${name}"]`);
      if ((await row.count()) > 0) {
        await row.getByRole('button', { name: 'Delete' }).click();
        await expectOkNotice(page, 'provider.deleted');
      }
    }
  });
});
