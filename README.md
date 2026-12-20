# design-update-diff

The light/dark visual comparison that dataimago's design-update PRs carry: a
reusable GitHub Actions workflow and the composite action it runs.

**This repository is a published copy.** Its source is written, reviewed and
promoted in dataimago's private design repository, and copied here by a publish
step. Issues and pull requests here are not taken.

This copy: source commit `2d2a265b625bdb884c7c0068d248a16a728397bf`, action tree `146fd12f3ac020e1f56387584e2cc43b0a1324d0`. The tree is the git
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
