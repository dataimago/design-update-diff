# design-update-diff

The light/dark visual comparison that dataimago's design-update PRs carry: a
reusable GitHub Actions workflow and the composite action it runs.

**This repository is a published copy.** Its source is written, reviewed and
promoted in dataimago's private design repository, and copied here by a publish
step. Issues and pull requests here are not taken.

This copy: source commit `62ed9fb1714a9f213e41e326d0aef7d79d72cc7d`, action tree `5fa959226d8130ddfd475a3bf5cef3bd344c2392`. The tree is the git
tree hash of `.github/actions/design-update-diff`; it is the same hash in the source, so the
tree a comparison comment names maps back to the reviewed commit.

## Calling it

A consumer enrolled in dataimago's design-update registry adds one job per
registry entry (replace `<id>` and `<path>`):

```yaml
# dataimago-design-update-caller: <id>
name: 🎨 Design update diff

on:
  pull_request:

permissions: {}

jobs:
  design-update-diff-<id>:
    if: github.head_ref == 'dataimago/design-update/<id>'
    permissions:
      contents: write
      pull-requests: write
    uses: dataimago/design-update-diff/.github/workflows/design-update-diff.yml@v1
    with:
      entry-id: <id>
      path: <path>
```

Licence: MIT (`LICENSE`).
