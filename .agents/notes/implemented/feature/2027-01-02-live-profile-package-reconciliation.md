# Agent Note: Live profile package reconciliation

Status: implemented

English | [中文](2027-01-02-live-profile-package-reconciliation.zh.md)

## Problem

A running profile loads plugins from npm packages, but package-side changes that edit no user patch could still require a restart. HMR watched profile patches and compared only the ordered bundle list of the profile manifest, ignored dependency-only manifest edits and `pnpm-lock.yaml`, compared loaded module files without the `package.json` manifests that determine their resolution and format, and did not watch linked workspace package targets outside the profile. Installing, updating or rebuilding a self-developed plugin therefore waited for the next unrelated recomposition or a restart.

## Decision

[DSH HMR](../../../../packages/boot/hmr/README.md) treats the profile `package.json`, `pnpm-lock.yaml` and patch files as one live input fingerprint. Any change runs profile reconciliation, including dependency-only manifest edits and lockfile writes from package managers; a successful reconciliation records the fingerprint, and Plugin Manager calls `reconcileProfile` directly inside the same HMR queue so the watcher does not repeat a transaction. This supersedes the manifest-watch behavior described in [current-profile plugin management](../architecture/2026-09-14-current-profile-plugin-management.md).

Reconciliation also compares the `package.json` manifest of every loaded package below the profile and linked package roots using the same inode, size and modification-time identities as module files. A changed or removed manifest expires Node's package-configuration and resolution caches through `PackageManifests.invalidate()`. Only a change to resolver-relevant fields (`name`, `main`, `type`, `exports`, `imports`, `dependencies`, `dsh`) marks the loaded modules below that package stale; metadata-only manifest edits update the recorded manifest without restarting plugins. The profile's own manifest is invalidated and recorded too; its resolver-field changes mark only modules whose nearest package scope is the profile manifest, while packages below `node_modules` are governed by their own manifests.

Linked package targets outside the profile directory are watched directly for add, change and unlink events. Events are debounced and force a profile reconciliation, so rebuilding a self-developed linked package replaces its running modules without editing the profile manifest. Watchers are synchronized after initialization and successful reconciliation and closed with the HMR service. Links into the profile's own pnpm store stay unwatched because they lie inside the profile directory and their files are already covered by module comparison.

## Alternatives considered

**Require a restart for package-side changes.** Package updates and linked rebuilds would keep the old modules running until the process restarts, leaving install and update flows inconsistent with live configuration changes already applied by Plugin Manager.

**Recompose every package manifest edit into a full restart.** Metadata fields such as `description` or `version` can change during installs without changing resolution; forcing every loaded plugin to re-import would cause unnecessary churn and unrelated activation failures.

**Watch only the profile directory.** pnpm links workspace packages from directories outside the profile; a rebuild in the package checkout changes no file under the profile, so its running plugin would remain stale.

**Reload on every file event under linked packages.** Build output and atomic-write sequences emit several events; debouncing and running one reconciliation through the HMR queue keeps module replacement serialized with plugin operations.

## Consequences

Dependency-only profile updates, package manifest resolution changes and linked package rebuilds apply to running profiles without restarting DSH. Metadata-only manifest edits recompose configuration without restarting loaded plugin modules, and the recorded fingerprint prevents direct Plugin Manager updates from triggering a duplicate watcher pass. Relocating a package mapping outside the profile still reports `package-moved` because the runtime resolution cannot publish the successor; packages loaded through HMR-disabled bundles and modules on the static host graph keep their existing restart requirements. Linked watchers cover in-place changes below existing linked targets, while private dependency trees outside the profile are observed only when they are themselves linked targets.
