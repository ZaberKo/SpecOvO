## Concepts & State

- **Decoupled `SPECOVO_HOME` File Responsibilities & Native In-Repo `<repo>/spec/`**:
  - `projects/<project>/artifacts/<workflow-slug>/`: Surviving verification screenshots, proof artifacts, and persisted point-first `review-<phase>-r<round>.md` review snapshots (plus uploaded screenshot `img_key` metadata sidecar when present) outside Git so `git status` inside `worktrees/<workflow-slug>/` stays clean (`<workflow-slug>` reserves `"tmp"` and `"attachments"` via `RESERVED_WORKFLOW_SLUGS`).
