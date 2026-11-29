# Prism

Prism is a dashboard for GitLab Free. The Personal Workspace brings together assigned issues, mentions, merge requests, due dates, and GitLab To-dos. The Management Workspace covers label-based epics, team workload, issue analytics, milestone planning, and blockers. The desktop app can connect directly to GitLab or use the self-hosted Prism server that powers the web app.

## Try it locally

```sh
npm ci
npm run dev
```

Open [localhost:5173](http://localhost:5173). The development server starts with sample data. Switch between the two workspaces at the top of the sidebar.

## Test with a local GitLab Community Edition

```sh
npm run gitlab:test
```

The first start may take several minutes. The script provisions two regular GitLab users, a private group with two projects, open and closed issues, milestones, epic labels, a related issue, a mention, and a merge request awaiting review. It also sets up OAuth and starts Prism.

- **Web and Management.** Open [Prism](http://127.0.0.1:3300), select **Sign in with GitLab**, and enter `prism-demo` and the password printed by the script. You can use the same login directly in [GitLab](http://127.0.0.1:8929).
- **Desktop.** Choose **Connect directly to GitLab** and enter `http://127.0.0.1:8929` with the printed `read_api` token.

The generated credentials are kept in the ignored `.env.gitlab-test.local` file. Rerun the script to reuse the login and fill in missing fixtures. Keep that file alongside the test volumes to retain access to the demo accounts and Prism database.

Both web ports bind to the local machine. Run `docker compose -f compose.gitlab-test.yaml --env-file .env.gitlab-test.local --profile prism down` to stop the stack and keep test data. For a manual GitLab-only setup, use `docker compose -f compose.gitlab-test.yaml up -d --wait --wait-timeout 600 gitlab`. GitLab stores its initial `root` password in `/etc/gitlab/initial_root_password` inside the container.

## Connect GitLab

1. Copy `.env.example` to `.env` and set the internal HTTPS URLs for Prism and GitLab. Enter the numeric GitLab group IDs in `PRISM_GROUPS`. Each configured group can set its own `epicPrefix`, which defaults to `epic:`.
2. Register a confidential OAuth application in GitLab with the `api` scope. Its callback is your Prism URL followed by `/api/auth/callback`. Set the client ID and secret in `.env`.
3. Set `PRISM_ENCRYPTION_KEY` to the output of `openssl rand -base64 32`. For Compose, set a URL-safe `POSTGRES_PASSWORD` such as the output of `openssl rand -hex 24`.
4. Run `docker compose up -d --build`. Point the internal HTTPS reverse proxy at `127.0.0.1:3000`. The readiness endpoint is `/api/health`.

For development with live data, set `PRISM_APP_URL=http://localhost:5173`, register that callback in GitLab, and point `DATABASE_URL` at a PostgreSQL instance. Run `npm run server` and `npm run dev:gitlab` in separate terminals.

Use your organization's trusted CA on the host if GitLab has an internal CA. For the web server in Compose, mount that CA and set `NODE_EXTRA_CA_CERTS` to its container path. For desktop builds, use the OS trust store.

## Planning and synchronization

- Group labels beginning with the configured prefix define epics. The Roadmap uses milestone dates and shows closed issues out of the total for each label.
- Sprint Planning saves one assignee and a milestone to GitLab using the signed-in account. Directed blockers are shared across the selected group and stored in Prism's PostgreSQL database.
- A group Owner can enable the shared index from Settings with the ID and value of a GitLab group token scoped to `read_api` with the Planner role. The index loads in the background. Subsequent runs pull changes and periodically reconcile full project listings, including deletions. Use the visible last-sync time to track freshness. Groups without a token use a per-user index that refreshes while the management view is active.
- Settings accepts an optional personal `read_api` token for the signed-in account. The built-in GLQL benchmark compares open issue and MR references with the REST API in the configured group. With `PRISM_GLQL_READS=true`, a matching Issue benchmark that improves latency enables the GLQL path for an open-issue preview during synchronization. Prism checks its results with OAuth and falls back to REST when needed.
- Back up PostgreSQL and preserve the encryption key alongside the backup using your usual secret storage. Watch the server logs for synchronization duration, rate limits, and failures. Check the last-sync age during the pilot, especially after a GitLab upgrade.

## Desktop

Install [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform. Run `npm run tauri -- dev` for development or `npm run tauri -- build` to package the application.

- **Direct GitLab mode.** Enter your GitLab instance's HTTPS URL and a [personal access token](https://docs.gitlab.com/user/profile/personal_access_tokens/) with only the `read_api` scope. The local test stack also supports loopback HTTP. The Personal Workspace is read-only and connects to GitLab from your device. This mode works without a Prism server or PostgreSQL. The app uses your OS keychain for the token and falls back to session-only storage when the keychain is unavailable. GitLab must be reachable when loading or refreshing data.
- **Prism server mode.** Set `PRISM_DESKTOP_URL` to the browser-facing Prism URL when building or running in development. The app can then switch to the server connection from sign-in or Settings. This mode enables OAuth, the Management Workspace, and shared blockers.

The **Prism Desktop packages** GitHub workflow builds an NSIS installer for Windows, DEB and RPM for Linux, and a universal DMG for macOS. Set the optional repository variable `PRISM_DESKTOP_URL` to include a team server connection. For a signed macOS release, enable the workflow's signed option and set the Apple signing and notarization secrets referenced in the workflow.

## Verify

```sh
npm run build
PRISM_TEST_DATABASE_URL=postgresql://prism:test-password@localhost:5432/prism npm test
PRISM_TEST_DATABASE_URL=postgresql://prism:test-password@localhost:5432/prism PRISM_TEST_LOAD=1 npm test
```

Use a test database where the test role can create a schema. The tests use a local GitLab fixture. The load test checks the indexed overview and first issue page with 1,000 projects, 100,000 open issues, 200 concurrent viewers, and recently checked permissions.

Run the internal pilot against your GitLab instance to verify OAuth, Free-tier features, GLQL performance, sustained sync freshness, and desktop installation under your organization's signing requirements.
