# Semality project instructions

At the start of each session, read [ADR 0005 · Zero-access storage for saved email reviews](docs/decisions/0005-zero-access-review-storage.md). It governs how Semality processes mail, saves review content, and opens original messages from the dashboard.

See the [decision records](docs/decisions/) for the earlier self-hosted storage design.

For Action Items or training changes, also read [ADR 0006 · Interim routing and training consent](docs/decisions/0006-interim-action-items-and-training-consent.md).

For summary or Tasks work, read [Summary task dependencies and open product decisions](docs/summary-tasks.md).

Push changes to a topic branch and open a pull request for `main`. Leave the merge to the maintainer. Never push directly to `main` or use admin privileges to bypass review or weaken branch protection to land a change.

## Documentation workflow

All agents must follow these steps for every change.

1. Before implementation, update the architecture documentation to describe the planned change.
2. After the change has been tested and approved, update the relevant project documentation to reflect the approved behavior.
