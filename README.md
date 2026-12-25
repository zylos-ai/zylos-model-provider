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

Use `models enable` or `models set` with `--reasoning-effort <value>` to
configure a fixed upstream effort per model. For example, run
`node scripts/admin.js models set my-endpoint/gpt-6.1-terra --reasoning-effort none`.
Common values include `none`, `minimal`, `low`, `medium`, `high`, and `xhigh`.
Support varies. For example, `gpt-6.1-terra` rejects `minimal` on the tested
gateway, and some models reject `none`. Test an inference after setting the
value. For upstream HTTP 403, check the credentials and the gateway group's
reasoning effort policy.

Use `--clear-reasoning-effort` to return to the upstream default. Version
0.2.0 ignores the saved value. Clear it on 0.2.1 before downgrading if it
should stay unset after upgrading again.

See the [component manual](SKILL.md) for installation, model settings, and upgrades.
