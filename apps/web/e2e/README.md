# Web Playwright E2E Smoke Suite

End-to-end browser smoke tests for `@enterprise-lms/web` verifying:

1. **Auth route protection**: Unauthenticated visits to `/admin`, `/teacher`, and `/student` redirect to `/login?next=...`.
2. **Security headers**: Responses carry `Content-Security-Policy` and `X-Content-Type-Options: nosniff`.
3. **Sign-in & httpOnly cookie**: Submitting institutional credentials sets an `httpOnly` `lms_token` (or `__Host-lms_token`) cookie and redirects to the role-appropriate portal.
4. **Notification Center**: Authenticated shell navigation opens and closes the `Notification Center` popover.

> **Note on file format (`.mjs`)**: `@playwright/test` is a devDependency of `apps/web`. The config and spec are ESM JavaScript (`playwright.config.mjs`, `e2e/smoke.spec.mjs`) with JSDoc types, so `tsc --noEmit -p apps/web` and `npm run lint` pass without changes to `tsconfig.json`.

## Prerequisites

1. Start PostgreSQL, the API (`apps/api`, default `http://localhost:4000`), and the Web app (`apps/web`, default `http://localhost:3000`). Redis is not needed.
2. Seed the demo users: `SEED_PASSWORD='Password123!' npm run db:seed -w @enterprise-lms/database` (after `db:deploy`, with `DIRECT_URL` pointing at the database). This creates `student@gurugyan.edu`, `teacher@gurugyan.edu` and `admin@gurugyan.edu` on the `harvard` tenant (the API's `DEFAULT_TENANT_SLUG`) with `SEED_PASSWORD`.
3. Install the browser once: `npx playwright install chromium` (add `--with-deps` on a fresh Linux machine).

## CI

The `e2e` job in `.github/workflows/ci.yml` does all of the above on every push and pull request: a `postgres:16` service, `db:deploy`, `db:seed`, `next build` plus `next start`, the compiled API, then `npx playwright test` in `apps/web`. On failure it uploads `playwright-report/` and `test-results/` (traces, screenshots) as the `playwright-report` artifact, and the API and web logs as `e2e-server-logs`.

## Running the Smoke Suite

From `apps/web`:

```bash
cd apps/web
npx playwright test
```

### Environment Variables

| Variable                  | Default                 | Description                                                        |
| :------------------------ | :---------------------- | :----------------------------------------------------------------- |
| `E2E_BASE_URL`            | `http://127.0.0.1:3000` | Base URL of the running Next.js web application.                   |
| `E2E_EMAIL`               | `student@gurugyan.edu`  | Sign-in email for the authenticated flow.                          |
| `E2E_PASSWORD`            | `Password123!`          | Password for `E2E_EMAIL`.                                          |
| `E2E_EXPECTED_PATH`       | `/student`              | Expected post-login pathname prefix (`/student`, `/teacher`, etc.) |
| `E2E_EXPECT_EDGE_HEADERS` | _(unset)_               | Set to `1` when testing behind Caddy to also assert page headers.  |
