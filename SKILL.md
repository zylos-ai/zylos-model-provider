---
name: model-provider
version: 0.2.1
description: Serve Core inference through an OpenAI-compatible chat completions endpoint. Use to manage upstream endpoints and enable text or vision models for Core.
type: provider

provides:
  protocol: 1
  target: 127.0.0.1:3113
  capabilities: [infer]

lifecycle:
  npm: false
  service:
    type: pm2
    name: zylos-model-provider
    entry: src/index.js
  data_dir: ~/zylos/components/model-provider
  hooks:
    configure: hooks/configure.js
    post-install: hooks/post-install.js
    post-upgrade: hooks/post-upgrade.js
  preserve:
    - config.json
    - config.v1.bak.json
    - models-cache.json

upgrade:
  repo: github:zylos-ai/zylos-model-provider
  branch: main

config:
  required:
    - name: MODEL_PROVIDER_ENDPOINT
      description: Upstream endpoint ID, such as openrouter
    - name: MODEL_PROVIDER_BASE_URL
      description: Upstream API base URL, including the version prefix if applicable
    - name: MODEL_PROVIDER_API_KEY
      description: Upstream API key. Leave blank for an upstream that needs no authentication.
      sensitive: true
---

# Model provider

Use Node.js 22.21.0 or newer. Install this host component with
`zylos add https://github.com/zylos-ai/zylos-model-provider`. Installation collects
an endpoint ID, the upstream base URL, and an API key that may be left blank.
The endpoint ID uses 1–32 lowercase letters, digits, or hyphens. Authenticated
upstreams require HTTPS or loopback HTTP. Use a one-time Pages form for key handoff.

The installer attempts to fetch the endpoint's model list. If the upstream list
is unavailable, installation still succeeds. Run `models refresh` to try again.
The provider appears as `no_models` in Core until you enable a model.

## Manage endpoints and models

Run `node scripts/admin.js` from the installed skill directory. Every subcommand
accepts `--json`. Use the management commands to change configuration.

| Command | Behavior |
| --- | --- |
| `endpoint list` | Show endpoints, whether they have a key, and cache and model counts. |
| `endpoint add <id> --base-url <url> [--api-key-stdin]` | Save an endpoint and refresh its model list. |
| `endpoint update <id> [--base-url <url>] [--api-key-stdin or --keep-api-key or --clear-api-key]` | Change an address or key and refresh its list. For a keyed endpoint, changing the protocol, host, or port requires one of the three key options. |
| `endpoint remove <id>` | Remove the endpoint and its model settings. Ask the user before removing an endpoint. |
| `models refresh [<endpoint>]` | Fetch the upstream model list again for one endpoint or all endpoints. |
| `models list [<endpoint>] [--enabled] [--search <text>]` | Show cached and configured models with their capabilities, enabled state, and upstream listing status. |
| `models enable <endpoint>/<upstream model ID> [--unlisted]` | Enable a model. Use `--unlisted` for a known model absent from the current cache. |
| `models set <endpoint>/<upstream model ID>` | Set model capabilities while preserving the enabled state. |
| `models disable <endpoint>/<upstream model ID>` | Stop serving the model and retain its capability settings. |

Pass new keys through stdin with `--api-key-stdin`. An endpoint may share its key
across multiple models. Refreshing the model list leaves enabled models active
even if the upstream stops listing them.

Pass `true` or `false` to `--vision`, `--json-mode`, and `--stream`. Pass `max_tokens`
or `max_completion_tokens` to `--max-tokens-param`. These options are available
on `models enable` and `models set`. Confirm model capabilities before enabling them. Vision and JSON
mode default to false. Enable JSON mode after verifying that the upstream
accepts `response_format: {"type":"json_object"}`. Core parses the text for JSON
requests in both cases. Ask for a JSON object in the prompt. The token cap uses
`max_tokens` by default. Some models require `max_completion_tokens` and count
reasoning tokens toward the cap. A `length` finish can return truncated text or
an empty string after the model spends the full limit on reasoning.

Use `--reasoning-effort <value>` with `models enable` or `models set` to
send a fixed upstream reasoning effort for a model. For example:

```sh
node scripts/admin.js models set my-endpoint/gpt-6.1-terra --reasoning-effort none
node scripts/admin.js models list my-endpoint --json
```

Common values include `none`, `minimal`, `low`, `medium`, `high`, and
`xhigh`. Supported values vary by model and gateway. For example, some
gateways reject `minimal` for `gpt-6.1-terra`, and some models reject
`none`. The component checks the format (1–32 lowercase ASCII
letters, digits, hyphens, or underscores). Run an inference after setting
the value to check whether the model accepts it. Upstream HTTP 400 or 422
returns `invalid_request`.

Upstreams can silently ignore the field, and gateways can lower the
requested effort. The component cannot detect either case. To check the
effect, compare latency or output token counts before and after setting
the value, or check the gateway's usage records for the effective effort.

Use `--clear-reasoning-effort` to remove the setting and use the upstream
default. The two options are mutually exclusive. Omitting both preserves
the saved setting. Model listings show the saved value, including `none`.
For an unset value, `models list --json` omits the key and the table
displays `undefined`.

Upstream HTTP 400 and 422 are not retried.
If the error reports upstream HTTP 403, check the credentials and the
gateway group's reasoning effort policy.

Streaming defaults to false. Use `--stream true` for a model that requires
streaming and supports `stream_options.include_usage`. The component assembles
the stream into one inference result under the request's usual time budget.

The component reports `usage.cached_input_tokens` when the upstream sends a
valid `usage.prompt_tokens_details.cached_tokens`. This is the cached subset
of `usage.input_tokens`. A reported zero is preserved.

If a killed management command's process ID was reused, later commands can
report `Timed out waiting for the configuration lock`. Confirm that no
management command is running, then remove `config.lock` from the component data
directory.

## Call models through Core

The component reloads its configuration between requests. Allow up to 60 seconds
for Core to discover newly enabled models or updated vision capabilities. A
disabled model stops accepting inference immediately.

For Core versions that accept `provider` and `model`, send a request such as:

```json
{"provider":"model-provider","model":"openrouter/google/gemini-2.5-flash","messages":[{"role":"user","content":"Summarize this."}]}
```

Core 1.2.2 accepts the same qualified name in its `profile` field. The
component sends the full upstream model ID after the first slash. Requests for
unavailable models return `profile_not_found` from the component.

## Roll back to 0.2.0

Version 0.2.0 ignores the stored `reasoning_effort` field. Upgrading to
0.2.1 again resumes sending the saved value. To use the upstream default
after upgrading again, run the following command on 0.2.1 before downgrading.

```text
models set <endpoint>/<upstream model ID> --clear-reasoning-effort
```

## Upgrade from legacy profiles

The upgrade maps each valid legacy profile to a qualified model ID and prints
the old and new names. Update every caller to the new model name. Calls using
old names fail between the upgrade and the caller update. Rollback requires
restoring the private `config.v1.bak.json` as `config.json` and reinstalling
a 0.1.x version (`0.1.0` or `0.1.1`). The data directory and configuration files
must remain private because they contain upstream credentials.

If Core reports that an upgrade failed and rolled back the component, run
`zylos list` to check the installed version. If Core rolled back to
a 0.1.x version (`0.1.0` or `0.1.1`) and `config.json` contains `"version": 2`,
save a separate copy of the current `config.json` with mode `0600`. Then restore
`config.v1.bak.json`
as `config.json` with mode `0600` and restart `zylos-model-provider`.
If Core rolled back to `0.2.0` or later, leave `config.json` in place.
