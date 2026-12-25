# Zylos Model Provider

A host component that serves Core text and vision inference through OpenAI-compatible
upstreams. Configure each endpoint once, refresh its model list, and enable models
individually with the management CLI.

For a model that requires streaming, enable its stream setting with
`models enable` or `models set` and pass `--stream true`. The component
reads the upstream stream and returns one inference result. The upstream
must support `stream_options.include_usage`.

When the upstream reports a valid cache hit count, the result includes
`usage.cached_input_tokens`. It counts the cached subset of
`usage.input_tokens`, which includes all input tokens.

See the [component manual](SKILL.md) for installation, model settings, and upgrades.
