---
name: model-provider
version: 0.1.0
description: Serve Core inference through an OpenAI-compatible chat completions endpoint. Use to configure text or vision inference profiles and diagnose profile discovery.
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
  preserve:
    - config.json

upgrade:
  repo: github:zylos-ai/zylos-model-provider
  branch: main

config:
  required:
    - name: MODEL_PROVIDER_PROFILE
      description: Inference profile name, such as fast-vision
    - name: MODEL_PROVIDER_BASE_URL
      description: Upstream API base URL, including the version prefix if applicable
    - name: MODEL_PROVIDER_MODEL
      description: Upstream model ID
    - name: MODEL_PROVIDER_API_KEY
      description: Upstream API key. Leave blank for an upstream that needs no authentication.
      sensitive: true
    - name: MODEL_PROVIDER_VISION
      description: Whether the upstream model accepts images, true or false
---

# Model provider

Use Node.js 22.21.0 or newer and Core 1.3.0-beta.1 or newer. Install on
the host with
`zylos add https://github.com/zylos-ai/zylos-model-provider`. The service listens
on `127.0.0.1:3113`. Use Core's inference API for normal calls so Core applies
caller permissions and quotas.

Installation collects the profile name, upstream base URL, upstream model ID,
optional API key, and vision capability. Use a one-time Pages form for key
handoff. Leave the key blank for a new unauthenticated profile. When
reconfiguring a matching name, a blank key preserves its existing value.

The service reads `~/zylos/components/model-provider/config.json` on startup.
Add profiles by editing the `profiles` array. To remove an existing key, delete
the profile's `api_key` property. Keep the file at mode 0600. Keyed profiles
require HTTPS or an HTTP loopback address. Reload config with
`pm2 restart zylos-model-provider`. Core may cache discovery for up to 60 seconds.

```json
{
  "enabled": true,
  "profiles": [
    {
      "name": "local",
      "base_url": "http://127.0.0.1:11434/v1",
      "model": "local-model",
      "vision": false
    },
    {
      "name": "fast-vision",
      "base_url": "http://127.0.0.1:8000/v1",
      "model": "vision-model",
      "vision": true,
      "json_mode": true,
      "max_tokens_param": "max_tokens"
    }
  ]
}
```

Enable `json_mode` after verifying that the upstream accepts
`response_format: {"type":"json_object"}`. The default omits the upstream field.
Core parses the text for JSON requests in both cases. Callers must explicitly
request a JSON object in their prompt. The provider forwards their wording.
A token cap uses `max_tokens` by default. Choose
`"max_tokens_param": "max_completion_tokens"` for a model that requires it,
such as OpenAI o-series models. That limit can include both visible output and
reasoning tokens. An upstream `length` finish can return truncated text.
A reasoning model may spend the entire limit on reasoning, leaving `text` as an empty string.

Each entry's `name` is the model ID callers select in Core. The entry's
`model` is the upstream model ID sent to the completion endpoint.

In Core discovery, select a model from the `model-provider` provider. For
example, send this body to `POST /api/capabilities/v1/infer`:

```json
{"provider":"model-provider","model":"fast-vision","messages":[{"role":"user","content":"Summarize this."}]}
```

Invalid profiles are skipped with a warning in the service log.
Core returns `model_not_found` for unknown model IDs. With zero valid
profiles, discovery marks the provider unavailable with reason `no_models`.
Direct inference against this component returns `provider_not_configured` in
that case. With `enabled: false`, the process exits without listening and
Core reports the provider as unavailable.
