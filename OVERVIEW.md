# eco-footprint

Estimated environmental footprint (energy, CO2e) of your coding agents, powered
by [EcoLogits](https://ecologits.ai).

## What it shows

A line in the sidebar footer, next to the token usage summary, shows today's
estimated energy (Wh) and CO2e (g) of the LLM usage of the agents on this
machine, with a small meter against a typical day (the median of the active
days in the last 28). Press it for a popover with day / week / month totals, the
change against the previous period, a stacked chart by model, a per-model list
and a folded-away "everyday equivalents" section (phone charges, cups of
coffee, car kilometres) to feel the scale. The full
screen (also in the Command Center) shows longer history, a per-model breakdown
and a methodology section.

## How it works

The server reads the local Vibe session journals
(`~/.vibe/logs/session/unified/`) and the Claude Code session logs
(`~/.claude/projects/`), which record the token usage of every model
generation, and keeps its own ledger at
`~/.paseo/plugin-data/eco-footprint/ledger.jsonl` with timestamps. Vibe
journals have no timestamps, so on the first run they are backfilled once,
attributed to session start dates and marked as estimated history. Claude
Code logs carry real timestamps, so their history keeps its true daily
split. After that it reads only file tails (byte offsets) and refreshes when
an agent finishes a turn.

Impacts are computed with `@ecologits/ecologits.js` (EcoLogits methodology):
energy, CO2e (usage + embodied), from the model's parameter count and the
output token count. The Mistral GLM models and Mistral Large 4 take their
size and throughput from a small table of official specs and OpenRouter
measurements inside the plugin, because their EcoLogits entries ship no
throughput data (Large 4 is missing from the vendored data entirely). Each
provider is estimated with
EcoLogits defaults (SWE for Mistral, USA for Anthropic); set another ISO
alpha-3 zone in the plugin settings to override them. Other models not in the
EcoLogits data are estimated from a default parameter count (setting) and
marked "est." in the UI.

## XERJ savings (estimate)

A separate, failure-isolated scan pass over the same journals detects XERJ
search calls (MCP `mcp_xerj` tools and `xerj search` in bash), measures the
tokens returned and the cited files opened right after, and stores raw
per-call records in `~/.paseo/plugin-data/eco-footprint/xerj.jsonl` with its
own state file (`xerj-state.json`: offsets, pending intents, open follow-up
windows). At report time each search is compared against a typical file hunt
measured in your own journals (median of 213 hunts: 7,300 tokens, 8 read-only
calls, measured 2026-12-16), minus what XERJ returned and the follow-up reads.
Energy and CO2e value only the avoided model turns (about 225 output tokens
each; the p25-p75 range 114-819 scales the Wh by about 0.5x-3.6x) with the
same EcoLogits method as the footprint. Shown as a range, never subtracted from
the measured footprint. XERJ's own energy and off-machine rerank are not
counted.

## Limits

- Estimates from a model, not measurements. Read them as orders of magnitude.
- The estimate is driven by output tokens only.
- Only usage logged on this machine is counted. Local models (for example
  devstral on llamacpp) are not counted.
- Vibe history from before the plugin was installed has no daily split.
  Claude Code history keeps its real daily split.

## Settings

- `electricityMixZone`: ISO 3166-1 alpha-3 zone, empty = provider default.
- `defaultModel`: model assumed for sessions that do not record one
  (default `glm-5-3`).
- `defaultParameterCountBillions`: assumed size for unknown models (default 70).

## Develop

```bash
npm run typecheck
paseo plugin reload eco-footprint
paseo plugin logs eco-footprint
```

Requires Paseo 0.11.1 or later with plugins enabled on the daemon.
