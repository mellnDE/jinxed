import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  request as apiRequest,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';

/**
 * G09 gate (spec §16, WP-09): the real web app against the real API + Postgres + workers. Every assertion reads what
 * the UI rendered from live API data; cross-checks go to the API and to the database (control endpoint of the stack).
 */
const WEB = 'http://127.0.0.1:4611';
const API = 'http://127.0.0.1:4610';
const CONTROL = 'http://127.0.0.1:4612';
const EVIDENCE = resolve(process.cwd(), 'docs/evidence/wp09');
const VERA_ID = '00000000-0000-4000-8000-0000000000c1';
const ARNO_ID = '00000000-0000-4000-8000-0000000000a2';
const TARGET = 'fake:sink/e2e';

type User = 'alice' | 'arno' | 'vera' | 'bob' | 'nina';

async function contextAs(
  browser: Browser,
  user: User,
  opts: { mobile?: boolean } = {},
): Promise<BrowserContext> {
  const ctx = await browser.newContext({
    baseURL: WEB,
    deviceScaleFactor: 2,
    ...(opts.mobile
      ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
      : { viewport: { width: 1440, height: 1000 } }),
  });
  await ctx.addCookies([{ name: 'jinxed_dev_user', value: user, url: WEB }]);
  // Any uncaught page error or console error fails the gate (checked in afterEach).
  ctx.on('weberror', (e) => pageErrors.push(`${user}: ${e.error().message}`));
  ctx.on('console', (m) => {
    // A document 404 is the expected answer to an unauthorized deep link (asserted explicitly in that test).
    const expected404 = /status of 404/.test(m.text()) && /\/projects\//.test(m.location().url);
    if (m.type() === 'error' && !expected404)
      pageErrors.push(`${user} console: ${m.text()} @ ${m.location().url}`);
  });
  return ctx;
}
const pageErrors: string[] = [];

async function api(user: User) {
  return apiRequest.newContext({
    baseURL: API,
    extraHTTPHeaders: { 'x-jinxed-dev-user': user },
  });
}

async function apiJson<T>(user: User, path: string): Promise<{ status: number; body: T }> {
  const c = await api(user);
  try {
    const r = await c.get(path);
    return { status: r.status(), body: (await r.json().catch(() => null)) as T };
  } finally {
    await c.dispose();
  }
}

async function poll<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 180_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('poll timed out');
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function expectOk(page: Page, ok: string) {
  // Scoped to the page content (the dev overlay lives in a shadow root that CSS selectors pierce).
  await expect(page.locator(`#main [data-ok="${ok}"], #main [data-error]`).first()).toBeVisible();
  await expect(page.locator('#main [data-error]')).toHaveCount(0);
  await expect(page.locator(`#main [data-ok="${ok}"]`)).toBeVisible();
}

/** axe-core WCAG 2.x A/AA scan; serious and critical violations fail the gate. */
async function expectAccessible(page: Page, label: string) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const blocking = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    blocking.map(
      (v) =>
        `${label}: ${v.id} (${v.impact}) ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`,
    ),
  ).toEqual([]);
}

/**
 * Evidence screenshots (deviceScaleFactor 2) are written only on request (JINXED_E2E_SCREENSHOTS=1), so a ci:check
 * run never rewrites committed evidence and leaves the working tree clean.
 */
async function shot(page: Page, name: string) {
  if (process.env.JINXED_E2E_SCREENSHOTS !== '1') return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.screenshot({
    path: resolve(EVIDENCE, `${name}.png`),
    fullPage: true,
    caret: 'initial',
  });
}

/** Creates, configures and activates a project entirely through the UI. Returns its id. */
async function createProjectViaUi(
  page: Page,
  name: string,
  registerDefinitions: boolean,
): Promise<string> {
  await page.goto('/projects/new');
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Goal').fill(`G09 e2e project ${name}`);
  await page.getByLabel('Workspace').selectOption({ index: 0 });
  await page.getByRole('button', { name: 'Create project' }).click();
  await page.waitForURL(/\/projects\/[0-9a-f-]{36}\/overview/);
  const id = /\/projects\/([0-9a-f-]{36})\//.exec(page.url())![1]!;
  await expect(page.getByTestId('project-name')).toHaveText(name);

  await page.goto(`/projects/${id}/agents`);
  if (registerDefinitions) {
    for (const [ref, family] of [
      ['e2e-primary', 'fake-family-a'],
      ['e2e-co', 'fake-family-b'],
    ] as const) {
      await page.goto(`/projects/${id}/agents`);
      const form = page.getByRole('form', { name: 'Register an agent definition' });
      await form.getByLabel('Ref').fill(ref);
      await form.getByLabel('Model family').fill(family);
      await form.getByRole('button').click();
      await expectOk(page, 'agent.registered');
    }
  }
  for (const [role, mode, ref] of [
    ['primary_orchestrator', 'SHARED_TEMPLATE', 'e2e-primary'],
    ['co_orchestrator', 'SHARED_TEMPLATE', 'e2e-co'],
    ['executor', 'DYNAMIC', ''],
  ] as const) {
    await page.goto(`/projects/${id}/agents`);
    const form = page.getByRole('form', { name: 'Assign a role' });
    await form.getByLabel('Role').selectOption(role);
    await form.getByLabel('Mode').selectOption(mode);
    await form.getByLabel('Agent definition').selectOption(ref);
    await form.getByRole('button', { name: 'Assign role' }).click();
    await expectOk(page, 'assignment.created');
  }

  await page.goto(`/projects/${id}/orchestration`);
  const profile = page.getByRole('form', { name: 'Edit orchestration profile' });
  await profile.getByLabel('Profile kind').selectOption('development');
  await profile.getByLabel(/Primary orchestrator/).selectOption('fake|fake-family-a');
  await profile.getByLabel(/Co-Orchestrator/).selectOption('fake|fake-family-b');
  await profile.getByRole('button', { name: 'Save new revision' }).click();
  await expectOk(page, 'profile.saved');

  await page.goto(`/projects/${id}/orchestration`);
  await page.getByRole('button', { name: 'Activate' }).click();
  await expectOk(page, 'project.activated');

  await page.goto(`/projects/${id}/settings`);
  const budget = page.getByTestId('budget-form');
  await budget.getByLabel('Token limit').fill('1000000');
  await budget.getByLabel(/Cost limit/).fill('0');
  await budget.getByRole('button', { name: 'Save budget' }).click();
  await expectOk(page, 'budget.saved');
  return id;
}

async function submitTaskViaUi(page: Page, projectId: string, title: string) {
  await page.goto(`/projects/${projectId}/overview`);
  await page.getByLabel('Title').fill(title);
  await page.getByLabel('Goal').fill(`fake-scenario:success ${title}`);
  await page.getByLabel(/Acceptance criteria/).fill('FAKE criterion one\nFAKE criterion two');
  await expect(page.getByTestId('policy-preview')).toBeVisible();
  await page.getByRole('button', { name: 'Submit task' }).click();
  await expectOk(page, 'task.created');
}

interface SseFrame {
  id: number | null;
  event: string | null;
  data: string;
}

/**
 * Reads the same-origin SSE proxy (`/api/stream/projects/:id`) as `user`, starting after `lastEventId`, until `stop`
 * holds for the frames received so far (or `timeoutMs` passes); then DROPS the connection (client abort).
 */
async function readProxyStream(
  user: User,
  projectId: string,
  lastEventId: number,
  stop: (frames: SseFrame[]) => boolean,
  timeoutMs = 60_000,
): Promise<SseFrame[]> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const frames: SseFrame[] = [];
  try {
    const res = await fetch(`${WEB}/api/stream/projects/${projectId}`, {
      headers: { cookie: `jinxed_dev_user=${user}`, 'last-event-id': String(lastEventId) },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!stop(frames)) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const lines = buf.slice(0, i).split('\n');
        buf = buf.slice(i + 2);
        const field = (k: string) =>
          lines.find((l) => l.startsWith(`${k}: `))?.slice(k.length + 2) ?? null;
        const data = lines
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6))
          .join('\n');
        if (!data) continue; // retry: hint
        const id = field('id');
        frames.push({ id: id === null ? null : Number(id), event: field('event'), data });
      }
    }
  } catch (e) {
    if (!abort.signal.aborted) throw e;
  } finally {
    clearTimeout(timer);
    abort.abort(); // the drop: the proxy cancels its upstream read
  }
  return frames;
}

const ids = (frames: SseFrame[]) => frames.filter((f) => f.id !== null).map((f) => f.id!);

const state: {
  alpha?: string;
  beta?: string;
  alphaTask?: string;
  betaTask?: string;
  approvalId?: string;
} = {};
const ALPHA = 'G09 Alpha';
const BETA = 'G09 Beta';
const ALPHA_TASK = 'Alpha e2e task';
const BETA_TASK = 'Beta e2e task';

test.describe.serial('G09 command centers', () => {
  test.afterEach(() => {
    const errors = pageErrors.splice(0);
    expect(errors).toEqual([]);
  });

  test('mode labels: real API data, DEV identity and FAKE providers are labelled', async ({
    browser,
  }) => {
    const ctx = await contextAs(browser, 'alice');
    const page = await ctx.newPage();
    await page.goto('/global');
    const banner = page.getByTestId('mode-banner');
    await expect(banner).toContainText('Real API data');
    await expect(banner).toContainText('DEV identity');
    await expect(page.getByTestId('dev-identity')).toBeVisible();
    await ctx.close();
  });

  test('create and activate two projects, assign profiles and roles (UI only)', async ({
    browser,
  }) => {
    const ctx = await contextAs(browser, 'alice');
    const page = await ctx.newPage();
    state.alpha = await createProjectViaUi(page, ALPHA, true);
    state.beta = await createProjectViaUi(page, BETA, false);
    for (const id of [state.alpha, state.beta]) {
      const p = await apiJson<{ lifecycle: string }>('alice', `/api/v1/projects/${id}`);
      expect(p.body.lifecycle).toBe('ACTIVE');
      const a = await apiJson<{ items: { role: string }[] }>(
        'alice',
        `/api/v1/projects/${id}/agent-assignments`,
      );
      expect(a.body.items.map((x) => x.role).sort()).toEqual(
        ['co_orchestrator', 'executor', 'primary_orchestrator'].sort(),
      );
    }
    // FAKE provenance is labelled where agent definitions are listed.
    await page.goto(`/projects/${state.alpha}/agents`);
    await expect(
      page.locator('#definitions').getByText('fake', { exact: true }).first(),
    ).toBeVisible();
    await ctx.close();
  });

  test('submit a task, follow live events, drill into sessions and verification', async ({
    browser,
  }) => {
    const ctx = await contextAs(browser, 'alice');
    const page = await ctx.newPage();
    // Workers (executor, two reviewers, Co) for Alpha only; Beta stays without workers.
    const ctl = await apiRequest.newContext({ baseURL: CONTROL });
    expect((await ctl.post('/workers', { data: { projectId: state.alpha } })).status()).toBe(201);
    await ctl.dispose();

    await submitTaskViaUi(page, state.alpha!, ALPHA_TASK);
    await expect(page.getByTestId('live-events')).toHaveAttribute('data-conn', 'live');
    // Live events arrive over SSE (no reload) while the scheduler, worker and verification loops progress.
    await expect(
      page.locator('[data-testid="live-events"] li[data-event-type]').first(),
    ).toBeVisible({
      timeout: 120_000,
    });
    const tasks = await apiJson<{ items: { id: string; title: string }[] }>(
      'alice',
      `/api/v1/projects/${state.alpha}/tasks`,
    );
    state.alphaTask = tasks.body.items.find((t) => t.title === ALPHA_TASK)!.id;
    await poll(async () => {
      const t = await apiJson<{ state: string }>(
        'alice',
        `/api/v1/projects/${state.alpha}/tasks/${state.alphaTask}`,
      );
      if (['FAILED', 'CANCELLED', 'TIMED_OUT', 'BLOCKED'].includes(t.body.state))
        throw new Error(`task settled as ${t.body.state}`);
      return t.body.state === 'COMPLETED';
    });
    await page.reload();
    await expect(page.locator(`[data-task-row="${state.alphaTask}"]`)).toContainText('COMPLETED');
    await shot(page, 'project-overview');
    await expectAccessible(page, 'project overview');

    // Sessions: the executor and both independent reviewers are listed; fake workers are labelled.
    await page.goto(`/projects/${state.alpha}/sessions`);
    const executor = page
      .locator('tr[data-session-role="executor"]')
      .filter({ hasText: ALPHA_TASK });
    await expect(executor).toHaveCount(1);
    await expect(page.locator('tr[data-session-role="blind_reviewer"]')).not.toHaveCount(0);
    await expect(executor.getByText('fake', { exact: true })).toBeVisible();

    // Deep Inspection: every tab renders from the redacted read model.
    await executor.getByRole('link').first().click();
    await page.waitForURL(/\/sessions\/[0-9a-f-]{36}$/);
    const sessionUrl = page.url();
    await expect(page.getByTestId('tab-timeline')).toBeVisible();
    await expect(page.locator('[data-timeline-label="attempt 1 leased"]').first()).toBeVisible();
    for (const [tab, label] of [
      ['tools', 'Tools'],
      ['messages', 'Messages'],
      ['context', 'Context'],
      ['artifacts', 'Artifacts'],
      ['costs', 'Costs / Usage'],
      ['verify', 'Verify'],
    ] as const) {
      await page
        .getByRole('navigation', { name: 'Inspector tabs' })
        .getByRole('link', { name: label })
        .click();
      await expect(page.getByTestId(`tab-${tab}`)).toBeVisible();
    }
    await expect(page.locator('[data-verification-outcome="ACCEPTED"]')).toBeVisible();
    await page.goto(`${sessionUrl}?tab=costs`);
    await expect(page.getByTestId('usage-kpis')).toBeVisible();
    await page.goto(`${sessionUrl}?tab=timeline`);
    await shot(page, 'session-inspector');
    await expectAccessible(page, 'session inspector');
    // Redaction: no payloads or hidden reasoning are part of the read model the page is built from.
    const sid = /\/sessions\/([0-9a-f-]{36})/.exec(sessionUrl)![1];
    const detail = await apiJson<Record<string, unknown>>(
      'alice',
      `/api/v1/projects/${state.alpha}/sessions/${sid}`,
    );
    expect(detail.status).toBe(200);
    expect(JSON.stringify(detail.body)).not.toMatch(/"(payload|reasoning|thinking)"\s*:/);

    // Verification Center: the run is ACCEPTED with all gates computed server-side.
    await page.goto(`/projects/${state.alpha}/verification`);
    const run = page.locator('tr[data-run-outcome="ACCEPTED"]').first();
    await expect(run).toBeVisible();
    await run.getByRole('link').first().click();
    await expect(page.getByTestId('run-outcome')).toContainText('ACCEPTED');
    await expect(page.getByTestId('gates')).toBeVisible();
    await expect(page.locator('tr[data-review-kind]')).not.toHaveCount(0);
    await expectAccessible(page, 'verification run');

    // Task graph: accessible table alternative to the SVG.
    await page.goto(`/projects/${state.alpha}/tasks`);
    await expect(page.getByRole('table').filter({ hasText: ALPHA_TASK }).first()).toBeVisible();
    await ctx.close();
  });

  test('Beta: a task without workers stays queued; git surfaces are honestly unavailable', async ({
    browser,
  }) => {
    const ctx = await contextAs(browser, 'alice');
    const page = await ctx.newPage();
    await submitTaskViaUi(page, state.beta!, BETA_TASK);
    const tasks = await apiJson<{ items: { id: string; title: string; state: string }[] }>(
      'alice',
      `/api/v1/projects/${state.beta}/tasks`,
    );
    const t = tasks.body.items.find((x) => x.title === BETA_TASK)!;
    state.betaTask = t.id;
    expect(['READY', 'QUEUED']).toContain(t.state);
    await page.goto(`/projects/${state.beta}/repositories`);
    await expect(page.locator('[data-state="git-unavailable"]').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect repository' })).toBeDisabled();
    await expect(page.locator('[data-disabled-reason="Connect repository"]')).toContainText(
      'GIT_NOT_CONFIGURED',
    );
    await page.goto(`/projects/${state.beta}/issues`);
    await expect(page.getByRole('button', { name: 'Merge' })).toBeDisabled();
    // The kill switch is two-step (review minor 6): opening it engages nothing; a reason and an explicit
    // confirmation are required, then it engages and can be released the same way.
    await page.goto(`/projects/${state.beta}/overview`);
    await page.getByTestId('kill-switch').getByText('Kill switch…').click();
    const confirm = page.getByRole('form', { name: 'Confirm kill switch' });
    await expect(confirm.getByLabel(/Reason/)).toHaveAttribute('required', '');
    expect(
      (
        await apiJson<{ killSwitch: { engaged: boolean } | null }>(
          'alice',
          `/api/v1/projects/${state.beta}/policy`,
        )
      ).body.killSwitch?.engaged ?? false,
    ).toBe(false);
    await confirm.getByLabel(/Reason/).fill('e2e: verify the two-step kill switch');
    await confirm.getByLabel(/I confirm/).check();
    await confirm.getByRole('button', { name: 'Engage kill switch' }).click();
    await expectOk(page, 'killswitch.engaged');
    await page.getByTestId('kill-switch').getByText('Release kill switch…').click();
    const release = page.getByRole('form', { name: 'Confirm kill switch release' });
    await release.getByLabel(/Reason/).fill('e2e: release after the check');
    await release.getByLabel(/I confirm/).check();
    await release.getByRole('button', { name: 'Release kill switch' }).click();
    await expectOk(page, 'killswitch.released');
    await ctx.close();
  });

  test('global aggregates equal the API and the database', async ({ browser }) => {
    const ctx = await contextAs(browser, 'alice');
    const page = await ctx.newPage();
    await page.goto('/global');
    const ctl = await apiRequest.newContext({ baseURL: CONTROL });
    const db = (await (await ctl.get('/counts?user=alice')).json()) as {
      memberProjects: number;
      activeProjects: number;
      tasks: Record<string, number>;
      openApprovals: number;
    };
    await ctl.dispose();
    const o = (
      await apiJson<{
        totals: {
          activeProjects: number;
          tasks: Record<string, number>;
          usage: { knownRecords: number; unknownRecords: number };
        };
      }>('alice', '/api/v1/global/overview')
    ).body;
    expect(o.totals.tasks).toEqual(db.tasks);
    const sum = (keys: string[]) => keys.reduce((a, k) => a + (db.tasks[k] ?? 0), 0);
    const kpi = (label: string) => page.locator(`[data-kpi="${label}"]`);
    await expect(kpi('Active projects')).toHaveText(String(db.activeProjects));
    await expect(kpi('Queued tasks')).toHaveText(String(sum(['READY', 'QUEUED'])));
    await expect(kpi('Running tasks')).toHaveText(
      String(sum(['ASSIGNED', 'RUNNING', 'VERIFYING'])),
    );
    await expect(kpi('Open approvals')).toHaveText(String(db.openApprovals));
    // Unknown / estimated / actual stay distinct and labelled; "actual" is claimed only when some run reported
    // usage (review minor 3: no "0 tok" with an ACTUAL badge).
    const kpis = page.getByTestId('global-kpis');
    await expect(kpis.getByText('estimated', { exact: true })).toBeVisible();
    await expect(kpis.getByText('unknown', { exact: true }).first()).toBeVisible();
    if (o.totals.usage.knownRecords === 0) {
      await expect(kpi('Usage (actual)')).toHaveText('unknown');
      await expect(kpis.getByText('actual', { exact: true })).toHaveCount(0);
    } else {
      await expect(kpis.getByText('actual', { exact: true })).toBeVisible();
    }
    await expect(kpi('Usage unknown')).toHaveText(`${o.totals.usage.unknownRecords} runs`);
    for (const id of [state.alpha!, state.beta!])
      await expect(page.locator(`[data-project-row="${id}"]`)).toBeVisible();
    await shot(page, 'global-dashboard');
    await expectAccessible(page, 'global dashboard');
    await ctx.close();
  });

  test('switching project leaks no data of the previous project', async ({ browser }) => {
    const ctx = await contextAs(browser, 'alice');
    const page = await ctx.newPage();
    await page.goto(`/projects/${state.alpha}/overview`);
    await expect(page.getByTestId('live-events')).toHaveAttribute('data-conn', 'live');
    await expect(page.locator('#main')).toContainText(ALPHA_TASK);
    // A window marker survives a client router transition but not a full document navigation (ADR-0025 §4).
    await page.evaluate(() => ((window as unknown as { __prev?: string }).__prev = 'alpha'));
    await page.getByTestId('scope-switcher').selectOption(state.beta!);
    await page.waitForURL(`**/projects/${state.beta}/overview`);
    expect(await page.evaluate(() => (window as unknown as { __prev?: string }).__prev)).toBe(
      undefined,
    );
    await expect(page.getByTestId('project-name')).toHaveText(BETA);
    await expect(page.getByTestId('live-events')).toHaveAttribute('data-conn', 'live');
    await page.waitForTimeout(2_000); // give any stale stream time to deliver (it must not)
    const main = await page.locator('#main').innerHTML();
    expect(main).not.toContain(state.alpha!);
    expect(main).not.toContain(state.alphaTask!);
    expect(main).not.toContain(ALPHA_TASK);
    expect(main).toContain(BETA_TASK);
    const aggregates = await page
      .locator('[data-testid="live-events"] li[data-event-type]')
      .allInnerTexts();
    for (const line of aggregates) expect(line).not.toContain(state.alphaTask!.slice(0, 8));
    // Same for the Deep Inspection deep links: an Alpha session id under Beta is not found.
    const sessions = await apiJson<{ items: { id: string }[] }>(
      'alice',
      `/api/v1/projects/${state.alpha}/sessions`,
    );
    const foreign = sessions.body.items[0]!.id;
    await page.goto(`/projects/${state.beta}/sessions/${foreign}`);
    await expect(page.getByTestId('not-found')).toBeVisible();
    await ctx.close();
  });

  test('unauthorized deep links are blocked (UI and API)', async ({ browser }) => {
    const ctx = await contextAs(browser, 'bob');
    const page = await ctx.newPage();
    const sessions = await apiJson<{ items: { id: string }[] }>(
      'alice',
      `/api/v1/projects/${state.alpha}/sessions`,
    );
    const sid = sessions.body.items[0]!.id;
    for (const path of [
      `/projects/${state.alpha}/overview`,
      `/projects/${state.alpha}/tasks/${state.alphaTask}`,
      `/projects/${state.alpha}/sessions/${sid}`,
      `/projects/${state.alpha}/autonomy`,
    ]) {
      const r = await page.goto(path);
      expect(r?.status()).toBe(404);
      await expect(page.getByTestId('not-found')).toBeVisible();
      expect(await page.locator('body').innerText()).not.toContain(ALPHA);
    }
    expect((await apiJson('bob', `/api/v1/projects/${state.alpha}/sessions/${sid}`)).status).toBe(
      404,
    );
    expect((await apiJson('bob', `/api/v1/projects/${state.alpha}`)).status).toBe(404);
    // A non-member of the org sees no Alpha in the global portfolio.
    await page.goto('/global');
    expect(await page.locator('#main').innerText()).not.toContain(ALPHA);
    await ctx.close();
    // A user without any membership is refused the same way.
    const nina = await contextAs(browser, 'nina');
    const np = await nina.newPage();
    const r = await np.goto(`/projects/${state.alpha}/security`);
    expect(r?.status()).toBe(404);
    await nina.close();
  });

  test('an approval is bound to the exact action; mobile approval works', async ({ browser }) => {
    const alice = await contextAs(browser, 'alice');
    const page = await alice.newPage();
    // vera becomes project_admin of Alpha (the second person of the four-eyes rule).
    await page.goto(`/projects/${state.alpha}/settings`);
    const member = page.getByTestId('member-form');
    await member.getByLabel('User').selectOption(VERA_ID);
    await member.locator('select[name="role"]').selectOption('project_admin');
    await member.getByRole('button', { name: 'Add member' }).click();
    await expectOk(page, 'member.added');

    // alice widens the external action scope → an approval is requested (202), nothing is applied yet.
    await page.goto(`/projects/${state.alpha}/autonomy`);
    const form = page.getByTestId('autonomy-form');
    await form.getByLabel('External actions').selectOption('true');
    await form.getByLabel(/Targets/).fill(TARGET);
    await form.getByRole('button', { name: 'Submit change' }).click();
    await expectOk(page, 'approval.requested');
    await expect(page.getByTestId('autonomy-current')).toContainText('external actions disabled');
    const approvals = await apiJson<{
      items: {
        id: string;
        action: string;
        payloadHash: string;
        status: string;
        policyRevision: string;
      }[];
    }>('alice', `/api/v1/projects/${state.alpha}/approvals`);
    const a = approvals.body.items.find((x) => x.status === 'requested')!;
    state.approvalId = a.id;
    expect(a.action).toBe('autonomy.modify');
    const card = page.locator(`[data-approval-id="${a.id}"]`);
    await expect(card.locator('[data-bound="payloadHash"]')).toHaveText(a.payloadHash);
    await expect(card.locator('[data-bound="policyRevision"]')).toHaveText(a.policyRevision);
    // The requester cannot approve her own request.
    await expect(card.getByRole('button', { name: 'Approve this exact action' })).toBeDisabled();

    // vera approves on a phone-sized viewport.
    const vera = await contextAs(browser, 'vera', { mobile: true });
    const mobile = await vera.newPage();
    await mobile.goto(`/projects/${state.alpha}/autonomy#approvals`);
    const vcard = mobile.locator(`[data-approval-id="${a.id}"]`);
    await expect(vcard.locator('[data-bound="payloadHash"]')).toHaveText(a.payloadHash);
    // M1 (review round 1): the approver sees WHAT they approve — the exact targets behind the hash.
    await expect(vcard.getByTestId('approval-payload')).toContainText(TARGET);
    await expect(vcard.getByTestId('approval-payload')).toContainText('"enabled": true');
    await vcard.scrollIntoViewIfNeeded();
    const box = await vcard.boundingBox();
    expect(box!.width).toBeLessThanOrEqual(390);
    // No horizontal page scroll at phone width.
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await shot(mobile, 'mobile-approval');
    await expectAccessible(mobile, 'mobile approval');
    await vcard.getByRole('button', { name: 'Approve this exact action' }).tap();
    await expectOk(mobile, 'approval.approved');
    await expect(mobile.locator(`[data-approval-id="${a.id}"]`)).toHaveAttribute(
      'data-approval-status',
      'approved',
    );
    await vera.close();

    // Applying a DIFFERENT payload with that approval is refused by the server.
    await page.goto(`/projects/${state.alpha}/autonomy`);
    await form.getByLabel('External actions').selectOption('true');
    await form.getByLabel(/Targets/).fill('fake:sink/other');
    await form.getByLabel('Apply with approval').selectOption(a.id);
    await form.getByRole('button', { name: 'Submit change' }).click();
    await expect(page.locator('[data-state="notice-error"]')).toContainText(
      'APPROVAL_PAYLOAD_MISMATCH',
    );
    await expect(page.getByTestId('autonomy-current')).toContainText('external actions disabled');

    // The exact approved action applies.
    await form.getByLabel('External actions').selectOption('true');
    await form.getByLabel(/Targets/).fill(TARGET);
    await form.getByLabel('Apply with approval').selectOption(a.id);
    await form.getByRole('button', { name: 'Submit change' }).click();
    await expectOk(page, 'autonomy.applied');
    await expect(page.getByTestId('autonomy-current')).toContainText(`enabled for ${TARGET}`);
    await alice.close();
  });

  test('SSE through the proxy: a dropped stream resumes from Last-Event-ID, nothing lost or duplicated', async () => {
    // 1. Replay Alpha's feed from the start and DROP the connection mid-way.
    const first = await readProxyStream('alice', state.alpha!, 0, (f) => ids(f).length >= 5);
    const a = ids(first);
    expect(a.length).toBeGreaterThanOrEqual(5);
    // The proxy keeps the id lines (resume cursor) and strips event names (generic onmessage), except `end`.
    expect(first.every((f) => f.event === null)).toBe(true);
    const lastId = a.at(-1)!;

    // 2. While disconnected, new events are produced (a task is created and cancelled).
    const c = await api('alice');
    const created = await c.post(`/api/v1/projects/${state.alpha}/tasks`, {
      headers: { 'idempotency-key': `e2e-sse-${Date.now()}` },
      // a DRAFT (not submitted): no worker picks it up; creating and cancelling it are two new events
      data: {
        title: 'SSE resume probe',
        kind: 'general',
        input: { goal: 'SSE resume probe (draft, cancelled)' },
        acceptanceCriteria: ['FAKE criterion'],
        budget: { tokens: 1_000, costMicros: 0 },
        submit: false,
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    const probe = (await created.json()) as { id: string; version: number };
    const cancelled = await c.post(`/api/v1/projects/${state.alpha}/tasks/${probe.id}/cancel`, {
      headers: { 'if-match': `"${probe.version}"` },
    });
    expect(cancelled.status(), await cancelled.text()).toBe(200);
    await c.dispose();

    // 3. Reconnect with Last-Event-ID = the last id received: resumes right after it.
    const second = await readProxyStream('alice', state.alpha!, lastId, (f) =>
      f.some((x) => x.data.includes(probe.id) && x.data.includes('"to":"CANCELLED"')),
    );
    const b = ids(second);
    expect(second.some((x) => x.data.includes(probe.id))).toBe(true);
    expect(b.every((id) => id > lastId)).toBe(true);

    // 4. A fresh full replay is the ground truth: first ∪ second is exactly its prefix, in order, once each.
    const upTo = b.at(-1)!;
    const all = ids(await readProxyStream('alice', state.alpha!, 0, (f) => ids(f).includes(upTo)));
    const resumed = [...a, ...b];
    expect(new Set(resumed).size).toBe(resumed.length); // no duplicate
    expect(resumed).toEqual(all.filter((id) => id <= upTo)); // no loss, same order
  });

  test('a revoked member: the live stream closes (revoked), then 404 without stale content', async ({
    browser,
  }) => {
    const c = await api('alice');
    const add = await c.post(`/api/v1/projects/${state.alpha}/members`, {
      headers: { 'idempotency-key': `e2e-revoke-${Date.now()}` },
      data: { userId: ARNO_ID, roles: ['viewer'] },
    });
    expect(add.status(), await add.text()).toBe(201);
    const member = (await add.json()) as { version: number };

    const ctx = await contextAs(browser, 'arno');
    const page = await ctx.newPage();
    await page.goto(`/projects/${state.alpha}/overview`);
    await expect(page.getByTestId('project-name')).toHaveText(ALPHA);
    await expect(page.locator('#main')).toContainText(ALPHA_TASK);
    const live = page.getByTestId('live-events');
    await expect(live).toHaveAttribute('data-conn', 'live');
    // Record every connection state the page shows (the 404 re-render replaces the component right after).
    await live.evaluate((el) => {
      const w = window as unknown as { __conn: string[] };
      w.__conn = [];
      new MutationObserver(() => w.__conn.push(el.getAttribute('data-conn') ?? '')).observe(el, {
        attributes: true,
        attributeFilter: ['data-conn'],
      });
    });

    const revoke = await c.delete(`/api/v1/projects/${state.alpha}/members/${ARNO_ID}`, {
      headers: { 'if-match': `"${member.version}"` },
    });
    expect(revoke.status(), await revoke.text()).toBe(204);
    await c.dispose();

    // The server ends the stream (scope_revoked) → the UI says so and re-renders: same 404 as an unknown project.
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __conn: string[] }).__conn))
      .toContain('revoked');
    await expect(page.getByTestId('not-found')).toBeVisible();
    expect(await page.locator('body').innerText()).not.toContain(ALPHA_TASK);
    expect(await page.locator('body').innerText()).not.toContain(ALPHA);
    // A reload is a plain 404; the API agrees.
    const r = await page.reload();
    expect(r?.status()).toBe(404);
    await expect(page.getByTestId('not-found')).toBeVisible();
    expect(await page.locator('body').innerText()).not.toContain(ALPHA);
    expect((await apiJson('arno', `/api/v1/projects/${state.alpha}`)).status).toBe(404);
    await ctx.close();
  });
});
