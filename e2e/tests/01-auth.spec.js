const { test, expect, ADMIN, login } = require('./helpers');

test('login with a wrong password is refused and shows an error', async ({ page }) => {
  page.allowConsole.push(/status of 401/);
  await page.goto('/');
  await page.locator('input[type=text]').first().fill(ADMIN.username);
  await page.locator('input[type=password]').fill('definitely-wrong-password');
  await page.getByRole('button', { name: /Sign In to Dashboard/i }).click();
  await expect(page.getByText(/Incorrect password|invalid|wrong/i).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Sign In to Dashboard/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /New Transaction/ })).toHaveCount(0);
});

test('login works and logout ends the session (old token refused)', async ({ page, request }) => {
  await login(page);
  const token = await page.evaluate(() => localStorage.getItem('ordercenter_token'));
  expect(token, 'session token stored after login').toBeTruthy();
  await page.locator('[title="Sign Out of ERP"]:visible').first().click();
  await page.getByRole('button', { name: /Yes, Sign Out/ }).click();
  await expect(page.getByRole('button', { name: /Sign In to Dashboard/i })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: /Sign In to Dashboard/i })).toBeVisible();
  const me = await request.get('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  expect(me.status(), 'old token after logout').toBe(401);
});
