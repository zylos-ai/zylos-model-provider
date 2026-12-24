# Changelog

## [Unreleased]

### Changed

- Document Core inference selection using `provider` and `model`.
  The documented API requires Core 1.3.0-beta.1 or newer.

## [0.1.0] - 2026-12-24

### Added

- Serve text and vision inference through the Core provider protocol.
- Configure per-profile upstream authentication, JSON mode and token limits.
- Validate upstream usage and map failures to provider protocol errors.

### Fixed

- Start the provider when its entrypoint is imported by a process manager.
- Use loopback port 3113 to avoid the speech provider port conflict.
