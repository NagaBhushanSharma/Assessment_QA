import { test, expect, type Page, type Response } from '@playwright/test';
import { execFileSync } from 'node:child_process';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3003';
const API_URL = process.env.API_URL || BASE_URL;
const apiPath = (url: string) => new URL(url).pathname.replace(/\/$/, '');
test.use({
  actionTimeout: 30000,
  navigationTimeout: 60000
});

const CLAIMANT = {
  email: 'claimant@demo.com',
  password: 'Claimant123!'
};

const ADMIN = {
  email: 'admin@demo.com',
  password: 'Admin123!'
};

// Navigate with consistent timeouts, including manually created contexts.
async function navigate(page: Page, path: string) {
  await page.goto(`${BASE_URL}${path}`, {
    waitUntil: 'domcontentloaded', timeout: 60000
  });
}

// Prevent native GET submission from leaking credentials before hydration.
// React's submit handler must preventDefault synchronously for a real login.
async function login(page: Page, user: { email: string; password: string }) {
  page.on('requestfailed', r => console.log('Request failed:', r.method(), new URL(r.url()).origin + apiPath(r.url()), r.failure()?.errorText));
  page.on('response', r => { if (apiPath(r.url()).startsWith('/api/')) console.log('API:', r.request().method(), new URL(r.url()).origin + apiPath(r.url()), r.status()); });
  page.on('pageerror', e => console.log('Browser error:', e.message));
  page.setDefaultTimeout(30000);
  page.setDefaultNavigationTimeout(60000);
  await page.addInitScript(() => {
    window.addEventListener('submit', event => {
      const form = event.target;
      if (form instanceof HTMLFormElement && form.dataset.testid === 'login-form') {
        event.preventDefault();
      }
    });
  });
  // Retry page loading, not credential submission, if critical JS fails.
  for (let attempt = 0; attempt < 3; attempt++) {
    const failed = new Set<string>();
    const onFailed = (r: import('@playwright/test').Request) => {
      if (r.resourceType() === 'script') failed.add(apiPath(r.url()));
    };
    const onResponse = (r: Response) => {
      if (r.request().resourceType() === 'script' && !r.ok()) failed.add(apiPath(r.url()));
    };
    page.on('requestfailed', onFailed);
    page.on('response', onResponse);
    try {
      await page.goto(`${BASE_URL}/login`, { waitUntil: 'load', timeout: 60000 });
      if (!failed.size) break;
      if (attempt === 2) throw new Error(`Login JavaScript failed to load: ${[...failed].join(', ')}`);
    } finally {
      page.off('requestfailed', onFailed);
      page.off('response', onResponse);
    }
  }
  const form = page.getByTestId('login-form');
  const email = form.getByLabel('Email', { exact: true });
  const password = form.locator('#password');
  const button = form.getByRole('button', { name: 'Log In', exact: true });
  await expect(email).toBeEditable();
  // Readiness workaround: retry only when no login request was emitted.
  let response: Response | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    await email.fill(user.email);
    await password.fill(user.password);
    const pending = page.waitForResponse(r => apiPath(r.url()) === '/api/auth/login' &&
      r.request().method() === 'POST', { timeout: 30000 });
    // Do not retry an actual HTTP error or a request that is still in flight.
    let sent = false;
    const observe = (r: import('@playwright/test').Request) => {
      if (apiPath(r.url()) === '/api/auth/login' && r.method() === 'POST') sent = true;
    };
    page.on('request', observe);
    try {
      [response] = await Promise.all([pending, button.click()]);
      break;
    } catch (error) {
      if (sent || attempt === 2) throw error;
    } finally { page.off('request', observe); }
  }
  expect(response, 'Login API did not respond').toBeDefined();
  expect(response!.ok(), `Login HTTP ${response!.status()}`).toBeTruthy();
  await expect(page).toHaveURL(user.email === ADMIN.email ? /\/admin(?:\/|$)/ : /\/claims\/?$/, { timeout: 60000 });
}

async function createClaim(page: Page) {
  const description = `QA Test Claim ${Date.now()}`;
  await navigate(page, '/claims/new');
  const step1 = page.getByTestId('wizard-step-1');
  const step2 = page.getByTestId('wizard-step-2');
  const step3 = page.getByTestId('wizard-step-3');
  await expect(step1).toBeVisible();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const incidentDate = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
 const dateInput = step1.locator('#incidentDate');
const locationInput = step1.locator('#incidentLocation');
const amountInput = step1.locator('#claimAmount');

await expect(dateInput).toBeEditable();
await expect(locationInput).toBeEditable();
await expect(amountInput).toBeEditable();

await dateInput.fill(incidentDate);
await dateInput.blur();

await locationInput.fill('Bangalore');
await locationInput.blur();

await amountInput.fill('5000');
await amountInput.blur();

await expect(dateInput).toHaveValue(incidentDate);
await expect(locationInput).toHaveValue('Bangalore');
await expect(amountInput).toHaveValue('5000');

console.log('Incident date:', await dateInput.inputValue());
console.log('Incident location:', await locationInput.inputValue());
console.log('Claim amount:', await amountInput.inputValue());
  const next = step1.getByRole('button', { name: 'Next', exact: true });
  await expect(next, 'Claim wizard step 1 must be valid').toBeEnabled({ timeout: 30000 });
  await next.click();
  await expect(step2).toBeVisible();
  await step2.locator('#description').fill(description);
  const next2 = step2.getByRole('button', { name: 'Next', exact: true });
  await expect(next2).toBeEnabled();
  await next2.click();
  await expect(step3).toContainText(description);
  const submit = step3.getByRole('button', { name: 'Submit Claim', exact: true });
  await expect(submit).toBeEnabled();
  const [response] = await Promise.all([
    page.waitForResponse(r => apiPath(r.url()) === '/api/claims' &&
      r.request().method() === 'POST', { timeout: 60000 }),
    submit.click()
  ]);
  expect(response.ok(), `Create claim HTTP ${response.status()}`).toBeTruthy();
  const claim = await response.json();
  expect(claim.claimId).toBeTruthy();
  expect(claim.status).toBe('SUBMITTED');
  await expect(page).toHaveURL(/\/claims\/?$/, { timeout: 30000 });
  return claim;
}

function claimRow(page: Page, claimId: string) {
  return page.getByRole('row').filter({ hasText: claimId.substring(0, 8) });
}

async function verifyStatus(page: Page, claimId: string, status: string) {
  await expect(claimRow(page, claimId).getByLabel(
    `Claim status: ${status}`, { exact: true }
  )).toBeVisible({ timeout: 30000 });
}

async function updateStatus(page: Page, claimId: string, status: string) {
  await page
  .getByRole('row', {
    name: `${claimId.substring(0, 8)} Copy full Claim ID`
  })
  .getByTestId(`status-select-${claimId.substring(0, 8)}`)
  .selectOption(status);
  const confirm = page.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true });
  await expect(confirm).toBeEnabled({ timeout: 30000 });
  const [response] = await Promise.all([
    page.waitForResponse(response =>
      apiPath(response.url()) === `/api/admin/claims/${claimId}/status` &&
      response.request().method() === 'PATCH', { timeout: 30000 }),
    confirm.click()
  ]);
  expect(response.ok(), `Update status HTTP ${response.status()}`).toBeTruthy();
}

// ============================================
// TC01: END-TO-END CLAIM LIFECYCLE
// ============================================

test('TC01 - Complete claim lifecycle', async ({ browser }) => {

  const claimantContext = await browser.newContext();
  const adminContext = await browser.newContext();

  try {
    const claimantPage = await claimantContext.newPage();
    const adminPage = await adminContext.newPage();

    // Claimant creates a claim
    await login(claimantPage, CLAIMANT);

    const claim = await createClaim(claimantPage);

    await verifyStatus(
      claimantPage, claim.claimId, 'Submitted'
    );

 

    // Admin logs in
    await login(adminPage, ADMIN);
   await navigate(adminPage, '/admin/claims');

    // Submitted -> Under Review
    await updateStatus(
      adminPage, claim.claimId, 'UNDER_REVIEW'
    );

    await verifyStatus(
      adminPage, claim.claimId, 'Under Review'
    );

    // Under Review -> Approved
    await updateStatus(
      adminPage, claim.claimId, 'APPROVED'
    );

    await verifyStatus(
      adminPage, claim.claimId, 'Approved'
    );

    // Approved -> Closed
    await updateStatus(
      adminPage, claim.claimId, 'CLOSED'
    );

    await verifyStatus(
      adminPage, claim.claimId, 'Closed'
    );

    // Closed claim cannot transition further
    await expect(
      claimRow(adminPage, claim.claimId)
        .getByLabel('No status transitions available')
    ).toBeVisible();

    // Verify final status from claimant side
    await claimantPage.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });

    await verifyStatus(
      claimantPage, claim.claimId, 'Closed'
    );

  } finally {
    await claimantContext.close();
    await adminContext.close();
  }
});


// ============================================
// TC02: ROLE-BASED ACCESS VALIDATION
// ============================================

test('TC02 - Claimant cannot access admin functions',
  async ({ page }) => {

    await login(page, CLAIMANT);

    const claim = await createClaim(page);

    // Attempt to access admin claims page
    await navigate(page, '/admin/claims');

    await expect(
      page.getByTestId(
        `status-select-${claim.claimId.substring(0, 8)}`
      )
    ).toHaveCount(0);

    // Verify backend authorization
    const response = await page.request.get(
      `${API_URL}/api/admin/claims`
    );

    expect(response.status()).toBe(403);

    // Attempt unauthorized status update
    const cookies = await page.context().cookies();

    const csrf = cookies.find(
      cookie => cookie.name === 'XSRF-TOKEN'
    );

    const updateResponse = await page.request.patch(
      `${API_URL}/api/admin/claims/${claim.claimId}/status`,
      {
        headers: csrf
          ? { 'X-XSRF-TOKEN': csrf.value }
          : {},
        data: {
          newStatus: 'UNDER_REVIEW'
        }
      }
    );

    expect(updateResponse.status()).toBe(403);

    // Verify original status remains unchanged
    await navigate(page, '/claims');

    await verifyStatus(
      page, claim.claimId, 'Submitted'
    );
});


// ============================================
// TC03: REAL-TIME CLAIM STATUS UPDATE
// ============================================

test('TC03 - Status updates without page refresh',
  async ({ browser }) => {

    const claimantContext = await browser.newContext();
    const adminContext = await browser.newContext();

    try {
      const claimantPage = await claimantContext.newPage();
      const adminPage = await adminContext.newPage();

      // Create claim from claimant session
      await login(claimantPage, CLAIMANT);

      const claim = await createClaim(claimantPage);

      await verifyStatus(
        claimantPage, claim.claimId, 'Submitted'
      );

      // Admin opens the claim in a separate session
      await login(adminPage, ADMIN);
      await navigate(adminPage, '/admin/claims');

            // Verify WebSocket connection before admin update
      await expect(
        claimantPage.getByRole('status', {
          name: 'Connection status: Live',
          exact: true
        })
      ).toBeVisible({ timeout: 30000 });

      await verifyStatus(
        claimantPage, claim.claimId, 'Submitted'
      );

      // Admin updates status
      await updateStatus(
        adminPage, claim.claimId, 'UNDER_REVIEW'
      );

      // Verify real-time update without page refresh
      await expect(
        claimRow(claimantPage, claim.claimId)
          .getByRole('status', {
            name: 'Claim status: Under Review',
            exact: true
          })
      ).toBeVisible({ timeout: 60000 });

      // Admin approves the claim
      await updateStatus(
        adminPage, claim.claimId, 'APPROVED'
      );

      // Verify automatic update again
      await expect(
        claimRow(claimantPage, claim.claimId)
          .getByRole('status', {
            name: 'Claim status: Approved',
            exact: true
          })
      ).toBeVisible({ timeout: 60000 });

    } finally {
      await claimantContext.close();
      await adminContext.close();
    }
});


// ============================================
// TC04: UI, API AND DATABASE CONSISTENCY
// ============================================

test('TC04 - Validate UI, API and PostgreSQL data',
  async ({ page }) => {

    await login(page, CLAIMANT);

    const claim = await createClaim(page);

    // 1. Validate UI
    await verifyStatus(
      page, claim.claimId, 'Submitted'
    );

    await expect(
      claimRow(page, claim.claimId)
    ).toContainText('5,000');

    // 2. Validate API response
    const response = await page.request.get(
      `${API_URL}/api/claims/${claim.claimId}`
    );

    expect(response.ok()).toBeTruthy();

    const apiClaim = await response.json();

    expect(apiClaim.claimId).toBe(claim.claimId);
    expect(apiClaim.status).toBe('SUBMITTED');
    expect(Number(apiClaim.claimAmount)).toBe(5000);
    expect(apiClaim.incidentLocation).toBe('Bangalore');

    // 3. Validate PostgreSQL database
    expect(claim.claimId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );

    const query = `
      SELECT claim_id,
             status,
             claim_amount,
             incident_location
      FROM public.claims
      WHERE claim_id = '${claim.claimId}';
    `;

    const result = execFileSync(
      'docker',
      [
        'exec',
        'demo-new-postgres',
        'psql',
        '-U', 'postgres',
        '-d', 'demo_app',
        '-t',
        '-A',
        '-v', 'ON_ERROR_STOP=1',
        '-c', query
      ],
      { encoding: 'utf8', timeout: 30000 }
    ).trim();

    const [id, status, amount, location] =
      result.split('|');

    // Compare API and database values
    expect(id).toBe(apiClaim.claimId);
    expect(status).toBe(apiClaim.status);
    expect(Number(amount)).toBe(
      Number(apiClaim.claimAmount)
    );
    expect(location).toBe(apiClaim.incidentLocation);

    console.log('UI, API and Database values matched.');
});
