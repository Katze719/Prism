# Prism

Prism is a desktop and web workspace for self-hosted GitLab CE. It puts your issues, mentions, and merge requests in one place so your browser can take the afternoon off.

![Prism Personal Workspace with assigned issues, mentions, and merge requests](docs/screenshots/personal-workspace.png)

## What can I do with it?

- **Catch up.** See what’s assigned to you, what needs a review, and where someone mentioned you. Edit labels, mark merge requests as drafts, and reply in Markdown.
- **Plan the work.** Build epics and roadmaps, track milestones, and see what’s blocking what. Prism epics live in GitLab as issues with links.
- **Find that one comment.** Press **Ctrl+K** (**⌘K** on macOS). Search covers issues, epics, merge requests, and their discussions. Typos are welcome.
- **Update issues together.** Use the Work Item Board to browse assignments and Sprint Planning to review changes to assignees, milestones, estimates, time spent, and completion labels. A correction to the spent total preserves the GitLab time entries.
- **Plan from drafts and reports.** Open Project Breakdown under Epics & Roadmaps to prepare changes or import project draft JSON and Codex audit JSON. Milestones, Team Workload, and Project Analytics include reports and drill-downs. Import capacity from the `Teams_Resources_Allocation` sheet in an Excel workbook.
- **Follow projects.** Use GitLab Notifications to manage events for your account. Under Dependencies, Project Gantt reads dependency and consumer charts and related projects from a configured GitLab generic package.

![Prism Management Workspace showing the epic roadmap and progress](docs/screenshots/management-roadmap.png)

## Give it a spin

Start the demo with Node.js 24 or newer.

```sh
npm ci
npm run dev
```

Open [localhost:5173](http://localhost:5173) for a workspace full of sample data.

**Want a real GitLab to poke at?** With Docker running and Compose installed, use `npm run gitlab:test`. It starts GitLab CE and Prism, then seeds a demo account with issues, epics, and enough work to make Monday look busy. Open [Prism](http://127.0.0.1:3300) or [GitLab CE](http://127.0.0.1:8929) and use the credentials printed by the script. Run `npm run gitlab:test -- --gitlab-only` for GitLab CE on its own.

## Bring your own GitLab

### Desktop

Install Rust 1.96 or newer and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). Run `npm run tauri -- dev` or package the app with `npm run tauri -- build`.

Connect directly with a personal access token or OAuth. Both workspaces, editing, and search work without a Prism server. Open **Sign-in help** on the login screen for the illustrated setup.

Install Git for cross-project cherry-picks in direct desktop mode or when running the Prism server outside Docker. Open a merged merge request with a recorded merge or squash commit, choose **Cherry-pick**, and select an existing branch you can push to in another project.

The direct desktop connection keeps an encrypted, account-scoped index on disk. GitLab supplies the first results while the index catches up. Issues and merge requests are indexed before the discussion backlog, and indexing resumes after a restart. Build with `VITE_PRISM_DESKTOP_INDEX=false` to use the previous index during rollout.

For a repeatable real GitLab query benchmark, start the local GitLab fixture and run `npm run test:desktop:gitlab`. The script runs the current desktop reader over loopback, 150 ms at 1 MiB/s, and 400 ms at 128 KiB/s. Each result includes median and p95 latency, request count, bytes, and GitLab errors. Set `PRISM_BENCH_BASELINE` to a checkout with its npm dependencies installed to compare revisions. For larger staging fixtures, provide `PRISM_BENCH_GITLAB_URL`, `PRISM_BENCH_GITLAB_TOKEN`, `PRISM_BENCH_GITLAB_GROUP`, and `PRISM_BENCH_RUNS=30` in the environment. Use a read-only test account.

Run the separate 1,200-project, 2.2-million-record local index test with `cargo test --manifest-path src-tauri/Cargo.toml --release --locked desktop_index_load -- --ignored --nocapture`.

### Optional team server

Run the server if your team wants browser access, shared blockers, and a persistent search index.

1. Copy [`.env.example`](.env.example) to `.env`. Set `PRISM_APP_URL` and `GITLAB_URL` to HTTPS URLs and list the numeric group IDs in `PRISM_GROUPS`. Generate `PRISM_ENCRYPTION_KEY` with `openssl rand -base64 32` and `POSTGRES_PASSWORD` with `openssl rand -hex 24`.
2. Register a confidential GitLab OAuth app with the `api` scope. Use your public Prism URL followed by `/api/auth/callback` as the redirect URI. Put its ID and secret in `.env`.
3. Run `docker compose up -d --build` and point your HTTPS reverse proxy at `127.0.0.1:3000`.

To offer this connection in the desktop app, set `PRISM_DESKTOP_URL` to the public Prism URL when building it.

### Optional integrations

To open a Gantt package, enter its GitLab project ID in **Dependencies → Project Gantt → Package source**. Prism defaults to the `project-gantts` package, the `gantts.zip` file, and the `gantts` folder within it. The signed-in account needs read access to the package.

Set `PRISM_AI_URL`, `PRISM_AI_API_KEY`, and optionally `PRISM_AI_MODEL` on the team server or in the environment that launches the direct-mode desktop app. Use the base URL of a CodeBot-compatible chat completions service. The service receives selected draft or report text when you invoke an AI action.

## Hacking on Prism

Run `npm run build` and `npm test`. Set `PRISM_TEST_DATABASE_URL` to a test PostgreSQL database with `pg_trgm` to include the database tests.

Run the Rust checks from `src-tauri` after building the frontend.

```sh
cargo fmt --check
cargo clippy --locked --workspace --all-targets --all-features -- -D warnings
cargo test --locked --workspace --all-features
RUSTDOCFLAGS="-D warnings" cargo doc --locked --workspace --all-features --no-deps
cargo build --locked --release --all-features
```
