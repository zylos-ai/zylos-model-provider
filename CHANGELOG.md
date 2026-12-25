# Changelog

## [0.2.0] - 2026-12-25

### Added

- Manage endpoints, model discovery, and model capabilities through the CLI.
- Refresh and cache OpenAI-compatible model lists without enabling models.
- Migrate legacy configuration during upgrades and print the model name mapping.
- Enable upstream streaming per model for endpoints that require it.
- Report upstream cache hits as optional `usage.cached_input_tokens`.

### Changed

- Breaking: configure upstream endpoints with enabled models in v2. Select
  models by `<endpoint>/<upstream model ID>`. Legacy profile names no longer
  resolve, and missing or disabled models return `profile_not_found`.
- Breaking: rename the install parameter `MODEL_PROVIDER_PROFILE` to
  `MODEL_PROVIDER_ENDPOINT`. Installation takes the endpoint ID and
  `MODEL_PROVIDER_BASE_URL`, with optional `MODEL_PROVIDER_API_KEY`.
  Use the management CLI to select models and set vision capability after
  installation. The `MODEL_PROVIDER_MODEL` and `MODEL_PROVIDER_VISION`
  install parameters have been removed.
- Reload the configuration between requests. The service can read legacy
  profiles and derive their new model names before an upgrade writes v2.

## [0.1.1] - 2026-12-25

### Changed

- Document Core inference selection using `provider` and `model`.
  The documented API requires Core 1.3.0 or newer.

## [0.1.0] - 2026-12-24

### Added

- Serve text and vision inference through the Core provider protocol.
- Configure per-profile upstream authentication, JSON mode and token limits.
- Validate upstream usage and map failures to provider protocol errors.

### Fixed

- Start the provider when its entrypoint is imported by a process manager.
- Use loopback port 3113 to avoid the speech provider port conflict.
