# Changelog

## 1.37.14

### 2026-12-22

- Extend CLI model discovery to Claude without submitting a prompt or persisting a session. Preserve the cached fallback and refresh the visible Claude picker. Keep Bedrock discovery separate.

## 1.37.9

### 2026-11-16

- Keep stale model refreshes from overwriting newer custom-model mutations.

## 1.37.3

### 2026-10-12

- Move manual records from root `changelog.md` to `docs/changelog.md` to avoid case-insensitive collisions with release-generated `CHANGELOG.md`. Update documentation links and record the maintenance convention in AGENTS.md. Runtime behavior is unchanged.

### 2026-10-09

- Discover Codex Chat models and reasoning efforts dynamically through the existing CLI, with pagination, a one-minute memory cache, visible-page refresh, and fallback when discovery fails.
- Add source-based protocol, cache, fallback, and frontend refresh tests. See [features](../features.md) and the main [changelog](../CHANGELOG.md).
