
import { test, expect } from '@playwright/test';

test('Login page should load successfully', async ({ page }) => {
  await page.goto('/login');

  await expect(page).toHaveURL(/login/);

  await expect(
    page.getByRole('heading', { name: /HireLens/i }).first()
  ).toBeVisible();
});

test('Register page should load successfully', async ({ page }) => {
  await page.goto('/register');

  await expect(page).toHaveURL(/register/);

  await expect(
    page.getByRole('heading', { name: /Create account/i })
  ).toBeVisible();
});
