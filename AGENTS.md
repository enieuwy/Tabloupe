# Tabloupe standing rules

Tabloupe is a Firefox tab-group view switcher. A lens saves a view; switching expands matching groups and collapses others.

## Boundaries

- Lens switching keeps tabs open. Never hide pinned or ungrouped tabs; only normal windows participate.
- Manual switching needs no daemon, WebSocket, or macOS API. Automation must not override a later manual choice.
- Firefox MV2 requires version 142 for `data_collection_permissions`; `tabGroups` arrived in 139.
- Treat page titles and page messages as untrusted. Keep the closed Shadow DOM and `isTrusted` shortcut gate.
- Keep pairing fail-closed. With `busToken` configured, never downgrade to legacy; external activation and grouping require authentication.
- AI is opt-in. Manual grouping requires preview/apply; continuous grouping requires its separate opt-in.
- Foundation grouping stays on-device. Custom API grouping can send sanitized titles and hosts to the configured provider.
- Preserve provider host consent, HTTPS/loopback restrictions, and backup exclusion of endpoint/API-key settings.
- Signing submits to AMO and consumes a version. Obtain authorization before signing, deployment, or a listed submission.
- Use lockfile-pinned `npx --no-install`; never run unpinned packages with signing secrets in the environment.

## Read before the operation

| Task | Required reference |
|---|---|
| Automation, pairing, bus messages, suspension, or CI | [Architecture and automation](docs/architecture-and-automation.md), then [wire protocol](docs/local-bus-protocol.md) for protocol changes |
| Lens storage, migration, Sync, schedules, calendar, popup, Options, or shortcuts | [Lens contracts](docs/lenses.md) |
| AI grouping, prompts, provider settings, or auto-grouping | [AI grouping](docs/ai-grouping.md) and [Options contract](docs/lenses.md#lenses) |
| Search overlay, history, tab actions, dragging, or privileged pages | [Tab Search](docs/tab-search.md) |
| Build, sign, install, deploy, recover a lock/snapshot, or update listing copy | [Signing and recovery](docs/signing-and-recovery.md); read [AMO listing](docs/amo-listing.md) for public copy |

Read only the references that match the task. Paths inside references are repository-root-relative unless stated otherwise.
