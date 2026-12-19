# design-update-diff

The light/dark visual comparison that dataimago's design-update PRs carry: a
reusable GitHub Actions workflow and the composite action it runs.

**This repository is a published copy.** Its source is written, reviewed and
promoted in dataimago's private design repository, and copied here by a publish
step. Issues and pull requests here are not taken.

This copy: source commit `9b6e09dab7b6407ef1bc021f2c6c0d7772310246`, action tree `3773a03550ce2b13f6ca40298d2a8fd8bdec6d13`. The tree is the git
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
