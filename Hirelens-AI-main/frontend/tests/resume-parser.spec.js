import { test, expect } from '@playwright/test';

test('resume upload renders parsed GitHub and skills fields', async ({ page }) => {
  const candidateId = '64b000000000000000000001';
  let resumeProfileRequests = 0;

  await page.route('http://localhost:5000/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (url.pathname === '/api/auth/refresh') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ accessToken: 'test-access-token' }),
      });
    }

    if (url.pathname === '/api/auth/me') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: {
            id: candidateId,
            name: 'Test Candidate',
            email: 'candidate@example.com',
            role: 'candidate',
          },
        }),
      });
    }

    if (url.pathname === '/api/resume/parse') {
      return route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          candidate: { id: candidateId },
          parseStatus: 'queued',
        }),
      });
    }

    if (url.pathname === `/api/resume/${candidateId}/status`) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ parseStatus: 'parsed' }),
      });
    }

    if (url.pathname === `/api/resume/${candidateId}`) {
      resumeProfileRequests += 1;
      if (resumeProfileRequests === 1) {
        return route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'No profile yet' }),
        });
      }

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          resume: {
            fileName: 'candidate.pdf',
            parseStatus: 'parsed',
            skills: ['JavaScript', 'React'],
            githubUsername: 'octocat',
            education: [],
            experience: [],
            projects: [],
            authenticityScore: 100,
            flags: [],
            parsingMode: 'gemini',
          },
          github: {},
        }),
      });
    }

    return route.fallback();
  });

  await page.goto('/dashboard/resume');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'candidate.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4 test resume'),
  });
  await page.getByRole('button', { name: 'Parse resume' }).click();

  await expect(page.getByRole('heading', { name: 'Resume analysis' })).toBeVisible();
  await expect(page.getByLabel('Comma-separated skills')).toHaveValue('JavaScript, React');
  await expect(page.getByLabel('GitHub username (review or edit, then confirm)')).toHaveValue('octocat');
  await expect(page.getByRole('button', { name: 'Confirm GitHub username' })).toBeVisible();
});
